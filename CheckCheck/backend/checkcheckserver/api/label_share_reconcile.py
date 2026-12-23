"""Access to cards through shared labels (issue #50).

A card is in a shared label when the **owner of the card** attached the label and the
label has at least one accepted recipient. Everybody in the label then has access to the
card: recipients at the level of their label share, the owner of the label at ``edit``.
A link made by anybody else is a private chip and shares nothing.

That access is derived: it follows from ``checklist_label``, ``label``, ``label_share``
and the card owner, and is stored in the ``label_*`` columns of
``checklist_collaborator``. Whoever changes one of those sources wraps the change in
``label_access_change``, which brings the stored access in line in the same
transaction::

    async with label_access_change(session, label_id=label.id):
        share.status = LabelShareStatus.accepted
        session.add(share)

It also tells the devices of everybody concerned to pull.
"""

import contextlib
import decimal
import uuid
from collections import defaultdict
from typing import Dict, Iterable, List, Optional, Set, Tuple

from sqlalchemy.orm import lazyload
from sqlmodel import col, delete, func, select
from sqlmodel.ext.asyncio.session import AsyncSession

from checkcheckserver.db.checklist_collaborator import lock_access_changes
from checkcheckserver.db.sync_notification import SyncNotifiationCRUD
from checkcheckserver.db.sync_seq import get_current_server_seq
from checkcheckserver.model._base_model import naive_utc_now
from checkcheckserver.model.checklist import CheckList
from checkcheckserver.model.checklist_collaborator import (
    CheckListCollaborator,
    SharePermission,
    ShareStatus,
)
from checkcheckserver.model.checklist_label import CheckListLabel
from checkcheckserver.model.checklist_position import CheckListPosition
from checkcheckserver.model.label import Label
from checkcheckserver.model.label_share import LabelShare, LabelShareStatus
from checkcheckserver.model.sync_notifications import SyncNotification

CardUser = Tuple[uuid.UUID, uuid.UUID]
# Status and permission of a label share.
ShareState = Tuple[str, str]


class LabelAccessChange:
    """What a ``label_access_change`` block did. Filled in when the block is left."""

    def __init__(self) -> None:
        # Per recipient whose share of the label changed: the state before (None if
        # there was no share) and after.
        self.shares: Dict[uuid.UUID, Tuple[Optional[ShareState], ShareState]] = {}


class _Target:
    """What the sources say about some cards."""

    def __init__(self) -> None:
        # The live cards and their owners, oldest card first.
        self.owners: Dict[uuid.UUID, uuid.UUID] = {}
        # Per card and user, the level each shared label grants.
        self.access: Dict[CardUser, Dict[uuid.UUID, SharePermission]] = defaultdict(dict)
        # Per card and user, the shared labels the user sees on the card.
        self.chips: Dict[CardUser, Set[uuid.UUID]] = defaultdict(set)


async def _read_target(session: AsyncSession, checklist_ids: Set[uuid.UUID]) -> _Target:
    target = _Target()
    if not checklist_ids:
        return target
    cards = await session.exec(
        select(CheckList.id, CheckList.owner_id)
        .where(col(CheckList.id).in_(checklist_ids), col(CheckList.deleted_at).is_(None))
        .order_by(col(CheckList.created_at), col(CheckList.id))
    )
    target.owners = dict(cards.all())
    links = (
        await session.exec(
            select(CheckListLabel.checklist_id, Label.id, Label.owner_id)
            .join(CheckList, col(CheckList.id) == CheckListLabel.checklist_id)
            .join(Label, col(Label.id) == CheckListLabel.label_id)
            .where(
                col(CheckListLabel.checklist_id).in_(checklist_ids),
                CheckListLabel.user_id == CheckList.owner_id,
                col(CheckList.deleted_at).is_(None),
                col(Label.deleted_at).is_(None),
            )
        )
    ).all()
    recipients: Dict[uuid.UUID, Dict[uuid.UUID, SharePermission]] = defaultdict(dict)
    shares = await session.exec(
        select(LabelShare.label_id, LabelShare.user_id, LabelShare.permission).where(
            col(LabelShare.label_id).in_({label_id for _, label_id, _ in links}),
            LabelShare.status == LabelShareStatus.accepted.value,
        )
    )
    for label_id, user_id, permission in shares.all():
        recipients[label_id][user_id] = SharePermission(permission)
    for checklist_id, label_id, label_owner_id in links:
        if label_id not in recipients:
            continue
        members = {**recipients[label_id], label_owner_id: SharePermission.edit}
        for user_id, permission in members.items():
            target.chips[checklist_id, user_id].add(label_id)
            if user_id != target.owners[checklist_id]:
                target.access[checklist_id, user_id][label_id] = permission
    return target


async def _cards_of_label(
    session: AsyncSession, label_id: uuid.UUID
) -> Set[uuid.UUID]:
    """Cards with the label, and cards somebody has access to through it."""
    linked = await session.exec(
        select(CheckListLabel.checklist_id).where(CheckListLabel.label_id == label_id)
    )
    granted = await session.exec(
        select(CheckListCollaborator.checklist_id).where(
            CheckListCollaborator.via_label_id == label_id
        )
    )
    return {*linked.all(), *granted.all()}


async def _read_shares(
    session: AsyncSession, label_id: Optional[uuid.UUID]
) -> Dict[uuid.UUID, ShareState]:
    if label_id is None:
        return {}
    rows = await session.exec(
        select(LabelShare.user_id, LabelShare.status, LabelShare.permission).where(
            LabelShare.label_id == label_id
        )
    )
    return {user_id: (status, permission) for user_id, status, permission in rows.all()}


@contextlib.asynccontextmanager
async def label_access_change(
    session: AsyncSession,
    *,
    checklist_ids: Iterable[uuid.UUID] = (),
    label_id: Optional[uuid.UUID] = None,
):
    """Change sources of label access inside this block, for the given cards and/or all
    cards of a label. Stage the changes only, do not commit: they are committed here
    together with the resulting access, or rolled back together. Shares may only change
    for the label given as ``label_id``."""
    # Before the first read: a change by another request is either fully visible here,
    # or that request sees ours.
    await lock_access_changes(session)
    cards = set(checklist_ids)
    if label_id is not None:
        cards |= await _cards_of_label(session, label_id)
    change = LabelAccessChange()
    try:
        before = await _read_target(session, cards)
        shares_before = await _read_shares(session, label_id)
        yield change
        await session.flush()
        affected_users, affected_card = await _apply(session, cards, before)
        # Shares are never deleted, so everything that changed is still there.
        change.shares = {
            user_id: (shares_before.get(user_id), state)
            for user_id, state in (await _read_shares(session, label_id)).items()
            if shares_before.get(user_id) != state
        }
        await session.commit()
    except BaseException:
        await session.rollback()
        raise
    if affected_users:
        # One poke for the whole batch, whatever the number of cards: the delta feed
        # delivers gained, changed and lost cards.
        await SyncNotifiationCRUD(session).create(
            SyncNotification(
                cl_id=affected_card,
                upd_prop="changes_available",
                server_seq=await get_current_server_seq(session),
            ),
            target_user_ids=sorted(affected_users),
            target_tokens=[],
        )
    if change.shares:
        # The owner too: `is_shared` of the label may have changed. Who got the poke
        # above needs no second one.
        owner = await session.exec(select(Label.owner_id).where(Label.id == label_id))
        await notify_label_users(
            session, label_id, {owner.one(), *change.shares} - affected_users
        )


async def notify_label_users(
    session: AsyncSession, label_id: uuid.UUID, user_ids: Set[uuid.UUID]
) -> None:
    """Send a ``label`` event, and with it the poke to pull, to these users."""
    if user_ids:
        await SyncNotifiationCRUD(session).create(
            SyncNotification(cl_id=label_id, upd_prop="label"),
            target_user_ids=sorted(user_ids),
        )


async def _apply(
    session: AsyncSession, cards: Set[uuid.UUID], before: _Target
) -> Tuple[Set[uuid.UUID], Optional[uuid.UUID]]:
    """Bring the stored access of the cards in line with the sources. Changes nothing
    when it already is. Returns who has to pull, and one of the cards."""
    target = await _read_target(session, cards)
    if not target.owners:
        return set(), None
    live = list(target.owners)
    rows = {
        (row.checklist_id, row.user_id): row
        for row in (
            await session.exec(
                select(CheckListCollaborator)
                .where(col(CheckListCollaborator.checklist_id).in_(live))
                .execution_options(populate_existing=True)
            )
        ).all()
    }
    gained: List[CardUser] = []
    lost: List[CardUser] = []
    changed: Set[CardUser] = set()
    with_label = {key for key, row in rows.items() if row.label_permission is not None}
    for key in with_label | set(target.access):
        row = rows.get(key)
        had_access = row is not None and row.status == ShareStatus.accepted
        permission, via_label_id = _best(target.access.get(key), row)
        if row is None:
            row = CheckListCollaborator(checklist_id=key[0], user_id=key[1])
        elif (row.label_permission, row.via_label_id) == (permission, via_label_id):
            continue
        row.label_permission = permission
        row.via_label_id = via_label_id
        if row.combine_sources():
            session.add(row)
            has_access = row.status == ShareStatus.accepted
        else:
            await session.delete(row)
            has_access = False
        changed.add(key)
        if has_access and not had_access:
            gained.append(key)
        elif had_access and not has_access:
            lost.append(key)

    positions = {
        (position.checklist_id, position.user_id): position
        for position in (
            await session.exec(
                select(CheckListPosition)
                .where(col(CheckListPosition.checklist_id).in_(live))
                .options(lazyload(CheckListPosition.checklist))
            )
        ).all()
    }
    await _add_positions(session, target, [k for k in gained if k not in positions])
    lost_by_user = defaultdict(list)
    for checklist_id, user_id in lost:
        lost_by_user[user_id].append(checklist_id)
    for user_id, ids in lost_by_user.items():
        await session.exec(
            delete(CheckListPosition).where(
                CheckListPosition.user_id == user_id,
                col(CheckListPosition.checklist_id).in_(ids),
            )
        )

    # A changed chip leaves no trace on the card of somebody who keeps it, so touch
    # their position to have the card sent again.
    touched = {
        key
        for key in set(before.chips) | set(target.chips)
        if before.chips.get(key) != target.chips.get(key)
        and key in positions
        and key not in lost
    }
    if lost:
        # Deleted rows leave no trace either. One new `server_seq` puts the poke ahead
        # of every cursor, so the devices that lost cards do pull.
        checklist_id = lost[0][0]
        touched |= {(checklist_id, target.owners[checklist_id])} & set(positions)
    for key in touched:
        positions[key].updated_at = naive_utc_now()
        session.add(positions[key])

    affected = changed | touched
    owners = {target.owners[checklist_id] for checklist_id, _ in gained + lost}
    return (
        {user_id for _, user_id in affected} | owners,
        next((checklist_id for checklist_id, _ in affected), None),
    )


def _best(
    wanted: Optional[Dict[uuid.UUID, SharePermission]],
    row: Optional[CheckListCollaborator],
) -> Tuple[Optional[SharePermission], Optional[uuid.UUID]]:
    """The highest level and a label that grants it: the one already stored if it still
    does, so that nothing is written without need."""
    if not wanted:
        return None, None
    permission = max(wanted.values(), key=lambda p: p.rank)
    labels = [label_id for label_id, p in wanted.items() if p == permission]
    if row is not None and row.via_label_id in labels:
        return permission, row.via_label_id
    return permission, min(labels)


async def _add_positions(
    session: AsyncSession, target: _Target, keys: List[CardUser]
) -> None:
    """Put gained cards on top of the board of each user, the newest card first."""
    cards_of = defaultdict(set)
    for checklist_id, user_id in keys:
        cards_of[user_id].add(checklist_id)
    if not cards_of:
        return
    result = await session.exec(
        select(CheckListPosition.user_id, func.max(CheckListPosition.index))
        .join(CheckList, col(CheckList.id) == CheckListPosition.checklist_id)
        .where(
            col(CheckListPosition.user_id).in_(cards_of),
            col(CheckList.deleted_at).is_(None),
        )
        .group_by(col(CheckListPosition.user_id))
    )
    highest = dict(result.all())
    for user_id, ids in cards_of.items():
        index = decimal.Decimal(str(highest.get(user_id) or 0))
        for checklist_id in target.owners:  # oldest first
            if checklist_id in ids:
                index += decimal.Decimal("0.4")
                session.add(
                    CheckListPosition(
                        checklist_id=checklist_id, user_id=user_id, index=float(index)
                    )
                )
