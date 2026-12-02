"""Preprocessing helpers for the SigLIP 2 "naflex" models without torch (numpy and PIL only), for the ONNX engine.

* naflex_params: (patch_size, max_num_patches, resample) a naflex processor really applies
* get_image_size_for_max_num_patches: the arithmetic of transformers' siglip2 image processor
* exact_naflex_resize: the PIL pre-resize ModelManager does (the sizes the processor would pick itself)
* resize_positional_embeddings_np: numpy port of Siglip2VisionEmbeddings.resize_positional_embeddings
* PositionEmbeddingCache: those resized embeddings per patch grid, shared by the worker threads

The ONNX vision graph of a naflex model takes the already resized position embeddings as an input
(``position_embeddings``, shape (batch, max_num_patches, dim)). They come from the base grid saved next to the
graph as ``pos_embedding_grid.npy`` (shape (g, g, dim)) and the processor's ``spatial_shapes``.
"""
import math
import threading
from collections import OrderedDict

import numpy as np


def naflex_params(processor):
    """(patch_size, max_num_patches, resample) a naflex processor really applies, else None.

    Same logic as ModelManager._naflex_params: a real ProcessorMixin passes its own defaults to the image
    processor (overriding the image processor's own config), so ask it what it will really pass."""
    image_processor = getattr(processor, "image_processor", None)
    if not getattr(image_processor, "max_num_patches", None):
        return None
    effective = {
        "patch_size": getattr(image_processor, "patch_size", None),
        "max_num_patches": image_processor.max_num_patches,
        "resample": getattr(image_processor, "resample", None),
        "do_resize": getattr(image_processor, "do_resize", False),
    }
    if hasattr(processor, "_merge_kwargs"):
        try:
            merged = processor._merge_kwargs(
                processor.valid_processor_kwargs,
                tokenizer_init_kwargs=processor.tokenizer.init_kwargs,
            )["images_kwargs"]
        except Exception:
            return None
        effective.update({k: merged[k] for k in effective if k in merged})
    if not effective["do_resize"] or effective["resample"] is None:
        return None
    if not effective["patch_size"] or not effective["max_num_patches"]:
        return None
    return int(effective["patch_size"]), int(effective["max_num_patches"]), int(effective["resample"])


def get_image_size_for_max_num_patches(image_height, image_width, patch_size, max_num_patches, eps=1e-5):
    """Same arithmetic as transformers.models.siglip2.image_processing_siglip2 (torch-free copy)."""

    def get_scaled_image_size(scale, size, patch_size):
        scaled_size = size * scale
        scaled_size = math.ceil(scaled_size / patch_size) * patch_size
        scaled_size = max(patch_size, scaled_size)
        return int(scaled_size)

    scale_min, scale_max = 1e-6, 100.0
    while (scale_max - scale_min) >= eps:
        scale = (scale_min + scale_max) / 2
        target_height = get_scaled_image_size(scale, image_height, patch_size)
        target_width = get_scaled_image_size(scale, image_width, patch_size)
        num_patches = (target_height / patch_size) * (target_width / patch_size)
        if num_patches <= max_num_patches:
            scale_min = scale
        else:
            scale_max = scale
    scale = scale_min
    target_height = get_scaled_image_size(scale, image_height, patch_size)
    target_width = get_scaled_image_size(scale, image_width, patch_size)
    return target_height, target_width


def exact_naflex_resize(rgb, patch_size, max_num_patches, resample):
    """(resized PIL image, expected (rows, cols)) or None when the processor's own resize is a same-size copy
    or can't be reproduced. PIL's resize releases the GIL; the processor's resize then only copies."""
    width, height = rgb.size
    target_h, target_w = get_image_size_for_max_num_patches(height, width, patch_size, max_num_patches)
    # Only when the target size is a fixed point is the processor's own resize a same-size copy
    if get_image_size_for_max_num_patches(target_h, target_w, patch_size, max_num_patches) != (target_h, target_w):
        return None
    if (target_w, target_h) == rgb.size:
        return None
    return rgb.resize((target_w, target_h), resample=resample), (target_h // patch_size, target_w // patch_size)


def _aa_bilinear_weights(in_size, out_size):
    """(out_size, in_size) float32 matrix of PyTorch's antialiased bilinear resize along one axis
    (align_corners=False): a triangle filter widened by the scale when downsampling."""
    scale = in_size / out_size
    support = scale if scale >= 1.0 else 1.0
    invscale = 1.0 / scale if scale >= 1.0 else 1.0
    weights = np.zeros((out_size, in_size), dtype=np.float64)
    for i in range(out_size):
        center = scale * (i + 0.5)
        xmin = max(int(center - support + 0.5), 0)
        xmax = min(int(center + support + 0.5), in_size)
        xs = np.arange(xmin, xmax, dtype=np.float64)
        wt = np.maximum(0.0, 1.0 - np.abs((xs - center + 0.5) * invscale))
        total = wt.sum()
        if total != 0:
            wt = wt / total
        weights[i, xmin:xmax] = wt
    return weights.astype(np.float32)


_weight_cache = {}


def _weights(in_size, out_size):
    key = (in_size, out_size)
    weights = _weight_cache.get(key)
    if weights is None:
        weights = _weight_cache[key] = _aa_bilinear_weights(in_size, out_size)
    return weights


def resize_positional_embeddings_np(grid, height, width, max_length):
    """grid: (g, g, dim) float32 base position embeddings. Returns (max_length, dim) float32: the grid resized
    to (height, width) patches (rows flattened in row-major order), padded up to max_length with the first
    resized row, like Siglip2VisionEmbeddings.resize_positional_embeddings.

    This is the mathematically correct resize. PyTorch 2.14.1 on the CPU gives every output row the weights of
    row 0 when the output is one patch wide and the height is resampled too (aspect ratios of about 128:1 and
    beyond); that quirk is not reproduced."""
    g0, g1, dim = grid.shape
    wh = _weights(g0, height)  # (height, g0)
    ww = _weights(g1, width)  # (width, g1)
    tmp = np.einsum("hy,yxd->hxd", wh, grid, optimize=True)  # (height, g1, dim)
    out = np.einsum("wx,hxd->hwd", ww, tmp, optimize=True)  # (height, width, dim)
    out = out.reshape(height * width, dim).astype(np.float32)
    result = np.empty((max_length, dim), dtype=np.float32)
    result[: height * width] = out
    result[height * width:] = out[0]
    return result


class PositionEmbeddingCache:
    """The resized position embeddings of one model per (rows, cols) patch grid, least recently used first out.
    Thread-safe: the indexer's worker threads ask for them while preparing images. The arrays are shared and
    read-only (copy before changing one)."""

    def __init__(self, grid, max_length, capacity=64):
        self.grid = np.ascontiguousarray(grid, dtype=np.float32)
        self.max_length = int(max_length)
        self.capacity = max(1, int(capacity))
        self._items = OrderedDict()
        self._lock = threading.Lock()

    def get(self, height, width):
        key = (int(height), int(width))
        if key[0] * key[1] > self.max_length:
            raise ValueError(f"A {key[0]}x{key[1]} patch grid does not fit max_num_patches={self.max_length}")
        with self._lock:
            cached = self._items.get(key)
            if cached is not None:
                self._items.move_to_end(key)
                return cached
        # Computed outside the lock (two threads may compute the same grid once: harmless)
        value = resize_positional_embeddings_np(self.grid, key[0], key[1], self.max_length)
        value.setflags(write=False)
        with self._lock:
            self._items[key] = value
            self._items.move_to_end(key)
            while len(self._items) > self.capacity:
                self._items.popitem(last=False)
        return value

    def __len__(self):
        return len(self._items)
