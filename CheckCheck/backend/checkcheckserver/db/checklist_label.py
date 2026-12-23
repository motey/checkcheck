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
from pydantic import validate_email, validator, StringConstraints, PositiveInt
from pydantic_core import PydanticCustomError
from fastapi import Depends
import contextlib
from typing import Optional
from sqlmodel.ext.asyncio.session import AsyncSession
from sqlmodel import Field, select, delete, Column, JSON, SQLModel, func, col
from sqlalchemy import and_

import uuid
from uuid import UUID


from checkcheckserver.config import Config
from checkcheckserver.log import get_logger
from checkcheckserver.model.checklist_color_scheme import (
    ChecklistColorScheme,
)

from checkcheckserver.model.checklist_label import CheckListLabel, CheckListLabelCreate
from checkcheckserver.model.label import Label
from checkcheckserver.model.checklist import CheckList
from checkcheckserver.db.label import label_order
from checkcheckserver.db.label_share import LabelShareCRUD, visible_link

from checkcheckserver.db._base_crud import create_crud_base
from checkcheckserver.api.paginator import QueryParamsInterface


log = get_logger()
config = Config()


class ChecklistLabelCRUD(
    create_crud_base(
        table_model=CheckListLabel,
        read_model=CheckListLabel,
        create_model=CheckListLabelCreate,
        update_model=CheckListLabel,
    )
):

    async def list_labels_for_user(
        self,
        checklist_id: uuid.UUID,
        user_id: uuid.UUID,
    ) -> List[Label]:
        """The label chips one user sees on a card, see ``visible_link``.

        The ``CheckList.labels`` ORM relationship knows no users, reading it on a shared
        card returns *every* collaborator's labels. Callers that render a card for one
        viewer must use this instead to avoid leaking other users' private labels.
        """
        grouped = await self.list_labels_for_user_by_checklist([checklist_id], user_id)
        return grouped.get(checklist_id, [])

    async def list_labels_for_user_by_checklist(
        self,
        checklist_ids: List[uuid.UUID],
        user_id: uuid.UUID,
    ) -> Dict[uuid.UUID, List[Label]]:
        """Same as ``list_labels_for_user`` but for many checklists at once,
        grouped by checklist id, for the grid listing."""
        if not checklist_ids:
            return {}
        query = (
            select(CheckListLabel.checklist_id, Label)
            .join(Label, col(Label.id) == CheckListLabel.label_id)
            .join(CheckList, col(CheckList.id) == CheckListLabel.checklist_id)
            .where(
                col(CheckListLabel.checklist_id).in_(checklist_ids),
                visible_link(user_id),
            )
        )
        rows = (await self.session.exec(query)).unique().all()
        await LabelShareCRUD(self.session).scope_labels_to_user(
            [label for _, label in rows], user_id
        )
        grouped: Dict[uuid.UUID, List[Label]] = {}
        # Sorted here because the order of a shared label is the user's own.
        for checklist_id, label in sorted(rows, key=lambda row: label_order(row[1])):
            grouped.setdefault(checklist_id, []).append(label)
        return grouped

    async def list_checklist_ids_for_label(
        self,
        label_id: uuid.UUID,
        user_id: uuid.UUID,
    ) -> List[uuid.UUID]:
        """Checklists this user has attached a given label to.

        Used to tell the user's other devices which cards a label-level change
        (rename, recolour, delete) altered. The link rows survive a label
        tombstone, so this answers the same question before and after one.
        """
        query = select(CheckListLabel.checklist_id).where(
            and_(
                CheckListLabel.label_id == label_id,
                CheckListLabel.user_id == user_id,
            )
        )
        results = await self.session.exec(query)
        return list(results.unique().all())

    async def delete(
        self,
        label_id: uuid.UUID,
        user_id: uuid.UUID,
        checklist_id: uuid.UUID,
        raise_exception_if_not_exists: Exception = None,
    ):
        if raise_exception_if_not_exists:
            query = select(CheckListLabel).where(
                and_(
                    CheckListLabel.checklist_id == checklist_id,
                    CheckListLabel.user_id == user_id,
                    CheckListLabel.label_id == label_id,
                )
            )
            query_result = await self.session.exec(query)
            if query_result.one_or_none() is None:
                raise raise_exception_if_not_exists

        await self.session.exec(
            delete(CheckListLabel).where(
                and_(
                    CheckListLabel.checklist_id == checklist_id,
                    CheckListLabel.user_id == user_id,
                    CheckListLabel.label_id == label_id,
                )
            )
        )
