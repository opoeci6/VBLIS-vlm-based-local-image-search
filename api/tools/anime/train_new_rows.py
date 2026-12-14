"""Train the new character rows of the anime head on ViT's descriptions of Danbooru pictures (round v0.10.0).

Usage (from the repository root; torch and numpy only, a GPU is optional but a full run needs one):

  api/.venv/Scripts/python.exe -I api/tools/anime/train_new_rows.py [--data .cache/anime/danbooru2026]
      [--out rows.npz] [--min-solo 10] [--pos-weight 4] [--epochs 20] [--lr 2e-3] [--wd 1e-4] [--batch 2048]
      [--seed 20261213] [--device cuda|cpu] [--limit-files N]

Inputs (under --data):
  desc/NNNN.npz          ids int64, desc float16 [N,768]: the descriptions as the app stores them
  select/labels.tsv      id, roles, n_char, chars (space separated), series (one line per chosen post)
  select/new_names.txt   the new characters (Danbooru tags), one per line

Each new character is one linear row with a sigmoid (score = sigmoid(desc @ w + b)), trained with binary
cross-entropy against every described picture (the other pictures are its counter-examples), AdamW, OneCycle. All
described pictures train: there is no hold-out. A character is kept only when it has at least --min-solo solo pictures
(n_char 1, and it is the one character) among the described posts. --limit-files N reads only the first N description
files (a smoke run).

Output (written under a temporary name, then renamed): rows.npz with
  weight float16 [C,768], bias float32 [C], names (unicode, new_names.txt order minus the dropped ones),
  solo int64 [C] (solo pictures of each kept character), settings (a JSON string).

The settings measured in .cache/anime/danbooru2026/scripts/d26_measure.py are the defaults. Imports nothing from api/.
"""
import argparse
import glob
import json
import os
import sys
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F

FEATURE_DIM = 768
BIAS_INIT = -8.0
ROOT = Path(__file__).resolve().parents[3]
MAX_LISTED = 500  # dropped characters printed one by one


def log(*a):
    print("[Train]", *a, flush=True)


# ------------------------------------------------------------------------------------------------------ inputs
def read_new_names(path):
    names = [s.strip() for s in Path(path).read_text(encoding="utf-8").split("\n")]
    names = [s for s in names if s]
    if len(set(names)) != len(names):
        raise SystemExit(f"error: {path} lists a character twice")
    return names


def read_descriptions(files):
    """(ids int64 [N], X float16 [N,768]); X is one preallocated array filled file by file (no concatenate copies)."""
    sizes = []
    for f in files:
        with np.load(f) as z:  # only the ids are read here
            sizes.append(len(z["ids"]))
    ids = np.empty(sum(sizes), dtype=np.int64)
    X = np.empty((len(ids), FEATURE_DIM), dtype=np.float16)
    at = 0
    for f, size in zip(files, sizes):
        with np.load(f) as z:
            desc = z["desc"]
            if desc.shape != (size, FEATURE_DIM):
                raise SystemExit(f"error: {f}: desc is {desc.shape}, expected ({size}, {FEATURE_DIM})")
            ids[at:at + size] = z["ids"]
            X[at:at + size] = desc
        at += size
    if len(np.unique(ids)) != len(ids):
        raise SystemExit("error: a post is described twice")
    return ids, X


def read_labels(path, new_idx):
    """[(post id, [new character numbers], solo)] of the posts that show at least one new character.

    solo: n_char is 1 and the one character is the new one."""
    records = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            parts = line.rstrip("\n").split("\t")
            if len(parts) < 4:
                continue
            chars = parts[3].split()
            ks = [new_idx[c] for c in chars if c in new_idx]
            if ks:
                records.append((int(parts[0]), ks, parts[2] == "1" and len(chars) == 1))
    return records


def match_described(ids, records):
    """[(row in the description arrays, [new character numbers], solo)] of the records whose post is described."""
    order = np.argsort(ids, kind="stable")
    sorted_ids = ids[order]
    wanted = np.fromiter((r[0] for r in records), dtype=np.int64, count=len(records))
    at = np.searchsorted(sorted_ids, wanted)
    at[at >= len(sorted_ids)] = 0
    found = (sorted_ids[at] == wanted) if len(sorted_ids) else np.zeros(len(wanted), dtype=bool)
    rows = order[at]
    out = [(int(rows[i]), r[1], r[2]) for i, r in enumerate(records) if found[i]]
    if len({r[0] for r in out}) != len(out):
        raise SystemExit("error: a post has two label lines")
    return out


def count_solo(matched, n_new):
    solo = np.zeros(n_new, dtype=np.int64)
    for _, ks, is_solo in matched:
        if is_solo:
            solo[ks[0]] += 1
    return solo


def build_targets(matched, keep_map, n_posts):
    """(indptr int64 [N+1], indices int64): the kept characters of each post, as compressed rows."""
    per_post = {}
    for row, ks, _ in matched:
        kept = [int(keep_map[k]) for k in ks if keep_map[k] >= 0]
        if kept:
            per_post[row] = kept
    counts = np.zeros(n_posts, dtype=np.int64)
    for row, kept in per_post.items():
        counts[row] = len(kept)
    indptr = np.zeros(n_posts + 1, dtype=np.int64)
    np.cumsum(counts, out=indptr[1:])
    indices = np.empty(int(indptr[-1]), dtype=np.int64)
    for row, kept in per_post.items():
        indices[indptr[row]:indptr[row + 1]] = kept
    return indptr, indices


# ---------------------------------------------------------------------------------------------------- training
def train(X, indptr, indices, n_classes, *, pos_weight=4.0, epochs=20, lr=2e-3, wd=1e-4, batch=2048, seed=20261213,
          report=log):
    """(weight float32 [C,768], bias float32 [C]) as numpy arrays.

    X: a float16 torch tensor [N,768] already on the device it trains on; indptr/indices: the labels of each picture
    as compressed rows (numpy). Mini-batches are drawn from the whole set, every epoch in a new order."""
    dev = X.device
    n = X.shape[0]
    torch.manual_seed(seed)
    np.random.seed(seed)
    if dev.type == "cuda":
        torch.backends.cuda.matmul.allow_tf32 = True
    W = torch.zeros(n_classes, FEATURE_DIM, device=dev, requires_grad=True)
    b = torch.full((n_classes,), BIAS_INIT, device=dev, requires_grad=True)
    opt = torch.optim.AdamW([{"params": [W], "weight_decay": wd}, {"params": [b], "weight_decay": 0.0}], lr=lr)
    pw = torch.full((n_classes,), float(pos_weight), device=dev)
    steps = epochs * ((n + batch - 1) // batch)
    # 10% warm-up; a tiny run (a few steps) needs a few steps of it or OneCycleLR divides by zero
    pct_start = min(0.45, max(0.1, 3.0 / steps))
    sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=lr, total_steps=steps, pct_start=pct_start)
    for epoch in range(epochs):
        perm = np.random.permutation(n)
        total, seen = 0.0, 0
        for s in range(0, n, batch):
            bi = perm[s:s + batch]
            size = len(bi)
            starts, ends = indptr[bi], indptr[bi + 1]
            lens = ends - starts
            r = np.repeat(np.arange(size), lens)
            within = np.arange(int(lens.sum())) - np.repeat(np.cumsum(lens) - lens, lens)
            c = indices[np.repeat(starts, lens) + within]
            target = torch.zeros(size, n_classes, device=dev)
            if len(r):
                target[torch.from_numpy(r).to(dev), torch.from_numpy(c).to(dev)] = 1.0
            xb = X[torch.from_numpy(bi).to(dev)].float()
            logits = xb @ W.T + b
            loss = F.binary_cross_entropy_with_logits(logits, target, pos_weight=pw, reduction="sum") / size
            opt.zero_grad(set_to_none=True)
            loss.backward()
            opt.step()
            sched.step()
            total += loss.item() * size
            seen += size
        report(f"epoch {epoch + 1}/{epochs}: loss {total / seen:.4f}")
    return W.detach().cpu().numpy(), b.detach().cpu().numpy()


def save_rows(path, weight, bias, names, solo, settings):
    """rows.npz, written under a temporary name and renamed."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    weight16 = weight.astype(np.float16)
    if not np.isfinite(weight16).all() or not np.isfinite(bias).all():
        raise SystemExit("error: the trained rows are not finite (float16): nothing written")
    tmp = path.with_name(path.name + ".tmp")
    with open(tmp, "wb") as f:
        np.savez(f, weight=weight16, bias=bias.astype(np.float32), names=np.asarray(names), solo=solo.astype(np.int64),
                 settings=np.array(json.dumps(settings, sort_keys=True)))
    os.replace(tmp, path)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--data", default=str(ROOT / ".cache/anime/danbooru2026"))
    parser.add_argument("--out", default="rows.npz")
    parser.add_argument("--min-solo", type=int, default=10, help="solo pictures a character needs among the described")
    parser.add_argument("--pos-weight", type=float, default=4.0)
    parser.add_argument("--epochs", type=int, default=20)
    parser.add_argument("--lr", type=float, default=2e-3)
    parser.add_argument("--wd", type=float, default=1e-4, help="weight decay on the weights (none on the biases)")
    parser.add_argument("--batch", type=int, default=2048)
    parser.add_argument("--seed", type=int, default=20261213)
    parser.add_argument("--device", default="cuda" if torch.cuda.is_available() else "cpu")
    parser.add_argument("--limit-files", type=int, default=0, help="read only the first N description files")
    args = parser.parse_args(argv)
    if args.epochs < 1 or args.batch < 1:
        raise SystemExit("error: --epochs and --batch must be at least 1")

    started = time.time()
    data = Path(args.data)
    files = sorted(glob.glob(str(data / "desc" / "*.npz")))
    if args.limit_files:
        files = files[:args.limit_files]
    if not files:
        raise SystemExit(f"error: no description files in {data / 'desc'}")
    new_names = read_new_names(data / "select" / "new_names.txt")
    new_idx = {n: k for k, n in enumerate(new_names)}

    ids, X = read_descriptions(files)
    log(f"{len(ids)} descriptions from {len(files)} files, {len(new_names)} new characters")
    matched = match_described(ids, read_labels(data / "select" / "labels.tsv", new_idx))
    solo = count_solo(matched, len(new_names))
    keep = solo >= args.min_solo
    kept_names = [n for n, k in zip(new_names, keep) if k]
    if not kept_names:
        raise SystemExit(f"error: no character has {args.min_solo} solo pictures among the described posts")
    keep_map = np.full(len(new_names), -1, dtype=np.int64)
    keep_map[keep] = np.arange(int(keep.sum()))
    dropped = [(n, int(s)) for n, s, k in zip(new_names, solo, keep) if not k]
    log(f"kept {len(kept_names)}, dropped {len(dropped)} with fewer than {args.min_solo} solo pictures")
    for n, s in dropped[:MAX_LISTED]:
        log(f"  dropped {n} ({s} solo)")
    if len(dropped) > MAX_LISTED:
        log(f"  ... and {len(dropped) - MAX_LISTED} more")
    indptr, indices = build_targets(matched, keep_map, len(ids))
    del matched

    dev = torch.device(args.device)
    Xd = torch.from_numpy(X).to(dev)  # all descriptions on the device once, float16
    del X
    log(f"training {len(kept_names)} rows on {len(ids)} pictures, {args.epochs} epochs, batch {args.batch}, device {dev}")
    weight, bias = train(Xd, indptr, indices, len(kept_names), pos_weight=args.pos_weight, epochs=args.epochs,
                         lr=args.lr, wd=args.wd, batch=args.batch, seed=args.seed)
    settings = {"min_solo": args.min_solo, "pos_weight": args.pos_weight, "epochs": args.epochs, "lr": args.lr,
                "wd": args.wd, "batch": args.batch, "seed": args.seed, "bias_init": BIAS_INIT, "pictures": len(ids),
                "files": len(files), "dropped": len(dropped)}
    save_rows(args.out, weight, bias, kept_names, solo[keep], settings)
    log(f"{len(kept_names)} rows -> {args.out} in {time.time() - started:.0f} s")


if __name__ == "__main__":
    sys.exit(main())
