"""Share a label with users and OIDC groups (issue #50).

The functions named ``stage_*`` only change the source rows and belong inside a
``label_access_change`` block, which derives the access to the cards from them.
"""

import uuid
from typing import Optional, Sequence

from fastapi import HTTPException, status
from sqlmodel import col, delete
from sqlmodel.ext.asyncio.session import AsyncSession

from checkcheckserver.api.group_share_reconcile import (
    contributing_group,
    effective_group_level,
)
from checkcheckserver.api.label_share_reconcile import (
    LabelAccessChange,
    label_access_change,
)
from checkcheckserver.config import Config
from checkcheckserver.db.label_share import LabelShareCRUD
from checkcheckserver.db.notification import NotificationCRUD, emit_notification
from checkcheckserver.db.sync_notification import SyncNotifiationCRUD
from checkcheckserver.db.user import User, UserCRUD
from checkcheckserver.model.checklist import CheckList
from checkcheckserver.model.checklist_collaborator import SharePermission
from checkcheckserver.model.checklist_label import CheckListLabel
from checkcheckserver.model.label import Label
from checkcheckserver.model.label_share import (
    OVER,
    LabelGroupShare,
    LabelShare,
    LabelShareStatus,
)
from checkcheckserver.model.notification import NotificationType

config = Config()


async def notify_new_recipients(
    session: AsyncSession, label: Label, change: LabelAccessChange
) -> None:
    """Notify everybody the change gave the label to or invited to it: one notification
    per label, whatever the number of cards. A new level alone is no news. Call it after
    the ``label_access_change`` block."""
    live = (LabelShareStatus.pending, LabelShareStatus.accepted)
    news = {}
    for user_id, (before, (now, _)) in change.shares.items():
        was = before[0] if before else None
        if now == LabelShareStatus.accepted and was != LabelShareStatus.accepted:
            news[user_id] = NotificationType.label_shared
        elif now == LabelShareStatus.pending and was not in live:
            news[user_id] = NotificationType.label_invited
    if not news:
        return
    label_id = label.id
    owner = await session.get(User, label.owner_id)
    payload = {
        "actor_id": str(owner.id),
        "actor_user_name": owner.user_name,
        "actor_display_name": owner.display_name,
        "label_name": label.display_name,
    }
    for user_id, type in news.items():
        await emit_notification(
            NotificationCRUD(session),
            SyncNotifiationCRUD(session),
            user_id=user_id,
            type=type,
            label_id=label_id,
            payload=payload,
        )


async def stage_grant(
    session: AsyncSession,
    label_id: uuid.UUID,
    user_id: uuid.UUID,
    permission: SharePermission,
    via_group: Optional[str] = None,
) -> LabelShare:
    """Share the label with one user, or change the level. Follows the rules of card
    shares: with ``SHARING_REQUIRE_INVITE_ACCEPT`` everybody who has not accepted yet
    gets a (new) invite, live access is never put back to one."""
    crud = LabelShareCRUD(session)
    share = await crud.get_one(label_id, user_id)
    if share is None:
        share = LabelShare(label_id=label_id, user_id=user_id)
    if share.status != LabelShareStatus.accepted:
        share.sort_order = await crud.next_sort_order(user_id)
        share.status = (
            LabelShareStatus.pending
            if config.SHARING_REQUIRE_INVITE_ACCEPT
            else LabelShareStatus.accepted
        )
    share.permission = permission
    share.via_group = via_group
    session.add(share)
    return share


async def stage_end(
    session: AsyncSession,
    share: LabelShare,
    status: LabelShareStatus = LabelShareStatus.ended,
) -> None:
    """End a share: ``left`` by the recipient, or ``ended`` for any other reason
    (revoked, left the group, label deleted). The recipient's own cards leave the
    label."""
    share.status = status
    share.via_group = None
    session.add(share)
    await session.exec(
        delete(CheckListLabel).where(
            CheckListLabel.label_id == share.label_id,
            CheckListLabel.user_id == share.user_id,
        )
    )


async def stage_group_access(
    session: AsyncSession,
    label: Label,
    user: User,
    group_shares: Sequence[LabelGroupShare],
    invite_again: bool = False,
) -> str:
    """Make the group-derived share of one user match the group shares of the label.
    An individual share wins and is left alone. Somebody who left the label stays out,
    except with ``invite_again``: the owner has just shared it with a further group.
    Returns "granted", "ended" or "unchanged"."""
    if user.id == label.owner_id:
        return "unchanged"
    share = await LabelShareCRUD(session).get_one(label.id, user.id)
    if share is not None and share.status == LabelShareStatus.left and not invite_again:
        return "unchanged"
    if share is not None and share.status in OVER:
        share = None
    if share is not None and share.via_group is None:
        return "unchanged"
    level = effective_group_level(user, group_shares)
    if level is None:
        if share is None:
            return "unchanged"
        await stage_end(session, share)
        return "ended"
    if share is not None and share.permission == level:
        return "unchanged"
    await stage_grant(
        session,
        label.id,
        user.id,
        level,
        via_group=contributing_group(user, group_shares, level),
    )
    return "granted"


async def set_label_group_share(
    session: AsyncSession,
    label: Label,
    group: str,
    permission: Optional[SharePermission],
    created_by: uuid.UUID,
) -> dict:
    """Share the label with a group, change the level, or end it (``None``), and apply
    that to the current members. Returns ``{total, added, skipped}``."""
    crud = LabelShareCRUD(session)
    counts = {"total": 0, "added": 0, "skipped": 0}
    async with label_access_change(session, label_id=label.id) as change:
        row = await session.get(LabelGroupShare, (label.id, group))
        is_new = row is None
        if permission is None:
            if row is not None:
                await session.delete(row)
        else:
            row = row or LabelGroupShare(
                label_id=label.id, group=group, created_by=created_by
            )
            row.permission = permission
            session.add(row)
        await session.flush()
        group_shares = await crud.list_groups(label_id=label.id)
        users = UserCRUD(session)
        members = {user.id: user for user in await users.find_by_oidc_group(group)}
        # Also those who got the label through the group and are no longer in it.
        for share in await crud.list_for_label(label.id):
            if share.via_group == group and share.user_id not in members:
                user = await users.get(share.user_id, show_deactivated=True)
                members[user.id] = user
        for user in members.values():
            if user.id == label.owner_id:
                continue
            outcome = await stage_group_access(
                session, label, user, group_shares, invite_again=is_new
            )
            counts["total"] += 1
            counts["added" if outcome == "granted" else "skipped"] += 1
    await notify_new_recipients(session, label, change)
    return counts


async def reconcile_user_label_groups(session: AsyncSession, user: User) -> None:
    """After a login with changed OIDC groups: grant labels shared with the groups the
    user is in now, and end the ones that came from groups they left."""
    crud = LabelShareCRUD(session)
    label_ids = {
        share.label_id for share in await crud.list_groups(groups=user.oidc_groups or [])
    } | {share.label_id for share in await crud.list_group_derived_for_user(user.id)}
    for label_id in label_ids:
        async with label_access_change(session, label_id=label_id) as change:
            label = await session.get(Label, label_id, populate_existing=True)
            if label.deleted_at is None:
                group_shares = await crud.list_groups(label_id=label_id)
                await stage_group_access(session, label, user, group_shares)
        await notify_new_recipients(session, label, change)


async def require_may_attach(
    session: AsyncSession, label: Label, card: CheckList, user_id: uuid.UUID
) -> None:
    """Refuse (403) to attach a shared label where that is not allowed: only the owner
    of a card can put it into a shared label, and only if they own the label or have it
    with 'edit'. The caller must already know that the user has the label."""
    crud = LabelShareCRUD(session)
    if not await crud.shared_label_ids([label.id]):
        return
    if card.owner_id != user_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="This label is shared. Only the owner of a card can add the card to it.",
        )
    if label.owner_id == user_id:
        return
    share = await crud.get_one(label.id, user_id)
    if share is None or share.permission != SharePermission.edit:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="This label is shared with you without the right to add cards.",
        )


async def stage_transfer_labels(
    session: AsyncSession,
    checklist_id: uuid.UUID,
    old_owner_id: uuid.UUID,
    new_owner_id: uuid.UUID,
) -> None:
    """The card changes its owner: it stays in those shared labels the new owner also
    has, and leaves the others. Labels that are not shared stay a private chip of the
    old owner. The transfer never puts the card into a shared label it was not in: a
    private chip of the new owner goes if others have the label or are invited to it."""
    crud = LabelShareCRUD(session)
    links = {
        link.label_id: link
        for link in await crud.list_links(checklist_id, old_owner_id)
    }
    private = {
        link.label_id for link in await crud.list_links(checklist_id, new_owner_id)
    } - set(links)
    await session.exec(
        delete(CheckListLabel).where(
            CheckListLabel.checklist_id == checklist_id,
            CheckListLabel.user_id == new_owner_id,
            col(CheckListLabel.label_id).in_(await crud.offered_label_ids(private)),
        )
    )
    for label_id in await crud.shared_label_ids(links):
        label = links[label_id].label
        share = await crud.get_one(label_id, new_owner_id)
        is_member = label.owner_id == new_owner_id or (
            share is not None and share.status == LabelShareStatus.accepted
        )
        await session.exec(
            delete(CheckListLabel).where(
                CheckListLabel.checklist_id == checklist_id,
                CheckListLabel.label_id == label_id,
                CheckListLabel.user_id == old_owner_id,
            )
        )
        key = (checklist_id, label_id, new_owner_id)
        if is_member and await session.get(CheckListLabel, key) is None:
            session.add(
                CheckListLabel(
                    checklist_id=checklist_id, label_id=label_id, user_id=new_owner_id
                )
            )
