"""The ONNX Runtime AI engine: OnnxModelManager, the drop-in for model_manager.ModelManager in the "dml" runtime
variant (AMD, Intel and older NVIDIA GPUs; no torch installed).

* A model is an export made by api/tools/export_onnx.py (onnx_model_list.ONNX_MODEL_PINS): vision.onnx, text.onnx,
  vblis_onnx.json (inputs, logit_scale / logit_bias, naflex grid) and the processor / tokenizer files. It lives in
  paths.ONNX_HUB_DIR, keyed by the id of the ORIGINAL model, so the Chroma collection is shared with the PyTorch
  engine (no re-index after a switch). Development: VBLIS_ONNX_LOCAL_DIR=<folder holding the export folders>.
* The vision tower runs on DirectML when the GPU is wanted and usable, else on the CPU. The text tower always
  runs on the CPU (26-105 ms per query, and it keeps the GPU memory for the images). fp32 only.
* No silent CPU fallback: a DirectML session must really report DmlExecutionProvider. A failure while embedding
  is handled in the open: out of memory halves the batch; device removed / hung / reset rebuilds the session once;
  anything else, or a second failure, moves the vision tower to the CPU for the rest of the process and reports
  the problem (gpu_problem "directml_failed" in GET /settings/gpu).
* Preprocessing is the transformers processor with return_tensors="np" plus, for naflex models, the position
  embeddings resized in numpy (naflex_prep).
"""
import gc
import json
import math
import os
import threading
import time
from pathlib import Path
from typing import Optional

import numpy as np
import onnxruntime as ort
from PIL import Image

import dml_probe
import dxgi_adapters
import fixed_prep
import messages
import naflex_prep
import paths
from engine_types import PreparedImage, TextQuery, ImageQuery  # noqa: F401 (re-exported)
from index_export import collection_name_for
from model_downloader import ModelDownloader
from onnx_model_list import ONNX_MODEL_PINS
from search_scoring import ScoreParams

# Transformers reads HF_HOME when it loads (it is imported by the first load_model, after bootstrap)
if "HF_HOME" not in os.environ:
    os.environ["HF_HOME"] = str(paths.MODELS_DIR)

LOCAL_DIR_ENV = "VBLIS_ONNX_LOCAL_DIR"
META_FILE = "vblis_onnx.json"
META_SCHEMA = 1
DML_PROVIDER = "DmlExecutionProvider"
CPU_PROVIDER = "CPUExecutionProvider"
DEFAULT_BATCH_SIZE = 8
_ANSI_CODEC = "mbcs"  # the Windows ANSI code page, which DirectML's localised messages use
MAX_DETAIL_CHARS = 500
ADAPTER_LIST_SECONDS = 5.0  # GET /settings/gpu is polled: the DXGI list is kept this long (a card can be unplugged)

# HRESULTs and their decimal forms (what a message may carry), lowercase
_OOM_MARKERS = ("e_outofmemory", "8007000e", "-2147024882", "out of memory", "outofmemory")
# 887A0020 (DXGI_ERROR_DRIVER_INTERNAL_ERROR) is a device-removed reason too: seen on the Iris Xe right after an
# out of memory error, when the driver state is corrupt and only a new device (a new session) helps
_DEVICE_LOST_MARKERS = ("887a0005", "887a0006", "887a0007", "887a0020", "-2005270523", "-2005270522",
                        "-2005270521", "-2005270496", "device_removed", "device_hung", "device_reset",
                        "driver_internal_error", "device removed", "device hung", "device reset")
# ONNX Runtime turns DirectML's localised message (GBK on a Chinese Windows) into replacement characters, so only
# the HRESULT survives: name the known ones in English
_HRESULT_TEXT = (
    ("8007000e", "out of GPU memory"),
    ("887a0005", "the GPU was removed"),
    ("887a0006", "the GPU stopped responding"),
    ("887a0007", "the GPU was reset"),
    ("887a0020", "the graphics driver hit an internal error"),
)


class DirectMLUnavailable(RuntimeError):
    """A DirectML session could not be made (including one that silently ran on the CPU)."""


class _GpuOutOfMemory(RuntimeError):
    """The DirectML session ran out of GPU memory; the caller halves the batch."""


def decode_error(exc: BaseException) -> str:
    """The text of an error. DirectML's messages are Windows' localised text and can arrive as a
    UnicodeDecodeError whose bytes are in the ANSI code page (GBK on a Chinese Windows)."""
    if isinstance(exc, UnicodeDecodeError) and isinstance(exc.object, (bytes, bytearray)):
        data = bytes(exc.object)
        try:
            return data.decode(_ANSI_CODEC, errors="replace").strip()
        except LookupError:  # "mbcs" only exists on Windows
            return data.decode("utf-8", errors="replace").strip()
    return str(exc)


def is_out_of_memory(detail: str) -> bool:
    text = detail.lower()
    return any(marker in text for marker in _OOM_MARKERS)


def is_device_lost(detail: str) -> bool:
    text = detail.lower()
    return any(marker in text for marker in _DEVICE_LOST_MARKERS)


def _short(detail: str) -> str:
    detail = " ".join(detail.split())
    lower = detail.lower()
    known = next((text for code, text in _HRESULT_TEXT if code in lower), None)
    if known and not lower.startswith(known):
        detail = f"{known}: {detail}"
    return detail if len(detail) <= MAX_DETAIL_CHARS else detail[:MAX_DETAIL_CHARS] + "..."


# ---------------------------------------------------------------- ONNX Runtime sessions

_no_fallback_class = None


def _no_fallback_session_class():
    """InferenceSession that never falls back to the CPU when the session can't be created. ONNX Runtime's Python
    wrapper otherwise prints an "EP Error" and quietly makes a CPU session, which would look like a working GPU."""
    global _no_fallback_class
    if _no_fallback_class is None:
        class NoFallbackSession(ort.InferenceSession):
            def _create_inference_session(self, *args, **kwargs):
                self._enable_fallback = False
                return super()._create_inference_session(*args, **kwargs)

        _no_fallback_class = NoFallbackSession
    return _no_fallback_class


def _new_session(model, *, dml: bool, device_id: Optional[int] = None):
    """The one place an ONNX Runtime session is made. model: a path or the bytes of a graph."""
    options = ort.SessionOptions()
    if dml:
        # DirectML does not support the memory pattern optimisation or parallel execution
        options.enable_mem_pattern = False
        options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        providers = [(DML_PROVIDER, {"device_id": int(device_id or 0)}), CPU_PROVIDER]
        cls = _no_fallback_session_class()
    else:
        providers = [CPU_PROVIDER]
        cls = ort.InferenceSession
    source = model if isinstance(model, (bytes, bytearray)) else str(model)
    return cls(source, sess_options=options, providers=providers)


def create_dml_session(model, device_id: int):
    """A DirectML session that is really on DirectML. Raises DirectMLUnavailable (or what ONNX Runtime raises)."""
    if DML_PROVIDER not in ort.get_available_providers():
        raise DirectMLUnavailable("This ONNX Runtime has no DirectML support.")
    session = _new_session(model, dml=True, device_id=device_id)
    providers = list(session.get_providers())
    if DML_PROVIDER not in providers:
        raise DirectMLUnavailable(f"The DirectML session started on {providers} instead.")
    session.disable_fallback()  # a failure while running is handled by the engine, not hidden by ONNX Runtime
    return session


class _Tower:
    """One tower's ONNX Runtime session with the lock that lets one thread at a time call run()."""

    def __init__(self, name: str, path: Path, session, provider: str, device_id: Optional[int] = None):
        self.name = name
        self.path = path
        self.session = session
        self.provider = provider  # "dml" or "cpu"
        self.device_id = device_id
        self.lock = threading.Lock()


class _LoadedModel:
    """What `OnnxModelManager.model` holds while a model is loaded."""

    def __init__(self, model_id, folder, meta, vision, text, vision_inputs, text_inputs, score_params,
                 position_cache, resize_params):
        self.model_id = model_id
        self.folder = folder
        self.meta = meta
        self.vision = vision
        self.text = text
        self.vision_inputs = vision_inputs  # [(name, numpy dtype)] the vision graph takes
        self.text_inputs = text_inputs
        self.text_max_length = meta.get("text_max_length")
        self.score_params = score_params
        self.position_cache = position_cache  # naflex_prep.PositionEmbeddingCache, or None (not a naflex model)
        self.resize_params = resize_params    # (patch_size, max_num_patches, resample) for the PIL pre-resize, or None


# ---------------------------------------------------------------- where the exports are

def local_export_dir(model_id: str) -> Optional[Path]:
    """Development: VBLIS_ONNX_LOCAL_DIR holds `<repository name>/` export folders; the one of this model,
    when it is there, is used as it is and nothing is downloaded."""
    base = os.environ.get(LOCAL_DIR_ENV, "").strip()
    pin = ONNX_MODEL_PINS.get(model_id)
    if not base or pin is None:
        return None
    folder = Path(base) / pin.repo.split("/")[-1]
    return folder if (folder / META_FILE).is_file() else None


class _OnnxDownloader(ModelDownloader):
    """The pinned downloader, plus the development override: a model found in VBLIS_ONNX_LOCAL_DIR counts as
    downloaded and is never downloaded."""

    def inspect_model_status(self, model_id: str) -> dict:
        local = local_export_dir(model_id)
        if local is None:
            return super().inspect_model_status(model_id)
        size = float(sum(p.stat().st_size for p in local.iterdir() if p.is_file()))
        return {"downloaded": True, "incomplete": False, "download_total_bytes": size, "download_current_bytes": size}

    def download_model(self, model_id: str):
        if local_export_dir(model_id) is None:
            super().download_model(model_id)


def _read_meta(folder: Path) -> dict:
    meta = json.loads((folder / META_FILE).read_text(encoding="utf-8"))
    if meta.get("schema") != META_SCHEMA:
        raise RuntimeError(f"{folder / META_FILE} has schema {meta.get('schema')!r}; this version reads {META_SCHEMA}.")
    for tower in ("vision", "text"):
        spec = (meta.get("towers") or {}).get(tower) or {}
        if not spec.get("file") or not spec.get("inputs"):
            raise RuntimeError(f"{folder / META_FILE} does not describe the {tower} tower.")
    return meta


def _input_specs(meta: dict, tower: str):
    return [(i["name"], np.dtype(i["dtype"])) for i in meta["towers"][tower]["inputs"]]


def _check_graph_inputs(session, specs, label):
    wanted = {name for name, _ in specs}
    got = {i.name for i in session.get_inputs()}
    if wanted != got:
        raise RuntimeError(f"The {label} graph takes {sorted(got)} but vblis_onnx.json lists {sorted(wanted)}.")


def _load_processor(folder: Path):
    # Imported late: it is slow, and a start without a model never needs it. Its first import prints the advice
    # "PyTorch was not found ...", which is expected here (this engine never uses PyTorch): only that import is quiet.
    quiet = "TRANSFORMERS_NO_ADVISORY_WARNINGS" not in os.environ
    if quiet:
        os.environ["TRANSFORMERS_NO_ADVISORY_WARNINGS"] = "1"
    try:
        from transformers import AutoProcessor
    finally:
        if quiet:
            os.environ.pop("TRANSFORMERS_NO_ADVISORY_WARNINGS", None)
    return AutoProcessor.from_pretrained(str(folder), use_fast=False, local_files_only=True)


def _spatial_shape(inputs) -> Optional[tuple]:
    try:
        return tuple(int(v) for v in np.asarray(inputs["spatial_shapes"])[0].tolist())
    except Exception:
        return None


def _l2(features) -> np.ndarray:
    features = np.asarray(features, dtype=np.float32)
    return features / np.linalg.norm(features, axis=-1, keepdims=True)


class OnnxModelManager:
    def __init__(self, hub_path=None):
        self.current_model_id = None
        self.processor = None
        self.model = None

        env_use_gpu = os.getenv("USE_GPU", "True").lower() == "true"
        try:
            self.batch_size = max(0, int(os.getenv("BATCH_SIZE", "0")))
        except ValueError:
            self.batch_size = 0  # Auto
        # Stored and shown, but this engine runs fp32 whatever it says
        self.precision_mode = os.getenv("PRECISION_MODE", "auto").lower()

        self.downloader = _OnnxDownloader(Path(hub_path) if hub_path is not None else paths.ONNX_HUB_DIR,
                                          pins=ONNX_MODEL_PINS, legacy_status=False)

        self.is_loading_model = False
        self.oom_triggered = False
        self.oom_triggered_count = 0
        self._lock = threading.Lock()

        # DirectML: the adapter, and whether it works (the probe graph runs once and is cached)
        self.adapter = dxgi_adapters.select_adapter()
        self._probe_lock = threading.Lock()
        self._adapter_lock = threading.Lock()  # one set_adapter at a time
        self._adapter_cache = None             # (taken at, adapters, high-performance LUIDs), see _adapter_list
        self._probed = False
        self._probe_detail = None      # why the probe failed, None when it passed
        self._runtime_failure = None   # why DirectML was given up while embedding; sticky until the process ends
        self.device = "cpu"
        self.use_gpu = False
        if env_use_gpu:
            problem = self._directml_problem(probe=True)
            if problem is None:
                self.device = "dml"
                self.use_gpu = True
            else:
                print(f"[DirectML] Not used: {problem['code']}: {problem['detail']}")
        adapter_name = self.adapter.name if self.adapter else "none"
        print(f"OnnxModelManager initialized on {self.device} (Request GPU: {env_use_gpu}, Adapter: {adapter_name}, "
              f"Configured Batch: {self.batch_size}, Precision Mode: {self.precision_mode})")

    # ------------------------------------------------------------ GPU state

    def _directml_problem(self, probe: bool) -> Optional[dict]:
        """None when DirectML can be used, else {"code", "detail"}. With probe=True the probe graph runs on DirectML
        (once while it keeps passing; a failed probe is tried again, the GPU may have been fixed since)."""
        if self._runtime_failure:
            return {"code": "directml_failed", "detail": self._runtime_failure}
        if self.adapter is None:
            return {"code": "no_directml_adapter", "detail": "No graphics adapter that DirectML can use was found."}
        if DML_PROVIDER not in ort.get_available_providers():
            return {"code": "directml_failed", "detail": "This ONNX Runtime has no DirectML support."}
        if probe:
            with self._probe_lock:
                if not self._probed or self._probe_detail is not None:
                    self._probe_detail = self._run_probe()
                    self._probed = True
        if self._probed and self._probe_detail is not None:
            return {"code": "directml_failed", "detail": self._probe_detail}
        return None

    def _run_probe(self, adapter=None) -> Optional[str]:
        """None when the probe graph runs correctly on the adapter (default: the chosen one), else why not."""
        adapter = self.adapter if adapter is None else adapter
        try:
            session = create_dml_session(dml_probe.model_bytes(), adapter.index)
            try:
                dml_probe.check_session(session)
            finally:
                del session
            return None
        except Exception as e:  # noqa: BLE001 (any failure means DirectML can't be used)
            detail = _short(decode_error(e)) or type(e).__name__
            print(f"[DirectML] The self-test failed on {adapter.name}: {detail}")
            return detail

    def _mark_directml_failed(self, detail: str):
        """DirectML is given up for the rest of the process: the vision tower is on the CPU now."""
        detail = _short(detail) or "DirectML failed"
        self._runtime_failure = detail
        self.device = "cpu"
        self.use_gpu = False
        print(f"[DirectML] Failed, continuing on the CPU for the rest of this session: {detail}")

    def gpu_report(self) -> dict:
        """What the Settings screen shows about the GPU this engine could use (GET /settings/gpu)."""
        problem = self._directml_problem(probe=False)
        usable = problem is None
        adapter = self.adapter
        return {
            "cuda_available": usable,  # the key is shared by every engine: "a GPU can be used"
            "gpu_backend": "directml" if usable else None,
            "gpu_family": adapter.family if adapter is not None else None,
            "gpu_problem": None if usable else {"code": problem["code"],
                                                "gpu_name": adapter.name if adapter is not None else None,
                                                "capability": None},
        }

    def _adapter_list(self, fresh: bool = False):
        """(adapters, high-performance LUIDs) of this PC. Listing is cheap but GET /settings/gpu is polled, so the
        answer is kept for ADAPTER_LIST_SECONDS; fresh=True lists again (used when the choice is changed)."""
        cached = self._adapter_cache
        if fresh or cached is None or time.monotonic() - cached[0] > ADAPTER_LIST_SECONDS:
            cached = (time.monotonic(), dxgi_adapters.list_adapters(), dxgi_adapters.high_performance_luids())
            self._adapter_cache = cached
        return cached[1], cached[2]

    def card_report(self) -> dict:
        """The graphics cards the Settings screen can offer (GET /settings/gpu): the hardware adapters with their
        ids, the one Automatic picks, the saved choice (DML_ADAPTER) and the card in use. The PyTorch engine
        answers the same keys with nothing in them."""
        adapters, luids = self._adapter_list()
        hardware = dxgi_adapters.hardware_adapters(adapters)
        default = dxgi_adapters.choose_adapter(adapters, luids, None)
        in_use = self.adapter
        wanted = os.environ.get(dxgi_adapters.ENV_VAR, "").strip()
        choice, missing = "auto", False
        if wanted:
            match = dxgi_adapters.find_adapter(adapters, wanted)
            # the saved text is shown as it is when it names nothing (or only a software adapter, which has no id)
            choice = (dxgi_adapters.card_id(match, adapters) if match is not None else None) or wanted
            missing = match is None
        return {
            "adapters": [{"id": dxgi_adapters.card_id(a, adapters), "name": a.name, "family": a.family,
                          "dedicated_memory": a.dedicated_memory} for a in hardware],
            "adapter_default": dxgi_adapters.card_id(default, adapters) if default is not None else None,
            "adapter_choice": choice,
            "adapter_missing": missing,
            "adapter_in_use": dxgi_adapters.card_id(in_use, adapters) if in_use is not None else None,
        }

    def set_adapter(self, value: str) -> dict:
        """Use another graphics card without a restart. value: "auto" (what Automatic picks) or a card id.

        Raises ValueError for a value that names no hardware adapter. A card that fails the probe graph changes
        nothing: {"status": "unusable", "code": "directml_failed", "message"}. Otherwise the card, the probe state
        and the sticky runtime failure are replaced, and a vision tower that runs on DirectML is rebuilt on the new
        card: {"status": "success", "adapter_choice": "auto" or the card id}. When that rebuild fails the tower
        goes to the CPU like in set_device and the answer is {"status": "error", "message", "adapter_choice"}.

        A batch being embedded is not interrupted: the rebuild waits for the tower's lock, so that batch ends on the
        old card and the next one starts on the new one. A running character-tagging task keeps its card."""
        text = (value or "").strip()
        automatic = text.lower() == "auto"
        with self._adapter_lock:
            adapters, luids = self._adapter_list(fresh=True)
            if automatic:
                target = dxgi_adapters.choose_adapter(adapters, luids, None)
            else:
                target = dxgi_adapters.find_adapter(adapters, text)
                if target is None or not target.is_hardware:
                    raise ValueError(f"No graphics card matches {text[:60]!r}.")
            choice = "auto" if automatic else dxgi_adapters.card_id(target, adapters)
            current = self.adapter
            if target is None or (current is not None and (target.index, target.vendor_id, target.device_id) ==
                                  (current.index, current.vendor_id, current.device_id)):
                return {"status": "success", "message": "Graphics card unchanged", "adapter_choice": choice}

            if DML_PROVIDER not in ort.get_available_providers():
                detail = "This ONNX Runtime has no DirectML support."
            else:
                detail = self._run_probe(target)
            if detail is not None:
                return {"status": "unusable", "code": "directml_failed", "adapter_choice": choice,
                        "message": f"The graphics card can't be used (directml_failed): {detail}"}

            with self._probe_lock:  # waits for a probe that is running on the old card
                self.adapter = target
                self._probed, self._probe_detail = True, None
                self._runtime_failure = None
            print(f"[DirectML] Graphics card changed to {target.name}.")
            model = self.model
            if model is not None and model.vision.provider == "dml":
                try:
                    self._move_vision_tower(model, "dml")
                except Exception as e:  # noqa: BLE001 (_move_vision_tower has marked DirectML as failed)
                    message = messages.coded_text("gpu_adapter_failed", card=target.name,
                                                  error=_short(decode_error(e)))
                    print(message)
                    try:
                        self._move_vision_tower(model, "cpu")
                    except Exception as cpu_error:  # noqa: BLE001
                        print(f"Failed to move the model to the CPU: {_short(decode_error(cpu_error))}")
                    return {"status": "error", "message": message, "adapter_choice": choice}
            return {"status": "success", "message": f"Graphics card changed to {target.name}",
                    "adapter_choice": choice}

    def gpu_request_problem(self, use_gpu: bool) -> Optional[dict]:
        """Why turning the GPU on can't work ({"code", "detail"}, the 409 of POST /settings/gpu), or None."""
        if not use_gpu:
            return None
        problem = self._directml_problem(probe=True)
        if problem is None:
            return None
        return {"code": problem["code"],
                "detail": messages.coded_text("gpu_unusable", reason=problem["code"], detail=problem["detail"])}

    def get_gpu_name(self) -> str:
        return self.adapter.name if self.adapter is not None else "N/A"

    def check_fp16_support(self) -> bool:
        return False

    def get_active_precision(self) -> str:
        return "fp32"

    def get_effective_batch_size(self) -> int:
        """The configured batch, else 8 (DirectML and the CPU)."""
        return self.batch_size if self.batch_size > 0 else DEFAULT_BATCH_SIZE

    @property
    def active_model(self) -> Optional[str]:
        return self.current_model_id

    @active_model.setter
    def active_model(self, value: Optional[str]):
        self.current_model_id = value

    # ------------------------------------------------------------ downloads

    @property
    def is_downloading(self):
        return self.downloader.is_downloading

    @is_downloading.setter
    def is_downloading(self, val: bool):
        self.downloader.is_downloading = val

    @property
    def download_total_bytes(self):
        return self.downloader.download_total_bytes

    @property
    def download_current_bytes(self):
        return self.downloader.download_current_bytes

    @property
    def download_speed(self):
        return self.downloader.download_speed

    @property
    def download_eta(self):
        return self.downloader.download_eta

    @property
    def download_error(self):
        return self.downloader.download_error

    @download_error.setter
    def download_error(self, val):
        self.downloader.download_error = val

    @property
    def cancel_download(self):
        return self.downloader.cancel_requested

    @cancel_download.setter
    def cancel_download(self, val: bool):
        self.downloader.cancel_requested = val

    def get_model_snapshot_path(self, model_id: str) -> Optional[Path]:
        """The folder holding the model's export when it is complete: the development override, else the pinned
        snapshot with every file at its size."""
        local = local_export_dir(model_id)
        if local is not None:
            return local
        pin = self.downloader.pins.get(model_id)
        if pin is None or not self.downloader.pinned_files_present(model_id):
            return None
        return self.downloader.get_model_path(model_id) / "snapshots" / pin.revision

    # ------------------------------------------------------------ loading

    def _create_vision_tower(self, folder: Path, meta: dict) -> _Tower:
        path = folder / meta["towers"]["vision"]["file"]
        specs = _input_specs(meta, "vision")
        if self.use_gpu and self.device == "dml" and self.adapter is not None:
            try:
                session = create_dml_session(path, self.adapter.index)
            except Exception as e:  # noqa: BLE001
                detail = decode_error(e)
                print(f"[DirectML] The vision tower did not start on {self.adapter.name}: {_short(detail)}")
                session = _new_session(path, dml=False)
                _check_graph_inputs(session, specs, "vision")
                # Only now, with a working CPU session: a broken model file must not switch the GPU off
                self._mark_directml_failed(detail)
                return _Tower("vision", path, session, "cpu")
            _check_graph_inputs(session, specs, "vision")
            return _Tower("vision", path, session, "dml", self.adapter.index)
        session = _new_session(path, dml=False)
        _check_graph_inputs(session, specs, "vision")
        return _Tower("vision", path, session, "cpu")

    def load_model(self, model_id: str, local_files_only: bool = False):
        if self.current_model_id == model_id and self.model is not None:
            return

        if not local_files_only and self.get_model_snapshot_path(model_id) is None:
            print(f"Ensuring {model_id} is downloaded via ModelDownloader...")
            self.downloader.download_model(model_id)

        # Swap phase - LOCKED to ensure atomic switch
        with self._lock:
            if self.current_model_id == model_id and self.model is not None:
                return

            print(f"Loading model {model_id} on {self.device}...")

            old_model = self.model
            if old_model is not None:
                print(f"Unloading previous model {self.current_model_id}...")
                self.model = None
                self.processor = None
                self.current_model_id = None
                del old_model
                gc.collect()

            self.is_loading_model = True
            try:
                folder = self.get_model_snapshot_path(model_id)
                if folder is None:
                    raise FileNotFoundError(f"Model '{model_id}' is not downloaded locally.")
                print(f"Loading processor and ONNX graphs from: {folder}")
                meta = _read_meta(folder)
                processor = _load_processor(folder)

                position_cache = None
                naflex = meta.get("naflex")
                if naflex:
                    grid = np.load(folder / naflex["grid_file"], allow_pickle=False)
                    if list(grid.shape) != list(naflex["grid_shape"]):
                        raise RuntimeError(f"{naflex['grid_file']} has shape {list(grid.shape)}, "
                                           f"vblis_onnx.json says {naflex['grid_shape']}.")
                    position_cache = naflex_prep.PositionEmbeddingCache(grid, naflex["max_num_patches"])

                vision = self._create_vision_tower(folder, meta)
                text_specs = _input_specs(meta, "text")
                text_path = folder / meta["towers"]["text"]["file"]
                text_session = _new_session(text_path, dml=False)  # the text tower always runs on the CPU
                _check_graph_inputs(text_session, text_specs, "text")
                text = _Tower("text", text_path, text_session, "cpu")

                logit_scale, logit_bias = meta.get("logit_scale"), meta.get("logit_bias")
                score_params = None
                if logit_scale is not None and logit_bias is not None:
                    score_params = ScoreParams(scale=math.exp(float(logit_scale)), bias=float(logit_bias))

                loaded = _LoadedModel(
                    model_id, folder, meta, vision, text, _input_specs(meta, "vision"), text_specs, score_params,
                    position_cache, naflex_prep.naflex_params(processor) if position_cache is not None else None)
                self.processor = processor
                self.model = loaded
                self.current_model_id = model_id
                print(f"Model {model_id} loaded successfully from {folder} (vision on {vision.provider}, text on cpu).")
            except Exception as e:
                self.model = None
                self.processor = None
                self.current_model_id = None
                print(f"Failed to load model {model_id}: {_short(decode_error(e))}")
                raise
            finally:
                self.is_loading_model = False

    def unload_model(self):
        """Free up GPU/RAM and reset state."""
        with self._lock:
            if not self.current_model_id:
                return
            print(f"Unloading model {self.current_model_id}...")
            self.current_model_id = None
            old_model = self.model
            self.model = None
            self.processor = None
            if old_model is not None:
                del old_model
                gc.collect()
            print("Model unloaded successfully.")

    def get_collection_name(self) -> str:
        if not self.current_model_id:
            return "default_collection"
        return collection_name_for(self.current_model_id)

    # ------------------------------------------------------------ settings

    def set_precision_mode(self, mode: str):
        """Stored and reported, nothing else: this engine always runs fp32 (the exports are fp32)."""
        self.precision_mode = mode
        return {"status": "success", "message": f"Precision set to {mode}"}

    def set_device(self, use_gpu: bool):
        """Move the vision tower to DirectML or the CPU. A GPU that can't be used keeps the CPU: the answer then
        has status "unusable" and the problem code."""
        if use_gpu:
            problem = self.gpu_request_problem(True)
            if problem is not None:
                return {"status": "unusable", "code": problem["code"], "device": self.device,
                        "message": problem["detail"]}
        new_device = "dml" if use_gpu else "cpu"
        if self.device == new_device:
            return {"status": "success", "message": f"Device already set to {self.device}", "device": self.device}

        print(f"Switching device from {self.device} to {new_device}...")
        model = self.model
        if model is not None:
            try:
                self._move_vision_tower(model, new_device)
            except Exception as e:  # noqa: BLE001
                print(f"Failed to move the model to {new_device}: {_short(decode_error(e))}")
                return {"status": "error",
                        "message": messages.coded_text("gpu_reload_failed", device=new_device,
                                                       error=_short(decode_error(e))),
                        "device": self.device}
        self.use_gpu = use_gpu
        self.device = new_device
        return {"status": "success", "message": f"Switched to {self.device}", "device": self.device}

    def _move_vision_tower(self, model: _LoadedModel, new_device: str):
        """Replace the vision session of the loaded model; the text tower stays on the CPU."""
        tower = model.vision
        with tower.lock:
            # on DirectML it also has to be the chosen card (set_adapter moves the tower to another one)
            if tower.provider == new_device and (new_device != "dml" or tower.device_id == self.adapter.index):
                return
            if new_device == "dml":
                try:
                    session = create_dml_session(tower.path, self.adapter.index)
                except Exception as e:  # noqa: BLE001
                    detail = decode_error(e)
                    self._mark_directml_failed(detail)
                    raise RuntimeError(f"DirectML could not load the model: {_short(detail)}") from e
                tower.device_id = self.adapter.index
            else:
                session = _new_session(tower.path, dml=False)
                tower.device_id = None
            old, tower.session, tower.provider = tower.session, session, new_device
            del old
        gc.collect()

    # ------------------------------------------------------------ images

    def prepare_image(self, image: Image.Image) -> PreparedImage:
        """Run the (CPU-only) processor for one image. Thread-safe: safe to call from worker threads.

        The image is first resized with PIL to the exact size the processor would pick itself (naflex_prep, fixed_prep;
        the same pre-resize as the PyTorch engine). PIL's resize releases the GIL and the processor's own resize
        becomes a plain same-size copy, so the resulting arrays are identical but much cheaper to produce."""
        # Atomic capture of model id, model and processor
        with self._lock:
            model_id = self.current_model_id
            model = self.model
            processor = self.processor

        if model is None or processor is None:
            raise RuntimeError(messages.coded_text("model_not_loaded"))

        rgb = image.convert("RGB") if image.mode != "RGB" else image
        resized = None
        try:
            pre = None
            if model.resize_params is not None:
                pre = naflex_prep.exact_naflex_resize(rgb, *model.resize_params)
            if pre is not None:
                resized, expected_shape = pre
                inputs = processor(images=[resized], return_tensors="np")
                # Belt and braces: the processor must have kept our size (a same-size copy); otherwise it
                # resized again with other parameters, so redo it on the untouched image.
                if _spatial_shape(inputs) != expected_shape:
                    inputs = processor(images=[rgb], return_tensors="np")
            else:
                resized = fixed_prep.exact_fixed_resize(processor, rgb)
                inputs = processor(images=[rgb if resized is None else resized], return_tensors="np")
            return PreparedImage(model_id, self._vision_inputs(model, inputs))
        finally:
            # Only close intermediates created here, never the caller's image
            if resized is not None:
                resized.close()
            if rgb is not image:
                rgb.close()

    @staticmethod
    def _vision_inputs(model: _LoadedModel, processor_output) -> dict:
        """The arrays of the vision graph for one image (batch dimension 1), in the dtypes vblis_onnx.json lists."""
        arrays = dict(processor_output)
        if model.position_cache is not None:
            shape = _spatial_shape(arrays)
            if shape is None:
                raise RuntimeError("The processor gave no spatial_shapes for a naflex model.")
            arrays["position_embeddings"] = model.position_cache.get(*shape)[None]
        inputs = {}
        for name, dtype in model.vision_inputs:
            if name not in arrays:
                raise RuntimeError(f"The processor did not produce '{name}', which the vision graph needs.")
            inputs[name] = np.ascontiguousarray(arrays[name]).astype(dtype, copy=False)
        return inputs

    def embed_prepared(self, items: list, task_context=None) -> list:
        if not items:
            return []

        if task_context and not task_context.check_paused_or_cancelled():
            return []

        # Atomic capture of model
        with self._lock:
            model = self.model
            model_id = self.current_model_id

        if model is None:
            raise RuntimeError(messages.coded_text("model_not_loaded"))

        if any(item.model_id != model_id for item in items):
            raise RuntimeError(messages.coded_text("model_changed_preparing"))

        if task_context and not task_context.check_paused_or_cancelled():
            return []

        return self._embed_chunk(model, items, task_context)

    def _embed_chunk(self, model: _LoadedModel, items: list, task_context=None) -> list:
        """Forward one chunk of prepared images; on GPU out of memory, halve recursively (a single item raises)."""
        try:
            feed = {name: np.concatenate([item.inputs[name] for item in items]) for name, _ in model.vision_inputs}
            return _l2(self._run_vision(model, feed)).tolist()
        except _GpuOutOfMemory as oom:
            self.oom_triggered = True
            self.oom_triggered_count += 1
            gc.collect()
            if len(items) > 1:
                mid = len(items) // 2
                print(f"[OOM Warning] GPU Out of memory (batch_size={len(items)}). Micro-batching -> ({mid}, {len(items) - mid})...")
                left = self.embed_prepared(items[:mid], task_context=task_context)
                if task_context and not task_context.check_paused_or_cancelled():
                    return left
                right = self.embed_prepared(items[mid:], task_context=task_context)
                return left + right
            print("[OOM Error] GPU Out of memory on single item (batch_size=1).")
            raise RuntimeError(messages.coded_text("gpu_out_of_memory", error=_short(str(oom)))) from oom

    def _run_vision(self, model: _LoadedModel, feed: dict):
        """One forward pass of the vision tower. On DirectML: out of memory raises _GpuOutOfMemory; a lost device
        rebuilds the session once and retries; any other failure (or a failed retry) moves the tower to the CPU
        for the rest of the process and finishes this batch there."""
        tower = model.vision
        with tower.lock:
            if tower.provider != "dml":
                return tower.session.run(None, feed)[0]
            try:
                return tower.session.run(None, feed)[0]
            except Exception as e:  # noqa: BLE001
                detail = decode_error(e)
                if is_out_of_memory(detail):
                    raise _GpuOutOfMemory(detail) from e
                if is_device_lost(detail):
                    print(f"[DirectML] The GPU device was lost ({_short(detail)}). Rebuilding the session...")
                    try:
                        session = create_dml_session(tower.path, tower.device_id)
                        old, tower.session = tower.session, session
                        del old
                        return tower.session.run(None, feed)[0]
                    except Exception as retry_error:  # noqa: BLE001
                        detail = decode_error(retry_error)
                        if is_out_of_memory(detail):
                            raise _GpuOutOfMemory(detail) from retry_error
                return self._move_tower_to_cpu(tower, detail, feed)

    def _move_tower_to_cpu(self, tower: _Tower, detail: str, feed: dict):
        """Called with the tower's lock held, after a DirectML failure: runs the batch on a new CPU session and keeps
        that session. If the CPU fails too, the problem is not DirectML (a bad input or model file): that error is
        raised and DirectML stays on, as when a model loads."""
        session = _new_session(tower.path, dml=False)
        result = session.run(None, feed)[0]
        old, tower.session, tower.provider, tower.device_id = tower.session, session, "cpu", None
        del old
        gc.collect()
        self._mark_directml_failed(detail)
        return result

    def get_image_embeddings_batch(self, images: list, task_context=None) -> list:
        if not images:
            return []

        if task_context and not task_context.check_paused_or_cancelled():
            return []

        return self.embed_prepared([self.prepare_image(img) for img in images], task_context=task_context)

    def get_image_embedding(self, image: Image.Image, task_context=None) -> list:
        res = self.get_image_embeddings_batch([image], task_context=task_context)
        return res[0] if res else []

    def embed_image_query(self, image: Image.Image) -> ImageQuery:
        prepared = self.prepare_image(image)
        # embed_prepared raises if the active model changed since prepare_image
        embedding = self.embed_prepared([prepared])[0]
        return ImageQuery(embedding=embedding, model_id=prepared.model_id)

    # ------------------------------------------------------------ text

    def get_text_embedding(self, text: str) -> list:
        return self.embed_text_query(text).embedding

    def embed_text_query(self, text: str) -> TextQuery:
        print(f"Generating text embedding for: {text[:20]}...")
        # Atomic capture of model, processor and model id
        with self._lock:
            model = self.model
            processor = self.processor
            model_id = self.current_model_id

        if model is None or processor is None:
            raise RuntimeError(messages.coded_text("model_not_loaded"))

        # SigLIP was trained on lowercase text and its tokenizer does not lowercase (CLIP's does).
        # Long queries are cut at the text tower's limit (64 tokens on SigLIP 2, 77 on CLIP).
        max_length = model.text_max_length
        inputs = processor(
            text=text.lower(),
            return_tensors="np",
            padding="max_length",
            truncation=max_length is not None,
            max_length=max_length,
        )
        feed = {}
        for name, dtype in model.text_inputs:
            if name not in inputs:
                raise RuntimeError(f"The tokenizer did not produce '{name}', which the text graph needs.")
            feed[name] = np.ascontiguousarray(inputs[name]).astype(dtype, copy=False)

        print("Inference session (Text) on: cpu")
        with model.text.lock:
            features = model.text.session.run(None, feed)[0]
        embedding = _l2(features).flatten().tolist()
        return TextQuery(embedding=embedding, score_params=model.score_params, model_id=model_id)
