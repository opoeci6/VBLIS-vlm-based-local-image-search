import os
import time
import json
import itertools
import uuid
import threading
from enum import Enum
from typing import Optional, List, Dict, Any

import paths
import path_keys
import cache_store
import index_export
import messages
import replica

_order = itertools.count(1)  # see Task.created_no


class TaskType(str, Enum):
    INDEX_FOLDERS = "INDEX_FOLDERS"
    REINDEX_FOLDER = "REINDEX_FOLDER"
    BATCH_REINDEX = "BATCH_REINDEX"
    REBUILD_VIDEO_THUMBNAILS = "REBUILD_VIDEO_THUMBNAILS"
    PRUNE_DELETED = "PRUNE_DELETED"
    CLEAR_CACHE = "CLEAR_CACHE"
    SCAN_MEDIA_INFO = "SCAN_MEDIA_INFO"
    EXPORT_INDEX = "EXPORT_INDEX"
    TAG_CHARACTERS = "TAG_CHARACTERS"
    FIND_FACES = "FIND_FACES"


# Task types that need an AI model loaded before they can run
MODEL_DEPENDENT_TASK_TYPES = frozenset({
    TaskType.INDEX_FOLDERS,
    TaskType.REINDEX_FOLDER,
    TaskType.BATCH_REINDEX,
})

# TAG_CHARACTERS (finding anime characters) and FIND_FACES are not listed above: they run without the embedding model,
# their files bring their own

# What VBLIS queues by itself and may run for hours, in the order they run when both wait. They make way for every
# other task, not for each other
_BACKGROUND_ORDER = (TaskType.TAG_CHARACTERS, TaskType.FIND_FACES)
BACKGROUND_TASK_TYPES = frozenset(_BACKGROUND_ORDER)

# PRUNE_DELETED stays in the enum because persisted queues may still hold it, but nothing runs it
SUPPORTED_TASK_TYPES = frozenset(TaskType) - {TaskType.PRUNE_DELETED}


# Tasks that add pictures to the index: new pictures need descriptions and a look for faces afterwards
INDEXING_TASK_TYPES = frozenset({
    TaskType.INDEX_FOLDERS,
    TaskType.REINDEX_FOLDER,
    TaskType.BATCH_REINDEX,
})


def is_supported_task_type(task_type) -> bool:
    return task_type in SUPPORTED_TASK_TYPES


class UnknownTaskTypeError(ValueError):
    pass


class TaskStatus(str, Enum):
    QUEUED = "queued"
    RUNNING = "running"
    PAUSED = "paused"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"


class WorkerState(str, Enum):
    IDLE = "idle"
    RUNNING = "running"
    PAUSED = "paused"
    STOPPING_AFTER_CURRENT = "stopping_after_current"


class Task:
    def __init__(
        self,
        task_type: TaskType,
        payload: Dict[str, Any],
        title: str = "",
        task_id: Optional[str] = None,
        model_id: Optional[str] = None
    ):
        self.id: str = task_id or str(uuid.uuid4())
        self.type: TaskType = task_type
        self.title: str = title or self._generate_default_title(task_type, payload)
        self.payload: Dict[str, Any] = payload
        self.model_id: Optional[str] = model_id
        self.status: TaskStatus = TaskStatus.QUEUED
        self.progress: float = 0.0
        self.current_item: str = ""
        self.current_code: Optional[str] = None  # what current_item says, for the window to translate (messages.py)
        self.current_params: Optional[Dict[str, Any]] = None
        self.processed_count: int = 0
        self.total_count: int = 0
        self.error_count: int = 0
        self.errors: List[str] = []
        self.error_codes: List[Optional[Dict[str, Any]]] = []  # one per entry of errors: {"code", "params"} or None
        self.created_at: float = time.time()
        # The order in which tasks were made and started in this process. The clock can't tell it: on Windows it can
        # stand still for 16 ms, so a task queued right after another one started has the same time.
        self.created_no: int = next(_order)
        self.started_no: Optional[int] = None
        self.started_at: Optional[float] = None
        self.completed_at: Optional[float] = None
        self.cancel_requested: bool = False
        self._pause_event: threading.Event = threading.Event()
        self._pause_event.set()  # set means running, clear means paused
        # Guards the progress fields that update_progress / add_error write and to_dict reads (the worker writes,
        # request threads read). Taken after the queue lock, and never held while calling into the queue or indexer.
        self._progress_lock: threading.Lock = threading.Lock()

    # app/src/utils/taskTitle.js parses these strings, so a change here needs a change there.
    @staticmethod
    def _generate_default_title(task_type: TaskType, payload: Dict[str, Any]) -> str:
        if task_type == TaskType.INDEX_FOLDERS:
            paths = payload.get("folder_paths", [])
            if len(paths) == 1:
                name = os.path.basename(os.path.normpath(paths[0])) or paths[0]
                return f"Index: {name}"
            return f"Index {len(paths)} Folders"
        elif task_type == TaskType.REINDEX_FOLDER:
            path = payload.get("folder_path", "")
            name = os.path.basename(os.path.normpath(path)) or path
            return f"Reindex: {name}"
        elif task_type == TaskType.BATCH_REINDEX:
            paths = payload.get("folder_paths", [])
            return f"Reindex {len(paths)} Folders"
        elif task_type == TaskType.REBUILD_VIDEO_THUMBNAILS:
            return "Rebuild Video Thumbnails"
        elif task_type == TaskType.PRUNE_DELETED:
            return "Prune Missing Files"
        elif task_type == TaskType.CLEAR_CACHE:
            target = payload.get("target", "all")
            return f"Clear {target.capitalize()} Cache"
        elif task_type == TaskType.SCAN_MEDIA_INFO:
            return "Read media details"
        elif task_type == TaskType.EXPORT_INDEX:
            return "Export index"
        elif task_type == TaskType.TAG_CHARACTERS:
            return "Find anime characters"
        elif task_type == TaskType.FIND_FACES:
            return "Find faces in photos"
        return str(task_type.value)

    def is_paused(self) -> bool:
        return not self._pause_event.is_set()

    def pause(self):
        self._pause_event.clear()
        if self.status == TaskStatus.RUNNING:
            self.status = TaskStatus.PAUSED

    def resume(self):
        self._pause_event.set()
        if self.status == TaskStatus.PAUSED:
            self.status = TaskStatus.RUNNING

    # A long task may ask between two steps whether it should make way (`should_yield`, set by the queue while the
    # task runs); it then sets `yielded` and returns, and the queue runs it again after the tasks that wait.
    should_yield = None
    yielded = False

    def check_paused_or_cancelled(self) -> bool:
        """Helper to be called in inner loops.
        Blocks while paused.
        Returns False if cancel was requested, True if execution should proceed.
        """
        while not self._pause_event.is_set():
            if self.cancel_requested:
                return False
            time.sleep(0.2)
        return not self.cancel_requested

    def update_progress(self, processed: int, total: int, current_item: str = "", code: Optional[str] = None, **params):
        """`code` and its params name the text of current_item; a CodedText as current_item brings its own.
        Without current_item the code's English text is used."""
        if code and not current_item:
            current_item = messages.coded_text(code, **params)
        found = messages.coded(current_item)
        if found is not None and not code:
            code, params = found.code, found.params
        with self._progress_lock:
            self.processed_count = processed
            self.total_count = total
            if total > 0:
                self.progress = round(min(100.0, max(0.0, (processed / total) * 100.0)), 1)
            else:
                self.progress = 0.0
            if current_item:
                self.current_item = str(current_item)
                self.current_code = code
                self.current_params = dict(params) if code and params else None

    def add_error(self, error_msg: str = "", code: Optional[str] = None, **params):
        if code and not error_msg:
            error_msg = messages.coded_text(code, **params)
        found = messages.coded(error_msg)
        if found is not None and not code:
            code, params = found.code, found.params
        with self._progress_lock:
            self.error_count += 1
            if len(self.errors) < 50:
                self.errors.append(str(error_msg))
                self.error_codes.append({"code": code, "params": dict(params)} if code else None)

    def to_dict(self) -> Dict[str, Any]:
        with self._progress_lock:
            return self._to_dict_locked()

    def _to_dict_locked(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "type": self.type.value if hasattr(self.type, "value") else str(self.type),
            "title": self.title,
            "payload": self.payload,
            "model_id": self.model_id,
            "status": self.status.value if hasattr(self.status, "value") else str(self.status),
            "progress": self.progress,
            "current_item": self.current_item,
            "current_code": self.current_code,
            "current_params": self.current_params,
            "processed_count": self.processed_count,
            "total_count": self.total_count,
            "error_count": self.error_count,
            "errors": list(self.errors),
            "error_codes": list(self.error_codes),
            "created_at": self.created_at,
            "started_at": self.started_at,
            "completed_at": self.completed_at,
            "duration": (
                round((self.completed_at or time.time()) - self.started_at, 1)
                if self.started_at
                else 0
            ),
            "is_paused": self.is_paused(),
            "cancel_requested": self.cancel_requested
        }

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "Task":
        task_type_str = d.get("type", "INDEX_FOLDERS")
        try:
            task_type = TaskType(task_type_str)
        except ValueError:
            raise UnknownTaskTypeError(f"Unknown task type: {task_type_str!r}")

        task = cls(
            task_type=task_type,
            payload=d.get("payload", {}),
            title=d.get("title", ""),
            task_id=d.get("id"),
            model_id=d.get("model_id")
        )
        status_str = d.get("status", "queued")
        try:
            task.status = TaskStatus(status_str)
        except Exception:
            task.status = TaskStatus.QUEUED

        task.progress = float(d.get("progress", 0.0))
        task.current_item = str(d.get("current_item", ""))
        task.current_code = d.get("current_code")
        task.current_params = d.get("current_params")
        task.processed_count = int(d.get("processed_count", 0))
        task.total_count = int(d.get("total_count", 0))
        task.error_count = int(d.get("error_count", 0))
        task.errors = list(d.get("errors", []))
        codes = list(d.get("error_codes") or [])  # a queue saved by an older version has none
        task.error_codes = (codes + [None] * len(task.errors))[:len(task.errors)]
        task.created_at = float(d.get("created_at", time.time()))
        task.started_at = d.get("started_at")
        task.completed_at = d.get("completed_at")
        task.cancel_requested = bool(d.get("cancel_requested", False))

        if d.get("is_paused", False) or task.status == TaskStatus.PAUSED:
            task.pause()
        else:
            task.resume()

        return task


class TaskQueueManager:
    def __init__(self, indexer=None, persistence_path: Optional[str] = None):
        self.indexer = indexer
        if persistence_path is not None:
            self.persistence_path = persistence_path
        else:
            data_dir = str(paths.DATA_DIR)
            os.makedirs(data_dir, exist_ok=True)
            self.persistence_path = os.path.join(data_dir, "task_queue.json")

        self.lock = threading.RLock()
        self.worker_state: WorkerState = WorkerState.RUNNING
        self.active_task: Optional[Task] = None
        self.pending_queue: List[Task] = []
        self.history: List[Task] = []
        self.max_history: int = 50

        self.current_model_id: Optional[str] = None
        self.model_mismatch_warning: Optional[Dict[str, Any]] = None

        self._stop_event = threading.Event()
        self._wake_event = threading.Event()
        self._worker_thread: Optional[threading.Thread] = None

    def start(self):
        with self.lock:
            if self._worker_thread is None or not self._worker_thread.is_alive():
                self._stop_event.clear()
                self._worker_thread = threading.Thread(
                    target=self._worker_loop,
                    name="TaskQueueWorkerThread",
                    daemon=True
                )
                self._worker_thread.start()
                print("[TaskQueue] Background worker thread started.")

    def stop(self):
        with self.lock:
            self._stop_event.set()
            self._wake_event.set()
        if self._worker_thread and self._worker_thread.is_alive():
            self._worker_thread.join(timeout=2.0)
            print("[TaskQueue] Background worker thread stopped.")

    def _is_model_loaded(self) -> bool:
        if self.indexer and hasattr(self.indexer, "model_manager"):
            mm = self.indexer.model_manager
            if hasattr(mm, "model"):
                return mm.model is not None
            return bool(getattr(mm, "current_model_id", None) or getattr(mm, "active_model", None))
        return bool(self.current_model_id)

    def _get_active_model_id(self) -> Optional[str]:
        if self.indexer and hasattr(self.indexer, "model_manager"):
            mm = self.indexer.model_manager
            if hasattr(mm, "model") and mm.model is None:
                return None
            return getattr(mm, "current_model_id", None) or getattr(mm, "active_model", None)
        return self.current_model_id

    def _check_model_mismatch(self):
        """Checks if pending tasks that need a model expect one different from the active model."""
        active_m = self._get_active_model_id()
        is_ready = self._is_model_loaded()
        model_tasks = [task for task in self.pending_queue if task.type in MODEL_DEPENDENT_TASK_TYPES]

        if not active_m or not is_ready:
            # If no model is currently active/loaded, warn if tasks that need one exist
            if model_tasks:
                queued_m = model_tasks[0].model_id or "unknown"
                self.model_mismatch_warning = {
                    "is_mismatch": True,
                    "queued_model": queued_m,
                    "active_model": None,
                    "mismatched_count": len(model_tasks),
                    "reason": "no_model_loaded"
                }
            else:
                self.model_mismatch_warning = None
            return

        mismatches = []
        for task in model_tasks:
            if task.model_id and task.model_id != active_m:
                mismatches.append({
                    "task_id": task.id,
                    "title": task.title,
                    "task_model": task.model_id,
                    "active_model": active_m
                })

        if mismatches:
            self.model_mismatch_warning = {
                "is_mismatch": True,
                "queued_model": mismatches[0]["task_model"],
                "active_model": active_m,
                "mismatched_count": len(mismatches),
                "reason": "model_difference"
            }
        else:
            self.model_mismatch_warning = None

    def save_to_disk(self):
        if not self.persistence_path:
            return
        with self.lock:
            try:
                os.makedirs(os.path.dirname(os.path.abspath(self.persistence_path)), exist_ok=True)
                snapshot = {
                    "version": 1,
                    "worker_state": self.worker_state.value if hasattr(self.worker_state, "value") else str(self.worker_state),
                    "active_model_at_save": self._get_active_model_id(),
                    "active_task": self.active_task.to_dict() if self.active_task else None,
                    "pending_tasks": [t.to_dict() for t in self.pending_queue],
                    "history": [t.to_dict() for t in self.history[:self.max_history]]
                }
                tmp_path = f"{self.persistence_path}.tmp"
                with open(tmp_path, "w", encoding="utf-8") as f:
                    json.dump(snapshot, f, indent=2, ensure_ascii=False)
                os.replace(tmp_path, self.persistence_path)
            except Exception as e:
                print(f"[TaskQueue] Failed to save queue to {self.persistence_path}: {e}")

    @staticmethod
    def _task_from_persisted(d: Dict[str, Any]) -> Optional[Task]:
        """Rebuild one persisted task, or None (with a warning) if its type is no longer known."""
        try:
            return Task.from_dict(d)
        except UnknownTaskTypeError as e:
            print(f"[TaskQueue] Skipping persisted task {d.get('id')}: {e}")
            return None

    def load_from_disk(self, current_active_model: Optional[str] = None):
        """Hydrate queue state from disk with crash recovery and model mismatch checks."""
        if current_active_model is not None:
            self.current_model_id = current_active_model
        elif self.indexer and hasattr(self.indexer, "model_manager"):
            mm = self.indexer.model_manager
            self.current_model_id = getattr(mm, "current_model_id", None) or getattr(mm, "active_model", None)

        target_path = self.persistence_path
        legacy_path = None
        if not target_path or not os.path.exists(target_path):
            legacy_path = os.path.join(str(paths.CACHE_DIR), "task_queue.json")
            if os.path.exists(legacy_path):
                target_path = legacy_path
            else:
                return

        with self.lock:
            try:
                with open(target_path, "r", encoding="utf-8") as f:
                    data = json.load(f)

                saved_worker_state = data.get("worker_state", "running")
                raw_active_task = data.get("active_task")
                raw_pending = data.get("pending_tasks", [])
                raw_history = data.get("history", [])

                self.history = [
                    t for t in (self._task_from_persisted(d) for d in raw_history[:self.max_history]) if t
                ]
                self.pending_queue = [
                    t for t in (self._task_from_persisted(d) for d in raw_pending) if t
                ]

                interrupted_task = None
                if raw_active_task:
                    t = self._task_from_persisted(raw_active_task)
                    if t and t.type in BACKGROUND_TASK_TYPES and t.status == TaskStatus.RUNNING and not t.is_paused():
                        # Nobody started it, it runs for hours and goes on where it stopped: no reason to pause
                        # the queue. The check after the start queues it again
                        print(f"[TaskQueue] '{t.title}' goes on after the start.")
                    elif t and t.status in (TaskStatus.RUNNING, TaskStatus.PAUSED, TaskStatus.QUEUED):
                        t.status = TaskStatus.QUEUED
                        interrupted_task = t

                # Also reset any task in pending queue that was marked RUNNING
                for idx, task in enumerate(self.pending_queue):
                    if task.status == TaskStatus.RUNNING:
                        task.status = TaskStatus.QUEUED
                        if not interrupted_task and idx == 0:
                            interrupted_task = task

                if replica.is_read_only():
                    # A read-only copy never indexes: tasks saved before the folder became one are dropped
                    blocked = [t for t in self.pending_queue + ([interrupted_task] if interrupted_task else [])
                               if t.type.value in replica.BLOCKED_TASK_TYPES]
                    if blocked:
                        self.pending_queue = [t for t in self.pending_queue if t not in blocked]
                        if interrupted_task in blocked:
                            interrupted_task = None
                        print(f"[TaskQueue] Dropped {len(blocked)} task(s): this library is a read-only copy.")

                if interrupted_task:
                    # Place interrupted task as #1 in the queue (index 0)
                    existing_ids = [t.id for t in self.pending_queue]
                    if interrupted_task.id not in existing_ids:
                        self.pending_queue.insert(0, interrupted_task)
                    # The Startup Safety Rule: Pause global queue when recovering interrupted tasks
                    self.worker_state = WorkerState.PAUSED
                    print(f"[TaskQueue] Recovered interrupted task '{interrupted_task.title}' to queue position #1. Worker set to PAUSED.")
                elif saved_worker_state == "paused":
                    self.worker_state = WorkerState.PAUSED
                else:
                    self.worker_state = WorkerState.RUNNING

                self._check_model_mismatch()
                self.save_to_disk()
                if target_path == legacy_path:
                    try:
                        os.remove(legacy_path)
                    except Exception:
                        pass
                print(f"[TaskQueue] Successfully loaded persistent queue: {len(self.pending_queue)} pending, {len(self.history)} history.")
            except Exception as e:
                print(f"[TaskQueue] Failed to load queue from {self.persistence_path}: {e}")

    def enqueue(
        self,
        task_type: TaskType,
        payload: Dict[str, Any],
        title: str = "",
        priority: str = "bottom",
        model_id: Optional[str] = None
    ) -> Task:
        replica.check_task_type(task_type)
        assigned_model = (model_id or self._get_active_model_id()) if task_type in MODEL_DEPENDENT_TASK_TYPES else None
        task = Task(task_type=task_type, payload=payload, title=title, model_id=assigned_model)
        with self.lock:
            if priority == "top":
                self.pending_queue.insert(0, task)
            else:
                self.pending_queue.append(task)
                if task_type in BACKGROUND_TASK_TYPES:
                    self._order_background()
            self._check_model_mismatch()
            self.save_to_disk()
            self._wake_event.set()
        return task

    def _order_background(self):
        """Among themselves the waiting background tasks run in the order of _BACKGROUND_ORDER; every other task
        keeps its place."""
        slots = [i for i, task in enumerate(self.pending_queue) if task.type in BACKGROUND_TASK_TYPES]
        ordered = sorted((self.pending_queue[i] for i in slots), key=lambda t: _BACKGROUND_ORDER.index(t.type))
        for i, task in zip(slots, ordered):
            self.pending_queue[i] = task

    def _background_last(self):
        """Moves the waiting background tasks behind every other one, in their order."""
        self.pending_queue.sort(key=lambda t: (_BACKGROUND_ORDER.index(t.type) + 1
                                               if t.type in BACKGROUND_TASK_TYPES else 0))

    def enqueue_unique(
        self,
        task_type: TaskType,
        payload: Dict[str, Any],
        title: str = "",
        priority: str = "bottom"
    ) -> "tuple[Task, bool]":
        """Enqueue a task unless one of the same type is already pending. Returns (task, created); when not
        created, the task is the pending one. A running task does not count: what it had already read when
        the request came may be out of date, so the request queues one follow-up."""
        with self.lock:
            for task in self.pending_queue:
                if task.type == task_type:
                    return task, False
            return self.enqueue(task_type, payload, title=title, priority=priority), True

    def is_folder_in_queue(self, folder_path: str) -> Optional[Dict[str, Any]]:
        """Check if a folder path is already in active task or pending queue."""
        normalized = path_keys.fold(os.path.abspath(os.path.normpath(folder_path)))
        with self.lock:
            if self.active_task and self.active_task.status in (TaskStatus.RUNNING, TaskStatus.PAUSED):
                active_paths = [
                    path_keys.fold(os.path.abspath(os.path.normpath(p)))
                    for p in self.active_task.payload.get("folder_paths", [])
                ]
                if self.active_task.payload.get("folder_path"):
                    active_paths.append(
                        path_keys.fold(os.path.abspath(os.path.normpath(self.active_task.payload["folder_path"])))
                    )
                if normalized in active_paths:
                    return {
                        "is_active": True,
                        "task_id": self.active_task.id,
                        "title": self.active_task.title
                    }

            for idx, task in enumerate(self.pending_queue):
                task_paths = [
                    path_keys.fold(os.path.abspath(os.path.normpath(p)))
                    for p in task.payload.get("folder_paths", [])
                ]
                if task.payload.get("folder_path"):
                    task_paths.append(
                        path_keys.fold(os.path.abspath(os.path.normpath(task.payload["folder_path"])))
                    )
                if normalized in task_paths:
                    return {
                        "is_active": False,
                        "position": idx + 1,
                        "task_id": task.id,
                        "title": task.title
                    }
        return None

    def cancel_task(self, task_id: str) -> bool:
        with self.lock:
            # Check active task
            if self.active_task and self.active_task.id == task_id:
                self.active_task.cancel_requested = True
                self.active_task.status = TaskStatus.CANCELLED
                self.active_task.resume()  # unpause so it exits loop quickly
                if self.indexer:
                    self.indexer.cancel_indexing()
                self.save_to_disk()
                return True

            # Check pending queue
            for i, task in enumerate(self.pending_queue):
                if task.id == task_id:
                    task.status = TaskStatus.CANCELLED
                    task.completed_at = time.time()
                    self.pending_queue.pop(i)
                    self._add_to_history(task)
                    self._check_model_mismatch()
                    self.save_to_disk()
                    return True
        return False

    def pause_task(self, task_id: str) -> bool:
        with self.lock:
            if self.active_task and self.active_task.id == task_id:
                self.active_task.pause()
                self.save_to_disk()
                return True
        return False

    def resume_task(self, task_id: str) -> bool:
        with self.lock:
            if self.active_task and self.active_task.id == task_id:
                self.active_task.resume()
                self.save_to_disk()
                return True
        return False

    def control_worker(self, action: str, adopt_model: bool = False) -> Dict[str, Any]:
        with self.lock:
            active_m = self._get_active_model_id()
            is_ready = self._is_model_loaded()

            if action in ("start", "resume", "adopt_active_model"):
                # Only the task that would run next decides: tasks that need no model (a media details scan,
                # a cache clear) run without one, and the worker pauses by itself when it reaches one that does
                next_task = self.active_task or (self.pending_queue[0] if self.pending_queue else None)
                next_needs_model = next_task is not None and next_task.type in MODEL_DEPENDENT_TASK_TYPES

                if next_needs_model and not is_ready:
                    self.worker_state = WorkerState.PAUSED
                    self._check_model_mismatch()
                    self.save_to_disk()
                    return {
                        "success": False,
                        "worker_state": self.worker_state.value,
                        "active_task_id": self.active_task.id if self.active_task else None,
                        "error": messages.coded_text("queue_no_model"),
                        "model_mismatch": self.model_mismatch_warning
                    }

                if (adopt_model or action == "adopt_active_model") and active_m:
                    self.retarget_tasks_to_model(active_m)
                self.worker_state = WorkerState.RUNNING
                if self.active_task:
                    self.active_task.resume()
                self._wake_event.set()
            elif action == "pause_immediate":
                self.worker_state = WorkerState.PAUSED
                if self.active_task:
                    self.active_task.pause()
            elif action == "pause_after_current":
                if self.active_task and self.active_task.status == TaskStatus.RUNNING:
                    self.worker_state = WorkerState.STOPPING_AFTER_CURRENT
                else:
                    self.worker_state = WorkerState.PAUSED

            self._check_model_mismatch()
            self.save_to_disk()
            return {
                "success": True,
                "worker_state": self.worker_state.value,
                "active_task_id": self.active_task.id if self.active_task else None,
                "model_mismatch": self.model_mismatch_warning
            }

    def retarget_tasks_to_model(self, new_model_id: str):
        """Retarget all pending tasks to the newly selected/active model."""
        with self.lock:
            self.current_model_id = new_model_id
            for task in self.pending_queue:
                if task.type in MODEL_DEPENDENT_TASK_TYPES:
                    task.model_id = new_model_id
            if self.active_task and self.active_task.type in MODEL_DEPENDENT_TASK_TYPES:
                self.active_task.model_id = new_model_id
            self._check_model_mismatch()
            self.save_to_disk()

    def move_task(self, task_id: str, direction: str) -> bool:
        with self.lock:
            idx = -1
            for i, task in enumerate(self.pending_queue):
                if task.id == task_id:
                    idx = i
                    break
            if idx == -1:
                return False

            task = self.pending_queue.pop(idx)
            if direction == "top":
                self.pending_queue.insert(0, task)
            elif direction == "bottom":
                self.pending_queue.append(task)
            elif direction == "up":
                new_idx = max(0, idx - 1)
                self.pending_queue.insert(new_idx, task)
            elif direction == "down":
                new_idx = min(len(self.pending_queue), idx + 1)
                self.pending_queue.insert(new_idx, task)
            else:
                self.pending_queue.insert(idx, task)
                return False
            self.save_to_disk()
            return True

    def reorder_tasks(self, task_ids: List[str]) -> bool:
        with self.lock:
            id_to_task = {task.id: task for task in self.pending_queue}
            new_queue = []
            for tid in task_ids:
                if tid in id_to_task:
                    new_queue.append(id_to_task.pop(tid))
            # Append any tasks that were not in the provided list
            for remaining_task in id_to_task.values():
                new_queue.append(remaining_task)
            self.pending_queue = new_queue
            self.save_to_disk()
            return True

    def history_task(self, task_id: str):
        """(type, copy of payload) of a finished task, or None. Used to check a retry before it runs."""
        with self.lock:
            for task in self.history:
                if task.id == task_id:
                    return task.type, dict(task.payload)
        return None

    def retry_task(self, task_id: str) -> Optional[Task]:
        with self.lock:
            target = None
            for task in self.history:
                if task.id == task_id:
                    target = task
                    break
            if not target:
                return None
            replica.check_task_type(target.type)

            new_task = Task(
                task_type=target.type,
                payload=dict(target.payload),
                title=target.title,
                model_id=self._get_active_model_id() if target.type in MODEL_DEPENDENT_TASK_TYPES else None
            )
            self.pending_queue.append(new_task)
            if new_task.type in BACKGROUND_TASK_TYPES:
                self._order_background()
            self._check_model_mismatch()
            self.save_to_disk()
            self._wake_event.set()
            return new_task

    def clear_history(self) -> int:
        with self.lock:
            count = len(self.history)
            self.history.clear()
            self.save_to_disk()
            return count

    def _add_to_history(self, task: Task):
        self.history.insert(0, task)
        if len(self.history) > self.max_history:
            self.history.pop()

    def get_snapshot(self) -> Dict[str, Any]:
        with self.lock:
            self._check_model_mismatch()
            active_m = self._get_active_model_id()
            return {
                "worker_state": self.worker_state.value,
                "active_task": self.active_task.to_dict() if self.active_task else None,
                "pending_tasks": [t.to_dict() for t in self.pending_queue],
                "history": [t.to_dict() for t in self.history],
                "pending_count": len(self.pending_queue),
                "history_count": len(self.history),
                "model_mismatch": self.model_mismatch_warning,
                "active_model": active_m
            }

    def _worker_loop(self):
        while not self._stop_event.is_set():
            task_to_run = None
            with self.lock:
                if self.worker_state != WorkerState.PAUSED and self.active_task is None:
                    if self.pending_queue:
                        next_task = self.pending_queue[0]
                        requires_model = next_task.type in MODEL_DEPENDENT_TASK_TYPES
                        if requires_model and not self._is_model_loaded():
                            print(f"[TaskQueue] Cannot run task {next_task.id}: No AI model loaded in memory. Pausing worker.")
                            self.worker_state = WorkerState.PAUSED
                            self._check_model_mismatch()
                            self.save_to_disk()
                        else:
                            task_to_run = self.pending_queue.pop(0)
                            self.active_task = task_to_run
                            task_to_run.status = TaskStatus.RUNNING
                            task_to_run.started_at = time.time()
                            task_to_run.started_no = next(_order)
                            task_to_run.resume()
                            self.save_to_disk()

            if task_to_run:
                self._execute_task(task_to_run)
                if self._put_back(task_to_run):
                    continue
                with self.lock:
                    task_to_run.completed_at = time.time()
                    if task_to_run.cancel_requested:
                        task_to_run.status = TaskStatus.CANCELLED
                    elif task_to_run.error_count > 0 and task_to_run.processed_count == 0:
                        task_to_run.status = TaskStatus.FAILED
                    else:
                        task_to_run.status = TaskStatus.COMPLETED

                    self._add_to_history(task_to_run)
                    self.active_task = None
                    # One that ended before it could make way: the other background task must not overtake
                    if task_to_run.type in BACKGROUND_TASK_TYPES and self._newer_other(task_to_run) is not None:
                        self._background_last()

                    if self.worker_state == WorkerState.STOPPING_AFTER_CURRENT:
                        self.worker_state = WorkerState.PAUSED

                    self._check_model_mismatch()
                    self.save_to_disk()
                self._request_warmup()
                self._queue_character_tagging(task_to_run)
                self._queue_face_finding(task_to_run)
            else:
                self._wake_event.wait(timeout=0.5)
                self._wake_event.clear()

    def _newer_other(self, task: Task) -> Optional[Task]:
        """The first waiting task that is not a background one, when it was queued after `task` started."""
        waiting = next((t for t in self.pending_queue if t.type not in BACKGROUND_TASK_TYPES), None)
        if waiting is None or waiting.created_no <= (task.started_no or 0):
            return None
        return waiting

    def _others_wait(self, task: Task) -> bool:
        """Whether a running background task should make way: another kind of task was queued after it started (an
        order the user chose before that stays) and could run now."""
        with self.lock:
            if self.worker_state in (WorkerState.PAUSED, WorkerState.STOPPING_AFTER_CURRENT):
                return False
            waiting = self._newer_other(task)
            if waiting is None:
                return False
            return waiting.type not in MODEL_DEPENDENT_TASK_TYPES or self._is_model_loaded()

    def _put_back(self, task: Task) -> bool:
        """A task that made way (Task.yielded) goes to the end of the queue, without an entry in the history."""
        with self.lock:
            if not task.yielded or task.cancel_requested or task.error_count:
                return False
            task.yielded = False
            task.status = TaskStatus.QUEUED
            task.started_at = None
            task.started_no = None
            if not any(t.type == task.type for t in self.pending_queue):
                self.pending_queue.append(task)
            self._background_last()
            self.active_task = None
            if self.worker_state == WorkerState.STOPPING_AFTER_CURRENT:
                self.worker_state = WorkerState.PAUSED
            self.save_to_disk()
            return True

    def queue_character_tagging(self) -> bool:
        """Queues one TAG_CHARACTERS task when the anime character search is ready and the active collection has
        records without a description whose files are there. Never raises, never holds the queue's lock while it
        reads the index. True when a task was queued. Called after an indexing task, after the start and after a
        model switch."""
        try:
            return self._queue_if_work(getattr(self.indexer, "characters", None), TaskType.TAG_CHARACTERS)
        except Exception as e:
            print(f"[Characters] Could not queue the search for characters: {e}")
            return False

    def queue_face_finding(self) -> bool:
        """The same for one FIND_FACES task (People in photos): when the feature is ready and the active collection
        has photos that were not scanned. Called at the same moments, after queue_character_tagging."""
        try:
            return self._queue_if_work(getattr(self.indexer, "people", None), TaskType.FIND_FACES)
        except Exception as e:
            print(f"[Faces] Could not queue the search for faces: {type(e).__name__}")
            return False

    def _queue_if_work(self, service, task_type: TaskType) -> bool:
        if service is None or not service.ready:
            return False
        collection = getattr(self.indexer, "collection", None)
        if collection is None or not service.has_work(collection):
            return False
        return self.enqueue_unique(task_type, {})[1]

    def _queue_character_tagging(self, task: Task):
        """After a finished (not cancelled) indexing task: the new pictures need descriptions. Outside the lock."""
        if task.type in INDEXING_TASK_TYPES and task.status == TaskStatus.COMPLETED:
            self.queue_character_tagging()

    def _queue_face_finding(self, task: Task):
        """After a finished (not cancelled) indexing task: the new photos may show faces. Outside the lock."""
        if task.type in INDEXING_TASK_TYPES and task.status == TaskStatus.COMPLETED:
            self.queue_face_finding()

    def _request_warmup(self):
        # A finished task may have changed the index or the media details: reload the caches in the background
        request = getattr(self.indexer, "request_warmup", None)
        if request is None:
            return
        try:
            request()
        except Exception as e:
            print(f"[TaskQueue] Could not request a cache warm-up: {e}")

    def _execute_task(self, task: Task):
        if not self.indexer:
            task.add_error(messages.coded_text("engine_not_initialized"))
            return

        try:
            print(f"[TaskQueue] Starting task {task.id} ({task.type.value}): '{task.title}'")
            # A cancel from an earlier run must not abort this one (not every task type resets it itself)
            self.indexer.cancel_requested = False
            if task.type == TaskType.INDEX_FOLDERS:
                folder_paths = task.payload.get("folder_paths", [])
                self.indexer.batch_index_folders(folder_paths, task_context=task)
            elif task.type == TaskType.REINDEX_FOLDER:
                folder_path = task.payload.get("folder_path", "")
                self.indexer.reindex_directory(folder_path, task_context=task)
            elif task.type == TaskType.BATCH_REINDEX:
                folder_paths = task.payload.get("folder_paths", [])
                self.indexer.batch_reindex_folders(folder_paths, task_context=task)
            elif task.type == TaskType.REBUILD_VIDEO_THUMBNAILS:
                self.indexer.regenerate_video_thumbnails(task_context=task)
            elif task.type == TaskType.SCAN_MEDIA_INFO:
                self.indexer.scan_media_info(task_context=task)
            elif task.type == TaskType.EXPORT_INDEX:
                index_export.run_export_task(self.indexer, task)
            elif task.type == TaskType.TAG_CHARACTERS:
                task.should_yield = lambda: self._others_wait(task)
                self.indexer.tag_characters(task_context=task)
            elif task.type == TaskType.FIND_FACES:
                task.should_yield = lambda: self._others_wait(task)
                self.indexer.find_faces(task_context=task)
            elif task.type == TaskType.CLEAR_CACHE:
                target = task.payload.get("target", "all")
                cache_store.safe_clear_cache(target=target)
                code = f"cache_cleared_{target}"
                task.update_progress(1, 1, messages.coded_text(code) if code in messages.PROGRESS
                                     else f"Cleared {target} cache")
            else:
                task.add_error(messages.coded_text("unsupported_task", type=task.type.value))
        except Exception as e:
            print(f"[TaskQueue] Task {task.id} execution error: {e}")
            task.add_error(messages.text_of(e))
