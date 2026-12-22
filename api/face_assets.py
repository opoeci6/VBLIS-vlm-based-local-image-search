"""The two model files of "People in photos" (YuNet finds faces, SFace describes them): where they are, downloading
them, and reading them into memory. Nothing is read before it is asked for.

They are downloaded when the user turns the feature on, into models/face-hub (Hugging Face cache layout, a
ModelDownloader of its own: the model manager's /status and download banner never see it), checked against ASSET_PINS.
They come from two repositories of the official OpenCV account but are one download for the user: one progress, one
cancel, one error.
VBLIS_FACE_ASSETS=<folder> makes the app use a local folder with both .onnx files instead: the developer override.
Standard library, numpy and the app's own light modules only: cv2 is not imported here."""
import hashlib
import os
import shutil
import threading
import time
from pathlib import Path
from typing import NamedTuple, Optional

import numpy as np

import messages
import paths
from model_downloader import ModelDownloader
from model_pins import ModelPin, PinnedFile

ENV_FOLDER = "VBLIS_FACE_ASSETS"  # developer override: a local folder instead of the download
HUB_FOLDER = "face-hub"
YUNET_REPO = "opencv/face_detection_yunet"
SFACE_REPO = "opencv/face_recognition_sface"
YUNET_FILE = "face_detection_yunet_2023mar.onnx"
SFACE_FILE = "face_recognition_sface_2021dec.onnx"
# In the order they are downloaded (and named in Models.engine): the small one first
MODEL_FILES = ((YUNET_REPO, YUNET_FILE), (SFACE_REPO, SFACE_FILE))

# What is downloaded: the exact revision with the size and SHA-256 of every file (MIT and Apache-2.0: the licence texts
# come along)
ASSET_PINS = {
    YUNET_REPO: ModelPin(YUNET_REPO, "3cc26e7f1014a5ee5d74a42acee58bafc9d0a310", (
        PinnedFile("LICENSE", 1085, "c83b8120c50ccbd4c4f96edf53141bdd566ebb8f8e9227e415326aa1b1aba958"),
        PinnedFile(YUNET_FILE, 232589, "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4"),
    )),
    SFACE_REPO: ModelPin(SFACE_REPO, "3d7082438a6e4551e840c9b2bb60b71e8da4b524", (
        PinnedFile("LICENSE", 11358, "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30"),
        PinnedFile(SFACE_FILE, 38696353, "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79"),
    )),
}

CHECK_SECONDS = 1.0  # loaded() looks at the files at most this often
CANCELLED_TEXT = messages.coded_text("download_cancelled")  # what ModelDownloader writes


class Models(NamedTuple):
    """Both model files in memory (cv2 cannot open a path with Chinese characters on Windows, so it gets the bytes)."""
    yunet: np.ndarray  # uint8
    sface: np.ndarray  # uint8
    engine: str        # names what made a face description: the start of each file's SHA-256


class FaceAssets:
    def __init__(self, hub_dir=None, pins=None, downloader=None, check_seconds=CHECK_SECONDS):
        """hub_dir: the Hugging Face style cache folder (default models/face-hub). pins ({repository: ModelPin}, both
        repositories), downloader and check_seconds are for tests."""
        self.check_seconds = check_seconds
        self.hub_dir = Path(hub_dir) if hub_dir is not None else paths.MODELS_DIR / HUB_FOLDER
        self._pins = ASSET_PINS if pins is None else dict(pins)
        self.downloader = downloader or ModelDownloader(self.hub_dir, pins=self._pins, legacy_status=False)
        self._lock = threading.Lock()  # starting, cancelling and removing
        self._thread: Optional[threading.Thread] = None
        self._fetching = False  # true from start_download() until its thread is through both repositories
        self._cancel_early = threading.Event()
        self._progress_lock = threading.Lock()  # _done_bytes and the downloader's byte count change together
        self._done_bytes = 0.0  # of the repositories the running download has finished
        self._load_lock = threading.Lock()
        self._checked = None  # (override setting, when, Models or None) of the last look at the files
        # (files, their stats, Models or None, why they did not load): None = not tried again until they change
        self._loaded = None

    # ------------------------------------------------------------------ where the files are

    @staticmethod
    def _override() -> Optional[Path]:
        value = os.environ.get(ENV_FOLDER, "").strip()
        return Path(value) if value else None

    @staticmethod
    def _missing(folder: Path) -> list:
        return [name for _, name in MODEL_FILES if not (folder / name).is_file()]

    def _snapshot(self, repo: str) -> Path:
        return self.downloader.get_model_path(repo) / "snapshots" / self._pins[repo].revision

    def _complete(self) -> bool:
        """Whether every file of both pins is there with its size. Sizes only: the hash was checked when each file came
        down, and the two models are checked again when they are read."""
        try:
            return all((self._snapshot(repo) / f.path).stat().st_size == f.size
                       for repo, _ in MODEL_FILES for f in self._pins[repo].files)
        except OSError:
            return False

    def _files(self) -> Optional[tuple]:
        """(YuNet file, SFace file) in use, or None. The override wins when it is set; it is never mixed with a
        download. While a download runs the downloaded files may be half there, so they do not serve."""
        override = self._override()
        if override is not None:
            return None if self._missing(override) else tuple(override / name for _, name in MODEL_FILES)
        if self._running() or not self._complete():
            return None
        return tuple(self._snapshot(repo) / name for repo, name in MODEL_FILES)

    # ------------------------------------------------------------------ status and download

    def _running(self) -> bool:
        return self._fetching or bool(self.downloader.is_downloading)

    def _total_bytes(self) -> int:
        return sum(self._pins[repo].total_bytes for repo, _ in MODEL_FILES)

    def _load_error(self, files) -> Optional[str]:
        """Why these files did not load, when the last try said so; None otherwise (also: not tried)."""
        cached = self._loaded
        if cached is not None and cached[0] == files and cached[2] is None:
            return cached[3]
        return None

    def status(self, check_load=True) -> dict:
        """{"state": "unavailable"|"absent"|"downloading"|"ready"|"broken", "size_bytes", "current_bytes",
        "total_bytes", "speed", "eta", "error": None|"cancelled"|"failed", "error_detail"}, over both repositories.
        size_bytes is what a download is (or, with the override folder, what its two files are).

        "ready" is a complete set that loads; "broken" one that does not (error_detail says why). The check uses the
        cached load of loaded(), and reads the files on the first ask: `check_load` False (the feature is off) reads
        nothing and says "ready" for any complete set."""
        d = self.downloader
        override = self._override()
        running = self._running()  # asked first: a download that ends right now must not read as "absent"
        files = None if running else self._files()
        detail = None
        if running:
            state = "downloading"
        elif files is not None:
            state = "ready"
            if check_load and self.loaded() is None:
                # A failed load is cached with its reason; none cached means it was not tried (or the files changed
                # under us at this very moment), which is not "broken"
                reason = self._load_error(files)
                if reason is not None:
                    state, detail = "broken", reason
        elif override is not None:
            state = "unavailable"
            detail = f"The folder in {ENV_FOLDER} lacks: {', '.join(self._missing(override))}"
        else:
            state = "absent"
        error = None
        if state in ("absent", "unavailable") and d.download_error:
            cancelled = CANCELLED_TEXT.lower() in str(d.download_error).lower()
            error = "cancelled" if cancelled else "failed"
            detail = None if cancelled else messages.text_of(d.download_error)
        current = total = speed = eta = 0.0
        if state == "downloading":
            total = float(self._total_bytes())
            with self._progress_lock:
                current = min(total, self._done_bytes + float(d.download_current_bytes))
            speed = float(d.download_speed)
            eta = (total - current) / speed if speed > 0 else 0.0
        return {
            "state": state,
            "size_bytes": self._size_bytes(override),
            "current_bytes": current,
            "total_bytes": total,
            "speed": speed,
            "eta": eta,
            "error": error,
            "error_detail": detail,
            **messages.code_fields(detail, "error_detail"),
        }

    def _size_bytes(self, override) -> int:
        if override is None:
            return int(self._total_bytes())
        try:
            return sum((override / name).stat().st_size for _, name in MODEL_FILES)
        except OSError:
            return 0

    def _load_failed(self) -> bool:
        """Whether the last look at the downloaded files found that they do not load (nothing is read here)."""
        return self._load_error(tuple(self._snapshot(repo) / name for repo, name in MODEL_FILES)) is not None

    def start_download(self) -> bool:
        """Starts the download of both repositories in one daemon thread. False when one runs already, with the
        override, or when everything is there and loads. It also starts when complete files did not load: the
        downloader then checks every file and fetches the damaged ones again. A file that is there and right is not
        fetched again."""
        with self._lock:
            if self._running() or self._override() is not None:
                return False
            if self._complete() and not self._load_failed():
                return False
            self._cancel_early.clear()
            d = self.downloader
            d.download_error = None
            d.download_current_bytes = 0.0
            d.download_speed = 0.0
            self._done_bytes = 0.0
            self._fetching = True
            self._thread = threading.Thread(target=self._download, name="face-assets-download", daemon=True)
            self._thread.start()
            return True

    def _download(self):
        d = self.downloader
        try:
            for repo, _ in MODEL_FILES:
                if self._cancel_early.is_set():
                    d.download_error = CANCELLED_TEXT
                    return
                d.download_model(repo)
                with self._progress_lock:
                    self._done_bytes += self._pins[repo].total_bytes
                    d.download_current_bytes = 0.0  # counted in _done_bytes now
        except Exception as e:  # noqa: BLE001 (download_model keeps the message in download_error; this is the log)
            if not d.download_error:
                d.download_error = messages.text_of(e) or type(e).__name__
            print(f"[Faces] The download of the face models failed: {type(e).__name__}")
        finally:
            self._fetching = False
            self._forget_load()

    def cancel_download(self):
        """Asks a running download to stop (it stops between two chunks); nothing happens when none runs."""
        with self._lock:
            if self._running():
                self._cancel_early.set()
                self.downloader.cancel_requested = True

    def remove(self):
        """Deletes the downloaded files of both repositories (never the override folder). RuntimeError while a
        download runs."""
        with self._lock:
            if self._running():
                raise RuntimeError(messages.coded_text("faces_downloading"))
            for repo, _ in MODEL_FILES:
                folder = self._hub_folder(repo)
                for target in (folder, self.hub_dir / ".locks" / folder.name):
                    try:
                        if target.exists():
                            shutil.rmtree(target)
                    except OSError as e:
                        raise RuntimeError(messages.coded_text("faces_models_delete_failed",
                                                               error=e.strerror or type(e).__name__)) from e
            self.downloader.download_error = None
        self._forget_load()

    def _hub_folder(self, repo: str) -> Path:
        folder = self.downloader.get_model_path(repo)
        # Never delete anything that is not a direct child of the hub
        if folder.resolve().parent != self.hub_dir.resolve():
            raise RuntimeError("Refusing to delete a folder outside the face model folder")
        return folder

    # ------------------------------------------------------------------ what loads

    def _forget_load(self):
        with self._load_lock:
            self._loaded = None
            self._checked = None

    @staticmethod
    def _stats(files: tuple) -> tuple:
        out = []
        for path in files:
            try:
                stat = path.stat()
                out.append((stat.st_size, stat.st_mtime_ns))
            except OSError:
                out.append((None, None))
        return tuple(out)

    def loaded(self) -> Optional[Models]:
        """Both models in memory, read once per set of files and version of them; None when there are none or one does
        not fit (said once in the log, tried again when the files change or after a download or remove). The files
        are looked at once per `check_seconds`."""
        setting = os.environ.get(ENV_FOLDER, "")
        now = time.monotonic()
        checked = self._checked
        if checked is not None and checked[0] == setting and now - checked[1] < self.check_seconds:
            return checked[2]
        models = self._look()
        self._checked = (setting, now, models)
        return models

    def _look(self) -> Optional[Models]:
        files = self._files()
        if files is None:
            return None
        stats = self._stats(files)
        cached = self._loaded
        if cached is not None and cached[0] == files and cached[1] == stats:
            return cached[2]
        with self._load_lock:
            cached = self._loaded
            if cached is not None and cached[0] == files and cached[1] == stats:
                return cached[2]
            models = error = None
            try:
                models = self._load(files)
            except OSError as e:
                error = messages.coded_text("faces_model_unreadable",  # e itself has the path
                                            error=e.strerror or type(e).__name__)
            except ValueError as e:
                error = messages.text_of(e)
            if error is not None:
                print(f"[Faces] The face models cannot be used: {error}")
            self._loaded = (files, stats, models, error)
            return models

    def _load(self, files: tuple) -> Models:
        downloaded = self._override() is None  # the override's files are the developer's: no pin to hold them to
        buffers, digests = [], []
        for (repo, name), path in zip(MODEL_FILES, files):
            data = path.read_bytes()
            if not data:
                raise ValueError(messages.coded_text("faces_model_empty", file=name))
            digest = hashlib.sha256(data).hexdigest()
            if downloaded and any(f.path == name and f.sha256.lower() != digest for f in self._pins[repo].files):
                raise ValueError(messages.coded_text("faces_model_damaged", file=name))
            buffers.append(np.frombuffer(data, np.uint8))
            digests.append(digest[:12])
        return Models(buffers[0], buffers[1], "-".join(digests))
