"""The settings of "People in photos" (which faces are kept, which are good enough to group and name, how alike two
faces must be) and the id of a face. The values were chosen by measurement (docs/evaluation-people-and-updates.md,
RESULT 2); more than one module uses them, so they live here. Standard library only."""
import hashlib

# Which detections are stored at all
KEEP_SCORE = 0.6  # the detector's score
KEEP_SIDE = 16    # pixels, the shorter side in the detection picture

# A clear face (is_clear): good enough to group and name. Blurred and turned faces look alike to SFace
CLEAR_SCORE = 0.8
CLEAR_STRENGTH = 8.0  # the length of SFace's vector before it is made length 1
CLEAR_SIDE = 40       # pixels, the shorter side in the read picture (longest side <= READ_SIDE)

# Likeness (cosine similarity), measured on public photos incl. relatives, 2026-12-22 (RESULT 2)
GROUP_LIKE = 0.50  # faces of one group
ASK_LIKE = 0.50    # for whole groups: "is this also X?"
MAYBE_LIKE = 0.40  # for single faces: only suggested
NAME_LIKE = 0.50   # named without asking
NAME_LEAD = 0.10   # ... only this far ahead of every other person and every rival

# Only for the speed of the grouping: the best faces first open small tight groups, which are then joined along the
# pairs that are near (at least GROUP_LIKE - NEAR_SLACK)
TIGHT_LIKE = 0.65  # a face and the centre of a tight group
NEAR_SLACK = 0.05

DETECT_SIDE = 1280  # the longest side of the picture the detector sees
READ_SIDE = 2560    # the longest side of the picture faces are cut from and described on
MAX_FACES = 300     # per photo, the largest ones
VECTOR_DIM = 128

FACE_ID_PATTERN = r"^[0-9a-f]{24}$"
PERSON_ID_PATTERN = r"^p:[0-9a-f]{32}$"


def is_clear(score, strength, side) -> bool:
    return bool(score >= CLEAR_SCORE and strength >= CLEAR_STRENGTH and side >= CLEAR_SIDE)


def face_id(file_key: str, box: tuple) -> str:
    """The id of the face at `box` (x, y, w, h in 1/10,000 of the upright photo) in the file `file_key`: the same
    after a new scan that finds it in the same place."""
    x, y, w, h = (int(value) for value in box)
    return hashlib.sha256(f"{file_key}|{x}|{y}|{w}|{h}".encode("utf-8")).hexdigest()[:24]
