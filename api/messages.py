"""The backend's own texts that a user of the window can meet, each with a code.

The window translates them by that code (app/src/i18n/locales/<language>/backend.json) and shows the English text
when it doesn't know the code. The English here is what the API answers, so tests and older clients read the same.
Every code needs a key in both languages (app/src/utils/backendText.test.js reads this file, so keep the four
dictionaries as plain literals). Params reach network clients: only what the text itself says.

A text travels in one of two ways: CodedError for an HTTP answer, and CodedText, a str that remembers its code, for
everything that stores or passes a text around (task progress and errors, download errors, exceptions)."""
from fastapi import HTTPException
from fastapi.responses import JSONResponse

# Refusals and failures of requests
ERRORS = {
    "server_error": "Something went wrong on the server.",
    "not_signed_in": "Not signed in",
    "sign_in_unavailable": "Signing in isn't available here.",
    "too_many_attempts": "Too many attempts. Wait a moment and try again.",
    # The network server's gate (network_gate.py)
    "sign_in_first": "Sign in first.",
    "owner_only": "Only the owner can do this.",
    "not_allowed": "The owner hasn't allowed this.",
    "not_over_network": "This isn't available over the network.",
    "request_too_large": "The request is too large.",
    "server_busy": "The server is busy. Try again in a moment.",
    "folder_not_absolute": "The folder path must be absolute.",
    "outside_library": "This folder is outside the library folders set on the server.",
    "folder_not_found": "Folder not found.",
    "folder_not_accessible": "Folder does not exist or is not accessible.",
    "outside_index": "Path is not inside an indexed folder",
    "invalid_directory": "Invalid directory path.",
    "no_valid_directories": "No valid directory paths provided.",
    "place_names_not_allowed": "The owner hasn't allowed place names for this account.",
    "people_not_allowed": "The owner hasn't allowed people in photos for this account.",
    # Models
    "model_delete_during_task": "Cannot delete model while an indexing or rebuild task is in progress.",
    "model_delete_during_download": "Cannot delete model while a download is in progress.",
    "model_folder_missing": "Model folder not found locally.",
    "model_delete_failed": "Failed to delete model: {error}",
    "model_switch_during_task": "Cannot switch models while an indexing or rebuild task is in progress. "
                                "Please cancel the current task before switching.",
    "model_switch_during_indexing": "Cannot switch models while indexing or rebuilding is in progress.",
    "model_load_failed": "Model not found locally: {error}",
    "model_unload_during_task": "Cannot unload or eject model while an indexing task is in progress.",
    "model_unload_failed": "Failed to unload model: {error}",
    "model_not_loaded": "Model not loaded. Please select and download a model first.",
    "model_changed_during_search": "The active model changed during the search. Please search again.",
    "model_changed_preparing": "The active model changed while images were being prepared. Please retry.",
    "gpu_out_of_memory": "The GPU ran out of memory on a single image: {error}",
    "no_video_frames": "No decodable frames were found in the video.",
    # Performance settings
    "not_directml": "The graphics card can only be chosen with the DirectML engine.",
    "cpu_runtime": "This AI engine runs on the processor. The NVIDIA engine can be chosen in Settings -> AI engine.",
    "gpu_unusable": "The GPU can't be used ({reason}): {detail}",
    "gpu_reload_failed": "Failed to reload model on {device}: {error}",
    "gpu_precision_failed": "Failed to reload model for precision {mode}: {error}",
    "gpu_adapter_failed": "Failed to reload the model on {card}: {error}",
    # Search
    "search_expired": "This search has expired. Please search again.",
    "search_model_changed": "The active model changed. Please search again.",
    "upload_too_large": "Upload too large (max 50 MB)",
    "picture_not_indexed": "This picture is not in the index.",
    # The task queue
    "task_not_from_network": "This task can't be queued from the network.",
    "not_a_folder": "Not a folder: {path}",
    "queue_no_model": "No AI model loaded in memory. Please select and download/activate a model in Settings first.",
    "worker_start_failed": "Failed to start worker.",
    "task_cancel_failed": "Task not found or could not be cancelled.",
    "task_pause_failed": "Task is not active or could not be paused.",
    "task_resume_failed": "Task is not active or could not be resumed.",
    "task_move_failed": "Failed to move task.",
    "history_task_not_found": "Historical task not found.",
    # Anime characters and People in photos
    "changed": "That has been changed again since, so it can't be undone.",
    "picture_lacks_character": "That picture does not show this character.",
    "characters_failed": "Something went wrong with the anime characters.",
    "characters_tagging_running": "VBLIS is looking for anime characters in the pictures right now. Cancel that first.",
    "characters_still_tagging": "VBLIS is still looking for anime characters in your pictures. Try again in a moment.",
    "characters_downloading": "The character files are being downloaded. Cancel the download first.",
    "characters_download_stopping": "The download of the character files has not stopped yet. Try again in a moment.",
    "characters_delete_failed": "Could not delete the character files in {target}: {error}",
    "people_failed": "Something went wrong with People in photos.",
    "faces_scan_running": "VBLIS is finding faces right now. Cancel that first.",
    "faces_still_scanning": "VBLIS is still looking for faces in your photos. Try again in a moment.",
    "faces_deleting": "The face data is being deleted already.",
    "faces_downloading": "The face models are being downloaded. Cancel the download first.",
    "faces_download_stopping": "The download of the face models has not stopped yet. Try again in a moment.",
    "faces_models_delete_failed": "Could not delete the face models: {error}",
    "faces_folder_is_link": "The face data folder is a link to another folder, so VBLIS did not delete through it. "
                            "Delete the files in that folder yourself.",
    "faces_folder_in_use": "Some face data could not be deleted because a file is in use. Close other programs that "
                           "may have it open and try again.",
    "faces_model_empty": "{file} is empty",
    "faces_model_damaged": "{file} is damaged: its checksum is wrong",
    "faces_model_unreadable": "A face model could not be read: {error}",
}

# What a running task says it is doing
PROGRESS = {
    "reading_media": "Reading media details...",
    "reading_media_count": "Reading media details ({done}/{total})",
    "finding_media": "Finding media files...",
    "media_up_to_date": "Media details are up to date",
    "no_video_records": "No indexed video records found.",
    "rebuilding_thumbnails": "Starting video thumbnail rebuild...",
    "discovering_media": "Discovering media files...",
    "comparing_index": "Comparing index cache...",
    "indexing_items": "Indexing items...",
    "scanning_folder": "Scanning {folder}...",
    "cleaning_stale": "Cleaning stale entries...",
    "processing_updates": "Processing updated files...",
    "characters_off": "Anime characters are off",
    "characters_up_to_date": "Anime characters are up to date",
    "finding_characters": "Finding anime characters ({done}/{total})",
    "faces_off": "People in photos is off",
    "faces_up_to_date": "Faces are up to date",
    "finding_faces": "Finding faces ({done}/{total})",
    "export_reading": "Reading the index",
    "export_thumbnails": "Copying thumbnails",
    "export_done": "Exported {records} items to {file} ({size})",
    "cache_cleared_all": "Cleared all cache",
    "cache_cleared_images": "Cleared images cache",
    "cache_cleared_videos": "Cleared videos cache",
}

# The errors a task collects. "file_<code>" is the text of ERRORS[<code>] said about one file.
TASK = {
    "engine_not_initialized": "Indexer engine is not initialized.",
    "unsupported_task": "Unsupported task type: {type}",
    "no_active_collection": "No active collection.",
    "directory_not_found": "Directory '{directory}' not found.",
    "media_registry_unavailable": "Media details are unavailable: the media registry file could not be opened "
                                  "(see the log)",
    "index_upgrade_failed": "Index record upgrade failed: {error}",
    "file_no_video_frames": "{file}: No decodable frames were found in the video.",
    "file_model_not_loaded": "{file}: Model not loaded. Please select and download a model first.",
    "file_model_changed_preparing": "{file}: The active model changed while images were being prepared. Please retry.",
    "file_gpu_out_of_memory": "{file}: The GPU ran out of memory on a single image: {error}",
    "characters_files_missing": "The anime character files are missing or cannot be used. Turn the feature on again "
                                "in Settings.",
    "characters_reader_start": "The anime picture reader could not start: {error}",
    "characters_save_failed": "The descriptions of the pictures could not be saved.",
    "characters_reader_failing": "The anime picture reader keeps failing. Stopped; try again after restarting VBLIS.",
    "faces_files_missing": "The face model files are missing or cannot be used. Turn the feature on again in Settings.",
    "faces_stopped": "Finding faces stopped: {error}.",
    "faces_file_unusable": "The file for the found faces cannot be used, so no faces can be stored.",
    "faces_start_failed": "Finding faces could not start: {error}.",
    "faces_save_failed": "The found faces could not be saved.",
    "faces_failing": "Finding faces keeps failing. Stopped; try again after restarting VBLIS.",
    "export_no_path": "Give the full path of the file to write.",
    "export_is_folder": "{path} is a folder; give a file name.",
    "export_is_folder_other": "{path} is a folder; give another file name.",
    "export_folder_missing": "The folder {folder} doesn't exist.",
    "export_no_index": "There is no index for {model}.",
    "export_index_empty": "The index for {model} is empty.",
    "export_no_embeddings": "The index for {model} has no embeddings.",
    "export_dimensions": "Record {record} has {got} dimensions, not {dimensions}.",
    "export_no_model": "No model was given.",
}

# Why a download did not finish
DOWNLOAD = {
    "download_cancelled": "Download cancelled by user",
    "download_no_pin": "No pinned download is defined for model {model}.",
    "download_retries": "Failed downloading {file} after {retries} retries: {error}",
    "download_checksum": "{file} downloaded from {source} does not match the expected checksum, even after downloading "
                         "it twice. The download source may be serving a different file.",
}

TEXTS = {**ERRORS, **PROGRESS, **TASK, **DOWNLOAD}


def render(code, /, **params) -> str:
    return TEXTS[code].format(**params)


class CodedText(str):
    """One of the texts above, or a text made of one: a plain str that also has `.code` and `.params`."""

    def __new__(cls, text, code, params=None):
        value = super().__new__(cls, text)
        value.code = code
        value.params = dict(params or {})
        return value


def coded_text(code, /, **params) -> CodedText:
    return CodedText(render(code, **params), code, params)


class CodedError(HTTPException):
    """An HTTPException whose detail is one of the texts above."""

    def __init__(self, status_code, code, headers=None, **params):
        super().__init__(status_code=status_code, detail=render(code, **params), headers=headers)
        self.code = code
        self.params = params


def coded(value):
    """The CodedText or CodedError that `value` is, or that an exception was raised with; else None."""
    if isinstance(value, (CodedText, CodedError)):
        return value
    if isinstance(value, BaseException) and value.args and isinstance(value.args[0], CodedText):
        return value.args[0]
    return None


def text_of(value) -> str:
    """str(value), still carrying its code when it is one of these texts (str() of an exception drops it)."""
    found = coded(value)
    return found if isinstance(found, CodedText) else str(value)


def code_fields(value, name) -> dict:
    """{name_code, name_params} to put next to a text in an answer; both None for a text without a code."""
    found = coded(value)
    return {f"{name}_code": found.code if found else None,
            f"{name}_params": (found.params or None) if found else None}


def http_error(status_code, value) -> HTTPException:
    """The error to raise for an exception or a text: coded when it is one of these texts, else as it is."""
    found = coded(value)
    if found is None:
        return HTTPException(status_code=status_code, detail=str(value))
    return CodedError(status_code, found.code, **found.params)


def answer(detail, code) -> dict:
    """The body of a route that answers {"detail", "code"} itself. Its code stays; "message_code" names the text
    when that says more than the code does."""
    body = {"detail": str(detail), "code": code}
    found = coded(detail)
    if found is not None:
        if found.code != code:
            body["message_code"] = found.code
        if found.params:
            body["params"] = dict(found.params)
    return body


def file_error(name, error) -> str:
    """"<file name>: <error>", with a code when the error is one of these texts and TASK has it said about a file."""
    text = f"{name}: {error}"
    found = coded(error)
    if found is None or f"file_{found.code}" not in TASK:
        return text
    return CodedText(text, f"file_{found.code}", {**found.params, "file": name})


def text_body(text) -> dict:
    """The body of a refusal made without an exception: {"detail"}, and the code when `text` is one of these texts."""
    found = coded(text)
    return {"detail": str(text), **({"code": found.code} if found else {})}


def body_of(error: CodedError) -> dict:
    body = {"detail": error.detail, "code": error.code}
    if error.params:
        body["params"] = error.params
    return body


def response(error: CodedError) -> JSONResponse:
    return JSONResponse(body_of(error), status_code=error.status_code, headers=error.headers)


async def _coded_error(_request, exc):
    return response(exc)


def install(app) -> None:
    app.add_exception_handler(CodedError, _coded_error)
