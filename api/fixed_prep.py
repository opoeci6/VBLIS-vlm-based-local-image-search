"""The pre-resize for models that take pictures of one size (SigLIP, CLIP), for both engines.

Their processors turn the whole picture into a numpy array and back before they resize it with PIL. For a photo of 48
megapixels that copies 144 MB several times, with the GIL held. Resized with PIL first, to the size the processor would
pick itself, the same resize runs once without the GIL, and the processor's own becomes a plain same-size copy: the
resulting arrays are bit-identical, and large photos are prepared about a third faster."""
from typing import Optional

# The processors whose resize is the plain PIL one this module repeats
_PROCESSORS = frozenset({"SiglipImageProcessor", "CLIPImageProcessor"})


def _target(size, width: int, height: int) -> Optional[tuple]:
    """(width, height) a processor with this `size` setting resizes a picture to; None when it can't be told."""
    size = dict(size)
    if size.get("height") and size.get("width"):
        return int(size["width"]), int(size["height"])
    edge = size.get("shortest_edge")
    if not edge or size.get("longest_edge"):
        return None
    # transformers.image_transforms.get_resize_output_image_size: the short edge fits, the long one is cut to a whole number
    edge = int(edge)
    if width <= height:
        return edge, int(edge * height / width)
    return int(edge * width / height), edge


def exact_fixed_resize(processor, rgb):
    """The RGB picture resized the way `processor` would do it, or None when it is another kind of processor or the
    picture has that size already."""
    image_processor = getattr(processor, "image_processor", None)
    if type(image_processor).__name__ not in _PROCESSORS or not getattr(image_processor, "do_resize", False):
        return None
    resample = getattr(image_processor, "resample", None)
    if resample is None:
        return None
    target = _target(image_processor.size, *rgb.size)
    if target is None or target == rgb.size:
        return None
    return rgb.resize(target, resample=resample)
