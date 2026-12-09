"""Which pictures are photos or landscapes without anybody in them, judged from their descriptions (anime_vit.py).

The character model was trained on drawings only, and a photo of a street can look to it like a character: in one
library of holiday photos five of ten names were the same wrong one. The same model also knows tags that say what a
picture is. A picture that has no person (no tag of PERSON reaches PERSON_FLOOR) and is a photo, a landscape or a still
life (a tag of SCENE reaches SCENE_FLOOR) gets no names by itself. Both are asked for, because either alone costs right
names: a drawn Pikachu is no person, and a drawn heroine may stand in a landscape. Measured on 6,831 drawings with a
name, the rule takes none away; a photo of a poster or a figure has its person and keeps its name.

numpy only, like character_head.py."""
import base64

import numpy as np

import character_photo_rows
from character_head import FEATURE_DIM

PERSON_FLOOR = 0.7
SCENE_FLOOR = 0.5
EMPTY_SCENE = 1   # the bits of PhotoCheck.kinds
CHARACTER = 2


def _logit(score: float) -> float:
    return float(np.log(score / (1.0 - score)))


class PhotoCheck:
    def __init__(self, person, scene):
        """Two [tags, 769] arrays: the 768 weights and the bias of each tag."""
        self._person = np.asarray(person, dtype=np.float32)
        self._scene = np.asarray(scene, dtype=np.float32)

    def kinds(self, features) -> np.ndarray:
        """[N] uint8 for [N,768] descriptions: bit EMPTY_SCENE for a photo or a landscape without a person, bit CHARACTER
        for a person that is not in a photo or a landscape (a drawing of somebody). A description that is not usable
        (NaN, infinite, all zero) is 0."""
        rows = np.asarray(features, dtype=np.float32)
        usable = np.isfinite(rows).all(axis=1) & rows.any(axis=1)
        if not usable.all():
            rows = np.where(usable[:, None], rows, 0.0).astype(np.float32, copy=False)
        person = (rows @ self._person[:, :FEATURE_DIM].T + self._person[:, FEATURE_DIM]).max(axis=1)
        scene = (rows @ self._scene[:, :FEATURE_DIM].T + self._scene[:, FEATURE_DIM]).max(axis=1)
        person, scene = person >= _logit(PERSON_FLOOR), scene >= _logit(SCENE_FLOOR)
        out = np.zeros(len(rows), dtype=np.uint8)
        out[usable & ~person & scene] = EMPTY_SCENE
        out[usable & person & ~scene] = CHARACTER
        return out

    def empty_scenes(self, features) -> np.ndarray:
        """[N] bool for [N,768] descriptions: True for a photo or a landscape without a person. A description that is
        not usable (NaN, infinite, all zero) is False."""
        return (self.kinds(features) & EMPTY_SCENE) != 0


def check_for(sha: str):
    """The PhotoCheck for the descriptions of the model with this SHA-256 (ListedHead.sha); None when the bundled rows
    come from another model: they would mean nothing there."""
    if sha != character_photo_rows.SHA:
        return None
    raw = np.frombuffer(base64.b64decode(character_photo_rows.ROWS), dtype="<f2")
    rows = raw.reshape(len(character_photo_rows.PERSON) + len(character_photo_rows.SCENE), FEATURE_DIM + 1)
    people = len(character_photo_rows.PERSON)
    return PhotoCheck(rows[:people], rows[people:])
