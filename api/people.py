"""People in photos, behind one object: `indexer.people`, a PeopleService.

It owns what the user made (people_store), the faces the scan found (face_store), the two model files (face_assets) and
the index that says which face is whom (people_index). Constructing it opens no file and imports no cv2; the files are
opened and the index is made on first use. The scan itself is face_scan.

Off means off: while `enabled` is False nothing is downloaded, read, scanned or offered, and every read answers as if
the feature did not exist. On a read-only copy of an index it is off whatever .env says.

What the routes answer with is made here too (docs/plan-v0110-contracts.md, section 8). A face is named by the id it
has in the face file now; a decision made before a new scan moved the face a little is stored under its old id
(PeopleView.decided_as), which every write uses, and a confirmed face the face file does not have is shown under that
stored id. `viewer` answers hold only what a viewer may know: the people the user named or VBLIS found, never a
suggestion, a group, a question or a hidden face.

Every write into data/faces holds _files_lock (the service's writes; the scan stores through put_scanned and
prune_scanned), so nothing is written there while it is deleted or between a check and the write it decides. A store
creates its file when it is first read; delete_all closes the stores under the lock before it deletes, and a closed
store creates none, until the feature is turned on again.

Names of people, paths and file keys are private: none of them goes into a log line or an exception here."""
import os
import re
import stat
import threading
import time
import unicodedata
from contextlib import contextmanager
from pathlib import Path
from types import MappingProxyType
from typing import Mapping, NamedTuple, Optional

import face_rules
import replica
from character_index import CollectionRecords, build_records
from face_assets import FaceAssets
from face_store import FaceSnapshot, FaceStore
from media_registry import MediaRegistry
from people_store import DuplicateName, FaceRef, PeopleSnapshot, PeopleStore

ENV_SWITCH = "PEOPLE_IN_PHOTOS"  # "True" / "False" in .env, through settings_store.update_env
FOLDER = "faces"                 # in the data folder: everything this feature writes about the user's photos
FACES_FILE = "faces.sqlite3"
PEOPLE_FILE = "people.sqlite3"
_ON = ("true", "1", "yes", "on")

REACH_CACHE_SECONDS = 15.0   # how long the answer "can any pending photo be read now" is kept (status is polled)
REACH_BUDGET_SECONDS = 1.0   # looking for a file takes longer than this (a slow drive): give up and answer yes
DELETE_SECONDS = 3.0         # delete_all tries this long to remove a file something still holds open
STALE_SECONDS = 10.0         # how old a view may get while it is reused (during a scan or an indexing run)
CROPS_FOLDER = ".crops"      # in data/faces: the small square pictures of faces, <face id>-<size>.jpg. A dot folder,
                             # which indexing and the network's path check never enter
CROP_SIZES = (96, 224)

_FACE_ID_RE = re.compile(face_rules.FACE_ID_PATTERN, re.ASCII)


class NotReady(Exception):
    """People in photos is off, or its model files are not there."""

    def __init__(self):
        super().__init__("People in photos is not ready yet.")


class NotFound(Exception):
    """A person, face or group that is not there; the text says which, without naming it."""


class Invalid(Exception):
    """A value the store refuses; the text is the store's own fixed sentence."""


NO_PERSON = "That person does not exist."
NO_FACE = "That face is not there."
NO_GROUP = "That group is not there any more."


class _CollectionFiles(NamedTuple):
    records: CollectionRecords
    files: Mapping[str, tuple]  # file key -> registry keys of its copies


class _Scene(NamedTuple):
    """What one request reads."""
    records: CollectionRecords
    files: Mapping[str, tuple]
    faces: FaceSnapshot
    people: PeopleSnapshot
    view: object           # people_index.PeopleView; None where it is not needed
    row_of: Mapping        # face id -> row of `faces`
    current_of: Mapping    # the id a decision is stored under -> the face's current id, where they differ


class _Present:
    """Whether files are there, for one request: each folder is listed once."""

    def __init__(self):
        self._folders = {}

    def __call__(self, path) -> bool:
        folder, name = os.path.split(path)
        names = self._folders.get(folder)
        if names is None:
            try:
                with os.scandir(folder or ".") as entries:
                    names = {os.path.normcase(entry.name) for entry in entries if entry.is_file()}
            except OSError:
                names = set()
            self._folders[folder] = names
        # A name the listing spells another way (some file systems) is asked about on its own
        return os.path.normcase(name) in names or os.path.isfile(path)


class PeopleService:
    def __init__(self, data_dir, assets=None, index=None, clock=time.monotonic):
        """index and clock are for tests."""
        self.folder = Path(data_dir) / FOLDER
        self.assets = assets if assets is not None else FaceAssets()
        self._clock = clock
        self._open_stores()
        self._index = index
        self._index_lock = threading.Lock()
        self._records_lock = threading.Lock()
        self._state_lock = threading.Lock()  # guards the cached files of the collection against reset
        self._generation = 0
        self._files = None                   # _CollectionFiles
        self._built = None                   # (time, people version) of the last view that was asked for afresh
        self._engine_used = None             # (face store, engine) that use_engine was last called for
        self._counts_cache = None            # (key, (total, done, failed))
        self._scan_lock = threading.Lock()   # guards the two fields below
        self._scan_runs = 0
        self._deleting = False
        self._scan_idle = threading.Event()
        self._scan_idle.set()
        self._closed = False
        self._changed_lock = threading.Lock()
        self._changed = set()                # file keys a scan found changed on disk (memory only)
        self._changed_version = 0
        self._reach_cache = None             # (key, time, answer) of _reachable
        self._files_lock = threading.RLock() # held by every write into data/faces
        self._stores_closed = False          # by delete_all: nothing is written until the feature is turned on again
        self._rows_cache = None              # (FaceSnapshot, {face id: row})
        self.removals = 0                    # times forget_files ran: a scan of another collection looks at it

    def _open_stores(self):
        """New store objects (they open their files on first use). A closed one stays closed."""
        self.faces = FaceStore(self.folder / FACES_FILE)
        self.people = PeopleStore(self.folder / PEOPLE_FILE)

    # ------------------------------------------------------------------ state

    @property
    def available(self) -> bool:
        """False on a read-only copy of another computer's index."""
        return not replica.is_read_only()

    @property
    def enabled(self) -> bool:
        return os.environ.get(ENV_SWITCH, "").strip().lower() in _ON and self.available

    def set_enabled(self, on: bool):
        """Turns the feature on or off: in the environment at once and in .env for the next start (a failed write to
        .env is logged and does not stop it). Turning it off cancels a running download and keeps every file."""
        on = bool(on)
        with self._files_lock:  # waits for a delete_all that is deleting
            if on and self._stores_closed and not self._closed:
                self._open_stores()
                self._engine_used = None
                self._stores_closed = False
                self.reset()  # the new files count their versions from the start: nothing of the old ones is kept
            os.environ[ENV_SWITCH] = str(on)
        try:
            import settings_store
            settings_store.update_env({ENV_SWITCH: str(on)})
        except Exception as e:  # noqa: BLE001
            print(f"[Faces] Could not save the People in photos setting: {type(e).__name__}")
        if not on:
            self.assets.cancel_download()

    def _models(self):
        """The face Models when the feature is on and its files load; None otherwise."""
        if not self.enabled:
            return None
        return self.assets.loaded()

    @property
    def ready(self) -> bool:
        """On, with the model files there and loading."""
        return self._models() is not None

    def _use_models(self):
        """_models(), after the face file was emptied if other models described what it holds."""
        models = self._models()
        if models is None:
            return None
        if self._engine_used != (self.faces, models.engine):
            with self._files_lock:
                faces = self.faces
                if faces.available:
                    faces.use_engine(models.engine)
                    self._engine_used = (faces, models.engine)
        return models

    # ------------------------------------------------------------------ the scan's bookkeeping

    @contextmanager
    def scan_run(self):
        """Held by face_scan.run: delete_all() refuses meanwhile. Yields False, and counts nothing, while delete_all
        is at work: the scan must not run then."""
        with self._scan_lock:
            allowed = not self._deleting
            if allowed:
                self._scan_runs += 1
                self._scan_idle.clear()
        try:
            yield allowed
        finally:
            if allowed:
                with self._scan_lock:
                    self._scan_runs -= 1
                    if self._scan_runs == 0:
                        self._scan_idle.set()

    def scanning(self) -> bool:
        return not self._scan_idle.is_set()

    def wait_scan_idle(self, timeout=None) -> bool:
        """Waits until no scan runs (after the route cancelled it); False on a timeout."""
        return self._scan_idle.wait(timeout)

    @property
    def stop_requested(self) -> bool:
        """A running scan should end: the app is closing or the feature was turned off."""
        return self._closed or not self.enabled

    def use_engine(self, engine: str) -> bool:
        """Empties the face file when other models described what it holds; False when the file can't be used."""
        with self._files_lock:
            self.faces.use_engine(engine)
            return self.faces.available

    def put_scanned(self, rows, engine: str, indexed) -> Optional[bool]:
        """Stores those ScanRows whose photos are still indexed: `indexed()` answers the file key containers a key
        has to be in, or None when the collection that is scanned is gone (then nothing is stored and None is
        answered). It is asked under the files lock, so once a removal has answered none of its photos is stored.
        Else what FaceStore.put answers."""
        with self._files_lock:
            keys = indexed()
            if keys is None:
                return None
            rows = [row for row in rows if all(row.file_key in held for held in keys)]
            return self.faces.put(rows, engine) if rows else True

    def prune_scanned(self, keys):
        """The end of a scan: forgets the faces of files that are not in keys(), unless that answers None."""
        with self._files_lock:
            keep = keys()
            if keep is not None:
                self.faces.prune(keep)

    def note_changed(self, key, changed: bool):
        """Called by the scan for every photo it looked at: `changed` says the file is there but no longer holds what
        was indexed. Such a key is not offered again (has_work, status "reachable"); a run still looks at it, and when
        it holds its content again the key leaves the set."""
        with self._changed_lock:
            if changed == (key in self._changed):
                return
            (self._changed.add if changed else self._changed.discard)(key)
            self._changed_version += 1

    # ------------------------------------------------------------------ the collection

    def _collection_files(self, collection) -> _CollectionFiles:
        """The pictures of `collection` and their copies (videos are not used), built first (or again after a
        change) when needed."""
        version = getattr(collection, "version", None)

        def fresh(cached):
            return (cached is not None and version is not None and cached.records.name == collection.name
                    and cached.records.version == version)

        cached = self._files
        if fresh(cached):
            return cached
        with self._records_lock:
            cached = self._files
            if fresh(cached):
                return cached
            generation = self._generation
            # The version is read before the scan, so a write in between only makes the table look stale
            records = build_records(collection.name, version, collection.get(include=["metadatas"]))
            made = _CollectionFiles(records, MappingProxyType({k: tuple(v) for k, v in records.copies.items()}))
            with self._state_lock:
                if generation == self._generation:
                    self._files = made
            return made

    def records(self, collection) -> CollectionRecords:
        return self._collection_files(collection).records

    def _people_index(self):
        with self._index_lock:
            if self._index is None:
                from people_index import PeopleIndex
                self._index = PeopleIndex()
            return self._index

    def view(self, collection, reuse_stale=False, wait=True):
        """The PeopleView of `collection` (people_index), EMPTY_VIEW while the feature is not ready. `reuse_stale`
        (the faces or the library change all the time) reuses a view for up to STALE_SECONDS, but never past something
        the user did. `wait`: see PeopleIndex.view."""
        from people_index import EMPTY_VIEW
        if collection is None or self._use_models() is None:
            return EMPTY_VIEW
        records, files = self._collection_files(collection)
        people = self.people.snapshot()
        now, built = self._clock(), self._built
        stale = bool(reuse_stale and built is not None and built[1] == people.version and now - built[0] < STALE_SECONDS)
        if not stale:
            self._built = (now, people.version)
        # None: a collection without a version (not a CachedCollection), so nothing is reused
        files_version = None if records.version is None else (records.name, records.version)
        return self._people_index().view(self.faces.snapshot(), people, files, files_version, reuse_stale=stale,
                                         wait=wait)

    # ------------------------------------------------------------------ what is left to scan

    def _counts(self, collection) -> tuple:
        """(total, done, failed): the photos of the collection, those that were read and those that failed. Cached by
        the collection's and the face file's versions, so a status poll costs a dictionary lookup."""
        faces = self.faces
        faces.available  # opens the file first: opening bumps its version
        version = getattr(collection, "version", None)
        key = (faces, collection.name, version, faces.version) if version is not None else None
        cached = self._counts_cache
        if key is not None and cached is not None and cached[0] == key:
            return cached[1]
        files = self._collection_files(collection).files
        scanned = faces.scanned()
        done = failed = 0
        for file_key in files:
            ok = scanned.get(file_key)
            if ok:
                done += 1
            elif ok is not None:
                failed += 1
        counts = (len(files), done, failed)
        if key is not None:
            self._counts_cache = (key, counts)
        return counts

    def pending(self, collection) -> int:
        """Photos still to scan (0 when not ready); failed ones are not counted."""
        if collection is None or self._use_models() is None:
            return 0
        total, done, failed = self._counts(collection)
        return max(0, total - done - failed)

    def _files_there(self, collection, seconds=None):
        """Whether some pending photo (not one of a changed file) has a file that is there now. None when `seconds`
        ran out before an answer was found."""
        with self._changed_lock:
            changed = frozenset(self._changed)
        end = None if seconds is None else self._clock() + seconds
        there = {}  # drive or folder -> is it there: a missing one is asked about once

        def is_there(folder):
            if folder not in there:
                there[folder] = os.path.isdir(folder)
            return there[folder]

        records = self.records(collection)
        scanned = self.faces.scanned()
        for file_key, registry_keys in records.copies.items():
            if file_key in scanned or file_key in changed:
                continue
            for registry_key in registry_keys:
                if end is not None and self._clock() > end:
                    return None
                path = records.pictures[registry_key][0]
                drive, folder = os.path.splitdrive(path)[0], os.path.dirname(path)
                if (not drive or is_there(drive + os.sep)) and is_there(folder) and os.path.isfile(path):
                    return True
        return False

    def has_work(self, collection) -> bool:
        """Whether a scan would get anywhere now: a photo was not scanned and its file is there with the content it
        was indexed with, as far as the last run knows. False for the photos of an unplugged drive, which would be
        looked for at every start otherwise, and when the face file cannot be used."""
        if self.pending(collection) <= 0 or not self.faces.available:
            return False
        return bool(self._files_there(collection))

    def _reachable(self, collection) -> bool:
        """False when photos are pending and none could be read now (see has_work). Kept for REACH_CACHE_SECONDS and
        given REACH_BUDGET_SECONDS to look; a budget that ran out or any failure answers True, so a status poll never
        fails or stalls on it."""
        version = getattr(collection, "version", None)
        key = ((self.faces, collection.name, version, self.faces.version, self._changed_version)
               if version is not None else None)
        now = self._clock()
        cached = self._reach_cache
        if key is not None and cached is not None and cached[0] == key and now - cached[1] < REACH_CACHE_SECONDS:
            return cached[2]
        try:
            found = self._files_there(collection, REACH_BUDGET_SECONDS)
            answer = True if found is None else bool(found)
        except Exception as e:  # noqa: BLE001
            print(f"[Faces] Could not look for the files of the photos to scan: {type(e).__name__}")
            answer = True
        if key is not None:
            self._reach_cache = (key, now, answer)
        return answer

    # ------------------------------------------------------------------ status

    def stored(self) -> bool:
        """Whether data/faces holds anything (also while the feature is off). Opens nothing."""
        try:
            with os.scandir(self.folder) as entries:
                return next(entries, None) is not None
        except OSError:
            return False

    def status(self, collection, reuse_stale=False) -> dict:
        """What GET /people/status answers, without the task's state in "scan" (the route sets it). "faces" counts the
        clear faces of the collection, "people" everyone the user named. While the scan runs (or with `reuse_stale`:
        the library is being indexed) the view's numbers may be a little old, and it never waits for a view that
        another request is building, so a poll every 1.5 s stays cheap."""
        enabled = self.enabled
        out = {
            "available": self.available, "enabled": enabled, "ready": False,
            "assets": self.assets.status(check_load=enabled),
            "scan": {"total": 0, "done": 0, "failed": 0, "pending": 0, "state": "idle", "reachable": True},
            "people": 0, "faces": 0, "photos_with_faces": 0, "groups": 0, "questions": 0, "hidden": 0, "problem": None,
            "stored": self.stored(),
        }
        if not enabled:
            return out
        ready = self._use_models() is not None
        out["problem"] = self.people.problem
        if not ready:
            return out
        out["ready"] = True
        people = self.people.snapshot()
        out["people"] = len(people.people)
        # The faces can be found again: a damaged file of them is no loss to report
        if out["problem"] is None and self.faces.problem != "broken_file_moved":
            out["problem"] = self.faces.problem
        if collection is None:
            return out
        total, done, failed = self._counts(collection)
        pending = max(0, total - done - failed)
        out["scan"].update(total=total, done=done, failed=failed, pending=pending)
        # Not looked at while a scan is going on (it is reading them) or when nothing is pending
        if pending > 0 and not self.scanning():
            out["scan"]["reachable"] = self._reachable(collection)
        view = self.view(collection, reuse_stale=reuse_stale or self.scanning(), wait=False)
        files = self._collection_files(collection).files
        out.update(faces=view.clear_faces, photos_with_faces=view.photos_with_faces, groups=len(view.groups),
                   questions=len(view.questions),
                   hidden=sum(1 for hidden in people.hidden.values() if hidden.file_key in files))
        return out

    # ------------------------------------------------------------------ search and browse

    def filter_sets(self, collection, ids, reuse_stale=False) -> dict:
        """{person id: frozenset of the registry keys of their photos} for a people filter; a person who is not
        known, and any person while the feature is not ready, gets an empty set."""
        view = self.view(collection, reuse_stale=reuse_stale)
        return {person_id: view.files_of.get(person_id, frozenset()) for person_id in ids}

    def attach(self, results, collection, reuse_stale=False):
        """Adds result["people"] ([{"id", "name", "source"}], those the user confirmed first) to every image result
        whose file shows somebody who is named; touches nothing else. A search never waits for a view that another
        request is building, and with `reuse_stale` (the library is being indexed or looked through for faces) it
        takes the finished one as it is rather than grouping the faces again."""
        if collection is None or self._use_models() is None:
            return
        people = self.people.snapshot()
        if not people.people:
            return  # nobody is named: no view is needed
        view = self._people_index().finished(people.version) if reuse_stale else None
        if view is None:
            view = self.view(collection, wait=False)
        if not view.people_of:
            return
        for result in results:
            path = result.get("path")
            if not path or result.get("media_type") == "video":
                continue
            named = [{"id": person_id, "name": people.people[person_id].name, "source": source}
                     for person_id, source in view.people_of.get(MediaRegistry.key_for(path), ())
                     if person_id in people.people]
            if named:
                result["people"] = named

    def options(self, collection, reuse_stale=False) -> dict:
        """{"people_available", "people_count"} of the Filters panel; the count is of the people in at least one
        photo, the ones /people/list gives a viewer."""
        if self._use_models() is None:
            return {"people_available": False, "people_count": 0}
        people = self.people.snapshot()
        count = 0
        if people.people and collection is not None:
            counts = self.view(collection, reuse_stale=reuse_stale).counts
            count = sum(1 for person_id in people.people if person_id in counts and counts[person_id].photos)
        return {"people_available": True, "people_count": count}

    # ------------------------------------------------------------------ what the routes read

    def _rows(self, faces) -> Mapping:
        """{face id: row} of a FaceSnapshot, made once per snapshot."""
        cached = self._rows_cache
        if cached is None or cached[0] is not faces:
            cached = self._rows_cache = (faces, dict(zip(faces.ids, range(len(faces.ids)))))
        return cached[1]

    def _scene(self, collection, reuse_stale=False) -> _Scene:
        if collection is None or self._use_models() is None:
            raise NotReady()
        view = self.view(collection, reuse_stale=reuse_stale)
        records, files = self._collection_files(collection)
        faces = self.faces.snapshot()
        current_of = {stored: current for current, stored in view.decided_as.items()}
        return _Scene(records, files, faces, self.people.snapshot(), view, self._rows(faces), current_of)

    @staticmethod
    def _shown(scene, stored_id) -> str:
        """The id an answer names a decided face with: its current one, else the one it is stored under."""
        current = scene.current_of.get(stored_id)
        return current if current in scene.row_of else stored_id

    @staticmethod
    def _copies(records, file_key) -> list:
        """(registry key, path, record id) of the pictures of `records` that hold this file."""
        return [(key, records.pictures[key][0], records.pictures[key][2]) for key in records.copies.get(file_key, ())]

    def _copy(self, records, file_key, present) -> Optional[tuple]:
        """The first copy whose file is there; None when none is."""
        return next((copy for copy in self._copies(records, file_key) if present(copy[1])), None)

    def _face(self, scene, face_id) -> Optional[tuple]:
        """(file key, box, vector) of a face of the collection, named by its current id or the id its decision is
        stored under; None when it is not one."""
        row = scene.row_of.get(face_id)
        if row is None:
            decisions = [d for d in (scene.people.confirmed.get(face_id), scene.people.hidden.get(face_id)) if d]
            decisions.extend(scene.people.refused.get(face_id, ()))
            if not decisions:
                return None
            row = scene.row_of.get(scene.current_of.get(face_id))
            if row is None:  # the face file does not have it: what the decision kept
                kept = max(decisions, key=lambda d: d.at)
                return (kept.file_key, kept.box, kept.vector) if kept.file_key in scene.files else None
        if scene.faces.keys[row] not in scene.files:
            return None
        return scene.faces.keys[row], tuple(scene.faces.boxes[row].tolist()), scene.faces.vectors[row]

    def _covers(self, scene) -> dict:
        """{person id: the face that shows them}: the user's choice while it is theirs, else the clearest confirmed
        face, else the clearest one VBLIS found."""
        best = {}
        for face_id, (person, source) in scene.view.person_of.items():
            row = scene.row_of.get(face_id)
            if row is None or not scene.faces.clear[row] or scene.faces.keys[row] not in scene.files:
                continue
            rank = (source == "you", float(scene.faces.strength[row]))
            if person not in best or rank > best[person][0]:
                best[person] = (rank, face_id)
        covers = {person: face_id for person, (_, face_id) in best.items()}
        for person, chosen in scene.people.covers.items():
            shown = self._shown(scene, chosen)
            found = scene.view.person_of.get(shown)
            if found is not None and found[0] == person:
                covers[person] = shown
        return covers

    @staticmethod
    def _row(scene, person, covers, viewer) -> dict:
        """A PersonRow."""
        counts = scene.view.counts.get(person.id)
        row = {"id": person.id, "name": person.name, "photos": counts.photos if counts else 0,
               "cover": covers.get(person.id)}
        if not viewer:
            row.update(confirmed=counts.confirmed if counts else 0, auto=counts.auto if counts else 0,
                       maybe=counts.maybe if counts else 0)
        return row

    def person_row(self, collection, person, reuse_stale=False) -> dict:
        """The owner's PersonRow of a Person as they are now."""
        scene = self._scene(collection, reuse_stale)
        return self._row(scene, person, self._covers(scene), False)

    def _person_rows(self, scene, viewer) -> list:
        """Everybody, most photos first; a viewer only sees the people who are in a photo."""
        covers = self._covers(scene)
        rows = [self._row(scene, person, covers, viewer) for person in scene.people.people.values()]
        if viewer:
            rows = [row for row in rows if row["photos"]]
        rows.sort(key=lambda row: (-row["photos"], row["name"].casefold(), row["id"]))
        return rows

    def listing(self, collection, viewer=False, reuse_stale=False) -> dict:
        scene = self._scene(collection, reuse_stale)
        out = {"people": self._person_rows(scene, viewer)}
        if not viewer:
            out["groups"], out["questions"] = len(scene.view.groups), len(scene.view.questions)
        return out

    def suggest(self, collection, query, limit=8, viewer=False, reuse_stale=False) -> dict:
        """People whose name holds `query`, those that start with it first, then the most photos."""
        rows = self._person_rows(self._scene(collection, reuse_stale), viewer)
        text = unicodedata.normalize("NFKC", query).strip().casefold()
        if text:
            rows = [row for row in rows if text in row["name"].casefold()]
            rows.sort(key=lambda row: not row["name"].casefold().startswith(text))  # stable
        return {"people": rows[:limit]}

    def _open_faces(self, scene, group, present) -> list:
        """[(position in the group, face id, path)] of the faces of a group that are still unnamed and whose photo
        is there."""
        out = []
        for position, face_id in enumerate(group.faces):
            row = scene.row_of.get(face_id)
            if row is None or face_id in scene.view.person_of or face_id in scene.view.hidden_faces:
                continue
            copy = self._copy(scene.records, scene.faces.keys[row], present)
            if copy is not None:
                out.append((position, face_id, copy[1]))
        return out

    @staticmethod
    def _page(total, offset, limit) -> dict:
        return {"total": total, "offset": offset, "next_offset": offset + limit if offset + limit < total else None}

    def groups(self, collection, offset, limit, reuse_stale=False) -> dict:
        scene, present = self._scene(collection, reuse_stale), _Present()
        groups = []
        for group in scene.view.groups[offset:offset + limit]:
            faces = self._open_faces(scene, group, present)
            if faces:
                groups.append({"id": group.id, "count": len(faces), "faces": [face_id for _, face_id, _ in faces[:4]]})
        return {**self._page(len(scene.view.groups), offset, limit), "groups": groups}

    def group(self, collection, group_id, reuse_stale=False) -> dict:
        """One group, also the group of a question."""
        scene = self._scene(collection, reuse_stale)
        every = [*scene.view.groups, *(question.group for question in scene.view.questions)]
        group = next((g for g in every if g.id == group_id), None)
        faces = self._open_faces(scene, group, _Present()) if group is not None else []
        if not faces:
            raise NotFound(NO_GROUP)
        return {"id": group.id, "count": len(faces),
                "faces": [{"id": face_id, "sure": group.sure[position], "path": path}
                          for position, face_id, path in faces]}

    def questions(self, collection, offset, limit, reuse_stale=False) -> dict:
        scene, present = self._scene(collection, reuse_stale), _Present()
        covers = self._covers(scene)
        page = scene.view.questions[offset:offset + limit]
        asked = {question.person_id for question in page}
        known = {}  # person id -> [(rank, face id)] of their named faces, the cover first
        for face_id, (person, source) in scene.view.person_of.items():
            row = scene.row_of.get(face_id)
            if person in asked and row is not None and scene.faces.keys[row] in scene.files:
                rank = (face_id != covers.get(person), source != "you", -float(scene.faces.strength[row]), face_id)
                known.setdefault(person, []).append((rank, face_id))
        questions = []
        for question in page:
            person = scene.people.people.get(question.person_id)
            faces = [face_id for _, face_id, _ in self._open_faces(scene, question.group, present)]
            if person is None or not faces:
                continue
            theirs = []
            for _, face_id in sorted(known.get(person.id, ())):
                if self._copy(scene.records, scene.faces.keys[scene.row_of[face_id]], present) is not None:
                    theirs.append(face_id)
                    if len(theirs) == 4:
                        break
            questions.append({"group_id": question.group.id, "person": self._row(scene, person, covers, False),
                              "count": len(faces), "faces": faces[:12], "person_faces": theirs})
        return {**self._page(len(scene.view.questions), offset, limit), "questions": questions}

    def hidden(self, collection, offset, limit, reuse_stale=False) -> dict:
        """The hidden faces of the collection, the newest first."""
        scene, present = self._scene(collection, reuse_stale), _Present()
        entries = sorted((-entry.at, stored, entry.file_key) for stored, entry in scene.people.hidden.items()
                         if entry.file_key in scene.files)
        faces = []
        for _, stored, file_key in entries[offset:offset + limit]:
            copy = self._copy(scene.records, file_key, present)
            if copy is not None:
                current = scene.current_of.get(stored)
                faces.append({"id": current if current in scene.view.hidden_faces else stored, "path": copy[1]})
        return {**self._page(len(entries), offset, limit), "faces": faces}

    def person_faces(self, collection, person_id, state, offset, limit, viewer=False, date_of=None,
                     reuse_stale=False) -> dict:
        """One page of a person's faces: {"person", "state", "total", "offset", "next_offset", "entries"}, entries
        being (face id, source, record id, path) of those whose photo is there. Confirmed ones first, the newest
        decision first; then those VBLIS found (or, state "maybe", suggests) by the date of their photo, the newest
        first. `date_of(registry key)`: that date as text, or None."""
        scene = self._scene(collection, reuse_stale)
        person = scene.people.people.get(person_id)
        if person is None:
            raise NotFound(NO_PERSON)
        row = self._row(scene, person, self._covers(scene), viewer)
        if viewer and not row["photos"]:
            raise NotFound(NO_PERSON)
        entries = []  # (face id, source, file key)
        if state in ("all", "confirmed"):
            mine = sorted((-d.at, stored, d.file_key) for stored, d in scene.people.confirmed.items()
                          if d.person_id == person_id and d.file_key in scene.files)
            entries.extend((self._shown(scene, stored), "you", file_key) for _, stored, file_key in mine)
        found = []
        if state in ("all", "auto"):
            found = [(face_id, "auto") for face_id, (who, source) in scene.view.person_of.items()
                     if who == person_id and source == "auto"]
        elif state == "maybe" and not viewer:
            found = [(face_id, "maybe") for face_id, who in scene.view.maybe_of.items() if person_id in who]
        dated = []
        for face_id, source in found:
            face_row = scene.row_of.get(face_id)
            if face_row is None or scene.faces.keys[face_row] not in scene.files:
                continue
            file_key = scene.faces.keys[face_row]
            date = date_of(scene.files[file_key][0]) if date_of is not None else None
            dated.append((date or "", face_id, source, file_key))
        dated.sort(key=lambda item: item[1])
        dated.sort(key=lambda item: item[0], reverse=True)  # stable; the undated ones last
        entries.extend((face_id, source, file_key) for _, face_id, source, file_key in dated)
        present = _Present()
        page = []
        for face_id, source, file_key in entries[offset:offset + limit]:
            copy = self._copy(scene.records, file_key, present)
            if copy is not None:
                page.append((face_id, source, copy[2], copy[1]))
        return {"person": row, "state": state, **self._page(len(entries), offset, limit), "entries": page}

    def in_photo(self, collection, path, viewer=False, reuse_stale=False) -> dict:
        """The faces of one photo of the collection; none for a photo that was not scanned."""
        scene = self._scene(collection, reuse_stale)
        picture = scene.records.pictures.get(MediaRegistry.key_for(path))
        if picture is None:
            return {"faces": []}
        file_key = picture[1]
        rows = scene.faces.rows_of.get(file_key, ())
        listed = [(scene.faces.ids[row], scene.faces.boxes[row].tolist(), bool(scene.faces.clear[row]))
                  for row in rows]
        # Confirmed faces the scan of this photo does not have any more
        missing = [(stored, list(d.box), False) for stored, d in scene.people.confirmed.items()
                   if d.file_key == file_key and self._shown(scene, stored) not in scene.row_of]
        if missing and (rows or file_key in self.faces.scanned()):
            listed.extend(missing)

        def name(person_id):
            person = scene.people.people.get(person_id)
            return None if person is None else {"id": person.id, "name": person.name}

        faces = []
        for face_id, box, clear in listed:
            hidden = face_id in scene.view.hidden_faces or face_id in scene.people.hidden
            found = None if hidden else scene.view.person_of.get(face_id)
            person = name(found[0]) if found is not None else None
            face = {"id": face_id, "box": [value / 10000 for value in box], "clear": clear, "person": person,
                    "source": found[1] if person is not None else None}
            if viewer:
                if person is None:
                    continue
            else:
                guesses = () if person is not None or hidden else scene.view.maybe_of.get(face_id, ())
                face["maybe"] = [guess for guess in map(name, guesses) if guess is not None]
                face["hidden"] = hidden
            faces.append(face)
        faces.sort(key=lambda face: (face["box"][0], face["box"][1], face["id"]))  # as they are read
        return {"faces": faces}

    # ------------------------------------------------------------------ the small pictures of faces

    def _face_place(self, collection, face_id, viewer, reuse_stale) -> tuple:
        """(copies, box) of a face; a viewer only of one that has a name. NotFound otherwise, in the same words
        whether there is no such face or it is not for this caller."""
        if viewer:
            scene = self._scene(collection, reuse_stale)
            found = scene.view.person_of.get(face_id)
            if found is None or found[0] not in scene.people.people:
                raise NotFound(NO_FACE)
        else:  # the owner sees every face: no view is needed
            if collection is None or self._use_models() is None:
                raise NotReady()
            records, files = self._collection_files(collection)
            faces = self.faces.snapshot()
            scene = _Scene(records, files, faces, self.people.snapshot(), None, self._rows(faces), {})
        face = self._face(scene, face_id)
        copies = self._copies(scene.records, face[0]) if face is not None else []
        if not copies:
            raise NotFound(NO_FACE)
        return copies, face[1]

    def crop(self, collection, face_id, size, viewer=False, reuse_stale=False, allowed=None) -> bytes:
        """The square JPEG of a face (face_engine.crop), kept in data/faces/crops. `allowed(path)` raises when the
        caller may not have this file; it is asked before the kept picture is looked at."""
        if _FACE_ID_RE.fullmatch(face_id) is None or size not in CROP_SIZES:
            raise NotFound(NO_FACE)
        generation = self._generation  # before the face is looked up: a removal after this makes the write stale
        copies, box = self._face_place(collection, face_id, viewer, reuse_stale)
        present = _Present()
        there = next((copy[1] for copy in copies if present(copy[1])), None)
        path = there or copies[0][1]
        if allowed is not None:
            allowed(path)
        kept = self.folder / CROPS_FOLDER / f"{face_id}-{size}.jpg"
        try:
            return kept.read_bytes()
        except OSError:
            pass
        if there is None:
            raise NotFound(NO_FACE)
        try:
            import face_engine  # cv2 is only imported when a picture has to be made
            data = face_engine.crop(path, box, size)
        except Exception as e:  # noqa: BLE001 (its text may hold the path)
            print(f"[Faces] Could not make the picture of a face: {type(e).__name__}")
            raise NotFound(NO_FACE) from None
        self._keep_crop(kept, data, generation)
        return data

    def _keep_crop(self, path, data, generation):
        """Writes a crop, unless the feature was turned off, its data deleted or photos removed meanwhile."""
        temp = path.with_name(f"{path.name}.{threading.get_ident()}.tmp")
        with self._files_lock:
            if self._stores_closed or self._closed or not self.enabled or generation != self._generation:
                return
            try:
                path.parent.mkdir(parents=True, exist_ok=True)
                temp.write_bytes(data)
                os.replace(temp, path)
            except OSError as e:
                print(f"[Faces] Could not keep the picture of a face: {type(e).__name__}")
                try:
                    temp.unlink()
                except OSError:
                    pass

    # ------------------------------------------------------------------ what the user decides

    @contextmanager
    def _writing(self):
        """Around every write of the people file. A ValueError of the store becomes Invalid and its KeyError
        NotFound, so that no other error of those kinds reaches an answer."""
        if self._use_models() is None:
            raise NotReady()
        with self._files_lock:
            if self._stores_closed or not self.enabled:
                raise NotReady()
            try:
                yield
            except ValueError as e:
                raise Invalid(str(e)) from None
            except KeyError:
                raise NotFound(NO_PERSON) from None

    def _refresh(self, collection, reuse_stale):
        """Builds the view before a write answers, so that whatever is read next shows the change."""
        try:
            self.view(collection, reuse_stale=reuse_stale)
        except Exception as e:  # noqa: BLE001 (the change is saved; the next read tries again)
            print(f"[Faces] Could not update the view after a change: {type(e).__name__}")

    def _refs(self, scene, face_ids) -> list:
        """The FaceRefs of `face_ids`, all of them or NotFound. Each is written under the id its decision is stored
        under, with the box and vector of the face as it is now."""
        present = _Present()
        refs = []
        for face_id in dict.fromkeys(face_ids):
            face = self._face(scene, face_id)
            copies = self._copies(scene.records, face[0]) if face is not None else []
            if not copies:
                raise NotFound("Some of these faces are not there any more.")
            file_key, box, vector = face
            copy = self._copy(scene.records, file_key, present) or copies[0]
            refs.append(FaceRef(scene.view.decided_as.get(face_id, face_id), file_key, box, vector, copy[1]))
        return refs

    def assign(self, collection, face_ids, person_id=None, name=None, reuse_stale=False) -> tuple:
        """(Change, created): the faces are this person. A name somebody has is that person."""
        scene = self._scene(collection, reuse_stale)
        if person_id is not None and person_id not in scene.people.people:
            raise NotFound(NO_PERSON)
        refs = self._refs(scene, face_ids)
        created = False
        with self._writing():
            if person_id is not None:
                change = self.people.assign(person_id, refs)
            else:
                try:
                    change = self.people.create(name, refs)
                    created = True
                except DuplicateName as e:
                    change = self.people.assign(e.person.id, refs)
        self._refresh(collection, reuse_stale)
        return change, created

    def refuse(self, collection, face_ids, person_id, reuse_stale=False):
        scene = self._scene(collection, reuse_stale)
        if person_id not in scene.people.people:
            raise NotFound(NO_PERSON)
        refs = self._refs(scene, face_ids)
        with self._writing():
            change = self.people.refuse(person_id, refs)
        self._refresh(collection, reuse_stale)
        return change

    def hide(self, collection, face_ids, reuse_stale=False):
        refs = self._refs(self._scene(collection, reuse_stale), face_ids)
        with self._writing():
            change = self.people.hide(refs)
        self._refresh(collection, reuse_stale)
        return change

    def unhide(self, collection, face_ids, reuse_stale=False):
        scene = self._scene(collection, reuse_stale)
        stored = []
        for face_id in dict.fromkeys(face_ids):
            known = scene.view.decided_as.get(face_id, face_id)
            if known not in scene.people.hidden and self._face(scene, face_id) is None:
                raise NotFound("Some of these faces are not there any more.")
            stored.append(known)
        with self._writing():
            change = self.people.unhide(stored)
        self._refresh(collection, reuse_stale)
        return change

    def undo(self, collection, token, reuse_stale=False):
        """NotFound for an unknown or used token, people_store.Changed when a later change is in the way."""
        with self._writing():
            try:
                self.people.undo(token)
            except KeyError:
                raise NotFound("There is nothing to undo.") from None
        self._refresh(collection, reuse_stale)

    def rename(self, collection, person_id, name, reuse_stale=False):
        with self._writing():
            change = self.people.rename(person_id, name)
        self._refresh(collection, reuse_stale)
        return change

    def set_cover(self, collection, person_id, face_id, reuse_stale=False):
        scene = self._scene(collection, reuse_stale)
        if person_id not in scene.people.people:
            raise NotFound(NO_PERSON)
        if face_id is not None:
            found = scene.view.person_of.get(face_id)
            if found is None or found[0] != person_id:
                raise NotFound("That face is not this person's.")
            face_id = scene.view.decided_as.get(face_id, face_id)
        with self._writing():
            change = self.people.set_cover(person_id, face_id)
        self._refresh(collection, reuse_stale)
        return change

    def merge(self, collection, source_id, into_id, reuse_stale=False):
        with self._writing():
            change = self.people.merge(source_id, into_id)
        self._refresh(collection, reuse_stale)
        return change

    def delete_person(self, collection, person_id, reuse_stale=False):
        with self._writing():
            change = self.people.delete(person_id)
        self._refresh(collection, reuse_stale)
        return change

    # ------------------------------------------------------------------ forgetting

    def forget_files(self, collection):
        """Deletes the found faces and the face pictures of photos that are not in `collection` (None: of all), also
        while the feature is off. What the user decided stays. Makes no file that is not there. Nothing is touched
        on a read-only copy: what its folder holds is of another library."""
        if not self.available:
            return
        self.removals += 1
        has_faces = (self.folder / FACES_FILE).is_file()
        crops = self.folder / CROPS_FOLDER
        if not has_faces and not crops.is_dir():
            return
        with self._state_lock:
            self._generation += 1  # a picture that is being made now is not kept
            self._files = None
        keep = set() if collection is None else set(self._collection_files(collection).files)
        with self._files_lock:
            if self._stores_closed or self._closed:
                return
            if has_faces:
                self.faces.prune(keep)
            self._drop_crops(crops, keep, has_faces)

    def _drop_crops(self, folder, keep, has_faces):
        """Removes the crops of faces that are neither in the face file nor decided about in a file of `keep`."""
        try:
            with os.scandir(folder) as entries:
                names = [entry.name for entry in entries]
        except OSError:
            return
        if not names:
            return
        ids = set()
        if has_faces:
            snapshot = self.faces.snapshot()
            ids = {face_id for face_id, key in zip(snapshot.ids, snapshot.keys) if key in keep}
        if (self.folder / PEOPLE_FILE).is_file():
            people = self.people.snapshot()
            ids.update(face_id for face_id, d in people.confirmed.items() if d.file_key in keep)
            ids.update(face_id for face_id, d in people.hidden.items() if d.file_key in keep)
            ids.update(face_id for face_id, ds in people.refused.items() if any(d.file_key in keep for d in ds))
        for name in names:
            if name.endswith(".jpg") and name.split("-", 1)[0] in ids:
                continue
            try:
                os.unlink(folder / name)
            except OSError as e:
                print(f"[Faces] Could not delete the picture of a face: {type(e).__name__}")

    def reset(self):
        """The collection was switched, cleared or deleted: the cached files and the view are made again (the faces
        and what the user made stay)."""
        with self._state_lock:
            self._generation += 1
            self._files = None
        self._counts_cache = None
        self._reach_cache = None
        self._built = None
        with self._changed_lock:
            self._changed.clear()
            self._changed_version += 1
        with self._index_lock:
            if self._index is not None:
                self._index.reset()

    def delete_all(self):
        """Turns the feature off and deletes everything it wrote: the folder data/faces (the faces, the people, their
        backups and small pictures) and the two model files. RuntimeError while a scan or a download runs (the route
        cancels them first), and when something could not be deleted."""
        with self._scan_lock:
            if self._scan_runs:
                raise RuntimeError("VBLIS is finding faces right now. Cancel that first.")
            if self._deleting:
                raise RuntimeError("The face data is being deleted already.")
            if self.assets.status(check_load=False)["state"] == "downloading":
                raise RuntimeError("The face models are being downloaded. Cancel the download first.")
            self._deleting = True
        try:
            self.set_enabled(False)
            problems = []
            with self._files_lock:
                # An open file cannot be deleted on Windows. The closed stores stay: they create no file, so a
                # request that is still under way cannot bring the folder back (set_enabled(True) opens new ones)
                self._stores_closed = True
                self.faces.close()
                self.people.close()
                try:
                    problem = _delete_folder(self.folder)
                    if problem:
                        problems.append(problem)
                finally:
                    self._engine_used = None
                    self._rows_cache = None
                    self.reset()
            try:
                self.assets.remove()
            except RuntimeError as e:
                problems.append(str(e))
            if problems:
                raise RuntimeError(" ".join(problems))
        finally:
            with self._scan_lock:
                self._deleting = False

    def close(self):
        self._closed = True
        self.assets.cancel_download()
        self.faces.close()
        self.people.close()


# ---------------------------------------------------------------------- deleting

def _is_link(info: os.stat_result) -> bool:
    """A symbolic link or a Windows junction (from os.lstat): deleted itself, never entered."""
    mount_point = getattr(stat, "IO_REPARSE_TAG_MOUNT_POINT", None)
    return stat.S_ISLNK(info.st_mode) or (mount_point is not None and getattr(info, "st_reparse_tag", 0) == mount_point)


def _delete_tree(path):
    """Deletes what it can of `path` without following a link; what cannot be deleted stays."""
    try:
        info = os.lstat(path)
        if _is_link(info):
            try:
                os.unlink(path)
            except OSError:
                os.rmdir(path)  # a link to a folder, on Windows
        elif stat.S_ISDIR(info.st_mode):
            with os.scandir(path) as entries:
                children = [entry.path for entry in entries]
            for child in children:
                _delete_tree(child)
            os.rmdir(path)
        else:
            os.unlink(path)
    except OSError:
        pass  # _delete_folder looks whether anything is left


def _delete_folder(folder):
    """Deletes `folder` with everything in it, trying for DELETE_SECONDS while something holds a file open. None when
    it is gone, else a sentence that says why not (without a path). A folder that is itself a link is left alone:
    where it leads may hold anything."""
    try:
        if _is_link(os.lstat(folder)):
            return ("The face data folder is a link to another folder, so VBLIS did not delete through it. Delete the "
                    "files in that folder yourself.")
    except FileNotFoundError:
        return None
    except OSError:
        pass
    end = time.monotonic() + DELETE_SECONDS
    while True:
        _delete_tree(folder)
        if not os.path.lexists(folder):
            return None
        if time.monotonic() >= end:
            return ("Some face data could not be deleted because a file is in use. Close other programs that may have "
                    "it open and try again.")
        time.sleep(0.1)
