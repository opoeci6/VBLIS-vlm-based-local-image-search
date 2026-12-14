"""Recognising anime characters from descriptions (the 768 numbers WD v3 ViT makes of a picture, anime_vit.py).

* ListedHead: the model's own last layer for its listed characters, plus the rows VBLIS trained for more (head.npz).
  numpy only.
* train_own / OwnClassifier: a logistic regression for a character the user creates, trained on the user's examples
  against bundled counter-examples (negatives.npz). numpy only.
* video_has: when a video counts as having a character.

Nothing here may import torch or onnxruntime (the DirectML variant has no torch, the PyTorch variants no onnxruntime).
"""
import math
import zipfile
from pathlib import Path
from typing import Iterable, NamedTuple

import numpy as np

FEATURE_DIM = 768
LISTED_CUTOFF = 0.85                 # a listed character is tagged at or above this score
LISTED_SINGLE_FRAME_CUTOFF = 0.95    # enough in one frame of a longer video
OWN_CUTOFF = 0.90                    # a character the user created
OWN_SINGLE_FRAME_CUTOFF = 0.97
OWN_MIN_EXAMPLES = 5                 # fewer examples only label their own pictures

# rows scored at once: a chunk of float32 scores is 512 x about 24,500 x 4 = about 50 MB (the head has WD v3's own
# 2,751 rows plus the rows VBLIS trained)
CHUNK_ROWS = 512
OWN_MAX_ITERATIONS = 200
OWN_C = 1.0
_LOGIT_MARGIN = 1e-3     # candidates are picked on the logit with this much slack, then judged on the score
CANDIDATES_KEPT = 8      # names below the cutoff that tags_and_candidates keeps per picture
CANDIDATE_FLOOR = 0.1    # ... and the lowest score such a name may have


def _sigmoid(z):
    with np.errstate(over="ignore"):
        return 1.0 / (1.0 + np.exp(-z))


def _as_rows(features) -> np.ndarray:
    array = np.asarray(features)
    if array.ndim == 1:
        array = array[None, :]
    if array.ndim != 2 or array.shape[1] != FEATURE_DIM:
        raise ValueError(f"descriptions must be [N,{FEATURE_DIM}], not {list(array.shape)}")
    return array


def _unit_rows(rows: np.ndarray, dtype=np.float32):
    """(unit-length rows of `dtype`, bool mask of the rows that could be normalised). A NaN, infinite or zero-length
    row is not usable: it comes back as zeros with the mask False."""
    x = np.asarray(rows, dtype=np.float64)  # float32 squares overflow above 1e19, and training wants float64 anyway
    ok = np.isfinite(x).all(axis=1)
    safe = np.where(ok[:, None], x, 0.0)
    norm = np.linalg.norm(safe, axis=1)
    ok &= norm > 1e-12
    unit = np.zeros(safe.shape, dtype=dtype)
    unit[ok] = safe[ok] / norm[ok, None]
    return unit, ok


# ---------------------------------------------------------------- the listed characters

ORIGIN_WD = 0        # a row that is WD v3's own
ORIGIN_VBLIS = 1     # a row VBLIS trained on the same descriptions


class ListedHead:
    """The last linear layer of WD v3 ViT, cut to its character rows, with the rows VBLIS trained for more characters
    after them: score = sigmoid(description @ W.T + b). `origin` tells the two kinds of row apart."""
    ids: tuple          # "d:<Danbooru tag id>" per column
    sha: str            # SHA-256 of the official model.safetensors the head comes from

    def __init__(self, weight, bias, tag_ids, sha: str, origin=None):
        weight = np.asarray(weight)
        bias = np.asarray(bias)
        tag_ids = np.asarray(tag_ids)
        if weight.ndim != 2 or weight.shape[1] != FEATURE_DIM or weight.shape[0] == 0:
            raise ValueError(f"head weight must be [K,{FEATURE_DIM}], not {list(weight.shape)}")
        if bias.shape != (weight.shape[0],) or tag_ids.shape != (weight.shape[0],):
            raise ValueError("head bias and tag_ids must have one entry per weight row")
        if not np.issubdtype(tag_ids.dtype, np.integer):
            raise ValueError("head tag_ids must be integers")
        if not (np.isfinite(weight.astype(np.float32)).all() and np.isfinite(bias.astype(np.float32)).all()):
            raise ValueError("head weights are not finite")
        if origin is None:  # a head from before VBLIS trained rows: every row is WD v3's own
            origin = np.zeros(weight.shape[0], dtype=np.uint8)
        else:
            origin = np.asarray(origin)
            if origin.shape != (weight.shape[0],):
                raise ValueError("head origin must have one entry per weight row")
            if not (np.issubdtype(origin.dtype, np.integer) or origin.dtype == np.bool_):
                raise ValueError("head origin must be integers")
            if not np.isin(origin, (ORIGIN_WD, ORIGIN_VBLIS)).all():
                raise ValueError("head origin must be 0 (WD v3's own row) or 1 (trained by VBLIS)")
            origin = np.ascontiguousarray(origin, dtype=np.uint8)
        self._weight = np.ascontiguousarray(weight, dtype=np.float32)  # float16 on disk, float32 to multiply
        self._bias = np.ascontiguousarray(bias, dtype=np.float32)
        self._origin = origin
        # Computed once: LookAlikes (character_groups.py) measures on WD v3's own rows, so it must not see the others
        wd_rows = origin == ORIGIN_WD
        self._base_weight = self._weight if wd_rows.all() or not wd_rows.any() else np.ascontiguousarray(
            self._weight[wd_rows])
        self.ids = tuple(f"d:{int(t)}" for t in tag_ids)
        self.sha = str(sha)

    @classmethod
    def load(cls, path) -> "ListedHead":
        """Read head.npz. ValueError for a file that does not fit; a missing or unreadable file keeps its OSError."""
        try:
            with open(path, "rb") as f, np.load(f, allow_pickle=False) as data:  # (np.load leaks the file on a bad zip)
                origin = data["origin"] if "origin" in data.files else None  # older files have none
                return cls(data["weight"], data["bias"], data["tag_ids"], str(data["sha"]), origin)
        except OSError:
            raise
        except (ValueError, KeyError, EOFError, zipfile.BadZipFile) as e:
            raise ValueError(f"{Path(path).name} is not a character head: {e}") from e
        except Exception as e:  # noqa: BLE001 (a corrupt archive can fail in zlib or pickle with other types)
            raise ValueError(f"{Path(path).name} is not a character head: {type(e).__name__}: {e}") from e

    def __len__(self) -> int:
        return len(self.ids)

    @property
    def weight(self) -> np.ndarray:
        """The head's rows [K,768] float32. Read only: the array is shared."""
        return self._weight

    @property
    def origin(self) -> np.ndarray:
        """[K] uint8: 0 for a row that is WD v3's own, 1 for a row VBLIS trained. Read only: the array is shared."""
        return self._origin

    @property
    def base_weight(self) -> np.ndarray:
        """The rows of `weight` that are WD v3's own [M,768] float32 (all rows when none is marked 0). Read only: the
        array is shared."""
        return self._base_weight

    def tags(self, features, cutoff: float = LISTED_CUTOFF) -> list:
        """Per row: {column: score} of the columns at or above the cutoff. Works in chunks, so a 100,000-row input
        never allocates a matrix of 100,000 rows by all the head's columns. float16 or float32; a NaN, infinite or
        all-zero row has no tags."""
        return self._scan(features, cutoff, None, 0, 0.0)[0]

    def tags_and_candidates(self, features, want, cutoff: float = LISTED_CUTOFF, keep: int = CANDIDATES_KEPT,
                            floor: float = CANDIDATE_FLOOR) -> tuple:
        """(tags, candidates): `tags` as tags() gives them; candidates[r] is, for a row with want[r] true, the columns
        that score at least `floor` but stay below the cutoff, best first, as ((column, score), ...) with at most `keep`
        of them: the names that nearly made it. () for a row that is not wanted and for one that is not usable. Chunked
        like tags(); only the wanted rows are looked through, a row at a time."""
        want = np.asarray(want, dtype=bool)
        if want.shape != (len(_as_rows(features)),):
            raise ValueError("want must have one entry per description")
        return self._scan(features, cutoff, want, max(int(keep), 0), float(floor))

    def _scan(self, features, cutoff, want, keep, candidate_floor) -> tuple:
        """(tags, candidates) for tags() and tags_and_candidates(): `want` None looks for no candidates."""
        rows = _as_rows(features)
        cutoff = float(cutoff)
        # sigmoid(z) >= cutoff  <=>  z >= logit(cutoff): the cheap test on the whole chunk, the exact one on the hits
        if cutoff <= 0.0:
            floor = -math.inf
        elif cutoff >= 1.0:
            floor = math.inf
        else:
            floor = math.log(cutoff / (1.0 - cutoff)) - _LOGIT_MARGIN
        out = []
        candidates = []
        for start in range(0, len(rows), CHUNK_ROWS):
            chunk = np.asarray(rows[start:start + CHUNK_ROWS], dtype=np.float32)
            ok = np.isfinite(chunk).all(axis=1) & chunk.any(axis=1)  # a zero description is no description
            if not ok.all():
                chunk = np.where(ok[:, None], chunk, 0.0).astype(np.float32, copy=False)
            logits = chunk @ self._weight.T
            logits += self._bias
            hits = logits >= floor
            hits &= ok[:, None]
            found = [dict() for _ in range(len(chunk))]
            if hits.any():
                row_index, column_index = np.nonzero(hits)
                scores = _sigmoid(logits[row_index, column_index].astype(np.float64)).astype(np.float32)
                for r, c, s in zip(row_index.tolist(), column_index.tolist(), scores.tolist()):
                    if s >= cutoff:
                        found[r][c] = s
            out.extend(found)
            if want is not None:
                wanted = want[start:start + CHUNK_ROWS] & ok
                candidates.extend(
                    self._nearly(logits[r], len(found[r]), cutoff, keep, candidate_floor) if wanted[r] else ()
                    for r in range(len(chunk)))
        return out, candidates

    @staticmethod
    def _nearly(logits, found: int, cutoff, keep, candidate_floor) -> tuple:
        """((column, score), ...) best first, of the columns of one row's logits that score from `candidate_floor` up to
        (not including) the cutoff, at most `keep`. The `found` columns at or above the cutoff have the highest logits,
        so looking through the best `found + keep` is enough."""
        columns = len(logits)
        take = min(found + keep, columns)
        if take <= 0:
            return ()
        top = np.arange(columns) if take >= columns else np.argpartition(logits, columns - take)[columns - take:]
        scores = _sigmoid(logits[top].astype(np.float64)).astype(np.float32).tolist()
        near = sorted((-s, c) for c, s in zip(top.tolist(), scores) if candidate_floor <= s < cutoff)
        return tuple((c, -negative) for negative, c in near[:keep])


# ---------------------------------------------------------------- characters the user creates

class OwnClassifier(NamedTuple):
    """sigmoid(unit(description) * sqrt(768) @ weight + bias). Callers pass raw descriptions."""
    weight: np.ndarray   # [768] float32
    bias: float

    def scores(self, features) -> np.ndarray:
        """[N] float32 in 0..1 for raw descriptions (see score_own)."""
        return score_own([self], features)[:, 0]


def score_own(classifiers, features) -> np.ndarray:
    """[N, K] float32 in 0..1: K classifiers on N raw descriptions, which are normalised once for all of them (in
    chunks; that is most of the work). A NaN, infinite or zero-length row scores 0."""
    rows = _as_rows(features)
    weights = np.stack([np.asarray(c.weight, dtype=np.float32) for c in classifiers], axis=1)
    weights = weights * np.float32(math.sqrt(FEATURE_DIM))
    biases = np.array([c.bias for c in classifiers], dtype=np.float32)
    out = np.zeros((len(rows), len(biases)), dtype=np.float32)
    for start in range(0, len(rows), CHUNK_ROWS * 4):
        unit, ok = _unit_rows(rows[start:start + CHUNK_ROWS * 4])
        z = unit @ weights + biases
        out[start:start + len(unit)] = np.where(ok[:, None], _sigmoid(z.astype(np.float64)), 0.0)
    return out


def _softplus(z):
    return np.maximum(z, 0) + np.log1p(np.exp(-np.abs(z)))


def _fit_one(X, y, C, max_iter, tol=1e-6):
    """One L2 logistic regression: class-balanced weights, bias unpenalised, full-batch L-BFGS (a port of fit_heads of
    api/tests/anime_bench/a3_embed_methods.py for one class). X [N,D] float64 (already scaled), y [N] float64 0/1.
    Returns (w [D], b)."""
    N, D = X.shape
    pos = max(float(y.sum()), 1.0)
    neg = max(N - float(y.sum()), 1.0)
    weight = np.where(y > 0.5, N / (2.0 * pos), N / (2.0 * neg))
    lam = 1.0 / (C * N)

    def fun(theta):
        w, b = theta[:D], theta[D]
        z = X @ w + b
        loss = float((weight * (_softplus(z) - y * z)).sum() / N + 0.5 * lam * (w @ w))
        r = weight * (_sigmoid(z) - y) / N
        return loss, np.concatenate([X.T @ r + lam * w, [r.sum()]])

    theta = np.zeros(D + 1)
    f, g = fun(theta)
    history, m = [], 10
    for _ in range(max_iter):
        if np.abs(g).max() < tol:
            break
        q = g.copy()
        alphas = []
        for s, yy, rho in reversed(history):
            a = rho * (s @ q)
            alphas.append(a)
            q -= a * yy
        if history:
            s, yy, _rho = history[-1]
            q *= (s @ yy) / (yy @ yy)
        else:
            q /= max(np.linalg.norm(g), 1.0)
        for (s, yy, rho), a in zip(history, reversed(alphas)):
            q += s * (a - rho * (yy @ q))
        d = -q
        slope = g @ d
        if slope >= 0:  # not a descent direction: restart from steepest descent
            history.clear()
            d = -g / max(np.linalg.norm(g), 1.0)
            slope = g @ d
        step = 1.0
        for _ in range(30):
            f_new, g_new = fun(theta + step * d)
            if f_new <= f + 1e-4 * step * slope:
                break
            step *= 0.5
        else:
            break
        s, yy = step * d, g_new - g
        sy = s @ yy
        theta, f_old, f, g = theta + s, f, f_new, g_new
        if sy > 1e-12:
            history.append((s, yy, 1.0 / sy))
            if len(history) > m:
                history.pop(0)
        if abs(f_old - f) <= 1e-12 * max(1.0, abs(f)):
            break
    return theta[:D], float(theta[D])


def train_own(examples, negatives) -> OwnClassifier:
    """L2 logistic regression on unit-length descriptions scaled by sqrt(768), class-balanced, C = 1, full-batch L-BFGS
    (at most 200 iterations). Deterministic. examples [k,768] and negatives [n,768]: raw descriptions of any float
    type. Rows that are NaN, infinite or zero-length are left out; ValueError when no example is usable."""
    scale = math.sqrt(FEATURE_DIM)
    ex, ex_ok = _unit_rows(_as_rows(examples), np.float64)
    ex = ex[ex_ok]
    if len(ex) == 0:
        raise ValueError("no usable example: every one is empty or not a number")
    neg_rows = np.asarray(negatives)
    if neg_rows.size == 0:
        neg = np.zeros((0, FEATURE_DIM))
    else:
        neg, neg_ok = _unit_rows(_as_rows(neg_rows), np.float64)
        neg = neg[neg_ok]
    X = np.concatenate([ex, neg]) * scale
    y = np.concatenate([np.ones(len(ex)), np.zeros(len(neg))])
    w, b = _fit_one(X, y, OWN_C, OWN_MAX_ITERATIONS)
    return OwnClassifier(weight=w.astype(np.float32), bias=b)


# ---------------------------------------------------------------- videos

def video_has(frame_scores: Iterable[float], cutoff: float, single_frame_cutoff: float) -> bool:
    """Whether a video has a character, from the character's score in every frame of the video: at least 2 frames at
    or above the cutoff, or one at or above the single-frame cutoff, or (a video of at most 2 frames) one at or
    above the cutoff. NaN scores count as no."""
    scores = np.asarray(list(frame_scores), dtype=np.float64).ravel()
    if scores.size == 0:
        return False
    passing = int((scores >= cutoff).sum())  # NaN >= x is False
    if passing >= 2 or bool((scores >= single_frame_cutoff).any()):
        return True
    return scores.size <= 2 and passing >= 1
