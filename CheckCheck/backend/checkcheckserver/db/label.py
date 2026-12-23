from typing import (
    AsyncGenerator,
    List,
    Optional,
    Literal,
    Sequence,
    Annotated,
    Tuple,
    Dict,
)
from pydantic import validate_email, StringConstraints, PositiveInt
from pydantic_core import PydanticCustomError
from fastapi import Depends
import contextlib
from typing import Optional
from sqlmodel.ext.asyncio.session import AsyncSession
from sqlmodel import (
    Field,
    select,
    delete,
    Column,
    JSON,
    SQLModel,
    func,
    col,
    desc,
    and_,
    or_,
)
from sqlalchemy.orm import selectinload

import uuid
from uuid import UUID


from checkcheckserver.config import Config
from checkcheckserver.log import get_logger
from checkcheckserver.model.checklist_color_scheme import (
    ChecklistColorScheme,
)

from checkcheckserver.model.label import Label, LabelUpdate, LabelCreate

from checkcheckserver.model.label_share import LabelShare, LabelShareStatus
from checkcheckserver.db.label_share import LabelShareCRUD, visible_label_ids

from checkcheckserver.db._base_crud import create_crud_base
from checkcheckserver.api.paginator import QueryParamsInterface


log = get_logger()
config = Config()


def label_order(label: Label):
    """Sort key for every label listing: the user's own order, highest ``sort_order``
    first, labels without one last. Name and id keep ties stable, so the chips on a
    card never reshuffle between two fetches. Scope shared labels to the user first
    (``LabelShareCRUD.scope_labels_to_user``)."""
    return (
        label.sort_order is None,
        -(label.sort_order or 0),
        label.display_name,
        str(label.id),
    )


class LabelCRUD(
    create_crud_base(
        table_model=Label,
        read_model=Label,
        create_model=LabelCreate,
        update_model=LabelUpdate,
    )
):

    async def list(
        self,
        user_id: uuid.UUID,
    ) -> List[Label]:
        """The user's label list: own labels and accepted shared ones, in their order."""
        query = (
            select(Label)
            .where(col(Label.id).in_(visible_label_ids(user_id)))
            .options(selectinload(Label.color))
        )
        labels = (await self.session.exec(statement=query)).all()
        await LabelShareCRUD(self.session).scope_labels_to_user(
            labels, user_id, with_owner_names=True
        )
        return sorted(labels, key=label_order)

    async def list_changed(
        self,
        user_id: uuid.UUID,
        since: int,
    ) -> List[Label]:
        """The caller's live labels that changed after ``since`` (WI-4), own ones and
        accepted shared ones, as the caller sees them. A change of a share counts as
        well: for the recipient it holds the level and the order, for the owner it
        decides ``is_shared`` without touching the label itself."""
        changed_shares = select(LabelShare.label_id).where(
            col(LabelShare.server_seq) > since
        )
        query = (
            select(Label)
            .where(
                col(Label.id).in_(visible_label_ids(user_id)),
                or_(
                    col(Label.server_seq) > since,
                    and_(
                        Label.owner_id == user_id,
                        col(Label.id).in_(changed_shares),
                    ),
                    col(Label.id).in_(
                        changed_shares.where(LabelShare.user_id == user_id)
                    ),
                ),
            )
            .options(selectinload(Label.color))
        )
        labels = list((await self.session.exec(statement=query)).all())
        await LabelShareCRUD(self.session).scope_labels_to_user(
            labels, user_id, with_owner_names=True
        )
        return labels

    async def list_tombstoned_ids(
        self,
        user_id: uuid.UUID,
        since: int,
    ) -> List[uuid.UUID]:
        """Ids of labels the caller lost after ``since`` (WI-4): own ones that were
        deleted, and shared ones whose share is over. A share that is only an invite
        counts as over, too: it may have ended and been offered again while the device
        was offline. For a label the device never had, the id has no effect."""
        own = select(Label.id).where(
            Label.owner_id == user_id,
            col(Label.deleted_at).is_not(None),
            col(Label.server_seq) > since,
        )
        shared = select(LabelShare.label_id).where(
            LabelShare.user_id == user_id,
            LabelShare.status != LabelShareStatus.accepted.value,
            col(LabelShare.server_seq) > since,
        )
        return [
            *(await self.session.exec(own)).all(),
            *(await self.session.exec(shared)).all(),
        ]

    async def sort(
        self,
        user_id: uuid.UUID,
        label_order: List[uuid.UUID],
    ) -> List[Label]:
        """Set the user's own order, labels missing in ``label_order`` come last. The
        order of a shared label is stored on the share, not on the label."""
        labels = {label.id: label for label in await self.list(user_id)}
        given = [id_ for id_ in dict.fromkeys(label_order) if id_ in labels]
        rest = sorted((id_ for id_ in labels if id_ not in given), reverse=True)
        shares = await self.session.exec(
            select(LabelShare).where(
                LabelShare.user_id == user_id, col(LabelShare.label_id).in_(labels)
            )
        )
        share_of = {share.label_id: share for share in shares.all()}
        result = [labels[id_] for id_ in [*given, *rest]]
        for i, label in enumerate(result, start=1):
            row = label if label.owner_id == user_id else share_of[label.id]
            row.sort_order = i * 10
            self.session.add(row)
        await self.session.commit()
        await LabelShareCRUD(self.session).scope_labels_to_user(
            result, user_id, with_owner_names=True
        )
        return result
