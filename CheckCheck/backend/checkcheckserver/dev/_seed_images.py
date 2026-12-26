"""Drawn landscapes for the seeded image cards, so the repo needs no photo files."""

import io
import math
import random

from PIL import Image, ImageDraw

# Sky top, sky bottom, sun, hills from far to near.
_SCENES = [
    ("#3b7dc4", "#cfe6f5", "#fff3c4", ["#8fb3c9", "#5f9075", "#3f6f4f", "#28502f"]),
    ("#2c2a5a", "#f2905c", "#ffe0a3", ["#a8587a", "#74406f", "#472b57", "#2a1a3a"]),
    ("#6fb7d6", "#f6ead2", "#ffffff", ["#d9b98a", "#c29a62", "#a67c45", "#82602f"]),
    ("#101c3d", "#3f5f94", "#f1f4ff", ["#33507f", "#263e66", "#1a2c4b", "#101c30"]),
    ("#8ccbd8", "#fbf4dc", "#ffe48a", ["#86c0b0", "#4fa08c", "#2d7f74", "#1b5a5a"]),
    ("#b9c4cf", "#eef0f0", "#ffffff", ["#a9b5b9", "#7f9196", "#596c70", "#3a4a4d"]),
]


def landscape(number: int, width: int, height: int) -> bytes:
    """A JPEG. The same arguments always give the same picture."""
    rng = random.Random(number)
    top, bottom, sun, hills = _SCENES[number % len(_SCENES)]
    sky = Image.new("RGB", (1, 2))
    sky.putpixel((0, 0), _rgb(top))
    sky.putpixel((0, 1), _rgb(bottom))
    image = sky.resize((width, height), Image.Resampling.BILINEAR)
    draw = ImageDraw.Draw(image)
    radius = height * 0.07
    x, y = width * rng.uniform(0.2, 0.8), height * rng.uniform(0.18, 0.35)
    draw.ellipse((x - radius, y - radius, x + radius, y + radius), fill=sun)
    for i, color in enumerate(hills):
        base = height * (0.5 + 0.13 * i)
        waves = [
            (rng.uniform(1, 2.5) * (n + 1), rng.uniform(0, 6.3), height * 0.09 / (n + 1))
            for n in range(3)
        ]
        ridge = [
            (px, base + sum(h * math.sin(f * 6.3 * px / width + p) for f, p, h in waves))
            for px in range(0, width + 8, 8)
        ]
        draw.polygon([(0, height), *ridge, (width, height)], fill=color)
    out = io.BytesIO()
    image.save(out, "JPEG", quality=88)
    return out.getvalue()


def _rgb(color: str) -> tuple:
    return tuple(int(color[i : i + 2], 16) for i in (1, 3, 5))
