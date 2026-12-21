import os
import json
import time
import socket
import hashlib
import requests
from collections import deque
from pathlib import Path

import model_source
from outgoing_proxy import ProxySession

WEIGHT_EXTENSIONS = {".safetensors", ".bin"}

# Bytes read at a time when a file is hashed
HASH_CHUNK = 4 * 1024 * 1024

# Seconds to wait after a failed attempt, times the number of failures so far
RETRY_DELAY_S = 1.0


class ModelDownloader:
    """Downloads a model's pinned files (model_pins.ModelPin: repository, revision, size and SHA-256 of every
    file) from the configured source (model_source) into a Hugging Face style cache folder.

    legacy_status=True (the PyTorch engine): a model also counts as downloaded when any snapshot holds a
    config and weights, as every download made before the pins did. False (the ONNX engine): only a
    complete pinned download counts."""

    def __init__(self, hub_path: Path, pins: dict | None = None, legacy_status: bool = True):
        self.hub_path = hub_path
        self.pins = dict(pins) if pins else {}
        self.legacy_status = legacy_status
        self.is_downloading = False
        self.cancel_requested = False

        # Download metrics
        self.download_total_bytes = 0.0
        self.download_current_bytes = 0.0
        self.download_speed = 0.0
        self.download_eta = 0.0
        self.download_start_time = 0.0
        self._session_start_bytes = 0.0
        self._speed_window = deque()
        self.download_error = None
        self.current_download_model = None

        # Per-file byte tracking
        self._file_bytes = {}

    def get_model_folder_name(self, model_id: str) -> str:
        return f"models--{model_id.replace('/', '--')}"

    def get_model_path(self, model_id: str) -> Path:
        return self.hub_path / self.get_model_folder_name(model_id)

    def get_state_file_path(self, model_id: str) -> Path:
        return self.get_model_path(model_id) / ".download_state.json"

    def read_download_state(self, model_id: str) -> dict | None:
        state_file = self.get_state_file_path(model_id)
        if state_file.exists():
            try:
                with open(state_file, "r", encoding="utf-8") as f:
                    return json.load(f)
            except Exception:
                return None
        return None

    def write_download_state(self, model_id: str, status: str, total_bytes: float = 0, current_bytes: float = 0, files_info: dict = None, error: str = None):
        model_path = self.get_model_path(model_id)
        model_path.mkdir(parents=True, exist_ok=True)
        state_file = self.get_state_file_path(model_id)

        state_data = {
            "model_id": model_id,
            "status": status,  # "downloading", "interrupted", "completed", "error"
            "total_bytes": total_bytes,
            "current_bytes": current_bytes,
            "files": files_info or {},
            "error": error,
            "updated_at": time.time()
        }

        try:
            with open(state_file, "w", encoding="utf-8") as f:
                json.dump(state_data, f, indent=2)
        except Exception as e:
            print(f"Warning: Failed to write download state file: {e}")

    def pinned_files_present(self, model_id: str) -> bool:
        """True when every pinned file of the model is in snapshots/<revision> with its exact size.
        Sizes only: the hash was checked when the file was downloaded."""
        pin = self.pins.get(model_id)
        if pin is None:
            return False
        snapshot = self.get_model_path(model_id) / "snapshots" / pin.revision
        try:
            return all((snapshot / f.path).stat().st_size == f.size for f in pin.files)
        except OSError:
            return False

    def inspect_model_status(self, model_id: str) -> dict:
        """
        Returns status dictionary for a given model_id:
        {
            "downloaded": bool,
            "incomplete": bool,
            "download_total_bytes": float,
            "download_current_bytes": float
        }
        """
        model_path = self.get_model_path(model_id)
        if not model_path.exists():
            return {
                "downloaded": False,
                "incomplete": False,
                "download_total_bytes": 0,
                "download_current_bytes": 0
            }

        state = self.read_download_state(model_id)
        snapshots_dir = model_path / "snapshots"
        pin = self.pins.get(model_id)

        # Check if snapshots contain valid model files
        has_config = False
        has_weights = False
        snapshot_files_size = 0.0

        if self.legacy_status:
            scanned = [s for s in snapshots_dir.iterdir() if s.is_dir()] if snapshots_dir.exists() else []
        else:
            pinned_dir = snapshots_dir / pin.revision if pin is not None else None
            scanned = [pinned_dir] if pinned_dir is not None and pinned_dir.is_dir() else []

        for snapshot in scanned:
            if (snapshot / "config.json").exists():
                has_config = True
            for file in snapshot.rglob("*"):
                if file.is_file():
                    snapshot_files_size += file.stat().st_size
                    if file.name in ("model.safetensors", "pytorch_model.bin") or file.suffix in WEIGHT_EXTENSIONS:
                        has_weights = True

        is_completed_in_state = state and state.get("status") == "completed"
        looks_complete = (self.legacy_status and has_config and has_weights) or self.pinned_files_present(model_id)

        if looks_complete and (is_completed_in_state or not state):
            return {
                "downloaded": True,
                "incomplete": False,
                "download_total_bytes": snapshot_files_size,
                "download_current_bytes": snapshot_files_size
            }

        # Otherwise, if model path exists but it's not complete, it's incomplete
        total_bytes = state.get("total_bytes", 0) if state else 0
        current_bytes = state.get("current_bytes", snapshot_files_size) if state else snapshot_files_size

        return {
            "downloaded": False,
            "incomplete": True,
            "download_total_bytes": total_bytes,
            "download_current_bytes": current_bytes
        }

    def _check_cancelled(self):
        if self.cancel_requested:
            raise RuntimeError("Download cancelled by user")

    def _file_is_valid(self, path: Path, pinned) -> bool:
        """True when the file has the pinned size and SHA-256 (the whole file is hashed)."""
        try:
            if path.stat().st_size != pinned.size:
                return False
            digest = hashlib.sha256()
            with open(path, "rb") as f:
                while True:
                    self._check_cancelled()
                    chunk = f.read(HASH_CHUNK)
                    if not chunk:
                        break
                    digest.update(chunk)
        except OSError:
            return False
        return digest.hexdigest() == pinned.sha256.lower()

    def _fetch_file(self, session, url: str, target: Path, pinned, chunk_size: int):
        """Download (or resume) one file until it has the pinned size. Retries network errors."""
        rfilename = pinned.path
        expected_size = pinned.size
        max_retries = 5
        retry_count = 0

        while True:
            self._check_cancelled()

            current_offset = target.stat().st_size if target.exists() else 0
            if current_offset > expected_size:
                # More than the file can be: start again
                target.unlink()
                current_offset = 0
            if current_offset == expected_size:
                target.touch()  # a pinned file of 0 bytes
                self._file_bytes[rfilename] = float(expected_size)
                self._update_progress_metrics()
                return

            headers = {}
            if current_offset > 0:
                headers["Range"] = f"bytes={current_offset}-"

            print(f"[ModelDownloader] Downloading {rfilename} (Offset: {current_offset}/{expected_size})...")

            try:
                # stream=True opens a single HTTP connection. Reading iter_content() streams over this single connection.
                # timeout=(5.0, 10.0) ensures connect timeout is 5s, read timeout is 10s.
                with session.get(url, headers=headers, stream=True, allow_redirects=True, timeout=(5.0, 10.0)) as response:
                    if response.status_code in (200, 206):
                        mode = "ab" if (response.status_code == 206 and current_offset > 0) else "wb"
                        if mode == "wb":
                            current_offset = 0

                        with open(target, mode) as f:
                            for chunk in response.iter_content(chunk_size=chunk_size):
                                self._check_cancelled()
                                if chunk:
                                    f.write(chunk)
                                    current_offset += len(chunk)
                                    self._file_bytes[rfilename] = float(current_offset)
                                    self._update_progress_metrics()
                                    if current_offset > expected_size:
                                        # Longer than the pin: a wrong file. Stop here (the SHA-256 check then
                                        # rejects it) instead of letting a source fill the disk
                                        break
                    elif response.status_code == 416:  # Range Not Satisfiable: the file on disk can't be resumed
                        target.unlink(missing_ok=True)
                        self._file_bytes[rfilename] = 0.0
                        raise requests.exceptions.RequestException("the server refused the resume range (416)")
                    else:
                        response.raise_for_status()

                if current_offset >= expected_size:
                    return
                # The connection ended early without an error: resume from what is there
                raise requests.exceptions.RequestException(f"the connection closed after {current_offset} of {expected_size} bytes")

            except (requests.exceptions.RequestException, socket.timeout) as err:
                retry_count += 1
                print(f"[ModelDownloader] Network glitch on {rfilename} (Attempt {retry_count}/{max_retries}): {err}")
                self._check_cancelled()
                if retry_count >= max_retries:
                    raise RuntimeError(f"Failed downloading {rfilename} after {max_retries} retries: {err}")
                time.sleep(RETRY_DELAY_S * retry_count)

    def download_model(self, model_id: str):
        """
        Download the model's pinned files using HTTP chunk-by-chunk streaming.
        Supports resume via Range headers, cancellation check after every chunk,
        automatic retries for socket timeouts, and a size + SHA-256 check of every file.
        """
        pin = self.pins.get(model_id)
        if pin is None:
            raise RuntimeError(f"No pinned download is defined for model {model_id}.")

        self.is_downloading = True
        self.cancel_requested = False
        self.download_error = None
        self.current_download_model = model_id
        self._file_bytes = {}

        model_path = self.get_model_path(model_id)

        try:
            endpoint = model_source.endpoint()
            print(f"[ModelDownloader] Downloading {model_id} (revision {pin.revision[:12]}) from {endpoint}...")
            self._check_cancelled()

            # Standard HF hub cache directory layout: snapshots/<commit_sha> & refs/main
            commit_sha = pin.revision
            snapshot_dir = model_path / "snapshots" / commit_sha
            snapshot_dir.mkdir(parents=True, exist_ok=True)

            refs_dir = model_path / "refs"
            refs_dir.mkdir(parents=True, exist_ok=True)
            try:
                with open(refs_dir / "main", "w", encoding="utf-8") as f:
                    f.write(commit_sha)
            except Exception as e:
                print(f"[ModelDownloader] Warning: Could not write refs/main: {e}")

            # Migrate legacy snapshots/main if present
            legacy_main_dir = model_path / "snapshots" / "main"
            if legacy_main_dir.exists() and legacy_main_dir != snapshot_dir:
                try:
                    print(f"[ModelDownloader] Migrating legacy files from snapshots/main to {commit_sha}...")
                    for legacy_file in legacy_main_dir.rglob("*"):
                        if legacy_file.is_file():
                            rel_path = legacy_file.relative_to(legacy_main_dir)
                            dest_file = snapshot_dir / rel_path
                            dest_file.parent.mkdir(parents=True, exist_ok=True)
                            if not dest_file.exists() or dest_file.stat().st_size < legacy_file.stat().st_size:
                                os.replace(legacy_file, dest_file)
                    try:
                        import shutil
                        shutil.rmtree(legacy_main_dir, ignore_errors=True)
                    except Exception:
                        pass
                except Exception as migrate_err:
                    print(f"[ModelDownloader] Legacy migration warning: {migrate_err}")

            pinned_files = pin.files

            total_expected_bytes = float(pin.total_bytes)
            self.download_total_bytes = total_expected_bytes
            self.download_start_time = time.time()

            files_info = {f.path: f.size for f in pinned_files}
            self.write_download_state(model_id, "downloading", total_bytes=total_expected_bytes, current_bytes=0, files_info=files_info)

            # Pre-populate already downloaded byte counts
            for f in pinned_files:
                target_file = snapshot_dir / f.path
                if target_file.exists():
                    self._file_bytes[f.path] = float(min(target_file.stat().st_size, f.size))
                else:
                    self._file_bytes[f.path] = 0.0

            self._session_start_bytes = sum(self._file_bytes.values())
            self._speed_window = deque()
            self._update_progress_metrics()

            session = ProxySession()   # the proxy of Settings, per request (outgoing_proxy.py)
            session.headers.update({
                "User-Agent": "huggingface_hub/0.20.0 python/3.10 VBLIS/1.0"
            })

            chunk_size = 128 * 1024  # 128 KB chunks

            for f in pinned_files:
                rfilename = f.path
                target_file = snapshot_dir / rfilename
                target_file.parent.mkdir(parents=True, exist_ok=True)

                if target_file.exists() and target_file.stat().st_size == f.size:
                    if self._file_is_valid(target_file, f):
                        print(f"[ModelDownloader] {rfilename} already complete ({f.size} bytes). Skipping.")
                        self._file_bytes[rfilename] = float(f.size)
                        self._update_progress_metrics()
                        continue
                    print(f"[ModelDownloader] {rfilename} has the right size but the wrong content. Downloading it again.")
                    target_file.unlink()
                    self._file_bytes[rfilename] = 0.0
                    self._update_progress_metrics()

                file_url = model_source.file_url(endpoint, pin.repo, pin.revision, rfilename)

                # The first copy may be damaged on the way: check it, and fetch it once more from zero if so
                for attempt in (1, 2):
                    self._fetch_file(session, file_url, target_file, f, chunk_size)
                    if self._file_is_valid(target_file, f):
                        break
                    print(f"[ModelDownloader] {rfilename} failed the SHA-256 check (attempt {attempt}/2). Deleting it.")
                    target_file.unlink(missing_ok=True)
                    self._file_bytes[rfilename] = 0.0
                    self._update_progress_metrics()
                else:
                    raise RuntimeError(
                        f"{rfilename} downloaded from {endpoint} does not match the expected checksum, "
                        f"even after downloading it twice. The download source may be serving a different file."
                    )

            # All required files completed
            self.clean_incomplete_files(model_id)
            self.write_download_state(model_id, "completed", total_bytes=self.download_total_bytes, current_bytes=self.download_total_bytes, files_info=files_info)
            self.download_speed = 0.0
            self.download_eta = 0.0
            print(f"[ModelDownloader] Successfully finished downloading {model_id}")

        except Exception as e:
            err_msg = str(e)
            print(f"[ModelDownloader] Error during download: {err_msg}")
            if "cancelled by user" in err_msg.lower():
                self.write_download_state(model_id, "interrupted", total_bytes=self.download_total_bytes, current_bytes=self.download_current_bytes, error="Download cancelled by user")
            else:
                self.write_download_state(model_id, "interrupted", total_bytes=self.download_total_bytes, current_bytes=self.download_current_bytes, error=err_msg)
            self.download_error = err_msg
            raise
        finally:
            self.is_downloading = False
            self.cancel_requested = False

    def clean_incomplete_files(self, model_id: str):
        """Purge temporary *.incomplete files left in blobs or snapshots by previous downloads."""
        model_path = self.get_model_path(model_id)
        if model_path.exists():
            for inc_file in model_path.rglob("*.incomplete"):
                try:
                    inc_file.unlink()
                    print(f"[ModelDownloader] Cleaned up temporary file: {inc_file}")
                except Exception as e:
                    print(f"[ModelDownloader] Failed to remove temporary file {inc_file}: {e}")

    def _update_progress_metrics(self):
        self.download_current_bytes = sum(self._file_bytes.values())
        if self.download_total_bytes > 0 and self.download_current_bytes > self.download_total_bytes:
            self.download_total_bytes = self.download_current_bytes
            
        now = time.time()
        # Session downloaded bytes (bytes downloaded over the wire during THIS active session only)
        session_bytes = max(0.0, self.download_current_bytes - getattr(self, "_session_start_bytes", 0.0))
        
        if not hasattr(self, "_speed_window") or self._speed_window is None:
            self._speed_window = deque()
            
        self._speed_window.append((now, session_bytes))
        
        # Keep window size within last 3 seconds
        while len(self._speed_window) > 1 and (now - self._speed_window[0][0]) > 3.0:
            self._speed_window.popleft()
            
        if len(self._speed_window) > 1:
            time_delta = self._speed_window[-1][0] - self._speed_window[0][0]
            bytes_delta = self._speed_window[-1][1] - self._speed_window[0][1]
            if time_delta > 0.3 and bytes_delta >= 0:
                self.download_speed = bytes_delta / time_delta
            else:
                elapsed = now - self.download_start_time
                self.download_speed = (session_bytes / elapsed) if elapsed > 0.5 else 0.0
        else:
            elapsed = now - self.download_start_time
            self.download_speed = (session_bytes / elapsed) if elapsed > 0.5 else 0.0

        if self.download_total_bytes > 0 and self.download_speed > 0:
            remaining = max(0.0, self.download_total_bytes - self.download_current_bytes)
            self.download_eta = remaining / self.download_speed
        else:
            self.download_eta = 0.0
