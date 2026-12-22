"""Routes of the anime character search (Settings -> Anime characters, the search box, the Filters panel and the
full-size view). The service behind them is `indexer.characters` (characters.CharacterService); these routes check
the request, translate its errors, and join it to the task queue:

* every route that answers a status answers the whole of GET /characters/status, with the state of the tagging task
  filled in from the queue ("running", "paused", "queued" or "idle");
* turning the feature on starts the download when the files are missing, and a small watcher thread queues the
  tagging when that download finishes (see _watch_download).

Plain `def` routes: they run in the thread pool, so a wait here never holds up the event loop."""
import functools
import threading
import time
from typing import Annotated, Literal, Optional

from fastapi import APIRouter, Body, Depends, Path, Query
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, StringConstraints, model_validator

import app_state
import characters as characters_module
import character_store
from auth_context import Auth, current_auth
from character_store import CHARACTER_ID_PATTERN, MAX_NAME_LENGTH
from replica import require_writable
from routers.guards import hide_private
from routers.search import _json_response
from task_queue import TaskStatus, TaskType, WorkerState

router = APIRouter()

MAX_SUGGEST_QUERY = 100          # a longer text is no name: nothing is suggested
WATCH_SECONDS = 1.0              # how often the download watcher looks
TAGGING_STOP_SECONDS = 30.0      # POST /characters/remove waits this long for a running tagging task to stop
DOWNLOAD_STOP_SECONDS = 15.0     # ... and for a cancelled download

CharacterIdPath = Annotated[str, Path(pattern=CHARACTER_ID_PATTERN, max_length=40)]
_Text = Annotated[str, StringConstraints(max_length=1000)]  # the store trims and limits names; this stops huge bodies
_NewName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=MAX_NAME_LENGTH)]
_Series = Annotated[str, StringConstraints(strip_whitespace=True, max_length=MAX_NAME_LENGTH)]
_PicturePath = Annotated[str, StringConstraints(min_length=1, max_length=5000)]
GroupIdPath = Annotated[str, Path(max_length=64)]   # a text that is no group id is a group that is not there
MAX_MARKED = 2000                                    # pictures named or hidden by one request


# ---------------------------------------------------------------- errors

def _failure(status: int, detail: str, code: str) -> JSONResponse:
    return JSONResponse({"detail": detail, "code": code}, status_code=status)


def _answers(bad_value_status: int = 422):
    """Turns what the service raises into {"detail", "code"} answers. A ValueError is `bad_value_status` (404
    where it can only mean an unknown record or character), anything unexpected a 500 with a plain sentence (the
    cause goes to the log)."""
    def decorate(route):
        @functools.wraps(route)
        def wrapper(*args, **kwargs):
            try:
                return route(*args, **kwargs)
            except characters_module.NotReady as e:
                return _failure(409, str(e), "not_ready")
            except characters_module.DuplicateName as e:
                return _failure(409, str(e), "duplicate_name")
            except character_store.StoreUnavailable as e:
                print(f"[Characters] {route.__name__}: {e}")
                return _failure(409, "Your characters can't be saved right now. Try again in a moment.", "unavailable")
            except KeyError:
                return _failure(404, "That character does not exist.", "not_found")
            except ValueError as e:
                return _failure(bad_value_status, str(e) or "That value is not acceptable.",
                                "not_found" if bad_value_status == 404 else "invalid")
            except Exception as e:  # noqa: BLE001 (the cause is logged; the answer is a plain sentence)
                print(f"[Characters] {route.__name__} failed: {e!r}")
                return _failure(500, "Something went wrong with the anime characters.", "failed")
        return wrapper
    return decorate


# ---------------------------------------------------------------- the queue

def _tagging_state() -> str:
    """"running" or "paused" while the active task is the tagging task (a task paused on its own and a paused
    queue both pause the task), "queued" while one waits ("paused" when the queue is paused), else "idle". A task
    being cancelled counts as gone."""
    queue = app_state.task_queue
    with queue.lock:
        active = queue.active_task
        if (active is not None and active.type == TaskType.TAG_CHARACTERS and not active.cancel_requested
                and active.status in (TaskStatus.RUNNING, TaskStatus.PAUSED)):
            return "paused" if active.status == TaskStatus.PAUSED or active.is_paused() else "running"
        if any(task.type == TaskType.TAG_CHARACTERS for task in queue.pending_queue):
            return "paused" if queue.worker_state == WorkerState.PAUSED else "queued"
    return "idle"


def _cancel_tagging():
    """Cancels the running tagging task and removes the waiting ones."""
    queue = app_state.task_queue
    with queue.lock:
        ids = [task.id for task in queue.pending_queue if task.type == TaskType.TAG_CHARACTERS]
        active = queue.active_task
        if active is not None and active.type == TaskType.TAG_CHARACTERS:
            ids.append(active.id)
    for task_id in ids:
        queue.cancel_task(task_id)


def _status() -> dict:
    """GET /characters/status: the service's answer (it works without a model and without a collection) with the
    state of the tagging task. The active collection is read as it is: asking must not create one."""
    indexer = app_state.indexer
    status = indexer.characters.status(indexer.collection, reuse_stale=indexer.is_indexing)
    status["tagging"]["state"] = _tagging_state()
    return status


# ---------------------------------------------------------------- download -> tagging

_watch_lock = threading.Lock()
_watcher: Optional[threading.Thread] = None


def _downloading(service) -> bool:
    return service.assets.status()["state"] == "downloading"


def _watch_download(service):
    """Makes sure one watcher thread waits for the running download. When it ends and the feature is still on with
    its files there, the watcher queues the tagging (a download that failed or was cancelled queues nothing). One
    watcher at most: the watcher decides to stop and clears `_watcher` under the same lock that this function takes
    to look, so a download that starts as the old one ends always has a watcher. It ends with the download; the
    thread is a daemon. After a restart in between, the start-up check of the task queue queues the tagging."""
    global _watcher
    with _watch_lock:
        if (_watcher is not None and _watcher.is_alive()) or not _downloading(service):
            return
        _watcher = threading.Thread(target=_watch, args=(service,), name="anime-download-watch", daemon=True)
        _watcher.start()


def _watch(service):
    global _watcher
    while True:
        time.sleep(WATCH_SECONDS)
        with _watch_lock:
            if _downloading(service):
                continue
            _watcher = None
            break
    try:
        if service.enabled and service.ready:
            app_state.task_queue.queue_character_tagging()
    except Exception as e:  # noqa: BLE001
        print(f"[Characters] Could not queue the search for characters after the download: {e!r}")


def _wait_until(condition, seconds: float) -> bool:
    deadline = time.monotonic() + seconds
    while not condition():
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.05)
    return True


# ---------------------------------------------------------------- bodies

class EnabledRequest(BaseModel):
    enabled: bool


class TagRequest(BaseModel):
    retry_failed: bool = False


class FixRequest(BaseModel):
    record_id: str = Field(max_length=5000)
    path: str = Field(max_length=5000)
    character_id: str = Field(pattern=CHARACTER_ID_PATTERN, max_length=40)
    verdict: Literal[1, -1, 0]


class OwnRequest(BaseModel):
    name: _NewName
    series: _Series = ""
    record_id: Optional[str] = Field(None, max_length=5000)
    path: Optional[str] = Field(None, max_length=5000)

    @model_validator(mode="after")
    def _both_or_none(self):
        if (self.record_id is None) != (self.path is None):
            raise ValueError("record_id and path go together")
        return self


class OwnChangeRequest(BaseModel):
    name: Optional[_NewName] = None
    series: Optional[_Series] = None


class NamesRequest(BaseModel):
    names: list[_Text] = Field(max_length=200)


class MarkRequest(BaseModel):
    paths: list[_PicturePath] = Field(min_length=1, max_length=MAX_MARKED)
    character_id: Optional[str] = Field(None, pattern=CHARACTER_ID_PATTERN, max_length=40)
    name: Optional[_NewName] = None
    series: _Series = ""

    @model_validator(mode="after")
    def _one_of_the_two(self):
        if (self.character_id is None) == (self.name is None):
            raise ValueError("give either character_id or name")
        return self


class HideRequest(BaseModel):
    paths: list[_PicturePath] = Field(min_length=1, max_length=MAX_MARKED)


class UnhideRequest(BaseModel):
    paths: Optional[list[_PicturePath]] = Field(None, min_length=1, max_length=MAX_MARKED)  # None: every one


class DismissMoreRequest(BaseModel):
    paths: list[_PicturePath] = Field(min_length=1, max_length=MAX_MARKED)


class RestoreMoreRequest(BaseModel):
    paths: Optional[list[_PicturePath]] = Field(None, min_length=1, max_length=MAX_MARKED)  # None: every one


class CoverRequest(BaseModel):
    path: Optional[_PicturePath] = None   # None: back to the automatic cover
    timestamp_seconds: Optional[float] = Field(None, ge=0, allow_inf_nan=False)   # for a video: the frame nearest to it


# ---------------------------------------------------------------- status, switch, download, remove, tagging

@router.get("/characters/status")
@_answers()
def get_status():
    return _status()


@router.post("/characters/enabled")
@_answers()
def set_enabled(req: EnabledRequest):
    service = app_state.indexer.characters
    service.set_enabled(req.enabled)
    if req.enabled:
        if service.ready:
            app_state.task_queue.queue_character_tagging()
        else:
            service.assets.start_download()
            _watch_download(service)
    else:
        # set_enabled cancelled the download; the tagging is stopped here
        _cancel_tagging()
    return _status()


@router.post("/characters/download")
@_answers()
def start_download():
    service = app_state.indexer.characters
    service.assets.start_download()
    _watch_download(service)
    return _status()


@router.post("/characters/download/cancel")
@_answers()
def cancel_download():
    app_state.indexer.characters.assets.cancel_download()
    return _status()


@router.post("/characters/remove")
@_answers()
def remove_files():
    """Switches the feature off, stops the tagging and the download, and deletes the downloaded files and the
    descriptions. What the user made stays."""
    service = app_state.indexer.characters
    service.set_enabled(False)
    _cancel_tagging()
    if not service.wait_tagging_idle(TAGGING_STOP_SECONDS):
        return _failure(409, "VBLIS is still looking for anime characters in your pictures. Try again in a moment.",
                        "busy")
    if not _wait_until(lambda: not _downloading(service), DOWNLOAD_STOP_SECONDS):
        return _failure(409, "The download of the character files has not stopped yet. Try again in a moment.", "busy")
    try:
        service.remove()
    except RuntimeError as e:  # a download or a tagging run that started again, or a file that can't be deleted
        return _failure(409, str(e), "busy")
    return _status()


@router.post("/characters/tag")
@_answers()
def tag(req: TagRequest = TagRequest()):
    service = app_state.indexer.characters
    if not service.ready:
        raise characters_module.NotReady("Anime characters are not ready yet.")
    queue = app_state.task_queue
    # Under the queue's lock, so the worker cannot take the waiting task between the look and the change
    with queue.lock:
        task, created = queue.enqueue_unique(TaskType.TAG_CHARACTERS, {"retry_failed": req.retry_failed})
        if not created and req.retry_failed and not task.payload.get("retry_failed"):
            task.payload["retry_failed"] = True
            queue.save_to_disk()
    return _status()


# ---------------------------------------------------------------- reading

@router.get("/characters/suggest")
def suggest(q: str = Query(""), limit: int = Query(8, ge=1, le=20), all: int = Query(0, ge=0, le=1)):
    """Characters whose name matches q. Never an error: it must not get in the way of typing, so a service that
    fails, a feature that is not ready or a text that is no name answers no suggestions."""
    text = q.strip()
    if not text or len(text) > MAX_SUGGEST_QUERY:
        return {"suggestions": []}
    indexer = app_state.indexer
    try:
        if not indexer.characters.ready:
            return {"suggestions": []}
        found = indexer.characters.suggest(indexer._search_collection(), text, limit=limit, include_unused=bool(all),
                                           reuse_stale=indexer.is_indexing)
        return {"suggestions": found}
    except Exception as e:  # noqa: BLE001
        print(f"[Characters] suggest failed: {e!r}")
        return {"suggestions": []}


def _collection():
    """The collection the Characters window reads or writes. None while the feature is off or its files are not there:
    the service then answers the empty form (or refuses with not_ready) and no collection is made for it."""
    indexer = app_state.indexer
    return indexer._search_collection() if indexer.characters.ready else None


@router.get("/characters/list")
@_answers()
def list_characters():
    """Every character with its pictures and the series, for the Characters window (viewers too)."""
    indexer = app_state.indexer
    return indexer.characters.listing(_collection(), reuse_stale=indexer.is_indexing)


# The Unrecognized routes come before the ones with a character id in the path
@router.get("/characters/unknown")
@_answers()
def get_unknown():
    indexer = app_state.indexer
    return indexer.characters.unknown(_collection(), reuse_stale=indexer.is_indexing)


@router.get("/characters/unknown/hidden")
@_answers()
def get_hidden():
    """The pictures the user hid from Unrecognized, in groups, to show them again."""
    return app_state.indexer.characters.hidden_groups(_collection())


@router.get("/characters/unknown/{group_id}")
@_answers()
def get_unknown_group(group_id: GroupIdPath):
    indexer = app_state.indexer
    try:
        return indexer.characters.unknown_group(_collection(), group_id, reuse_stale=indexer.is_indexing)
    except KeyError:
        return _failure(404, "That group is not there any more.", "not_found")


@router.get("/characters/more")
@_answers()
def get_more(offset: int = Query(0, ge=0), limit: int = Query(60, ge=1, le=200), auth: Auth = Depends(current_auth)):
    """The pictures that may show more characters than they are named for, 60 to a page, the surest suggestions first,
    as search results with `maybe` (the owner's: it is a review list)."""
    return _json_response(hide_private(auth, app_state.indexer.character_more(offset, limit), key="pictures"))


@router.get("/characters/more/settled")
@_answers()
def get_settled(offset: int = Query(0, ge=0), limit: int = Query(60, ge=1, le=200), auth: Auth = Depends(current_auth)):
    """The pictures the user settled in the list above, 60 to a page, the newest settle first, as search results
    (the owner's: it is a review list)."""
    return _json_response(hide_private(auth, app_state.indexer.character_settled(offset, limit), key="pictures"))


@router.get("/characters/refused")
@_answers()
def get_refused(offset: int = Query(0, ge=0), limit: int = Query(60, ge=1, le=200), auth: Auth = Depends(current_auth)):
    """The files the user marked "not this character" on, 60 to a page, the newest mark first, as search results with
    `refused` (the owner's: it is a review list). Taking a mark back is POST /characters/fix with verdict 0."""
    return _json_response(hide_private(auth, app_state.indexer.character_refused(offset, limit), key="pictures"))


@router.get("/characters/{character_id}/pictures")
@_answers()
def get_pictures(character_id: CharacterIdPath, offset: int = Query(0, ge=0), limit: int = Query(60, ge=1, le=200),
                 auth: Auth = Depends(current_auth)):
    """The files that show a character, its cover first, 60 to a page (viewers too; places only with the permission)."""
    return _json_response(hide_private(auth, app_state.indexer.character_pictures(character_id, offset, limit)))


# ---------------------------------------------------------------- writing (owner only; blocked on a replica)

@router.post("/characters/fix", dependencies=[Depends(require_writable)])
@_answers(bad_value_status=404)
def fix(req: FixRequest):
    service = app_state.indexer.characters
    collection = app_state.indexer._search_collection()
    characters = service.fix(collection, req.record_id, req.path, req.character_id, req.verdict)
    return {"characters": characters, "own": service.own_summary(collection, req.character_id),
            "maybe": service.maybe_of(collection, req.path)}


@router.post("/characters/own", dependencies=[Depends(require_writable)])
@_answers()
def create_own(req: OwnRequest):
    service = app_state.indexer.characters
    if req.record_id is None:
        return service.create_own(req.name, req.series, collection=app_state.indexer.collection)
    try:
        return service.create_own(req.name, req.series, collection=app_state.indexer._search_collection(),
                                  record_id=req.record_id, path=req.path)
    except characters_module.DuplicateName:
        raise
    except ValueError as e:  # with a record given: it is not there (an unknown record is a 404)
        return _failure(404, str(e), "not_found")


@router.patch("/characters/own/{character_id}", dependencies=[Depends(require_writable)])
@_answers()
def update_own(character_id: CharacterIdPath, req: OwnChangeRequest):
    app_state.indexer.characters.update_own(character_id, name=req.name, series=req.series)
    return {"ok": True}


@router.post("/characters/own/{character_id}/delete", dependencies=[Depends(require_writable)])
@_answers()
def delete_own(character_id: CharacterIdPath):
    app_state.indexer.characters.delete_own(character_id)
    return {"ok": True}


@router.post("/characters/{character_id}/names", dependencies=[Depends(require_writable)])
@_answers()
def set_names(character_id: CharacterIdPath, req: NamesRequest):
    app_state.indexer.characters.set_names(character_id, req.names)
    return {"ok": True}


@router.post("/characters/{character_id}/cover", dependencies=[Depends(require_writable)])
@_answers()
def set_cover(character_id: CharacterIdPath, req: CoverRequest):
    """Chooses which picture shows a character (path null: the automatic one). Answers the preview it has afterwards."""
    return app_state.indexer.characters.set_cover(_collection(), character_id, req.path, req.timestamp_seconds)


@router.post("/characters/mark", dependencies=[Depends(require_writable)])
@_answers(bad_value_status=404)
def mark(req: MarkRequest):
    """Names pictures (the ones of a group of Unrecognized) as one character: an existing one or a new one."""
    return app_state.indexer.characters.mark(_collection(), req.paths, character_id=req.character_id, name=req.name,
                                             series=req.series)


@router.post("/characters/hide", dependencies=[Depends(require_writable)])
@_answers()
def hide(req: HideRequest):
    return app_state.indexer.characters.hide(_collection(), req.paths)


@router.post("/characters/unhide", dependencies=[Depends(require_writable)])
@_answers()
def unhide(req: Optional[UnhideRequest] = Body(None)):
    """Shows the hidden pictures again: the ones named, or all of them without a body."""
    return app_state.indexer.characters.unhide(_collection(), None if req is None else req.paths)


@router.post("/characters/more/dismiss", dependencies=[Depends(require_writable)])
@_answers()
def dismiss_more(req: DismissMoreRequest):
    """Says that pictures show no one else to name: they leave the list of pictures that may show more characters."""
    return app_state.indexer.characters.dismiss_more(_collection(), req.paths)


@router.post("/characters/more/restore", dependencies=[Depends(require_writable)])
@_answers()
def restore_more(req: Optional[RestoreMoreRequest] = Body(None)):
    """Puts dismissed pictures back into that list: the ones named, or all of them without a body."""
    return app_state.indexer.characters.restore_more(_collection(), None if req is None else req.paths)
