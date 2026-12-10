"""Which pictures are photos, landscapes or text without anybody in them, judged from their descriptions (anime_vit.py).

The character model was trained on drawings only, and a photo of a street can look to it like a character: in one
library of holiday photos five of ten names were the same wrong one. The same model also knows tags that say what a
picture is. A picture that has no person (no tag of PERSON reaches PERSON_FLOOR) and is a photo, a landscape or a still
life (a tag of SCENE reaches SCENE_FLOOR) gets no names by itself. Both are asked for, because either alone costs right
names: a drawn Pikachu is no person, and a drawn heroine may stand in a landscape. Measured on 6,831 drawings with a
name, the rule takes none away; a photo of a poster or a figure has its person and keeps its name.

A screenshot of a line or two of text is padded to a square with a thin band of small letters in it, and the model reads
that as a crowd of Touhou characters: one user's math problems got 33 to 70 names each, with "multiple girls" up to
0.84. So a picture of text (TEXT reaches TEXT_FLOOR) gets no names either unless a tag of PERSON reaches
TEXT_PERSON_CEILING, which a real group (0.98) does and such a screenshot does not. Measured on 838 text screenshots
(every one of the 78 that got names is caught), 2,908 drawings with a name in a test library (none lost) and 2,330
Danbooru drawings with a name (one lost: a grey comic page of a group).

numpy only, like character_head.py."""
import base64

import numpy as np

import character_photo_rows
from character_head import FEATURE_DIM

PERSON_FLOOR = 0.7
SCENE_FLOOR = 0.5
TEXT_FLOOR = 0.03            # text_focus: screenshots 0.06 to 0.96; named drawings at most 0.007 (0.21 on Danbooru)
TEXT_PERSON_CEILING = 0.9    # a picture of text keeps its names only with a person tag this sure
EMPTY_SCENE = 1   # the bits of PhotoCheck.kinds
CHARACTER = 2


def _logit(score: float) -> float:
    return float(np.log(score / (1.0 - score)))


def _strongest(rows, tags) -> np.ndarray:
    """[N] the highest logit of the tags ([tags, 769]) for each row."""
    return (rows @ tags[:, :FEATURE_DIM].T + tags[:, FEATURE_DIM]).max(axis=1)


class PhotoCheck:
    def __init__(self, person, scene, text=None):
        """[tags, 769] arrays: the 768 weights and the bias of each tag. Without text rows a picture of text is not
        looked for."""
        self._person = np.asarray(person, dtype=np.float32)
        self._scene = np.asarray(scene, dtype=np.float32)
        self._text = None if text is None or len(text) == 0 else np.asarray(text, dtype=np.float32)

    def kinds(self, features) -> np.ndarray:
        """[N] uint8 for [N,768] descriptions: bit EMPTY_SCENE for a photo, a landscape or a picture of text that shows
        nobody, bit CHARACTER for a person that is not in a photo or a landscape (a drawing of somebody); never both. A
        description that is not usable (NaN, infinite, all zero) is 0."""
        rows = np.asarray(features, dtype=np.float32)
        usable = np.isfinite(rows).all(axis=1) & rows.any(axis=1)
        if not usable.all():
            rows = np.where(usable[:, None], rows, 0.0).astype(np.float32, copy=False)
        person_logit = _strongest(rows, self._person)
        person = person_logit >= _logit(PERSON_FLOOR)
        scene = _strongest(rows, self._scene) >= _logit(SCENE_FLOOR)
        out = np.zeros(len(rows), dtype=np.uint8)
        out[usable & ~person & scene] = EMPTY_SCENE
        out[usable & person & ~scene] = CHARACTER
        if self._text is not None:
            text = _strongest(rows, self._text) >= _logit(TEXT_FLOOR)
            text &= person_logit < _logit(TEXT_PERSON_CEILING)
            out[usable & text] = EMPTY_SCENE
        return out

    def empty_scenes(self, features) -> np.ndarray:
        """[N] bool for [N,768] descriptions: True for a photo, a landscape or a picture of text without a person. A
        description that is not usable (NaN, infinite, all zero) is False."""
        return (self.kinds(features) & EMPTY_SCENE) != 0


def check_for(sha: str):
    """The PhotoCheck for the descriptions of the model with this SHA-256 (ListedHead.sha); None when the bundled rows
    come from another model: they would mean nothing there."""
    if sha != character_photo_rows.SHA:
        return None
    raw = np.frombuffer(base64.b64decode(character_photo_rows.ROWS), dtype="<f2")
    people, scenes = len(character_photo_rows.PERSON), len(character_photo_rows.SCENE)
    rows = raw.reshape(people + scenes + len(character_photo_rows.TEXT), FEATURE_DIM + 1)
    return PhotoCheck(rows[:people], rows[people:people + scenes], rows[people + scenes:])
