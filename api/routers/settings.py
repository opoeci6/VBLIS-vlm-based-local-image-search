import os
from typing import Literal, Optional
from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
import app_state
import dxgi_adapters
import model_source
import settings_store

router = APIRouter()

class GPUSettingsRequest(BaseModel):
    use_gpu: bool
    batch_size: int = 0
    precision_mode: Literal["auto", "fp16", "fp32"] = "auto"
    # DirectML engine only: "auto" or a card id from GET /settings/gpu "adapters". Absent = leave the card as it is.
    adapter: Optional[str] = Field(default=None, max_length=100)

@router.get("/settings/gpu")
def get_gpu_settings():
    return {
        "use_gpu": app_state.model_manager.use_gpu,
        # cuda_available, gpu_backend, gpu_family, gpu_problem: what the engine knows about the GPU
        **app_state.model_manager.gpu_report(),
        # adapters, adapter_default, adapter_choice, adapter_missing, adapter_in_use: the choice of graphics card
        **app_state.model_manager.card_report(),
        "device": app_state.model_manager.device,
        "batch_size": app_state.model_manager.batch_size,
        "effective_batch_size": app_state.model_manager.get_effective_batch_size(),
        "precision_mode": app_state.model_manager.precision_mode,
        "active_precision": app_state.model_manager.get_active_precision(),
        "fp16_supported": app_state.model_manager.check_fp16_support(),
        "gpu_name": app_state.model_manager.get_gpu_name(),
        "oom_triggered": app_state.model_manager.oom_triggered,
        "oom_triggered_count": app_state.model_manager.oom_triggered_count
    }

@router.post("/settings/gpu")
def set_gpu_settings(req: GPUSettingsRequest):
    print(f"Set GPU settings requested: GPU={req.use_gpu}, Batch={req.batch_size}, Precision={req.precision_mode}, "
          f"Card={req.adapter}")
    if req.adapter is not None:
        # First, because the other steps (the GPU probe, the model reload) must run on the card that is chosen. A
        # card that fails leaves everything as it was: nothing else is applied or saved.
        manager = app_state.model_manager
        if not hasattr(manager, "set_adapter"):
            return JSONResponse({"detail": "The graphics card can only be chosen with the DirectML engine.",
                                 "code": "not_directml"}, status_code=409)
        try:
            card = manager.set_adapter(req.adapter)
        except ValueError as e:
            return JSONResponse({"detail": str(e), "code": "invalid"}, status_code=422)
        if card["status"] == "unusable":
            return JSONResponse({"detail": card["message"], "code": card["code"]}, status_code=409)
        # The card is in use now (even when the model could not move to it): remember it
        saved = "" if card["adapter_choice"] == "auto" else card["adapter_choice"]
        os.environ[dxgi_adapters.ENV_VAR] = saved
        settings_store.persist_adapter(saved)
        if card["status"] == "error":
            raise HTTPException(status_code=500, detail=card["message"])
    problem = app_state.model_manager.gpu_request_problem(req.use_gpu)
    if problem:
        # Nothing changes: the GPU stays off and the settings are not saved
        return JSONResponse({"detail": problem["detail"], "code": problem["code"]}, status_code=409)
    # Set before set_device, so a device switch already reloads the model with the new precision
    app_state.model_manager.precision_mode = req.precision_mode.lower()
    result = app_state.model_manager.set_device(req.use_gpu)
    app_state.model_manager.batch_size = max(0, req.batch_size)
    precision_result = app_state.model_manager.set_precision_mode(req.precision_mode.lower())
    if result["status"] != "error" and precision_result["status"] == "error":
        result = precision_result
    
    # Persist settings to .env
    settings_store.persist_gpu_settings(
        req.use_gpu, app_state.model_manager.batch_size, app_state.model_manager.precision_mode
    )

    if result["status"] == "error":
        raise HTTPException(status_code=500, detail=result["message"])
    
    res_dict = get_gpu_settings()
    res_dict["status"] = "success"
    res_dict["message"] = result["message"]
    return res_dict

class DownloadSourceRequest(BaseModel):
    source: str
    url: Optional[str] = None

@router.get("/settings/download-source")
def get_download_source():
    return model_source.describe()

@router.post("/settings/download-source")
def set_download_source(req: DownloadSourceRequest):
    if req.source == "custom":
        value = req.url if req.url is not None else ""
    elif req.source in model_source.PRESETS:
        value = req.source
    else:
        value = None
    try:
        if value is None:
            raise ValueError(f"Unknown download source: {req.source[:40]!r}")
        value = model_source.validate(value)
    except ValueError as e:
        return JSONResponse({"detail": str(e), "code": "invalid_source"}, status_code=400)
    os.environ[model_source.ENV_VAR] = value
    settings_store.persist_model_source(value)
    return model_source.describe()
