from typing import AsyncGenerator, List, Optional, Literal, Sequence, Annotated, Tuple
from pydantic import validate_email, validator, StringConstraints
from pydantic_core import PydanticCustomError
from fastapi import Depends
import contextlib
from typing import Optional
from sqlmodel.ext.asyncio.session import AsyncSession
from sqlmodel import Field, select, delete, Column, JSON, SQLModel, func, col

import uuid
from uuid import UUID


from sqlalchemy import text

from checkcheckserver.config import Config, DbBackend
from checkcheckserver.log import get_logger
from checkcheckserver.model.checklist_collaborator import (
    CheckListCollaborator,
    CheckListCollaboratorCreate,
    SharePermission,
    ShareStatus,
)
from checkcheckserver.model.checklist import CheckList
from checkcheckserver.model.checklist_position import CheckListPosition
from checkcheckserver.db._base_crud import create_crud_base
from checkcheckserver.api.paginator import QueryParamsInterface


log = get_logger()
config = Config()

# Where access to a card can come from, see CheckListCollaborator.
AccessSource = Literal["direct", "label"]


async def lock_access_changes(session: AsyncSession) -> None:
    """Let only one transaction at a time change who has access to cards, until it
    commits. Access is computed from several tables, so two changes at once could each
    miss the other and leave access behind that nobody granted. Take it before the
    first write: every write also locks the global `sync_seq` row, in that order.
    SQLite is for development only and has no such lock."""
    if config.db_backend == DbBackend.POSTGRES:
        await session.execute(
            text("SELECT pg_advisory_xact_lock(hashtext('checkcheck_access'))")
        )


class CheckListCollaboratorCRUD(
    create_crud_base(
        table_model=CheckListCollaborator,
        read_model=CheckListCollaborator,
        create_model=CheckListCollaboratorCreate,
        update_model=CheckListCollaborator,
    )
):

    async def list(
        self,
        checklist_id: uuid.UUID,
        pagination: QueryParamsInterface = None,
    ) -> List[CheckListCollaborator]:
        query = (
            select(CheckListCollaborator)
            .select_from(CheckListCollaborator)
            .where(CheckListCollaborator.checklist_id == checklist_id)
        )
        if pagination:
            query = pagination.append_to_query(query)
        results = await self.session.exec(statement=query)
        return results.all()

    async def get_one(
        self,
        checklist_id: uuid.UUID,
        user_id: uuid.UUID,
    ) -> Optional[CheckListCollaborator]:
        query = select(CheckListCollaborator).where(
            CheckListCollaborator.checklist_id == checklist_id,
            CheckListCollaborator.user_id == user_id,
        )
        results = await self.session.exec(statement=query)
        return results.one_or_none()

    async def permissions_for_user_by_checklist(
        self,
        checklist_ids: List[uuid.UUID],
        user_id: uuid.UUID,
    ) -> dict[uuid.UUID, str]:
        """Map each checklist id to the user's *accepted* collaborator permission.

        Used to populate ``my_permission`` (P0.1) for the whole grid in a single
        query. Cards the user owns are absent (the owner is not a collaborator —
        the caller fills in ``"owner"`` for those); pending/declined invites grant
        no access and are excluded."""
        if not checklist_ids:
            return {}
        query = select(
            CheckListCollaborator.checklist_id, CheckListCollaborator.permission
        ).where(
            CheckListCollaborator.user_id == user_id,
            col(CheckListCollaborator.checklist_id).in_(checklist_ids),
            CheckListCollaborator.status == ShareStatus.accepted.value,
        )
        results = await self.session.exec(statement=query)
        return {checklist_id: permission for checklist_id, permission in results.all()}

    async def create(
        self, obj: CheckListCollaboratorCreate, **kwargs
    ) -> CheckListCollaborator:
        """Create a row from a direct share (also used by the data provisioning)."""
        row = CheckListCollaborator(
            checklist_id=obj.checklist_id,
            user_id=obj.user_id,
            direct_permission=obj.permission,
            direct_status=obj.status,
            via_group=obj.via_group,
        )
        row.combine_sources()
        return await super().create(row, **kwargs)

    async def _write_sources(
        self, checklist_id: uuid.UUID, user_id: uuid.UUID, **sources
    ) -> Optional[CheckListCollaborator]:
        """Change some source columns and recompute the access that counts. Creates
        the row if needed, deletes it (and returns None) when no source is left. The
        board position goes in the same transaction as the access: later, it could be
        the one that a new grant has just found or created."""
        # Lock and re-read the row: the result depends on all sources, so two
        # requests changing one each must not work on stale values of the other.
        await lock_access_changes(self.session)
        query = (
            select(CheckListCollaborator)
            .where(
                CheckListCollaborator.checklist_id == checklist_id,
                CheckListCollaborator.user_id == user_id,
            )
            .execution_options(populate_existing=True)
        )
        existing = (await self.session.exec(query)).one_or_none()
        row = existing or CheckListCollaborator(
            checklist_id=checklist_id, user_id=user_id
        )
        for name, value in sources.items():
            setattr(row, name, value)
        has_source = row.combine_sources()
        if not has_source or row.status != ShareStatus.accepted:
            await self.session.exec(
                delete(CheckListPosition).where(
                    CheckListPosition.checklist_id == checklist_id,
                    CheckListPosition.user_id == user_id,
                )
            )
        if not has_source:
            if existing is not None:
                await self.session.delete(existing)
            await self.session.commit()
            return None
        self.session.add(row)
        await self.session.commit()
        await self.session.refresh(row)
        return row

    async def set_direct_share(
        self,
        checklist_id: uuid.UUID,
        user_id: uuid.UUID,
        permission: SharePermission,
        status: ShareStatus = ShareStatus.accepted,
        via_group: Optional[str] = None,
    ) -> CheckListCollaborator:
        """Create or replace the direct share. Access through a label is kept.

        ``status`` defaults to ``accepted``: instant-add sharing, joining through a
        public link and the demotion after an ownership transfer grant access
        immediately. The invite flow passes ``pending`` (also to re-arm a
        ``declined`` or ``pending`` invite).

        ``via_group`` is the living-group-share provenance marker: an individual
        share leaves it ``None`` (and re-sharing with a user who has group-derived
        access resets it to ``None``, explicit wins); the group-share reconciler
        passes the contributing group name so it can later recompute or remove it."""
        return await self._write_sources(
            checklist_id,
            user_id,
            direct_permission=permission,
            direct_status=status,
            via_group=via_group,
        )

    async def remove_source(
        self,
        checklist_id: uuid.UUID,
        user_id: uuid.UUID,
        source: AccessSource,
    ) -> Optional[CheckListCollaborator]:
        """Take away the direct share or the label access, and the board position if
        that was the last access. Returns the row if the other source keeps it alive,
        None if it is gone."""
        columns = (
            ("direct_permission", "direct_status", "via_group")
            if source == "direct"
            else ("label_permission", "via_label_id")
        )
        return await self._write_sources(
            checklist_id, user_id, **dict.fromkeys(columns)
        )

    async def list_group_derived_for_user(
        self,
        user_id: uuid.UUID,
    ) -> List[CheckListCollaborator]:
        """Every collaborator row for this user that was materialized from a group
        share (``via_group`` not NULL). The reconciler uses this to find rows that
        may now be stale (the user left the group, or the group share was revoked)."""
        query = select(CheckListCollaborator).where(
            CheckListCollaborator.user_id == user_id,
            col(CheckListCollaborator.via_group).is_not(None),
        )
        results = await self.session.exec(statement=query)
        return results.all()

    async def answer_invite(
        self,
        checklist_id: uuid.UUID,
        user_id: uuid.UUID,
        status: ShareStatus,
    ) -> Optional[CheckListCollaborator]:
        """Accept or decline an existing direct invite."""
        return await self._write_sources(checklist_id, user_id, direct_status=status)

    async def list_pending_for_user(
        self,
        user_id: uuid.UUID,
    ) -> List[Tuple[CheckListCollaborator, CheckList]]:
        """The user's pending invites joined with the card they were invited to,
        newest first — enough to render an invite inbox. The card's owner is the
        inviter (only an owner can share)."""
        query = (
            select(CheckListCollaborator, CheckList)
            .join(CheckList, CheckList.id == CheckListCollaborator.checklist_id)
            .where(
                CheckListCollaborator.user_id == user_id,
                CheckListCollaborator.direct_status == ShareStatus.pending.value,
                # A pending invite to a tombstoned card (WI-2) — its owner deleted
                # it before the invitee acted — must drop out of the inbox. The
                # collaborator row is left in place by the parent tombstone, so
                # filter on the card here.
                col(CheckList.deleted_at).is_(None),
            )
            .order_by(col(CheckListCollaborator.created_at).desc())
        )
        results = await self.session.exec(statement=query)
        # CheckList eager-loads collection relationships (labels), so the joined
        # result rows must be de-duplicated with unique() before materialising.
        return list(results.unique().all())

    async def delete(
        self,
        checklist_id: UUID,
        user_id: Optional[UUID] = None,
    ):
        """Delete the whole row, whatever the access comes from. To end a single
        share use ``remove_source``."""
        del_statement = delete(CheckListCollaborator).where(
            CheckListCollaborator.checklist_id == checklist_id
        )
        if user_id is not None:
            del_statement = del_statement.where(
                CheckListCollaborator.user_id == user_id
            )

        await self.session.exec(del_statement)
        await self.session.commit()
        return
