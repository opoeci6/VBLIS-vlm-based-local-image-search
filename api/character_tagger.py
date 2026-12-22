"""The body of the TAG_CHARACTERS task: gives every picture and video frame of the active collection that has no
description yet one (anime_vit), and stores it in the FeatureStore.

* Pictures are opened from the files themselves (open_image_upright), never from thumbnails; copies share one
  description, so each is scanned once, from any path that still holds that content (a file that was replaced or
  renamed since it was indexed must not lend its picture to another file's description).
* Video frames come from the cached frame thumbnails (the ones made at indexing time; missing ones are made with
  extract_video_frames_batch).
* A file that is not there (an unplugged drive) or changed since it was indexed is left for another time: no row,
  no error, not counted. One that is there but changed is told to the service (note_changed), which stops offering
  to look through it until it holds its old content again or is indexed again. A file that cannot be
  read gets an error row and counts as failed; it is tried again only when it changes, or with the payload
  {"retry_failed": true}.
* Decoding runs in a pool of threads with bounded look-ahead (about 4 batches of prepared pictures, 600 KB each); the
  runner embeds a batch at a time; one FeatureStore.put per batch. The runner is made when there is something to
  scan and always closed at the end.
* It makes way: when another task was queued after it started, it stops between two batches and the queue puts it
  at the end (Task.should_yield, Task.yielded)."""
import collections
import os
from concurrent.futures import ThreadPoolExecutor
from typing import NamedTuple, Optional

import numpy as np

import anime_vit
import media_video
import messages
from media_image import open_image_upright
from thumbnail_cache import is_thumbnail_cached

MAX_DECODE_THREADS = 8
PREFETCH_BATCHES = 4            # prepared pictures held ahead of the runner, in batches
DEFAULT_BATCH = 16              # the flush size before the runner exists
MAX_CONSECUTIVE_FAILURES = 8    # pictures in a row the runner cannot embed: it is the runner that is broken
MAX_ERROR_TEXT = 300
MISSING = object()              # the result of a file that is not there
CHANGED = object()              # the result of a file that is there but no longer holds what was indexed


class Item(NamedTuple):
    key: str                    # feature key
    signature: str
    paths: tuple                # the first that exists is read; none: the file is missing
    error: Optional[str] = None # known before reading: the row says so
    sha256: Optional[str] = None  # the content the file must have (a picture whose key names it)


def _text(error) -> str:
    text = " ".join(str(error).split()) or type(error).__name__
    return text[:MAX_ERROR_TEXT]


def _holds(path, sha256, content_hash) -> bool:
    """Whether the file is there with the content it was indexed with (known from its size and time, else read)."""
    if not os.path.isfile(path):
        return False
    try:
        return sha256 is None or content_hash(path) == sha256
    except OSError:
        return True  # it cannot be read: opening it below gives the error


def _read(item: Item, content_hash):
    """Pool worker: (pixels, None), (None, error text), (None, MISSING: no copy is there) or (None, CHANGED: a copy
    is there, but none has the content it was indexed with)."""
    if item.error is not None:
        return None, item.error
    path = next((p for p in item.paths if _holds(p, item.sha256, content_hash)), None)
    if path is None:
        return None, CHANGED if any(os.path.isfile(p) for p in item.paths) else MISSING
    try:
        image = open_image_upright(path)[0]
    except Exception as e:  # noqa: BLE001
        return None, f"The file could not be opened: {_text(e)}"
    try:
        return anime_vit.prepare_image(image), None
    except Exception as e:  # noqa: BLE001
        return None, f"The picture could not be prepared: {_text(e)}"
    finally:
        image.close()


def _decoded(pool, items, window, content_hash):
    """Yields (item, _read(item)) in order while `window()` reads run ahead in the pool. Closing the generator
    cancels the reads that have not started."""
    pending = collections.deque()
    items = iter(items)
    end = object()
    try:
        while True:
            while len(pending) < max(1, window()):
                item = next(items, end)
                if item is end:
                    break
                pending.append((item, pool.submit(_read, item, content_hash)))
            if not pending:
                return
            item, future = pending.popleft()
            yield item, future.result()
    finally:
        for _, future in pending:
            future.cancel()


def _pictures_and_frames(records, features, retry_failed):
    """([(feature key, paths)] of the pictures, {video registry key: [Frame]}) that need a description."""
    signatures = features.signatures()
    pictures, videos = [], {}
    for key, signature in records.keys.items():
        have = signatures.get(key)
        if have is not None and have[0] == signature and (have[1] or not retry_failed):
            continue
        copies = records.copies.get(key)
        if copies is not None:
            pictures.append((key, tuple(records.pictures[r][0] for r in copies)))
            continue
        owner = records.frame_of.get(key)
        if owner is not None:
            videos.setdefault(owner[0], []).append(records.videos[owner[0]].frames[owner[1]])
    return pictures, videos


def _frame_items(indexer, video, frames):
    """The Items of the frames of one video: its cached thumbnails, the missing ones made first in one pass. A
    video that is not there gives Items with no path (missing)."""
    try:
        stat = os.stat(video.path)
    except OSError:
        for frame in frames:
            yield Item(frame.key, frame.signature, ())
        return
    try:
        rotation = indexer.video_rotation(video.path, stat)
    except Exception:  # noqa: BLE001 (a video that cannot be probed counts as not rotated, as at indexing time)
        rotation = 0
    cache_dir = indexer.video_cache_dir

    def seconds(frame):
        return frame.seconds if frame.seconds is not None else (frame.ms or 0) / 1000.0

    thumbs = {f.key: media_video.get_video_frame_cache_path(video.path, seconds(f), cache_dir, stat, rotation)
              for f in frames}
    absent = [seconds(f) for f in frames if not is_thumbnail_cached(thumbs[f.key])]
    if absent:
        try:
            media_video.extract_video_frames_batch(video.path, absent, cache_dir, rotation=rotation)
        except Exception as e:  # noqa: BLE001
            print(f"[Characters] Could not read the frames of {os.path.basename(video.path)}: {_text(e)}")
    for frame in frames:
        thumb = thumbs[frame.key]
        if is_thumbnail_cached(thumb):
            yield Item(frame.key, frame.signature, (str(thumb),))
        else:
            yield Item(frame.key, frame.signature, (), "The video frame could not be read.")


def _items(indexer, records, pictures, videos):
    for key, paths in pictures:
        kind, _, value = key.partition(":")
        yield Item(key, records.keys[key], paths, sha256=value if kind == "sha256" else None)
    for registry_key, frames in videos.items():
        yield from _frame_items(indexer, records.videos[registry_key], frames)


def _embed(runner, batch) -> list:
    """The rows (key, signature, vector or None, error or None) of a batch. A batch the runner cannot embed is
    tried again picture by picture; the pictures that still fail are marked failed, the others go on."""
    try:
        vectors = runner.embed(np.stack([pixels for _, pixels in batch]))
        return [(item.key, item.signature, vector, None) for (item, _), vector in zip(batch, vectors)]
    except Exception as e:  # noqa: BLE001
        if len(batch) > 1:
            print(f"[Characters] A batch of {len(batch)} pictures failed ({_text(e)}). Trying them one by one.")
    rows = []
    for item, pixels in batch:
        try:
            rows.append((item.key, item.signature, runner.embed(pixels[None])[0], None))
        except Exception as e:  # noqa: BLE001
            rows.append((item.key, item.signature, None, f"The picture could not be read by the model: {_text(e)}"))
    return rows


def run(service, indexer, task):
    """Scans every record of the active collection that has no description yet. See the module docstring."""
    payload = getattr(task, "payload", None)
    retry_failed = bool(isinstance(payload, dict) and payload.get("retry_failed"))
    if not service.enabled:
        task.update_progress(0, 0, messages.coded_text("characters_off"))
        return
    if not service.ready:
        task.add_error(messages.coded_text("characters_files_missing"))
        return
    if not indexer._ensure_collection():
        task.add_error(messages.coded_text("no_active_collection"))
        return
    with service.tagging():
        _run(service, indexer, task, indexer.collection, retry_failed)


def _run(service, indexer, task, collection, retry_failed):
    features, index = service.features, service.index
    if features is None or index is None:  # turned off or removed just now
        task.update_progress(0, 0, messages.coded_text("characters_off"))
        return
    records = index.records(collection)
    pictures, videos = _pictures_and_frames(records, features, retry_failed)
    total = len(pictures) + sum(len(frames) for frames in videos.values())
    if total == 0:
        task.update_progress(0, 0, messages.coded_text("characters_up_to_date"))
        return
    task.update_progress(0, total, messages.coded_text("finding_characters", done=0, total=total))

    state = {"runner": None, "done": 0, "failed": 0, "missing": 0, "unreadable": 0, "stop": False}
    batch = []   # (Item, pixels) waiting for the runner
    rows = []    # rows waiting for the next put: the batch's and the files that could not be read

    def progress():
        here = total - state["missing"]
        task.update_progress(state["done"], here,
                             messages.coded_text("finding_characters", done=state["done"], total=here))

    def start() -> bool:
        """Makes the runner when the first picture that can be embedded is there. False when it cannot start."""
        try:
            state["runner"] = anime_vit.create_runner(service.assets.folder(), service.model_manager)
        except Exception as e:  # noqa: BLE001
            task.add_error(messages.coded_text("characters_reader_start", error=_text(e)))
            return False
        return True

    def size() -> int:
        return state["runner"].batch_size if state["runner"] is not None else DEFAULT_BATCH

    def window() -> int:
        # Until the runner exists (its batch size is not known, and starting it takes a while) only the pool's width
        return PREFETCH_BATCHES * size() if state["runner"] is not None else MAX_DECODE_THREADS

    def store(new_rows):
        if new_rows and not features.put(new_rows):
            task.add_error(messages.coded_text("characters_save_failed"))
            state["stop"] = True

    def flush(last=False) -> bool:
        """Embeds the batch and stores everything waiting. False when the task must stop."""
        if not task.check_paused_or_cancelled() or indexer.cancel_requested:
            store(rows[:])
            rows.clear()
            batch.clear()
            return False
        if batch:
            made = _embed(state["runner"], batch)
            bad = sum(1 for row in made if row[3] is not None)
            state["failed"] += bad
            state["unreadable"] = state["unreadable"] + bad if bad == len(made) else 0
            state["done"] += len(batch)
            rows.extend(made)
            batch.clear()
        store(rows[:])
        rows.clear()
        progress()
        if state["unreadable"] >= MAX_CONSECUTIVE_FAILURES:
            task.add_error(messages.coded_text("characters_reader_failing"))
            return False
        should_yield = getattr(task, "should_yield", None)
        if not last and not state["stop"] and should_yield is not None and should_yield():
            task.yielded = True
            return False
        return not state["stop"]

    unflushed = 0
    try:
        with ThreadPoolExecutor(max_workers=MAX_DECODE_THREADS, thread_name_prefix="vblis-characters") as pool:
            stream = _decoded(pool, _items(indexer, records, pictures, videos), window, indexer.content_hash)
            try:
                for item, (pixels, error) in stream:
                    unflushed += 1
                    service.note_changed(item.key, error is CHANGED)
                    if error is MISSING or error is CHANGED:
                        state["missing"] += 1
                    elif pixels is None:
                        rows.append((item.key, item.signature, None, error))
                        state["failed"] += 1
                        state["done"] += 1
                    else:
                        if state["runner"] is None and not start():
                            store(rows[:])
                            return
                        batch.append((item, pixels))
                    if unflushed >= size():
                        unflushed = 0
                        if not flush():
                            return
                flush(last=True)
            finally:
                stream.close()
    finally:
        if state["runner"] is not None:
            state["runner"].close()
        if state["failed"] or state["missing"]:
            print(f"[Characters] Scanned {state['done']} of {total}: {state['failed']} could not be read, "
                  f"{state['missing']} are not there now or changed since they were indexed.")
