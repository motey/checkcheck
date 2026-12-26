"""Pictures on cards: upload, order, removal and delivery.

The body of an upload is the plain file instead of a form. A form is read completely
before the route and its access check run, a plain body can be refused beforehand and
cut off at the size limit.

Delivery always goes through the access rules of the card (or of the public link), the
files are never served as static ones.
"""

import asyncio
import uuid
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, Security
from fastapi import status
from fastapi.responses import FileResponse
from sqlalchemy.exc import IntegrityError
from sqlmodel import select
from starlette.requests import ClientDisconnect

from checkcheckserver.api.access import (
    ChecklistAccessLevel,
    UserChecklistAccess,
    require_checklist_permission,
    resolve_public_checklist_access,
)
from checkcheckserver.api.auth.security import get_current_user
from checkcheckserver.config import Config
from checkcheckserver.db.checklist_image import CheckListImageCRUD
from checkcheckserver.db.sync_notification import SyncNotifiationCRUD
from checkcheckserver.db.user import User
from checkcheckserver.images import storage
from checkcheckserver.images.cleanup import lifespan
from checkcheckserver.images.processing import (
    PREVIEW_SIZES,
    UnsupportedImage,
    process_image,
)
from checkcheckserver.log import get_logger
from checkcheckserver.model.checklist import CheckList
from checkcheckserver.model.checklist_image import (
    CheckListImage,
    CheckListImageRead,
    CheckListImageUpdate,
    ImageStorageUsage,
)
from checkcheckserver.model.sync_notifications import SyncNotification

config = Config()
log = get_logger()

fast_api_checklist_image_router: APIRouter = APIRouter(lifespan=lifespan)

# Decoding a large photo takes a lot of memory for a moment.
_processing_slots = asyncio.Semaphore(2)

_IMAGE_RESPONSE = {200: {"content": {"image/*": {}}, "description": "The image."}}


def _refusal(status_code: int, code: str, message: str) -> HTTPException:
    """A refused upload. The client tells the reasons apart by ``code``, also long after
    the user took the photo (it may have been queued offline)."""
    return HTTPException(status_code, detail={"code": code, "message": message})


def _quota_bytes() -> Optional[int]:
    if config.IMAGE_QUOTA_PER_USER_MB is None:
        return None
    return config.IMAGE_QUOTA_PER_USER_MB * 1024 * 1024


async def _check_limits(
    crud: CheckListImageCRUD,
    checklist_id: uuid.UUID,
    user_id: uuid.UUID,
    *,
    stored: bool,
) -> None:
    """Before the upload (``stored=False``): is there room for one more? And again when
    the new row is part of the counts, since other uploads may have been faster."""
    count = await crud.count_for_checklist(checklist_id)
    if count + (0 if stored else 1) > config.IMAGE_MAX_PER_CARD:
        raise _refusal(
            status.HTTP_409_CONFLICT,
            "image_card_limit",
            f"A card can have {config.IMAGE_MAX_PER_CARD} images at most.",
        )
    quota = _quota_bytes()
    if quota is None:
        return
    used = await crud.used_bytes(user_id)
    if used > quota or (not stored and used == quota):
        raise _refusal(
            status.HTTP_413_CONTENT_TOO_LARGE,
            "image_quota_exceeded",
            "Your image storage is full.",
        )


async def _read_body(request: Request) -> bytes:
    limit = config.IMAGE_MAX_FILE_SIZE_MB * 1024 * 1024
    too_large = _refusal(
        status.HTTP_413_CONTENT_TOO_LARGE,
        "image_too_large",
        f"An image can have {config.IMAGE_MAX_FILE_SIZE_MB} MB at most.",
    )
    announced = request.headers.get("content-length", "")
    if announced.isdecimal() and int(announced) > limit:
        raise too_large
    body = bytearray()
    try:
        async for chunk in request.stream():
            body += chunk
            if len(body) > limit:
                raise too_large
    except ClientDisconnect:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, detail="Upload interrupted.")
    return bytes(body)


async def _find_replayed_upload(
    crud: CheckListImageCRUD, image_id: uuid.UUID, checklist_id: uuid.UUID
) -> Optional[CheckListImage]:
    """The same rules as for a repeated create of a card or an item."""
    existing = await crud.get(id_=image_id, include_deleted=True)
    if existing is None:
        return None
    if existing.checklist_id != checklist_id:
        raise HTTPException(
            status.HTTP_409_CONFLICT, detail=f"Image id '{image_id}' already exists."
        )
    if existing.deleted_at is not None:
        raise HTTPException(
            status.HTTP_410_GONE, detail=f"Image '{image_id}' has been deleted."
        )
    return existing


@fast_api_checklist_image_router.post(
    "/checklist/{checklist_id}/image",
    response_model=CheckListImageRead,
    description=(
        "Add an image to a card. The request body is the file itself (PNG, JPEG, WebP or "
        "GIF, recognised by its content), not a form. Metadata such as the position "
        "where a photo was taken is removed. Counts against the storage quota of the "
        "caller. A refusal has `detail.code`: `images_disabled`, `image_card_limit` "
        "(409), `image_too_large`, `image_quota_exceeded` (413) or `image_unsupported` "
        "(422)."
    ),
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {"image/*": {"schema": {"type": "string", "format": "binary"}}},
        }
    },
)
async def add_image(
    request: Request,
    checklist_id: uuid.UUID,
    id: Optional[uuid.UUID] = Query(
        None,
        description="Client-generated id. Makes the call idempotent: a replay returns "
        "the existing image.",
    ),
    index: Optional[float] = Query(
        None, description="Place on the card, ascending. Omit to add it at the end."
    ),
    checklist_access: UserChecklistAccess = Security(
        require_checklist_permission(ChecklistAccessLevel.edit)
    ),
    current_user: User = Depends(get_current_user),
    crud: CheckListImageCRUD = Depends(CheckListImageCRUD.get_crud),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
) -> CheckListImageRead:
    image_id = id or uuid.uuid4()
    user_id = current_user.id
    replayed = await _find_replayed_upload(crud, image_id, checklist_id)
    if replayed is not None:
        return replayed
    if not storage.images_enabled():
        raise _refusal(
            status.HTTP_409_CONFLICT,
            "images_disabled",
            "Images are not available on this server.",
        )
    await _check_limits(crud, checklist_id, user_id, stored=False)
    # Give the database connection back, a slow upload can take minutes.
    await crud.session.commit()

    body = await _read_body(request)
    try:
        async with _processing_slots:
            processed = await asyncio.to_thread(process_image, body)
    except UnsupportedImage as err:
        raise _refusal(
            status.HTTP_422_UNPROCESSABLE_CONTENT, "image_unsupported", str(err)
        )
    key = await asyncio.to_thread(storage.save, processed)
    try:
        if index is None:
            index = await crud.next_index(checklist_id)
        image = CheckListImage(
            id=image_id,
            checklist_id=checklist_id,
            uploader_id=user_id,
            storage_key=key,
            mime_type=processed.mime_type,
            size=len(processed.original),
            width=processed.width,
            height=processed.height,
            index=index,
        )
        crud.session.add(image)
        # Takes the lock behind server_seq, so from here on uploads run one by one and
        # the counts below are reliable.
        await crud.session.flush()
        await _check_limits(crud, checklist_id, user_id, stored=True)
        card_deleted_at = await crud.session.exec(
            select(CheckList.deleted_at).where(CheckList.id == checklist_id)
        )
        if card_deleted_at.one() is not None:
            raise HTTPException(
                status.HTTP_410_GONE, detail=f"Checklist {checklist_id} has been deleted."
            )
        await crud.session.commit()
    except BaseException as err:
        await crud.session.rollback()
        await asyncio.to_thread(storage.delete, key)
        if isinstance(err, IntegrityError):
            # The same upload was faster on a second connection.
            replayed = await _find_replayed_upload(crud, image_id, checklist_id)
            if replayed is not None:
                return replayed
        raise
    await sync_crud.create(SyncNotification(cl_id=checklist_id, upd_prop="checklist"))
    return image


async def _get_image(
    crud: CheckListImageCRUD, image_id: uuid.UUID, checklist_id: uuid.UUID
) -> CheckListImage:
    """The image, if it is on this very card. Access was only checked for the card."""
    image = await crud.get(id_=image_id, include_deleted=True)
    if image is None or image.checklist_id != checklist_id:
        raise HTTPException(
            status.HTTP_404_NOT_FOUND,
            detail=f"Image '{image_id}' does not exist on this card.",
        )
    return image


async def _get_live_image(
    crud: CheckListImageCRUD, image_id: uuid.UUID, checklist_id: uuid.UUID
) -> CheckListImage:
    image = await _get_image(crud, image_id, checklist_id)
    if image.deleted_at is not None:
        raise HTTPException(
            status.HTTP_410_GONE, detail=f"Image '{image_id}' has been deleted."
        )
    return image


@fast_api_checklist_image_router.patch(
    "/checklist/{checklist_id}/image/{image_id}",
    response_model=CheckListImageRead,
    description="Move an image to another place on its card.",
)
async def move_image(
    checklist_id: uuid.UUID,
    image_id: uuid.UUID,
    body: CheckListImageUpdate,
    checklist_access: UserChecklistAccess = Security(
        require_checklist_permission(ChecklistAccessLevel.edit)
    ),
    crud: CheckListImageCRUD = Depends(CheckListImageCRUD.get_crud),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
) -> CheckListImageRead:
    await _get_live_image(crud, image_id, checklist_id)
    image = await crud.update(body, id_=image_id)
    await sync_crud.create(SyncNotification(cl_id=checklist_id, upd_prop="checklist"))
    return image


@fast_api_checklist_image_router.delete(
    "/checklist/{checklist_id}/image/{image_id}",
    status_code=204,
    response_class=Response,
    description="Remove an image from its card. Repeating it is not an error.",
)
async def delete_image(
    checklist_id: uuid.UUID,
    image_id: uuid.UUID,
    checklist_access: UserChecklistAccess = Security(
        require_checklist_permission(ChecklistAccessLevel.edit)
    ),
    crud: CheckListImageCRUD = Depends(CheckListImageCRUD.get_crud),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
):
    image = await _get_image(crud, image_id, checklist_id)
    if image.deleted_at is not None:
        return
    await crud.soft_delete(id_=image_id)
    await sync_crud.create(SyncNotification(cl_id=checklist_id, upd_prop="checklist"))


async def _file_response(
    crud: CheckListImageCRUD,
    image_id: uuid.UUID,
    checklist_id: uuid.UUID,
    preview_size: Optional[int] = None,
) -> FileResponse:
    if preview_size is not None and preview_size not in PREVIEW_SIZES:
        raise HTTPException(
            status.HTTP_404_NOT_FOUND,
            detail=f"Preview sizes are {', '.join(map(str, PREVIEW_SIZES))}.",
        )
    image = await _get_live_image(crud, image_id, checklist_id)
    path = storage.path_of(image.storage_key, preview_size)
    if not path.is_file():
        log.error("[images] file %s of image %s is missing", path, image_id)
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="The file is missing.")
    return FileResponse(
        path,
        media_type="image/webp" if preview_size else image.mime_type,
        headers={
            # An image never changes. `private`: not for caches shared by several users.
            "Cache-Control": "private, max-age=31536000, immutable",
            "X-Content-Type-Options": "nosniff",
        },
    )


@fast_api_checklist_image_router.get(
    "/checklist/{checklist_id}/image/{image_id}",
    response_class=FileResponse,
    responses=_IMAGE_RESPONSE,
    description="The full image.",
)
async def get_image(
    checklist_id: uuid.UUID,
    image_id: uuid.UUID,
    checklist_access: UserChecklistAccess = Security(
        require_checklist_permission(ChecklistAccessLevel.view)
    ),
    crud: CheckListImageCRUD = Depends(CheckListImageCRUD.get_crud),
):
    return await _file_response(crud, image_id, checklist_id)


@fast_api_checklist_image_router.get(
    "/checklist/{checklist_id}/image/{image_id}/preview/{size}",
    response_class=FileResponse,
    responses=_IMAGE_RESPONSE,
    description=(
        "A small WebP version of an image. `size` is the longer edge in px: "
        f"{', '.join(map(str, PREVIEW_SIZES))}. Small images are not enlarged."
    ),
)
async def get_image_preview(
    checklist_id: uuid.UUID,
    image_id: uuid.UUID,
    size: int,
    checklist_access: UserChecklistAccess = Security(
        require_checklist_permission(ChecklistAccessLevel.view)
    ),
    crud: CheckListImageCRUD = Depends(CheckListImageCRUD.get_crud),
):
    return await _file_response(crud, image_id, checklist_id, size)


@fast_api_checklist_image_router.get(
    "/public/checklist/{token}/image/{image_id}",
    response_class=FileResponse,
    responses=_IMAGE_RESPONSE,
    description="The full image of a publicly shared card (anonymous).",
)
async def get_public_image(
    image_id: uuid.UUID,
    checklist_access: UserChecklistAccess = Depends(resolve_public_checklist_access),
    crud: CheckListImageCRUD = Depends(CheckListImageCRUD.get_crud),
):
    return await _file_response(crud, image_id, checklist_access.checklist.id)


@fast_api_checklist_image_router.get(
    "/public/checklist/{token}/image/{image_id}/preview/{size}",
    response_class=FileResponse,
    responses=_IMAGE_RESPONSE,
    description="A small WebP version of an image of a publicly shared card (anonymous).",
)
async def get_public_image_preview(
    image_id: uuid.UUID,
    size: int,
    checklist_access: UserChecklistAccess = Depends(resolve_public_checklist_access),
    crud: CheckListImageCRUD = Depends(CheckListImageCRUD.get_crud),
):
    return await _file_response(crud, image_id, checklist_access.checklist.id, size)


@fast_api_checklist_image_router.get(
    "/user/me/image-storage",
    response_model=ImageStorageUsage,
    description="How much of the storage quota for images the caller uses.",
)
async def get_my_image_storage(
    current_user: User = Depends(get_current_user),
    crud: CheckListImageCRUD = Depends(CheckListImageCRUD.get_crud),
) -> ImageStorageUsage:
    return ImageStorageUsage(
        used=await crud.used_bytes(current_user.id), quota=_quota_bytes()
    )
