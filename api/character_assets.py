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
import messages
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
_REVISION = "b25c012b9952506196783b43d3f7ed1cf7f3c6a2"  # v0.10.0: 24,524 characters
_NEGATIVES_PIN = PinnedFile(NEGATIVES_FILE, 3720287, "a61c54fffefaec0fe42c68f7722345c70c241cff0dcded05dda1563e1c27b856")
_SHARED_FILES = (
    PinnedFile(CATALOG_FILE, 3902677, "5baccac20e5b7979e8ecfc15d6a98cb59523951cc9dd3d2f8f8f2724f33eb3c5"),
    PinnedFile(HEAD_FILE, 37989166, "eb9d4b826ac4903033374e6137dec8fb67fba36149a0b93d1d6abe7d7ebd5bf1"),
    _NEGATIVES_PIN,
)
_VIT_PINS = {
    "torch": PinnedFile(VIT_FILES["torch"], 172511192, "e6443b1e3a2aa52fd5ed3d758e79c21bcdbe29281f18733c4de668942ffd8496"),
    "onnx": PinnedFile(VIT_FILES["onnx"], 172686271, "2cd4defe28b208fe3d1bf007922817ca5a1a7f4af8bd20991875061c75f4ee1d"),
}
ASSET_PINS = {name: ModelPin(REPO, _REVISION, _SHARED_FILES + (vit,)) for name, vit in _VIT_PINS.items()}

# The revisions an earlier version of VBLIS downloaded, newest first, each with one pin per engine like ASSET_PINS. A user
# who has one of them complete keeps using it while the newer revision is not there, and the update downloads only the
# files whose SHA-256 differs (the picture reader is the same bytes in every revision). When a new revision is pinned,
# the pins of the old one move here, and _CHARACTERS gets its count.
_REVISION_V090 = "80fd7129cb6c4c25e328b88724ba31ceb8311f12"  # v0.9.0 to v0.9.2: WD's 2,751 characters
_SHARED_FILES_V090 = (
    PinnedFile(CATALOG_FILE, 537450, "71c0a9a828dea1d92571496347c8c96065a1ce14ca259cae4bd93dabbe78ad01"),
    PinnedFile(HEAD_FILE, 4259794, "197d94e2e9f7e61b29d863be863396b5085c45fc98518e05f87db6d173327963"),
    _NEGATIVES_PIN,
)
_PREVIOUS_PINS = (
    {name: ModelPin(REPO, _REVISION_V090, _SHARED_FILES_V090 + (vit,)) for name, vit in _VIT_PINS.items()},
)
# How many characters head.npz of each revision (current and previous) knows: what "N more characters" is made of.
_CHARACTERS = {_REVISION: 24524, _REVISION_V090: 2751}

CHECK_SECONDS = 1.0  # loaded() looks at the files at most this often (a search asks several times)
CANCELLED_TEXT = messages.coded_text("download_cancelled")  # what ModelDownloader writes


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
    def __init__(self, hub_dir=None, pins=None, downloader=None, check_seconds=CHECK_SECONDS, previous_pins=None,
                 characters=None):
        """hub_dir: the Hugging Face style cache folder (default models/anime-hub). pins, previous_pins (a tuple of
        {engine: ModelPin}, newest first), characters ({revision: count}), downloader and check_seconds are for tests;
        test pins come without the previous revisions of the real ones."""
        self.check_seconds = check_seconds
        self._checked = None  # (override setting, when, Bundle or None) of the last look at the files
        self.hub_dir = Path(hub_dir) if hub_dir is not None else paths.MODELS_DIR / HUB_FOLDER
        self._pins = ASSET_PINS if pins is None else pins
        self._previous = (_PREVIOUS_PINS if pins is None else ()) if previous_pins is None else tuple(previous_pins)
        self._characters = _CHARACTERS if characters is None else dict(characters)
        pin = self._pin()
        self.downloader = downloader or ModelDownloader(self.hub_dir, pins={REPO: pin} if pin else {},
                                                        legacy_status=False)
        self._lock = threading.Lock()  # the download thread and the cancel flag
        self._thread: Optional[threading.Thread] = None
        self._cancel_early = threading.Event()
        self._load_lock = threading.Lock()
        # (folder, file stats, Bundle or None, why it did not load): None = it did not load, not tried again until it changes
        self._loaded = None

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

    def _snapshots(self) -> Path:
        return self.downloader.get_model_path(REPO) / "snapshots"

    def _download_folder(self) -> Optional[Path]:
        pin = self._pin()
        if pin is None:
            return None
        return self._snapshots() / pin.revision

    def _complete(self, folder: Path, pin: ModelPin) -> bool:
        """Whether every file of the pin is in the folder with its size, and the files the code needs by name are
        there. Sizes only: the hash was checked when each file came down."""
        try:
            if not all((folder / f.path).stat().st_size == f.size for f in pin.files):
                return False
        except OSError:
            return False
        return not self._missing(folder)

    def _previous_pins(self) -> list:
        """The pins of the previous revisions for the engine, newest first (an engine without one is skipped)."""
        current = self._pin()
        found = [entry.get(_engine()) for entry in self._previous]
        return [pin for pin in found if pin is not None and (current is None or pin.revision != current.revision)]

    def _complete_previous(self) -> list:
        """[(pin, folder)] of the previous revisions that are on disk complete, newest first."""
        found = []
        for pin in self._previous_pins():
            folder = self._snapshots() / pin.revision
            if self._complete(folder, pin):
                found.append((pin, folder))
        return found

    def _serving(self) -> tuple:
        """(folder, pin of the previous revision it is a snapshot of, or None). The folder is the complete one in use,
        or None. The override wins when it is set; it is never mixed with a download. While the current revision is
        not complete, or any download runs (its files may be half there), the newest complete previous revision serves,
        so that the names keep working during an update."""
        override = self._override()
        if override is not None:
            return (override, None) if not self._missing(override) else (None, None)
        folder = self._download_folder()
        if folder is None:
            return None, None
        if not self.downloader.is_downloading and self._complete(folder, self._pin()):
            return folder, None
        for pin, previous in self._complete_previous():
            return previous, pin
        return None, None

    def folder(self) -> Optional[Path]:
        """The complete, usable folder, or None (see _serving)."""
        return self._serving()[0]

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

    def _reusable(self) -> dict:
        """{path of a file of the current pin: where the same bytes are}: the files of the current pin whose size and
        SHA-256 are those of a file of a complete previous snapshot (the newest one that has it)."""
        pin = self._pin()
        found = {}
        if pin is None:
            return found
        for previous, folder in self._complete_previous():
            have = {(f.sha256.lower(), f.size): folder / f.path for f in previous.files}
            for f in pin.files:
                source = have.get((f.sha256.lower(), f.size))
                if source is not None:
                    found.setdefault(f.path, source)
        return found

    def _update_bytes(self) -> int:
        """What an update downloads: the files of the current pin that no complete previous snapshot has."""
        pin = self._pin()
        reusable = self._reusable()
        return sum(f.size for f in pin.files if f.path not in reusable) if pin is not None else 0

    def _update_characters(self, serving) -> int:
        """How many characters the current revision knows that the one in use does not (0 when a count is not known)."""
        now, before = self._characters.get(self._pin().revision), self._characters.get(serving.revision)
        if now is None or before is None:
            return 0
        return max(0, int(now) - int(before))

    def _load_error(self, folder) -> Optional[str]:
        """Why the files of this folder did not load, when the last try said so; None otherwise (also: not tried)."""
        cached = self._loaded
        if cached is not None and cached[0] == folder and cached[2] is None:
            return cached[3]
        return None

    def status(self, check_load=True) -> dict:
        """{"state": "unavailable"|"absent"|"downloading"|"ready"|"broken", "size_bytes", "current_bytes",
        "total_bytes", "speed", "eta", "error": None|"cancelled"|"failed", "error_detail", "update_available",
        "update_bytes", "update_characters"}. size_bytes is what a download is (or, for a folder or a previous revision
        in use, what its files are).

        "ready" is a complete folder that loads; "broken" one that does not (error_detail says why). The check uses
        the cached load of loaded(), and reads the files on the first ask: `check_load` False (the feature is off)
        reads nothing and says "ready" for any complete folder.

        update_available: the files in use are those of a previous revision, a newer one can be downloaded, and the state
        is "ready" (or "downloading" while the update comes, when the names still work from the old files).
        update_bytes is what that download is, update_characters how many characters it adds (0 when not known)."""
        d = self.downloader
        pin = self._pin()
        override = self._override()
        folder, previous = self._serving()
        update = previous is not None and pin is not None
        detail = None
        if self._running():
            state = "downloading"
        elif folder is not None:
            state = "ready"
            if check_load and self.loaded() is None:
                # A failed load is cached with its reason; none cached means it was not tried (or the folder changed
                # under us at this very moment), which is not "broken"
                reason = self._load_error(folder)
                if reason is not None:
                    state, detail = "broken", reason
        elif override is not None:
            state = "unavailable"
            detail = f"The folder in {ENV_FOLDER} lacks: {', '.join(self._missing(override))}"
        elif pin is None:
            state = "unavailable"
        else:
            state = "absent"
        error = None
        # An update that failed or was cancelled leaves the state "ready" (the old files work), with its error
        if (state in ("absent", "unavailable") or (state == "ready" and update)) and d.download_error:
            cancelled = CANCELLED_TEXT.lower() in str(d.download_error).lower()
            error = "cancelled" if cancelled else "failed"
            detail = None if cancelled else messages.text_of(d.download_error)
        running = state == "downloading"
        if update:
            size = int(previous.total_bytes)  # the files on disk, which "Remove downloaded files" would free
        elif pin is not None and override is None:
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
            **messages.code_fields(detail, "error_detail"),
            "update_available": update,
            "update_bytes": self._update_bytes() if update else 0,
            "update_characters": self._update_characters(previous) if update else 0,
        }

    def _load_failed(self) -> bool:
        """Whether the last look at the downloaded folder found files that do not load (nothing is read here)."""
        folder = self._download_folder()
        return folder is not None and self._load_error(folder) is not None

    def start_download(self) -> bool:
        """Starts the download in a daemon thread. False when one runs already, when there is no pin (the
        override or no upload yet), or when the current revision is all there and loads. It starts while an older
        revision serves (the update), and when the complete current files did not load: the downloader then checks
        every file and fetches the damaged ones again."""
        with self._lock:
            if self._running() or self._pin() is None or self._override() is not None:
                return False
            if self._complete(self._download_folder(), self._pin()) and not self._load_failed():
                return False
            self._cancel_early.clear()
            self.downloader.download_error = None
            self._thread = threading.Thread(target=self._download, name="anime-assets-download", daemon=True)
            self._thread.start()
            return True

    def _download(self):
        d = self.downloader
        try:
            self._reuse_files()
            if self._cancel_early.is_set():
                d.download_error = CANCELLED_TEXT
                return
            d.download_model(REPO)
            self._drop_previous()
        except Exception as e:  # noqa: BLE001 (download_model keeps the message in download_error; this is the log)
            if not d.download_error:
                d.download_error = messages.text_of(e) or type(e).__name__
            print(f"[Characters] The download of the character files failed: {d.download_error}")
        finally:
            self._forget_load()

    def _reuse_files(self):
        """Before an update downloads, puts the files that did not change into the new snapshot: a hard link to the
        file of the previous one when the drive can, else a copy. The downloader then finds them complete (it checks
        the hash of every file it finds) and fetches only the others. Nothing here is fatal: a file that could not be
        placed is just downloaded."""
        reusable = self._reusable()
        folder = self._download_folder()
        if not reusable or folder is None:
            return
        for f in self._pin().files:
            source = reusable.get(f.path)
            if source is None or self._cancel_early.is_set():
                continue
            target = folder / f.path
            try:
                if target.is_file() and target.stat().st_size == f.size:
                    continue  # there already (an update that was interrupted); the downloader checks it
                self._place(source, target, f.size)
            except OSError as e:
                print(f"[Characters] Could not reuse {f.path} from the files in use, it is downloaded instead: {e}")

    @staticmethod
    def _place(source: Path, target: Path, size: int):
        """Makes `target` another name or copy of `source`, with `size` bytes, or raises OSError and leaves no file."""
        target.parent.mkdir(parents=True, exist_ok=True)
        target.unlink(missing_ok=True)
        try:
            os.link(source, target)
        except OSError:
            # No hard links on this drive (or a different one): copy under a temporary name, so that a stop in the
            # middle never leaves a half file under the real name
            temporary = target.with_name(target.name + ".incomplete")
            try:
                shutil.copyfile(source, temporary)
                if temporary.stat().st_size != size:
                    raise OSError(f"{source} does not have the size {size}")
                os.replace(temporary, target)
            finally:
                temporary.unlink(missing_ok=True)
            return
        if target.stat().st_size != size:
            target.unlink(missing_ok=True)
            raise OSError(f"{source} does not have the size {size}")

    def _drop_previous(self):
        """After the current revision came down complete: deletes the snapshots of the previous revisions, which only
        the update needed. Only folders named like a previous revision of this repository are touched, and a failure
        (a file in use) is logged and does not fail the update: the folder is then not complete any more, so it is
        never used, and it is deleted with the others by remove()."""
        current = self._download_folder()
        if current is None or not self._complete(current, self._pin()):
            return
        snapshots = self._snapshots()
        for revision in {pin.revision for entry in self._previous for pin in entry.values() if pin is not None}:
            target = snapshots / revision
            if revision == self._pin().revision or Path(revision).name != revision or not target.is_dir():
                continue
            try:
                shutil.rmtree(target)
            except OSError as e:
                print(f"[Characters] Could not delete the old character files in {target}: {e}")

    def cancel_download(self):
        """Asks a running download to stop (it stops between two chunks); nothing happens when none runs."""
        with self._lock:
            if self._running():
                self._cancel_early.set()
                self.downloader.cancel_requested = True

    def remove(self):
        """Deletes the downloaded files, the snapshots of every revision (never the override folder). RuntimeError
        while a download runs."""
        with self._lock:
            if self._running():
                raise RuntimeError(messages.coded_text("characters_downloading"))
            folder = self._hub_folder()
            for target in (folder, self.hub_dir / ".locks" / folder.name):
                try:
                    if target.exists():
                        shutil.rmtree(target)
                except OSError as e:
                    raise RuntimeError(messages.coded_text("characters_delete_failed", target=str(target),
                                                           error=str(e))) from e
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
            error = None
            try:
                bundle = self._load(folder)
            except Exception as e:  # noqa: BLE001 (any broken file means no characters, not a failed search)
                print(f"[Characters] The character files in {folder} cannot be used: {e}")
                bundle, error = None, str(e) or type(e).__name__
            self._loaded = (folder, stats, bundle, error)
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
