"""Queries around shared labels: who may see which label, on which card."""

import uuid
from typing import Dict, Iterable, List, Optional, Set, Tuple

from sqlalchemy import and_, or_, union_all
from sqlalchemy.orm.attributes import set_committed_value
from sqlmodel import col, func, select

from checkcheckserver.db._base_crud import DatabaseInteractionBase
from checkcheckserver.model.checklist import CheckList
from checkcheckserver.model.checklist_label import CheckListLabel
from checkcheckserver.model.label import Label
from checkcheckserver.model.label_share import (
    OVER,
    LabelGroupShare,
    LabelShare,
    LabelShareStatus,
)
from checkcheckserver.model.user import User


def visible_label_ids(user_id: uuid.UUID):
    """Subquery: the live labels a user has, own ones and accepted shared ones."""
    return union_all(
        select(Label.id).where(
            Label.owner_id == user_id, col(Label.deleted_at).is_(None)
        ),
        select(LabelShare.label_id)
        .join(Label, col(Label.id) == LabelShare.label_id)
        .where(
            LabelShare.user_id == user_id,
            LabelShare.status == LabelShareStatus.accepted.value,
            col(Label.deleted_at).is_(None),
        ),
    )


def visible_link(user_id: uuid.UUID):
    """Condition on ``CheckListLabel`` joined with ``CheckList``: does this link give
    the card a label chip for the user? The one rule behind chips, label filter and
    counts: the user has the label, and either attached it themselves or the owner of
    the card did. A user and the card owner can both have a link, so a query has to
    expect the same label twice on one card."""
    return and_(
        col(CheckListLabel.label_id).in_(visible_label_ids(user_id)),
        or_(
            CheckListLabel.user_id == user_id,
            CheckListLabel.user_id == CheckList.owner_id,
        ),
    )


class LabelShareCRUD(DatabaseInteractionBase):
    async def get_one(
        self, label_id: uuid.UUID, user_id: uuid.UUID
    ) -> Optional[LabelShare]:
        return await self.session.get(
            LabelShare, (label_id, user_id), populate_existing=True
        )

    async def list_for_label(self, label_id: uuid.UUID) -> List[LabelShare]:
        """All shares that are not over."""
        results = await self.session.exec(
            select(LabelShare)
            .where(
                LabelShare.label_id == label_id,
                col(LabelShare.status).not_in([status.value for status in OVER]),
            )
            .order_by(col(LabelShare.created_at))
            .execution_options(populate_existing=True)
        )
        return list(results.all())

    async def list_group_derived_for_user(self, user_id: uuid.UUID) -> List[LabelShare]:
        results = await self.session.exec(
            select(LabelShare).where(
                LabelShare.user_id == user_id, col(LabelShare.via_group).is_not(None)
            )
        )
        return list(results.all())

    async def list_pending_for_user(
        self, user_id: uuid.UUID
    ) -> List[Tuple[LabelShare, Label]]:
        results = await self.session.exec(
            select(LabelShare, Label)
            .join(Label, col(Label.id) == LabelShare.label_id)
            .where(
                LabelShare.user_id == user_id,
                LabelShare.status == LabelShareStatus.pending.value,
                col(Label.deleted_at).is_(None),
            )
            .order_by(col(LabelShare.updated_at).desc())
        )
        return list(results.unique().all())

    async def list_groups(
        self,
        label_id: Optional[uuid.UUID] = None,
        groups: Optional[Iterable[str]] = None,
    ) -> List[LabelGroupShare]:
        query = select(LabelGroupShare).order_by(col(LabelGroupShare.created_at))
        if label_id is not None:
            query = query.where(LabelGroupShare.label_id == label_id)
        if groups is not None:
            query = query.where(col(LabelGroupShare.group).in_(list(groups)))
        return list((await self.session.exec(query)).all())

    async def list_links(
        self, checklist_id: uuid.UUID, user_id: uuid.UUID
    ) -> List[CheckListLabel]:
        """The labels a user attached to a card, as links."""
        results = await self.session.exec(
            select(CheckListLabel).where(
                CheckListLabel.checklist_id == checklist_id,
                CheckListLabel.user_id == user_id,
            )
        )
        return list(results.unique().all())

    async def shared_label_ids(self, label_ids: Iterable[uuid.UUID]) -> Set[uuid.UUID]:
        """Which of these labels have at least one accepted recipient."""
        results = await self.session.exec(
            select(LabelShare.label_id)
            .where(
                col(LabelShare.label_id).in_(list(label_ids)),
                LabelShare.status == LabelShareStatus.accepted.value,
            )
            .distinct()
        )
        return set(results.all())

    async def offered_label_ids(
        self, label_ids: Iterable[uuid.UUID]
    ) -> Set[uuid.UUID]:
        """Which of these labels somebody else has, is invited to, or gets with their next
        login as a member of a group."""
        ids = list(label_ids)
        shares = await self.session.exec(
            select(LabelShare.label_id).where(
                col(LabelShare.label_id).in_(ids),
                col(LabelShare.status).in_(
                    [LabelShareStatus.pending.value, LabelShareStatus.accepted.value]
                ),
            )
        )
        groups = await self.session.exec(
            select(LabelGroupShare.label_id).where(
                col(LabelGroupShare.label_id).in_(ids)
            )
        )
        return {*shares.all(), *groups.all()}

    async def next_sort_order(self, user_id: uuid.UUID) -> int:
        """Behind all labels in the user's own list."""
        own = await self.session.exec(
            select(func.max(Label.sort_order)).where(
                Label.owner_id == user_id, col(Label.deleted_at).is_(None)
            )
        )
        shared = await self.session.exec(
            select(func.max(LabelShare.sort_order)).where(
                LabelShare.user_id == user_id,
                LabelShare.status == LabelShareStatus.accepted.value,
            )
        )
        return max(own.one() or 0, shared.one() or 0) + 10

    async def scope_labels_to_user(
        self,
        labels: Iterable[Label],
        user_id: uuid.UUID,
        with_owner_names: bool = False,
    ) -> None:
        """Set the per-user fields of ``LabelReadAPI`` on loaded labels: the user's own
        ``sort_order``, ``my_permission``, ``is_shared`` and, on request,
        ``owner_name``.

        For serialisation only and never written: ``sort_order`` is replaced with
        ``set_committed_value`` (see ``scope_position_to_caller``), the others are no
        columns and go into the instance ``__dict__`` (see ``attach_my_permission``)."""
        labels = {label.id: label for label in labels}
        if not labels:
            return
        shared_ids = await self.shared_label_ids(labels)
        foreign = [label for label in labels.values() if label.owner_id != user_id]
        shares: Dict[uuid.UUID, LabelShare] = {}
        names: Dict[uuid.UUID, str] = {}
        if foreign:
            rows = await self.session.exec(
                select(LabelShare).where(
                    LabelShare.user_id == user_id,
                    col(LabelShare.label_id).in_([label.id for label in foreign]),
                    LabelShare.status == LabelShareStatus.accepted.value,
                )
            )
            shares = {share.label_id: share for share in rows.all()}
            if with_owner_names:
                users = await self.session.exec(
                    select(User.id, User.display_name, User.user_name).where(
                        col(User.id).in_({label.owner_id for label in foreign})
                    )
                )
                names = {id_: display or name for id_, display, name in users.all()}
        for label in labels.values():
            label.__dict__["is_shared"] = label.id in shared_ids
            label.__dict__["my_permission"] = "owner"
            label.__dict__["owner_name"] = names.get(label.owner_id)
            if label.owner_id != user_id:
                share = shares.get(label.id)
                label.__dict__["my_permission"] = share.permission if share else "view"
                set_committed_value(
                    label, "sort_order", share.sort_order if share else None
                )
