"""Export a VBLIS model (SigLIP 2, SigLIP 2 naflex or CLIP) to ONNX: one fp32 graph per tower, external weights.

Usage (from the repository root, in the export venv described in api/tools/export-requirements.txt):

  CUDA_VISIBLE_DEVICES=-1 .cache/export-venv/Scripts/python.exe -X utf8 -I api/tools/export_onnx.py ^
      --source api/models/hub/models--google--siglip2-base-patch16-224/snapshots/<sha> ^
      --hf-repo opoeci6/siglip2-base-patch16-224-onnx ^
      --out .cache/onnx-final/siglip2-base-patch16-224-onnx --verify

  --source    local snapshot folder of the source model (read only; it is loaded with local_files_only=True)
  --repo-id   source repo id (default: from the hub folder name models--<org>--<name>)
  --revision  source revision (default: the snapshot folder name)
  --hf-repo   Hugging Face repo the folder is meant for (written into the model card)
  --out       output folder (must not exist or be empty)
  --verify    compare ONNX Runtime (CPU EP) with the torch model on generated images and texts and fail
              unless every cosine is >= 0.99999
  --threads   CPU threads for torch and ONNX Runtime (default 6)

Output folder (the folder is uploaded as it is):
  vision.onnx + vision.onnx.data, text.onnx + text.onnx.data   fp32, dynamic batch, opset 18
  config.json, preprocessor_config.json, tokenizer files       copied unchanged
  pos_embedding_grid.npy                                       naflex models only
  vblis_onnx.json                                              manifest (schema 1) with the SHA-256 of every other file
  README.md, LICENSE                                           model card and licence text

What the graphs compute:
  The un-normalised feature, selected exactly like api/model_manager.py does (get_image_features /
  get_text_features -> image_embeds / text_embeds, else pooler_output, else the first tuple item); the app
  L2-normalises it. The graph inputs are the keys the processor produces for the tower. The outputs are called
  image_features and text_features (ONNX Runtime rejects an output named "embedding").

Naflex models (N2): the vision graph takes the already resized position embeddings (batch, max_num_patches, dim)
  as the input position_embeddings instead of spatial_shapes. They are computed outside the graph from
  pos_embedding_grid.npy with naflex_np.resize_positional_embeddings_np.

Two fixes are applied to every graph: Reshape allowzero is set to 0 (the dynamo exporter writes 1 and DirectML
fails on it; the export fails if a Reshape shape is computed or holds a literal 0), and the output names are checked.
"""
import argparse
import gc
import hashlib
import json
import os
import shutil
import sys
import time
from pathlib import Path

os.environ["CUDA_VISIBLE_DEVICES"] = "-1"
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

for _stream in (sys.stdout, sys.stderr):
    _stream.reconfigure(encoding="utf-8", errors="replace")

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))  # python -I does not put the script folder on sys.path

import numpy as np  # noqa: E402
import torch  # noqa: E402

import naflex_np  # noqa: E402

TOOL_NAME = "api/tools/export_onnx.py"
SCHEMA = 1
OPSET = 18
MAX_BATCH = 256
COSINE_THRESHOLD = 0.99999
APP_URL = "https://github.com/opoeci6/VBLIS-vlm-based-local-image-search"

COPY_FILES = ["config.json", "preprocessor_config.json", "tokenizer.json", "tokenizer.model", "tokenizer_config.json",
              "special_tokens_map.json", "merges.txt", "vocab.json", "added_tokens.json"]
OUTPUT_NAMES = {"vision": "image_features", "text": "text_features"}  # "embedding" collides with an internal value name
ALIASES = {"position_embeddings": "spatial_shapes"}  # naflex: the model's spatial_shapes argument carries them
GRID_FILE = "pos_embedding_grid.npy"
LICENSES = {  # family -> (SPDX-style id for the model card, file in api/tools/licenses, display name)
    "siglip2": ("apache-2.0", "Apache-2.0.txt", "Apache License 2.0"),
    "clip": ("mit", "MIT-OpenAI-CLIP.txt", "MIT License"),
}


class ExportError(RuntimeError):
    pass


# ---------------------------------------------------------------- model helpers

def pick_output(out, tower):
    """The same selection as ModelManager._embed_chunk (vision) / embed_text_query (text)."""
    attrs = ("image_embeds", "pooler_output") if tower == "vision" else ("text_embeds", "pooler_output")
    for name in attrs:
        if hasattr(out, name):
            return getattr(out, name)
    if isinstance(out, (list, tuple)):
        return out[0]
    return out


class TowerWrapper(torch.nn.Module):
    """get_image_features / get_text_features with named inputs; returns the un-normalised feature."""

    def __init__(self, model, tower, input_names):
        super().__init__()
        self.model = model
        self.tower = tower
        self.input_names = list(input_names)

    def forward(self, inputs):
        kwargs = {ALIASES.get(n, n): a for n, a in zip(self.input_names, inputs)}
        fn = self.model.get_image_features if self.tower == "vision" else self.model.get_text_features
        return pick_output(fn(**kwargs), self.tower)


class PositionOnlyEmbeddings(torch.nn.Module):
    """Naflex: replaces Siglip2VisionEmbeddings. The second forward argument (normally spatial_shapes) carries the
    already resized and padded position embeddings (batch, max_num_patches, dim)."""

    def __init__(self, original):
        super().__init__()
        self.patch_embedding = original.patch_embedding

    def forward(self, pixel_values, position_embeddings):
        target_dtype = self.patch_embedding.weight.dtype
        return self.patch_embedding(pixel_values.to(dtype=target_dtype)) + position_embeddings


def text_max_length(model):
    """The same as ModelManager._text_max_length."""
    config = getattr(model, "config", None)
    text_config = getattr(config, "text_config", config)
    positions = getattr(text_config, "max_position_embeddings", None)
    return positions if isinstance(positions, int) else None


def is_naflex(model):
    return type(model).__name__ == "Siglip2Model"


def model_family(model):
    model_type = model.config.model_type
    if model_type in ("siglip", "siglip2"):
        return "siglip2"
    if model_type == "clip":
        return "clip"
    raise ExportError(f"unsupported model type {model_type!r} (expected siglip, siglip2 or clip)")


def score_param(model, name):
    value = getattr(model, name, None)
    return None if value is None else float(value.detach().float().reshape(-1)[0].item())


def tokenize_text(processor, text, max_length, return_tensors):
    """The same preprocessing as ModelManager.embed_text_query."""
    return processor(text=text.lower(), return_tensors=return_tensors, padding="max_length",
                     truncation=max_length is not None, max_length=max_length)


def blob_image(rng, width, height):
    """A smooth random picture (low resolution noise scaled up) of the given size."""
    from PIL import Image

    small = Image.fromarray(rng.integers(0, 256, (6, 8, 3), dtype=np.uint8), "RGB")
    return small.resize((width, height), resample=Image.BICUBIC)


def example_inputs(processor, model, tower, batch=2):
    """(names, tensors) = the processor's keys for this tower, as a batch of random examples."""
    rng = np.random.default_rng(0)
    if tower == "vision":
        images = [blob_image(rng, 300 - 29 * i, 200 + 37 * i) for i in range(batch)]
        inputs = processor(images=images, return_tensors="pt")
    else:
        inputs = tokenize_text(processor, "a photo of a cat", text_max_length(model), "pt")
        if batch > 1:
            more = [tokenize_text(processor, "stadt am meer bei nacht", text_max_length(model), "pt")] * (batch - 1)
            inputs = {k: torch.cat([inputs[k]] + [m[k] for m in more]) for k in inputs}
    names = list(inputs.keys())
    return names, [inputs[k] for k in names]


# ---------------------------------------------------------------- graph post-processing and description

def _walk_graphs(graph):
    import onnx

    yield graph
    for node in graph.node:
        for attr in node.attribute:
            if attr.type == onnx.AttributeProto.GRAPH:
                yield from _walk_graphs(attr.g)
            elif attr.type == onnx.AttributeProto.GRAPHS:
                for sub in attr.graphs:
                    yield from _walk_graphs(sub)


def fix_reshape_allowzero(path):
    """Set Reshape allowzero=0 where that gives identical results; returns how many nodes were changed.

    allowzero=1 only differs from 0 when the target shape holds a literal 0. The dynamo exporter writes 1 on every
    Reshape and DirectML cannot run that (invalid argument at session creation, a crash at run time). A Reshape whose
    shape is computed (not an initializer or Constant) or holds a literal 0 makes the export fail."""
    import onnx
    from onnx import numpy_helper

    model = onnx.load(str(path), load_external_data=False)
    graphs = list(_walk_graphs(model.graph))
    constants = {}
    for graph in graphs:
        for init in graph.initializer:
            constants[init.name] = init
        for node in graph.node:
            if node.op_type == "Constant" and node.domain in ("", "ai.onnx"):
                for attr in node.attribute:
                    if attr.name == "value":
                        constants[node.output[0]] = attr.t
                    elif attr.name == "value_ints":
                        constants[node.output[0]] = np.array(list(attr.ints), dtype=np.int64)
                    elif attr.name == "value_int":
                        constants[node.output[0]] = np.array([attr.i], dtype=np.int64)
    changed, problems = 0, []
    for graph in graphs:
        for node in graph.node:
            if node.op_type != "Reshape":
                continue
            flag = [a for a in node.attribute if a.name == "allowzero"]
            if not flag or flag[0].i == 0:
                continue
            const = constants.get(node.input[1])
            if const is not None and not isinstance(const, np.ndarray):
                const = None if const.data_location == onnx.TensorProto.EXTERNAL else numpy_helper.to_array(const)
            if const is None:
                problems.append(f"Reshape '{node.name}' has a computed shape input '{node.input[1]}'")
            elif (const == 0).any():
                problems.append(f"Reshape '{node.name}' has a literal 0 in its shape {const.tolist()}")
            else:
                flag[0].i = 0
                changed += 1
    if problems:
        raise ExportError("cannot set Reshape allowzero=0 safely in " + Path(path).name + ":\n  " + "\n  ".join(problems[:10]))
    if changed:
        onnx.save(model, str(path))  # the weights stay in the external data file, the graph only references them
    remaining = sum(1 for g in _walk_graphs(onnx.load(str(path), load_external_data=False).graph) for n in g.node
                    if n.op_type == "Reshape" and any(a.name == "allowzero" and a.i != 0 for a in n.attribute))
    if remaining:
        raise ExportError(f"{remaining} Reshape nodes in {Path(path).name} still have allowzero=1")
    return changed


def describe_graph(path):
    """Inputs and outputs of a graph file: name, numpy dtype name, shape (symbolic dimensions as strings)."""
    import onnx

    model = onnx.load(str(path), load_external_data=False)

    def dims(value):
        shape = value.type.tensor_type.shape
        return [d.dim_param if d.dim_param else (d.dim_value if d.HasField("dim_value") else None) for d in shape.dim]

    def describe(values):
        return [{"name": v.name,
                 "dtype": np.dtype(onnx.helper.tensor_dtype_to_np_dtype(v.type.tensor_type.elem_type)).name,
                 "shape": dims(v)} for v in values]

    return {"inputs": describe(model.graph.input), "outputs": describe(model.graph.output)}


# ---------------------------------------------------------------- export

def export_tower(model, processor, tower, out_dir):
    """Exports one tower; returns (graph input names, processor keys, grid or None, number of Reshape fixes)."""
    names, tensors = example_inputs(processor, model, tower)
    processor_keys = list(names)
    grid = None
    original_embeddings = None
    vision_model = None
    try:
        if tower == "vision" and is_naflex(model):
            vision_model = model.vision_model
            original_embeddings = vision_model.embeddings
            size = original_embeddings.position_embedding_size
            grid = original_embeddings.position_embedding.weight.detach().float().reshape(size, size, -1).numpy().copy()
            max_patches = tensors[names.index("pixel_values")].shape[1]
            vision_model.embeddings = PositionOnlyEmbeddings(original_embeddings)
            names = [n if n != "spatial_shapes" else "position_embeddings" for n in names]
            tensors = [torch.randn(len(tensors[0]), max_patches, grid.shape[-1]) if n == "position_embeddings" else t
                       for n, t in zip(names, tensors)]
        wrapper = TowerWrapper(model, tower, names).eval()
        path = out_dir / f"{tower}.onnx"
        batch = torch.export.Dim("batch", min=1, max=MAX_BATCH)
        dynamic_shapes = (tuple({0: batch} for _ in names),)
        started = time.time()
        with torch.no_grad():
            program = torch.onnx.export(wrapper, (tuple(tensors),), dynamo=True, opset_version=OPSET,
                                        dynamic_shapes=dynamic_shapes, input_names=names,
                                        output_names=[OUTPUT_NAMES[tower]], external_data=True, optimize=True, f=str(path))
        del program
        print(f"  {tower}: exported in {time.time() - started:.1f}s", flush=True)
    finally:
        if original_embeddings is not None:
            vision_model.embeddings = original_embeddings  # the torch model stays as the app runs it
    if not Path(str(path) + ".data").exists():
        raise ExportError(f"{tower}.onnx.data was not written (external data expected)")
    fixes = fix_reshape_allowzero(path)
    graph = describe_graph(path)
    got_inputs = [i["name"] for i in graph["inputs"]]
    got_outputs = [o["name"] for o in graph["outputs"]]
    if got_inputs != names:
        raise ExportError(f"{tower}: graph inputs {got_inputs} differ from the expected {names}")
    if got_outputs != [OUTPUT_NAMES[tower]]:
        raise ExportError(f"{tower}: graph outputs {got_outputs}, expected {[OUTPUT_NAMES[tower]]}")
    gc.collect()
    return processor_keys, grid, fixes, graph


# ---------------------------------------------------------------- verification

ONNX_NP_DTYPES = {"tensor(float)": np.float32, "tensor(int64)": np.int64, "tensor(int32)": np.int32,
                  "tensor(float16)": np.float16, "tensor(bool)": np.bool_}


def l2(a):
    a = np.asarray(a, dtype=np.float64)
    return a / np.linalg.norm(a, axis=-1, keepdims=True)


def verify_sizes():
    """12 picture sizes (width, height): square, wide, tall, small, large and odd sizes."""
    return [(224, 224), (640, 480), (480, 640), (1024, 256), (256, 1024), (96, 64), (1920, 1080), (1080, 1920),
            (333, 777), (700, 700), (1500, 400), (400, 1500)]


def verify_texts():
    long_text = " ".join(["a quiet street at dusk with warm lights and people walking home after work"] * 6)
    return ["a photo of a cat", "A DOG running on the beach", "sunset over the mountains", "stadt am meer bei nacht",
            "一只猫坐在沙发上", "海边的日落", "two children playing football in the park", long_text]


def verify_export(model, processor, out_dir, naflex, grid, threads):
    """ONNX Runtime CPU EP vs the torch model on generated pictures and texts. Returns the summary dict."""
    import onnxruntime as ort
    from PIL import Image

    options = ort.SessionOptions()
    options.intra_op_num_threads = threads
    max_length = text_max_length(model)
    rng = np.random.default_rng(1234)
    rows = []  # (kind, label, cosine, max abs diff of the normalised vectors, same processor inputs)

    def feed_for(session, batch):
        return {i.name: np.ascontiguousarray(batch[i.name]).astype(ONNX_NP_DTYPES[i.type], copy=False)
                for i in session.get_inputs()}

    # ---- images: the same preprocessing as ModelManager.prepare_image (exact PIL pre-resize on naflex models)
    prepared = []  # (label, torch inputs, numpy inputs)
    for width, height in verify_sizes():
        rgb = blob_image(rng, width, height).convert("RGB")
        image, expected = rgb, None
        if naflex:
            pre = naflex_np.exact_naflex_resize(rgb, naflex["patch_size"], naflex["max_num_patches"], naflex["resample"])
            if pre is not None:
                image, expected = pre
        pt = processor(images=[image], return_tensors="pt")
        if naflex and expected is not None and tuple(int(v) for v in pt["spatial_shapes"][0].tolist()) != expected:
            image = rgb  # the same belt and braces as the app
            pt = processor(images=[image], return_tensors="pt")
        np_inputs = dict(processor(images=[image], return_tensors="np"))
        prepared.append((f"{width}x{height}", pt, np_inputs))

    session = ort.InferenceSession(str(out_dir / "vision.onnx"), sess_options=options, providers=["CPUExecutionProvider"])
    batches = []
    for _, _, np_inputs in prepared:
        batches.append(np_inputs)
    batch = {k: np.concatenate([b[k] for b in batches]) for k in batches[0]}
    if naflex:
        batch["position_embeddings"] = np.stack([
            naflex_np.resize_positional_embeddings_np(grid, int(h), int(w), naflex["max_num_patches"])
            for h, w in batch["spatial_shapes"]])
    onnx_batch = l2(session.run(None, feed_for(session, batch))[0])
    single = {k: v[:1] for k, v in batch.items()}
    onnx_single = l2(session.run(None, feed_for(session, single))[0])
    del session
    gc.collect()
    with torch.no_grad():
        for index, (label, pt, np_inputs) in enumerate(prepared):
            reference = pick_output(model.get_image_features(**pt), "vision")
            reference = l2(reference.float().numpy())
            same = all(np.array_equal(pt[k].numpy(), np_inputs[k]) for k in np_inputs)
            rows.append(("image", label, float((reference * onnx_batch[index:index + 1]).sum()),
                         float(np.abs(reference - onnx_batch[index:index + 1]).max()), same))
            if index == 0:
                rows.append(("image", label + " (batch 1)", float((reference * onnx_single).sum()),
                             float(np.abs(reference - onnx_single).max()), same))

    # ---- texts: the same preprocessing as ModelManager.embed_text_query
    session = ort.InferenceSession(str(out_dir / "text.onnx"), sess_options=options, providers=["CPUExecutionProvider"])
    texts = verify_texts()
    pts = [tokenize_text(processor, t, max_length, "pt") for t in texts]
    nps = [dict(tokenize_text(processor, t, max_length, "np")) for t in texts]
    batch = {k: np.concatenate([n[k] for n in nps]) for k in nps[0]}
    onnx_batch = l2(session.run(None, feed_for(session, batch))[0])
    onnx_single = l2(session.run(None, feed_for(session, {k: v[:1] for k, v in batch.items()}))[0])
    del session
    gc.collect()
    tokenizer = getattr(processor, "tokenizer", None)
    with torch.no_grad():
        for index, text in enumerate(texts):
            reference = pick_output(model.get_text_features(**pts[index]), "text")
            reference = l2(reference.float().numpy())
            same = all(np.array_equal(pts[index][k].numpy(), nps[index][k]) for k in nps[index])
            n_tokens = len(tokenizer(text.lower())["input_ids"]) if tokenizer is not None else 0
            label = (text if len(text) <= 28 else text[:25] + "...") + (f" ({n_tokens} tokens)" if n_tokens else "")
            rows.append(("text", label, float((reference * onnx_batch[index:index + 1]).sum()),
                         float(np.abs(reference - onnx_batch[index:index + 1]).max()), same))
            if index == 0:
                rows.append(("text", label + " (batch 1)", float((reference * onnx_single).sum()),
                             float(np.abs(reference - onnx_single).max()), same))

    print("\nParity check: ONNX Runtime CPU EP vs torch (normalised features)")
    print(f"  {'kind':<6}{'input':<44}{'cosine':>12}{'max |diff|':>13}  same processor inputs")
    for kind, label, cosine, diff, same in rows:
        print(f"  {kind:<6}{label:<44}{cosine:>12.8f}{diff:>13.2e}  {'yes' if same else 'NO'}")
    worst = {k: min(r[2] for r in rows if r[0] == k) for k in ("image", "text")}
    print(f"  minimum cosine: images {worst['image']:.8f}, texts {worst['text']:.8f} (threshold {COSINE_THRESHOLD})\n", flush=True)
    result = {"threshold": COSINE_THRESHOLD, "images": sum(1 for r in rows if r[0] == "image" and "batch 1" not in r[1]),
              "texts": sum(1 for r in rows if r[0] == "text" and "batch 1" not in r[1]),
              "min_cosine_images": round(worst["image"], 8), "min_cosine_texts": round(worst["text"], 8),
              "provider": "CPUExecutionProvider", "onnxruntime": ort.__version__}
    if min(worst.values()) < COSINE_THRESHOLD:
        raise ExportError(f"parity check failed: minimum cosine {min(worst.values()):.8f} < {COSINE_THRESHOLD}")
    return result


# ---------------------------------------------------------------- files, manifest, model card

def sha256_of(path, chunk=16 << 20):
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(chunk), b""):
            digest.update(block)
    return digest.hexdigest()


def file_entries(out_dir, skip=()):
    """[{path, size, sha256}] of every file below out_dir except the names in skip."""
    entries = []
    for p in sorted(out_dir.rglob("*")):
        if p.is_file() and p.relative_to(out_dir).as_posix() not in skip:
            entries.append({"path": p.relative_to(out_dir).as_posix(), "size": p.stat().st_size, "sha256": sha256_of(p)})
    return entries


def identity(source, repo_id, revision):
    folder = source.parent.parent.name  # models--org--name
    if folder.startswith("models--") and source.parent.name == "snapshots":
        derived = folder[len("models--"):].replace("--", "/", 1)
    else:
        derived = None
    repo_id = repo_id or derived
    if not repo_id:
        raise ExportError("--repo-id is needed: the source folder is not a Hugging Face hub snapshot")
    return repo_id, revision or source.name


def shape_text(shape):
    return "(" + ", ".join(str(d) for d in shape) + ")"


def render_readme(manifest, files):
    family = manifest["family"]
    license_id, _, license_name = LICENSES[family]
    repo, revision, hf_repo = manifest["source"]["repo"], manifest["source"]["revision"], manifest["hf_repo"]
    naflex = manifest["naflex"]
    towers = manifest["towers"]
    tag = "siglip2" if family == "siglip2" else "clip"
    max_length = manifest["text_max_length"]
    dim = manifest["embedding_dim"]
    title = hf_repo.split("/")[-1]
    out = []
    out.append(f"---\nlicense: {license_id}\nbase_model: {repo}\nlibrary_name: onnx\ntags:\n- onnx\n- {tag}\n- vblis\n"
               f"pipeline_tag: zero-shot-image-classification\n---\n")
    out.append(f"# {title}\n")
    out.append(f"This is an ONNX conversion of [`{repo}`](https://huggingface.co/{repo}) at revision `{revision}`, "
               f"made with `{TOOL_NAME}` from [VBLIS]({APP_URL}) for use in the VBLIS app. "
               f"It is **not an official release** of {'Google' if family == 'siglip2' else 'OpenAI'}. "
               "The weights are unchanged (fp32 values of the source model).\n")
    out.append("## What was changed\n")
    changes = [
        f"The vision tower and the text tower are two separate graphs (`vision.onnx`, `text.onnx`), converted with the "
        f"PyTorch dynamo exporter (`torch.onnx.export(..., dynamo=True)`), ONNX opset {OPSET}, fp32, dynamic batch size. "
        "The weights are stored in `vision.onnx.data` and `text.onnx.data`.",
        "Every `Reshape` node has `allowzero=0` instead of the exporter's `allowzero=1`. The result is the same, because "
        "no reshape shape contains a literal 0. The export fails if one does.",
        "The graphs return the **un-normalised** features (`image_features`, `text_features`). L2-normalise them "
        "before comparing.",
    ]
    if naflex:
        changes.append(
            "The position embeddings of the vision tower are resized outside the graph. The graph takes them as the "
            "input `position_embeddings` instead of `spatial_shapes`. They come from the base grid in "
            f"`{GRID_FILE}` (shape {shape_text(naflex['grid_shape'])}, float32): resize the grid to the "
            "(rows, cols) given by the processor's `spatial_shapes` with an antialiased bilinear resize "
            "(`align_corners=False`, like `torch.nn.functional.interpolate(mode=\"bilinear\", antialias=True)`), "
            f"flatten it row by row, and pad to {naflex['max_num_patches']} rows by repeating the first row. "
            "A numpy version is `resize_positional_embeddings_np` in "
            f"[`api/tools/naflex_np.py`]({APP_URL}/blob/main/api/tools/naflex_np.py).")
    out.extend(f"- {c}" for c in changes)
    out.append("\nNo other change was made to the model. `config.json`, `preprocessor_config.json` and the tokenizer files "
               "are copied unchanged from the source.\n")
    out.append("## Inputs and outputs\n")
    for tower in ("vision", "text"):
        info = towers[tower]
        out.append(f"**{tower}.onnx**\n")
        out.append("| | name | dtype | shape | note |\n|---|---|---|---|---|")
        for i in info["inputs"]:
            note = "from the processor" if i["source"] == "processor" else f"computed from `{GRID_FILE}` and `spatial_shapes`"
            out.append(f"| input | `{i['name']}` | {i['dtype']} | {shape_text(i['shape'])} | {note} |")
        for o in info["outputs"]:
            out.append(f"| output | `{o['name']}` | {o['dtype']} | {shape_text(o['shape'])} | un-normalised, {dim} values per item |")
        out.append("")
    prep = [f"Text is lower-cased, tokenised with `padding=\"max_length\"` and truncated to {max_length} tokens."
            if max_length else "Text is lower-cased and tokenised."]
    if naflex:
        prep.append(f"The processor resizes a picture to at most {naflex['max_num_patches']} patches of "
                    f"{naflex['patch_size']}x{naflex['patch_size']} pixels; `spatial_shapes` holds the resulting (rows, cols).")
    if manifest["logit_scale"] is not None:
        prep.append("`logit_scale` and `logit_bias` of the source model are stored in `vblis_onnx.json`; "
                    "the SigLIP score is `sigmoid(exp(logit_scale) * cosine + logit_bias)`.")
    out.append(" ".join(prep) + "\n")
    out.append("## Usage\n")
    usage = [
        "```python", "import numpy as np", "import onnxruntime as ort", "from huggingface_hub import snapshot_download",
        "from PIL import Image", "from transformers import AutoProcessor", "",
        f'path = snapshot_download("{hf_repo}")',
        "processor = AutoProcessor.from_pretrained(path, use_fast=False)",
        'providers = ["CPUExecutionProvider"]',
        'vision = ort.InferenceSession(f"{path}/vision.onnx", providers=providers)',
        'text = ort.InferenceSession(f"{path}/text.onnx", providers=providers)', "",
        "def normalize(x):", "    return x / np.linalg.norm(x, axis=-1, keepdims=True)", "",
        'image = Image.open("photo.jpg").convert("RGB")',
    ]
    if naflex:
        usage += [
            'inputs = dict(processor(images=[image], return_tensors="np"))',
            f'grid = np.load(f"{{path}}/{GRID_FILE}")',
            'rows, cols = (int(v) for v in inputs["spatial_shapes"][0])',
            "# resize_positional_embeddings_np: see the link above",
            f'inputs["position_embeddings"] = resize_positional_embeddings_np(grid, rows, cols, {naflex["max_num_patches"]})[None]',
        ]
    else:
        usage += ['inputs = processor(images=[image], return_tensors="np")']
    usage += [
        "image_features = normalize(vision.run(None, {i.name: inputs[i.name] for i in vision.get_inputs()})[0])", "",
        f'tokens = processor(text="a photo of a cat".lower(), return_tensors="np", padding="max_length", truncation=True, max_length={max_length})',
        "text_features = normalize(text.run(None, {i.name: tokens[i.name] for i in text.get_inputs()})[0])", "",
        "print(image_features @ text_features.T)  # cosine similarity", "```", ""]
    out.extend(usage)
    out.append("## Files\n")
    out.append("| File | Size (bytes) | SHA-256 |\n|---|---|---|")
    for f in files:
        out.append(f"| `{f['path']}` | {f['size']} | `{f['sha256']}` |")
    out.append("\n`vblis_onnx.json` (the manifest, schema 1) lists the same files and the export settings; "
               "it also holds the SHA-256 of this README.\n")
    if manifest.get("verify"):
        v = manifest["verify"]
        out.append("## Parity check\n")
        out.append(f"ONNX Runtime {v['onnxruntime']} (CPU) against the PyTorch model on {v['images']} generated pictures and "
                   f"{v['texts']} texts: minimum cosine similarity {v['min_cosine_images']:.8f} (pictures) and "
                   f"{v['min_cosine_texts']:.8f} (texts).\n")
    out.append("## License\n")
    if family == "siglip2":
        out.append(f"The original model is released by Google under the {license_name}; this conversion is distributed under "
                   "the same licence (see `LICENSE`). The original model card and licence apply: "
                   f"https://huggingface.co/{repo}\n")
    else:
        out.append(f"The original model is released by OpenAI under the {license_name}, Copyright (c) 2021 OpenAI; this "
                   "conversion is distributed under the same licence (see `LICENSE`). The original model card and licence "
                   f"apply: https://huggingface.co/{repo}\n")
    return "\n".join(out)


# ---------------------------------------------------------------- main

def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--source", required=True, type=Path, help="local snapshot folder of the source model")
    parser.add_argument("--repo-id", help="source repo id (default: from the hub folder name)")
    parser.add_argument("--revision", help="source revision (default: the snapshot folder name)")
    parser.add_argument("--hf-repo", required=True, help="target Hugging Face repo, e.g. opoeci6/siglip2-base-patch16-224-onnx")
    parser.add_argument("--out", required=True, type=Path, help="output folder (must not exist or be empty)")
    parser.add_argument("--verify", action="store_true", help="compare ONNX Runtime with torch; fail below cosine 0.99999")
    parser.add_argument("--threads", type=int, default=6, help="CPU threads for torch and ONNX Runtime")
    args = parser.parse_args()

    source = args.source.resolve()
    if not (source / "config.json").is_file():
        raise ExportError(f"{source} has no config.json")
    repo, revision = identity(source, args.repo_id, args.revision)
    out_dir = args.out
    if out_dir.exists() and any(out_dir.iterdir()):
        raise ExportError(f"{out_dir} is not empty; delete it or pick another folder")
    out_dir.mkdir(parents=True, exist_ok=True)
    torch.set_num_threads(args.threads)

    import onnx
    import onnxscript
    import transformers
    from transformers import AutoModel, AutoProcessor

    print(f"Loading {repo} @ {revision} from {source}", flush=True)
    model = AutoModel.from_pretrained(str(source), local_files_only=True).eval().float()
    processor = AutoProcessor.from_pretrained(str(source), use_fast=False, local_files_only=True)
    if any(p.dtype != torch.float32 for p in model.parameters()):
        raise ExportError("the model has non-fp32 parameters after .float()")
    family = model_family(model)
    naflex_model = is_naflex(model)
    naflex = None
    if naflex_model:
        params = naflex_np.naflex_params(processor)
        if params is None:
            raise ExportError("a naflex model whose processor has no usable resize parameters")
        naflex = {"patch_size": params[0], "max_num_patches": params[1], "resample": params[2], "grid_file": GRID_FILE}

    towers = {}
    fixes = {}
    grid = None
    for tower in ("vision", "text"):
        print(f"Exporting the {tower} tower", flush=True)
        processor_keys, tower_grid, fixes[tower], graph = export_tower(model, processor, tower, out_dir)
        if tower_grid is not None:
            grid = tower_grid
        towers[tower] = {
            "file": f"{tower}.onnx", "data_file": f"{tower}.onnx.data", "processor_keys": processor_keys,
            "inputs": [{**i, "source": "app" if i["name"] == "position_embeddings" else "processor"} for i in graph["inputs"]],
            "outputs": graph["outputs"],
        }
        gc.collect()
    dims = {t: towers[t]["outputs"][0]["shape"][-1] for t in towers}
    if dims["vision"] != dims["text"] or not isinstance(dims["vision"], int):
        raise ExportError(f"embedding sizes differ or are dynamic: {dims}")
    for tower in towers:
        onnx.checker.check_model(str(out_dir / f"{tower}.onnx"))

    for name in COPY_FILES:
        if (source / name).exists():
            shutil.copyfile(source / name, out_dir / name)
    if grid is not None:
        np.save(out_dir / GRID_FILE, grid)
        naflex["grid_shape"] = list(grid.shape)
    license_id, license_file, _ = LICENSES[family]
    shutil.copyfile(HERE / "licenses" / license_file, out_dir / "LICENSE")

    verify = verify_export(model, processor, out_dir, naflex, grid, args.threads) if args.verify else None

    scale, bias = score_param(model, "logit_scale"), score_param(model, "logit_bias")
    if bias is None:
        scale = None  # no calibration (CLIP): the app falls back to the cosine
    manifest = {
        "schema": SCHEMA,
        "tool": TOOL_NAME,
        "source": {"repo": repo, "revision": revision},
        "hf_repo": args.hf_repo,
        "family": family,
        "model_type": model.config.model_type,
        "embedding_dim": dims["vision"],
        "text_max_length": text_max_length(model),
        "logit_scale": scale,
        "logit_bias": bias,
        "naflex": naflex,
        "opset": OPSET,
        "exporter": {"torch": torch.__version__, "transformers": transformers.__version__, "onnx": onnx.__version__,
                     "onnxscript": onnxscript.__version__},
        "postprocess": {"reshape_allowzero_set_to_0": fixes},
        "license": license_id,
        "towers": towers,
        "verify": verify,
    }
    (out_dir / "README.md").write_text(
        render_readme(manifest, file_entries(out_dir, skip=("README.md", "vblis_onnx.json"))), encoding="utf-8", newline="\n")
    manifest["files"] = file_entries(out_dir, skip=("vblis_onnx.json",))
    (out_dir / "vblis_onnx.json").write_text(json.dumps(manifest, indent=1, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
    total = sum(f["size"] for f in manifest["files"])
    print(f"Done: {out_dir} ({len(manifest['files']) + 1} files, {total / 2**20:.1f} MiB)")


if __name__ == "__main__":
    try:
        main()
    except ExportError as error:
        print(f"ERROR: {error}", file=sys.stderr)
        sys.exit(1)
