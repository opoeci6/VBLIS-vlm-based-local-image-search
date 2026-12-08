"""Builds negatives.npz: the counter-examples a character the user creates is trained against.

    python api/tools/anime/build_negatives.py --descriptions .cache/anime/emb/wd-vit/train_raw.npz
        --manifest .cache/anime/train/manifest.json --tags .cache/anime/wd-v3-tags/vit_selected_tags.csv
        --out .cache/anime/assets/negatives.npz

A picture counts when it was not dropped, is rated "g" and every character on it is on ViT's list (a picture without
any listed character counts too). A character the user creates is by definition not on the list, so it can never be
among its own counter-examples. Output: features float16 [N, 768], the raw (not normalised) descriptions.
"""
import argparse
import csv
import json
import sys
from pathlib import Path

import numpy as np

FEATURE_DIM = 768
CHARACTER_CATEGORY = "4"


def read_listed(path):
    """The set of character tags (category 4) of the tags csv."""
    with open(path, encoding="utf-8", newline="") as f:
        return {row["name"] for row in csv.DictReader(f) if row["category"] == CHARACTER_CATEGORY}


def select_rows(manifest, ids, listed):
    """Row numbers of `ids` (strings of post ids) whose picture may serve as a counter-example, in file order."""
    by_post = {str(p["post_id"]): p for p in manifest["pictures"]}
    rows = []
    for row, post_id in enumerate(ids):
        picture = by_post.get(str(post_id))
        if picture is None or picture.get("dropped") or picture.get("rating") != "g":
            continue
        if all(tag in listed for tag in picture.get("characters") or []):
            rows.append(row)
    return rows


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--descriptions", required=True, help="npz with ids (post ids) and emb (float32 [N, 768], raw)")
    parser.add_argument("--manifest", required=True, help="manifest.json of the training pictures")
    parser.add_argument("--tags", required=True, help="the tags csv of the model (columns name, category)")
    parser.add_argument("--out", default=".cache/anime/assets/negatives.npz")
    args = parser.parse_args(argv)

    with np.load(args.descriptions, allow_pickle=False) as data:
        ids, emb = data["ids"], data["emb"]
    if emb.ndim != 2 or emb.shape[1] != FEATURE_DIM or len(ids) != len(emb):
        sys.exit(f"error: unexpected shape of the descriptions: {emb.shape}, {len(ids)} ids")
    with open(args.manifest, encoding="utf-8") as f:
        manifest = json.load(f)
    listed = read_listed(args.tags)

    rows = select_rows(manifest, ids, listed)
    features = emb[rows].astype(np.float16)
    if not np.isfinite(features).all():
        sys.exit("error: a description does not fit in float16")
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(out, features=features)
    print(f"[Negatives] {len(rows)} of {len(ids)} descriptions kept ({len(listed)} listed characters) -> {out}")


if __name__ == "__main__":
    main()
