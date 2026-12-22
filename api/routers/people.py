"""Routes of People in photos (docs/plan-v0110-contracts.md, section 8). The service behind them is `indexer.people`
(people.PeopleService); these routes check the request, translate its errors, decide what a viewer may see and join it
to the task queue:

* every route that answers a status answers the whole of GET /people/status, with the state of the FIND_FACES task;
* turning the feature on starts the download when the model files are missing, and a watcher thread queues the search
  for faces when that download finishes (see _settle_download).

Who may call what is in network_app.ROUTE_TABLE: the owner everything, a viewer with the permission "people" the few
reads that show named people. Every route that changes something is refused on a read-only copy.

Names, paths and file keys are private: no log line and no error text here holds one, and an error is logged by its
type only.

Plain `def` routes: they run in the thread pool, so a wait here never holds up the event loop."""
import functools
import threading
import time
from typing import Annotated, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Path, Query
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field, StringConstraints, field_validator, model_validator

import app_state
import face_rules
import people
import people_store
import replica
from auth_context import Auth, current_auth
from replica import require_writable
from routers.guards import require_indexed_path, trim_items
from routers.search import _json_response
from task_queue import TaskStatus, TaskType, WorkerState

router = APIRouter()

MAX_FACES = people_store.MAX_FACES_PER_CALL
MAX_SUGGEST_QUERY = 100       # a longer text is no name: nobody is suggested
WATCH_SECONDS = 1.0           # how often the download watcher looks
SCAN_STOP_SECONDS = 30.0      # turning off and delete-all wait this long for a running search for faces to stop
DOWNLOAD_STOP_SECONDS = 15.0  # ... and delete-all for a cancelled download

PersonIdPath = Annotated[str, Path(pattern=face_rules.PERSON_ID_PATTERN, max_length=34)]
FaceIdPath = Annotated[str, Path(pattern=face_rules.FACE_ID_PATTERN, max_length=24)]
GroupIdPath = Annotated[str, Path(pattern=face_rules.FACE_ID_PATTERN, max_length=24)]  # made like a face id
_FaceId = Annotated[str, StringConstraints(pattern=face_rules.FACE_ID_PATTERN, max_length=24)]
_PersonId = Annotated[str, StringConstraints(pattern=face_rules.PERSON_ID_PATTERN, max_length=34)]
_FaceIds = Annotated[list[_FaceId], Field(min_length=1, max_length=MAX_FACES)]
_Name = Annotated[str, StringConstraints(max_length=1000)]  # the store trims and limits names; this stops huge bodies
_Offset = Annotated[int, Query(ge=0)]
_Limit = Annotated[int, Query(ge=1, le=200)]


# ---------------------------------------------------------------- errors

def _failure(status: int, detail: str, code: str, **more) -> JSONResponse:
    return JSONResponse({"detail": detail, "code": code, **more}, status_code=status)


def _answers(route):
    """Turns what the service raises into {"detail", "code"} answers. Anything unexpected is a 500 with a plain
    sentence; only its type goes to the log, as its text may hold a path or a name."""
    @functools.wraps(route)
    def wrapper(*args, **kwargs):
        try:
            return route(*args, **kwargs)
        except (HTTPException, replica.ReadOnlyError):
            raise
        except people.NotReady as e:
            return _failure(409, str(e), "not_ready")
        except people.NotFound as e:
            return _failure(404, str(e), "not_found")
        except people.Invalid as e:
            return _failure(422, str(e) or "That value is not acceptable.", "invalid")
        except people_store.Changed:
            return _failure(409, "That has been changed again since, so it can't be undone.", "changed")
        except people_store.StoreUnavailable:
            print(f"[Faces] {route.__name__}: the people file cannot be written")
            return _failure(409, "Your people can't be saved right now. Try again in a moment.", "unavailable")
        except Exception as e:  # noqa: BLE001
            print(f"[Faces] {route.__name__} failed: {type(e).__name__}")
            return _failure(500, "Something went wrong with People in photos.", "failed")
    return wrapper


# ---------------------------------------------------------------- what the reads and writes use

def _service():
    return app_state.indexer.people


def _collection():
    """The collection a read or a write is about. NotReady while the feature is off or its files are not there, and
    no collection is made for that answer."""
    indexer = app_state.indexer
    if not indexer.people.ready:
        raise people.NotReady()
    return indexer._search_collection()


def _stale() -> bool:
    return app_state.indexer._people_stale()


# ---------------------------------------------------------------- the queue

def _scan_state() -> str:
    """"running" or "paused" while the active task is the search for faces, "queued" while one waits ("paused" when
    the queue is paused), else "idle". A task being cancelled counts as gone."""
    queue = app_state.task_queue
    with queue.lock:
        active = queue.active_task
        if (active is not None and active.type == TaskType.FIND_FACES and not active.cancel_requested
                and active.status in (TaskStatus.RUNNING, TaskStatus.PAUSED)):
            return "paused" if active.status == TaskStatus.PAUSED or active.is_paused() else "running"
        if any(task.type == TaskType.FIND_FACES for task in queue.pending_queue):
            return "paused" if queue.worker_state == WorkerState.PAUSED else "queued"
    return "idle"


def _wait_until(condition, seconds: float) -> bool:
    deadline = time.monotonic() + seconds
    while not condition():
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.05)
    return True


def _stop_finding(service, seconds: float) -> bool:
    """Cancels the running and the waiting searches for faces and waits until none is at work; False on a timeout."""
    queue = app_state.task_queue
    with queue.lock:
        ids = [task.id for task in queue.pending_queue if task.type == TaskType.FIND_FACES]
        active = queue.active_task
        if active is not None and active.type == TaskType.FIND_FACES:
            ids.append(active.id)
    for task_id in ids:
        queue.cancel_task(task_id)

    def stopped():
        with queue.lock:
            active = queue.active_task
            if active is not None and active.type == TaskType.FIND_FACES:
                return False
        return not service.scanning()

    return _wait_until(stopped, seconds)


# ---------------------------------------------------------------- download -> search for faces

_watch_lock = threading.Lock()
_watcher: Optional[threading.Thread] = None
_waiting = None  # the service whose download is waited for


def _downloading(service) -> bool:
    return service.assets.status(check_load=False)["state"] == "downloading"


def _watch_download(service):
    """The running download is followed by a search for faces (a download that failed or was cancelled by nothing).
    One watcher thread at most: it decides to stop and clears `_watcher` under the lock this takes to look."""
    global _watcher, _waiting
    with _watch_lock:
        _waiting = service
        if _watcher is None or not _watcher.is_alive():
            _watcher = threading.Thread(target=_watch, name="face-download-watch", daemon=True)
            _watcher.start()


def _settle_download():
    """When the download that is waited for is over, queues the search at once. The watcher calls this, and so does
    every status answer, so that no answer reads "idle" between the end of the download and the search. Under the
    lock the whole time: a second caller waits until the task is queued."""
    global _waiting
    with _watch_lock:
        service = _waiting
        if service is None or _downloading(service):
            return
        _waiting = None
        try:
            if service.enabled and service.ready:
                app_state.task_queue.queue_face_finding()
        except Exception as e:  # noqa: BLE001
            print(f"[Faces] Could not queue the search for faces after the download: {type(e).__name__}")


def _watch():
    global _watcher
    while True:
        time.sleep(WATCH_SECONDS)
        try:
            _settle_download()
        except Exception as e:  # noqa: BLE001 (the watcher must not die with a download to wait for)
            print(f"[Faces] Could not watch the download: {type(e).__name__}")
        with _watch_lock:
            if _waiting is None:
                _watcher = None
                return


def _status() -> dict:
    """GET /people/status: the service's answer with the state of the task. The active collection is read as it is:
    asking must not create one."""
    indexer = app_state.indexer
    status = indexer.people.status(indexer.collection, reuse_stale=indexer.is_indexing)
    if status["assets"]["state"] != "downloading":
        _settle_download()
    status["scan"]["state"] = _scan_state()
    return status


# ---------------------------------------------------------------- bodies

class EnabledRequest(BaseModel):
    enabled: bool


class ScanRequest(BaseModel):
    retry_failed: bool = False


class AssignRequest(BaseModel):
    face_ids: _FaceIds
    person_id: Optional[_PersonId] = None
    name: Optional[_Name] = None

    @model_validator(mode="after")
    def _one_of_the_two(self):
        if (self.person_id is None) == (self.name is None):
            raise ValueError("give either person_id or name")
        return self


class RefuseRequest(BaseModel):
    face_ids: _FaceIds
    person_id: _PersonId


class FacesRequest(BaseModel):
    face_ids: _FaceIds


class UndoRequest(BaseModel):
    undo: str = Field(max_length=64)


class RenameRequest(BaseModel):
    name: _Name


class CoverRequest(BaseModel):
    face_id: Optional[_FaceId] = None  # None: back to the automatic one


class MergeRequest(BaseModel):
    into: _PersonId


class DeleteAllRequest(BaseModel):
    confirm: bool

    @field_validator("confirm")
    @classmethod
    def _must_be_true(cls, value):
        if value is not True:
            raise ValueError("confirm must be true")
        return value


# ---------------------------------------------------------------- status, switch, download, scan

@router.get("/people/status")
@_answers
def get_status():
    return _status()


@router.post("/people/enabled", dependencies=[Depends(require_writable)])
@_answers
def set_enabled(req: EnabledRequest):
    service = _service()
    service.set_enabled(req.enabled)
    if req.enabled:
        if service.ready:
            app_state.task_queue.queue_face_finding()
        else:
            service.assets.start_download()
            _watch_download(service)
    else:
        # set_enabled cancelled the download; the search for faces is stopped here
        _stop_finding(service, SCAN_STOP_SECONDS)
    return _status()


@router.post("/people/download", dependencies=[Depends(require_writable)])
@_answers
def start_download():
    service = _service()
    if not service.enabled:  # off means off: nothing is downloaded
        raise people.NotReady()
    service.assets.start_download()
    _watch_download(service)
    return _status()


@router.post("/people/download/cancel", dependencies=[Depends(require_writable)])
@_answers
def cancel_download():
    _service().assets.cancel_download()
    return _status()


@router.post("/people/scan", dependencies=[Depends(require_writable)])
@_answers
def scan(req: ScanRequest = ScanRequest()):
    if not _service().ready:
        raise people.NotReady()
    queue = app_state.task_queue
    # Under the queue's lock, so the worker cannot take the waiting task between the look and the change
    with queue.lock:
        task, created = queue.enqueue_unique(TaskType.FIND_FACES, {"retry_failed": req.retry_failed})
        if not created and req.retry_failed and not task.payload.get("retry_failed"):
            task.payload["retry_failed"] = True
            queue.save_to_disk()
    return _status()


@router.post("/people/delete-all", dependencies=[Depends(require_writable)])
@_answers
def delete_all(req: DeleteAllRequest):
    """Turns the feature off, stops the download and the search for faces, and deletes data/faces (the found faces,
    the people, the face pictures) and the model files."""
    service = _service()
    service.set_enabled(False)
    if not _stop_finding(service, SCAN_STOP_SECONDS):
        return _failure(409, "VBLIS is still looking for faces in your photos. Try again in a moment.", "busy")
    if not _wait_until(lambda: not _downloading(service), DOWNLOAD_STOP_SECONDS):
        return _failure(409, "The download of the face models has not stopped yet. Try again in a moment.", "busy")
    try:
        service.delete_all()
    except RuntimeError as e:  # its texts hold no path: a file in use, a download or a scan that started again
        return _failure(409, str(e), "busy")
    return _status()


# ---------------------------------------------------------------- reading

@router.get("/people/list")
@_answers
def list_people(auth: Auth = Depends(current_auth)):
    return _service().listing(_collection(), viewer=not auth.is_owner, reuse_stale=_stale())


@router.get("/people/suggest")
@_answers
def suggest(q: str = Query(""), limit: _Limit = 8, auth: Auth = Depends(current_auth)):
    collection = _collection()
    if len(q.strip()) > MAX_SUGGEST_QUERY:
        return {"people": []}
    return _service().suggest(collection, q, limit, viewer=not auth.is_owner, reuse_stale=_stale())


@router.get("/people/groups")
@_answers
def get_groups(offset: _Offset = 0, limit: _Limit = 60):
    return _service().groups(_collection(), offset, limit, reuse_stale=_stale())


@router.get("/people/groups/{group_id}")
@_answers
def get_group(group_id: GroupIdPath):
    return _service().group(_collection(), group_id, reuse_stale=_stale())


@router.get("/people/questions")
@_answers
def get_questions(offset: _Offset = 0, limit: _Limit = 60):
    return _service().questions(_collection(), offset, limit, reuse_stale=_stale())


@router.get("/people/hidden")
@_answers
def get_hidden(offset: _Offset = 0, limit: _Limit = 60):
    return _service().hidden(_collection(), offset, limit, reuse_stale=_stale())


@router.get("/people/in-photo")
@_answers
def get_in_photo(path: str = Query(..., min_length=1, max_length=5000), auth: Auth = Depends(current_auth)):
    require_indexed_path(path, auth=auth)  # before anything that depends on the file
    return _service().in_photo(_collection(), path, viewer=not auth.is_owner, reuse_stale=_stale())


@router.get("/people/faces/{face_id}/crop")
@_answers
def get_crop(face_id: FaceIdPath, size: int = Query(96), auth: Auth = Depends(current_auth)):
    if size not in people.CROP_SIZES:
        return _failure(422, "The size must be 96 or 224.", "invalid")
    data = _service().crop(_collection(), face_id, size, viewer=not auth.is_owner, reuse_stale=_stale(),
                           allowed=lambda path: require_indexed_path(path, auth=auth))
    # Not kept by the window or a browser: a face picture must be gone after delete-all, after the permission is
    # taken back and after signing out. data/faces/crops keeps it quick
    return Response(data, media_type="image/jpeg", headers={"Cache-Control": "no-store"})


@router.get("/people/{person_id}/faces")
@_answers
def get_person_faces(person_id: PersonIdPath, state: Literal["all", "confirmed", "auto", "maybe"] = "all",
                     offset: _Offset = 0, limit: _Limit = 60, auth: Auth = Depends(current_auth)):
    page = app_state.indexer.person_face_page(person_id, state, offset, limit, viewer=not auth.is_owner)
    trim_items(auth, [face["picture"] for face in page["faces"]])
    return _json_response(page)


# ---------------------------------------------------------------- writing (owner only; blocked on a replica)

@router.post("/people/assign", dependencies=[Depends(require_writable)])
@_answers
def assign(req: AssignRequest):
    service, collection = _service(), _collection()
    change, created = service.assign(collection, req.face_ids, person_id=req.person_id, name=req.name,
                                     reuse_stale=_stale())
    return {"person": service.person_row(collection, change.person, reuse_stale=_stale()), "created": created,
            "undo": change.token}


@router.post("/people/refuse", dependencies=[Depends(require_writable)])
@_answers
def refuse(req: RefuseRequest):
    return {"undo": _service().refuse(_collection(), req.face_ids, req.person_id, reuse_stale=_stale()).token}


@router.post("/people/hide", dependencies=[Depends(require_writable)])
@_answers
def hide(req: FacesRequest):
    return {"undo": _service().hide(_collection(), req.face_ids, reuse_stale=_stale()).token}


@router.post("/people/unhide", dependencies=[Depends(require_writable)])
@_answers
def unhide(req: FacesRequest):
    return {"undo": _service().unhide(_collection(), req.face_ids, reuse_stale=_stale()).token}


@router.post("/people/undo", dependencies=[Depends(require_writable)])
@_answers
def undo(req: UndoRequest):
    _service().undo(_collection(), req.undo, reuse_stale=_stale())
    return {"ok": True}


@router.post("/people/{person_id}/rename", dependencies=[Depends(require_writable)])
@_answers
def rename(person_id: PersonIdPath, req: RenameRequest):
    service, collection = _service(), _collection()
    try:
        change = service.rename(collection, person_id, req.name, reuse_stale=_stale())
    except people_store.DuplicateName as e:
        return _failure(409, "Another person has this name.", "duplicate_name",
                        person=service.person_row(collection, e.person, reuse_stale=_stale()))
    return {"person": service.person_row(collection, change.person, reuse_stale=_stale()), "undo": change.token}


@router.post("/people/{person_id}/cover", dependencies=[Depends(require_writable)])
@_answers
def set_cover(person_id: PersonIdPath, req: CoverRequest):
    service, collection = _service(), _collection()
    change = service.set_cover(collection, person_id, req.face_id, reuse_stale=_stale())
    return {"person": service.person_row(collection, change.person, reuse_stale=_stale()), "undo": change.token}


@router.post("/people/{person_id}/merge", dependencies=[Depends(require_writable)])
@_answers
def merge(person_id: PersonIdPath, req: MergeRequest):
    service, collection = _service(), _collection()
    change = service.merge(collection, person_id, req.into, reuse_stale=_stale())
    return {"person": service.person_row(collection, change.person, reuse_stale=_stale()), "undo": change.token}


@router.post("/people/{person_id}/delete", dependencies=[Depends(require_writable)])
@_answers
def delete_person(person_id: PersonIdPath):
    return {"undo": _service().delete_person(_collection(), person_id, reuse_stale=_stale()).token}
