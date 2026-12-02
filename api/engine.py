"""Which AI engine this process runs, and the factory for its model manager.

VBLIS_ENGINE is "torch" (the PyTorch engine, model_manager.ModelManager) or "onnx" (ONNX Runtime with
DirectML, onnx_engine.OnnxModelManager). The Electron launcher sets it for the runtime pack in use; when
it is unset (development, servers, Docker) the PyTorch engine is used if torch is installed, else the
ONNX one. Both managers are imported lazily: the ONNX variant has no torch, so nothing here may import
torch or model_manager at import time."""
import importlib.util
import os

ENGINES = ("torch", "onnx")


def engine_name() -> str:
    value = os.environ.get("VBLIS_ENGINE", "").strip().lower()
    if not value:
        return "torch" if importlib.util.find_spec("torch") is not None else "onnx"
    if value not in ENGINES:
        raise ValueError(f"VBLIS_ENGINE must be 'torch' or 'onnx', not {os.environ['VBLIS_ENGINE']!r}")
    return value


def create_model_manager():
    if engine_name() == "onnx":
        from onnx_engine import OnnxModelManager
        return OnnxModelManager()
    from model_manager import ModelManager
    return ModelManager()
