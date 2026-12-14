"""The character search, behind one object: `indexer.characters`, a CharacterService.

It owns what the user made (character_store), the descriptions (character_features), the asset files
(character_assets) and the index that says which file shows which character (character_index). Constructing it opens
no file and imports neither torch nor onnxruntime; the catalogue, the head and the counter-examples load on first use.

Off means off: while `enabled` is False nothing is downloaded, read, tagged, attached or offered, and every read
method answers as if the feature did not exist. A failure in here must never fail a search, an indexing run or the
filter panel: the callers catch it, log `[Characters] ...` and go on without characters."""
import hashlib
import os
import threading
import time
import unicodedata
from contextlib import contextmanager
from pathlib import Path
from typing import Mapping, NamedTuple, Optional

from character_assets import CharacterAssets
from character_features import FeatureStore
from character_head import OWN_MIN_EXAMPLES
from character_groups import SURE, LookAlikes
from character_index import CharacterIndex, EMPTY_VIEW, frame_ms_of
from character_store import CharacterStore, file_key
from media_registry import MediaRegistry

ENV_SWITCH = "ANIME_CHARACTERS"  # "True" / "False" in .env, through settings_store.update_env
STORE_FILE = "characters.sqlite3"
FEATURES_FILE = "features.sqlite3"
FEATURES_FOLDER = "characters"
_ON = ("true", "1", "yes", "on")

REACH_CACHE_SECONDS = 15.0   # how long the answer "can any pending file be made now" is kept (status is polled every 1.5 s)
REACH_BUDGET_SECONDS = 1.0   # looking for a file takes longer than this (a slow drive): give up and answer yes

GROUP_PREVIEW = 4   # pictures a group shows in the list of Unrecognized
OTHERS = "others"   # the id of the hidden pictures that are in no group


class NotReady(RuntimeError):
    """The feature is off or its files are not there (the routes answer 409 not_ready)."""


class DuplicateName(ValueError):
    """The user already has a character with that name (the routes answer 409 duplicate_name)."""


def _name_key(name: str) -> str:
    return unicodedata.normalize("NFKC", name).casefold()


class _UnknownGroup(NamedTuple):
    id: str
    members: tuple   # (feature key, path, sure) of every picture, the most typical first


class _UnknownGroups(NamedTuple):
    summary: dict                      # what GET /characters/unknown answers
    by_id: Mapping[str, _UnknownGroup]


class CharacterService:
    def __init__(self, data_dir, cache_dir, model_manager, assets=None, clock=time.monotonic):
        self.model_manager = model_manager
        self._clock = clock
        self.store = CharacterStore(Path(data_dir) / STORE_FILE)
        self.assets = assets if assets is not None else CharacterAssets()
        self._features_path = Path(cache_dir) / FEATURES_FOLDER / FEATURES_FILE
        self._lock = threading.RLock()        # the lazily made feature store and index
        self._parts = None                    # the assets.Bundle the two below were made for
        self._features: Optional[FeatureStore] = None
        self._index: Optional[CharacterIndex] = None
        self._tag_lock = threading.Lock()
        self._tag_runs = 0
        self._tag_idle = threading.Event()
        self._tag_idle.set()
        self._listing_cache = None            # (view, bundle, store version, listing)
        self._groups_lock = threading.Lock()  # one computation of the look-alike groups at a time
        self._look_alikes = None              # (bundle, LookAlikes)
        self._groups_cache = None             # (view, bundle, store version, _UnknownGroups)
        self._changed_lock = threading.Lock()
        self._changed = set()               # feature keys a tagging run found changed on disk (memory only)
        self._changed_version = 0             # bumped when that set changes
        self._reach_cache = None              # (key, time, answer) of _reachable

    # ------------------------------------------------------------------ state

    @property
    def enabled(self) -> bool:
        return os.environ.get(ENV_SWITCH, "").strip().lower() in _ON

    def set_enabled(self, on: bool):
        """Turns the feature on or off: in the environment at once and in .env for the next start (a failed write to
        .env is logged and does not stop it). Turning it off cancels a running download and keeps every file."""
        on = bool(on)
        os.environ[ENV_SWITCH] = str(on)
        try:
            import settings_store
            settings_store.update_env({ENV_SWITCH: str(on)})
        except Exception as e:  # noqa: BLE001
            print(f"[Characters] Could not save the anime characters setting: {e}")
        if not on:
            self.assets.cancel_download()

    def _loaded(self):
        """The asset Bundle when the feature is on and its files load; None otherwise."""
        if not self.enabled:
            return None
        return self.assets.loaded()

    @property
    def ready(self) -> bool:
        """On, with the asset files there and loading."""
        return self._loaded() is not None

    def _make(self):
        """(bundle, features, index) for the loaded files, made once per bundle; None when not ready."""
        bundle = self._loaded()
        if bundle is None:
            return None
        with self._lock:
            if self._parts is not bundle:
                if self._features is not None:
                    self._features.close()
                self._features = FeatureStore(self._features_path, bundle.head.sha)
                self._index = CharacterIndex(self.store, self._features, bundle.head, bundle.negatives)
                self._parts = bundle
                self._listing_cache = None
                self._groups_cache = None
                self._forget_changed()
            return bundle, self._features, self._index

    @property
    def features(self) -> Optional[FeatureStore]:
        """The description store, made once the head is loaded; None while the feature is not ready."""
        made = self._make()
        return made[1] if made else None

    @property
    def index(self) -> Optional[CharacterIndex]:
        made = self._make()
        return made[2] if made else None

    def _view(self, collection, reuse_stale=False, wait=True):
        """(view, bundle) of the collection, or None when the feature is not ready. `wait`: see CharacterIndex.view."""
        if collection is None:
            return None
        made = self._make()
        if made is None:
            return None
        return made[2].view(collection, reuse_stale=reuse_stale, wait=wait), made[0]

    # ------------------------------------------------------------------ tagging bookkeeping

    @contextmanager
    def tagging(self):
        """Held by character_tagger.run: remove() refuses meanwhile."""
        with self._tag_lock:
            self._tag_runs += 1
            self._tag_idle.clear()
        try:
            yield
        finally:
            with self._tag_lock:
                self._tag_runs -= 1
                if self._tag_runs == 0:
                    self._tag_idle.set()

    @property
    def is_tagging(self) -> bool:
        return not self._tag_idle.is_set()

    def wait_tagging_idle(self, timeout=None) -> bool:
        """Waits until no tagging runs (after the route cancelled it); False on a timeout."""
        return self._tag_idle.wait(timeout)

    def remove(self):
        """Deletes the downloaded files and the descriptions (never what the user made). RuntimeError while a
        tagging task or a download runs: the route cancels them first."""
        if self.is_tagging:
            raise RuntimeError("VBLIS is looking for anime characters in the pictures right now. Cancel that first.")
        self.assets.remove()
        with self._lock:
            if self._features is not None:
                self._features.close()
            self._features = self._index = self._parts = None
            self._listing_cache = None
            self._groups_cache = None
            self._forget_changed()
        for suffix in ("", "-wal", "-shm"):
            try:
                os.remove(str(self._features_path) + suffix)
            except FileNotFoundError:
                pass
            except OSError as e:
                print(f"[Characters] Could not delete {self._features_path}{suffix}: {e}")

    def reset(self):
        """The collection was switched, cleared or deleted."""
        with self._lock:
            if self._index is not None:
                self._index.reset()
            self._listing_cache = None
            self._groups_cache = None
            self._forget_changed()

    def close(self):
        self.assets.cancel_download()
        self.store.close()
        with self._lock:
            if self._features is not None:
                self._features.close()

    # ------------------------------------------------------------------ names

    def _describe(self, character_id, snapshot, catalog) -> Optional[dict]:
        """{"id", "en", "zh", "name", "own"} of a character, None when it is not known."""
        own = snapshot.own.get(character_id)
        if own is not None:
            return {"id": character_id, "en": None, "zh": None, "name": own.name, "own": True}
        listed = catalog.describe(character_id)
        if listed is None:
            return None
        names = snapshot.names.get(character_id)
        return {"id": character_id, "en": listed["en"], "zh": listed["zh"], "name": names[0] if names else None,
                "own": False}

    def _characters_of(self, view, path, snapshot, catalog) -> list:
        found = view.characters_of.get(MediaRegistry.key_for(path), ())
        out = []
        for character_id, source in found:
            character = self._describe(character_id, snapshot, catalog)
            if character is not None:
                character["source"] = source
                out.append(character)
        return out

    def _maybe_of(self, view, path, snapshot, catalog) -> list:
        """The characters a picture may show as well (CharacterView.maybe), best first, shaped like those of
        _characters_of without "source"."""
        out = []
        for character_id in view.maybe.get(MediaRegistry.key_for(path), ()):
            character = self._describe(character_id, snapshot, catalog)
            if character is not None:
                out.append(character)
        return out

    # ------------------------------------------------------------------ status

    def pending(self, collection) -> int:
        """Descriptions still to make for the collection (0 when not ready); failed ones are not counted."""
        made = self._make() if collection is not None else None
        if made is None:
            return 0
        total, done, failed = made[2].tagging_counts(collection)
        return max(0, total - done - failed)

    def note_changed(self, key, changed: bool):
        """Called by the tagging run for every file it looked at: `changed` says the file is there but no longer holds
        what was indexed (a re-sync of its folder gives it another key). Such a key is not offered again (has_work,
        status "reachable"); a run still scans it, and when it holds its content again the key leaves the set."""
        with self._changed_lock:
            if changed == (key in self._changed):
                return
            (self._changed.add if changed else self._changed.discard)(key)
            self._changed_version += 1

    def _forget_changed(self):
        with self._changed_lock:
            if self._changed:
                self._changed.clear()
                self._changed_version += 1
        self._reach_cache = None

    def _files_there(self, collection, seconds=None):
        """Whether some pending description (not one of a changed file) has a file that is there now. None when
        `seconds` ran out before an answer was found."""
        made = self._make()
        if made is None:
            return False
        with self._changed_lock:
            changed = frozenset(self._changed)
        end = None if seconds is None else self._clock() + seconds
        there = {}  # drive or folder -> is it there: a missing one is asked about once

        def is_there(folder):
            if folder not in there:
                there[folder] = os.path.isdir(folder)
            return there[folder]

        for key, path in made[2].pending_paths(collection):
            if key in changed:
                continue
            if end is not None and self._clock() > end:
                return None
            drive, folder = os.path.splitdrive(path)[0], os.path.dirname(path)
            if (not drive or is_there(drive + os.sep)) and is_there(folder) and os.path.isfile(path):
                return True
        return False

    def has_work(self, collection) -> bool:
        """Whether a tagging task would get anywhere now: a description is missing and its file is there with the
        content it was indexed with, as far as the last run knows. False for the pictures of an unplugged drive, which
        would be looked for at every start otherwise, and for files a run found changed."""
        if self.pending(collection) <= 0:
            return False
        return bool(self._files_there(collection))

    def _reachable(self, collection, features) -> bool:
        """False when descriptions are pending and none could be made now (see has_work). Kept for
        REACH_CACHE_SECONDS per collection, collection version and feature store version, and given REACH_BUDGET_SECONDS
        to look; a budget that ran out or any failure answers True (the old behaviour), so a status poll never fails
        or stalls on it."""
        version = getattr(collection, "version", None)
        key = (collection.name, version, features.version, self._changed_version) if version is not None else None
        now = self._clock()
        cached = self._reach_cache
        if key is not None and cached is not None and cached[0] == key and now - cached[1] < REACH_CACHE_SECONDS:
            return cached[2]
        try:
            found = self._files_there(collection, REACH_BUDGET_SECONDS)
            answer = True if found is None else bool(found)
        except Exception as e:  # noqa: BLE001
            print(f"[Characters] Could not look for the files of the pictures to look through: {e}")
            answer = True
        if key is not None:
            self._reach_cache = (key, now, answer)
        return answer

    def status(self, collection, reuse_stale=False) -> dict:
        """What GET /characters/status answers, without "task" (the route adds the task's state to "tagging").
        While tagging runs (or with `reuse_stale`: the library is being indexed) the counts of the characters may be
        up to 10 seconds old, so a poll every 1.5 s stays cheap."""
        enabled = self.enabled
        out = {
            "enabled": enabled, "ready": False, "assets": self.assets.status(check_load=enabled),
            "tagging": {"total": 0, "done": 0, "failed": 0, "pending": 0, "state": "idle", "reachable": True},
            "characters": 0, "tagged_files": 0, "own": [], "names": {}, "names_of": [], "problem": None,
        }
        if not enabled:
            return out
        made = self._make()
        out["problem"] = self.store.problem
        if made is None:
            return out
        out["ready"] = True
        bundle, features, index = made
        snapshot = self.store.snapshot()
        # The descriptions are only a cache: one that was damaged is made again, nothing of the user's is lost
        if out["problem"] is None and features.problem != "broken_file_moved":
            out["problem"] = features.problem
        names = {cid: list(items) for cid, items in snapshot.names.items() if items}
        out["names"] = names
        out["names_of"] = []
        for cid, items in names.items():
            character = self._describe(cid, snapshot, bundle.catalog)
            if character is not None:
                out["names_of"].append({**character, "names": list(items)})
        view = EMPTY_VIEW
        if collection is not None:
            total, done, failed = index.tagging_counts(collection)
            pending = max(0, total - done - failed)
            out["tagging"].update(total=total, done=done, failed=failed, pending=pending)
            # "reachable" says whether a tagging task could make any of the pending descriptions now; not looked at
            # while a run is going on (it is making them) or when nothing is pending
            if pending > 0 and not self.is_tagging:
                out["tagging"]["reachable"] = self._reachable(collection, features)
            view = index.view(collection, reuse_stale=reuse_stale or self.is_tagging)
        out["characters"] = len(view.counts)
        out["tagged_files"] = len(view.characters_of)
        out["own"] = [self._own_row(own, view) for own in snapshot.own.values()]
        return out

    @staticmethod
    def _own_row(own, view) -> dict:
        return {"id": own.id, "name": own.name, "series": own.series, "count": view.counts.get(own.id, 0),
                "examples": view.examples.get(own.id, 0), "needed": OWN_MIN_EXAMPLES}

    def own_summary(self, collection, character_id) -> Optional[dict]:
        """{"id", "name", "examples", "needed"} of an own character (what POST /characters/fix and /own answer as
        "own"); None for a listed character or an unknown id."""
        own = self.store.snapshot().own.get(character_id)
        if own is None:
            return None
        got = self._view(collection)
        view = got[0] if got else EMPTY_VIEW
        return {"id": own.id, "name": own.name, "examples": view.examples.get(own.id, 0), "needed": OWN_MIN_EXAMPLES}

    # ------------------------------------------------------------------ reading

    def filter_sets(self, collection, ids, reuse_stale=False) -> dict:
        """{character id: frozenset of the registry keys of the files that show it}; an unknown id gets an empty set."""
        got = self._view(collection, reuse_stale)
        files_of = got[0].files_of if got else {}
        return {cid: files_of.get(cid, frozenset()) for cid in ids}

    def tagged_frames(self, collection, ids, reuse_stale=False) -> dict:
        """{video registry key: record ids of the frames that show any of these characters}."""
        got = self._view(collection, reuse_stale)
        if got is None:
            return {}
        ids = list(ids)
        out = {}
        for video_key, per_character in got[0].frames_of.items():
            frames = [per_character[cid] for cid in ids if cid in per_character]
            if frames:
                out[video_key] = frozenset().union(*frames)
        return out

    def attach(self, results, collection, reuse_stale=False):
        """Adds result["characters"] (the character, then "source": "auto" or "you") to every result whose file
        shows any, result["maybe"] (up to 3 more characters it may show, best first, without "source") to every
        result whose file may show more than its names, and result["no_character"] = True to every result whose file
        is a photo or a landscape that shows none; touches nothing but the result dicts it was given. A search never
        waits for a view that another request is building: it gets the last one."""
        got = self._view(collection, reuse_stale, wait=False)
        if got is None:
            return
        view, bundle = got
        if not view.characters_of and not view.scenes and not view.maybe:
            return
        snapshot = self.store.snapshot()
        for result in results:
            path = result.get("path") if isinstance(result, dict) else None
            if not isinstance(path, str) or not path:
                continue
            characters = self._characters_of(view, path, snapshot, bundle.catalog)
            if characters:
                result["characters"] = characters
            elif view.scenes and MediaRegistry.key_for(path) in view.scenes:
                result["no_character"] = True
            if view.maybe:
                maybe = self._maybe_of(view, path, snapshot, bundle.catalog)
                if maybe:
                    result["maybe"] = maybe

    def options(self, collection, reuse_stale=False) -> dict:
        """{"characters_available", "character_count"}: what the Filters panel needs to offer the characters; the
        count is the number of characters `listing` lists."""
        got = self._view(collection, reuse_stale)
        if got is None:
            return {"characters_available": False, "character_count": 0}
        view, bundle = got
        listing = self._listing_of(view, bundle, self.store.snapshot())
        return {"characters_available": True, "character_count": len(listing["characters"])}

    def listing(self, collection, reuse_stale=False) -> dict:
        """What GET /characters/list answers: every character with its files (listed ones with at least one) and the
        user's own ones, the series they are in, and every series of the catalogue (docs/characters-window-spec.md)."""
        got = self._view(collection, reuse_stale)
        if got is None:
            return {"available": False, "characters": [], "series": [], "all_series": []}
        return self._listing_of(got[0], got[1], self.store.snapshot())

    def _listing_of(self, view, bundle, snapshot) -> dict:
        cached = self._listing_cache
        # The view and the bundle by identity (the cache holds them, so an address is never reused)
        if cached is None or cached[0] is not view or cached[1] is not bundle or cached[2] != snapshot.version:
            cached = self._listing_cache = (view, bundle, snapshot.version,
                                            self._build_listing(view, bundle.catalog, snapshot))
        return cached[3]

    @staticmethod
    def _build_listing(view, catalog, snapshot) -> dict:
        series_of_text = {}  # normalised English or Chinese name of a catalogue series -> its tag
        for tag, entry in catalog.series.items():
            for text in (entry["en"], entry["zh"]):
                if text:
                    series_of_text.setdefault(catalog.normalize(text), tag)
        made_up = {}  # "own:<normalised text>" -> the text of the first spelling
        in_series = set()
        rows = []

        def sort_name(item):
            return (item["name"] or item["zh"] or item["en"] or "").casefold()

        def add(character_id, listed, own):
            mine = snapshot.names.get(character_id, ())
            if own is None:
                series = list(listed.series)
            else:
                text, series = own.series.strip(), []
                key = catalog.normalize(text)
                if key:
                    tag = series_of_text.get(key)
                    if tag is None:
                        tag = "own:" + key
                        made_up.setdefault(tag, text)
                    series = [tag]
            in_series.update(series)
            rows.append({
                "id": character_id,
                "en": None if own else listed.en, "zh": None if own else listed.zh,
                "name": own.name if own else (mine[0] if mine else None), "own": own is not None,
                "count": view.counts.get(character_id, 0), "preview": view.previews.get(character_id),
                "series": series, "names": [] if own else list(listed.names), "mine": list(mine),
                "series_text": own.series if own else None,
                "examples": view.examples.get(character_id, 0) if own else None,
                "needed": OWN_MIN_EXAMPLES if own else None,
            })

        for character_id in view.counts:
            listed = catalog.characters.get(character_id)
            if listed is not None and character_id not in snapshot.own:
                add(character_id, listed, None)
        for character_id, own in snapshot.own.items():
            add(character_id, None, own)
        rows.sort(key=lambda c: (-c["count"], sort_name(c), c["id"]))

        series = [{"id": tag, "en": catalog.series[tag]["en"], "zh": catalog.series[tag]["zh"], "own": False}
                  for tag in in_series if tag in catalog.series]
        series += [{"id": tag, "en": text, "zh": None, "own": True} for tag, text in made_up.items()]
        series.sort(key=lambda s: (s["en"].casefold(), s["id"]))
        all_series = sorted(({"en": e["en"], "zh": e["zh"]} for e in catalog.series.values()),
                            key=lambda s: (s["en"].casefold(), s["zh"] or ""))
        return {"available": True, "characters": rows, "series": series, "all_series": all_series}

    def pictures(self, collection, character_id, offset, limit, reuse_stale=False) -> dict:
        """What GET /characters/{id}/pictures is made from: {"available", "id", "count", "offset", "entries"}, where
        entries are the (record id, path) of one page of the character's files, its preview first, then the others as
        CharacterIndex orders them (a video once, with the record of its frame). The empty form with "available" False
        while the feature is not ready. KeyError for a character that is not an own one and has no files."""
        got = self._view(collection, reuse_stale)
        if got is None:
            return {"available": False, "id": character_id, "count": 0, "offset": offset, "entries": []}
        view = got[0]
        files = view.ordered.get(character_id)
        if files is None:
            if character_id not in self.store.snapshot().own:
                raise KeyError(character_id)
            files = ()
        records = self.index.records(collection)
        entries = []
        for registry_key, position in files[offset:offset + limit]:
            # The files table may be newer than the view when the library changed in between: such a file is left out
            if position is None:
                picture = records.pictures.get(registry_key)
                if picture is not None:
                    entries.append((picture[2], picture[0]))
            else:
                video = records.videos.get(registry_key)
                if video is not None and position < len(video.frames):
                    entries.append((video.frames[position].record_id, video.path))
        return {"available": True, "id": character_id, "count": len(files), "offset": offset, "entries": entries}

    def suggest(self, collection, query, limit=8, include_unused=False, reuse_stale=False) -> list:
        """Characters whose name matches `query`, best first (Catalog.suggest) with the user's names and own
        characters and the number of files of each. The counts may be old while tagging runs (or with `reuse_stale`)
        and while another request builds the library's view: typing never waits for it."""
        got = self._view(collection, reuse_stale=reuse_stale or self.is_tagging, wait=False)
        if got is None:
            return []
        view, bundle = got
        snapshot = self.store.snapshot()
        return bundle.catalog.suggest(query, view.counts, own=list(snapshot.own.values()), user_names=snapshot.names,
                                      limit=limit, include_unused=include_unused)

    # ------------------------------------------------------------------ Unrecognized

    def _groups_of(self, collection, reuse_stale=False) -> Optional["_UnknownGroups"]:
        """The look-alike groups of the pictures that show a character VBLIS can't name; None when the feature is not
        ready. Kept per view and store version; made under a lock, so two requests never do the work twice. Neither
        the index's build lock nor the store's lock is held while it is made."""
        got = self._view(collection, reuse_stale)
        features = self.features
        if got is None or features is None:
            return None
        view, bundle = got
        snapshot = self.store.snapshot()

        def fresh(cached):
            return (cached is not None and cached[0] is view and cached[1] is bundle
                    and cached[2] == snapshot.version)

        cached = self._groups_cache
        if fresh(cached):
            return cached[3]
        with self._groups_lock:
            cached = self._groups_cache
            if fresh(cached):
                return cached[3]
            made = self._make_groups(view, snapshot, features, self._look_alikes_of(bundle))
            self._groups_cache = (view, bundle, snapshot.version, made)
            return made

    def _look_alikes_of(self, bundle) -> LookAlikes:
        """The LookAlikes of the bundle, made once (about 0.4 s). Called under _groups_lock. Made from WD v3's own rows
        of the head only: its thresholds were measured on those, not on the rows VBLIS trained."""
        if self._look_alikes is None or self._look_alikes[0] is not bundle:
            self._look_alikes = (bundle, LookAlikes(bundle.head.base_weight, bundle.negatives))
        return self._look_alikes[1]

    @staticmethod
    def _make_groups(view, snapshot, features, look_alikes) -> "_UnknownGroups":
        entries = {key: path for key, path in view.unknown if key not in snapshot.hidden}
        keys, matrix = features.load(entries)   # a description that vanished since the view was built is left out
        found = look_alikes.groups(matrix) if len(keys) else []
        groups = []
        for group in found:
            members = tuple((keys[row], entries[keys[row]], bool(closeness >= SURE))
                            for row, closeness in zip(group.rows.tolist(), group.closeness.tolist()))
            groups.append(_UnknownGroup("g" + hashlib.sha1(members[0][0].encode("utf-8")).hexdigest()[:16], members))
        grouped = sum(len(group.members) for group in groups)
        summary = {
            "pictures": len(entries), "grouped": grouped, "hidden": len(view.unknown) - len(entries),
            "groups": [{"id": group.id, "count": len(group.members),
                        "pictures": [{"path": path, "media_type": "image"}
                                     for _, path, _ in group.members[:GROUP_PREVIEW]]} for group in groups],
        }
        return _UnknownGroups(summary, {group.id: group for group in groups})

    def unknown(self, collection, reuse_stale=False) -> dict:
        """What GET /characters/unknown answers: the groups of look-alikes among the pictures that show a character
        VBLIS can't name (the hidden ones left out), largest first. The empty form while the feature is not ready."""
        made = self._groups_of(collection, reuse_stale)
        if made is None:
            return {"pictures": 0, "grouped": 0, "hidden": 0, "groups": []}
        return made.summary

    def hidden_groups(self, collection) -> dict:
        """What GET /characters/unknown/hidden answers: the pictures the user hid that Unrecognized would show otherwise,
        as groups of look-alikes (largest first), then the rest in one entry with the id OTHERS. Each entry lists all its
        pictures, so that it can be shown again as it is. Hidden pictures are few: this is made at every request. The
        empty form while the feature is not ready."""
        got = self._view(collection)
        features = self.features
        if got is None or features is None:
            return {"pictures": 0, "groups": []}
        view, bundle = got
        hidden = self.store.snapshot().hidden
        entries = {key: path for key, path in view.unknown if key in hidden}
        keys, matrix = features.load(entries)
        with self._groups_lock:
            look_alikes = self._look_alikes_of(bundle)
        found = look_alikes.groups(matrix) if len(keys) else []
        groups, grouped = [], set()
        for group in found:
            members = [keys[row] for row in group.rows.tolist()]
            grouped.update(members)
            groups.append({"id": "h" + hashlib.sha1(members[0].encode("utf-8")).hexdigest()[:16], "count": len(members),
                           "pictures": [{"path": entries[key], "media_type": "image"} for key in members]})
        rest = [key for key in entries if key not in grouped]  # a picture whose description vanished is here too
        if rest:
            groups.append({"id": OTHERS, "count": len(rest),
                           "pictures": [{"path": entries[key], "media_type": "image"} for key in rest]})
        return {"pictures": len(entries), "groups": groups}

    def unknown_group(self, collection, group_id, reuse_stale=False) -> dict:
        """What GET /characters/unknown/{id} answers: all the pictures of a group, the most typical first. NotReady
        while the feature is not; KeyError when there is no such group (any more)."""
        self._require_ready()
        made = self._groups_of(collection, reuse_stale)
        group = made.by_id.get(group_id) if made is not None else None
        if group is None:
            raise KeyError(group_id)
        return {"id": group.id, "count": len(group.members),
                "pictures": [{"id": path, "path": path, "media_type": "image", "sure": sure}
                             for _, path, sure in group.members]}

    # ------------------------------------------------------------------ writing

    def _require_enabled(self):
        if not self.enabled:
            raise NotReady("Anime characters are turned off.")

    def _require_ready(self):
        """The asset Bundle; NotReady when the feature is off or its files are not there."""
        self._require_enabled()
        bundle = self._loaded()
        if bundle is None:
            raise NotReady("The anime character files are not ready yet.")
        return bundle

    def _record(self, collection, record_id, path):
        """(path, metadata) of an indexed record whose path is `path`; ValueError otherwise."""
        if collection is None:
            raise ValueError("There is no active index.")
        fetched = collection.get(ids=[record_id], include=["metadatas"])
        ids, metas = fetched.get("ids") or [], fetched.get("metadatas") or []
        meta = metas[ids.index(record_id)] if record_id in ids and metas else None
        record_path = meta.get("path") if meta else None
        if not isinstance(record_path, str) or not record_path:
            raise ValueError(f"Unknown record: {record_id}")
        if not isinstance(path, str) or MediaRegistry.key_for(record_path) != MediaRegistry.key_for(path):
            raise ValueError("The path is not the one of that record.")
        return record_path, meta

    def _check_character(self, character_id, bundle):
        if character_id.startswith("s:"):
            if character_id not in self.store.snapshot().own:
                raise ValueError(f"Unknown character: {character_id}")
        elif character_id not in bundle.catalog.characters:
            raise ValueError(f"Unknown character: {character_id}")

    def fix(self, collection, record_id, path, character_id, verdict) -> list:
        """Marks the file of a record as showing (1) or not showing (-1) a character; 0 takes the mark back. Returns
        the file's characters afterwards, like attach does. ValueError for an unknown record or character."""
        bundle = self._require_ready()
        if isinstance(verdict, bool) or verdict not in (1, -1, 0):
            raise ValueError("The verdict must be 1, -1 or 0.")
        record_path, meta = self._record(collection, record_id, path)
        self._check_character(character_id, bundle)
        self._write_fix(record_id, record_path, meta, character_id, verdict)
        return self._file_characters(collection, record_path)

    def _write_fix(self, record_id, record_path, meta, character_id, verdict):
        frame_ms = frame_ms_of(record_id, meta) if meta.get("media_type", "image") == "video" else None
        self.store.set_fix(file_key(record_path, meta), character_id, verdict, record_path, frame_ms)

    def _file_characters(self, collection, path) -> list:
        got = self._view(collection)
        if got is None:
            return []
        return self._characters_of(got[0], path, self.store.snapshot(), got[1].catalog)

    def maybe_of(self, collection, path) -> list:
        """The characters the file at `path` may show as well, best first (what attach puts in result["maybe"]; [] when
        none or while the feature is not ready). POST /characters/fix answers it with the file's characters."""
        got = self._view(collection)
        if got is None:
            return []
        return self._maybe_of(got[0], path, self.store.snapshot(), got[1].catalog)

    def _check_name(self, name, skip_id=None):
        if isinstance(name, str):
            key = _name_key(name.strip())
            for own in self.store.snapshot().own.values():
                if own.id != skip_id and _name_key(own.name) == key:
                    raise DuplicateName(f"There is already a character named {name.strip()!r}.")

    def create_own(self, name, series="", collection=None, record_id=None, path=None) -> dict:
        """Creates a character of the user's own, optionally with the picture the user is looking at as its first
        example. Returns {"character", "characters", "own"}: the new character, the characters of that file afterwards
        (None without an example) and its counts (see own_summary). ValueError (DuplicateName for a taken name) before
        anything is written when the name or the record is not acceptable."""
        self._require_enabled()
        record = None
        if record_id is not None or path is not None:
            self._require_ready()
            record = self._record(collection, record_id, path)
        self._check_name(name)
        character_id = self.store.create_own(name, series)
        characters = None
        if record is not None:
            self._write_fix(record_id, record[0], record[1], character_id, 1)
            characters = self._file_characters(collection, record[0])
        snapshot = self.store.snapshot()
        return {
            "character": {"id": character_id, "en": None, "zh": None, "name": snapshot.own[character_id].name,
                          "own": True},
            "characters": characters,
            "own": self.own_summary(collection, character_id),
        }

    def update_own(self, character_id, name=None, series=None):
        """Renames an own character or changes its series. KeyError when unknown; ValueError (DuplicateName) as in
        create_own."""
        self._require_enabled()
        if name is not None:
            self._check_name(name, skip_id=character_id)
        self.store.update_own(character_id, name=name, series=series)

    def delete_own(self, character_id):
        """Deletes an own character with its names and fixes (the pictures stay). KeyError when unknown."""
        self._require_enabled()
        self.store.delete_own(character_id)

    def set_names(self, character_id, names):
        """Replaces the user's extra names of a character (CharacterStore.set_names)."""
        self._require_enabled()
        self.store.set_names(character_id, names)

    def set_cover(self, collection, character_id, path, timestamp_seconds=None) -> dict:
        """Chooses the picture (or the frame of a video) that shows a character in the Characters window, or with `path`
        None goes back to the automatic one. Returns {"preview": the character's preview afterwards} (None for a
        character without files). KeyError for an unknown character; ValueError when the file is not one of the
        character's files; NotReady as the other writes. For a video the frame nearest to `timestamp_seconds` is meant
        (none given: the frame the character is shown with)."""
        bundle = self._require_ready()
        try:
            self._check_character(character_id, bundle)
        except ValueError:
            raise KeyError(character_id) from None
        if path is None:
            self.store.clear_cover(character_id)
        else:
            got = self._view(collection)
            if got is None:
                raise NotReady("The anime character files are not ready yet.")
            registry_key = MediaRegistry.key_for(path)
            if registry_key not in got[0].files_of.get(character_id, ()):
                raise ValueError("That picture does not show this character.")
            records = self.index.records(collection)
            picture = records.pictures.get(registry_key)
            video = records.videos.get(registry_key)
            if picture is not None:
                self.store.set_cover(character_id, picture[1], picture[0])
            elif video is not None:
                timed = [frame for frame in video.frames if frame.seconds is not None]
                frame = None
                if timestamp_seconds is not None and timed:
                    frame = min(timed, key=lambda f: abs(f.seconds - timestamp_seconds))
                self.store.set_cover(character_id, "video:" + registry_key, video.path,
                                     frame.ms if frame is not None else None)
            else:
                raise ValueError("That picture does not show this character.")
        got = self._view(collection)
        return {"preview": got[0].previews.get(character_id) if got else None}

    # ------------------------------------------------------------------ naming and hiding whole groups

    def _pictures_of(self, collection, paths) -> dict:
        """{feature key: path} of the pictures of the collection that these paths name (copies share a key; a path that
        is no picture of the collection is skipped). Reads the file table, never Chroma per path."""
        if collection is None:
            raise ValueError("There is no active index.")
        pictures = self.index.records(collection).pictures
        found = {}
        for path in paths:
            entry = pictures.get(MediaRegistry.key_for(path)) if isinstance(path, str) and path else None
            if entry is not None:
                found.setdefault(entry[1], entry[0])
        return found

    def mark(self, collection, paths, character_id=None, name=None, series="") -> dict:
        """Marks pictures as showing a character, all in one write: an existing one (`character_id`) or a new one of
        the user's own (`name`, `series`), exactly one of the two. Paths that are no picture of the collection are
        skipped; ValueError when none is left, for an unknown character and when both or neither is given
        (DuplicateName for a taken name). Returns {"marked", "character", "own"}. When the write fails, a character that
        was created for it is deleted again."""
        bundle = self._require_ready()
        if (character_id is None) == (name is None):
            raise ValueError("Give either a character or a name.")
        found = self._pictures_of(collection, paths)
        if not found:
            raise ValueError("None of these pictures is in the library.")
        created = None
        if character_id is not None:
            self._check_character(character_id, bundle)
        else:
            self._check_name(name)
            character_id = created = self.store.create_own(name, series)
        try:
            self.store.set_fixes([(key, path, None) for key, path in found.items()], character_id, 1)
        except BaseException:
            if created is not None:
                try:
                    self.store.delete_own(created)
                except Exception as e:  # noqa: BLE001
                    print(f"[Characters] Could not take back the new character after a failed write: {e!r}")
            raise
        return {"marked": len(found),
                "character": self._describe(character_id, self.store.snapshot(), bundle.catalog),
                "own": self.own_summary(collection, character_id)}

    def hide(self, collection, paths) -> dict:
        """Hides pictures from Unrecognized; returns {"hidden": how many pictures are hidden now}."""
        self._require_ready()
        found = self._pictures_of(collection, paths)
        if found:
            self.store.hide(found)
        return {"hidden": self._hidden_count(collection)}

    def unhide(self, collection, paths=None) -> dict:
        """Shows hidden pictures in Unrecognized again: these (a path that is no picture of the collection is skipped),
        or every one without `paths`. Returns {"hidden": how many pictures are hidden now}."""
        self._require_ready()
        if paths is None:
            self.store.unhide_all()
            return {"hidden": 0}
        found = self._pictures_of(collection, paths)
        if found:
            self.store.unhide(found)
        return {"hidden": self._hidden_count(collection)}

    # ------------------------------------------------------------------ pictures that may show more characters

    def more(self, collection, offset, limit, reuse_stale=False) -> dict:
        """What GET /characters/more is made from: {"count", "dismissed", "paths"}: how many pictures show fewer names
        than people (the ones the user settled left out), how many the user settled, and the paths of one page of
        those pictures (the ones with suggestions first). The empty form while the feature is not ready."""
        got = self._view(collection, reuse_stale)
        if got is None:
            return {"count": 0, "dismissed": 0, "paths": []}
        view = got[0]
        return {"count": len(view.more), "dismissed": len(view.settled),
                "paths": [path for _, path, _ in view.more[offset:offset + limit]]}

    def settled_more(self, collection, offset, limit, reuse_stale=False) -> dict:
        """What GET /characters/more/settled is made from: {"count", "paths"}: how many pictures the user settled (they
        would be in the list of `more` otherwise) and the paths of one page of them, the newest settle first. The empty
        form while the feature is not ready."""
        got = self._view(collection, reuse_stale)
        if got is None:
            return {"count": 0, "paths": []}
        settled = got[0].settled
        return {"count": len(settled), "paths": [path for _, path in settled[offset:offset + limit]]}

    def refused(self, collection, offset, limit, reuse_stale=False) -> dict:
        """What GET /characters/refused is made from: {"count", "entries"}: how many files the user marked "not this
        character" on, and one page of them, the file with the newest mark first: (record id, path, the characters
        refused for it, the newest mark first, shaped like the "maybe" ones). A video has the record id of its first
        frame. A character that is not known any more is left out, and a file with no known one is not listed. The
        empty form while the feature is not ready."""
        got = self._view(collection, reuse_stale)
        if got is None:
            return {"count": 0, "entries": []}
        bundle = got[1]
        snapshot = self.store.snapshot()
        records = self.index.records(collection)
        found = []   # (newest mark, path, record id, characters)
        for fkey, per_character in snapshot.fixes.items():
            marks = sorted(((fix.at, character_id) for character_id, fix in per_character.items() if fix.verdict == -1),
                           reverse=True)
            if not marks:
                continue
            if fkey.startswith("video:"):
                video = records.videos.get(fkey[len("video:"):])
                where = (video.path, video.frames[0].record_id) if video is not None and video.frames else None
            else:
                registry_keys = records.copies.get(fkey)
                picture = records.pictures.get(registry_keys[0]) if registry_keys else None
                where = (picture[0], picture[2]) if picture is not None else None
            if where is None:
                continue
            characters = [c for c in (self._describe(character_id, snapshot, bundle.catalog) for _, character_id in marks)
                          if c is not None]
            if characters:
                found.append((marks[0][0], where[0], where[1], characters))
        found.sort(key=lambda item: (-item[0], item[1]))
        return {"count": len(found), "entries": [(record_id, path, characters)
                                                 for _, path, record_id, characters in found[offset:offset + limit]]}

    def _more_counts(self, collection) -> dict:
        got = self._view(collection)
        if got is None:
            return {"count": 0, "dismissed": 0}
        return {"count": len(got[0].more), "dismissed": len(got[0].settled)}

    def dismiss_more(self, collection, paths) -> dict:
        """Says that these pictures show no one else to name (a path that is no picture of the collection is skipped);
        they leave the list for good. Returns {"count", "dismissed"} as they are now."""
        self._require_ready()
        found = self._pictures_of(collection, paths)
        if found:
            self.store.settle(found.items())
        return self._more_counts(collection)

    def restore_more(self, collection, paths=None) -> dict:
        """Puts settled pictures back into the list: these, or every one without `paths`. Returns {"count", "dismissed"}
        as they are now."""
        self._require_ready()
        if paths is None:
            self.store.unsettle()
        else:
            found = self._pictures_of(collection, paths)
            if found:
                self.store.unsettle(found)
        return self._more_counts(collection)

    def _hidden_count(self, collection) -> int:
        """The hidden pictures that Unrecognized would otherwise show (as GET /characters/unknown counts them)."""
        got = self._view(collection)
        if got is None:
            return 0
        hidden = self.store.snapshot().hidden
        return sum(1 for key, _ in got[0].unknown if key in hidden)
