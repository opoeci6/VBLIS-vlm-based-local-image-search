"""How many people a picture shows, estimated from its description (anime_vit.py).

The listed characters are scored one by one, and in a group picture the model names one or two of them and misses the
rest. A few rows VBLIS trained on Danbooru's count tags (character_people_rows.py) say from the same description how
many people there are: row i is a logistic regression for "the picture shows at least MINS[i] people". On held-out
Danbooru pictures that estimate is reliable, so a picture with one name and an estimate of three people is worth a look.

The estimate is monotone: it starts at 1 and each row that is sure enough (PEOPLE_CUTOFF) raises it to its MINS, in
order, until one is not (a "4 or more" row alone, without the rows for 2 and 3, does not make 4). It is a hint to
review pictures, never a name.

numpy only, like character_head.py."""
import base64

import numpy as np

import character_people_rows
from character_head import FEATURE_DIM

PEOPLE_CUTOFF = 0.7   # a row says "at least this many people" at or above this score
PEOPLE_CAP = character_people_rows.MINS[-1]   # the highest row: an estimate of this many means "this many or more"


class PeopleCount:
    def __init__(self, rows, mins=character_people_rows.MINS):
        """rows: [len(mins), 769], the 768 weights and the bias of each row; mins: the number of people each row stands
        for, rising."""
        rows = np.asarray(rows, dtype=np.float32)
        mins = tuple(int(m) for m in mins)
        if rows.ndim != 2 or rows.shape != (len(mins), FEATURE_DIM + 1):
            raise ValueError(f"people rows must be [{len(mins)},{FEATURE_DIM + 1}], not {list(rows.shape)}")
        if not np.isfinite(rows).all():
            raise ValueError("people rows are not finite")
        if any(m < 2 or m > 255 for m in mins) or list(mins) != sorted(set(mins)):
            raise ValueError("people minimums must be rising whole numbers from 2 to 255")
        self._weight = np.ascontiguousarray(rows[:, :FEATURE_DIM])
        self._bias = np.ascontiguousarray(rows[:, FEATURE_DIM])
        self._mins = mins

    def estimate(self, features) -> np.ndarray:
        """[N] uint8 for [N,768] descriptions (float16 or float32): the number of people, 1 or more; 0 for a
        description that is not usable (NaN, infinite, all zero)."""
        rows = np.asarray(features, dtype=np.float32)
        if rows.ndim == 1:
            rows = rows[None, :]
        if rows.ndim != 2 or rows.shape[1] != FEATURE_DIM:
            raise ValueError(f"descriptions must be [N,{FEATURE_DIM}], not {list(rows.shape)}")
        usable = np.isfinite(rows).all(axis=1) & rows.any(axis=1)
        if not usable.all():
            rows = np.where(usable[:, None], rows, np.float32(0.0)).astype(np.float32, copy=False)
        logits = rows @ self._weight.T
        logits += self._bias
        with np.errstate(over="ignore"):
            sure = (np.float32(1.0) / (np.float32(1.0) + np.exp(-logits))) >= np.float32(PEOPLE_CUTOFF)
        count = np.ones(len(rows), dtype=np.uint8)
        alive = np.ones(len(rows), dtype=bool)
        for column, minimum in enumerate(self._mins):
            alive &= sure[:, column]
            count[alive] = minimum
        count[~usable] = 0
        return count


def count_for(sha: str):
    """The PeopleCount for the descriptions of the model with this SHA-256 (ListedHead.sha); None when the bundled rows
    come from another model: they would mean nothing there."""
    if sha != character_people_rows.SHA:
        return None
    raw = np.frombuffer(base64.b64decode(character_people_rows.ROWS), dtype="<f2")
    return PeopleCount(raw.reshape(len(character_people_rows.MINS), FEATURE_DIM + 1), character_people_rows.MINS)
