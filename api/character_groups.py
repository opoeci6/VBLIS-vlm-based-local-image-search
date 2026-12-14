"""Pictures of the same drawn character found without knowing who it is: groups of look-alikes among the pictures that
show a character VBLIS can't name (Characters window, Unrecognized).

The description of a picture (anime_vit.py, 768 numbers) says everything about it: pose, clothes, background. What tells
characters apart is the part of it that the listed characters are told apart by, so the descriptions are compared in
the 128 directions in which the head's rows differ most. Those directions come from WD v3's own rows
(ListedHead.base_weight, not the rows VBLIS trained), which is what the numbers below were measured on. That needs
nothing but the head. Measured on 1,065 pictures of 442 characters the model does NOT know: the nearest picture shows
the same character 97% of the time (85% without the projection), and four out of five same-character pairs are found
at 90% precision.

A group forms around the picture with the most neighbours (NEAR); its members are then everything close to their common
centre (MEMBER), so a chain of slightly different pictures never joins two characters. In a library of 10,099 drawings,
6,400 of them without a name, that made 440 groups of 2,640 pictures, with about 40 right ones for each wrong one.

numpy only, like character_head.py."""
from typing import NamedTuple

import numpy as np

from character_head import FEATURE_DIM

DIRECTIONS = 128
NEAR = 0.60            # cosine from which two pictures are neighbours
MEMBER = 0.70          # ... from which a picture belongs to a group (with the group's centre)
SURE = 0.77            # ... from which it surely does: ticked when the user opens the group
MIN_GROUP = 3          # fewer look-alikes are no group
MAX_PICTURES = 50000   # more are not compared (the work grows with the square)
BLOCK = 512            # rows compared with all others at once
REFINE = 2             # times the centre is taken again


class Group(NamedTuple):
    rows: np.ndarray         # the rows of `features` in the group, the most typical first
    closeness: np.ndarray    # their cosine with the centre, float32


class LookAlikes:
    """Made once per head. `weight`: the head's rows [K,768]; `reference`: descriptions of ordinary drawings [N,768],
    whose mean is taken off first (what all drawings have in common tells nobody apart)."""

    def __init__(self, weight, reference):
        rows = np.asarray(weight, dtype=np.float64)
        rows = rows - rows.mean(axis=0)
        # The eigenvectors of W'W are the right singular vectors of W; the largest come last
        _, vectors = np.linalg.eigh(rows.T @ rows)
        self._basis = vectors[:, -DIRECTIONS:].astype(np.float32)
        self._mean = np.asarray(reference, dtype=np.float64).mean(axis=0).astype(np.float32)

    def project(self, features) -> np.ndarray:
        """[N,128] float32 unit rows; a description that is not usable (NaN, infinite, all zero) becomes a zero row,
        which is near nothing."""
        rows = np.asarray(features, dtype=np.float32).reshape(-1, FEATURE_DIM)
        usable = np.isfinite(rows).all(axis=1) & rows.any(axis=1)
        out = np.where(usable[:, None], rows, self._mean) - self._mean
        out = out @ self._basis
        length = np.linalg.norm(out, axis=1, keepdims=True)
        return np.divide(out, length, out=np.zeros_like(out), where=length > 1e-6)

    def groups(self, features) -> list:
        """The Groups among these descriptions [N,768], the largest first. A row is in one group at most; rows past
        MAX_PICTURES are in none."""
        return find_groups(self.project(np.asarray(features)[:MAX_PICTURES]))


def _neighbours(unit) -> list:
    """Per row the other rows with a cosine >= NEAR."""
    found = []
    for start in range(0, len(unit), BLOCK):
        near = unit[start:start + BLOCK] @ unit.T >= NEAR
        near[np.arange(len(near)), np.arange(start, start + len(near))] = False
        found.extend(np.flatnonzero(row).astype(np.int32) for row in near)
    return found


def find_groups(unit) -> list:
    """The Groups of unit rows [N,D], the largest first."""
    neighbours = _neighbours(unit)
    free = np.ones(len(unit), dtype=bool)
    count = np.array([len(row) for row in neighbours], dtype=np.int64)  # free neighbours; -1 for a row that is done

    def done(rows):
        free[rows] = False
        for row in rows:
            count[neighbours[row]] -= 1
        count[rows] = -1

    groups = []
    while len(unit):
        lead = int(count.argmax())
        if count[lead] < MIN_GROUP - 1:
            break
        near = neighbours[lead]
        members = np.concatenate(([lead], near[free[near]]))
        for _ in range(REFINE):
            centre = unit[members].mean(axis=0)
            centre /= max(float(np.linalg.norm(centre)), 1e-6)
            # Only what is near a member can be near their centre
            around = np.unique(np.concatenate([members, *(neighbours[m] for m in members)]))
            around = around[free[around]]
            closeness = unit[around] @ centre
            inside = closeness >= MEMBER
            members, closeness = around[inside], closeness[inside]
            if len(members) < MIN_GROUP:
                break
        if len(members) < MIN_GROUP:
            done(np.array([lead]))
            continue
        order = np.lexsort((members, -closeness))
        groups.append(Group(members[order], closeness[order].astype(np.float32)))
        done(members if lead in members else np.append(members, lead))
    groups.sort(key=lambda group: (-len(group.rows), int(group.rows[0])))
    return groups
