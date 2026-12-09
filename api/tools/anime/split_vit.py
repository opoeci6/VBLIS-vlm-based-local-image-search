"""Split the official WD v3 ViT tagger into the files VBLIS downloads (docs/anime-build-spec.md, "The asset files").

Usage (from the repository root; two venvs, because no single one has both safetensors and onnx):

  api/.venv/Scripts/python.exe -I api/tools/anime/split_vit.py --only torch ^
      --source .cache/anime/models/SmilingWolf__wd-vit-tagger-v3 --out .cache/anime/assets
  .cache/anime/ort-venv/Scripts/python.exe -I api/tools/anime/split_vit.py --only onnx ^
      --source .cache/anime/models/SmilingWolf__wd-vit-tagger-v3 --out .cache/anime/assets

  --source  folder with model.safetensors, model.onnx and selected_tags.csv (read only)
  --out     output folder (created)
  --only    torch: vit.safetensors + head.npz (needs numpy, safetensors); onnx: vit.onnx (needs numpy, onnx,
            onnxruntime). Without it both run, which needs a venv that has all of them.

Output:
  vit.safetensors  the ViT without its head, float16, timm names (patch_embed.proj.*, pos_embed, blocks.N.*, norm.*)
  head.npz         weight float16 [K,768], bias float32 [K], tag_ids int64 [K], sha (SHA-256 of model.safetensors):
                   the category-4 (character) rows of selected_tags.csv, in file order
  vit.onnx         the official graph cut after /core_model/ReduceMean, float16 inside, float32 input `input`
                   [N,448,448,3] (BGR, 0..255) and float32 output `description` [N,768]
"""
import argparse
import csv
import hashlib
import json
import sys
import time
from pathlib import Path

import numpy as np

FEATURE_DIM = 768
INPUT_SIZE = 448
CHARACTER_CATEGORY = "4"
OUTPUT_NAME = "description"
HEAD_NODE_SUFFIX = "head/Gemm"
BLOCK_PARTS = ("norm1.weight", "norm1.bias", "attn.qkv.weight", "attn.qkv.bias", "attn.proj.weight", "attn.proj.bias",
               "norm2.weight", "norm2.bias", "mlp.fc1.weight", "mlp.fc1.bias", "mlp.fc2.weight", "mlp.fc2.bias")


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def expected_vit_names(depth: int) -> set:
    names = {"patch_embed.proj.weight", "patch_embed.proj.bias", "pos_embed", "norm.weight", "norm.bias"}
    names.update(f"blocks.{i}.{part}" for i in range(depth) for part in BLOCK_PARTS)
    return names


# ---------------------------------------------------------------- vit.safetensors + head.npz

def build_torch_part(source: Path, out: Path):
    from safetensors.numpy import load_file, save_file
    weights = source / "model.safetensors"
    state = load_file(str(weights))
    head_weight, head_bias = state.pop("head.weight"), state.pop("head.bias")
    depth = 1 + max(int(k.split(".")[1]) for k in state if k.startswith("blocks."))
    wanted = expected_vit_names(depth)
    if set(state) != wanted:
        raise SystemExit(f"{weights.name}: unexpected weights {sorted(set(state) ^ wanted)[:10]}")
    if state["pos_embed"].shape != (1, (INPUT_SIZE // 16) ** 2, FEATURE_DIM):
        raise SystemExit(f"{weights.name}: pos_embed is {state['pos_embed'].shape}, not a 448 x 448 ViT of width 768")
    vit = {k: np.ascontiguousarray(v.astype(np.float16)) for k, v in state.items()}
    for k, v in vit.items():
        if not np.isfinite(v).all():
            raise SystemExit(f"{k} is not finite in float16")
    save_file(vit, str(out / "vit.safetensors"), metadata={"format": "pt"})

    with open(source / "selected_tags.csv", encoding="utf-8", newline="") as f:
        rows = list(csv.DictReader(f))
    columns = [i for i, r in enumerate(rows) if r["category"] == CHARACTER_CATEGORY]
    if head_weight.shape[0] != len(rows):
        raise SystemExit(f"the head has {head_weight.shape[0]} rows, selected_tags.csv {len(rows)}")
    weight16 = head_weight[columns].astype(np.float16)
    if not np.isfinite(weight16).all():
        raise SystemExit("the head is not finite in float16")
    np.savez(out / "head.npz", weight=weight16, bias=head_bias[columns].astype(np.float32),
             tag_ids=np.array([int(rows[i]["tag_id"]) for i in columns], dtype=np.int64),
             sha=np.array(sha256_file(weights)))
    print(f"[split_vit] vit.safetensors ({len(vit)} tensors, {depth} blocks), head.npz ({len(columns)} characters)")


# ---------------------------------------------------------------- vit.onnx

def rename_value(graph, old: str, new: str):
    """Rename a value everywhere in the graph (the internal name has slashes; the product asks for `description`)."""
    for node in graph.node:
        for i, name in enumerate(node.input):
            if name == old:
                node.input[i] = new
        for i, name in enumerate(node.output):
            if name == old:
                node.output[i] = new
    for info in list(graph.output) + list(graph.value_info):
        if info.name == old:
            info.name = new


def sort_nodes(graph):
    """Put the nodes in topological order (the float16 converter appends its Cast nodes at the end, which ONNX
    Runtime accepts and the ONNX checker does not)."""
    known = {i.name for i in graph.input} | {i.name for i in graph.initializer} | {""}
    pending, ordered = list(graph.node), []
    while pending:
        ready = [n for n in pending if all(name in known for name in n.input)]
        if not ready:
            raise SystemExit(f"the graph has a cycle or a missing input at {pending[0].name}")
        for node in ready:
            known.update(node.output)
        ordered.extend(ready)
        ready_ids = {id(n) for n in ready}
        pending = [n for n in pending if id(n) not in ready_ids]
    copies = [type(graph.node[0])() for _ in ordered]
    for copy, node in zip(copies, ordered):
        copy.CopyFrom(node)
    del graph.node[:]
    graph.node.extend(copies)


def build_onnx_part(source: Path, out: Path):
    import onnx
    import onnx.shape_inference
    import onnx.utils
    from onnxruntime.transformers.float16 import convert_float_to_float16

    model = onnx.load(str(source / "model.onnx"))
    graph = model.graph
    heads = [n for n in graph.node if n.name.endswith(HEAD_NODE_SUFFIX)]
    if len(heads) != 1:
        raise SystemExit(f"expected one node ending in {HEAD_NODE_SUFFIX}, found {len(heads)}")
    cut = heads[0].input[0]
    input_name = graph.input[0].name
    print(f"[split_vit] input {input_name}, cut at {cut}")
    extractor = onnx.utils.Extractor(onnx.shape_inference.infer_shapes(model))  # it needs the types of the values
    cut_model = extractor.extract_model([input_name], [cut])
    del model, extractor
    small = convert_float_to_float16(cut_model, keep_io_types=True)  # float32 in and out, float16 inside
    rename_value(small.graph, cut, OUTPUT_NAME)
    sort_nodes(small.graph)
    onnx.checker.check_model(small)
    path = out / "vit.onnx"
    onnx.save(small, str(path))
    print(f"[split_vit] vit.onnx {path.stat().st_size / 1e6:.1f} MB")
    check_onnx(path)


def check_onnx(path: Path):
    """The file loads on the CPU and answers a white picture with a finite [1,768] float32 `description`."""
    import onnxruntime as ort
    session = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    inputs, outputs = session.get_inputs(), session.get_outputs()
    if [i.name for i in inputs] != ["input"] or [o.name for o in outputs] != [OUTPUT_NAME]:
        raise SystemExit(f"unexpected graph: inputs {[i.name for i in inputs]}, outputs {[o.name for o in outputs]}")
    if inputs[0].type != "tensor(float)" or outputs[0].type != "tensor(float)":
        raise SystemExit(f"the input and output must be float32, not {inputs[0].type} / {outputs[0].type}")
    start = time.perf_counter()
    result = session.run([OUTPUT_NAME], {"input": np.full((1, INPUT_SIZE, INPUT_SIZE, 3), 255, np.float32)})[0]
    if result.shape != (1, FEATURE_DIM) or not np.isfinite(result).all():
        raise SystemExit(f"a white picture gave {result.shape}, finite: {bool(np.isfinite(result).all())}")
    print(f"[split_vit] vit.onnx check: input {inputs[0].shape}, output {outputs[0].shape}, "
          f"one picture in {time.perf_counter() - start:.1f} s")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--source", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--only", choices=("torch", "onnx"))
    args = parser.parse_args(argv)
    args.out.mkdir(parents=True, exist_ok=True)
    if args.only in (None, "torch"):
        build_torch_part(args.source, args.out)
    if args.only in (None, "onnx"):
        build_onnx_part(args.source, args.out)
    print(json.dumps({p.name: p.stat().st_size for p in sorted(args.out.iterdir()) if p.is_file()}))


if __name__ == "__main__":
    sys.exit(main())
