import os
import hashlib
import math
import pathlib
import re
import struct
import threading
from datetime import timedelta, timezone
from PIL import Image
import cv2
import av
from av.codec.hwaccel import hwdevices_available, HWAccel
from av.sidedata.sidedata import SideDataContainer, Type as SideDataType
import paths
from media_image import _check_gps, _format_offset, _format_taken, _parse_datetime, _text
from functools import partial
from thumbnail_cache import (
    get_or_create_thumbnail, is_thumbnail_cached, save_jpeg_thumbnail
)

try:
    av.logging.set_level(av.logging.ERROR)
except Exception:
    pass

VIDEO_EXTENSIONS = {".mp4", ".mov", ".mkv", ".avi", ".webm", ".m4v"}
VIDEO_SAMPLING_VERSION = "adaptive-v3"
VIDEO_ANALYSIS_INTERVAL_SECONDS = 0.5
VIDEO_MAX_SAMPLE_GAP_SECONDS = 5.0
VIDEO_MIN_SAMPLE_GAP_SECONDS = 0.5
VIDEO_SCENE_PIXEL_THRESHOLD = 0.16
VIDEO_SCENE_HISTOGRAM_THRESHOLD = 0.42
VIDEO_DUPLICATE_PIXEL_THRESHOLD = 0.035
VIDEO_DUPLICATE_HISTOGRAM_THRESHOLD = 0.12

CACHE_DIR = paths.CACHE_DIR
VIDEO_CACHE_DIR = paths.VIDEO_CACHE_DIR

def rotation_quarter_turns(rotation) -> int:
    """Counterclockwise quarter turns (0-3) that make a frame upright, from a PyAV or probe display rotation
    in degrees (counterclockwise, FFmpeg display-matrix convention; 270 shows as -90). Anything that is not
    a number counts as no rotation. For a mirrored video (is_mirrored) they are the turns after the flip."""
    try:
        return int(round(float(rotation or 0) / 90)) % 4
    except (TypeError, ValueError, OverflowError):
        return 0

# A mirrored video's rotation is this plus the turn in degrees that follows a horizontal flip of the stored
# frame, so that one integer carries the whole display transform. PyAV's rotations are within -180..180.
_MIRRORED = 360

def is_mirrored(rotation) -> bool:
    try:
        return int(round(float(rotation or 0))) >= _MIRRORED
    except (TypeError, ValueError, OverflowError):
        return False

def _display_matrix(frame):
    """The 9 integers of a decoded frame's display matrix, None when it has none or it can't be read."""
    try:
        # Not frame.side_data: PyAV keeps that container on the frame, a reference cycle that holds every
        # decoded picture in memory until the garbage collector runs
        data = SideDataContainer(frame).get(SideDataType.DISPLAYMATRIX)
        return None if data is None else struct.unpack("9i", bytes(data))
    except Exception:
        return None

def _frame_rotation(frame):
    """The display transform of a decoded frame: PyAV's rotation, or 360 + d for a mirroring display matrix
    (PyAV reads only an angle from one, which is wrong for it)."""
    matrix = _display_matrix(frame)
    if matrix is not None:
        a, b, _, c, d = matrix[:5]  # a stored pixel (p, q) is shown at (a*p + c*q, b*p + d*q)
        if a * d - b * c < 0:
            # Without the horizontal flip (a and b negated) the matrix is a plain rotation
            return _MIRRORED + rotation_quarter_turns(math.degrees(math.atan2(b, -a))) * 90
    return getattr(frame, "rotation", 0)

_UPRIGHT_ROTATE_CODES = {
    1: cv2.ROTATE_90_COUNTERCLOCKWISE,
    2: cv2.ROTATE_180,
    3: cv2.ROTATE_90_CLOCKWISE,
}

def _rotate_upright(bgr_arr, rotation):
    """Flip and turn a BGR array upright for a display rotation; returns it unchanged for no rotation."""
    if is_mirrored(rotation):
        bgr_arr = cv2.flip(bgr_arr, 1)
    turns = rotation_quarter_turns(rotation)
    if turns == 0:
        return bgr_arr
    return cv2.rotate(bgr_arr, _UPRIGHT_ROTATE_CODES[turns])

def _frame_to_bgr(frame):
    """A decoded PyAV frame as an upright BGR array. PyAV reports the container's display matrix on the
    frame but to_ndarray does not apply it."""
    return _rotate_upright(frame.to_ndarray(format="bgr24"), _frame_rotation(frame))

def _open_capture(filepath):
    """cv2.VideoCapture with OpenCV's own display-rotation handling on. OpenCV applies the rotation itself,
    also after seeks, so frames read from it must not be rotated again. It only rotates: a mirrored video is
    not shown right on this fallback."""
    capture = cv2.VideoCapture(filepath)
    try:
        capture.set(cv2.CAP_PROP_ORIENTATION_AUTO, 1)
    except Exception:
        pass  # a build without the property rotates (or not) on its own terms
    return capture

def _rotation_tag(rotation) -> str:
    turns = rotation_quarter_turns(rotation)
    tag = f":rot{turns * 90}" if turns else ""
    return tag + ":flip" if is_mirrored(rotation) else tag

def get_video_signature(filepath, rotation=0, stat=None):
    """Return a cheap signature that changes with the video or sampling strategy. A rotated (phone portrait)
    or mirrored video gets that appended, so videos indexed sideways or mirrored before frames were turned
    upright are indexed again; any other video keeps the signature it always had."""
    if stat is None:
        stat = os.stat(filepath)
    sampling_signature = ":".join(str(value) for value in (
        VIDEO_SAMPLING_VERSION,
        VIDEO_ANALYSIS_INTERVAL_SECONDS,
        VIDEO_MAX_SAMPLE_GAP_SECONDS,
        VIDEO_MIN_SAMPLE_GAP_SECONDS,
        VIDEO_SCENE_PIXEL_THRESHOLD,
        VIDEO_SCENE_HISTOGRAM_THRESHOLD,
        VIDEO_DUPLICATE_PIXEL_THRESHOLD,
        VIDEO_DUPLICATE_HISTOGRAM_THRESHOLD
    ))
    return f"{stat.st_mtime_ns}:{stat.st_size}:{sampling_signature}{_rotation_tag(rotation)}"

# Hardware decode state shared by every decoding thread, guarded by _hw_lock.
# _preferred_decoder is the last hardware target that worked (CPU is never stored here, so hardware is
# always tried first again). A target that has never worked and failed _HW_MAX_FAILURES times is skipped
# for the rest of the process; one that has worked once is never skipped, its failures are codec-specific.
_HW_MAX_FAILURES = 3
_hw_lock = threading.Lock()
_preferred_decoder = None
_hw_successes = set()
_hw_failures = {}

def _is_hw_skipped(target):
    with _hw_lock:
        return target not in _hw_successes and _hw_failures.get(target, 0) >= _HW_MAX_FAILURES

def _record_hw_success(target):
    global _preferred_decoder
    with _hw_lock:
        _hw_successes.add(target)
        _preferred_decoder = target

def _record_hw_failure(target):
    with _hw_lock:
        _hw_failures[target] = _hw_failures.get(target, 0) + 1

def _close_quietly(container):
    try:
        container.close()
    except Exception:
        pass

def _open_hardware(filepath, target, label):
    """Open with one hardware target; return (container, stream, label) or None, closing a failed container."""
    container = None
    try:
        hw = HWAccel(target)
        container = av.open(filepath, hwaccel=hw)
        if container.streams.video:
            stream = container.streams.video[0]
            # Verify decoder works by decoding first frame
            for frame in container.decode(stream):
                container.seek(0)
                return container, stream, label
    except Exception:
        pass
    if container is not None:
        _close_quietly(container)
    return None

def _open_cpu(filepath):
    """Open with CPU software decoding; return (container, stream, label) or None when there is no video stream.
    Raises ValueError when the file cannot be opened."""
    container = None
    try:
        container = av.open(filepath)
        if container.streams.video:
            stream = container.streams.video[0]
            return container, stream, "cpu-software (fallback)"
    except Exception as e:
        if container is not None:
            _close_quietly(container)
        raise ValueError(f"Video could not be opened: {e}")
    _close_quietly(container)
    return None

def open_video_cascade(filepath):
    """Open video using a 3-stage cascading hardware acceleration pipeline:
    Stage 1: iGPU priority (D3D11VA / QSV) - preserves dGPU VRAM for AI models.
    Stage 2: dGPU secondary (CUDA / DXVA2 / D3D12VA / AMF) - discrete GPU hardware decode.
    Stage 3: CPU software decoding (libavcodec) - universal safety net for exotic/old codecs.
    The hardware target that last worked is tried first, then the stages in order; targets that never
    worked on this machine are skipped after repeated failures.
    """
    try:
        available_hw = set(hwdevices_available())
    except Exception:
        available_hw = set()

    candidates = []
    for target in ["d3d11va", "qsv"]:
        if target in available_hw:
            candidates.append((target, f"hw-{target} (iGPU priority)"))
    for target in ["cuda", "dxva2", "d3d12va", "amf"]:
        if target in available_hw:
            candidates.append((target, f"hw-{target} (dGPU secondary)"))

    preferred = _preferred_decoder
    candidates.sort(key=lambda candidate: candidate[0] != preferred)  # stable: stage order otherwise

    for target, label in candidates:
        if _is_hw_skipped(target):
            continue
        opened = _open_hardware(filepath, target, label)
        if opened is not None:
            _record_hw_success(target)
            return opened
        _record_hw_failure(target)

    # Stage 3: Universal CPU Software Decoding Fallback
    return _open_cpu(filepath)

def get_video_frame_cache_path(filepath: str, timestamp_seconds: float, cache_dir: pathlib.Path = None, stat=None,
                               rotation=0) -> pathlib.Path:
    """Cache file of one video frame thumbnail. The video's display rotation is part of the key of a rotated or
    mirrored video, so thumbnails cached before frames were turned upright are never used again."""
    if stat is None:
        stat = os.stat(filepath)
    cache_key = hashlib.sha256(
        (f"{os.path.abspath(filepath)}:{stat.st_mtime_ns}:{stat.st_size}:{float(timestamp_seconds):.3f}"
         f"{_rotation_tag(rotation)}").encode("utf-8")
    ).hexdigest()
    
    if cache_dir is None:
        cache_dir = VIDEO_CACHE_DIR
        legacy_dir = CACHE_DIR
    else:
        cache_dir = pathlib.Path(cache_dir)
        legacy_dir = cache_dir.parent

    target_path = cache_dir / f"{cache_key}_video_frame.jpg"
    if target_path.exists():
        return target_path

    # Check legacy path in root cache dir and migrate if found
    legacy_path = legacy_dir / f"{cache_key}_video_frame.jpg"
    if legacy_path.exists():
        try:
            cache_dir.mkdir(parents=True, exist_ok=True)
            legacy_path.replace(target_path)
            return target_path
        except Exception:
            return legacy_path

    return target_path

def save_video_frame_thumbnail(filepath: str, timestamp_seconds: float, image: Image.Image, cache_dir: pathlib.Path = None, stat=None,
                               rotation=0):
    """Save a 480x480 thumbnail directly from an in-memory PIL image into videos cache without extra decoding.
    rotation only tags the cache key; the image is already upright."""
    try:
        cache_dir = VIDEO_CACHE_DIR if cache_dir is None else pathlib.Path(cache_dir)
        cache_dir.mkdir(parents=True, exist_ok=True)
        out_path = get_video_frame_cache_path(filepath, timestamp_seconds, cache_dir, stat, rotation)
        if not is_thumbnail_cached(out_path):
            thumb = image.copy()
            get_or_create_thumbnail(out_path, partial(save_jpeg_thumbnail, thumb))
            thumb.close()
    except Exception as e:
        print(f"Failed to cache index-time video thumbnail for {filepath} at {timestamp_seconds}s: {e}")

def extract_video_frame(filepath, timestamp_seconds):
    """Decode one RGB video frame at or immediately after the requested timestamp."""
    try:
        container, stream, _ = open_video_cascade(filepath)
        try:
            target_sec = max(0.0, float(timestamp_seconds))
            time_base = float(stream.time_base) if stream.time_base else 0.001
            target_pts = int(round(target_sec / time_base))
            
            try:
                container.seek(target_pts, stream=stream, backward=True)
            except Exception:
                container.seek(0)

            closest_frame = None
            for frame in container.decode(stream):
                frame_ts = float(frame.pts * stream.time_base) if (frame.pts is not None and stream.time_base) else 0.0
                closest_frame = frame
                if frame_ts >= target_sec - 0.05:
                    break

            if closest_frame is None:
                container.seek(0)
                for frame in container.decode(stream):
                    closest_frame = frame
                    break

            if closest_frame is not None:
                bgr_arr = _frame_to_bgr(closest_frame)
                rgb_arr = cv2.cvtColor(bgr_arr, cv2.COLOR_BGR2RGB)
                return Image.fromarray(rgb_arr)
        finally:
            container.close()
    except Exception:
        pass

    # Fallback to OpenCV if PyAV extraction fails
    capture = _open_capture(filepath)
    try:
        if not capture.isOpened():
            raise ValueError("Video could not be opened.")
        capture.set(cv2.CAP_PROP_POS_MSEC, max(0.0, timestamp_seconds) * 1000.0)
        success, frame = capture.read()
        if not success or frame is None:
            capture.set(cv2.CAP_PROP_POS_MSEC, 0.0)
            success, frame = capture.read()
            if not success or frame is None:
                raise ValueError(f"Video frame could not be decoded at {timestamp_seconds:.2f}s.")
        frame = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
        return Image.fromarray(frame)
    finally:
        capture.release()

def extract_video_frames_batch(filepath: str, timestamps: list, cache_dir: pathlib.Path, on_frame_saved=None,
                               rotation=0):
    """Extract and cache multiple video frame thumbnails in a single sequential decode pass. rotation is the
    video's display rotation and only tags the cache keys; every frame is turned upright from its own."""
    if not os.path.isfile(filepath) or not timestamps:
        return []

    cache_dir = pathlib.Path(cache_dir)
    cache_dir.mkdir(parents=True, exist_ok=True)
    stat = os.stat(filepath)

    uncached_ts = []
    for ts in timestamps:
        p = get_video_frame_cache_path(filepath, ts, cache_dir, stat, rotation)
        if not is_thumbnail_cached(p):
            uncached_ts.append(float(ts))
        elif on_frame_saved:
            on_frame_saved(ts)

    if not uncached_ts:
        return [str(get_video_frame_cache_path(filepath, ts, cache_dir, stat, rotation)) for ts in timestamps]

    sorted_ts = sorted(set(uncached_ts))
    processed_set = set()

    # Attempt 1: Single-pass hardware-accelerated / PyAV cascade
    try:
        container, stream, _ = open_video_cascade(filepath)
        try:
            time_base = float(stream.time_base) if stream.time_base else 0.001
            first_ts = sorted_ts[0]
            first_pts = int(round(max(0.0, first_ts) / time_base))
            try:
                container.seek(first_pts, stream=stream, backward=True)
            except Exception:
                container.seek(0)

            ts_idx = 0
            num_ts = len(sorted_ts)
            last_frame = None

            for frame in container.decode(stream):
                frame_ts = float(frame.pts * stream.time_base) if (frame.pts is not None and stream.time_base) else 0.0
                last_frame = frame

                while ts_idx < num_ts and frame_ts >= sorted_ts[ts_idx] - 0.05:
                    target_ts = sorted_ts[ts_idx]
                    out_path = get_video_frame_cache_path(filepath, target_ts, cache_dir, stat, rotation)
                    if not is_thumbnail_cached(out_path):
                        bgr_arr = _frame_to_bgr(frame)
                        rgb_arr = cv2.cvtColor(bgr_arr, cv2.COLOR_BGR2RGB)
                        pil_img = Image.fromarray(rgb_arr)
                        get_or_create_thumbnail(out_path, partial(save_jpeg_thumbnail, pil_img))
                        pil_img.close()
                    if on_frame_saved:
                        on_frame_saved(target_ts)
                    processed_set.add(target_ts)
                    ts_idx += 1

                if ts_idx >= num_ts:
                    break

            # If stream ended before reaching the latest timestamps, use the last decoded frame
            while ts_idx < num_ts and last_frame is not None:
                target_ts = sorted_ts[ts_idx]
                out_path = get_video_frame_cache_path(filepath, target_ts, cache_dir, stat, rotation)
                if not is_thumbnail_cached(out_path):
                    bgr_arr = _frame_to_bgr(last_frame)
                    rgb_arr = cv2.cvtColor(bgr_arr, cv2.COLOR_BGR2RGB)
                    pil_img = Image.fromarray(rgb_arr)
                    get_or_create_thumbnail(out_path, partial(save_jpeg_thumbnail, pil_img))
                    pil_img.close()
                if on_frame_saved:
                    on_frame_saved(target_ts)
                processed_set.add(target_ts)
                ts_idx += 1
        finally:
            container.close()
    except Exception as e:
        print(f"Batch PyAV extraction error for {filepath}: {e}")

    # Fallback with OpenCV for any timestamps not decoded
    remaining_ts = [ts for ts in sorted_ts if ts not in processed_set]
    if remaining_ts:
        capture = _open_capture(filepath)
        try:
            for ts in remaining_ts:
                out_path = get_video_frame_cache_path(filepath, ts, cache_dir, stat, rotation)
                if not is_thumbnail_cached(out_path):
                    capture.set(cv2.CAP_PROP_POS_MSEC, max(0.0, ts) * 1000.0)
                    success, frame = capture.read()
                    if success and frame is not None:
                        rgb_arr = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
                        pil_img = Image.fromarray(rgb_arr)
                        get_or_create_thumbnail(out_path, partial(save_jpeg_thumbnail, pil_img))
                        pil_img.close()
                if on_frame_saved:
                    on_frame_saved(ts)
        finally:
            capture.release()

    return [str(get_video_frame_cache_path(filepath, ts, cache_dir, stat, rotation)) for ts in timestamps]

def _build_frame_descriptor(frame):
    """Build a small spatial and color descriptor for inexpensive frame comparison."""
    reduced = cv2.resize(frame, (160, 90), interpolation=cv2.INTER_AREA)
    grayscale = cv2.cvtColor(reduced, cv2.COLOR_BGR2GRAY)
    grayscale = cv2.GaussianBlur(grayscale, (5, 5), 0)
    hsv = cv2.cvtColor(reduced, cv2.COLOR_BGR2HSV)
    histogram = cv2.calcHist([hsv], [0, 1], None, [24, 16], [0, 180, 0, 256])
    cv2.normalize(histogram, histogram)
    return grayscale, histogram


def _compare_frame_descriptors(first, second):
    """Return normalized spatial and color differences between two descriptors."""
    pixel_difference = cv2.mean(cv2.absdiff(first[0], second[0]))[0] / 255.0
    histogram_difference = cv2.compareHist(
        first[1], second[1], cv2.HISTCMP_BHATTACHARYYA
    )
    return float(pixel_difference), float(histogram_difference)


def _iter_video_analysis_frames(filepath, analysis_interval_seconds, should_cancel=None):
    """Yield low-frequency source frames (timestamp, bgr_array, rotation) using 3-stage cascading decoder.
    PyAV frames come as stored, with their display rotation still to apply: the scene and duplicate checks
    compare them as stored, which keeps a portrait video's frames undistorted in the 160x90 descriptor and its
    sampled timestamps what they were before frames were turned upright. OpenCV frames come upright already
    (rotation 0)."""
    try:
        container, stream, _ = open_video_cascade(filepath)
    except Exception:
        container = None

    if container is not None:
        try:
            fps = float(stream.average_rate or stream.base_rate or 30.0)
            time_base = float(stream.time_base) if stream.time_base else (1.0 / fps)
            last_analysis_ts = -1.0

            for frame in container.decode(stream):
                if should_cancel and should_cancel():
                    break
                ts = float(frame.pts * time_base) if frame.pts is not None else 0.0
                if last_analysis_ts < 0 or (ts - last_analysis_ts >= analysis_interval_seconds * 0.95):
                    bgr_arr = frame.to_ndarray(format="bgr24")
                    yield ts, bgr_arr, _frame_rotation(frame)
                    last_analysis_ts = ts
            return
        finally:
            container.close()

    # OpenCV Fallback if PyAV could not be opened
    capture = _open_capture(filepath)
    try:
        if not capture.isOpened():
            raise ValueError("Video could not be opened.")
        fps = float(capture.get(cv2.CAP_PROP_FPS) or 30.0)
        step_frames = max(1, round(fps * analysis_interval_seconds))
        frame_index = 0
        while True:
            if should_cancel and should_cancel():
                break
            if frame_index % step_frames == 0:
                success, frame = capture.read()
                if not success or frame is None:
                    break
                pos_msec = capture.get(cv2.CAP_PROP_POS_MSEC)
                ts = (pos_msec / 1000.0) if pos_msec > 0 else (frame_index / fps)
                yield ts, frame, 0
            else:
                if not capture.grab():
                    break
            frame_index += 1
    finally:
        capture.release()


def iter_video_frames(
    filepath,
    analysis_interval_seconds=VIDEO_ANALYSIS_INTERVAL_SECONDS,
    should_cancel=None
):
    """Yield scene-aware, de-duplicated PIL frames without modifying the video."""
    previous_descriptor = None
    last_selected_descriptor = None
    last_selected_timestamp = None
    scene_id = 0

    for timestamp, frame, rotation in _iter_video_analysis_frames(
        filepath, analysis_interval_seconds, should_cancel=should_cancel
    ):
        if should_cancel and should_cancel():
            break

        descriptor = _build_frame_descriptor(frame)
        scene_changed = False
        scene_score = 0.0

        if previous_descriptor is not None:
            pixel_difference, histogram_difference = _compare_frame_descriptors(
                previous_descriptor, descriptor
            )
            scene_changed = (
                pixel_difference >= VIDEO_SCENE_PIXEL_THRESHOLD
                or histogram_difference >= VIDEO_SCENE_HISTOGRAM_THRESHOLD
            )
            scene_score = max(
                pixel_difference / VIDEO_SCENE_PIXEL_THRESHOLD,
                histogram_difference / VIDEO_SCENE_HISTOGRAM_THRESHOLD
            )
            if scene_changed:
                scene_id += 1

        elapsed_since_selection = (
            float("inf")
            if last_selected_timestamp is None
            else timestamp - last_selected_timestamp
        )
        is_first_frame = last_selected_descriptor is None
        is_scene_candidate = (
            scene_changed
            and elapsed_since_selection >= VIDEO_MIN_SAMPLE_GAP_SECONDS
        )
        is_interval_candidate = elapsed_since_selection >= VIDEO_MAX_SAMPLE_GAP_SECONDS
        should_select = is_first_frame or is_scene_candidate or is_interval_candidate

        if should_select and last_selected_descriptor is not None:
            selected_pixel_difference, selected_histogram_difference = (
                _compare_frame_descriptors(last_selected_descriptor, descriptor)
            )
            is_near_duplicate = (
                selected_pixel_difference <= VIDEO_DUPLICATE_PIXEL_THRESHOLD
                and selected_histogram_difference <= VIDEO_DUPLICATE_HISTOGRAM_THRESHOLD
            )
            if is_near_duplicate:
                should_select = False

        if should_select:
            if is_first_frame:
                sampling_reason = "first_frame"
            elif is_scene_candidate:
                sampling_reason = "scene_change"
            else:
                sampling_reason = "max_gap"

            rgb_frame = cv2.cvtColor(_rotate_upright(frame, rotation), cv2.COLOR_BGR2RGB)
            yield timestamp, Image.fromarray(rgb_frame), {
                "scene_id": scene_id,
                "sampling_reason": sampling_reason,
                "scene_change_score": float(scene_score)
            }
            last_selected_descriptor = descriptor
            last_selected_timestamp = timestamp

        previous_descriptor = descriptor

_ISO6709_RE = re.compile(r"([+-]\d{2}(?:\.\d+)?)([+-]\d{3}(?:\.\d+)?)([+-]\d+(?:\.\d+)?)?(?:CRS[^/]*)?/?")
_EPOCH_DATES = {(1904, 1, 1), (1970, 1, 1)}  # QuickTime and Unix zero, written by tools that know no date

def _first_frame_rotation(container, stream) -> int:
    """Display rotation of the first decoded frame (see _frame_rotation); 0 when no frame can be decoded."""
    try:
        for frame in container.decode(stream):
            return int(round(_frame_rotation(frame) or 0))
    except Exception:
        pass
    return 0

def _video_date(metadata):
    """(taken_at, taken_offset) from container metadata: the QuickTime creation date as written (wall time
    plus its offset), else creation_time (UTC) converted to this PC's local time."""
    for key in ("com.apple.quicktime.creationdate", "creation_time"):
        parsed = _parse_datetime(metadata.get(key))
        if not parsed or (parsed[0].year, parsed[0].month, parsed[0].day) in _EPOCH_DATES:
            continue
        moment, offset = parsed
        if key == "creation_time":
            utc_offset = timedelta(0)
            if offset:
                sign = -1 if offset[0] == "-" else 1
                utc_offset = sign * timedelta(hours=int(offset[1:3]), minutes=int(offset[4:6]))
            try:
                local = moment.replace(tzinfo=timezone(utc_offset)).astimezone()
            except (OSError, OverflowError, ValueError):
                continue  # Windows cannot convert a time before 1970
            return _format_taken(local.replace(tzinfo=None)), _format_offset(local.utcoffset())
        return _format_taken(moment), offset
    return None, None

def _video_gps(metadata):
    """(lat, lon, alt) from an ISO 6709 decimal-degree location string; DMS forms are ignored."""
    for key in ("com.apple.quicktime.location.iso6709", "location", "location-eng"):
        text = _text(metadata.get(key))
        match = _ISO6709_RE.fullmatch(text) if text else None
        if match:
            lat, lon, alt = (float(part) if part else None for part in match.groups())
            return _check_gps(lat, lon, alt)
    return None, None, None

def probe_video_info(path) -> dict:
    """Size, rotation, duration, date taken and GPS of a video file from its container header plus its first
    frame (CPU decode only). width/height are the upright size, swapped for a 90/270 degree rotation;
    rotation is 360 or more for a mirrored video (see is_mirrored).
    Raises when the file cannot be opened or has no video stream."""
    container = av.open(path)
    try:
        if not container.streams.video:
            raise ValueError("No video stream")
        stream = container.streams.video[0]
        if container.duration is not None:
            duration_s = container.duration / 1_000_000
        elif stream.duration is not None and stream.time_base is not None:
            duration_s = float(stream.duration * stream.time_base)
        else:
            duration_s = None
        rotation = _first_frame_rotation(container, stream)
        width = getattr(stream.codec_context, "width", 0) or stream.width
        height = getattr(stream.codec_context, "height", 0) or stream.height
        if abs(rotation) % 180 == 90:
            width, height = height, width
        metadata = {str(key).lower(): value for key, value in (container.metadata or {}).items()}
        taken_at, taken_offset = _video_date(metadata)
        lat, lon, alt = _video_gps(metadata)
        return {"width": width, "height": height, "rotation": rotation, "duration_s": duration_s,
                "taken_at": taken_at, "taken_offset": taken_offset,
                "gps_lat": lat, "gps_lon": lon, "gps_alt": alt}
    finally:
        _close_quietly(container)
