"""Turn an uploaded picture into what is stored: a clean original and its previews.

Cards get shared and published through links, so nothing the camera wrote about the
photo may survive, above all not the GPS position. Every picture is therefore encoded
again from its pixels instead of being stored as received.
"""

import io
import warnings
from dataclasses import dataclass
from typing import Dict, List, Tuple

from PIL import Image, ImageCms, ImageOps, ImageSequence

# Long edge in px. Part of the URL, so removing one breaks clients.
PREVIEW_SIZES = (160, 320, 480, 640, 960)

# Enough for the 48 MP photos of current phones. The web client scales down before.
MAX_PIXELS = 50_000_000
# All frames of an animation together: they are all decoded.
MAX_ANIMATION_PIXELS = 200_000_000

_MIME_TYPES = {
    "JPEG": "image/jpeg",
    # A JPEG with further pictures behind it (many phones). Only the first is kept.
    "MPO": "image/jpeg",
    "PNG": "image/png",
    "WEBP": "image/webp",
    "GIF": "image/gif",
}

# What Pillow needs to write the pixels correctly. Everything else in `info` is dropped,
# since some encoders write parts of it back into the file.
_KEPT_INFO = ("transparency", "background", "loop", "duration", "disposal", "blend")


class UnsupportedImage(ValueError):
    """The file is not a picture we accept. The message is meant for the user."""


@dataclass
class ProcessedImage:
    mime_type: str
    width: int
    height: int
    original: bytes
    previews: Dict[int, bytes]


def process_image(data: bytes) -> ProcessedImage:
    """Blocking and CPU heavy, call it in a thread."""
    try:
        with warnings.catch_warnings():
            # Pillow warns about sizes that are below our own limit.
            warnings.simplefilter("ignore", Image.DecompressionBombWarning)
            return _process(data)
    except UnsupportedImage:
        raise
    except Image.DecompressionBombError:
        raise UnsupportedImage("The image has too many pixels.")
    except Exception as err:
        # Pillow raises a wide range of errors for damaged files.
        raise UnsupportedImage(
            "The file is damaged or not a PNG, JPEG, WebP or GIF image."
        ) from err


def _process(data: bytes) -> ProcessedImage:
    # Pillow goes by the content of the file, only these formats are tried.
    image = Image.open(io.BytesIO(data), formats=["JPEG", "PNG", "WEBP", "GIF"])
    mime_type = _MIME_TYPES[image.format]
    pixels = image.width * image.height
    if pixels > MAX_PIXELS:
        raise UnsupportedImage("The image has too many pixels.")

    frame_count = getattr(image, "n_frames", 1)
    if frame_count > 1 and mime_type != "image/jpeg":
        if pixels * frame_count > MAX_ANIMATION_PIXELS:
            raise UnsupportedImage("The animation is too large.")
        original = _encode_animation(image)
        image.seek(0)
        first = image.copy()
    else:
        original, first = _encode_still(image, mime_type, data)
    return ProcessedImage(
        mime_type=mime_type,
        width=first.width,
        height=first.height,
        original=original,
        previews=_make_previews(first),
    )


def _strip_info(image: Image.Image) -> None:
    image.info = {k: v for k, v in image.info.items() if k in _KEPT_INFO}


def _encode_still(
    image: Image.Image, mime_type: str, data: bytes
) -> Tuple[bytes, Image.Image]:
    icc_profile = image.info.get("icc_profile")
    upright = ImageOps.exif_transpose(image)
    turned = upright.size != image.size or image.getexif().get(0x0112, 1) != 1
    out = io.BytesIO()
    if mime_type == "image/jpeg":
        if not turned and image.format == "JPEG" and image.mode in ("L", "RGB"):
            # Same quantisation tables, so practically no loss.
            image.load()
            _strip_info(image)
            options = {"quality": "keep"}
            target = image
        else:
            target = upright
            if target.mode not in ("L", "RGB"):
                target = target.convert("RGB")
                icc_profile = None  # described the old colour space
            _strip_info(target)
            options = {"quality": 92}
        target.save(
            out, "JPEG", optimize=True, icc_profile=icc_profile, comment=b"", **options
        )
        upright = target
    else:
        _strip_info(upright)
        if mime_type == "image/webp":
            upright.save(
                out,
                "WEBP",
                icc_profile=icc_profile,
                lossless=_is_lossless_webp(data),
                quality=90,
            )
        elif mime_type == "image/png":
            upright.save(out, "PNG", icc_profile=icc_profile)
        else:
            upright.save(out, "GIF", comment=b"")
    first = upright.copy()
    if icc_profile:
        first.info["icc_profile"] = icc_profile
    return out.getvalue(), first


def _is_lossless_webp(data: bytes) -> bool:
    """Whether the first picture chunk of the file is a lossless one."""
    offset = 12
    while offset + 8 <= len(data):
        name = data[offset : offset + 4]
        if name in (b"VP8L", b"VP8 "):
            return name == b"VP8L"
        size = int.from_bytes(data[offset + 4 : offset + 8], "little")
        offset += 8 + size + size % 2
    return False


def _encode_animation(image: Image.Image) -> bytes:
    frames: List[Image.Image] = []
    durations: List[int] = []
    loop = image.info.get("loop")
    image_format = image.format
    for frame in ImageSequence.Iterator(image):
        frame.load()
        durations.append(int(frame.info.get("duration", 0)))
        copy = frame.copy()
        if image_format != "GIF":
            copy = copy.convert("RGBA")
        _strip_info(copy)
        # Pillow hands out complete frames. What the source said about combining them
        # does not apply any more.
        copy.info.pop("disposal", None)
        copy.info.pop("blend", None)
        copy.info.pop("duration", None)
        frames.append(copy)
    options = {"duration": durations}
    if loop is not None:
        options["loop"] = loop
    if image_format == "GIF":
        options["comment"] = b""
        # Without it transparent areas would show the frame before.
        options["disposal"] = 2
    elif image_format == "WEBP":
        options["quality"] = 90
    out = io.BytesIO()
    frames[0].save(
        out, image_format, save_all=True, append_images=frames[1:], **options
    )
    return out.getvalue()


def _make_previews(image: Image.Image) -> Dict[int, bytes]:
    has_alpha = image.has_transparency_data
    icc_profile = image.info.get("icc_profile")
    if icc_profile and image.mode in ("RGB", "RGBA", "L"):
        try:
            # Previews carry no profile, so their colours have to be sRGB.
            image = ImageCms.profileToProfile(
                image,
                ImageCms.ImageCmsProfile(io.BytesIO(icc_profile)),
                ImageCms.createProfile("sRGB"),
                outputMode="RGBA" if image.mode == "RGBA" else "RGB",
            )
        except (ImageCms.PyCMSError, OSError, ValueError):
            pass  # Slightly wrong colours in a preview are better than no image.
    image = image.convert("RGBA" if has_alpha else "RGB")
    image.info = {}
    previews: Dict[int, bytes] = {}
    # From large to small, each from the one before.
    for size in sorted(PREVIEW_SIZES, reverse=True):
        image.thumbnail((size, size), Image.Resampling.LANCZOS)
        out = io.BytesIO()
        image.save(out, "WEBP", quality=80)
        previews[size] = out.getvalue()
    return previews
