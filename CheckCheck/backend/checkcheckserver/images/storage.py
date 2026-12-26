"""The folder with the files of the card images.

One folder per stored picture, ``<root>/<first two characters>/<key>/``, with the file
``original`` and one ``<size>.webp`` per preview. The key is random and never reused, so
the content behind it never changes. Several rows can share a key (copied cards).
"""

import os
import shutil
import uuid
from pathlib import Path
from typing import Iterator, Optional

from checkcheckserver.config import Config
from checkcheckserver.images.processing import ProcessedImage
from checkcheckserver.log import get_logger

log = get_logger()
config = Config()

_TEMP_PREFIX = "tmp-"


def _root() -> Path:
    return Path(config.IMAGE_STORAGE_DIR).absolute()


def _folder(key: str) -> Path:
    # Keys only ever come from our own database, this is the second line of defence.
    if not key.isalnum():
        raise ValueError(f"Invalid storage key {key!r}")
    return _root() / key[:2] / key


def _survives_container(path: Path) -> bool:
    """Whether the folder, or one above it, is mounted into the container."""
    return any(
        os.path.ismount(folder)
        for folder in (path, *path.parents)
        if folder != Path(folder.anchor)
    )


_enabled: Optional[bool] = None


def images_enabled() -> bool:
    """Whether images can be stored. Decided once per process."""
    global _enabled
    if _enabled is None:
        problem = _find_problem()
        if problem:
            log.warning("[images] Images on cards are switched off: %s", problem)
        _enabled = problem is None
    return _enabled


def _find_problem() -> Optional[str]:
    if config.IMAGE_MAX_PER_CARD <= 0:
        return "IMAGE_MAX_PER_CARD is 0."
    root = _root()
    if config.DOCKER_MODE and not _survives_container(root):
        return (
            f"no volume is mounted at {root}, so the images would be lost with the "
            f"container. Add a volume to the service, for example "
            f"'checkcheck-images:{root}'."
        )
    probe = root / f"{_TEMP_PREFIX}{uuid.uuid4().hex}"
    try:
        probe.mkdir(parents=True)
        probe.rmdir()
    except OSError as err:
        return f"the folder {root} (IMAGE_STORAGE_DIR) is not writable: {err}"
    return None


def save(image: ProcessedImage) -> str:
    """Write all files of an image and return its key. Blocking."""
    key = uuid.uuid4().hex
    target = _folder(key)
    temp = _root() / f"{_TEMP_PREFIX}{key}"
    try:
        temp.mkdir(parents=True)
        (temp / "original").write_bytes(image.original)
        for size, data in image.previews.items():
            (temp / f"{size}.webp").write_bytes(data)
        target.parent.mkdir(exist_ok=True)
        # Complete or not there at all.
        temp.rename(target)
    except BaseException:
        shutil.rmtree(temp, ignore_errors=True)
        raise
    return key


def path_of(key: str, preview_size: Optional[int] = None) -> Path:
    return _folder(key) / (f"{preview_size}.webp" if preview_size else "original")


def delete(key: str) -> None:
    """Blocking. Fine to call for a key without files."""
    shutil.rmtree(_folder(key), ignore_errors=True)


def list_keys() -> Iterator[str]:
    """The keys of all stored images. Blocking."""
    root = _root()
    if not root.is_dir():
        return
    for group in root.iterdir():
        if len(group.name) == 2 and group.is_dir():
            yield from (folder.name for folder in group.iterdir() if folder.name.isalnum())
