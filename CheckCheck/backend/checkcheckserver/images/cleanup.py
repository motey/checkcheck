"""Remove the files of images that are gone.

Deleting an image or a card only marks the rows. The files follow here, once nothing
has used them for ``GRACE``. The delay is there for a card that is being copied at the
moment its original is deleted: the copy is not visible yet, but needs the files.

Files the database knows nothing about are left alone. If the server runs with an empty
or the wrong database, that is all of them.
"""

import asyncio
import datetime
from contextlib import asynccontextmanager
from itertools import batched
from typing import Optional

from fastapi import FastAPI
from sqlmodel.ext.asyncio.session import AsyncSession

from checkcheckserver.db._session import get_async_session_context
from checkcheckserver.db.checklist_image import CheckListImageCRUD
from checkcheckserver.images import storage
from checkcheckserver.log import get_logger
from checkcheckserver.model._base_model import naive_utc_now

log = get_logger()

GRACE = datetime.timedelta(hours=1)
INTERVAL_SECONDS = 60 * 60


async def remove_unused_files(
    session: AsyncSession, now: Optional[datetime.datetime] = None
) -> int:
    """Returns how many images lost their files."""
    deleted_before = (now or naive_utc_now()) - GRACE
    crud = CheckListImageCRUD(session)
    removed = unknown = 0
    keys = await asyncio.to_thread(lambda: list(storage.list_keys()))
    for batch in batched(keys, 500):
        in_use = await crud.keys_in_use(batch, deleted_before)
        for key in batch:
            if key not in in_use:
                unknown += 1
            elif not in_use[key]:
                await asyncio.to_thread(storage.delete, key)
                removed += 1
    if removed:
        log.info("[images] removed the files of %s deleted images", removed)
    if unknown:
        log.warning(
            "[images] %s stored images are not in the database. They are kept.", unknown
        )
    return removed


async def _cleanup_loop() -> None:
    while True:
        try:
            async with get_async_session_context() as session:
                await remove_unused_files(session)
        except Exception:
            log.exception("[images] clean-up failed")
        await asyncio.sleep(INTERVAL_SECONDS)


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Asked here so that the reason is in the log right after the start.
    task = asyncio.create_task(_cleanup_loop()) if storage.images_enabled() else None
    try:
        yield
    finally:
        if task is not None:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
