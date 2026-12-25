from typing import AsyncGenerator, List, Optional, Literal, Sequence, Annotated
from pydantic import (
    validate_email,
    validator,
    StringConstraints,
    field_validator,
    model_validator,
    ValidationInfo,
    PositiveInt,
    NonNegativeInt,
)
import datetime
from fastapi import Depends
from typing import Optional
import sqlalchemy as sa
from sqlmodel import Field, UniqueConstraint, Relationship, ForeignKeyConstraint

import uuid
from uuid import UUID

from checkcheckserver.model._base_model import (
    BaseTable,
    TimestampedModel,
    SoftDeleteMixin,
)
from checkcheckserver.model.checklist_color_scheme import ChecklistColorScheme
from checkcheckserver.model.checklist_item_state import (
    CheckListItemState,
    CheckListItemStateApiCreate,
    CheckListItemStateCreate,
    CheckListItemStateWithoutChecklistID,
)
from checkcheckserver.model.checklist_item_position import (
    CheckListItemPosition,
    CheckListItemPositionCreate,
    CheckListItemPositionApiCreate,
    CheckListItemPositionPublicWithoutChecklistID,
)


from checkcheckserver.config import Config
from checkcheckserver.log import get_logger


log = get_logger()
config = Config()


ItemKind = Literal["item", "heading"]

KIND_DESCRIPTION = (
    "'heading' starts a section: every item below it, up to the next heading, "
    "belongs to it. A heading is never checked, never indented and never counted."
)
COLLAPSED_DESCRIPTION = (
    "Heading only: whether the open items of its section are hidden. Shared by "
    "everyone on the card."
)


class CheckListItemBase(BaseTable, table=False):
    text: Optional[str] = Field(
        description="The display name of the list", default_factory=str
    )


class CheckListItemCreate(CheckListItemBase, table=False):
    id: Optional[uuid.UUID] = Field(default_factory=uuid.uuid4)
    checklist_id: uuid.UUID = Field()
    kind: ItemKind = Field(default="item", description=KIND_DESCRIPTION)
    collapsed: bool = Field(default=False, description=COLLAPSED_DESCRIPTION)


class CheckListItemUpdate(CheckListItemBase, table=False):
    text: Optional[str] = Field(
        description="The display name of the list", default_factory=str
    )
    collapsed: bool = Field(default=False, description=COLLAPSED_DESCRIPTION)


class CheckListItemSetKind(BaseTable, table=False):
    """Turn an item into a heading or back."""

    item_id: uuid.UUID = Field(
        description="The item to convert. Skipped if it no longer exists."
    )
    kind: ItemKind = Field(description=KIND_DESCRIPTION)
    text: Optional[str] = Field(
        default=None, description="New text, omit to keep the current one."
    )


class CheckListSectionRef(BaseTable, table=False):
    """Limits a bulk operation to one section of the card."""

    section_id: uuid.UUID = Field(
        description="Id of the section's heading. If the heading no longer exists, "
        "nothing is changed."
    )


class CheckListItem(CheckListItemCreate, TimestampedModel, SoftDeleteMixin, table=True):
    __tablename__ = "checklist_item"
    id: uuid.UUID = Field(
        default_factory=uuid.uuid4,
        primary_key=True,
        index=True,
        nullable=False,
        unique=True,
        # sa_column_kwargs={"server_default": text("gen_random_uuid()")},
    )
    text: str = Field(description="The display name of the list")
    # A plain string column (no native Postgres enum); the API models validate it.
    kind: str = Field(
        default="item",
        sa_type=sa.String,
        nullable=False,
        sa_column_kwargs={"server_default": "item"},
    )
    collapsed: bool = Field(
        default=False, nullable=False, sa_column_kwargs={"server_default": sa.false()}
    )
    checklist_id: uuid.UUID = Field(
        foreign_key="checklist.id", exclude=True, ondelete="CASCADE"
    )
    position: CheckListItemPosition = Relationship(
        back_populates="checklist_item",
        cascade_delete=True,
        sa_relationship_kwargs={"lazy": "joined"},
    )
    state: CheckListItemState = Relationship(
        back_populates="checklist_item",
        cascade_delete=True,
        sa_relationship_kwargs={"lazy": "joined"},
    )


class CheckListItemRead(CheckListItemCreate):
    id: uuid.UUID
    updated_at: datetime.datetime
    position: CheckListItemPositionPublicWithoutChecklistID
    state: CheckListItemStateWithoutChecklistID


class CheckListItemCreateAPI(CheckListItemBase, table=False):
    # Optional client-generated UUID (WI-3). When supplied the create is
    # idempotent: replaying it returns the existing item instead of duplicating
    # it. Omit and the server assigns one.
    id: Optional[uuid.UUID] = Field(default=None)
    text: Optional[str] = Field(
        description="The display name of the list", default_factory=str
    )
    kind: ItemKind = Field(default="item", description=KIND_DESCRIPTION)
    collapsed: bool = Field(default=False, description=COLLAPSED_DESCRIPTION)
    position: Optional[CheckListItemPositionApiCreate] = Field(default=None)
    state: Optional[CheckListItemStateApiCreate] = Field(default=None)

    @model_validator(mode="after")
    def _plain_heading(self):
        """A heading is stored unchecked and not indented, whatever was sent."""
        if self.kind == "heading":
            self.state = None
            if self.position is not None:
                self.position.indentation = 0
        return self
