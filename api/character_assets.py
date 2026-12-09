"""The files of the character search (the anime ViT, the head, the counter-examples, the catalogue): where they are,
downloading them, and loading the three that numpy reads. Nothing is read before it is asked for.

They are downloaded when the user turns the feature on, into models/anime-hub (Hugging Face cache layout, a
ModelDownloader of its own: the model manager's /status and download banner never see it), checked against ASSET_PINS.
VBLIS_ANIME_ASSETS=<folder> makes the app use a local folder instead: the developer override, for new files.
Standard library, numpy and the app's own light modules only: no torch, no onnxruntime."""
import os
import shutil
import threading
import time
from pathlib import Path
from typing import NamedTuple, Optional

import numpy as np

import engine
import paths
from character_catalog import Catalog
from character_head import FEATURE_DIM, ListedHead
from model_downloader import ModelDownloader
from model_pins import ModelPin, PinnedFile

ENV_FOLDER = "VBLIS_ANIME_ASSETS"  # developer override: a local folder instead of the download
REPO = "opoeci6/vblis-anime-characters"
HUB_FOLDER = "anime-hub"
CATALOG_FILE = "characters.json"
HEAD_FILE = "head.npz"
NEGATIVES_FILE = "negatives.npz"
VIT_FILES = {"torch": "vit.safetensors", "onnx": "vit.onnx"}

# What is downloaded: the exact revision with the size and SHA-256 of every file, one pin per engine (they differ only in
# the form of the picture reader). A new upload means new pins here. An engine whose pin is None (none is now) has only
# the override, and the state is "unavailable".
_REVISION = "80fd7129cb6c4c25e328b88724ba31ceb8311f12"
_SHARED_FILES = (
    PinnedFile(CATALOG_FILE, 537450, "71c0a9a828dea1d92571496347c8c96065a1ce14ca259cae4bd93dabbe78ad01"),
    PinnedFile(HEAD_FILE, 4259794, "197d94e2e9f7e61b29d863be863396b5085c45fc98518e05f87db6d173327963"),
    PinnedFile(NEGATIVES_FILE, 3720287, "a61c54fffefaec0fe42c68f7722345c70c241cff0dcded05dda1563e1c27b856"),
)
_VIT_PINS = {
    "torch": PinnedFile(VIT_FILES["torch"], 172511192, "e6443b1e3a2aa52fd5ed3d758e79c21bcdbe29281f18733c4de668942ffd8496"),
    "onnx": PinnedFile(VIT_FILES["onnx"], 172686271, "2cd4defe28b208fe3d1bf007922817ca5a1a7f4af8bd20991875061c75f4ee1d"),
}
ASSET_PINS = {name: ModelPin(REPO, _REVISION, _SHARED_FILES + (vit,)) for name, vit in _VIT_PINS.items()}

CHECK_SECONDS = 1.0  # loaded() looks at the files at most this often (a search asks several times)
CANCELLED_TEXT = "Download cancelled by user"  # what ModelDownloader writes


class Bundle(NamedTuple):
    """What loaded from the folder; all three belong together (one sha), so they load or fail together."""
    catalog: Catalog
    head: ListedHead
    negatives: np.ndarray  # float16 [N, 768], raw descriptions


def _engine() -> str:
    try:
        return engine.engine_name()
    except ValueError:
        return "torch"


class CharacterAssets:
    def __init__(self, hub_dir=None, pins=None, downloader=None, check_seconds=CHECK_SECONDS):
        """hub_dir: the Hugging Face style cache folder (default models/anime-hub). pins, downloader and check_seconds
        are for tests."""
        self.check_seconds = check_seconds
        self._checked = None  # (override setting, when, Bundle or None) of the last look at the files
        self.hub_dir = Path(hub_dir) if hub_dir is not None else paths.MODELS_DIR / HUB_FOLDER
        self._pins = ASSET_PINS if pins is None else pins
        pin = self._pin()
        self.downloader = downloader or ModelDownloader(self.hub_dir, pins={REPO: pin} if pin else {},
                                                        legacy_status=False)
        self._lock = threading.Lock()  # the download thread and the cancel flag
        self._thread: Optional[threading.Thread] = None
        self._cancel_early = threading.Event()
        self._load_lock = threading.Lock()
        self._loaded = None  # (folder, file stats, Bundle or None): None = it did not load, not tried again until it changes

    # ------------------------------------------------------------------ where the files are

    def _pin(self):
        return self._pins.get(_engine())

    @staticmethod
    def _override() -> Optional[Path]:
        value = os.environ.get(ENV_FOLDER, "").strip()
        return Path(value) if value else None

    def _required(self) -> tuple:
        return VIT_FILES[_engine()], HEAD_FILE, NEGATIVES_FILE, CATALOG_FILE

    def _missing(self, folder: Path) -> list:
        return [name for name in self._required() if not (folder / name).is_file()]

    def _download_folder(self) -> Optional[Path]:
        pin = self._pin()
        if pin is None:
            return None
        return self.downloader.get_model_path(REPO) / "snapshots" / pin.revision

    def folder(self) -> Optional[Path]:
        """The complete, usable folder, or None. The override wins when it is set; it is never mixed with a download."""
        override = self._override()
        if override is not None:
            return override if not self._missing(override) else None
        folder = self._download_folder()
        if folder is None or self.downloader.is_downloading:
            return None
        # Sizes only (the hash was checked when each file came down), and the files the code needs by name
        if self.downloader.pinned_files_present(REPO) and not self._missing(folder):
            return folder
        return None

    # ------------------------------------------------------------------ status and download

    def _running(self) -> bool:
        thread = self._thread
        return bool(thread is not None and thread.is_alive()) or bool(self.downloader.is_downloading)

    def _folder_size(self, folder: Optional[Path]) -> int:
        total = 0
        try:
            for name in self._required():
                total += (folder / name).stat().st_size
        except (OSError, TypeError):
            return 0
        return total

    def status(self) -> dict:
        """{"state": "unavailable"|"absent"|"downloading"|"ready", "size_bytes", "current_bytes", "total_bytes",
        "speed", "eta", "error": None|"cancelled"|"failed", "error_detail"}. size_bytes is what a download is
        (or, for a folder, what its files are)."""
        d = self.downloader
        pin = self._pin()
        override = self._override()
        folder = self.folder()
        detail = None
        if self._running():
            state = "downloading"
        elif folder is not None:
            state = "ready"
        elif override is not None:
            state = "unavailable"
            detail = f"The folder in {ENV_FOLDER} lacks: {', '.join(self._missing(override))}"
        elif pin is None:
            state = "unavailable"
        else:
            state = "absent"
        error = None
        if state in ("absent", "unavailable") and d.download_error:
            cancelled = CANCELLED_TEXT.lower() in str(d.download_error).lower()
            error = "cancelled" if cancelled else "failed"
            detail = None if cancelled else str(d.download_error)
        running = state == "downloading"
        if pin is not None and override is None:
            size = int(pin.total_bytes)
        else:
            size = self._folder_size(folder if folder is not None else override)
        return {
            "state": state,
            "size_bytes": size,
            "current_bytes": float(d.download_current_bytes) if running else 0.0,
            "total_bytes": float(d.download_total_bytes) if running else 0.0,
            "speed": float(d.download_speed) if running else 0.0,
            "eta": float(d.download_eta) if running else 0.0,
            "error": error,
            "error_detail": detail,
        }

    def start_download(self) -> bool:
        """Starts the download in a daemon thread. False when one runs already, when there is no pin (the
        override or no upload yet), or when everything is there already."""
        with self._lock:
            if self._running() or self._pin() is None or self._override() is not None:
                return False
            if self.folder() is not None:
                return False
            self._cancel_early.clear()
            self.downloader.download_error = None
            self._thread = threading.Thread(target=self._download, name="anime-assets-download", daemon=True)
            self._thread.start()
            return True

    def _download(self):
        d = self.downloader
        try:
            if self._cancel_early.is_set():
                d.download_error = CANCELLED_TEXT
                return
            d.download_model(REPO)
        except Exception as e:  # noqa: BLE001 (download_model keeps the message in download_error; this is the log)
            if not d.download_error:
                d.download_error = str(e) or type(e).__name__
            print(f"[Characters] The download of the character files failed: {d.download_error}")
        finally:
            self._forget_load()

    def cancel_download(self):
        """Asks a running download to stop (it stops between two chunks); nothing happens when none runs."""
        with self._lock:
            if self._running():
                self._cancel_early.set()
                self.downloader.cancel_requested = True

    def remove(self):
        """Deletes the downloaded files (never the override folder). RuntimeError while a download runs."""
        with self._lock:
            if self._running():
                raise RuntimeError("The character files are being downloaded. Cancel the download first.")
            folder = self._hub_folder()
            for target in (folder, self.hub_dir / ".locks" / folder.name):
                try:
                    if target.exists():
                        shutil.rmtree(target)
                except OSError as e:
                    raise RuntimeError(f"Could not delete the character files in {target}: {e}") from e
            self.downloader.download_error = None
        self._forget_load()

    def _hub_folder(self) -> Path:
        folder = self.downloader.get_model_path(REPO)
        # Never delete anything that is not a direct child of the hub
        if folder.resolve().parent != self.hub_dir.resolve():
            raise RuntimeError(f"Refusing to delete {folder}")
        return folder

    # ------------------------------------------------------------------ what loads

    def _forget_load(self):
        with self._load_lock:
            self._loaded = None
            self._checked = None

    def _stats(self, folder: Path) -> tuple:
        out = []
        for name in (HEAD_FILE, NEGATIVES_FILE, CATALOG_FILE):
            try:
                stat = (folder / name).stat()
                out.append((name, stat.st_size, stat.st_mtime_ns))
            except OSError:
                out.append((name, None, None))
        return tuple(out)

    def loaded(self) -> Optional[Bundle]:
        """The catalogue, the head and the counter-examples of the folder, loaded once per folder and version of
        its files; None when there is no folder or a file does not fit (said once in the log, tried again when the
        files change or after a download or remove). The files are looked at once per `check_seconds`."""
        setting = os.environ.get(ENV_FOLDER, "")
        now = time.monotonic()
        checked = self._checked
        if checked is not None and checked[0] == setting and now - checked[1] < self.check_seconds:
            return checked[2]
        bundle = self._look()
        self._checked = (setting, now, bundle)
        return bundle

    def _look(self) -> Optional[Bundle]:
        folder = self.folder()
        if folder is None:
            return None
        stats = self._stats(folder)
        cached = self._loaded
        if cached is not None and cached[0] == folder and cached[1] == stats:
            return cached[2]
        with self._load_lock:
            cached = self._loaded
            if cached is not None and cached[0] == folder and cached[1] == stats:
                return cached[2]
            try:
                bundle = self._load(folder)
            except Exception as e:  # noqa: BLE001 (any broken file means no characters, not a failed search)
                print(f"[Characters] The character files in {folder} cannot be used: {e}")
                bundle = None
            self._loaded = (folder, stats, bundle)
            return bundle

    @staticmethod
    def _load(folder: Path) -> Bundle:
        catalog = Catalog.load(folder / CATALOG_FILE)
        head = ListedHead.load(folder / HEAD_FILE)
        if catalog.model_sha != head.sha:
            raise ValueError("characters.json was made for another model than head.npz")
        unknown = [cid for cid in head.ids if cid not in catalog.characters]
        if unknown:
            raise ValueError(f"characters.json does not know {len(unknown)} characters of head.npz ({unknown[0]}, ...)")
        try:
            with open(folder / NEGATIVES_FILE, "rb") as f, np.load(f, allow_pickle=False) as data:
                negatives = np.asarray(data["features"])
        except OSError:
            raise
        except Exception as e:  # noqa: BLE001
            raise ValueError(f"{NEGATIVES_FILE} is not a set of counter-examples: {e}") from e
        if negatives.ndim != 2 or negatives.shape[1] != FEATURE_DIM or negatives.dtype.kind != "f":
            raise ValueError(f"{NEGATIVES_FILE} must be float [N,{FEATURE_DIM}], not {negatives.dtype} {list(negatives.shape)}")
        return Bundle(catalog, head, negatives)

    def catalog(self) -> Optional[Catalog]:
        bundle = self.loaded()
        return bundle.catalog if bundle else None

    def head(self) -> Optional[ListedHead]:
        bundle = self.loaded()
        return bundle.head if bundle else None

    def negatives(self) -> Optional[np.ndarray]:
        bundle = self.loaded()
        return bundle.negatives if bundle else None
