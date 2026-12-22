"""The body of the FIND_FACES task: finds the faces (face_engine) in every photo of the active collection that was
not scanned yet, and stores them in the FaceStore.

* Photos are opened from the files themselves; copies share one result, so each is scanned once, from any path that
  still holds that content. Videos are not looked at.
* No photo is left out as "a drawing": what the anime character search knows cannot tell a drawing from a real photo
  for sure (a close-up of a person, a cosplayer), and a real photo must never be skipped. Drawings rarely have a face
  that is clear enough to be grouped.
* A file that is not there (an unplugged drive) or changed since it was indexed is left for another time: nothing is
  stored. A file that cannot be opened gets an error row and is tried again only with the payload
  {"retry_failed": true}.
* A photo that opens but that the engine fails on is stored as failed once a later photo works; after
  MAX_CONSECUTIVE_FAILURES in a row it is the engine that is broken: the task stops and stores none of them.
* The photos are read by a pool of threads with bounded look-ahead; the results are stored every BATCH photos or
  FLUSH_SECONDS. When the models changed, the FaceStore empties itself first and everything is scanned again (what the
  user decided stays).
* It makes way: when another task was queued after it started, it stops between two batches and the queue puts it at
  the end (Task.should_yield, Task.yielded).
* Only a run that got through everything prunes the faces of files that are no longer in the collection.
* A photo that is removed from the index while the run goes on is not read, and nothing about it is stored: what is
  still indexed is asked again under the service's files lock at every write (PeopleService.put_scanned). A cleared or
  deleted collection ends the run; a switch to another model does not.

Progress texts, task errors and log lines hold numbers only: never a path or a name."""
import collections
import os
import time
from concurrent.futures import ThreadPoolExecutor
from typing import NamedTuple, Optional

import face_engine
import messages
from character_tagger import _holds  # "is this file still what was indexed": the same question for both scans
from face_store import ScanRow
from media_image import open_image_upright

MAX_WORKERS = 8
PREFETCH_PER_WORKER = 4          # photos read ahead of the one that is stored next
BATCH = 32                       # photos per write ...
FLUSH_SECONDS = 2.0              # ... or after this long, whichever comes first
MAX_CONSECUTIVE_FAILURES = 8     # photos in a row the engine fails on: it is the engine that is broken

FOUND, UNREADABLE, BROKEN, MISSING, CHANGED = range(5)  # what reading one photo gave


class Item(NamedTuple):
    key: str                      # file key
    paths: tuple                  # the copies; the first that holds the content is read
    sha256: Optional[str] = None  # the content the file must have (a key that names it)


def workers() -> int:
    """Half the logical processors, at least 1 and at most MAX_WORKERS."""
    return max(1, min(MAX_WORKERS, (os.cpu_count() or 2) // 2))


def _opens(path) -> bool:
    try:
        image = open_image_upright(path)[0]
        try:
            image.load()
        finally:
            image.close()
        return True
    except Exception:  # noqa: BLE001
        return False


def _read(item: Item, engine, content_hash):
    """Pool worker: (FOUND, PhotoFaces), (UNREADABLE, error type), (BROKEN, error type: the photo opens, the engine
    fails on it), (MISSING, None) or (CHANGED, None)."""
    path = next((p for p in item.paths if _holds(p, item.sha256, content_hash)), None)
    if path is None:
        return (CHANGED if any(os.path.isfile(p) for p in item.paths) else MISSING), None
    try:
        return FOUND, engine.read(path)
    except Exception as e:  # noqa: BLE001 (its message may hold the path: only the type is kept)
        return (BROKEN if _opens(path) else UNREADABLE), type(e).__name__


def _results(pool, items, window, engine, content_hash):
    """Yields (item, _read(item)) in order while `window` reads run ahead in the pool. Closing the generator cancels
    the reads that have not started."""
    pending = collections.deque()
    items = iter(items)
    end = object()
    try:
        while True:
            while len(pending) < window:
                item = next(items, end)
                if item is end:
                    break
                pending.append((item, pool.submit(_read, item, engine, content_hash)))
            if not pending:
                return
            item, future = pending.popleft()
            yield item, future.result()
    finally:
        for _, future in pending:
            future.cancel()


def _items(records, scanned, retry_failed) -> list:
    items = []
    for key, registry_keys in records.copies.items():
        ok = scanned.get(key)
        if ok or (ok is not None and not retry_failed):
            continue
        kind, _, value = key.partition(":")
        items.append(Item(key, tuple(records.pictures[r][0] for r in registry_keys),
                          value if kind == "sha256" else None))
    return items


def run(service, indexer, task):
    """Scans every photo of the active collection that was not scanned yet. See the module docstring."""
    payload = getattr(task, "payload", None)
    retry_failed = bool(isinstance(payload, dict) and payload.get("retry_failed"))
    if not service.enabled:
        task.update_progress(0, 0, messages.coded_text("faces_off"))
        return
    models = service.assets.loaded()
    if models is None:
        task.add_error(messages.coded_text("faces_files_missing"))
        return
    if not indexer._ensure_collection():
        task.add_error(messages.coded_text("no_active_collection"))
        return
    with service.scan_run() as allowed:
        if allowed:
            try:
                _run(service, indexer, task, models, indexer.collection, retry_failed)
            except Exception as e:  # noqa: BLE001 (the queue would log its text, which may hold a path)
                task.add_error(messages.coded_text("faces_stopped", error=type(e).__name__))


def _run(service, indexer, task, models, collection, retry_failed):
    faces = service.faces
    if not service.use_engine(models.engine):
        task.add_error(messages.coded_text("faces_file_unusable"))
        return

    removals = service.removals
    known = {}  # id of a collection -> (its version, its records)

    def records_of(one):
        version = getattr(one, "version", None)
        cached = known.get(id(one))
        if cached is None or version is None or cached[0] != version:
            cached = known[id(one)] = (version, service.records(one))
        return cached[1]

    def indexed():
        """What the file key of a photo has to be in (every one of them) to be read and stored; None when the
        collection that is scanned was cleared or deleted, which ends the scan. After a switch to another model the
        scan goes on, and a removal from that one's index since the scan began counts too."""
        active = indexer.collection
        if active is None or (active is not collection and active.name == collection.name):
            return None
        held = [records_of(collection).copies]
        if active is not collection and service.removals != removals:
            held.append(records_of(active).copies)
        return held

    def prune():
        # The collection may have lost files meanwhile (a folder was removed); a switched one is not what was scanned
        service.prune_scanned(lambda: set(records_of(collection).copies) if indexer.collection is collection else None)

    items = _items(records_of(collection), faces.scanned(), retry_failed)
    total = len(items)
    if total == 0:
        prune()
        task.update_progress(0, 0, messages.coded_text("faces_up_to_date"))
        return
    task.update_progress(0, total, messages.coded_text("finding_faces", done=0, total=total))

    try:
        engine = face_engine.FaceEngine(models)
    except Exception as e:  # noqa: BLE001
        task.add_error(messages.coded_text("faces_start_failed", error=type(e).__name__))
        return

    state = {"done": 0, "failed": 0, "missing": 0, "removed": 0, "seen": 0, "flushed": time.monotonic()}
    rows = []    # waiting for the next write
    broken = []  # rows of photos the engine failed on: failures only once a later photo works

    def release():
        rows.extend(broken)
        state["done"] += len(broken)
        state["failed"] += len(broken)
        broken.clear()

    def store() -> bool:
        """False when the scan must end: the rows can't be saved, or the collection is gone."""
        if not rows:
            return indexed() is not None
        stored = service.put_scanned(rows, models.engine, indexed)
        if stored is False and not service.stop_requested:  # (closing the app closes the file)
            task.add_error(messages.coded_text("faces_save_failed"))
        if not stored:
            return False
        rows.clear()
        return True

    def still_indexed():
        """The items whose photos are in the index, asked just before each is read."""
        for item in items:
            held = indexed()
            if held is None:
                return
            if all(item.key in one for one in held):
                yield item
            else:
                state["removed"] += 1

    def checkpoint(last=False) -> bool:
        """Stores what was found and reports the progress. False when the task must stop."""
        state["seen"], state["flushed"] = 0, time.monotonic()
        if not store():
            return False
        here = total - state["missing"] - state["removed"]
        task.update_progress(state["done"], here, messages.coded_text("finding_faces", done=state["done"], total=here))
        if not task.check_paused_or_cancelled() or indexer.cancel_requested or service.stop_requested:
            return False
        should_yield = getattr(task, "should_yield", None)
        if not last and should_yield is not None and should_yield():
            task.yielded = True
            return False
        return True

    def scan() -> bool:
        """True when it got through every photo."""
        count = workers()
        with ThreadPoolExecutor(max_workers=count, thread_name_prefix="vblis-faces") as pool:
            stream = _results(pool, still_indexed(), count * PREFETCH_PER_WORKER, engine, indexer.content_hash)
            try:
                for item, (kind, value) in stream:
                    state["seen"] += 1
                    service.note_changed(item.key, kind == CHANGED)
                    if kind in (MISSING, CHANGED):
                        state["missing"] += 1
                    elif kind == UNREADABLE:
                        rows.append(ScanRow(item.key, value, 0, 0, ()))
                        state["done"] += 1
                        state["failed"] += 1
                    elif kind == BROKEN:
                        broken.append(ScanRow(item.key, value, 0, 0, ()))
                        if len(broken) >= MAX_CONSECUTIVE_FAILURES:
                            checkpoint(last=True)
                            task.add_error(messages.coded_text("faces_failing"))
                            return False
                    else:
                        release()
                        rows.append(ScanRow(item.key, None, value.width, value.height, value.faces))
                        state["done"] += 1
                    if state["seen"] >= BATCH or time.monotonic() - state["flushed"] >= FLUSH_SECONDS:
                        if not checkpoint():
                            return False
                release()
                return checkpoint(last=True)
            finally:
                stream.close()

    try:
        if scan():
            prune()
    finally:
        engine.close()
        if state["failed"] or state["missing"]:
            print(f"[Faces] Looked through {state['done']} of {total}: {state['failed']} could not be read, "
                  f"{state['missing']} are not there now or changed since they were indexed.")
