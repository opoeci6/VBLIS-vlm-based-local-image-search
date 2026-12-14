"""Which files show which characters, for the active collection.

Three stages, each cached by what it depends on:
  * CollectionRecords: the files of one scan of the collection (pictures with their copies, videos with their frames)
    and the key of the description each one needs. Keyed by (collection name, CachedCollection.version).
  * The tags of every description: the listed characters at or above the cutoff (head.tags) and, for each own
    character with enough examples, the score of its classifier. A photo, a landscape or a picture of text without
    anybody in it (character_photos) gets none. For a picture that seems to show several people (character_people) the
    best names below the cutoff are kept too: they are what CharacterView.maybe suggests. Kept in memory by feature key
    and signature, so a rebuild only loads and scores descriptions it has not seen. They survive collection switches: a
    description does not depend on the search model.
  * CharacterView: the answer (see the class). Keyed by (collection name and version, feature store version, user
    store version, head sha). One builder at a time; published by one assignment; `reset` forgets it.

Files, not records: a file is one registry key (MediaRegistry.key_for), however many records (spellings of its path)
name it, like duplicate_index.image_entries. Everything handed out is immutable or never changed; the dicts of
CachedCollection.get are shared and only read here."""
import math
import threading
import time
from types import MappingProxyType
from typing import Mapping, NamedTuple, Optional

import numpy as np

import character_people
import character_photos
from character_people import PEOPLE_CAP
from character_head import (
    LISTED_CUTOFF, LISTED_SINGLE_FRAME_CUTOFF, OWN_CUTOFF, OWN_MIN_EXAMPLES, OWN_SINGLE_FRAME_CUTOFF, score_own,
    train_own, video_has,
)
from character_store import feature_key, file_key
from media_registry import MediaRegistry

STALE_SECONDS = 10.0   # how long a view is reused while the library is being indexed or tagged
LOAD_CHUNK = 4096      # descriptions loaded and scored at once
MAX_MAYBE = 3          # names suggested for a picture that may show more characters than it has
_NO_TAGS = MappingProxyType({})
_EMPTY = MappingProxyType({})


# ---------------------------------------------------------------- the files of a collection

class Frame(NamedTuple):
    record_id: str
    key: str                  # feature key: frame:<record id>
    signature: str            # the record's hash: it changes when the video file changes
    ms: Optional[int]
    seconds: Optional[float]


class Video(NamedTuple):
    path: str
    frames: tuple             # Frame, by time


def frame_ms_of(record_id, meta) -> Optional[int]:
    """The time of a video frame in whole milliseconds: from its timestamp, else from the end of its record id."""
    seconds = meta.get("timestamp_seconds")
    if isinstance(seconds, (int, float)) and not isinstance(seconds, bool) and math.isfinite(seconds):
        return int(round(seconds * 1000))
    try:
        return int(str(record_id).rsplit(":", 1)[-1])
    except ValueError:
        return None


class CollectionRecords:
    """What one scan of a collection says about its files. Immutable once built."""

    def __init__(self, name, version, pictures, copies, videos, frame_of, keys):
        self.name = name
        self.version = version
        self.pictures = pictures    # registry key -> (path, feature key, record id); one entry per picture file
        self.copies = copies        # picture feature key -> [registry keys of the files that share it]
        self.videos = videos        # registry key -> Video
        self.frame_of = frame_of    # frame feature key -> (registry key of its video, position in Video.frames)
        self.keys = keys            # feature key -> signature: every description this collection needs

    @property
    def files(self) -> int:
        return len(self.pictures) + len(self.videos)


def build_records(name, version, scan) -> CollectionRecords:
    """The CollectionRecords of a full `collection.get(include=["metadatas"])`."""
    pictures, copies, frames_by_video, video_paths = {}, {}, {}, {}
    key_for = MediaRegistry.key_for
    path_keys = {}  # a video's path text -> its registry key (every frame names it)
    for record_id, meta in zip(scan.get("ids") or [], scan.get("metadatas") or []):
        path = meta.get("path") if meta else None
        if not path or not isinstance(path, str):
            continue
        if meta.get("media_type", "image") == "video":
            registry_key = path_keys.get(path)
            if registry_key is None:
                registry_key = path_keys[path] = key_for(path)
            fkey, signature = feature_key(record_id, path, meta)
            frames_by_video.setdefault(registry_key, []).append(
                Frame(record_id, fkey, signature, frame_ms_of(record_id, meta), _seconds(meta)))
            video_paths.setdefault(registry_key, path)
            continue
        registry_key = key_for(path)
        if registry_key in pictures:
            continue
        fkey = file_key(path, meta)
        pictures[registry_key] = (path, fkey, record_id)
        copies.setdefault(fkey, []).append(registry_key)
    videos, frame_of, keys = {}, {}, {}
    for fkey in copies:
        keys[fkey] = ""
    for registry_key, frames in frames_by_video.items():
        frames.sort(key=lambda f: (f.ms is None, f.ms or 0, f.record_id))
        videos[registry_key] = Video(video_paths[registry_key], tuple(frames))
        for position, frame in enumerate(frames):
            frame_of[frame.key] = (registry_key, position)
            keys[frame.key] = frame.signature
    return CollectionRecords(name, version, pictures, copies, videos, frame_of, keys)


def _seconds(meta) -> Optional[float]:
    seconds = meta.get("timestamp_seconds")
    if isinstance(seconds, (int, float)) and not isinstance(seconds, bool) and math.isfinite(seconds):
        return float(seconds)
    return None


# ---------------------------------------------------------------- the answer

class CharacterView(NamedTuple):
    files_of: Mapping[str, frozenset]     # character id -> registry keys
    characters_of: Mapping[str, tuple]    # registry key -> ((character id, "auto" | "you"), ...), best score first
    frames_of: Mapping[str, Mapping[str, frozenset]]   # video's registry key -> {character id: record ids of its frames}
    previews: Mapping[str, dict]          # character id -> {"path", "media_type", "timestamp_seconds"}
    counts: Mapping[str, int]             # character id -> number of files
    examples: Mapping[str, int]           # own character id -> usable examples (distinct descriptions)
    scenes: frozenset = frozenset()       # registry keys of the pictures that are empty scenes and show no character
    unknown: tuple = ()                   # (feature key, path) of the drawings whose copies show no character
    # character id -> its files in the order the Characters window shows them, the chosen cover (when it still shows the
    # character) first: ((registry key, position in Video.frames or None for a picture), ...)
    ordered: Mapping[str, tuple] = _EMPTY
    # registry key -> up to MAX_MAYBE listed character ids, best first: who a picture that shows fewer names than people
    # may show as well (every copy of the picture has the entry)
    maybe: Mapping[str, tuple] = _EMPTY
    # (feature key, path of the first copy, best suggestion's score or -1.0) of every such picture that is not settled:
    # the ones with suggestions first, best score first, then the others by path
    more: tuple = ()
    # (feature key, path of the first copy) of every such picture the user settled (they are not in `more`), the newest
    # settle first
    settled: tuple = ()


EMPTY_VIEW = CharacterView(_EMPTY, _EMPTY, _EMPTY, _EMPTY, _EMPTY, _EMPTY, frozenset(), ())


class _OwnState:
    """The classifier of one own character and what it scored. Only the builder touches it."""
    __slots__ = ("key", "negatives", "classifier", "in_photos", "seen", "hits")

    def __init__(self, key, negatives, classifier, in_photos=False):
        self.key = key
        self.negatives = negatives
        self.classifier = classifier
        self.in_photos = in_photos   # one of its examples is an empty scene: it may be found in those too
        self.seen = {}   # feature key -> signature that was scored
        self.hits = {}   # feature key -> score, at or above OWN_CUTOFF


class _Published(NamedTuple):
    key: tuple
    built_at: float
    view: CharacterView


class CharacterIndex:
    """One per CharacterService, bound to its stores, head and counter-examples (a new head means a new index).
    Searches run in a thread pool: a finished view is published by one assignment, so a reader that takes no lock
    sees a complete view; a build takes `_build_lock`, so only one runs at a time and the others reuse its result."""

    def __init__(self, store, features, head, negatives, log=print, clock=time.monotonic):
        self.store = store
        self.features = features
        self.head = head
        self.negatives = negatives
        self._photos = character_photos.check_for(head.sha)  # None: not the model the check was made for
        self._people = character_people.count_for(head.sha)  # None: nothing is ever said to show more people than names
        self.log = log
        self._clock = clock
        self._build_lock = threading.Lock()
        self._records_lock = threading.Lock()
        self._state_lock = threading.Lock()   # guards publishing against reset
        self._generation = 0
        self._current: Optional[_Published] = None
        self._records: Optional[CollectionRecords] = None
        self._counts = None                   # (key, (total, done, failed))
        self._listed = {}                     # feature key -> (signature, {column: score}, kind, people, candidates) for this
                                              # head: the kind is PhotoCheck.kinds (0 without a PhotoCheck), people the
                                              # PeopleCount estimate (1 without one) and candidates the ((column, score),
                                              # ...) just below the cutoff of a picture of several people (else ())
        self._own = {}                        # character id -> _OwnState
        self.builds = 0                       # views built (tests)
        self.last_loaded = 0                  # descriptions the last build loaded (tests)

    def reset(self):
        """Forgets the view and the file tables (the collection was switched or cleared); a build that started before
        is not published. The tags of descriptions stay: they do not depend on the collection."""
        with self._state_lock:
            self._generation += 1
            self._current = None
            self._records = None
            self._counts = None

    # ------------------------------------------------------------------ the files

    @staticmethod
    def _version_of(collection):
        # A collection without a version (not a CachedCollection) is always stale
        return getattr(collection, "version", None)

    def records(self, collection) -> CollectionRecords:
        """The CollectionRecords of `collection`, built first (or again after a change) when needed."""
        version = self._version_of(collection)
        cached = self._records
        if cached is not None and version is not None and cached.name == collection.name and cached.version == version:
            return cached
        with self._records_lock:
            cached = self._records
            if cached is not None and version is not None and cached.name == collection.name and cached.version == version:
                return cached
            generation = self._generation
            # The version is read before the scan, so a write in between only makes the table look stale
            records = build_records(collection.name, version, collection.get(include=["metadatas"]))
            with self._state_lock:
                if generation == self._generation:
                    self._records = records
            return records

    def tagging_counts(self, collection) -> tuple:
        """(total, done, failed): the descriptions the collection needs, those that exist and those that failed.
        Cached by the collection and feature store versions, so a status poll costs a dictionary lookup."""
        version = self._version_of(collection)
        self.features.available  # opens the file first: opening bumps its version
        key = (collection.name, version, self.features.version) if version is not None else None
        cached = self._counts
        if key is not None and cached is not None and cached[0] == key:
            return cached[1]
        records = self.records(collection)
        signatures = self.features.signatures()
        done = failed = 0
        for fkey, signature in records.keys.items():
            have = signatures.get(fkey)
            if have is None or have[0] != signature:
                continue
            if have[1]:
                done += 1
            else:
                failed += 1
        counts = (len(records.keys), done, failed)
        if key is not None:
            self._counts = (key, counts)
        return counts

    def pending_paths(self, collection):
        """(feature key, path) of the files whose descriptions are still to be made; failed ones are left out. A picture
        gives one pair per copy, a video one pair (with the key of its first frame that is pending), however many of
        its frames are pending."""
        records = self.records(collection)
        signatures = self.features.signatures()
        seen_videos = set()
        for fkey, signature in records.keys.items():
            have = signatures.get(fkey)
            if have is not None and have[0] == signature:
                continue
            for registry_key in records.copies.get(fkey, ()):
                yield fkey, records.pictures[registry_key][0]
            owner = records.frame_of.get(fkey)
            if owner is not None and owner[0] not in seen_videos:
                seen_videos.add(owner[0])
                yield fkey, records.videos[owner[0]].path

    # ------------------------------------------------------------------ the view

    def _view_key(self, collection):
        version = self._version_of(collection)
        if version is None:
            return None
        self.features.available  # opens the file first: opening bumps its version
        return (collection.name, version, self.features.version, self.store.snapshot().version, self.head.sha)

    def view(self, collection, reuse_stale=False, wait=True) -> CharacterView:
        """The CharacterView of `collection`, built first (or again after a change) when needed. `reuse_stale`
        (the library is being indexed or tagged, so a view would be stale again after every batch) reuses a view of
        this collection that is at most STALE_SECONDS old. wait=False: while another thread builds, the last view of
        this collection, however old, or an empty one (a build takes seconds for a very large library, and every
        search and every letter typed would hold a thread for it)."""
        key = self._view_key(collection)
        entry = self._current
        if self._usable(entry, key, collection, reuse_stale):
            return entry.view
        if not self._build_lock.acquire(blocking=wait):
            same = entry is not None and entry.key is not None and entry.key[0] == collection.name
            return entry.view if same else EMPTY_VIEW
        try:
            entry = self._current
            if self._usable(entry, key, collection, reuse_stale):
                return entry.view
            generation = self._generation
            # The versions are read before the build, so a write in between only makes the view look stale
            key = self._view_key(collection)
            view = self._build(collection)
            with self._state_lock:
                if generation == self._generation:
                    self._current = _Published(key, self._clock(), view)
            return view
        finally:
            self._build_lock.release()

    def _usable(self, entry, key, collection, reuse_stale) -> bool:
        if entry is None:
            return False
        if key is not None and entry.key == key:
            return True
        return bool(reuse_stale and entry.key is not None and entry.key[0] == collection.name
                    and self._clock() - entry.built_at < STALE_SECONDS)

    # ------------------------------------------------------------------ building

    def _build(self, collection) -> CharacterView:
        self.builds += 1
        records = self.records(collection)
        snapshot = self.store.snapshot()
        signatures = self.features.signatures()
        present = {}  # feature key -> signature of the descriptions this collection can use
        for fkey, signature in records.keys.items():
            have = signatures.get(fkey)
            if have is not None and have[1] and have[0] == signature:
                present[fkey] = signature

        plan = self._own_plan(records, snapshot, signatures)
        self._train(plan, snapshot)
        self._score(present)
        if len(self._listed) > len(signatures):
            for fkey in [k for k in self._listed if k not in signatures]:
                del self._listed[fkey]

        ids = self.head.ids
        scores = {}  # character id -> (cutoff, single-frame cutoff, {feature key: score})
        for fkey in present:
            entry = self._listed.get(fkey)
            if entry is not None and entry[1]:
                for column, score in entry[1].items():
                    scores.setdefault(ids[column], (LISTED_CUTOFF, LISTED_SINGLE_FRAME_CUTOFF, {}))[2][fkey] = score
        for character_id, state in self._own.items():
            if character_id in snapshot.own and state.hits:
                kept = {k: s for k, s in state.hits.items()
                        if k in present and (state.in_photos or not self._is_empty_scene(k))}
                if kept:
                    scores[character_id] = (OWN_CUTOFF, OWN_SINGLE_FRAME_CUTOFF, kept)

        auto = {cid: self._auto_files(records, found, cutoff, single) for cid, (cutoff, single, found) in scores.items()}
        return self._assemble(records, snapshot, auto, {cid: len(slot[0]) for cid, slot in plan.items()}, present)

    def _own_plan(self, records, snapshot, signatures) -> dict:
        """{own character id: (examples, removals)}, each {feature key: signature}: the descriptions of the files the
        user marked as showing it (+1) and as not showing it (-1) that exist."""
        plan = {cid: ({}, {}) for cid in snapshot.own}
        for fkey, per_character in snapshot.fixes.items():
            for character_id, fix in per_character.items():
                slot = plan.get(character_id)
                if slot is None:
                    continue
                target = self._fix_target(records, fkey, fix)
                if target is None:
                    continue
                key, signature = target
                have = signatures.get(key)
                if have is None or not have[1] or have[0] != signature:
                    continue
                slot[0 if fix.verdict == 1 else 1][key] = signature
        for examples, removals in plan.values():
            for key in examples:
                removals.pop(key, None)
        return plan

    @staticmethod
    def _fix_target(records, fix_key, fix) -> Optional[tuple]:
        """(feature key, signature) of the description a fix stands for. A picture's is its file key; a video's is
        the frame the user looked at (None when the fix has no frame or the video is not in this collection)."""
        if fix_key.startswith("video:"):
            video = records.videos.get(fix_key[len("video:"):])
            if video is None or fix.frame_ms is None:
                return None
            for frame in video.frames:
                if frame.ms == fix.frame_ms:
                    return frame.key, frame.signature
            return None
        return fix_key, ""

    def _train(self, plan, snapshot):
        """The classifier of every own character with enough examples: kept while its examples and removals are the
        same, trained again otherwise; gone for a character that no longer exists or has too few."""
        for character_id in [c for c in self._own if c not in snapshot.own]:
            del self._own[character_id]
        for character_id, (examples, removals) in plan.items():
            if len(examples) < OWN_MIN_EXAMPLES:
                self._own.pop(character_id, None)
                continue
            key = (tuple(sorted(examples.items())), tuple(sorted(removals.items())))
            state = self._own.get(character_id)
            if state is not None and state.key == key and state.negatives is self.negatives:
                continue
            fitted = self._fit(sorted(examples), sorted(removals))
            if fitted is None:
                self._own.pop(character_id, None)
            else:
                self._own[character_id] = _OwnState(key, self.negatives, *fitted)

    def _fit(self, example_keys, removal_keys):
        """(classifier, whether an example is an empty scene), None when it cannot be trained."""
        found, matrix = self.features.load(example_keys)
        if len(found) < OWN_MIN_EXAMPLES:
            return None  # a description vanished since the plan was made
        counter = self.negatives
        if removal_keys:
            _, removed = self.features.load(removal_keys)
            if len(removed):
                counter = np.concatenate([counter, removed])
        try:
            return train_own(matrix, counter), bool(self._empty_scenes(matrix).any())
        except ValueError as e:
            self.log(f"[Characters] Could not train a character: {e}")
            return None

    def _empty_scenes(self, matrix) -> np.ndarray:
        return np.zeros(len(matrix), dtype=bool) if self._photos is None else self._photos.empty_scenes(matrix)

    def _kinds(self, matrix) -> np.ndarray:
        return np.zeros(len(matrix), dtype=np.uint8) if self._photos is None else self._photos.kinds(matrix)

    def _people_of(self, matrix) -> np.ndarray:
        """[N] uint8: the estimated number of people of each description (1 for all without a PeopleCount)."""
        return np.ones(len(matrix), dtype=np.uint8) if self._people is None else self._people.estimate(matrix)

    def _kind_of(self, fkey) -> int:
        entry = self._listed.get(fkey)
        return entry[2] if entry is not None else 0

    def _is_empty_scene(self, fkey) -> bool:
        return bool(self._kind_of(fkey) & character_photos.EMPTY_SCENE)

    def _score(self, present):
        """Loads the descriptions that the listed tags or an own classifier have not scored yet, once, and scores them."""
        listed_need = [k for k, signature in present.items()
                       if (e := self._listed.get(k)) is None or e[0] != signature]
        own_need = {cid: {k for k, signature in present.items() if state.seen.get(k) != signature}
                    for cid, state in self._own.items()}
        everything = dict.fromkeys(listed_need)
        for need in own_need.values():
            everything.update(dict.fromkeys(need))
        wanted = list(everything)
        listed_set = set(listed_need)
        self.last_loaded = len(wanted)
        for start in range(0, len(wanted), LOAD_CHUNK):
            keys, matrix = self.features.load(wanted[start:start + LOAD_CHUNK])
            if not keys:
                continue
            rows = [i for i, k in enumerate(keys) if k in listed_set]
            if rows:
                wanted_rows = matrix if len(rows) == len(keys) else matrix[rows]
                kinds = self._kinds(wanted_rows)
                people = self._people_of(wanted_rows)
                # Only a picture of several people can have a name missing; an empty scene has no names at all
                want = (people >= 2) & ((kinds & character_photos.EMPTY_SCENE) == 0)
                tags, candidates = self.head.tags_and_candidates(wanted_rows, want)
                for row, found, near, kind, count in zip(rows, tags, candidates, kinds.tolist(), people.tolist()):
                    empty = kind & character_photos.EMPTY_SCENE
                    self._listed[keys[row]] = (present[keys[row]], found if found and not empty else _NO_TAGS, kind,
                                               count, near)
            asking = [cid for cid, need in own_need.items() if not need.isdisjoint(keys)]
            if not asking:
                continue
            # All at once: the descriptions are prepared once, however many characters the user has
            scores = score_own([self._own[cid].classifier for cid in asking], matrix)
            for column, character_id in enumerate(asking):
                state, need = self._own[character_id], own_need[character_id]
                for key, score in zip(keys, scores[:, column].tolist()):
                    if key not in need:
                        continue
                    state.seen[key] = present[key]
                    if score >= OWN_CUTOFF:
                        state.hits[key] = score
                    else:
                        state.hits.pop(key, None)

    @staticmethod
    def _auto_files(records, scores, cutoff, single) -> dict:
        """{registry key: (score, frame positions or None)} of the files a character's scores make it show: a picture
        by its score, a video by video_has over all its frames (a frame without a description counts as 0)."""
        found = {}
        by_video = {}
        for fkey, score in scores.items():
            registry_keys = records.copies.get(fkey)
            if registry_keys is not None:
                for registry_key in registry_keys:
                    found[registry_key] = (score, None)
                continue
            owner = records.frame_of.get(fkey)
            if owner is not None:
                by_video.setdefault(owner[0], {})[owner[1]] = score
        for registry_key, per_frame in by_video.items():
            count = len(records.videos[registry_key].frames)
            if video_has(list(per_frame.values()) + [0.0] * (count - len(per_frame)), cutoff, single):
                found[registry_key] = (max(per_frame.values()), tuple(sorted(per_frame)))
        return found

    def _assemble(self, records, snapshot, auto, example_counts, present=_EMPTY) -> CharacterView:
        """The auto files with the user's fixes on top (a fix always wins), as a CharacterView. `present`: the feature
        keys whose descriptions exist (the kinds of pictures, hence `scenes` and `unknown`, come from those)."""
        valid = set(self.head.ids) | set(snapshot.own)
        manual = {}   # character id -> {registry key: (frame_ms, at)}
        removed = {}  # character id -> {registry key}
        for fkey, per_character in snapshot.fixes.items():
            if fkey.startswith("video:"):
                registry_keys = [fkey[len("video:"):]] if fkey[len("video:"):] in records.videos else []
            else:
                registry_keys = records.copies.get(fkey, ())
            if not registry_keys:
                continue
            for character_id, fix in per_character.items():
                if character_id not in valid:
                    continue
                if fix.verdict == 1:
                    slot = manual.setdefault(character_id, {})
                    for registry_key in registry_keys:
                        slot[registry_key] = (fix.frame_ms, fix.at)
                else:
                    removed.setdefault(character_id, set()).update(registry_keys)

        files_of, per_file, frames_of, previews, ordered = {}, {}, {}, {}, {}
        chosen = {}  # character id -> (its automatic files, the files added by hand): what the preview is chosen from
        for character_id in set(auto) | set(manual):
            mine = dict(auto.get(character_id, _EMPTY))
            for registry_key in removed.get(character_id, ()):
                mine.pop(registry_key, None)
            by_hand = manual.get(character_id, {})
            entries = {registry_key: [score, positions, "auto"] for registry_key, (score, positions) in mine.items()}
            for registry_key, (frame_ms, _) in by_hand.items():
                entry = entries.get(registry_key)
                video = records.videos.get(registry_key)
                if video is None:
                    entries[registry_key] = [math.inf, None, "you"]
                    continue
                at_ms = [i for i, frame in enumerate(video.frames) if frame_ms is not None and frame.ms == frame_ms]
                if entry is None:
                    entries[registry_key] = [math.inf, tuple(at_ms) if at_ms else tuple(range(len(video.frames))), "you"]
                else:
                    entry[1] = tuple(sorted(set(entry[1] or ()) | set(at_ms)))
                    entry[2] = "you"
                    entry[0] = math.inf
            if not entries:
                continue
            files_of[character_id] = frozenset(entries)
            for registry_key, (score, positions, source) in entries.items():
                per_file.setdefault(registry_key, []).append((score, character_id, source))
                if positions is not None:
                    video = records.videos[registry_key]
                    frames_of.setdefault(registry_key, {})[character_id] = frozenset(
                        video.frames[p].record_id for p in positions)
            chosen[character_id] = (mine, by_hand)

        # Needs the finished lists: a file that shows only this character comes before one that shows others too
        for character_id, (mine, by_hand) in chosen.items():
            entries = self._with_cover(records, self._order(records, mine, by_hand, per_file),
                                       snapshot.covers.get(character_id))
            ordered[character_id] = entries
            previews[character_id] = self._preview(records, entries[0])

        characters_of = {}
        for registry_key, found in per_file.items():
            found.sort(key=lambda t: (-t[0], t[1]))
            characters_of[registry_key] = tuple((cid, source) for _, cid, source in found)
        scenes, unknown = self._kinds_of_pictures(records, present, characters_of)
        maybe, more, settled = self._pictures_with_more(records, snapshot, present, characters_of)
        return CharacterView(
            MappingProxyType(files_of),
            MappingProxyType(characters_of),
            MappingProxyType({k: MappingProxyType(v) for k, v in frames_of.items()}),
            MappingProxyType(previews),
            MappingProxyType({cid: len(files) for cid, files in files_of.items()}),
            MappingProxyType(dict(example_counts)),
            scenes,
            unknown,
            MappingProxyType(ordered),
            MappingProxyType(maybe),
            more,
            settled,
        )

    def _pictures_with_more(self, records, snapshot, present, characters_of) -> tuple:
        """(maybe, more, settled) of a CharacterView. A picture is flagged when it has a name and the people estimate
        of its description is higher than its number of names (listed and own, after the user's fixes). The highest
        estimate (PEOPLE_CAP) means "that many or more": a picture with that many names or more is flagged too, but only
        when it has a suggestion. A flagged picture the user settled goes to `settled` (newest first) instead. For
        every other one the stored candidates give up to MAX_MAYBE suggestions: not a name it has already, not one the
        user marked "not this" for it. Videos and empty scenes are never flagged."""
        maybe, flagged, settled = {}, [], []
        ids = self.head.ids
        empty_scene = character_photos.EMPTY_SCENE
        for fkey, registry_keys in records.copies.items():
            entry = self._listed.get(fkey) if fkey in present else None
            if entry is None or entry[3] < 2 or entry[2] & empty_scene:
                continue    # (a picture needs 2 people at least to have more than the one name it needs)
            names = [character_id for character_id, _ in characters_of.get(registry_keys[0], ())]
            if not names:
                continue
            over = entry[3] > len(names)
            if not over and not (entry[3] >= PEOPLE_CAP and len(names) >= PEOPLE_CAP):
                continue
            refused = {cid for cid, fix in snapshot.fixes.get(fkey, _EMPTY).items() if fix.verdict == -1}
            taken = set(names) | refused
            suggestions = []
            for column, score in entry[4]:
                if ids[column] not in taken:
                    suggestions.append((ids[column], score))
                    if len(suggestions) == MAX_MAYBE:
                        break
            if not over and not suggestions:
                continue    # (at the cap the estimate says "or more": without a name to suggest there is nothing to see)
            if fkey in snapshot.settled:
                settled.append((-snapshot.settled_at.get(fkey, 0.0), records.pictures[registry_keys[0]][0], fkey))
                continue
            if suggestions:
                listed = tuple(character_id for character_id, _ in suggestions)
                for registry_key in registry_keys:
                    maybe[registry_key] = listed
            flagged.append((suggestions[0][1] if suggestions else -1.0, records.pictures[registry_keys[0]][0], fkey))
        # With suggestions first (the surest first), then the rest by path
        flagged.sort(key=lambda item: (item[0] < 0, -item[0], item[1]))
        settled.sort()    # the newest settle first, then by path
        return (maybe, tuple((fkey, path, best) for best, path, fkey in flagged),
                tuple((fkey, path) for _, path, fkey in settled))

    def _kinds_of_pictures(self, records, present, characters_of) -> tuple:
        """(scenes, unknown) of a CharacterView: the pictures that are empty scenes and show no character, and the
        drawings of somebody whose copies show no character (one entry per description, in the order of
        records.copies). Videos are in neither."""
        empty_scene, character = character_photos.EMPTY_SCENE, character_photos.CHARACTER
        scenes, unknown = set(), []
        for fkey, registry_keys in records.copies.items():
            kind = self._kind_of(fkey) if fkey in present else 0
            if not kind & (empty_scene | character):
                continue
            free = [k for k in registry_keys if k not in characters_of]
            if kind & empty_scene:
                scenes.update(free)
            elif len(free) == len(registry_keys):
                unknown.append((fkey, records.pictures[registry_keys[0]][0]))
        return frozenset(scenes), tuple(unknown)

    def _shows_somebody(self, records, registry_key) -> bool:
        picture = records.pictures.get(registry_key)
        return picture is not None and bool(self._kind_of(picture[1]) & character_photos.CHARACTER)

    def _order(self, records, mine, by_hand, per_file) -> tuple:
        """The files of a character, best first, as ((registry key, frame position or None), ...). First the files VBLIS
        found: a picture before a video, one that shows only this character before one that shows others too, a drawing
        of somebody before a landscape with a small figure in it, then the best score. Then the files only the user
        added: alone first, then in the order the user added them. A video comes with the frame that shows the
        character (the first one for a found video; the one the user marked, else the first frame, for a hand-added
        one). The first entry is the character's automatic preview."""
        found = []
        for registry_key, (score, positions) in mine.items():
            # False sorts first
            rank = (positions is not None, len(per_file[registry_key]) > 1,
                    not self._shows_somebody(records, registry_key), -score, registry_key)
            found.append((rank, registry_key, None if positions is None else positions[0]))
        found.sort(key=lambda item: item[0])
        entries = [(registry_key, position) for _, registry_key, position in found]
        added = []
        for registry_key, (frame_ms, at) in by_hand.items():
            if registry_key in mine:
                continue
            video = records.videos.get(registry_key)
            position = None
            if video is not None:
                position = next((i for i, f in enumerate(video.frames) if frame_ms is not None and f.ms == frame_ms), 0)
            added.append(((len(per_file[registry_key]) > 1, not self._shows_somebody(records, registry_key), at,
                           registry_key), registry_key, position))
        added.sort(key=lambda item: item[0])
        entries.extend((registry_key, position) for _, registry_key, position in added)
        return tuple(entries)

    @staticmethod
    def _with_cover(records, entries, cover) -> tuple:
        """`entries` with the file of the user's cover moved to the front, showing the frame the user chose. A cover whose
        file is not among the entries (it no longer shows the character, or the file is gone) changes nothing. A
        picture's cover is a file key (its copies share it): the copy at the cover's own path when it is there, else
        the first copy that shows the character."""
        if cover is None:
            return entries
        if cover.file_key.startswith("video:"):
            wanted = [cover.file_key[len("video:"):]]
        else:
            wanted = records.copies.get(cover.file_key, ())
            own_key = MediaRegistry.key_for(cover.path) if cover.path else None
            if own_key in wanted:
                wanted = [own_key]
        wanted = set(wanted)
        for index, (registry_key, position) in enumerate(entries):
            if registry_key not in wanted:
                continue
            video = records.videos.get(registry_key)
            if video is not None and cover.frame_ms is not None:
                position = next((i for i, f in enumerate(video.frames) if f.ms == cover.frame_ms), position)
            return ((registry_key, position),) + entries[:index] + entries[index + 1:]
        return entries

    @staticmethod
    def _preview(records, entry) -> dict:
        """{"path", "media_type", "timestamp_seconds"} of an entry of CharacterView.ordered."""
        registry_key, position = entry
        if position is None:
            return {"path": records.pictures[registry_key][0], "media_type": "image", "timestamp_seconds": None}
        video = records.videos[registry_key]
        return {"path": video.path, "media_type": "video", "timestamp_seconds": video.frames[position].seconds}
