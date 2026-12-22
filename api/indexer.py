import os
import hashlib
import math
import numpy as np
from PIL import Image
import chromadb
import sqlite3
import collections
import itertools
import queue
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import TYPE_CHECKING
import pathlib
import paths
import path_keys
import media_sync
import messages
import replica
import security
from media_image import (
    IMAGE_EXTENSIONS, IMAGE_EMBED_VERSION, compute_file_hash, embed_version_is_current, embedding_is_outdated,
    inspect_file, is_macos_junk_file, is_skipped_dir, open_image_upright, read_rotated
)
from media_video import (
    VIDEO_EXTENSIONS, VIDEO_SAMPLING_VERSION, VIDEO_ANALYSIS_INTERVAL_SECONDS,
    VIDEO_MAX_SAMPLE_GAP_SECONDS, get_video_signature, save_video_frame_thumbnail,
    extract_video_frames_batch, iter_video_frames, probe_video_info
)
from folder_registry import FolderRegistry
from media_registry import MediaRegistry
from collection_cache import CachedCollection
from characters import CharacterService
from people import PeopleService
from duplicate_index import DuplicateIndex
from search_scoring import DEFAULT_TEXT_MIN_SCORE, DEFAULT_IMAGE_MIN_SIMILARITY, make_scorer
from place_map import PlaceResolver
from search_filters import compile_filters, filter_options, empty_filter_options
from search_session import (
    SearchSession, SearchSessions, SearchSessionExpired, EXPIRED_MESSAGE, MODEL_CHANGED_MESSAGE
)

if TYPE_CHECKING:  # the engine (PyTorch or ONNX) is chosen in engine.py; nothing here needs it at run time
    from model_manager import ModelManager

paths.ensure_dirs()

# How many leading image results duplicate detection covers. The backend owns this cap for both kinds: the
# exact-copy lookup (`copies`, see _attach_exact_copies) and the visual copies (`visual_copies`, see
# _finish_results) look at the first DUPLICATE_CHECK_LIMIT image results only.
DUPLICATE_CHECK_LIMIT = 800

# Two images are visual duplicates when the dot product of their stored (unit length) embeddings is at least
# this. Among the head results the pairs join through union-find, so a chain of such pairs is one group; the
# library-wide index (see duplicate_index) lists direct pairs only.
VISUAL_DUPLICATE_THRESHOLD = 0.985

# A search asks Chroma for at least this many candidates (distances only). A text query sits far from every
# image embedding, so the HNSW graph finds its true best matches only when it searches wide: measured in round S
# on 27k records, a request for 50 found 30 of the true top 50 on average and 1000 found 44. With the drive of
# 77% of the records unplugged, the live top 50 was found 45.9/50 at 1000 candidates and 48.7/50 at 2000, for
# about 9 ms more (a query that returns distances only is cheap; reading metadata is not, see _walk_ranking).
SEARCH_CANDIDATES = 2000

# A filtered search starts wider: its matches lie deeper in the ranking, where the HNSW order is only right when
# the search is wide. Measured in round S on the same 27k records: of 176 filtered searches at Max Results 50,
# 7 missed 1-2 items at 2000 candidates (against the Unlimited ranking); at 8000, 6 of them were exact, for
# about 30 ms more. Candidates the filter rejects cost no metadata read (see _walk_ranking).
FILTERED_SEARCH_CANDIDATES = 8000

# When those candidates hold too few files that pass the filter, and no more records than this belong to files that do,
# they are scored exactly instead of ranking the whole library (see Indexer._filtered_candidates). Measured on 27k
# records: finding them takes about 50 ms and reading their embeddings 0.1 ms each, the wider ranking about 250 ms.
FILTERED_EXACT_LIMIT = 1000

# One video fills one result slot of the top_k; this many of its best frames come with it
VIDEO_FRAMES_PER_RESULT = 50

# Metadata of the candidates is read in rank order, as lazily as possible: at least this many ids per read
# (more when top_k is large) and at most METADATA_GET_MAX ids per Chroma get call.
METADATA_CHUNK = 256
METADATA_GET_MAX = 4000

# A search with character chips scores the records of the matching files exactly (see Indexer._search_tagged); with
# more candidates than this it falls back to the ordinary search, whose record filter does the character check.
# 30000 records are 8 reads of embeddings and a few hundred ms.
TAGGED_SEARCH_LIMIT = 30000

class _FileExistenceCache:
    """os.path.isfile answered from one directory listing per directory (one stat per file is far slower
    on Windows). Meant to live for a single search, so listings are never reused across searches."""

    def __init__(self):
        # normcased directory -> set of normcased file names; None means "listing failed, ask isfile"
        self._listings = {}

    def _list_directory(self, directory):
        try:
            with os.scandir(directory or ".") as entries:
                return {os.path.normcase(entry.name) for entry in entries if entry.is_file()}
        except (FileNotFoundError, NotADirectoryError):
            return set()
        except OSError:
            return None

    def isfile(self, path):
        directory, name = os.path.split(path)
        key = os.path.normcase(directory)
        if key not in self._listings:
            self._listings[key] = self._list_directory(directory)
        names = self._listings[key]
        if names is None:
            return os.path.isfile(path)
        return os.path.normcase(name) in names

def _is_video(meta):
    # Image records written before video support have no media_type
    return meta.get("media_type", "image") == "video"

def _read_metadatas(collection, ids, metas_by_id):
    """Adds the metadata of the ids not in metas_by_id yet. An id that Chroma no longer has (deleted
    meanwhile) maps to an empty dict, so it is skipped and never asked for again."""
    wanted = [record_id for record_id in ids if record_id not in metas_by_id]
    for start in range(0, len(wanted), METADATA_GET_MAX):
        part = wanted[start:start + METADATA_GET_MAX]
        fetched = collection.get(ids=part, include=["metadatas"])
        # Mapped by id: the order of a get result is not guaranteed
        for record_id, meta in zip(fetched.get("ids") or [], fetched.get("metadatas") or []):
            metas_by_id[record_id] = meta or {}
        for record_id in part:
            metas_by_id.setdefault(record_id, {})

def _video_source_key(path):
    """What a video's frame ids carry in place of its path: the sha256 of its normalized, lower-cased path
    (a pure function of the path, so a sha learned once stays valid)."""
    normalized_path = os.path.abspath(os.path.normpath(path))
    return hashlib.sha256(path_keys.fold(normalized_path).encode("utf-8")).hexdigest()

def _video_sha(record_id):
    """The source key inside a video frame id (video:<sha>:<ms>); None when the id is not of that shape."""
    parts = record_id.split(":")
    return parts[1] if record_id.startswith("video:") and len(parts) >= 3 else None

def _path_from_id(record_id, video_paths):
    """(path, is_video) a record id tells without reading its metadata; path is None when it does not tell.

    Record ids carry the file path. An image record's id is its path (_store_embedded and
    _add_reused_embeddings use the file path as id; so did every record written before video support). A
    video frame's id is video:<_video_source_key(path)>:<ms> (_index_video_file), so its path is known once a
    frame of that video was read (video_paths maps source key -> path). An id that is not an absolute path
    gives no hint; the caller then reads its metadata."""
    if record_id.startswith("video:"):
        sha = _video_sha(record_id)
        return (video_paths.get(sha) if sha is not None else None), True
    return (record_id, False) if os.path.isabs(record_id) else (None, False)

def _learn_video_paths(read_ids, metas_by_id, video_paths):
    """Remembers video path <- source key from the metadata just read. Only a path that really hashes to the
    key in its id is kept, so a record that does not follow the id convention can't plant a wrong path."""
    for record_id in read_ids:
        sha = _video_sha(record_id)
        meta = metas_by_id.get(record_id)
        if sha is not None and meta and _is_video(meta) and meta.get("path") and _video_source_key(meta["path"]) == sha:
            video_paths[sha] = meta["path"]

def _walk_ranking(collection, ids, scores, cut, top_k, metas_by_id, file_exists, video_paths, record_filter=None):
    """Walks the first `cut` ranked ids and returns (found, items); found is a flat list of
    (record_id, metadata, score) in rank order. Records without a path, whose file is gone or that the
    record_filter (search filters, see search_filters.RecordFilter) rejects are skipped.
    An image is one item, a video is one item however many of its frames match (its first frame creates it,
    later frames join it up to VIDEO_FRAMES_PER_RESULT); `items` counts toward top_k.

    Metadata is read chunk by chunk and the walk stops at the end of the chunk in which top_k is reached.
    The rest of that chunk is still walked, but only for the frames of videos already included.

    A record id tells the file path (see _path_from_id), so per chunk:
    (a) paths not known yet are looked up with as few reads as possible: one frame per unknown video, and
        every id that does not carry a path;
    (b) an id whose path is known is dropped without reading its metadata when the filter rejects it or its
        file is gone (this also keeps searches cheap while a whole drive is unplugged);
    (c) the metadata of the other ids is read in one go;
    (d) the ids are walked in rank order; a new item must pass the filter and exist on disk. A dropped id has
        no metadata and is skipped, like an id that Chroma no longer has."""
    found = []
    items = 0
    frames_by_video = {}  # normcased video path -> frames kept
    pos = 0
    while pos < cut and items < top_k:
        end = pos + min(cut - pos, max(METADATA_CHUNK, 2 * (top_k - items)))
        chunk = [record_id for record_id in ids[pos:end] if record_id not in metas_by_id]

        probe = []
        probed_shas = set()
        for record_id in chunk:
            path, is_video = _path_from_id(record_id, video_paths)
            if path is None:
                sha = _video_sha(record_id) if is_video else None
                if sha is None or sha not in probed_shas:
                    probed_shas.add(sha)
                    probe.append(record_id)
        if probe:
            _read_metadatas(collection, probe, metas_by_id)
            _learn_video_paths(probe, metas_by_id, video_paths)

        wanted = []
        for record_id in chunk:
            if record_id in metas_by_id:
                continue
            path, is_video = _path_from_id(record_id, video_paths)
            if path is not None and not (
                (record_filter is None or record_filter.allows_path(path, is_video)) and file_exists.isfile(path)
            ):
                continue
            wanted.append(record_id)
        _read_metadatas(collection, wanted, metas_by_id)
        _learn_video_paths(wanted, metas_by_id, video_paths)

        for i in range(pos, end):
            meta = metas_by_id.get(ids[i])
            path = meta.get("path") if meta else None
            if not path:
                continue
            if _is_video(meta):
                key = os.path.normcase(path)
                kept = frames_by_video.get(key)
                if kept is None:
                    if (items >= top_k or (record_filter is not None and not record_filter.allows_path(path, True))
                            or not file_exists.isfile(path)):
                        continue
                    items += 1
                    kept = 0
                elif kept >= VIDEO_FRAMES_PER_RESULT:
                    continue
                frames_by_video[key] = kept + 1
            else:
                if (items >= top_k or (record_filter is not None and not record_filter.allows_path(path, False))
                        or not file_exists.isfile(path)):
                    continue
                items += 1
            found.append((ids[i], meta, scores[i]))
        pos = end
    return found, items

def _format_search_result(record_id, meta, score, score_kind):
    filepath = meta.get("path")
    file_hash = meta.get("hash")

    # If hash is missing from metadata, compute on the fly so duplicate detection always works
    if not file_hash:
        try:
            file_hash = compute_file_hash(filepath)
        except Exception:
            pass

    return {
        "id": record_id,
        "path": filepath,
        "hash": file_hash,
        "media_type": meta.get("media_type", "image"),
        "timestamp_seconds": meta.get("timestamp_seconds"),
        "scene_id": meta.get("scene_id"),
        "sampling_reason": meta.get("sampling_reason"),
        "score": None if score is None else float(score),
        "score_kind": score_kind
    }

def _walk_file_entries(top):
    """os.walk(top) order (top-down, a directory's files before its subdirectories, symlinked directories not
    followed, unreadable directories skipped), yielding (directory, [os.DirEntry of its files]).
    The entries carry the stat that the directory listing already holds (free on Windows).
    macOS metadata is left out: "__MACOSX" folders and "._<name>" AppleDouble files (see media_image).
    Windows (NTFS) lists a folder in name order; Linux file systems don't, so entries are sorted by name there
    and every run walks the same order."""
    try:
        with os.scandir(top) as scan:
            entries = list(scan)
    except OSError:
        return
    if not path_keys.FOLD_CASE:
        entries.sort(key=lambda entry: entry.name)
    file_entries = []
    subdirectories = []
    for entry in entries:
        if not path_keys.is_valid_name(entry.name):
            print(f"[Indexer] Skipped a name that isn't valid UTF-8 in {top}")
            continue
        try:
            is_dir = entry.is_dir()
        except OSError:
            is_dir = False
        if is_dir:
            if not is_skipped_dir(entry.name):
                subdirectories.append(entry)
        elif not is_macos_junk_file(entry.name):
            file_entries.append(entry)
    yield top, file_entries
    for entry in subdirectories:
        if not entry.is_symlink():
            yield from _walk_file_entries(os.path.join(top, entry.name))

class _ChunkPlan:
    """What one chunk of image files needs, as sorted out by Indexer._classify_chunk."""

    def __init__(self):
        # (path, hash, rotated or None when not read, id of the stored record it replaces or None) of the files
        # that need an embedding (reused or computed)
        self.candidates = []
        self.update_ids = []     # stored records whose metadata is rewritten
        self.update_metas = []
        self.upgrades = 0        # how many of those updates are version upgrades
        self.reembedded = 0      # outdated records of rotated files, embedded again

# Decoding runs on fewer threads than hashing: a 48 MP photo takes a few hundred MB while it is decoded and
# preprocessed (the chunked indexing before kept a whole GPU batch of decoded images in memory)
_DECODE_WORKERS = 8

class _EmbedJob:
    """A file on its way to the GPU: decoded and preprocessed in the pool, embedded in file order.
    stored_id is the record it replaces once stored (a changed file on reindex), or None.
    Followers are (path, stored_id) of same-hash files of the same run that copy its embedding instead of
    being decoded."""
    __slots__ = ("filepath", "file_hash", "stored_id", "future", "followers")

    def __init__(self, filepath, file_hash, stored_id, future, followers=()):
        self.filepath = filepath
        self.file_hash = file_hash
        self.stored_id = stored_id
        self.future = future
        self.followers = list(followers)

def _prepare_file(model_manager, filepath):
    """Pool worker: decodes the file upright and preprocesses it for the model, closing the full-size image
    right away. Returns (PreparedImage, None), or (None, error text) when either step fails."""
    try:
        image = open_image_upright(filepath)[0]
    except Exception as e:
        return None, str(e)
    try:
        return model_manager.prepare_image(image), None
    except Exception as e:
        return None, str(e)
    finally:
        image.close()

def _ordered_results(pool, fn, items, window):
    """Yields (item, fn(item)) in item order while up to `window` calls run ahead in the pool.
    Closing the generator cancels the calls that have not started yet."""
    pending = collections.deque()
    items = iter(items)
    try:
        for item in itertools.islice(items, window):
            pending.append((item, pool.submit(fn, item)))
        while pending:
            item, future = pending.popleft()
            for following in itertools.islice(items, 1):
                pending.append((following, pool.submit(fn, following)))
            yield item, future.result()
    finally:
        for _, future in pending:
            future.cancel()

def _chunked(iterable, size):
    chunk = []
    for item in iterable:
        chunk.append(item)
        if len(chunk) == size:
            yield chunk
            chunk = []
    if chunk:
        yield chunk

class _EmbedQueue:
    """Files waiting for the GPU, in file order. Each one is decoded and preprocessed in the pool as soon as it
    is queued; a file whose hash matches a queued file that is not stored yet follows that file instead."""

    def __init__(self, pool, model_manager):
        self.pool = pool
        self.model_manager = model_manager
        self.jobs = collections.deque()
        self.pending_by_hash = {}

    def __len__(self):
        return len(self.jobs)

    def add(self, filepath, file_hash, stored_id=None, followers=()):
        source = self.pending_by_hash.get(file_hash)
        if source is not None:
            source.followers.append((filepath, stored_id))
            source.followers.extend(followers)
            return
        future = self.pool.submit(_prepare_file, self.model_manager, filepath)
        job = _EmbedJob(filepath, file_hash, stored_id, future, followers)
        self.jobs.append(job)
        self.pending_by_hash[file_hash] = job

    def take(self, count):
        """The oldest jobs; waiting for their preprocessing is up to the caller."""
        return [self.jobs.popleft() for _ in range(min(count, len(self.jobs)))]

    def finish(self, job):
        """The job was stored or failed: later files with its hash no longer follow it."""
        if self.pending_by_hash.get(job.file_hash) is job:
            del self.pending_by_hash[job.file_hash]

    def cancel(self):
        for job in self.jobs:
            job.future.cancel()
        self.jobs.clear()
        self.pending_by_hash.clear()

# Seconds between rebuilds of the stored-hash map after the collection changed (Indexer.content_hash)
STORED_HASH_REFRESH_S = 30.0


class Indexer:
    def __init__(self, model_manager: "ModelManager", db_path=None, data_dir=None, cache_dir=None):
        if db_path is None:
            db_path = paths.CHROMA_DIR
        self.db_path = str(db_path)
            
        self.model_manager = model_manager
        self.client = chromadb.PersistentClient(path=self.db_path)
        self.collection = None
        self.search_sessions = SearchSessions()
        self.data_dir = pathlib.Path(data_dir if data_dir is not None else paths.DATA_DIR)
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.cache_dir = pathlib.Path(cache_dir if cache_dir is not None else paths.CACHE_DIR)
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        # Library-wide duplicates of the active collection (the "Duplicates" filter, visual copies, counts); the
        # look-alike level is kept in cache/duplicates (not touched by the thumbnail cache's Clear buttons)
        self.duplicate_index = DuplicateIndex(VISUAL_DUPLICATE_THRESHOLD, METADATA_GET_MAX,
                                              store_dir=self.cache_dir / "duplicates")
        # Anime characters by name (the Character filter, `characters` of results, the TAG_CHARACTERS task). Off means
        # off: while the feature is not ready every answer is what it was without it. Made before the first
        # switch_collection, which resets its index.
        self.characters = CharacterService(self.data_dir, self.cache_dir, model_manager)
        self.is_tagging_characters = False
        self._character_problems = set()
        # People in photos (faces, the FIND_FACES task). Off means off, as above; made before the first
        # switch_collection too
        self.people = PeopleService(self.data_dir)
        self.is_finding_faces = False
        self._people_problems = set()
        self.video_cache_dir = self.cache_dir / "videos"
        self.folders = FolderRegistry(self.data_dir, self.cache_dir)
        self.media_registry = MediaRegistry(self.data_dir / "media_registry.sqlite3")
        # Place names of the files with GPS (the Place filter, the filter options, `place` of results); the
        # place file is read on first use
        self.places = PlaceResolver()
        # The background warm-up (warmup.CacheWarmer); the app sets one, tests and benches run without
        self.warmer = None
        self.last_media_sync = None
        # (registry key, size, mtime_ns) -> display rotation probed from the file, one probe per file version
        self._probed_video_rotations = {}
        # video source key -> path, learned from metadata reads (a pure function of the path, so never stale)
        self._video_paths_by_sha = {}
        # ((collection name, version), {normcased path: (hash, size, mtime_ns)}, built at) of the image records
        self._stored_hashes = None
        self._stored_hashes_lock = threading.Lock()
        
        # Connect to the collection matching the loaded VLM
        if self.model_manager.current_model_id:
            self.switch_collection(self.model_manager.get_collection_name())
            
        # Guards the progress counters below: the task worker writes them, /status reads them on other threads.
        # Re-entrant (_count_failed_file nests _advance_progress). Held only for a few assignments, never while
        # waiting on pause/cancel, doing file, Chroma or model work, or calling task_context.
        self._status_lock = threading.RLock()
        self.is_indexing = False
        self.cancel_requested = False
        self.total_files = 0
        self.indexed_files = 0
        self.current_file = ""
        self.error_count = 0
        self.failed_files = []
        self.last_task_id = 0
        self.discovered_video_count = 0
        self.indexed_video_frames = 0
        self.is_rebuilding_video_thumbnails = False
        self.rebuilt_video_frames = 0
        self.total_video_frames_to_rebuild = 0

    def cancel_indexing(self):
        self.cancel_requested = True
        print("[Notice] Indexing cancellation requested by user.")

    def _get_selected_folders(self):
        if not self.collection:
            return set()
        return self.folders.selected(self.collection.name)

    def _add_selected_folder(self, folder_path: str):
        if not self.collection:
            return
        self.folders.add(self.collection.name, folder_path)

    def is_path_in_indexed_folders(self, path: str) -> bool:
        """True when path lies in a folder indexed under any collection (used to restrict file-serving endpoints)."""
        return self.folders.is_path_allowed(path, self.collection)

    def _remove_selected_folder(self, folder_path: str):
        if not self.collection:
            return
        self.folders.remove(self.collection.name, folder_path)

    def switch_collection(self, collection_name: str):
        print(f"Switching to Chroma collection: {collection_name}")
        self.duplicate_index.reset()
        self._reset_characters()
        self._reset_people()
        self.collection = CachedCollection(self.client.get_or_create_collection(
            name=collection_name,
            metadata={"hnsw:space": "cosine"}
        ))
        
    def request_warmup(self):
        """Asks the background warm-up to reload the caches of the active collection (after start, a model
        switch, a finished task or a deleted folder). Returns at once; does nothing without a warmer."""
        if self.warmer is not None:
            self.warmer.request()

    def _character_problem(self, what, error):
        """Says once per kind of problem that the character service failed. A failure there never fails a search, an
        indexing run, the filter panel or /status: the caller goes on without characters."""
        if what not in self._character_problems:
            self._character_problems.add(what)
            print(f"[Characters] {what}: {error}")

    def _characters_stale(self):
        """While the library is being indexed or tagged, a character view up to a few seconds old will do."""
        return self.is_indexing or self.is_tagging_characters

    def _reset_characters(self):
        """The collection was switched, cleared or deleted: the character view is rebuilt on the next use (the
        descriptions and what the user made stay)."""
        try:
            self.characters.reset()
        except Exception as e:
            self._character_problem("reset", e)

    def characters_ready(self) -> bool:
        """True when the anime character search is on and its files are there (`characters_ready` of /status)."""
        try:
            return bool(self.characters.ready)
        except Exception as e:
            self._character_problem("status", e)
            return False

    def _people_problem(self, what, error):
        """Says once per kind of problem that the people service failed; only the kind of the error, its text may
        hold a path. A failure there never fails anything else."""
        if what not in self._people_problems:
            self._people_problems.add(what)
            print(f"[Faces] {what}: {type(error).__name__}")

    def _people_stale(self):
        """While the library is being indexed or looked through for faces, a view a few seconds old will do."""
        return self.is_indexing or self.is_finding_faces

    def _forget_people_files(self, all_gone=False):
        """Deletes the found faces and face pictures of photos that are not in the active collection any more (what
        the user decided stays), also while People in photos is off. Never fails what removed the photos. Without an
        active collection nothing goes, as what is indexed is not known, unless `all_gone` says it was deleted."""
        if self.collection is None and not all_gone:
            return
        try:
            self.people.forget_files(self.collection)
        except Exception as e:
            self._people_problem("The face data of removed photos could not be deleted", e)

    def person_face_page(self, person_id, state, offset=0, limit=60, viewer=False):
        """One page of a person's faces (PeopleService.person_faces), each with its photo as a search result
        (`picture`). people.NotReady while the feature is not ready, people.NotFound for an unknown person."""
        collection = self._search_collection() if self.people.ready else None   # none made while it is off
        facts = {}

        def date_of(registry_key):
            if not facts:
                facts.update(self.media_registry.snapshot().facts)
            fact = facts.get(registry_key)
            return fact.taken_at if fact is not None else None

        page = self.people.person_faces(collection, person_id, state, offset, limit, viewer=viewer, date_of=date_of,
                                        reuse_stale=self._people_stale())
        entries = page.pop("entries")  # (face id, source, record id, path)
        unique = list(dict.fromkeys((record_id, path) for _, _, record_id, path in entries))
        pictures = {result["id"]: result for result in self._results_of_entries(collection, unique)}
        page["faces"] = [{"id": face_id, "source": source, "picture": pictures[record_id]}
                         for face_id, source, record_id, _ in entries if record_id in pictures]
        return page

    def _reset_people(self):
        """The collection was switched, cleared or deleted: the people view is made again on the next use (the faces
        and what the user made stay)."""
        try:
            self.people.reset()
        except Exception as e:
            self._people_problem("reset", e)

    @property
    def people_ready(self) -> bool:
        """True when People in photos is on and its files are there (`people_ready` of /status)."""
        try:
            return bool(self.people.ready)
        except Exception as e:
            self._people_problem("status", e)
            return False

    def _ensure_collection(self):
        """Ensure the collection is initialized before use."""
        if not self.collection and self.model_manager.current_model_id:
            self.switch_collection(self.model_manager.get_collection_name())
        return self.collection is not None

    def clear_collection(self):
        """Wipe all data from the active collection."""
        if self.collection:
            collection_name = self.collection.name
            print(f"Clearing collection: {collection_name}")
            self.client.delete_collection(name=collection_name)
            self.folders.forget(collection_name)
            # Reset first, so a look-alike build still running for the old content is not saved again
            self.duplicate_index.reset()
            self.duplicate_index.forget(collection_name)
            self._reset_characters()
            self._reset_people()
            self.switch_collection(collection_name)
            self._forget_people_files()
            self.run_maintenance()

    def delete_collection(self, collection_name: str):
        """Permanently delete a collection and its data."""
        print(f"Deleting Chroma collection: {collection_name}")
        try:
            self.client.delete_collection(name=collection_name)
            active = bool(self.collection and self.collection.name == collection_name)
            if active:
                self.collection = None
                self.duplicate_index.reset()
                self._reset_characters()
                self._reset_people()
            self.folders.forget(collection_name)
            self.duplicate_index.forget(collection_name)
            self._forget_people_files(all_gone=active)
            self.run_maintenance()
        except Exception as e:
            print(f"Error deleting collection {collection_name}: {e}")

    def get_indexed_folders(self):
        """Get a list of unique parent directories and their subfolders currently indexed with existence status and item counts."""
        if not self._ensure_collection():
            return []
        return self.folders.build_tree(self.collection)

    def discover_media_files(self, folder_paths: list[str]):
        """Discover supported images and videos without decoding media files.
        Returns (image paths, video paths, {path: (st_mtime_ns, st_size)}) with the stat of every image and
        video; a file whose stat failed is listed but has no stat entry."""
        image_files = []
        video_files = []
        file_stats = {}

        for directory in folder_paths:
            if self.cancel_requested:
                break
            if not os.path.isdir(directory):
                print(f"[Warning] Indexer: Skipping invalid directory {directory}")
                continue

            for root, file_entries in _walk_file_entries(directory):
                if self.cancel_requested:
                    break
                for entry in file_entries:
                    file_path = os.path.join(root, entry.name)
                    extension = os.path.splitext(entry.name)[1].lower()
                    if extension in IMAGE_EXTENSIONS:
                        image_files.append(file_path)
                    elif extension in VIDEO_EXTENSIONS:
                        video_files.append(file_path)
                    else:
                        continue
                    try:
                        stat = entry.stat()
                        file_stats[file_path] = (stat.st_mtime_ns, stat.st_size)
                    except OSError:
                        pass

        return image_files, video_files, file_stats

    def _sync_stop_check(self, task_context):
        """should_stop callback for the media sync: true once the run is cancelled (blocks while paused)."""
        return self.cancel_requested or (task_context is not None and not task_context.check_paused_or_cancelled())

    def _run_media_sync(self, roots, image_paths, video_paths, stats, task_context=None, on_progress=None,
                        retry_access_errors=False, keep_access_errors=None):
        files = [(path, "image", stats.get(path)) for path in image_paths]
        files += [(path, "video", stats.get(path)) for path in video_paths]
        result = media_sync.sync_media_files(
            self.media_registry, files, roots,
            should_stop=lambda: self._sync_stop_check(task_context), on_progress=on_progress,
            retry_access_errors=retry_access_errors, keep_access_errors=keep_access_errors
        )
        self.last_media_sync = result
        print(
            f"[MediaRegistry] probed {result.probed}, unchanged {result.unchanged}, "
            f"pruned {result.pruned}, errors {result.errors}, skipped {result.skipped} in {result.seconds:.2f} s"
        )
        return result

    def _sync_media_registry(self, roots, image_paths, video_paths, stats, task_context=None):
        """Bring the media registry up to date after an index run. A registry problem is only logged: it
        must never fail the run."""
        try:
            with self._status_lock:
                self.current_file = messages.coded_text("reading_media")
            if task_context:
                task_context.update_progress(
                    task_context.processed_count, task_context.total_count, messages.coded_text("reading_media")
                )
            # A file the OS refused to open before is read again (its permissions may have been fixed, or it
            # was only locked), unless this run just failed to read it too
            with self._status_lock:
                failed = list(self.failed_files)
            self._run_media_sync(roots, image_paths, video_paths, stats, task_context,
                                 retry_access_errors=True, keep_access_errors=failed)
        except Exception as e:
            print(f"[Warning] Indexer: could not update the media registry: {e}")

    def _media_scan_roots(self):
        """The folders of every collection that still exists, as absolute paths without duplicates or
        folders nested in another one; folders that are not directories right now are skipped."""
        existing = {getattr(c, "name", c) for c in self.client.list_collections()}
        folders = [
            folder for name, selected in list(self.folders.selected_folders_by_collection.items())
            if name in existing for folder in list(selected)
        ]
        unique = {}
        for folder in folders:
            path = os.path.abspath(os.path.normpath(folder))
            unique.setdefault(os.path.normcase(path), path)
        missing = [path for path in unique.values() if not os.path.isdir(path)]
        if missing:
            print(f"[Notice] Indexer: skipping media details of folders that are not available: {', '.join(missing)}")
        roots = []
        for path in sorted((p for p in unique.values() if p not in missing), key=len):
            if not security.is_within(path, roots):
                roots.append(path)
        return roots

    def scan_media_info(self, task_context=None):
        """Read the media details of every indexed folder into the media registry. It never touches Chroma
        or the AI model, so it runs without a model loaded."""
        if not self.media_registry.available:
            if task_context:
                task_context.add_error(messages.coded_text("media_registry_unavailable"))
            return
        roots = self._media_scan_roots()
        if task_context:
            task_context.update_progress(0, 0, messages.coded_text("finding_media"))
        images, videos, file_stats = self.discover_media_files(roots)
        if self.cancel_requested:
            return

        def on_progress(done, total):
            if task_context:
                task_context.update_progress(done, total, messages.coded_text("reading_media_count", done=done, total=total))

        # The manual read also tries again the files the OS refused to open (access denied, held by another program)
        result = self._run_media_sync(roots, images, videos, file_stats, task_context, on_progress,
                                      retry_access_errors=True)
        if task_context and not result.stopped and result.probed == 0:
            task_context.update_progress(0, 0, messages.coded_text("media_up_to_date"))

    def get_folder_contents(self, folder_path: str, limit: int = 50000, skip_links: bool = False):
        """List supported media in a folder with indexing status and ghost record detection."""
        collection = self.collection if self._ensure_collection() else None
        return self.folders.folder_contents(collection, folder_path, limit, skip_links=skip_links)

    def _get_existing_video_entries(self, collection_results=None):
        """Group indexed video-frame records by their source video path."""
        if collection_results is None:
            collection_results = self.collection.get(include=["metadatas"])

        grouped = {}
        ids = collection_results.get("ids", []) if collection_results else []
        metadatas = collection_results.get("metadatas", []) if collection_results else []
        for record_id, metadata in zip(ids, metadatas):
            if not metadata or metadata.get("media_type") != "video":
                continue
            source_path = os.path.normpath(metadata.get("path", ""))
            if source_path:
                ts = metadata.get("timestamp_seconds")
                if ts is None:
                    try:
                        ts = float(record_id.split(":")[-1]) / 1000.0
                    except Exception:
                        ts = 0.0
                grouped.setdefault(source_path, []).append({
                    "id": record_id,
                    "timestamp_seconds": float(ts),
                    "source_signature": metadata.get("source_signature")
                })
        return grouped

    def _record_failed_frame(self, path, timestamp, record_id, error):
        print(f"Error indexing video frame {record_id}: {error}")
        with self._status_lock:
            self.error_count += 1
            self.failed_files.append(f"{path} @ {timestamp:.2f}s")

    def _add_video_frame_batch(self, prepared, metadatas, record_ids, task_context=None):
        """Embed and store one batch of prepared video frames, falling back per frame on failure."""
        stored_count = 0
        try:
            embeddings = self.model_manager.embed_prepared(prepared, task_context=task_context)
            if embeddings:
                self.collection.add(
                    embeddings=embeddings,
                    metadatas=metadatas,
                    ids=record_ids
                )
                stored_count = len(record_ids)
        except Exception as e:
            print(f"Video frame batch embedding failed, falling back frame-by-frame: {e}")
            for item, metadata, record_id in zip(prepared, metadatas, record_ids):
                if task_context and not task_context.check_paused_or_cancelled():
                    break
                try:
                    embedding = self.model_manager.embed_prepared([item], task_context=task_context)
                    if embedding:
                        self.collection.add(
                            embeddings=[embedding[0]],
                            metadatas=[metadata],
                            ids=[record_id]
                        )
                        stored_count += 1
                except Exception as frame_error:
                    self._record_failed_frame(metadata["path"], metadata["timestamp_seconds"], record_id, frame_error)
        return stored_count

    def content_hash(self, path) -> str:
        """The sha256 of an image file's bytes, the key of its thumbnail and screen-sized copy in the cache.
        The index stored it with the file's size and modified time; while both still match the file, that
        hash is used and the file is not read (every thumbnail of a large photo, on a slow disk or a network
        share). A file changed since, or not in the index, is read as before."""
        try:
            stat = os.stat(path)
        except OSError:
            return compute_file_hash(path)
        entry = self._stored_hash_map().get(os.path.normcase(os.path.abspath(path)))
        if entry is not None and entry[1] == stat.st_size and entry[2] == stat.st_mtime_ns:
            return entry[0]
        return compute_file_hash(path)

    def _stored_hash_map(self) -> dict:
        """{normcased path: (hash, size, mtime_ns)} of the active collection's image records, from the cached
        metadata scan. Every entry is checked against the file's size and mtime when used, so an older map is
        still safe: after the collection changed it is rebuilt at most every STORED_HASH_REFRESH_S seconds and
        never while indexing (each batch changes the collection), by one thread at a time; the others keep the
        map they have, and a file it doesn't know is read."""
        collection = self.collection
        if collection is None:
            return {}
        key = (collection.name, getattr(collection, "version", None))
        cached = self._stored_hashes
        same_collection = cached is not None and cached[0][0] == key[0]
        if same_collection:
            if key[1] is not None and cached[0] == key:
                return cached[1]
            if self.is_indexing or time.monotonic() - cached[2] < STORED_HASH_REFRESH_S:
                return cached[1]
        if not self._stored_hashes_lock.acquire(blocking=False):
            return cached[1] if same_collection else {}
        try:
            mapping = {}
            try:
                scan = collection.get(include=["metadatas"])
            except Exception:
                return cached[1] if same_collection else mapping
            for meta in scan.get("metadatas") or []:
                if not meta or meta.get("media_type", "image") != "image":
                    continue
                file_hash, path, size, mtime_ns = meta.get("hash"), meta.get("path"), meta.get("size"), meta.get("mtime_ns")
                if isinstance(file_hash, str) and isinstance(path, str) and isinstance(size, int) and isinstance(mtime_ns, int):
                    mapping[os.path.normcase(os.path.abspath(path))] = (file_hash, size, mtime_ns)
            self._stored_hashes = (key, mapping, time.monotonic())
            return mapping
        finally:
            self._stored_hashes_lock.release()

    def video_rotation(self, path, stat=None) -> int:
        """Display rotation (PyAV degrees) of a video. The video signature and the thumbnail cache key need it
        without decoding the video, so an unchanged video is never opened when the media registry knows it:
        the registry row counts when it is a video row of the file's current size and mtime. Otherwise the
        file is probed, once per file version and process; a failed probe counts as no rotation."""
        if stat is None:
            stat = os.stat(path)
        key = MediaRegistry.key_for(path)
        fact = self.media_registry.snapshot().facts.get(key)
        if (fact is not None and fact.media_type == "video" and fact.rotation is not None
                and fact.size == stat.st_size and fact.mtime_ns == stat.st_mtime_ns):
            return fact.rotation
        version = (key, stat.st_size, stat.st_mtime_ns)
        if version not in self._probed_video_rotations:
            try:
                rotation = int(probe_video_info(path)["rotation"] or 0)
            except Exception:
                rotation = 0
            self._probed_video_rotations[version] = rotation
        return self._probed_video_rotations[version]

    def _index_video_file(self, filepath, source_signature, batch_size, task_context=None, rotation=0):
        """Extract and index adaptive scene-aware frames from one video. A producer thread decodes, thumbnails
        and preprocesses the frames while this thread embeds the batch before."""
        normalized_path = os.path.abspath(os.path.normpath(filepath))
        source_key = _video_source_key(normalized_path)
        stat = os.stat(normalized_path)
        pending_prepared = []
        pending_metadatas = []
        pending_ids = []
        attempted_ids = []
        stored_count = 0
        frames = queue.Queue(maxsize=2 * batch_size)
        stop = threading.Event()

        def should_cancel_fn():
            if stop.is_set() or self.cancel_requested:
                return True
            if task_context and not task_context.check_paused_or_cancelled():
                return True
            return False

        def hand_over(item):
            """Blocks while the queue is full; False once this thread stopped taking frames."""
            while not stop.is_set():
                try:
                    frames.put(item, timeout=0.2)
                    return True
                except queue.Full:
                    pass
            return False

        def produce():
            try:
                for timestamp, image, sampling_metadata in iter_video_frames(
                    normalized_path,
                    should_cancel=should_cancel_fn
                ):
                    try:
                        if should_cancel_fn():
                            break
                        # Save 480x480 thumbnail at indexing time for instant 0ms search lookup
                        save_video_frame_thumbnail(
                            normalized_path, timestamp, image, self.video_cache_dir, stat, rotation=rotation
                        )
                        try:
                            item = ("frame", timestamp, self.model_manager.prepare_image(image), sampling_metadata)
                        except Exception as e:
                            item = ("frame_error", timestamp, e, None)
                    finally:
                        image.close()
                    if not hand_over(item):
                        return
                hand_over(("end", None, None, None))
            except BaseException as e:
                hand_over(("error", None, e, None))

        producer = threading.Thread(target=produce, name="vblis-video-frames", daemon=True)
        producer.start()
        try:
            while True:
                kind, timestamp, payload, sampling_metadata = frames.get()
                if kind == "end":
                    break
                if kind == "error":
                    raise payload

                timestamp_ms = int(round(timestamp * 1000))
                record_id = f"video:{source_key}:{timestamp_ms}"
                if kind == "frame_error":
                    self._record_failed_frame(normalized_path, timestamp, record_id, payload)
                    continue
                frame_hash = hashlib.sha256(
                    f"{source_key}:{source_signature}:{timestamp_ms}".encode("utf-8")
                ).hexdigest()
                pending_prepared.append(payload)
                pending_metadatas.append({
                    "path": normalized_path,
                    "hash": frame_hash,
                    "media_type": "video",
                    "timestamp_seconds": float(timestamp),
                    "sampling_strategy": VIDEO_SAMPLING_VERSION,
                    "analysis_interval_seconds": VIDEO_ANALYSIS_INTERVAL_SECONDS,
                    "max_sample_gap_seconds": VIDEO_MAX_SAMPLE_GAP_SECONDS,
                    "scene_id": sampling_metadata["scene_id"],
                    "sampling_reason": sampling_metadata["sampling_reason"],
                    "scene_change_score": sampling_metadata["scene_change_score"],
                    "source_signature": source_signature
                })
                pending_ids.append(record_id)
                attempted_ids.append(record_id)

                if len(pending_prepared) >= batch_size:
                    stored_count += self._add_video_frame_batch(
                        pending_prepared, pending_metadatas, pending_ids, task_context=task_context
                    )
                    pending_prepared, pending_metadatas, pending_ids = [], [], []

            if self.cancel_requested or (task_context and task_context.cancel_requested):
                if attempted_ids:
                    self.collection.delete(ids=attempted_ids)
                return 0

            if pending_prepared:
                stored_count += self._add_video_frame_batch(
                    pending_prepared, pending_metadatas, pending_ids, task_context=task_context
                )

            if stored_count == 0:
                raise ValueError(messages.coded_text("no_video_frames"))
            return stored_count
        except Exception:
            if attempted_ids:
                try:
                    self.collection.delete(ids=attempted_ids)
                except Exception:
                    pass
            raise
        finally:
            stop.set()
            producer.join()

    def _take_records(self, record_ids):
        """Deletes records and returns them (ids, embeddings, metadatas) for _restore_records; None when there
        are none. When they cannot be read first they are deleted all the same, as a re-index needs."""
        if not record_ids:
            return None
        backup = None
        try:
            ids, embeddings, metadatas = [], [], []
            for start in range(0, len(record_ids), METADATA_GET_MAX):
                got = self.collection.get(ids=record_ids[start:start + METADATA_GET_MAX],
                                          include=["embeddings", "metadatas"])
                got_embeddings = got.get("embeddings")
                for index, record_id in enumerate(got.get("ids") or []):
                    if got_embeddings is None or got_embeddings[index] is None:
                        continue
                    ids.append(record_id)
                    embeddings.append([float(x) for x in got_embeddings[index]])
                    metadatas.append(got["metadatas"][index])
            if ids:
                backup = (ids, embeddings, metadatas)
        except Exception as e:
            print(f"[Notice] Could not keep a copy of {len(record_ids)} old video frame records: {e}")
        self.collection.delete(ids=record_ids)
        return backup

    def _restore_records(self, backup):
        """Puts back what _take_records returned; a failure is reported and otherwise ignored."""
        if not backup:
            return
        ids, embeddings, metadatas = backup
        try:
            self._write_in_slices(self.collection.upsert, ids, embeddings=embeddings, metadatas=metadatas)
        except Exception as e:
            print(f"[Notice] Could not put back {len(ids)} old video frame records: {e}")

    def _index_video_files(self, video_files, existing_video_entries=None, task_context=None):
        """Index new or changed videos while preserving unchanged frame records."""
        existing_video_entries = existing_video_entries or {}
        batch_size = self.model_manager.get_effective_batch_size()

        for filepath in video_files:
            if self.cancel_requested or (task_context and not task_context.check_paused_or_cancelled()):
                break

            normalized_path = os.path.abspath(os.path.normpath(filepath))
            with self._status_lock:
                self.current_file = normalized_path
            if task_context:
                task_context.update_progress(*self._progress_counts(), os.path.basename(normalized_path))
            try:
                stat = os.stat(normalized_path)
                rotation = self.video_rotation(normalized_path, stat)
                source_signature = get_video_signature(normalized_path, rotation, stat)
                previous_entries = existing_video_entries.get(normalized_path, [])
                if previous_entries and all(
                    entry.get("source_signature") == source_signature
                    for entry in previous_entries
                ):
                    with self._status_lock:
                        self.indexed_video_frames += len(previous_entries)
                    continue

                # The new frames can have the ids of the old ones, so the old records go first. They are kept
                # in memory and put back when the video fails or the run is cancelled: the video stays
                # searchable, and its old signature makes the next run index it again.
                old_ids = [entry["id"] for entry in previous_entries]
                backup = self._take_records(old_ids)
                try:
                    frame_count = self._index_video_file(
                        normalized_path, source_signature, batch_size, task_context=task_context, rotation=rotation
                    )
                except BaseException:
                    self._restore_records(backup)
                    raise
                if frame_count == 0:  # cancelled part-way: the new frames were removed again
                    self._restore_records(backup)
                with self._status_lock:
                    self.indexed_video_frames += frame_count
            except Exception as e:
                print(f"Error indexing video {normalized_path}: {e}")
                with self._status_lock:
                    self.error_count += 1
                    self.failed_files.append(normalized_path)
                if task_context:
                    task_context.add_error(messages.file_error(os.path.basename(normalized_path), e))
            finally:
                self._advance_progress(normalized_path, task_context)

    def delete_folder_index(self, folder_path: str):
        """Delete all index entries belonging to a specific folder."""
        if not self._ensure_collection():
            return 0
            
        try:
            norm_folder = os.path.abspath(os.path.normpath(folder_path))
            norm_folder_lower = path_keys.fold(norm_folder)
            self._remove_selected_folder(folder_path)
            
            results = self.collection.get(include=["metadatas"])
            ids_to_delete = []
            
            for i, meta in enumerate(results["metadatas"]):
                if meta and "path" in meta:
                    file_path = os.path.abspath(os.path.normpath(meta["path"]))
                    file_path_lower = path_keys.fold(file_path)
                    if file_path_lower == norm_folder_lower or file_path_lower.startswith(norm_folder_lower + os.sep):
                        ids_to_delete.append(results["ids"][i])
            
            if ids_to_delete:
                print(f"Deleting {len(ids_to_delete)} entries for folder: {folder_path}")
                self.collection.delete(ids=ids_to_delete)
                self._forget_people_files()
                self.run_maintenance()
                return len(ids_to_delete)
            return 0
        except Exception as e:
            print(f"Error deleting folder index: {e}")
            raise e
            
    def get_status(self):
        # One consistent read of the counters; nothing below waits on the task worker (a paused task included)
        with self._status_lock:
            is_indexing = self.is_indexing
            total_files = self.total_files
            indexed_files = self.indexed_files
            current_file = self.current_file
            error_count = self.error_count
            failed_files = list(self.failed_files)
            last_task_id = self.last_task_id
            discovered_video_count = self.discovered_video_count
            indexed_video_frames = self.indexed_video_frames
            is_rebuilding = self.is_rebuilding_video_thumbnails
            rebuilt_frames = self.rebuilt_video_frames
            frames_to_rebuild = self.total_video_frames_to_rebuild
        return {
            "is_indexing": is_indexing,
            "progress": f"{indexed_files}/{total_files}" if total_files > 0 else "0/0",
            "percent": (indexed_files / total_files * 100) if total_files > 0 else 0,
            "total_files": total_files,
            "indexed_files": indexed_files,
            "current_file": current_file,
            **messages.code_fields(current_file, "current_file"),
            "errors": error_count,
            "failed_files": failed_files,
            "last_task_id": last_task_id,
            "is_downloading": self.model_manager.is_downloading,
            "download_total_bytes": self.model_manager.download_total_bytes,
            "download_current_bytes": self.model_manager.download_current_bytes,
            "download_speed": self.model_manager.download_speed,
            "download_eta": self.model_manager.download_eta,
            "download_error": self.model_manager.download_error,
            **messages.code_fields(self.model_manager.download_error, "download_error"),
            "cancel_download": self.model_manager.cancel_download,
            "is_loading_model": self.model_manager.is_loading_model,
            "oom_triggered": getattr(self.model_manager, "oom_triggered", False),
            "cancel_requested": self.cancel_requested,
            "discovered_video_count": discovered_video_count,
            "indexed_video_frames": indexed_video_frames,
            "is_rebuilding_video_thumbnails": is_rebuilding,
            "rebuilt_video_frames": rebuilt_frames,
            "total_video_frames_to_rebuild": frames_to_rebuild
        }

    def regenerate_video_thumbnails(self, task_context=None):
        """Regenerate all video frame thumbnails for all indexed videos in the active collection."""
        if (self.is_indexing or self.is_rebuilding_video_thumbnails) and task_context is None:
            return {"status": "error", "message": "Another indexing or rebuild task is already running."}

        if not self._ensure_collection():
            if task_context:
                task_context.add_error(messages.coded_text("no_active_collection"))
            return {"status": "error", "message": "No active collection."}

        with self._status_lock:
            self.is_rebuilding_video_thumbnails = True
            self.rebuilt_video_frames = 0
            self.total_video_frames_to_rebuild = 0

        try:
            entries_by_path = self._get_existing_video_entries()
            if not entries_by_path:
                if task_context:
                    task_context.update_progress(0, 0, messages.coded_text("no_video_records"))
                return {"status": "success", "message": "No indexed video records found.", "rebuilt": 0}

            total_frames = 0
            for filepath, entries in entries_by_path.items():
                if os.path.isfile(filepath):
                    total_frames += len(entries)
            with self._status_lock:
                self.total_video_frames_to_rebuild = total_frames
            if task_context:
                task_context.update_progress(0, total_frames, messages.coded_text("rebuilding_thumbnails"))

            for filepath, entries in entries_by_path.items():
                if self.cancel_requested or (task_context and not task_context.check_paused_or_cancelled()):
                    break
                if not os.path.isfile(filepath):
                    continue
                try:
                    rotation = self.video_rotation(filepath)
                except OSError:
                    continue  # vanished since the check above
                timestamps = [float(e["timestamp_seconds"]) for e in entries if "timestamp_seconds" in e]
                if timestamps:
                    def on_frame_done(_ts):
                        with self._status_lock:
                            self.rebuilt_video_frames += 1
                            rebuilt, total = self.rebuilt_video_frames, self.total_video_frames_to_rebuild
                        if task_context:
                            task_context.update_progress(rebuilt, total, os.path.basename(filepath))

                    extract_video_frames_batch(
                        filepath, timestamps, self.video_cache_dir, on_frame_saved=on_frame_done, rotation=rotation
                    )

            with self._status_lock:
                rebuilt = self.rebuilt_video_frames
            return {
                "status": "success",
                "message": f"Successfully regenerated {rebuilt} video thumbnails.",
                "rebuilt": rebuilt
            }
        except Exception as e:
            print(f"Error rebuilding video thumbnails: {e}")
            if task_context:
                task_context.add_error(messages.text_of(e))
            return {"status": "error", "message": str(e)}
        finally:
            with self._status_lock:
                self.is_rebuilding_video_thumbnails = False

    def _stop_requested(self, task_context):
        return self.cancel_requested or bool(task_context and not task_context.check_paused_or_cancelled())

    def _progress_counts(self):
        """(indexed_files, total_files) read together, to hand to task_context.update_progress."""
        with self._status_lock:
            return self.indexed_files, self.total_files

    def _advance_progress(self, filepath, task_context, count=1):
        with self._status_lock:
            self.indexed_files += count
            indexed, total = self.indexed_files, self.total_files
        if task_context:
            task_context.update_progress(indexed, total, os.path.basename(filepath))

    def _record_failed_file(self, filepath, err, task_context):
        print(f"Error preparing {filepath}: {err}")
        self._count_failed_file(filepath, err, task_context)

    def _count_failed_file(self, filepath, err, task_context):
        with self._status_lock:
            self.error_count += 1
            self.failed_files.append(filepath)
        if task_context:
            task_context.add_error(messages.file_error(os.path.basename(filepath), err))
        self._advance_progress(filepath, task_context)

    @staticmethod
    def _stat_metadata(stats, filepath):
        stat = stats.get(filepath) if stats else None
        return {"mtime_ns": int(stat[0]), "size": int(stat[1])} if stat else {}

    @staticmethod
    def _image_record_metadata(filepath, file_hash, stat_metadata):
        return {"path": filepath, "hash": file_hash, "media_type": "image",
                "embed_version": IMAGE_EMBED_VERSION, **stat_metadata}

    @staticmethod
    def _split_unchanged_images(files, known, stats):
        """Splits files into (still to check, unchanged): a file is unchanged when its record is current and
        its size and mtime are those stored with the record, so it needs no hashing or any other file I/O."""
        pending = []
        unchanged = []
        for filepath in files:
            entry = known.get(filepath)
            stat = stats.get(filepath)
            if entry and stat:
                meta = entry[2]
                if (embed_version_is_current(filepath, meta.get("embed_version", 1))
                        and meta.get("mtime_ns") == stat[0] and meta.get("size") == stat[1]):
                    unchanged.append(filepath)
                    continue
            pending.append(filepath)
        return pending, unchanged

    def _classify_chunk(self, chunk_files, results, known, stats, task_context):
        """Sorts the inspected files of a chunk, in file order: failures are reported, files whose record is
        still right are finished (a stat or version change only queues a metadata update), the rest become
        candidates for an embedding, each with the stored record it replaces."""
        plan = _ChunkPlan()
        for filepath in chunk_files:
            _, file_hash, rotated, err = results[filepath]
            if err or not file_hash:
                self._record_failed_file(filepath, err, task_context)
                continue

            if known is not None and filepath in known:
                stat_metadata = self._stat_metadata(stats, filepath)
                stored_id, stored_hash, stored_meta = known[filepath]
                # If already in DB with same hash, skip
                if stored_hash == file_hash:
                    outdated = not embed_version_is_current(filepath, stored_meta.get("embed_version", 1))
                    if not (outdated and rotated):
                        if outdated:
                            # Same pixels as when it was embedded, so only the version mark is missing
                            plan.update_ids.append(stored_id)
                            plan.update_metas.append({**stored_meta, "embed_version": IMAGE_EMBED_VERSION, **stat_metadata})
                            plan.upgrades += 1
                        elif any(stored_meta.get(key) != value for key, value in stat_metadata.items()):
                            # Touched or copied without changing the bytes: remember the new size and mtime
                            plan.update_ids.append(stored_id)
                            plan.update_metas.append({**stored_meta, **stat_metadata})
                        self._advance_progress(filepath, task_context)
                        continue
                    # Embedded sideways before orientation was applied: handled like a changed file
                    plan.reembedded += 1
                # The stored record goes when the new embedding is stored (or the file fails), so a stopped run
                # leaves it in place
                plan.candidates.append((filepath, file_hash, rotated, stored_id))
                continue
            plan.candidates.append((filepath, file_hash, rotated, None))
        return plan

    def _max_write_batch(self):
        try:
            return max(1, int(self.client.get_max_batch_size()))
        except Exception:
            return 4096

    def _write_in_slices(self, write, ids, **columns):
        """Chroma rejects an add or update of more records than the client's max batch size: write in slices."""
        step = self._max_write_batch()
        for start in range(0, len(ids), step):
            write(ids=ids[start:start + step], **{key: values[start:start + step] for key, values in columns.items()})

    def _apply_record_updates(self, plan, label, task_context):
        """Writes the chunk's queued metadata updates. Returns how many version upgrades succeeded."""
        if not plan.update_ids:
            return 0
        try:
            self._write_in_slices(self.collection.update, plan.update_ids, metadatas=plan.update_metas)
            return plan.upgrades
        except Exception as e:
            print(f"Error upgrading index records during {label.lower()}: {e}")
            if task_context:
                task_context.add_error(messages.coded_text("index_upgrade_failed", error=str(e)))
            return 0

    def _delete_records(self, record_ids):
        if not record_ids:
            return
        try:
            self.collection.delete(ids=record_ids)
        except Exception:
            pass

    def _find_reusable_embeddings(self, hashes):
        """One bulk ChromaDB query: {hash: (stored embedding, record is current, its embed version)} for the
        hashes already indexed."""
        existing_hash_map = {}
        try:
            db_hits = self.collection.get(
                where={"hash": {"$in": list(set(hashes))}},
                include=["embeddings", "metadatas"]
            )
            if db_hits and db_hits.get("metadatas"):
                for meta, emb in zip(db_hits["metadatas"], db_hits["embeddings"]):
                    if meta and "hash" in meta and emb is not None and len(emb) > 0:
                        version = meta.get("embed_version", 1)
                        current = embed_version_is_current(meta.get("path") or "", version)
                        # Several records can share a hash: prefer one embedded the current way
                        if meta["hash"] not in existing_hash_map or (current and not existing_hash_map[meta["hash"]][1]):
                            existing_hash_map[meta["hash"]] = (emb, current, version)
        except Exception:
            pass
        return existing_hash_map

    def _add_reused_embeddings(self, reused, stats, task_context):
        """Stores (path, hash, embedding, replaced record id) records that copy an already computed embedding,
        in one add, after deleting the records they replace (a new id can equal a stored one)."""
        self._delete_records([stored_id for _, _, _, stored_id in reused if stored_id is not None])
        ids = [filepath for filepath, _, _, _ in reused]
        metadatas = [
            self._image_record_metadata(filepath, file_hash, self._stat_metadata(stats, filepath))
            for filepath, file_hash, _, _ in reused
        ]
        try:
            self._write_in_slices(self.collection.add, ids, embeddings=[emb for _, _, emb, _ in reused], metadatas=metadatas)
        except Exception as e:
            print(f"Batch add of reused embeddings failed, falling back to one by one: {e}")
            for (filepath, _, embedding, _), metadata in zip(reused, metadatas):
                try:
                    self.collection.add(embeddings=[embedding], metadatas=[metadata], ids=[filepath])
                except Exception as ex:
                    print(f"Error adding reused embedding for {filepath}: {ex}")
                    if task_context:
                        task_context.add_error(messages.file_error(os.path.basename(filepath), ex))
        self._advance_progress(ids[-1], task_context, count=len(ids))

    def _store_embedded(self, pairs, embed_queue, stats, task_context):
        """Stores (job, embedding) pairs, each job together with its followers, after deleting the records they
        replace (a new id can equal a stored one)."""
        ids, metadatas, embeddings, replaced = [], [], [], []
        for job, embedding in pairs:
            for filepath, stored_id in [(job.filepath, job.stored_id)] + job.followers:
                ids.append(filepath)
                metadatas.append(self._image_record_metadata(filepath, job.file_hash, self._stat_metadata(stats, filepath)))
                embeddings.append(embedding)
                if stored_id is not None:
                    replaced.append(stored_id)
        self._delete_records(replaced)
        self._write_in_slices(self.collection.add, ids, embeddings=embeddings, metadatas=metadatas)
        for job, _ in pairs:
            embed_queue.finish(job)
        self._advance_progress(ids[-1], task_context, count=len(ids))

    def _fail_job(self, job, err, embed_queue, task_context):
        """Counts a queued file as failed; a changed file loses its outdated record, as before. Its followers get
        their own attempt instead of copying nothing."""
        embed_queue.finish(job)
        if job.stored_id is not None:
            self._delete_records([job.stored_id])
        self._count_failed_file(job.filepath, err, task_context)
        if job.followers:
            (filepath, stored_id), rest = job.followers[0], job.followers[1:]
            embed_queue.add(filepath, job.file_hash, stored_id, rest)

    @staticmethod
    def _is_rotated(filepath, rotated, embed_version=1):
        """Whether an embedding made under `embed_version` shows this file turned differently from today. For
        version 1 that is `rotated` as inspected, or read now when it was not needed before. A file whose
        orientation cannot be read counts as rotated, so it never copies an embedding that may be wrong."""
        try:
            if embed_version >= 2:
                return embedding_is_outdated(filepath, embed_version)
            if rotated is not None:
                return rotated
            return read_rotated(filepath)
        except Exception:
            return True

    def _embed_next_batch(self, embed_queue, batch_size, stats, label, task_context):
        """Embeds the oldest queued files as one GPU batch, falling back to one file at a time."""
        ready = []
        for job in embed_queue.take(batch_size):
            prepared, err = job.future.result()
            if prepared is None:
                print(f"Error preparing {job.filepath}: {err}")
                self._fail_job(job, err, embed_queue, task_context)
            else:
                ready.append((job, prepared))
        if not ready:
            return
        try:
            embeddings = self.model_manager.embed_prepared([prepared for _, prepared in ready], task_context=task_context)
            if embeddings:
                # Fewer embeddings than files only when stopped half-way: those are left out
                self._store_embedded(list(zip([job for job, _ in ready], embeddings)), embed_queue, stats, task_context)
        except Exception as e:
            print(f"Batch embedding failed during {label.lower()}, falling back to item-by-item: {e}")
            for job, prepared in ready:
                if self._stop_requested(task_context):
                    break
                try:
                    embedding = self.model_manager.embed_prepared([prepared], task_context=task_context)
                    if embedding:
                        self._store_embedded([(job, embedding[0])], embed_queue, stats, task_context)
                except Exception as ex:
                    print(f"Error in {label.lower()} item fallback {job.filepath}: {ex}")
                    self._fail_job(job, ex, embed_queue, task_context)

    def _index_image_files(self, files, task_context=None, known=None, label="Indexing", stats=None):
        """Embed and store image files (shared by index and reindex).
        known=None (index): files are the pending ones and are all added.
        known={normalized path: (stored record id, stored hash, stored metadata)} (reindex): a file whose hash
        is unchanged is skipped, a changed one has its stored record deleted before it is added again.
        A record from before IMAGE_EMBED_VERSION (embedded without EXIF orientation) keeps its embedding and
        only gets its metadata upgraded, unless the file is rotated: then it is embedded again.
        stats={path as in files: (st_mtime_ns, st_size)} is stored with every record written. On reindex a
        current record whose stored size and mtime match is trusted without even hashing the file.
        Only files that really need an embedding are decoded; a file whose hash is already indexed, or queued
        earlier in this run, copies that embedding.
        The work is pipelined: a pool hashes the files ahead of this thread, which sorts them a chunk at a time
        and queues the ones that need the GPU; a smaller pool decodes and preprocesses those while the GPU
        embeds the batch before.
        Returns (records with upgraded metadata, rotated records embedded again).
        """
        upgraded_count = 0
        reembedded_count = 0
        stats = stats or {}
        batch_size = self.model_manager.get_effective_batch_size()
        max_workers = min(16, max(2, (os.cpu_count() or 4)))
        decode_workers = min(max_workers, _DECODE_WORKERS)
        # How many files may be queued for the GPU (being decoded, or ready) before the oldest batch is embedded
        queue_limit = max(2 * batch_size, 2 * decode_workers)

        if known is not None:
            files, unchanged = self._split_unchanged_images(files, known, stats)
            if unchanged:
                self._advance_progress(unchanged[-1], task_context, count=len(unchanged))
        if not files:
            return upgraded_count, reembedded_count

        def inspect(filepath):
            # The orientation only decides something for records from before IMAGE_EMBED_VERSION, and reading it
            # can cost a full decode (PNG), so it is read up front only for those
            entry = known.get(filepath) if known is not None else None
            version = entry[2].get("embed_version", 1) if entry is not None else IMAGE_EMBED_VERSION
            outdated = entry is not None and not embed_version_is_current(filepath, version)
            return inspect_file(filepath, orientation=outdated, embed_version=version)

        stopped = False
        with ThreadPoolExecutor(max_workers=max_workers) as inspect_pool, \
                ThreadPoolExecutor(max_workers=decode_workers) as decode_pool:
            embed_queue = _EmbedQueue(decode_pool, self.model_manager)
            # 1. File hashing and EXIF orientation from the header (no pixel decoding) run ahead in the pool
            inspected = _ordered_results(inspect_pool, inspect, files, 4 * max_workers)
            try:
                for chunk in _chunked(inspected, batch_size):
                    if self._stop_requested(task_context):
                        stopped = True
                        break
                    chunk_files = [filepath for filepath, _ in chunk]
                    with self._status_lock:
                        self.current_file = chunk_files[0]
                    if task_context:
                        task_context.update_progress(*self._progress_counts(), os.path.basename(chunk_files[0]))

                    # 2. Sort the chunk and write its record updates
                    plan = self._classify_chunk(chunk_files, dict(chunk), known, stats, task_context)
                    reembedded_count += plan.reembedded
                    upgraded_count += self._apply_record_updates(plan, label, task_context)

                    # 3. Content that is already indexed is copied in one add; the rest is queued for the GPU
                    if plan.candidates:
                        existing_hash_map = self._find_reusable_embeddings([file_hash for _, file_hash, _, _ in plan.candidates])
                        reused = []
                        for filepath, file_hash, rotated, stored_id in plan.candidates:
                            hit = existing_hash_map.get(file_hash)
                            # A stored embedding made without orientation is only right for a file that is not rotated
                            if hit and (hit[1] or not self._is_rotated(filepath, rotated, hit[2])):
                                reused.append((filepath, file_hash, hit[0], stored_id))
                            else:
                                embed_queue.add(filepath, file_hash, stored_id)
                        if reused:
                            self._add_reused_embeddings(reused, stats, task_context)

                    # 4. Embed the oldest batches while the pools work ahead, so the queue stays bounded
                    while len(embed_queue) >= queue_limit:
                        if self._stop_requested(task_context):
                            stopped = True
                            break
                        self._embed_next_batch(embed_queue, batch_size, stats, label, task_context)
                    if stopped:
                        break

                while not stopped and len(embed_queue):
                    if self._stop_requested(task_context):
                        stopped = True
                        break
                    self._embed_next_batch(embed_queue, batch_size, stats, label, task_context)
            finally:
                inspected.close()
                embed_queue.cancel()

        if stopped:
            print(f"[Notice] {label} cancelled by user.")
        return upgraded_count, reembedded_count

    def _start_run_counters(self):
        """Start of an index or reindex run: every counter back to zero together, the total too, so a poll
        during discovery reads 0/0 and not the previous run's total next to indexed 0."""
        with self._status_lock:
            self.is_indexing = True
            self.error_count = 0
            self.indexed_files = 0
            self.total_files = 0
            self.discovered_video_count = 0
            self.indexed_video_frames = 0
            self.failed_files = []

    def _finish_run(self):
        with self._status_lock:
            self.is_indexing = False
            self.current_file = ""
            self.last_task_id += 1
        # A run can also replace the records of changed files: what was found in the old content goes
        self._forget_people_files()

    def batch_index_folders(self, folder_paths: list[str], task_context=None):
        if self.is_indexing and task_context is None:
            return  # Prevent concurrent indexing
            
        self.cancel_requested = False
        self._start_run_counters()
        self.model_manager.oom_triggered = False
        self.model_manager.oom_triggered_count = 0

        # Ensure collection is set
        if not self.collection:
            self.switch_collection(self.model_manager.get_collection_name())

        for folder_path in folder_paths:
            if os.path.isdir(folder_path):
                self._add_selected_folder(folder_path)

        try:
            if task_context:
                task_context.update_progress(0, 0, messages.coded_text("discovering_media"))
            files_to_index, discovered_videos, file_stats = self.discover_media_files(folder_paths)
            total_files = len(files_to_index) + len(discovered_videos)
            with self._status_lock:
                self.discovered_video_count = len(discovered_videos)
                self.total_files = total_files
            if task_context:
                task_context.update_progress(0, total_files, messages.coded_text("comparing_index"))

            # Get existing IDs (paths) to avoid redundant work
            existing_results = self.collection.get(include=["metadatas"])
            # Compared by normalized path so the same file reached through a differently written folder
            # path (slashes, "." segments, drive-letter case) is not indexed twice
            existing_paths = set()
            if existing_results:
                for meta in existing_results.get("metadatas") or []:
                    if meta and meta.get("path") and meta.get("media_type", "image") != "video":
                        existing_paths.add(os.path.normcase(os.path.normpath(meta["path"])))
            existing_video_entries = self._get_existing_video_entries(existing_results)
            
            # Filter out already indexed files
            pending_files = [f for f in files_to_index if os.path.normcase(os.path.normpath(f)) not in existing_paths]
            with self._status_lock:
                self.indexed_files = len(files_to_index) - len(pending_files)
            if task_context:
                task_context.update_progress(*self._progress_counts(), messages.coded_text("indexing_items"))

            self._index_image_files(pending_files, task_context=task_context, label="Indexing", stats=file_stats)

            if not self.cancel_requested and not (task_context and task_context.cancel_requested):
                self._index_video_files(discovered_videos, existing_video_entries, task_context=task_context)

            if not self.cancel_requested and not (task_context and task_context.cancel_requested):
                roots = [folder for folder in folder_paths if os.path.isdir(folder)]
                self._sync_media_registry(roots, files_to_index, discovered_videos, file_stats, task_context)
        finally:
            self._finish_run()

    def reindex_directory(self, directory: str, task_context=None):
        """Synchronize the index with the current state of a directory.
        Adds new/changed files, removes files no longer on disk.
        """
        if self.is_indexing and task_context is None:
            return
            
        if not os.path.isdir(directory):
            print(f"[Error] Cannot reindex: Directory '{directory}' not found.")
            if task_context:
                task_context.add_error(messages.coded_text("directory_not_found", directory=directory))
            return

        self.cancel_requested = False
        self._start_run_counters()
        self.model_manager.oom_triggered = False
        self.model_manager.oom_triggered_count = 0

        if not self.collection:
            self.switch_collection(self.model_manager.get_collection_name())

        self._add_selected_folder(directory)

        try:
            norm_target = os.path.normpath(directory)
            if task_context:
                task_context.update_progress(0, 0, messages.coded_text("scanning_folder", folder=os.path.basename(norm_target)))

            # 1. Get current files on disk
            discovered_images, discovered_videos, file_stats = self.discover_media_files([directory])
            disk_files = [os.path.normpath(path) for path in discovered_images]
            disk_video_files = [os.path.normpath(path) for path in discovered_videos]
            disk_stats = {os.path.normpath(path): stat for path, stat in file_stats.items()}
            with self._status_lock:
                self.discovered_video_count = len(discovered_videos)

            # 2. Get current files in index for this directory
            results = self.collection.get(include=["metadatas"])
            db_entries = [] # List of (id, path, hash)
            if results and results.get("metadatas"):
                for i, meta in enumerate(results["metadatas"]):
                    if meta and "path" in meta:
                        db_path = os.path.normpath(meta["path"])
                        if db_path == norm_target or db_path.startswith(norm_target + os.sep):
                            db_entries.append({
                                "id": results["ids"][i],
                                "path": db_path,
                                "hash": meta.get("hash"),
                                "media_type": meta.get("media_type", "image"),
                                "meta": dict(meta)
                            })

            db_image_entries = [e for e in db_entries if e["media_type"] != "video"]
            known = {e["path"]: (e["id"], e["hash"], e["meta"]) for e in db_image_entries}
            # A record is stale when the scan did not find its file and the file is really gone (one stat per
            # undiscovered record only, so an unreadable subfolder cannot drop its records)
            discovered_keys = {os.path.normcase(path) for path in disk_files + disk_video_files}
            stale_entries = [
                e for e in db_entries
                if os.path.normcase(e["path"]) not in discovered_keys and not os.path.exists(e["path"])
            ]
            stale_source_paths = {e["path"] for e in stale_entries}
            existing_video_entries = self._get_existing_video_entries(results)

            total_files = len(disk_files) + len(disk_video_files) + len(stale_source_paths)
            with self._status_lock:
                self.total_files = total_files
            if task_context:
                task_context.update_progress(0, total_files, messages.coded_text("cleaning_stale"))

            # 3. Remove entries from DB that are no longer on disk
            ids_to_remove = [entry["id"] for entry in stale_entries]
            
            if ids_to_remove:
                print(f"Removing {len(ids_to_remove)} dead entries from index for {directory}")
                self.collection.delete(ids=ids_to_remove)
                self._forget_people_files()
                self.run_maintenance()

            # Update progress
            with self._status_lock:
                self.indexed_files = len(stale_source_paths)
            if task_context:
                task_context.update_progress(*self._progress_counts(), messages.coded_text("processing_updates"))

            # 4. Add or update files from disk in batched chunks
            upgraded_count, reembedded_count = self._index_image_files(
                disk_files, task_context=task_context, known=known, label="Re-indexing", stats=disk_stats
            )
            if upgraded_count or reembedded_count:
                print(
                    f"Re-index of {directory}: {upgraded_count} records upgraded without re-embedding, "
                    f"{reembedded_count} rotated images embedded again with their orientation applied"
                )

            if not self.cancel_requested and not (task_context and task_context.cancel_requested):
                self._index_video_files(disk_video_files, existing_video_entries, task_context=task_context)

            if not self.cancel_requested and not (task_context and task_context.cancel_requested):
                self._sync_media_registry([directory], discovered_images, discovered_videos, file_stats, task_context)
                
        finally:
            self._finish_run()

    def batch_delete_folders(self, folder_paths: list[str]):
        """Delete multiple folder indexes."""
        total_deleted = 0
        for path in folder_paths:
            total_deleted += self.delete_folder_index(path) or 0
        return total_deleted

    def tag_characters(self, task_context=None):
        """The body of the TAG_CHARACTERS task: gives every record of the active collection that has no description
        yet one (character_tagger). Not indexing: `is_indexing` stays as it is, `is_tagging_characters` says it."""
        import character_tagger
        self.is_tagging_characters = True
        try:
            character_tagger.run(self.characters, self, task_context)
        finally:
            self.is_tagging_characters = False

    def find_faces(self, task_context=None):
        """The body of the FIND_FACES task: finds the faces in every photo of the active collection that was not
        scanned yet (face_scan). Not indexing: `is_indexing` stays as it is, `is_finding_faces` says it."""
        import face_scan
        self.is_finding_faces = True
        collection = self.collection
        try:
            face_scan.run(self.people, self, task_context)
        finally:
            self.is_finding_faces = False
            # A scan that was stopped can have stored photos that were removed while it ran. Not after a switch to
            # another collection: that would drop what was found for this one
            if collection is None or collection is self.collection:
                self._forget_people_files()

    def run_maintenance(self):
        """Perform database maintenance: VACUUM the SQLite database and return space saved."""
        if self.is_indexing or self.is_rebuilding_video_thumbnails:
            # A second sqlite connection could race the writer Chroma uses while indexing
            return {"status": "skipped", "message": "Maintenance skipped while indexing is in progress."}

        sqlite_file = os.path.join(self.db_path, "chroma.sqlite3")
        
        if not os.path.exists(sqlite_file):
            return {"status": "error", "message": "Database file not found."}
            
        try:
            size_before = os.path.getsize(sqlite_file)
            
            # Connect directly to SQLite to run VACUUM
            # Note: SQLite's VACUUM requires that no other connections have an active transaction.
            # ChromaDB's PersistentClient usually keeps the connection open but idle.
            conn = sqlite3.connect(sqlite_file)
            conn.execute("VACUUM")
            conn.close()
            
            size_after = os.path.getsize(sqlite_file)
            saved = size_before - size_after
            
            return {
                "status": "success",
                "size_before": size_before,
                "size_after": size_after,
                "bytes_reclaimed": saved,
                "message": f"Maintenance complete. Reclaimed {saved / 1024:.2f} KB."
            }
        except Exception as e:
            print(f"Error during maintenance: {e}")
            return {"status": "error", "message": str(e)}

    def batch_reindex_folders(self, folder_paths: list[str], task_context=None):
        """Reindex multiple folders. Should be called sequentially or in background."""
        for path in folder_paths:
            if self.cancel_requested or (task_context and not task_context.check_paused_or_cancelled()):
                break
            self.reindex_directory(path, task_context=task_context)

    def run_text_search(self, query: str, top_k: int = 50, min_score: float = DEFAULT_TEXT_MIN_SCORE, filters=None):
        """Results plus a query ref, with which the same query can be re-run or a video expanded. `filters`
        (search_filters.SearchFilters) narrow the results before the top_k cut."""
        collection = self._search_collection()
        if collection.count() == 0:
            return {"results": [], "query_ref": None}

        q = self.model_manager.embed_text_query(query)
        self._check_query_collection(collection, q.model_id)
        scorer = make_scorer("text", q.score_params, min_score)
        file_exists = _FileExistenceCache()
        record_filter = self._compile_filters(filters, collection, file_exists)
        results = self._ranked_search(collection, q.embedding, top_k, scorer, filters, record_filter, file_exists)
        return {"results": results, "query_ref": self._store_session(collection, "text", q.embedding, q.score_params, query)}

    def run_image_search(self, image: Image.Image, top_k: int = 50, min_score: float = DEFAULT_IMAGE_MIN_SIMILARITY,
                         filters=None):
        collection = self._search_collection()
        if collection.count() == 0:
            return {"results": [], "query_ref": None}

        q = self.model_manager.embed_image_query(image)
        self._check_query_collection(collection, q.model_id)
        scorer = make_scorer("image", None, min_score)
        file_exists = _FileExistenceCache()
        record_filter = self._compile_filters(filters, collection, file_exists)
        results = self._ranked_search(collection, q.embedding, top_k, scorer, filters, record_filter, file_exists)
        return {"results": results, "query_ref": self._store_session(collection, "image", q.embedding, None, None)}

    def run_similar_search(self, record_id: str, top_k: int = 50, min_score: float = DEFAULT_IMAGE_MIN_SIMILARITY,
                           filters=None):
        """A picture search with a picture (or video frame) of the index: its stored embedding is the query, so no
        file is read and no model is needed. The picture itself is among the results. None when the index has no such
        record."""
        collection = self._search_collection()
        embeddings = collection.get(ids=[record_id], include=["embeddings"]).get("embeddings")
        if embeddings is None or len(embeddings) == 0:
            return None
        embedding = [float(x) for x in embeddings[0]]
        scorer = make_scorer("image", None, min_score)
        file_exists = _FileExistenceCache()
        record_filter = self._compile_filters(filters, collection, file_exists)
        results = self._ranked_search(collection, embedding, top_k, scorer, filters, record_filter, file_exists)
        return {"results": results, "query_ref": self._store_session(collection, "image", embedding, None, None)}

    def search(self, query: str, top_k: int = 50, min_score: float = DEFAULT_TEXT_MIN_SCORE):
        return self.run_text_search(query, top_k, min_score)["results"]

    def search_by_image(self, image: Image.Image, top_k: int = 50, min_score: float = DEFAULT_IMAGE_MIN_SIMILARITY):
        return self.run_image_search(image, top_k, min_score)["results"]

    def _store_session(self, collection, kind, embedding, score_params, query):
        return self.search_sessions.put(SearchSession(
            collection_name=collection.name, kind=kind, embedding=[float(x) for x in embedding],
            score_params=score_params, query=query
        ))

    def _session_for(self, collection, query_ref):
        """The session of a query ref; None when the ref is unknown. A session of another collection
        (the active model changed) raises, as its embedding cannot be compared to this collection."""
        session = self.search_sessions.get(query_ref)
        if session is not None and session.collection_name != collection.name:
            raise SearchSessionExpired(MODEL_CHANGED_MESSAGE)
        return session

    def rerun_search(self, query_ref: str, top_k: int, min_score: float, filters=None):
        """The search of a query ref again with another top_k / min_score / filters, without embedding the
        query again."""
        collection = self._search_collection()
        session = self._session_for(collection, query_ref)
        if session is None:
            raise SearchSessionExpired(EXPIRED_MESSAGE)
        scorer = make_scorer(session.kind, session.score_params, min_score)
        file_exists = _FileExistenceCache()
        record_filter = self._compile_filters(filters, collection, file_exists)
        results = self._ranked_search(collection, session.embedding, top_k, scorer, filters, record_filter,
                                      file_exists)
        return {"results": results, "query_ref": query_ref}

    def _compile_filters(self, filters, collection, file_exists):
        """The RecordFilter of one search or browse (None without active filters). A duplicates filter gets its
        predicate here: the exact level is built when stale (cheap), the visual level when there is none (a
        stale one is kept while the library is being indexed), and a partner counts only while its file exists
        (`file_exists`, the search's own cache). A character filter gets the files of each chosen character."""
        return compile_filters(filters, self.media_registry.snapshot,
                               lambda: self._duplicates_predicate(collection, filters.duplicates, file_exists),
                               lambda: self.places.ids(self.media_registry.snapshot()),
                               lambda: self._character_sets(collection, filters.characters),
                               lambda: self._people_sets(collection, filters.people))

    def _people_sets(self, collection, ids):
        """{person id: frozenset of registry keys} for a people filter; like _character_sets, a filter that cannot
        be answered matches nothing."""
        try:
            return self.people.filter_sets(collection, ids, reuse_stale=self._people_stale())
        except Exception as e:
            self._people_problem("The people filter could not be answered, so it matches nothing", e)
            return {}

    def _character_sets(self, collection, ids):
        """{character id: frozenset of registry keys} for a character filter. A character that is not known, a
        feature that is off or not ready, and a failing service all mean "no files": a filter that cannot be
        answered matches nothing (never everything)."""
        try:
            return dict(self.characters.filter_sets(collection, ids, reuse_stale=self._characters_stale()))
        except Exception as e:
            self._character_problem("The character filter could not be answered, so it matches nothing", e)
            return {}

    def _tagged_frames(self, collection, ids):
        """{video registry key: record ids of the frames that show any of these characters}; None when the service
        fails."""
        try:
            return self.characters.tagged_frames(collection, ids, reuse_stale=self._characters_stale())
        except Exception as e:
            self._character_problem("The frames of the characters could not be read", e)
            return None

    def _duplicates_predicate(self, collection, kinds, file_exists):
        exact = self.duplicate_index.exact_level(collection) if "exact" in kinds else None
        visual = None
        if "visual" in kinds:
            visual = self.duplicate_index.ensure_visual(collection, reuse_stale=self.is_indexing)
        isfile = file_exists.isfile

        def has_duplicate(path):
            key = os.path.normcase(path)
            return ((exact is not None and exact.has_existing_partner(key, isfile))
                    or (visual is not None and visual.has_existing_partner(key, isfile)))

        return has_duplicate

    def expand_video(self, path: str, min_score=None, query_ref=None, query=None, characters=None):
        """Every frame of one video that matches a search, best first. The query comes from the ref; when the
        ref is unknown a text `query` is embedded instead (and gets a new ref). With `characters` (the chips of
        the search) only the frames that show them come back, and no min_score cut applies (as in the search)."""
        collection = self._search_collection()
        session = self._session_for(collection, query_ref)
        if session is not None:
            ref = query_ref
        elif query is not None and query.strip():
            q = self.model_manager.embed_text_query(query)
            self._check_query_collection(collection, q.model_id)
            session = SearchSession(collection.name, "text", [float(x) for x in q.embedding], q.score_params, query)
            ref = self.search_sessions.put(session)
        else:
            raise SearchSessionExpired(EXPIRED_MESSAGE)

        if min_score is None:
            min_score = DEFAULT_TEXT_MIN_SCORE if session.kind == "text" else DEFAULT_IMAGE_MIN_SIMILARITY
        scorer = make_scorer(session.kind, session.score_params, min_score)

        fetched = collection.get(where={"path": path}, include=["metadatas", "embeddings"])
        embeddings = fetched.get("embeddings")
        rows = []
        if embeddings is not None:
            rows = [(record_id, meta, emb) for record_id, meta, emb
                    in zip(fetched.get("ids") or [], fetched.get("metadatas") or [], embeddings)
                    if meta and _is_video(meta)]
        result = {"path": path, "frames": [], "total_frames": len(rows), "query_ref": ref}
        # Only a path the index knows is looked up on disk
        if not rows or not os.path.isfile(path):
            result["total_frames"] = 0
            return result

        if characters:
            rows = self._rows_of_characters(collection, path, rows, characters)
            if not rows:
                return result

        frame_embeddings = np.asarray([emb for _, _, emb in rows], dtype=np.float64)
        query_embedding = np.asarray(session.embedding, dtype=np.float64)
        norms = np.linalg.norm(frame_embeddings, axis=1) * np.linalg.norm(query_embedding)
        dots = frame_embeddings @ query_embedding
        cosines = np.divide(dots, norms, out=np.zeros_like(dots), where=norms > 0)
        scored = []
        for (record_id, meta, _), cos in zip(rows, cosines):
            score = scorer.score(float(cos))
            if characters or score >= scorer.min_score:
                scored.append((record_id, meta, score))
        scored.sort(key=lambda item: (-item[2], item[1].get("timestamp_seconds") or 0.0))
        result["frames"] = [_format_search_result(record_id, meta, score, scorer.kind) for record_id, meta, score in scored]
        self._attach_places(result["frames"])
        self._attach_characters(result["frames"], collection)
        return result

    def _rows_of_characters(self, collection, path, rows, characters):
        """The (record id, metadata, embedding) rows of one video's frames that show the chosen characters: the
        tagged frames, or all of them when the video has none (a video added by hand). Nothing when the video is not
        in every character's files, the feature is not ready or the service fails: a filter that cannot be answered
        matches nothing."""
        key = MediaRegistry.key_for(path)
        sets = self._character_sets(collection, characters)
        if not sets or any(key not in sets.get(cid, ()) for cid in characters):
            return []
        tagged = self._tagged_frames(collection, characters)
        if tagged is None:
            return []
        frames = tagged.get(key)
        if not frames:
            return rows
        return [row for row in rows if row[0] in frames]

    def search_filter_options(self):
        """What the search filter panel offers for the active collection (see search_filters.filter_options)."""
        registry_available = self.media_registry.available
        if not self._ensure_collection():
            return empty_filter_options(registry_available, self.places.available)
        collection = self.collection
        scan = collection.get(include=["metadatas"])  # the call CachedCollection caches
        snapshot = self.media_registry.snapshot()
        roots = list(self.folders.selected_folders_by_collection.get(collection.name, ()))
        duplicates = self._duplicate_counts(collection)
        try:
            options = filter_options(scan, snapshot, roots, registry_available, duplicates, self.places)
        except Exception as e:
            # Place names must never keep the panel from opening: answer without them
            print(f"[Places] Could not list the places of the library: {e}")
            options = filter_options(scan, snapshot, roots, registry_available, duplicates)
        options.update(self._character_options(collection))
        options.update(self._people_options(collection))
        return options

    def _people_options(self, collection):
        """The two keys of the People filter: {"people_available", "people_count"} (False and 0 while the feature
        is off or not ready, and when the service fails)."""
        try:
            return self.people.options(collection, reuse_stale=self._people_stale())
        except Exception as e:
            self._people_problem("The people filter options could not be listed", e)
            return {"people_available": False, "people_count": 0}

    def _character_options(self, collection):
        """The two keys of the Character filter: {"characters_available", "character_count"} (False and 0 while the
        feature is off or not ready, and when the service fails)."""
        try:
            got = self.characters.options(collection, reuse_stale=self._characters_stale())
            return {"characters_available": bool(got["characters_available"]),
                    "character_count": int(got["character_count"])}
        except Exception as e:
            self._character_problem("The character filter options could not be listed", e)
            return {"characters_available": False, "character_count": 0}

    def _duplicate_counts(self, collection):
        """The image files with an existing exact copy and with an existing visual partner. The visual count
        comes from an index that already exists (None when there is none): opening the panel never builds it."""
        isfile = _FileExistenceCache().isfile
        visual = self.duplicate_index.existing_visual(collection)
        return {
            "exact": self.duplicate_index.exact_level(collection).count_existing(isfile),
            "visual": None if visual is None else visual.count_existing(isfile),
        }

    def _search_collection(self):
        if not self.collection:
            name = self.model_manager.get_collection_name()
            if name == "default_collection" and replica.is_read_only():
                name = (replica.marker() or {}).get("collection") or name
            self.switch_collection(name)
        return self.collection

    @staticmethod
    def _check_query_collection(collection, query_model_id):
        """The collection of a search is captured once; it must belong to the model that embedded the query."""
        if query_model_id is not None:
            expected = query_model_id.replace("/", "_").replace("-", "_")
            if collection.name != expected:
                raise RuntimeError(messages.coded_text("model_changed_during_search"))

    def _do_search(self, collection, query_embedding, top_k, scorer, record_filter=None, file_exists=None):
        if top_k < 1:
            return []
        total = collection.count()
        if total == 0:
            return []

        # Query for distances only and read metadata lazily (see _walk_ranking): fetching it for every
        # candidate would dominate the search time, and most records of a library on an unplugged drive are
        # skipped anyway. Scores fall with the rank, so ids from the first one under min_score on are never
        # looked at. If missing files left fewer than top_k items from a full batch, query again with a
        # larger n (the HNSW order can shift slightly, so start from scratch; known metadata is kept).
        candidates = SEARCH_CANDIDATES if record_filter is None else FILTERED_SEARCH_CANDIDATES
        n = min(max(top_k, candidates), total)
        if file_exists is None:
            file_exists = _FileExistenceCache()  # shared by the re-query passes
        metas_by_id = {}
        tried_exact = False
        while True:
            results = collection.query(
                query_embeddings=[query_embedding],
                n_results=n,
                include=["distances"]
            )
            raw_ids = results["ids"][0] if results.get("ids") else []
            raw_dists = results["distances"][0] if results.get("distances") else []
            ids = list(raw_ids)[:len(raw_dists)]
            scores = [scorer.score(1.0 - dist) for dist in raw_dists[:len(ids)]]
            cut = next((i for i, score in enumerate(scores) if score < scorer.min_score), len(scores))

            found, items = _walk_ranking(collection, ids, scores, cut, top_k, metas_by_id, file_exists,
                                         self._video_paths_by_sha, record_filter)

            if items >= top_k or cut < len(ids) or len(ids) < n or n >= total:
                break
            if record_filter is not None and not tried_exact:
                # Few files pass the filter: scoring their records one by one is much cheaper than ranking the whole
                # library, and finds the same
                tried_exact = True
                candidates = self._filtered_candidates(collection, record_filter)
                if candidates is not None:
                    return self._search_exactly(collection, query_embedding, top_k, scorer, candidates, record_filter,
                                                file_exists, scorer.min_score)
            n = min(total, max(2 * n, math.ceil(1.25 * n * top_k / max(items, 1))), 8 * n)

        return self._finish_results(collection, found, scorer.kind, file_exists)

    def _ranked_search(self, collection, query_embedding, top_k, scorer, filters, record_filter, file_exists):
        """The results of one search: the exact scoring of the files that show the chosen characters and people when
        the filters name any (and there are not too many such files), else the ordinary search."""
        if filters is not None and (filters.characters or filters.people) and record_filter is not None:
            results = self._search_tagged(collection, query_embedding, top_k, scorer, record_filter, file_exists)
            if results is not None:
                return results
        return self._do_search(collection, query_embedding, top_k, scorer, record_filter=record_filter,
                               file_exists=file_exists)

    def _tagged_candidates(self, collection, record_filter):
        """[(record id, metadata)] of the records a search with character or people chips ranks: those of the files
        that are in every chosen character's and person's set (a video, which never shows a chosen person: its
        frames that show the characters, or all of them when it has none). None when there are more than
        TAGGED_SEARCH_LIMIT. The metadata dicts are the cached scan's, shared: never changed."""
        files = record_filter.named_files()
        if not files:
            return []
        ordered = sorted(files, key=len)
        wanted = ordered[0].intersection(*ordered[1:])
        if not wanted:
            return []
        frames = self._tagged_frames(collection, record_filter.characters) if record_filter.characters else {}
        if frames is None:
            return []
        scan = collection.get(include=["metadatas"])
        keys = {}  # path -> registry key, once per distinct path
        candidates = []
        for record_id, meta in zip(scan.get("ids") or [], scan.get("metadatas") or []):
            path = meta.get("path") if meta else None
            if not path:
                continue
            key = keys.get(path)
            if key is None:
                key = keys[path] = MediaRegistry.key_for(path)
            if key not in wanted:
                continue
            if _is_video(meta):
                if record_filter.people:
                    continue
                shown = frames.get(key)
                if shown and record_id not in shown:
                    continue
            candidates.append((record_id, meta))
            if len(candidates) > TAGGED_SEARCH_LIMIT:
                return None
        return candidates

    def _search_tagged(self, collection, query_embedding, top_k, scorer, record_filter, file_exists):
        """A search whose candidates are the records of the files that show every chosen character and person, each
        scored exactly (cosine with the stored embeddings, `scorer.score`) and ranked by score, then record id. The
        approximate nearest-neighbour query is skipped: its candidate list holds the best matches of the whole
        library, mostly files without them, so somebody in few photos would be lost. There is no min_score cut: the
        user chose who, so their pictures are listed in order of fit, however weak. The other filters apply in the walk
        as always. None (use the ordinary search) when there are more than TAGGED_SEARCH_LIMIT candidates."""
        if top_k < 1:
            return []
        candidates = self._tagged_candidates(collection, record_filter)
        if candidates is None:
            return None
        return self._search_exactly(collection, query_embedding, top_k, scorer, candidates, record_filter, file_exists)

    def _filtered_candidates(self, collection, record_filter):
        """[(record id, metadata)] of the records whose file passes the filter; None when there are more than
        FILTERED_EXACT_LIMIT. The metadata dicts are the cached scan's, shared: never changed."""
        scan = collection.get(include=["metadatas"])
        candidates = []
        for record_id, meta in zip(scan.get("ids") or [], scan.get("metadatas") or []):
            path = meta.get("path") if meta else None
            if not path or not record_filter.allows_path(path, _is_video(meta)):
                continue
            candidates.append((record_id, meta))
            if len(candidates) > FILTERED_EXACT_LIMIT:
                return None
        return candidates

    def _search_exactly(self, collection, query_embedding, top_k, scorer, candidates, record_filter, file_exists,
                        min_score=None):
        """The results among `candidates` ([(record id, metadata)]), each scored with its stored embedding and ranked by
        score, then record id. Without `min_score` they are listed however weak."""
        query = np.asarray(query_embedding, dtype=np.float64)
        query_norm = np.linalg.norm(query)
        ranked = []  # (score, record id)
        for start in range(0, len(candidates), METADATA_GET_MAX):
            part = [record_id for record_id, _ in candidates[start:start + METADATA_GET_MAX]]
            fetched = collection.get(ids=part, include=["embeddings"])
            ids = fetched.get("ids") or []  # an id Chroma no longer has is missing, and the order is not the asked one
            embeddings = fetched.get("embeddings")
            if embeddings is None or len(ids) == 0:
                continue
            matrix = np.asarray(embeddings, dtype=np.float64)
            dots = matrix @ query
            norms = np.linalg.norm(matrix, axis=1) * query_norm
            cosines = np.divide(dots, norms, out=np.zeros_like(dots), where=norms > 0)
            cosines = np.nan_to_num(cosines, nan=0.0, posinf=1.0, neginf=-1.0)
            ranked.extend((scorer.score(float(cos)), record_id) for record_id, cos in zip(ids, cosines))
        ranked.sort(key=lambda item: (-item[0], item[1]))
        ids = [record_id for _, record_id in ranked]
        scores = [score for score, _ in ranked]
        cut = len(ids) if min_score is None else next((i for i, s in enumerate(scores) if s < min_score), len(ids))
        metas_by_id = dict(candidates)  # every id is known: the walk reads no metadata
        found, _ = _walk_ranking(collection, ids, scores, cut, top_k, metas_by_id, file_exists,
                                 self._video_paths_by_sha, record_filter)
        return self._finish_results(collection, found, scorer.kind, file_exists)

    def _finish_results(self, collection, found, score_kind, file_exists):
        """The formatted results of `found`, a flat list of (record_id, metadata, score) in result order: the
        first DUPLICATE_CHECK_LIMIT images (the head) carry their exact copies (`copies`) and, when they have
        visual duplicates, their paths (`visual_copies`: the look-alikes among the head plus those of the
        library-wide index; sorted by path, the image itself left out, only files that exist). Where the
        library-wide levels exist they cover every image result, not just the head: an existing visual level
        (fresh or stale, never built for this) gives `visual_copies`, and a fresh exact level gives `copies`
        (absent when empty), so a badge agrees with the duplicates filter wherever the result ranks. No result
        carries its embedding."""
        # Embeddings are only needed for the images the duplicate detection covers
        embeddings_by_id = {}
        head_ids = []
        for record_id, meta, _ in found:
            if not _is_video(meta):
                head_ids.append(record_id)
                if len(head_ids) >= DUPLICATE_CHECK_LIMIT:
                    break
        if head_ids:
            fetched = collection.get(ids=head_ids, include=["embeddings"])
            fetched_embeddings = fetched.get("embeddings")
            if fetched_embeddings is not None:
                for record_id, emb in zip(fetched["ids"], fetched_embeddings):
                    embeddings_by_id[record_id] = emb

        # Formatted first: a hash computed on the fly (a record without one) is then reused for the copy lookup
        # and for telling copies from look-alikes
        formatted = [_format_search_result(record_id, meta, score, score_kind) for record_id, meta, score in found]
        head_id_set = set(head_ids)
        local = Indexer._head_visual_partners(formatted, head_id_set, embeddings_by_id)
        indexed = self._indexed_visual_partners(collection, formatted, head_id_set, file_exists)
        for result in formatted:
            if result["media_type"] == "video":
                continue
            own = os.path.normcase(result["path"]) if result.get("path") else None
            partners = {}
            for path in itertools.chain(local.get(result["id"], ()), indexed.get(result["id"], ())):
                key = os.path.normcase(path)
                if key != own:
                    partners.setdefault(key, path)
            if partners:
                result["visual_copies"] = [partners[key] for key in sorted(partners)]
        exact = self.duplicate_index.fresh_exact(collection)  # never built here
        if exact is not None:
            self._attach_copies_from_level(exact, formatted, file_exists)
        else:
            Indexer._attach_exact_copies(collection, formatted, head_id_set, file_exists)
        self._attach_places(formatted)
        self._attach_characters(formatted, collection)
        self._attach_people(formatted, collection)
        return formatted

    def _attach_people(self, formatted, collection):
        """Adds `people` (PeopleService.attach) to every image result that shows somebody who is named. Like the
        characters, they never fail a search. The routes take them out again for a viewer without the permission."""
        try:
            if formatted:
                self.people.attach(formatted, collection, reuse_stale=self._people_stale())
        except Exception as e:
            self._people_problem("The people could not be added to the search results", e)

    def _attach_characters(self, formatted, collection):
        """Adds `characters` (CharacterService.attach) to every result whose file shows any. Nothing is added while
        the feature is off or not ready. Characters must never fail a search: on any error the results are left
        without them."""
        try:
            if formatted:
                self.characters.attach(formatted, collection, reuse_stale=self._characters_stale())
        except Exception as e:
            self._character_problem("The characters could not be added to the search results", e)

    def _attach_places(self, formatted):
        """Adds `place` (PlaceIndex.describe of the place id: names of country, region and city; the dict is shared
        between results) to every result whose file has GPS inside a place. Place names must never fail a search:
        on any error the results are left without places."""
        try:
            if not formatted or not self.places.available:
                return
            place_ids = self.places.ids(self.media_registry.snapshot())
            if not place_ids:
                return
            keys = {}  # path -> registry key, once per distinct path
            found = []
            for result in formatted:
                path = result.get("path")
                if not path:
                    continue
                key = keys.get(path)
                if key is None:
                    key = keys[path] = MediaRegistry.key_for(path)
                place_id = place_ids.get(key)
                if place_id is not None:
                    place = self.places.describe(place_id)
                    if place is not None:
                        found.append((result, place))
            for result, place in found:
                result["place"] = place
        except Exception as e:
            print(f"[Places] Could not add place names to the search results: {e}")

    @staticmethod
    def _attach_copies_from_level(level, formatted, file_exists):
        """Adds `copies` to every image result from the fresh exact level: the other existing files with the same
        hash, sorted by path, the image itself left out; absent when there are none. A failing lookup leaves the
        results as they are."""
        try:
            for result in formatted:
                if result["media_type"] == "video" or not result.get("path") or not result.get("hash"):
                    continue
                own = os.path.normcase(result["path"])
                copies = {}
                for key in level.keys_by_hash.get(result["hash"], ()):
                    if key != own and file_exists.isfile(level.path_by_key[key]):
                        copies[key] = level.path_by_key[key]
                if copies:
                    result["copies"] = [copies[key] for key in sorted(copies)]
        except Exception as e:
            print(f"[Warning] Indexer: could not look up exact copies of the search results: {e}")

    def _indexed_visual_partners(self, collection, formatted, head_ids, file_exists):
        """{result id: paths} of the existing look-alikes the library-wide visual index lists for the image
        results (all of them, `head_ids` is not used). Uses an index that exists (fresh or stale) and never
        builds one. A failing lookup gives {}."""
        try:
            level = self.duplicate_index.existing_visual(collection)
            if level is None:
                return {}
            partners = {}
            for result in formatted:
                if result["media_type"] == "video" or not result.get("path"):
                    continue
                paths = [level.path_by_key[key] for key in level.partners(os.path.normcase(result["path"]))]
                paths = [path for path in paths if file_exists.isfile(path)]
                if paths:
                    partners[result["id"]] = paths
            return partners
        except Exception as e:
            print(f"[Warning] Indexer: could not look up the visual copies of the search results: {e}")
            return {}

    @staticmethod
    def _head_visual_partners(formatted, head_ids, embeddings_by_id):
        """{result id: paths} of the other head images that each head image result looks like. Pairs whose
        embeddings have a dot product of at least VISUAL_DUPLICATE_THRESHOLD are joined, except pairs with the
        same non-empty hash (exact copies are shown as such, see `copies`); joined pairs merge into groups (a
        chain is one group) and every member lists the others. A head image without an embedding joins no
        group. A failing computation gives {}."""
        head = [r for r in formatted if r["id"] in head_ids and r["media_type"] != "video"
                and embeddings_by_id.get(r["id"]) is not None]
        if len(head) < 2:
            return {}
        try:
            vectors = np.asarray([embeddings_by_id[r["id"]] for r in head], dtype=np.float32)
            if vectors.ndim != 2:
                return {}
            pairs = np.argwhere(np.triu((vectors @ vectors.T) >= np.float32(VISUAL_DUPLICATE_THRESHOLD), 1))
        except Exception as e:
            print(f"[Warning] Indexer: could not group the visually similar search results: {e}")
            return {}

        parent = list(range(len(head)))

        def find(i):
            while parent[i] != i:
                parent[i] = parent[parent[i]]
                i = parent[i]
            return i

        for i, j in pairs.tolist():
            if head[i].get("hash") and head[i]["hash"] == head[j].get("hash"):
                continue
            root_i, root_j = find(i), find(j)
            if root_i != root_j:
                # The smaller index stays the root, so a root is always the first member of its group
                parent[max(root_i, root_j)] = min(root_i, root_j)

        members = {}
        for index, result in enumerate(head):
            members.setdefault(find(index), []).append(result)
        partners = {}
        for group in members.values():
            if len(group) < 2:
                continue
            for result in group:
                partners[result["id"]] = [other["path"] for other in group if other is not result and other.get("path")]
        return partners

    def browse_library(self, filters=None, sort="newest", top_k=None):
        """The indexed library of the active model without a query, by date taken (newest or oldest first), in
        the shape of search results (score None, score_kind "none", plus `taken_at`). `total` counts the items
        (an image, or a video however many frames it has) that match before the top_k cut; top_k None (the
        default) means no cut. Files that are
        gone and records the filters reject are skipped; undated items come last in both orders."""
        collection = self._search_collection()
        if collection.count() == 0:
            return {"results": [], "total": 0}
        scan = collection.get(include=["metadatas"])  # the call CachedCollection caches; its dicts are shared
        file_exists = _FileExistenceCache()
        record_filter = self._compile_filters(filters, collection, file_exists)
        facts = self.media_registry.snapshot().facts

        # normcased path -> [path of its first record, is_video, [(record_id, meta)]]: one record of an image,
        # every frame record of a video
        entries = {}
        for record_id, meta in zip(scan.get("ids") or [], scan.get("metadatas") or []):
            path = meta.get("path") if meta else None
            if not path:
                continue
            key = os.path.normcase(path)
            is_video = _is_video(meta)
            entry = entries.get(key)
            if entry is None:
                entries[key] = [path, is_video, [(record_id, meta)]]
            elif is_video and entry[1]:
                entry[2].append((record_id, meta))

        items = []  # (normcased path, taken_at or None, is_video, records)
        for key, (path, is_video, records) in entries.items():
            if record_filter is not None and not record_filter.allows_path(path, is_video):
                continue
            if not file_exists.isfile(path):
                continue
            fact = facts.get(MediaRegistry.key_for(path))
            taken_at = fact.taken_at if fact is not None and fact.taken_at else None
            if taken_at is None:
                for _, meta in records:
                    mtime_ns = meta.get("mtime_ns")
                    if isinstance(mtime_ns, (int, float)) and not isinstance(mtime_ns, bool):
                        taken_at = media_sync._mtime_date(mtime_ns)[0]
                        break
            items.append((key, taken_at, is_video, records))

        newest = sort != "oldest"
        dated = sorted((item for item in items if item[1] is not None), key=lambda item: item[0])
        # sort is stable, also with reverse=True: equal dates stay in path order
        dated.sort(key=lambda item: item[1], reverse=newest)
        undated = sorted((item for item in items if item[1] is None), key=lambda item: item[0])
        ordered = dated + undated
        total = len(ordered)

        # With characters chosen a video shows the frames that show them
        tagged = None
        if filters is not None and filters.characters:
            tagged = self._tagged_frames(collection, filters.characters)
        found = []
        taken_by_id = {}
        for _, taken_at, is_video, records in (ordered if top_k is None else ordered[:max(top_k, 0)]):
            if is_video:
                records = sorted(records, key=lambda r: r[1].get("timestamp_seconds") or 0.0)
                shown = tagged.get(MediaRegistry.key_for(records[0][1]["path"])) if tagged else None
                if shown:
                    records = [r for r in records if r[0] in shown] or records
                records = records[:VIDEO_FRAMES_PER_RESULT]
            else:
                records = records[:1]
            for record_id, meta in records:
                found.append((record_id, meta, None))
                taken_by_id[record_id] = taken_at

        results = self._finish_results(collection, found, "none", file_exists)
        for result in results:
            result["taken_at"] = taken_by_id.get(result["id"])
        return {"results": results, "total": total}

    def character_pictures(self, character_id, offset=0, limit=60):
        """One page of the files that show a character, its preview first (CharacterService.pictures), in the shape of
        search results (score None, score_kind "none"). `count` is all the character's files; a file that is gone is
        left out of its page, so a page can be shorter than `limit`; `next_offset` is None after the last page.
        With the feature off or not ready: {"available": False, ..., "results": []}. KeyError for an unknown
        character. One read of the records of the page, not one per file."""
        collection = self._search_collection() if self.characters.ready else None   # none made while it is off
        page = self.characters.pictures(collection, character_id, offset, limit, reuse_stale=self._characters_stale())
        out = {"available": page["available"], "id": character_id, "count": page["count"], "offset": offset,
               "next_offset": None, "results": []}
        if not page["available"]:
            return out
        if offset + limit < page["count"]:
            out["next_offset"] = offset + limit
        out["results"] = self._results_of_entries(collection, page["entries"])
        return out

    def character_more(self, offset=0, limit=60):
        """One page of the pictures that may show more characters than they are named for (CharacterService.more), in
        the shape of search results as character_pictures has them (each with its `maybe` suggestions), in the order
        of the list; a picture whose record or file is gone is left out. {"count", "dismissed", "pictures"}; with the
        feature off or not ready the counts are 0 and there are no pictures."""
        collection = self._search_collection() if self.characters.ready else None   # none made while it is off
        page = self.characters.more(collection, offset, limit, reuse_stale=self._characters_stale())
        out = {"count": page["count"], "dismissed": page["dismissed"], "pictures": []}
        if not page["paths"]:
            return out
        pictures = self.characters.index.records(collection).pictures
        entries = []
        for path in page["paths"]:
            picture = pictures.get(MediaRegistry.key_for(path))
            if picture is not None:
                entries.append((picture[2], picture[0]))
        out["pictures"] = self._results_of_entries(collection, entries)
        return out

    def character_settled(self, offset=0, limit=60):
        """One page of the pictures the user settled as showing no one else to name (CharacterService.settled_more), the
        newest settle first, in the shape of search results like character_more; a picture whose record or file is gone
        is left out. {"count", "pictures"}; with the feature off or not ready: 0 and none."""
        collection = self._search_collection() if self.characters.ready else None   # none made while it is off
        page = self.characters.settled_more(collection, offset, limit, reuse_stale=self._characters_stale())
        out = {"count": page["count"], "pictures": []}
        if not page["paths"]:
            return out
        pictures = self.characters.index.records(collection).pictures
        entries = []
        for path in page["paths"]:
            picture = pictures.get(MediaRegistry.key_for(path))
            if picture is not None:
                entries.append((picture[2], picture[0]))
        out["pictures"] = self._results_of_entries(collection, entries)
        return out

    def character_refused(self, offset=0, limit=60):
        """One page of the files the user marked "not this character" on (CharacterService.refused), the newest mark
        first, in the shape of search results like character_more; each carries `refused`: the characters refused for it
        ({"id", "en", "zh", "name", "own"}, the newest first). The `id` and `path` of a result are what POST
        /characters/fix takes to take a mark back (verdict 0). A file that is gone is left out of its page.
        {"count", "pictures"}; with the feature off or not ready: 0 and none."""
        collection = self._search_collection() if self.characters.ready else None   # none made while it is off
        page = self.characters.refused(collection, offset, limit, reuse_stale=self._characters_stale())
        out = {"count": page["count"], "pictures": []}
        if not page["entries"]:
            return out
        refused_of = {record_id: characters for record_id, _, characters in page["entries"]}
        pictures = self._results_of_entries(collection, [(record_id, path) for record_id, path, _ in page["entries"]])
        for picture in pictures:
            picture["refused"] = refused_of.get(picture["id"], [])
        out["pictures"] = pictures
        return out

    def _results_of_entries(self, collection, entries):
        """Search-shaped results (score None, score_kind "none") for [(record id, path)], in that order; a file that is
        gone or a record that vanished is left out. One read of the records, not one per file."""
        file_exists = _FileExistenceCache()
        wanted = [record_id for record_id, path in entries if file_exists.isfile(path)]
        metas = {}
        for start in range(0, len(wanted), METADATA_GET_MAX):
            fetched = collection.get(ids=wanted[start:start + METADATA_GET_MAX], include=["metadatas"])
            for record_id, meta in zip(fetched.get("ids") or [], fetched.get("metadatas") or []):
                if meta:
                    metas[record_id] = meta
        found = [(record_id, metas[record_id], None) for record_id in wanted if record_id in metas]
        return self._finish_results(collection, found, "none", file_exists) if found else []

    @staticmethod
    def _attach_exact_copies(collection, formatted, head_ids, file_exists):
        """Adds `copies` to the image results of the head: the other indexed files with the same SHA-256 hash,
        wherever they are in the library (the frontend's exact-copy badge must not depend on Max Results).
        Copies are not filtered by the search filters; only files that are gone are dropped. A failing lookup
        leaves the results as they are."""
        head = [r for r in formatted if r["id"] in head_ids and r["media_type"] != "video"]
        hashes = sorted({r["hash"] for r in head if r.get("hash")})
        if not hashes:
            return
        try:
            fetched = collection.get(where={"hash": {"$in": hashes}}, include=["metadatas"])
            paths_by_hash = {}
            for meta in fetched.get("metadatas") or []:
                path = meta.get("path") if meta else None
                # A video frame's hash is not a file hash
                if not path or _is_video(meta) or not meta.get("hash"):
                    continue
                if not file_exists.isfile(path):
                    continue
                paths_by_hash.setdefault(meta["hash"], {}).setdefault(os.path.normcase(path), path)
        except Exception as e:
            print(f"[Warning] Indexer: could not look up exact copies of the search results: {e}")
            return
        for result in head:
            own = os.path.normcase(result["path"]) if result.get("path") else None
            by_key = paths_by_hash.get(result.get("hash"), {})
            result["copies"] = [by_key[key] for key in sorted(by_key) if key != own]
