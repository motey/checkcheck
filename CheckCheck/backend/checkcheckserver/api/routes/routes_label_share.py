"""Share a label with users and OIDC groups, and answer label invites (issue #50).

The twin of the card sharing API in ``routes_checklist_share.py``. What a label share
means for the single cards is worked out in ``api/label_share_reconcile.py``.
"""

import datetime
import uuid
from typing import List, Optional, Tuple

from fastapi import APIRouter, Depends, HTTPException, Security, status
from pydantic import BaseModel
from sqlmodel.ext.asyncio.session import AsyncSession

from checkcheckserver.api.auth.security import get_current_user
from checkcheckserver.api.label_share_ops import (
    notify_new_recipients,
    set_label_group_share,
    stage_end,
    stage_grant,
)
from checkcheckserver.api.label_share_reconcile import label_access_change
from checkcheckserver.api.routes.routes_checklist_label import get_own_label
from checkcheckserver.api.routes.routes_checklist_share import (
    GroupPath,
    GroupShareRead,
    GroupShareRequest,
    GroupShareResult,
    ShareUpsertRequest,
    require_group_in_scope,
    require_sharing_enabled,
)
from checkcheckserver.db._session import get_async_session
from checkcheckserver.db.label import LabelCRUD
from checkcheckserver.db.label_share import LabelShareCRUD
from checkcheckserver.db.user import User, UserCRUD
from checkcheckserver.model.checklist_collaborator import SharePermission
from checkcheckserver.model.label import Label, LabelReadAPI
from checkcheckserver.model.label_share import OVER, LabelShare, LabelShareStatus

fast_api_label_share_router: APIRouter = APIRouter(
    dependencies=[Depends(require_sharing_enabled)]
)


class LabelShareRead(BaseModel):
    """One recipient of a label. Shares that are over are not listed."""

    user_id: uuid.UUID
    user_name: Optional[str] = None
    display_name: Optional[str] = None
    permission: SharePermission
    status: LabelShareStatus
    via_group: Optional[str] = None


class LabelInviteRead(BaseModel):
    """A pending label invite as the invitee sees it."""

    label_id: uuid.UUID
    label_name: str
    color_id: Optional[str] = None
    permission: SharePermission
    inviter_id: uuid.UUID
    inviter_user_name: Optional[str] = None
    inviter_display_name: Optional[str] = None
    created_at: datetime.datetime


def _share_read(share: LabelShare, user: Optional[User]) -> LabelShareRead:
    return LabelShareRead(
        user_id=share.user_id,
        user_name=user.user_name if user else None,
        display_name=user.display_name if user else None,
        permission=share.permission,
        status=share.status,
        via_group=share.via_group,
    )


async def require_own_label(
    label_id: uuid.UUID,
    label_crud: LabelCRUD = Depends(LabelCRUD.get_crud),
    current_user: User = Security(get_current_user),
) -> Label:
    label = await get_own_label(label_crud, label_id, current_user.id)
    if label.deleted_at is not None:
        raise HTTPException(
            status_code=status.HTTP_410_GONE,
            detail=f"Label '{label_id}' has been deleted.",
        )
    return label


@fast_api_label_share_router.get(
    "/label/{label_id}/shares",
    response_model=List[LabelShareRead],
    description="List who a label is shared with. Owner only.",
)
async def list_label_shares(
    label: Label = Depends(require_own_label),
    session: AsyncSession = Depends(get_async_session),
    user_crud: UserCRUD = Depends(UserCRUD.get_crud),
) -> List[LabelShareRead]:
    return [
        _share_read(share, await user_crud.get(share.user_id, show_deactivated=True))
        for share in await LabelShareCRUD(session).list_for_label(label.id)
    ]


@fast_api_label_share_router.get(
    "/label/{label_id}/shares/group",
    response_model=List[GroupShareRead],
    description="List the OIDC groups a label is shared with. Owner only.",
)
async def list_label_group_shares(
    label: Label = Depends(require_own_label),
    session: AsyncSession = Depends(get_async_session),
) -> List[GroupShareRead]:
    return [
        GroupShareRead(
            group=share.group, permission=share.permission, created_at=share.created_at
        )
        for share in await LabelShareCRUD(session).list_groups(label_id=label.id)
    ]


@fast_api_label_share_router.put(
    "/label/{label_id}/shares/group/{group:path}",
    response_model=GroupShareResult,
    description=(
        "Share a label with an OIDC group, or change the level. A living share: "
        "current members get it now, later ones with their next login, and who leaves "
        "the group loses it. An individual share wins over a group share. Who left the "
        "label on their own only gets it back when the owner shares it with them or with "
        "a further group. Owner only."
    ),
)
async def share_label_with_group(
    group: GroupPath,
    body: GroupShareRequest,
    label: Label = Depends(require_own_label),
    current_user: User = Security(get_current_user),
    session: AsyncSession = Depends(get_async_session),
) -> GroupShareResult:
    require_group_in_scope(group, current_user)
    counts = await set_label_group_share(
        session, label, group, body.permission, created_by=current_user.id
    )
    return GroupShareResult(
        group=group,
        permission=body.permission,
        total_members=counts["total"],
        added=counts["added"],
        skipped=counts["skipped"],
    )


@fast_api_label_share_router.delete(
    "/label/{label_id}/shares/group/{group:path}",
    status_code=status.HTTP_204_NO_CONTENT,
    description="Stop sharing a label with an OIDC group. Individual shares stay. Owner only.",
)
async def revoke_label_group_share(
    group: GroupPath,
    label: Label = Depends(require_own_label),
    current_user: User = Security(get_current_user),
    session: AsyncSession = Depends(get_async_session),
):
    # No group scope check: an owner who has left the group must still be able to end it.
    await set_label_group_share(
        session, label, group, None, created_by=current_user.id
    )


@fast_api_label_share_router.put(
    "/label/{label_id}/shares/{user_id}",
    response_model=LabelShareRead,
    description=(
        "Share a label with a user, or change the level. The user gets access to every "
        "card in the label, now and later. A card is in the label when its owner "
        "attached the label. With 'edit' the user may also add own cards. Owner only."
    ),
)
async def upsert_label_share(
    user_id: uuid.UUID,
    body: ShareUpsertRequest,
    label: Label = Depends(require_own_label),
    session: AsyncSession = Depends(get_async_session),
    user_crud: UserCRUD = Depends(UserCRUD.get_crud),
) -> LabelShareRead:
    if user_id == label.owner_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="The label already belongs to this user.",
        )
    target = await user_crud.get(user_id)
    if target is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"No user with id '{user_id}'.",
        )
    async with label_access_change(session, label_id=label.id) as change:
        share = await stage_grant(session, label.id, user_id, body.permission)
    result = _share_read(share, target)
    await notify_new_recipients(session, label, change)
    return result


@fast_api_label_share_router.delete(
    "/label/{label_id}/shares/{user_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    description=(
        "End a label share. The owner may end any, a recipient their own (leave). The "
        "recipient loses the access the label gave, and their own cards leave the label."
    ),
)
async def delete_label_share(
    label_id: uuid.UUID,
    user_id: uuid.UUID,
    label_crud: LabelCRUD = Depends(LabelCRUD.get_crud),
    current_user: User = Security(get_current_user),
):
    session = label_crud.session
    if user_id != current_user.id:
        await get_own_label(label_crud, label_id, current_user.id)
    async with label_access_change(session, label_id=label_id):
        share = await LabelShareCRUD(session).get_one(label_id, user_id)
        if share is not None and share.status not in OVER:
            left = user_id == current_user.id
            await stage_end(
                session, share, LabelShareStatus.left if left else LabelShareStatus.ended
            )
        elif user_id == current_user.id:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND)


# ── Invites ───────────────────────────────────────────────────────────────────


@fast_api_label_share_router.get(
    "/user/me/label-invites",
    response_model=List[LabelInviteRead],
    description="List the current user's pending label invites.",
)
async def list_my_label_invites(
    current_user: User = Security(get_current_user),
    session: AsyncSession = Depends(get_async_session),
    user_crud: UserCRUD = Depends(UserCRUD.get_crud),
) -> List[LabelInviteRead]:
    result = []
    for share, label in await LabelShareCRUD(session).list_pending_for_user(
        current_user.id
    ):
        inviter = await user_crud.get(label.owner_id, show_deactivated=True)
        result.append(
            LabelInviteRead(
                label_id=label.id,
                label_name=label.display_name,
                color_id=label.color_id,
                permission=share.permission,
                inviter_id=label.owner_id,
                inviter_user_name=inviter.user_name if inviter else None,
                inviter_display_name=inviter.display_name if inviter else None,
                created_at=share.updated_at,
            )
        )
    return result


async def _answer_invite(
    session: AsyncSession,
    label_id: uuid.UUID,
    user_id: uuid.UUID,
    answer: LabelShareStatus,
) -> None:
    async with label_access_change(session, label_id=label_id):
        share = await LabelShareCRUD(session).get_one(label_id, user_id)
        if share is None or share.status != LabelShareStatus.pending:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="You have no pending invite for this label.",
            )
        share.status = answer
        session.add(share)


@fast_api_label_share_router.post(
    "/label/{label_id}/invites/accept",
    response_model=LabelReadAPI,
    description="Accept a label invite: the label and the cards in it appear. Returns the label.",
)
async def accept_label_invite(
    label_id: uuid.UUID,
    label_crud: LabelCRUD = Depends(LabelCRUD.get_crud),
    current_user: User = Security(get_current_user),
) -> LabelReadAPI:
    session = label_crud.session
    await _answer_invite(
        session, label_id, current_user.id, LabelShareStatus.accepted
    )
    label = await label_crud.get(label_id)
    await LabelShareCRUD(session).scope_labels_to_user(
        [label], current_user.id, with_owner_names=True
    )
    return label


@fast_api_label_share_router.post(
    "/label/{label_id}/invites/decline",
    status_code=status.HTTP_204_NO_CONTENT,
    description="Decline a label invite. The owner can invite again.",
)
async def decline_label_invite(
    label_id: uuid.UUID,
    current_user: User = Security(get_current_user),
    session: AsyncSession = Depends(get_async_session),
):
    await _answer_invite(
        session, label_id, current_user.id, LabelShareStatus.declined
    )
