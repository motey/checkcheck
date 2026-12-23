from typing import Annotated, Sequence, List, Type, Optional, Dict
from datetime import datetime, timedelta, timezone
import uuid
from pydantic import PositiveInt
from fastapi import (
    Depends,
    Security,
    HTTPException,
    status,
    Query,
    Body,
    Form,
    Path,
    Response,
)
import decimal


from fastapi import Depends, APIRouter


from checkcheckserver.db.user import User

from checkcheckserver.model.checklist import (
    CheckList,
)


from checkcheckserver.model.label import (
    Label,
    LabelUpdate,
    LabelCreate,
    LabelReadAPI,
)
from checkcheckserver.model._base_model import naive_utc_now
from checkcheckserver.model.checklist_label import CheckListLabel
from checkcheckserver.model.label_share import LabelShareStatus
from checkcheckserver.db.label_share import LabelShareCRUD
from checkcheckserver.api.label_share_ops import require_may_attach, stage_end
from checkcheckserver.api.label_share_reconcile import (
    label_access_change,
    notify_label_users,
)
from checkcheckserver.db.label import LabelCRUD
from checkcheckserver.db.checklist_label import ChecklistLabelCRUD
from checkcheckserver.db.checklist_position import CheckListPositionCRUD
from checkcheckserver.db.checklist_color_scheme import (
    ChecklistColorSchemeCRUD,
    ChecklistColorScheme,
)
from checkcheckserver.config import Config
from checkcheckserver.api.auth.security import (
    user_is_admin,
    user_is_usermanager,
    get_current_user,
)

from checkcheckserver.api.access import (
    user_has_checklist_access,
    require_checklist_permission,
    ChecklistAccessLevel,
    checklist_ids_with_access,
    UserChecklistAccess,
)
from checkcheckserver.api.paginator import (
    PaginatedResponse,
    create_query_params_class,
    QueryParamsInterface,
)

config = Config()

from checkcheckserver.log import get_logger
from checkcheckserver.model.checklist import CheckList
from checkcheckserver.db.sync_notification import SyncNotifiationCRUD
from checkcheckserver.model.sync_notifications import SyncNotification

log = get_logger()


fast_api_checklist_label_router: APIRouter = APIRouter()

CheckListItemQueryParams: Type[QueryParamsInterface] = create_query_params_class(
    CheckList, no_ordering=True
)


from pydantic import BaseModel, Field


async def _notify_label_change(
    sync_crud: SyncNotifiationCRUD,
    checklist_label_crud: ChecklistLabelCRUD,
    label_id: uuid.UUID,
    user_id: uuid.UUID,
) -> None:
    """Tell the devices of everybody who has the label that it changed.

    Renaming, recolouring or deleting a label changes the chips on every card the
    user attached it to, but those cards' own rows are untouched, so nothing at
    the card level announced it. Without this, another open tab kept showing the
    old chip until a reload: the delta feed *does* carry the label change (and its
    tombstone), but the feed is only ever pulled in response to a poke, and no
    poke was emitted (E2E_STABILITY: the label-chip spec only passed because
    unrelated parallel test traffic happened to poke the same account).

    Emitted per affected card, so the legacy (flag-off) client's
    ``checklist_label`` handler refreshes exactly those cards; each event carries
    the ``changes_available`` poke a local-first client actually acts on.

    Pinned to this user, the owner of the label: a collaborator on a shared card
    must not be told about (or shown) our label change. Those the label is shared
    with get one ``label`` event instead, and so does the owner if the label is on
    none of their cards.
    """
    checklist_ids = await checklist_label_crud.list_checklist_ids_for_label(
        label_id=label_id, user_id=user_id
    )
    for checklist_id in checklist_ids:
        await sync_crud.create(
            SyncNotification(cl_id=checklist_id, upd_prop="checklist_label"),
            target_user_ids=[user_id],
            target_tokens=[],
        )
    session = sync_crud.session
    shares = await LabelShareCRUD(session).list_for_label(label_id)
    others = {
        share.user_id for share in shares if share.status == LabelShareStatus.accepted
    }
    await notify_label_users(
        session, label_id, others if checklist_ids else others | {user_id}
    )


async def get_own_label(
    label_crud: LabelCRUD, label_id: uuid.UUID, user_id: uuid.UUID
) -> Label:
    """Load a label (also a deleted one) for an action only its owner may do. 403 for
    somebody it is shared with. For everybody else it reads as "does not exist": 404,
    not 401, which would trip the session-expiry handling of the client."""
    label = await label_crud.get(label_id, include_deleted=True)
    if label is not None and label.owner_id == user_id:
        return label
    if label is not None:
        share = await LabelShareCRUD(label_crud.session).get_one(label_id, user_id)
        if share is not None and share.status == LabelShareStatus.accepted:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="This label is shared with you. Only its owner can change it.",
            )
    raise HTTPException(status_code=status.HTTP_404_NOT_FOUND)


@fast_api_checklist_label_router.get(
    "/label",
    response_model=List[LabelReadAPI],
    description="List all labels of the current user: own ones and accepted shared ones, in the user's own order.",
)
async def list_labels(
    label_crud: LabelCRUD = Depends(LabelCRUD.get_crud),
    current_user: User = Depends(get_current_user),
) -> List[LabelReadAPI]:
    return await label_crud.list(user_id=current_user.id)


@fast_api_checklist_label_router.post(
    "/label",
    response_model=LabelReadAPI,
    description=f"Create new label for current user.",
)
async def create_label(
    label_create: LabelCreate,
    label_crud: LabelCRUD = Depends(LabelCRUD.get_crud),
    color_crud: ChecklistColorSchemeCRUD = Depends(ChecklistColorSchemeCRUD.get_crud),
    current_user: User = Depends(get_current_user),
) -> LabelReadAPI:
    log.debug(("label_create", label_create))
    # Idempotent create (WI-3): the client may supply the label's UUID so an
    # outbox replay doesn't duplicate it. If a label with that id already exists,
    # don't create a second one.
    if label_create.id is not None:
        existing = await label_crud.get(label_create.id, include_deleted=True)
        if existing is not None:
            if existing.owner_id != current_user.id:
                # id taken by another user's label — a UUID collision, not a replay.
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Label id '{label_create.id}' already exists.",
                )
            if existing.deleted_at is not None:
                # Re-creating a since-tombstoned label must not resurrect it.
                raise HTTPException(
                    status_code=status.HTTP_410_GONE,
                    detail=f"Label '{label_create.id}' has been deleted.",
                )
            # Same owner, still live → replay. Return the existing label unchanged.
            return existing
    if label_create.sort_order is None:
        label_create.sort_order = await LabelShareCRUD(
            label_crud.session
        ).next_sort_order(current_user.id)

    label = Label.model_validate(
        label_create.model_dump(exclude_unset=True) | {"owner_id": current_user.id}
    )
    log.debug(("label", label))
    if label.color_id:
        label.color = await color_crud.get(label.color_id)
    return await label_crud.create(label)


@fast_api_checklist_label_router.patch(
    "/label/{label_id}",
    response_model=LabelReadAPI,
    description=f"Update existing label. Current user must be owner.",
)
async def update_label(
    label_id: uuid.UUID,
    label_update: LabelUpdate,
    label_crud: LabelCRUD = Depends(LabelCRUD.get_crud),
    checklist_label_crud: ChecklistLabelCRUD = Depends(ChecklistLabelCRUD.get_crud),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
    current_user: User = Depends(get_current_user),
) -> LabelReadAPI:
    existing_label = await get_own_label(label_crud, label_id, current_user.id)
    if existing_label.deleted_at is not None:
        # Stale edit of a tombstoned label must not resurrect it (WI-2).
        raise HTTPException(
            status_code=status.HTTP_410_GONE,
            detail=f"Label '{label_id}' has been deleted.",
        )
    updated = await label_crud.update(id_=label_id, update_obj=label_update)
    await LabelShareCRUD(label_crud.session).scope_labels_to_user(
        [updated], current_user.id
    )
    await _notify_label_change(
        sync_crud=sync_crud,
        checklist_label_crud=checklist_label_crud,
        label_id=label_id,
        user_id=current_user.id,
    )
    return updated


@fast_api_checklist_label_router.delete(
    "/label/{label_id}",
    description=f"Delete existing label. Current user must be owner.",
)
async def delete_label(
    label_id: uuid.UUID,
    label_crud: LabelCRUD = Depends(LabelCRUD.get_crud),
    checklist_label_crud: ChecklistLabelCRUD = Depends(ChecklistLabelCRUD.get_crud),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
    current_user: User = Depends(get_current_user),
) -> LabelReadAPI:
    existing_label = await get_own_label(label_crud, label_id, current_user.id)
    # Soft delete (WI-2). Idempotent: re-deleting an already-tombstoned label is a
    # no-op success so an outbox replay is safe. Chips referencing this label are
    # masked at read time (the CheckListLabel link rows are left in place).
    if existing_label.deleted_at is None:
        session = label_crud.session
        shares = LabelShareCRUD(session)
        async with label_access_change(session, label_id=label_id):
            for share in await shares.list_for_label(label_id):
                await stage_end(session, share)
            for group_share in await shares.list_groups(label_id=label_id):
                await session.delete(group_share)
            existing_label.deleted_at = naive_utc_now()
            session.add(existing_label)
    await _notify_label_change(
        sync_crud=sync_crud,
        checklist_label_crud=checklist_label_crud,
        label_id=label_id,
        user_id=current_user.id,
    )
    return existing_label


@fast_api_checklist_label_router.put(
    "/label/sort",
    description=f"Provide list of label ids to set new sort order of these labels.",
    response_model=List[LabelReadAPI],
)
async def sort_labels(
    label_order: List[uuid.UUID],
    label_crud: LabelCRUD = Depends(LabelCRUD.get_crud),
    current_user: User = Depends(get_current_user),
) -> List[LabelReadAPI]:
    return await label_crud.sort(user_id=current_user.id, label_order=label_order)


@fast_api_checklist_label_router.get(
    "/checklist/{checklist_id}/label",
    response_model=List[LabelReadAPI],
    description=f"List all labels of an existing checklist.",
)
async def list_labels_of_checklist(
    checklist_access: UserChecklistAccess = Security(
        require_checklist_permission(ChecklistAccessLevel.view)
    ),
    checklist_label_crud: ChecklistLabelCRUD = Depends(ChecklistLabelCRUD.get_crud),
    current_user: User = Depends(get_current_user),
) -> List[LabelReadAPI]:
    # Labels are per-user: return only the caller's labels on this card, never
    # those another collaborator attached (see list_labels_for_user).
    return await checklist_label_crud.list_labels_for_user(
        checklist_id=checklist_access.checklist.id,
        user_id=current_user.id,
    )


@fast_api_checklist_label_router.put(
    "/checklist/{checklist_id}/label/{label_id}",
    response_model=LabelReadAPI,
    description=f"Add an existing label to an existign checklist.",
)
async def add_label_to_checklist(
    label_id: uuid.UUID,
    checklist_access: UserChecklistAccess = Security(
        require_checklist_permission(ChecklistAccessLevel.view)
    ),
    label_crud: LabelCRUD = Depends(LabelCRUD.get_crud),
    checklist_label_crud: ChecklistLabelCRUD = Depends(ChecklistLabelCRUD.get_crud),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
    current_user: User = Depends(get_current_user),
) -> LabelReadAPI:
    checklist_id = checklist_access.checklist.id
    label_not_exist_exception = HTTPException(
        status_code=status.HTTP_404_NOT_FOUND, detail="Label does not exist"
    )
    existing_label: Label = await label_crud.get(
        label_id,
        raise_exception_if_none=label_not_exist_exception,
    )
    session = label_crud.session
    link_key = (checklist_id, label_id, current_user.id)
    async with label_access_change(session, checklist_ids=[checklist_id]):
        # Inside the block, so the share cannot end between the check and the write.
        if existing_label.owner_id != current_user.id:
            share = await LabelShareCRUD(session).get_one(label_id, current_user.id)
            if share is None or share.status != LabelShareStatus.accepted:
                raise label_not_exist_exception
        # An existing link is a replay, also where a new one would be refused by now.
        if await session.get(CheckListLabel, link_key) is None:
            await require_may_attach(
                session, existing_label, checklist_access.checklist, current_user.id
            )
            session.add(
                CheckListLabel(
                    checklist_id=checklist_id,
                    label_id=label_id,
                    user_id=current_user.id,
                )
            )
    await LabelShareCRUD(session).scope_labels_to_user(
        [existing_label], current_user.id
    )
    await sync_crud.create(SyncNotification(cl_id=checklist_id, upd_prop="checklist_label"))
    return existing_label


@fast_api_checklist_label_router.delete(
    "/checklist/{checklist_id}/label/{label_id}",
    description=f"Remove an existing label from an existign checklist.",
)
async def remove_label_from_checklist(
    label_id: uuid.UUID,
    checklist_access: UserChecklistAccess = Security(
        require_checklist_permission(ChecklistAccessLevel.view)
    ),
    label_crud: LabelCRUD = Depends(LabelCRUD.get_crud),
    checklist_label_crud: ChecklistLabelCRUD = Depends(ChecklistLabelCRUD.get_crud),
    checklist_position_crud: CheckListPositionCRUD = Depends(
        CheckListPositionCRUD.get_crud
    ),
    sync_crud: SyncNotifiationCRUD = Depends(SyncNotifiationCRUD.get_crud),
    current_user: User = Depends(get_current_user),
):
    checklist = checklist_access.checklist
    session = label_crud.session
    async with label_access_change(session, checklist_ids=[checklist.id]):
        own_link = await session.get(
            CheckListLabel, (checklist.id, label_id, current_user.id)
        )
        if own_link is None and any(
            label.id == label_id
            for label in await checklist_label_crud.list_labels_for_user(
                checklist_id=checklist.id, user_id=current_user.id
            )
        ):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Only the owner of the card can remove it from this shared label.",
            )
        await checklist_label_crud.delete(
            checklist_id=checklist.id, label_id=label_id, user_id=current_user.id
        )
    # The link row is HARD-deleted (WI-2 kept checklist_label untombstoned), so
    # the detach itself leaves no server_seq trace and the delta feed would never
    # re-emit the card — an offline device would keep the stale chip forever.
    # Re-stamp the caller's position row (per-user, like the label set) so the
    # feed's card-level query picks the card up for this user only.
    await checklist_position_crud.touch(
        checklist_id=checklist_access.checklist.id, user_id=current_user.id
    )
    await sync_crud.create(SyncNotification(cl_id=checklist_access.checklist.id, upd_prop="checklist_label"))
