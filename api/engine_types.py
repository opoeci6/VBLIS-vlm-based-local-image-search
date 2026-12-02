"""The value types an AI engine hands to the rest of the backend. Plain Python, no torch, so the indexer,
the routers and the DirectML engine can import them without the PyTorch stack. model_manager re-exports
them, so `from model_manager import PreparedImage` keeps working."""
from typing import Any, Dict, NamedTuple, Optional

from search_scoring import ScoreParams


class PreparedImage(NamedTuple):
    """CPU-side processor output for one image, tagged with the model it was prepared for.
    `inputs` is opaque to the callers: tensors for the PyTorch engine, numpy arrays for the ONNX one."""
    model_id: Optional[str]
    inputs: Dict[str, Any]


class TextQuery(NamedTuple):
    """A text query embedding with the calibration of the model that produced it."""
    embedding: list
    score_params: Optional[ScoreParams]
    model_id: Optional[str]


class ImageQuery(NamedTuple):
    """A query-by-image embedding with the id of the model that produced it."""
    embedding: list
    model_id: Optional[str]
