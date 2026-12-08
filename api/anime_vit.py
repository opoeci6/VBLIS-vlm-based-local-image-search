"""WD v3 ViT (SmilingWolf/wd-vit-tagger-v3) cut before its last linear layer: a picture goes in, a description of 768
numbers comes out (character_head.py turns descriptions into character scores).

* prepare_image: the picture as the model wants it (uint8 RGB 448 x 448). Both runners take its output.
* ViTRunner: what create_runner returns. TorchRunner (vit.safetensors, the PyTorch engine: cuda, mps or cpu) and
  OnnxRunner (vit.onnx, the ONNX engine: DirectML or cpu). Out of GPU memory halves the batch; a single picture that
  does not fit moves the runner to the CPU for good.

Nothing here imports torch, safetensors or onnxruntime at import time (the DirectML variant has no torch, the
PyTorch variants no onnxruntime): each runner imports what it needs when it is made.
"""
import gc
import threading
from pathlib import Path
from typing import Optional

import numpy as np
from PIL import Image

import engine
from character_head import FEATURE_DIM

INPUT_SIZE = 448
VIT_SAFETENSORS = "vit.safetensors"
VIT_ONNX = "vit.onnx"
DESCRIPTION_OUTPUT = "description"   # the output name of vit.onnx

SHRINK_ABOVE = 6000                  # a longer side than this is shrunk first, to keep the padded square small
SHRINK_TO = 1792

CUDA_BATCH = 16
CUDA_SMALL_BATCH = 8                 # a card with under 5 GB
CUDA_SMALL_BYTES = 5 * 1024 ** 3
MPS_BATCH = 4
CPU_BATCH = 2
DML_BATCH = 8
DML_INTEL_BATCH = 2                  # an Intel integrated GPU shares system memory and is slow
INTEGRATED_MAX_DEDICATED_BYTES = 2 * 1024 ** 3   # an Intel adapter with less dedicated memory than this is integrated


def prepare_image(image: Image.Image) -> np.ndarray:
    """uint8 RGB [448,448,3]: transparency on white, padded to a centred white square, bicubic resize."""
    if max(image.size) > SHRINK_ABOVE:
        # The square below is as tall as the picture is long: a webtoon strip of 800 x 20,000 would need 1.2 GB
        image = _shrink(image)
    if image.mode == "RGB" and "transparency" not in image.info:
        rgb = image
    else:
        rgba = image.convert("RGBA")
        canvas = Image.new("RGBA", rgba.size, (255, 255, 255))
        canvas.alpha_composite(rgba)
        rgb = canvas.convert("RGB")
    side = max(rgb.size)
    padded = Image.new("RGB", (side, side), (255, 255, 255))
    padded.paste(rgb, ((side - rgb.size[0]) // 2, (side - rgb.size[1]) // 2))
    if side != INPUT_SIZE:
        padded = padded.resize((INPUT_SIZE, INPUT_SIZE), Image.BICUBIC)
    return np.asarray(padded, dtype=np.uint8)


def _shrink(image: Image.Image) -> Image.Image:
    """The picture with its longer side at SHRINK_TO (still four times what the model sees)."""
    if image.mode not in ("RGB", "RGBA", "L"):  # a palette or 1-bit picture can't be interpolated as it is
        image = image.convert("RGBA")
    scale = SHRINK_TO / max(image.size)
    size = tuple(max(1, round(length * scale)) for length in image.size)
    return image.resize(size, Image.BICUBIC, reducing_gap=3.0)


class _OutOfMemory(RuntimeError):
    """The GPU ran out of memory on this batch (raised by _forward, handled by ViTRunner.embed)."""


class ViTRunner:
    """Base of the two runners. device: "cuda", "mps", "cpu" or "dml" (it becomes "cpu" after a fallback);
    batch_size: the automatic batch size for this device. embed is called from one thread at a time; close may come
    from another thread and takes effect between two batches."""
    device: str = "cpu"
    batch_size: int = CPU_BATCH

    def __init__(self):
        self._lock = threading.Lock()
        self._closed = False

    # -- what the two runners implement
    def _forward(self, chunk: np.ndarray) -> np.ndarray:
        """[n,448,448,3] uint8 -> [n,768] float32, with the lock held. Raises _OutOfMemory on a GPU out of memory."""
        raise NotImplementedError

    def _move_to_cpu(self, reason: str):
        """Called with the lock held: this runner runs on the CPU from now on (and says so in device, batch_size)."""
        raise NotImplementedError

    def _free(self):
        """Called with the lock held: release the model and the GPU memory."""
        raise NotImplementedError

    def _empty_cache(self):
        """Give the GPU's cached memory back (after an out of memory, and when closing)."""

    # -- shared
    def embed(self, pixels: np.ndarray) -> np.ndarray:
        """uint8 [N,448,448,3] -> float32 [N,768]. Out of GPU memory halves the batch; a single picture that doesn't
        fit moves the runner to the CPU for good."""
        pixels = np.asarray(pixels)
        if pixels.dtype != np.uint8 or pixels.ndim != 4 or pixels.shape[1:] != (INPUT_SIZE, INPUT_SIZE, 3):
            raise ValueError(f"pixels must be uint8 [N,{INPUT_SIZE},{INPUT_SIZE},3], not {pixels.dtype} "
                             f"{list(pixels.shape)}")
        out = np.empty((len(pixels), FEATURE_DIM), dtype=np.float32)
        start = 0
        while start < len(pixels):
            stop = min(start + max(1, self.batch_size), len(pixels))  # the batch size may change in the loop
            out[start:stop] = self._embed_chunk(pixels[start:stop])
            start = stop
        return out

    def _embed_chunk(self, chunk: np.ndarray) -> np.ndarray:
        try:
            return self._run(chunk)
        except _OutOfMemory:
            pass
        # outside the except block, so the failed batch's tensors can be freed before the retry
        gc.collect()
        self._empty_cache()
        if len(chunk) > 1:
            mid = len(chunk) // 2
            print(f"[AnimeVit] GPU out of memory (batch {len(chunk)}). Halving -> ({mid}, {len(chunk) - mid})")
            return np.concatenate([self._embed_chunk(chunk[:mid]), self._embed_chunk(chunk[mid:])])
        with self._lock:
            if self._closed:
                raise RuntimeError("The picture reader was closed.")
            if self.device == "cpu":
                raise RuntimeError("Out of memory on the CPU.")
            print("[AnimeVit] GPU out of memory on a single picture. Using the CPU from now on.")
            self._move_to_cpu("out of memory")
        return self._run(chunk)

    def _run(self, chunk: np.ndarray) -> np.ndarray:
        with self._lock:
            if self._closed:
                raise RuntimeError("The picture reader was closed.")
            return self._forward(chunk)

    def close(self):
        """Frees the model and the GPU memory; safe to call twice."""
        with self._lock:
            if self._closed:
                return
            self._closed = True
            self._free()
        gc.collect()
        self._empty_cache()


# ---------------------------------------------------------------- PyTorch

_wd_vit_class = None


def _wd_vit():
    """The model class (built on first use: it needs torch). uint8 RGB [B,448,448,3] -> description [B,768]; it
    flips RGB to BGR and scales to -1..1 itself, as the official model does."""
    global _wd_vit_class
    if _wd_vit_class is None:
        import torch
        import torch.nn as nn
        import torch.nn.functional as F

        class Attention(nn.Module):
            def __init__(self, dim, heads=12):
                super().__init__()
                self.heads = heads
                self.qkv = nn.Linear(dim, dim * 3)
                self.proj = nn.Linear(dim, dim)

            def forward(self, x):
                b, n, d = x.shape
                q, k, v = self.qkv(x).reshape(b, n, 3, self.heads, d // self.heads).permute(2, 0, 3, 1, 4)
                return self.proj(F.scaled_dot_product_attention(q, k, v).transpose(1, 2).reshape(b, n, d))

        class Mlp(nn.Module):
            def __init__(self, dim):
                super().__init__()
                self.fc1 = nn.Linear(dim, dim * 4)
                self.fc2 = nn.Linear(dim * 4, dim)

            def forward(self, x):
                return self.fc2(F.gelu(self.fc1(x), approximate="tanh"))

        class Block(nn.Module):
            def __init__(self, dim):
                super().__init__()
                self.norm1 = nn.LayerNorm(dim, eps=1e-6)
                self.attn = Attention(dim)
                self.norm2 = nn.LayerNorm(dim, eps=1e-6)
                self.mlp = Mlp(dim)

            def forward(self, x):
                x = x + self.attn(self.norm1(x))
                return x + self.mlp(self.norm2(x))

        class Patch(nn.Module):
            def __init__(self, dim):
                super().__init__()
                self.proj = nn.Conv2d(3, dim, 16, 16)

        class WdVit(nn.Module):
            def __init__(self, dim=FEATURE_DIM, depth=12):
                super().__init__()
                self.patch_embed = Patch(dim)
                self.pos_embed = nn.Parameter(torch.zeros(1, (INPUT_SIZE // 16) ** 2, dim))
                self.blocks = nn.ModuleList(Block(dim) for _ in range(depth))
                self.norm = nn.LayerNorm(dim, eps=1e-6)

            def forward(self, pixels):
                x = pixels.to(self.pos_embed.dtype).flip(-1).permute(0, 3, 1, 2) / 127.5 - 1  # RGB -> BGR
                x = self.patch_embed.proj(x).flatten(2).transpose(1, 2) + self.pos_embed
                for block in self.blocks:
                    x = block(x)
                return self.norm(x).mean(1)

        _wd_vit_class = WdVit
    return _wd_vit_class


def _cuda_total_bytes() -> int:
    import torch
    return int(torch.cuda.get_device_properties(0).total_memory)


def torch_device(model_manager) -> str:
    """"cuda", "mps" or "cpu": the model manager's device, the CPU when its GPU is off."""
    device = str(getattr(model_manager, "device", "cpu") or "cpu")
    if device in ("cuda", "mps") and getattr(model_manager, "use_gpu", True):
        return device
    return "cpu"


def torch_batch_size(device: str) -> int:
    if device == "cuda":
        try:
            return CUDA_SMALL_BATCH if _cuda_total_bytes() < CUDA_SMALL_BYTES else CUDA_BATCH
        except Exception:  # noqa: BLE001 (an unreadable card gets the careful size)
            return CUDA_SMALL_BATCH
    if device == "mps":
        return MPS_BATCH
    return CPU_BATCH


def _is_torch_oom(exc: BaseException) -> bool:
    """CUDA's OutOfMemoryError, or MPS's RuntimeError "MPS backend out of memory" (as model_manager.py)."""
    import torch
    types = tuple(t for t in (getattr(torch, "OutOfMemoryError", None),
                              getattr(getattr(torch, "cuda", None), "OutOfMemoryError", None)) if isinstance(t, type))
    if types and isinstance(exc, types):
        return True
    return isinstance(exc, RuntimeError) and "mps backend out of memory" in str(exc).lower()


def load_torch_vit(path, device: str):
    """vit.safetensors on `device` (fp16 on cuda, fp32 elsewhere), in eval mode. The state dict is loaded strictly;
    the width and depth come from the file."""
    import torch
    from safetensors.torch import load_file
    state = load_file(str(path))
    try:
        dim = int(state["pos_embed"].shape[-1])
        depth = 1 + max(int(k.split(".")[1]) for k in state if k.startswith("blocks."))
    except (KeyError, ValueError, IndexError) as e:
        raise ValueError(f"{Path(path).name} is not the ViT weights: {e}") from e
    model = _wd_vit()(dim=dim, depth=depth)
    model.load_state_dict(state)  # strict: every weight has its place
    del state
    return model.to(device, torch.float16 if device == "cuda" else torch.float32).eval()


class TorchRunner(ViTRunner):
    """vit.safetensors on the PyTorch engine's device."""

    def __init__(self, model, device: str, batch_size: Optional[int] = None):
        super().__init__()
        self._model = model
        self.device = device
        self.batch_size = batch_size if batch_size is not None else torch_batch_size(device)

    @classmethod
    def load(cls, path, device: str) -> "TorchRunner":
        return cls(load_torch_vit(path, device), device)

    def _batch_tensor(self, chunk):
        import torch
        if not (chunk.flags.writeable and chunk.flags.c_contiguous):  # torch warns about read-only arrays
            chunk = np.array(chunk)
        return torch.from_numpy(chunk).to(self.device)

    def _forward(self, chunk):
        import torch
        try:
            with torch.inference_mode():
                return self._model(self._batch_tensor(chunk)).float().cpu().numpy()
        except Exception as e:  # noqa: BLE001
            if self.device != "cpu" and _is_torch_oom(e):
                raise _OutOfMemory(str(e)) from None
            raise

    def _empty_cache(self):
        import torch
        try:
            if self.device == "cuda":
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
            elif self.device == "mps":
                mps = getattr(torch, "mps", None)
                if mps is not None and hasattr(mps, "empty_cache"):
                    mps.empty_cache()
        except Exception as e:  # noqa: BLE001 (giving memory back is never worth a failure)
            print(f"[AnimeVit] Could not empty the {self.device} cache: {e}")

    def _move_to_cpu(self, reason: str):
        import torch
        self._model = self._model.to("cpu", torch.float32)
        self._empty_cache()  # the GPU's cache: self.device still names the GPU here
        self.device = "cpu"
        self.batch_size = CPU_BATCH

    def _free(self):
        self._model = None


# ---------------------------------------------------------------- ONNX Runtime

def _dml_session(path, device_id: int):
    import onnx_engine
    return onnx_engine.create_dml_session(path, device_id)


def _cpu_session(path):
    import onnx_engine
    return onnx_engine._new_session(path, dml=False)


def dml_batch_size(adapter) -> int:
    """8, or 2 on an Intel integrated GPU."""
    if (adapter is not None and adapter.family == "intel"
            and adapter.dedicated_memory < INTEGRATED_MAX_DEDICATED_BYTES):
        return DML_INTEL_BATCH
    return DML_BATCH


def _error_text(exc: BaseException) -> str:
    import onnx_engine
    return onnx_engine.decode_error(exc)


def _is_oom_text(detail: str) -> bool:
    """An empty message from DirectML has meant out of memory."""
    import onnx_engine
    return not detail.strip() or onnx_engine.is_out_of_memory(detail)


def _is_lost_text(detail: str) -> bool:
    import onnx_engine
    return onnx_engine.is_device_lost(detail)


class OnnxRunner(ViTRunner):
    """vit.onnx: float32 BGR 0..255 NHWC in, `description` out. On DirectML a failure is handled in the open: out of
    memory halves the batch; a lost device rebuilds the session once; anything else, or a second failure, moves the
    runner to the CPU for good."""

    def __init__(self, path, adapter=None):
        super().__init__()
        self._path = Path(path)
        self._adapter = adapter
        self._session = None
        self.device = "cpu"
        self.batch_size = CPU_BATCH
        if adapter is not None:
            try:
                self._session = _dml_session(self._path, adapter.index)
                self.device = "dml"
                self.batch_size = dml_batch_size(adapter)
            except Exception as e:  # noqa: BLE001
                print(f"[AnimeVit] DirectML did not start on {adapter.name}: {_error_text(e)[:300]}. Using the CPU.")
        if self._session is None:
            self._session = _cpu_session(self._path)
        self._input_name = self._session.get_inputs()[0].name

    def _run_session(self, session, feed):
        return np.asarray(session.run([DESCRIPTION_OUTPUT], {self._input_name: feed})[0], dtype=np.float32)

    def _forward(self, chunk):
        feed = np.ascontiguousarray(chunk[..., ::-1], dtype=np.float32)  # RGB -> BGR, 0..255
        if self.device != "dml":
            return self._run_session(self._session, feed)
        try:
            return self._run_session(self._session, feed)
        except Exception as e:  # noqa: BLE001
            detail = _error_text(e)
        if _is_oom_text(detail):
            raise _OutOfMemory(detail)
        if _is_lost_text(detail):
            print(f"[AnimeVit] The GPU device was lost ({' '.join(detail.split())[:200]}). Rebuilding the session...")
            try:
                session = _dml_session(self._path, self._adapter.index)
                old, self._session = self._session, session
                del old
                return self._run_session(session, feed)
            except Exception as retry:  # noqa: BLE001
                detail = _error_text(retry)
            if _is_oom_text(detail):
                raise _OutOfMemory(detail)
        # anything else: the CPU for good (if the CPU fails too the problem is not DirectML, and that error is raised)
        session = _cpu_session(self._path)
        result = self._run_session(session, feed)
        print(f"[AnimeVit] DirectML failed ({' '.join(detail.split())[:200]}). Using the CPU from now on.")
        self._use_session(session)
        return result

    def _use_session(self, session):
        old, self._session = self._session, session
        self.device = "cpu"
        self.batch_size = CPU_BATCH
        del old
        gc.collect()

    def _move_to_cpu(self, reason: str):
        self._use_session(_cpu_session(self._path))

    def _free(self):
        self._session = None


# ---------------------------------------------------------------- the factory

def create_runner(folder, model_manager) -> ViTRunner:
    """The runner of this process's engine (engine.engine_name()) on the device the model manager uses: the PyTorch
    engine reads vit.safetensors on cuda, mps or cpu; the ONNX engine reads vit.onnx on DirectML or cpu. The GPU being
    off, unusable or switched off in Settings means the CPU."""
    folder = Path(folder)
    if engine.engine_name() == "onnx":
        adapter = None
        if getattr(model_manager, "device", "cpu") == "dml" and getattr(model_manager, "use_gpu", False):
            adapter = getattr(model_manager, "adapter", None)
        return OnnxRunner(folder / VIT_ONNX, adapter)
    return TorchRunner.load(folder / VIT_SAFETENSORS, torch_device(model_manager))
