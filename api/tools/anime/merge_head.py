"""Append the trained new character rows to the official anime head: head.npz with K + C rows (round v0.10.0).

Usage (from the repository root; numpy only):

  api/.venv/Scripts/python.exe -I api/tools/anime/merge_head.py --base .cache/anime/assets/head.npz
      --rows rows.npz --tags new_characters.csv --out head-merged.npz

  --base  the official head.npz made by split_vit.py: weight float16 [K,768], bias float32 [K], tag_ids int64 [K], sha
  --rows  rows.npz made by train_new_rows.py: weight float16 [C,768], bias float32 [C], names [C] (Danbooru tags)
  --tags  CSV tag_id,name,category[,count] of the new characters (category 4 = character): gives each name its tag id
  --out   the merged head.npz

Output keys: weight, bias, tag_ids (the base rows first, unchanged, then the new rows in rows.npz order), origin
uint8 [K+C] (0 = a row of the official model, 1 = a row VBLIS trained), sha (copied from the base).

The tool refuses (exit code 1, nothing written) when a name of rows.npz is not in the CSV, a category is not 4, a tag
id is used twice or already belongs to the base, a shape or type is wrong, or a value is not finite.
"""
import argparse
import csv
import os
import sys
from collections import Counter
from pathlib import Path

import numpy as np

FEATURE_DIM = 768
CHARACTER_CATEGORY = "4"
ORIGIN_BASE = 0
ORIGIN_NEW = 1


def fail(message):
    raise SystemExit(f"error: {message}")


def load_base(path):
    with np.load(path) as z:
        missing = {"weight", "bias", "tag_ids", "sha"} - set(z.files)
        if missing:
            fail(f"{path} has no {', '.join(sorted(missing))}")
        if "origin" in z.files:
            fail(f"{path} already has an origin key: it is a merged head, not the official one")
        base = {k: z[k] for k in ("weight", "bias", "tag_ids", "sha")}
    k = len(base["tag_ids"])
    if base["weight"].shape != (k, FEATURE_DIM) or base["bias"].shape != (k,):
        fail(f"{path}: weight {base['weight'].shape}, bias {base['bias'].shape}, tag_ids {base['tag_ids'].shape} "
             f"do not fit ({FEATURE_DIM} wide)")
    if base["weight"].dtype != np.float16 or base["bias"].dtype != np.float32 or base["tag_ids"].dtype != np.int64:
        fail(f"{path}: expected float16 weight, float32 bias, int64 tag_ids, got "
             f"{base['weight'].dtype}, {base['bias'].dtype}, {base['tag_ids'].dtype}")
    if not np.isfinite(base["weight"]).all() or not np.isfinite(base["bias"]).all():
        fail(f"{path} has values that are not finite")
    if len(set(base["tag_ids"].tolist())) != k:
        fail(f"{path} lists a tag id twice")
    return base


def load_rows(path):
    with np.load(path) as z:
        missing = {"weight", "bias", "names"} - set(z.files)
        if missing:
            fail(f"{path} has no {', '.join(sorted(missing))}")
        weight, bias, names = z["weight"], z["bias"], [str(n) for n in z["names"]]
    c = len(names)
    if weight.shape != (c, FEATURE_DIM) or bias.shape != (c,):
        fail(f"{path}: weight {weight.shape}, bias {bias.shape}, {c} names do not fit ({FEATURE_DIM} wide)")
    if weight.dtype != np.float16 or bias.dtype != np.float32:
        fail(f"{path}: expected float16 weight and float32 bias, got {weight.dtype} and {bias.dtype}")
    if not np.isfinite(weight).all() or not np.isfinite(bias).all():
        fail(f"{path} has values that are not finite")
    return weight, bias, names


def read_tag_table(path, wanted):
    """{name: (tag id, category)} of the CSV rows whose name is in wanted; a name listed twice is an error."""
    table = {}
    with open(path, encoding="utf-8", newline="") as f:
        reader = csv.DictReader(f)
        if not {"tag_id", "name", "category"} <= set(reader.fieldnames or ()):
            fail(f"{path}: the header must have tag_id, name, category")
        for number, row in enumerate(reader, 2):
            name = row["name"]
            if name not in wanted:
                continue
            try:
                tag_id = int(row["tag_id"])
            except (TypeError, ValueError):
                fail(f"{path}:{number}: tag_id {row['tag_id']!r} is not a number")
            if name in table:
                fail(f"{path}:{number}: {name} is listed twice")
            table[name] = (tag_id, row["category"])
    return table


def merge(base, weight, bias, names, table):
    """The merged arrays as a dict; raises SystemExit with the reason when the rows do not fit."""
    if len(set(names)) != len(names):
        fail("rows.npz names a character twice")
    ids = []
    for name in names:
        if name not in table:
            fail(f"{name} (a name in rows.npz) is not in the tags CSV")
        tag_id, category = table[name]
        if category != CHARACTER_CATEGORY:
            fail(f"{name}: category {category!r}, only category {CHARACTER_CATEGORY} (character) can be a row")
        ids.append(tag_id)
    if len(set(ids)) != len(ids):
        again = sorted(i for i, n in Counter(ids).items() if n > 1)
        fail(f"tag id used twice by the new rows: {again[:10]}")
    taken = sorted(set(ids) & set(base["tag_ids"].tolist()))
    if taken:
        fail(f"{len(taken)} new tag ids are already in the base head, e.g. {taken[:10]}")
    k, c = len(base["tag_ids"]), len(names)
    return {
        "weight": np.concatenate([base["weight"], weight]),
        "bias": np.concatenate([base["bias"], bias]),
        "tag_ids": np.concatenate([base["tag_ids"], np.asarray(ids, dtype=np.int64)]),
        "origin": np.concatenate([np.full(k, ORIGIN_BASE, np.uint8), np.full(c, ORIGIN_NEW, np.uint8)]),
        "sha": base["sha"],
    }


def write_atomic(path, arrays):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    with open(tmp, "wb") as f:
        np.savez(f, **arrays)
    os.replace(tmp, path)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--base", required=True, help="the official head.npz")
    parser.add_argument("--rows", required=True, help="rows.npz from train_new_rows.py")
    parser.add_argument("--tags", required=True, help="CSV tag_id,name,category[,count] of the new characters")
    parser.add_argument("--out", required=True)
    args = parser.parse_args(argv)

    base = load_base(args.base)
    weight, bias, names = load_rows(args.rows)
    table = read_tag_table(args.tags, set(names))
    merged = merge(base, weight, bias, names, table)
    write_atomic(args.out, merged)
    size = Path(args.out).stat().st_size
    print(f"[Merge] {len(base['tag_ids'])} base rows + {len(names)} new rows = {len(merged['tag_ids'])} rows "
          f"-> {args.out} ({size / 2**20:.1f} MiB)")


if __name__ == "__main__":
    sys.exit(main())
