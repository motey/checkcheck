import datetime
import uuid
from typing import Dict, List, Optional, Sequence, Set

from sqlmodel import and_, col, func, or_, select

from checkcheckserver.db._base_crud import create_crud_base
from checkcheckserver.model.checklist import CheckList
from checkcheckserver.model.checklist_image import CheckListImage, CheckListImageUpdate


class CheckListImageCRUD(
    create_crud_base(
        table_model=CheckListImage,
        read_model=CheckListImage,
        create_model=CheckListImage,
        update_model=CheckListImageUpdate,
    )
):
    async def list_for_checklist(self, checklist_id: uuid.UUID) -> List[CheckListImage]:
        """In the order of the card."""
        query = (
            select(CheckListImage)
            .where(
                CheckListImage.checklist_id == checklist_id,
                col(CheckListImage.deleted_at).is_(None),
            )
            .order_by(col(CheckListImage.index), col(CheckListImage.id))
        )
        return list((await self.session.exec(query)).all())

    async def count_for_checklist(self, checklist_id: uuid.UUID) -> int:
        query = select(func.count()).where(
            CheckListImage.checklist_id == checklist_id,
            col(CheckListImage.deleted_at).is_(None),
        )
        return (await self.session.exec(query)).one()

    async def next_index(self, checklist_id: uuid.UUID) -> float:
        query = select(func.max(CheckListImage.index)).where(
            CheckListImage.checklist_id == checklist_id,
            col(CheckListImage.deleted_at).is_(None),
        )
        highest = (await self.session.exec(query)).one()
        return 0 if highest is None else highest + 1

    async def used_bytes(self, user_id: uuid.UUID) -> int:
        """What counts against the user's quota, each file once."""
        files = (
            select(CheckListImage.storage_key, CheckListImage.size)
            .join(CheckList, col(CheckList.id) == CheckListImage.checklist_id)
            .where(
                CheckListImage.uploader_id == user_id,
                col(CheckListImage.deleted_at).is_(None),
                col(CheckList.deleted_at).is_(None),
            )
            .distinct()
            .subquery()
        )
        query = select(func.coalesce(func.sum(files.c.size), 0))
        return int((await self.session.exec(query)).one())

    async def ids_taken(self, ids: Sequence[uuid.UUID]) -> Set[uuid.UUID]:
        if not ids:
            return set()
        query = select(CheckListImage.id).where(col(CheckListImage.id).in_(ids))
        return set((await self.session.exec(query)).all())

    async def keys_in_use(
        self, keys: Sequence[str], deleted_before: datetime.datetime
    ) -> Dict[str, bool]:
        """For each known key whether its files are still needed: by an image on a card,
        or by one that was deleted after ``deleted_before``. Unknown keys are missing."""

        def needed(deleted_at):
            return or_(col(deleted_at).is_(None), col(deleted_at) > deleted_before)

        query = (
            select(
                CheckListImage.storage_key,
                func.count().filter(
                    and_(
                        needed(CheckListImage.deleted_at), needed(CheckList.deleted_at)
                    )
                ),
            )
            .join(CheckList, col(CheckList.id) == CheckListImage.checklist_id)
            .where(col(CheckListImage.storage_key).in_(keys))
            .group_by(CheckListImage.storage_key)
        )
        return {key: count > 0 for key, count in (await self.session.exec(query)).all()}
