"""Faces in one photo, with the two models of face_assets through cv2: where they are (YuNet) and a vector of 128
numbers that says what each one looks like (SFace). Also the small square picture of a face the window shows.

Two sizes of the photo are used. The detector sees a copy with its longest side at most DETECT_SIDE; each face is then
aligned and described on the read picture (at most READ_SIDE), so that SFace gets the detail."""
import io
import math
import os
import threading
from typing import NamedTuple

import cv2
import numpy as np
from PIL import Image, ImageOps

import face_rules
from media_image import open_image_upright

UNIT = 10000         # boxes and points are whole numbers in 1/10,000 of the upright width (x) and height (y)
NMS = 0.3            # two detections that overlap more than this are one face
TOP_K = 5000         # candidates the detector keeps before that
CROP_MARGIN = 0.7    # crop(): the square is this much wider than the longer side of the box
CROP_GREY = (128, 128, 128)
CROP_QUALITY = 85
_JPEG_EXTENSIONS = (".jpg", ".jpeg")


class FoundFace(NamedTuple):
    box: tuple          # x, y, w, h in 1/10,000; may stick out of the photo
    points: tuple       # ten numbers in the same unit: the two eyes, the nose, the two corners of the mouth (x, y)
    score: float        # the detector's
    strength: float     # the length of SFace's vector before it is made length 1: low for blurred and turned faces
    side: float         # the shorter side of the box in pixels of the read picture
    vector: np.ndarray  # float32[128], length 1


class PhotoFaces(NamedTuple):
    width: int   # the upright size of the photo as read
    height: int
    faces: tuple  # FoundFace, the largest first


# ------------------------------------------------------------------ pictures

def _open_upright(path, side: int) -> Image.Image:
    """open_image_upright, but a JPEG at least twice as big as needed is decoded at a half, a quarter or an eighth of
    its size (never with a longest side below `side`), which is much faster. The orientation is applied the same way."""
    if os.path.splitext(os.fspath(path))[1].lower() in _JPEG_EXTENSIONS:
        with Image.open(path) as image:
            width, height = image.size
            longest = max(width, height)
            if image.format == "JPEG" and longest >= 2 * side:
                # draft keeps BOTH sides at least this big, so ask in the photo's own shape
                image.draft("RGB", (math.ceil(width * side / longest), math.ceil(height * side / longest)))
                return ImageOps.exif_transpose(image)
    return open_image_upright(path)[0]


def _rgb(image: Image.Image) -> Image.Image:
    if image.mode == "P":
        image = image.convert("RGBA")  # a palette with transparency converts badly straight to RGB
    return image if image.mode == "RGB" else image.convert("RGB")


def _shrink(picture: np.ndarray, side: int) -> np.ndarray:
    """The picture with its longest side at most `side`."""
    height, width = picture.shape[:2]
    longest = max(height, width)
    if longest <= side:
        return picture
    size = (max(1, round(width * side / longest)), max(1, round(height * side / longest)))
    return cv2.resize(picture, size, interpolation=cv2.INTER_AREA)


def _read_picture(path) -> np.ndarray:
    """The photo upright, longest side at most READ_SIDE, as cv2 wants it (uint8, BGR)."""
    image = _open_upright(path, face_rules.READ_SIDE)
    try:
        bgr = np.ascontiguousarray(np.asarray(_rgb(image))[:, :, ::-1])
    finally:
        image.close()
    return _shrink(bgr, face_rules.READ_SIDE)


# ------------------------------------------------------------------ cv2

_create_lock = threading.Lock()  # the log level is the process's: changed and restored by one thread at a time


def _create(models) -> tuple:
    """(detector, recognizer) from the model bytes. cv2 warns for each model that it cannot choose a target, which
    means nothing here: warnings are off while they are made."""
    empty = np.empty(0, np.uint8)
    log = getattr(getattr(cv2, "utils", None), "logging", None)
    with _create_lock:
        level = None
        if log is not None:
            level = log.getLogLevel()
            log.setLogLevel(log.LOG_LEVEL_ERROR)
        try:
            detector = cv2.FaceDetectorYN.create("onnx", models.yunet, empty, (320, 320), face_rules.KEEP_SCORE,
                                                 NMS, TOP_K)
            recognizer = cv2.FaceRecognizerSF.create("onnx", models.sface, empty)
        finally:
            if level is not None:
                log.setLogLevel(level)
    return detector, recognizer


# cv2.setNumThreads is one setting for the whole process. The scan reads photos on several threads, and cv2 is fastest
# with one of its own per thread, so it is 1 while any engine is open
_threads_lock = threading.Lock()
_open_engines = 0
_threads_before = 0


def _take_cv2_threads():
    global _open_engines, _threads_before
    with _threads_lock:
        if _open_engines == 0:
            _threads_before = cv2.getNumThreads()
            cv2.setNumThreads(1)
        _open_engines += 1


def _give_cv2_threads_back():
    global _open_engines
    with _threads_lock:
        _open_engines -= 1
        if _open_engines == 0:
            cv2.setNumThreads(_threads_before)


class FaceEngine:
    """Thread-safe: each thread gets its own pair of cv2 objects. close() it, also for cv2's thread setting."""

    def __init__(self, models):
        """models: face_assets.Models. Raises when cv2 cannot make the two objects from them."""
        self.models = models
        self._lock = threading.Lock()
        self._local = threading.local()
        self._closed = False
        _take_cv2_threads()
        try:
            self._spare = _create(models)  # so a bad file fails here; the first thread that reads takes it
        except BaseException:
            _give_cv2_threads_back()
            raise

    def _pair(self) -> tuple:
        local = self._local
        pair = getattr(local, "pair", None)
        if pair is None:
            with self._lock:
                pair, self._spare = self._spare, None
            if pair is None:
                pair = _create(self.models)
            local.pair = pair
        return pair

    def close(self):
        with self._lock:
            if self._closed:
                return
            self._closed = True
            self._spare = None
            self._local = threading.local()
        _give_cv2_threads_back()

    def read(self, path) -> PhotoFaces:
        """The faces of one photo; none gives an empty tuple. Raises for a photo that can't be opened (the message of
        that exception may hold the path: not for the log)."""
        if self._closed:
            raise RuntimeError("The face engine is closed")
        detector, recognizer = self._pair()
        picture = _read_picture(path)
        height, width = picture.shape[:2]
        small = _shrink(picture, face_rules.DETECT_SIDE)
        small_height, small_width = small.shape[:2]
        detector.setInputSize((small_width, small_height))
        found = detector.detect(small)[1]  # None, or a row per face: x, y, w, h, five points, score
        rows = [] if found is None else [row for row in np.asarray(found, np.float32)
                                         if np.isfinite(row).all() and min(row[2], row[3]) >= face_rules.KEEP_SIDE]
        rows.sort(key=lambda row: float(row[2]) * float(row[3]), reverse=True)
        # The 14 numbers before the score are x, y pairs (the box's width and height too)
        to_picture = np.array([width / small_width, height / small_height] * 7, np.float32)
        faces = []
        for row in rows[:face_rules.MAX_FACES]:
            row = row.copy()
            row[:14] *= to_picture
            vector = np.array(recognizer.feature(recognizer.alignCrop(picture, row))[0], np.float32)
            strength = float(np.linalg.norm(vector))
            if not (strength > 0 and math.isfinite(strength)):
                continue  # nothing to compare it with
            numbers = [int(round(float(value) * UNIT / (width if i % 2 == 0 else height)))
                       for i, value in enumerate(row[:14])]
            faces.append(FoundFace(box=tuple(numbers[:4]), points=tuple(numbers[4:]), score=float(row[14]),
                                   strength=strength, side=float(min(row[2], row[3])), vector=vector / strength))
        return PhotoFaces(width, height, tuple(faces))


def crop(path, box, size) -> bytes:
    """A square JPEG of `size` pixels with the face of `box` (x, y, w, h in 1/10,000) in the middle and a margin around
    it, upright, grey where the square leaves the photo. It carries no metadata of the photo."""
    image = _open_upright(path, face_rules.READ_SIDE)
    try:
        width, height = image.size
        x, y = box[0] * width / UNIT, box[1] * height / UNIT
        w, h = box[2] * width / UNIT, box[3] * height / UNIT
        side = max(1, round(max(w, h) * (1 + CROP_MARGIN)))
        left, top = round(x + w / 2 - side / 2), round(y + h / 2 - side / 2)
        square = Image.new("RGB", (side, side), CROP_GREY)
        inside = (max(left, 0), max(top, 0), min(left + side, width), min(top + side, height))
        if inside[0] < inside[2] and inside[1] < inside[3]:
            square.paste(_rgb(image.crop(inside)), (inside[0] - left, inside[1] - top))
    finally:
        image.close()
    out = io.BytesIO()
    square.resize((size, size), Image.Resampling.LANCZOS).save(out, "JPEG", quality=CROP_QUALITY)
    return out.getvalue()
