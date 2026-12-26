from typing import AsyncGenerator, List, Optional, Literal, Sequence, Annotated, Dict
import enum
from pydantic import (
    validate_email,
    StringConstraints,
    field_validator,
    ValidationInfo,
)
import datetime
from fastapi import Depends
from typing import Optional
from sqlmodel import Field, UniqueConstraint, Relationship

import uuid
from uuid import UUID

from checkcheckserver.model._base_model import (
    BaseTable,
    TimestampedModel,
    SoftDeleteMixin,
)
from checkcheckserver.model.checklist_color_scheme import ChecklistColorScheme
from checkcheckserver.model.checklist_image import CheckListImage, CheckListImageRead
from checkcheckserver.model.checklist_position import (
    CheckListPosition,
    CheckListPositionApiCreate,
    CheckListPositionPublicWithoutChecklistID,
)
from checkcheckserver.model.label import Label, LabelReadAPI
from checkcheckserver.model.checklist_label import CheckListLabel
from checkcheckserver.model.user import User
from checkcheckserver.config import Config
from checkcheckserver.log import get_logger


log = get_logger()
config = Config()


class SharedFilter(str, enum.Enum):
    """Sharing-based list filter for the checklist grid. Mutually exclusive with
    itself; ANDs with label/search/archived filters.

    ``with_me`` — cards owned by someone else that the caller accepted a share on.
    ``by_me``   — cards the caller owns that have at least one accepted collaborator.
    """

    with_me = "with_me"
    by_me = "by_me"


class CheckListBase(BaseTable):
    name: Optional[str] = Field(
        description="The display name of the list", default_factory=str
    )
    text: Optional[str] = Field(
        description="A text that will be shown at the header", default_factory=str
    )
    color_id: Optional[str] = Field(
        default=None, foreign_key="checklist_color_scheme.id"
    )
    checked_items_seperated: Optional[bool] = Field(default=True)
    checked_items_collapsed: Optional[bool] = Field(
        default=True,
        description="If checked_items_seperated is enabled and this is set to true the client should hide any checked items. ",
    )
    suggest_existing_items: Optional[bool] = Field(
        default=True,
        description="When enabled the client suggests unchecking an existing checked item instead of creating a duplicate while the user types a new item. ",
    )


class CheckList(CheckListBase, TimestampedModel, SoftDeleteMixin, table=True):
    __tablename__ = "checklist"
    id: uuid.UUID = Field(
        default_factory=uuid.uuid4,
        primary_key=True,
        index=True,
        nullable=False,
        unique=True,
        # sa_column_kwargs={"server_default": text("gen_random_uuid()")},
    )
    color_id: Optional[str] = Field(
        foreign_key="checklist_color_scheme.id",
        default=None,
    )
    color: Optional[ChecklistColorScheme] = Relationship(
        sa_relationship_kwargs={"lazy": "joined"}
    )
    owner_id: uuid.UUID = Field(foreign_key="user.id")
    owner: User = Relationship(sa_relationship_kwargs={"lazy": "joined"})
    position: CheckListPosition = Relationship(
        cascade_delete=True,
        back_populates="checklist",
        sa_relationship_kwargs={"lazy": "joined"},
    )
    # Read-only on purpose (`viewonly`): attachments are written exclusively
    # through the `CheckListLabel` link rows (ChecklistLabelCRUD), which carry the
    # per-user dimension this relationship cannot express — it spans the link table
    # unscoped, so it returns every collaborator's labels. The routes overwrite the
    # loaded collection in memory with the caller's own labels before serialising;
    # `viewonly` makes that reassignment structurally unable to reach the DB (an
    # accidental flush would otherwise insert/delete link rows, including other
    # users'). It also resolves the mapper-config warning about `CheckList.labels`
    # and `CheckListLabel.label` both writing `checklist_label.label_id`.
    labels: List[Label] = Relationship(
        cascade_delete=False,
        link_model=CheckListLabel,
        sa_relationship_kwargs={"lazy": "joined", "viewonly": True},
    )
    # The live images in their order. Read-only, written through CheckListImageCRUD.
    # `selectin`, because a second joined collection would multiply the rows.
    images: List[CheckListImage] = Relationship(
        sa_relationship_kwargs={
            "lazy": "selectin",
            "viewonly": True,
            "primaryjoin": "and_(CheckList.id == CheckListImage.checklist_id, "
            "CheckListImage.deleted_at.is_(None))",
            "order_by": "(CheckListImage.index, CheckListImage.id)",
        },
    )


class CheckListUpdate(CheckListBase):
    name: Optional[str] = Field(
        default=None, description="The display name of the list"
    )
    text: Optional[str] = Field(
        default=None, description="A text that will be shown at the header"
    )
    color_id: Optional[str] = Field(
        default=None, foreign_key="checklist_color_scheme.id"
    )


class CheckListCreate(CheckListBase):
    id: uuid.UUID = Field(
        default_factory=uuid.uuid4,
        primary_key=True,
        index=True,
        nullable=False,
        unique=True,
    )
    owner_id: uuid.UUID = Field(foreign_key="user.id")


class CheckListApi(CheckListBase):
    id: uuid.UUID
    updated_at: datetime.datetime


class CheckListApiCreate(CheckListBase):
    # Optional client-generated UUID (WI-3). When supplied the create is
    # idempotent: replaying it (outbox retry / reconnect double-send) returns the
    # existing card instead of duplicating it. Omit and the server assigns one.
    id: Optional[uuid.UUID] = Field(default=None)
    position: CheckListPositionApiCreate | None = None


class CheckListCopyPosition(BaseTable):
    index: Optional[float] = Field(
        default=None,
        description="Board index of the new card for the caller. Omit to place it "
        "at the top of the caller's board.",
    )
    pinned: Optional[bool] = Field(
        default=None,
        description="Whether the new card is pinned on the caller's board. Omit to "
        "take over the caller's pin state of the source card (an archived source "
        "counts as unpinned, the copy is never archived).",
    )


class CheckListCopyRequest(BaseTable):
    """Body of the two card-copy actions (duplicate, move checked items).

    Every field is optional; an empty body is a valid request. The fields exist
    so an offline client can show the new card before the call reaches the
    server and then converge on exactly the rows the server creates."""

    id: Optional[uuid.UUID] = Field(
        default=None,
        description="Client-generated id for the new card. Makes the call "
        "idempotent: a replay returns the card created by the first call instead "
        "of copying (or moving) again. Omit and the server assigns one.",
    )
    position: Optional[CheckListCopyPosition] = Field(default=None)
    item_ids: Dict[uuid.UUID, uuid.UUID] = Field(
        default_factory=dict,
        description="Optional map from a source item id to the id its copy gets. "
        "Items not in the map get a server-generated id; keys that are not copied "
        "items of the source card are ignored.",
    )
    image_ids: Dict[uuid.UUID, uuid.UUID] = Field(
        default_factory=dict,
        description="The same for the images of the source card, which are all copied.",
    )


class CheckListCountsPublic(BaseTable):
    """Aggregate card counts for the sidebar badges (one request, no N+1). Every
    count is access-scoped to the caller and, except ``archived``, excludes
    archived cards. ``labels`` maps each of the caller's label ids to the number
    of its non-archived cards (labels with no cards are omitted)."""

    home: int
    shared_with_me: int
    shared_by_me: int
    archived: int
    labels: Dict[uuid.UUID, int]


class CheckListApiWithSubObj(CheckListApi):
    owner_id: uuid.UUID
    # The caller's effective permission on this card, on the
    # view < check < edit < owner ladder (see ChecklistAccessLevel). This is the
    # single source of truth the client gates owner-only / collaborator UI on. It
    # is not a stored column — every route returning this model attaches it for the
    # current caller (owner -> "owner"; for an anonymous public read, the link's
    # level).
    my_permission: Literal["view", "check", "edit", "owner"]
    color: Optional[ChecklistColorScheme]
    position: CheckListPositionPublicWithoutChecklistID
    labels: list[LabelReadAPI]
    # Per caller, no column. See ChecklistLabelCRUD.scope_labels_to_caller.
    private_label_ids: list[uuid.UUID] = Field(
        description="Those of `labels` that only the caller sees on this card, also when "
        "the label is shared: the caller attached them, the owner of the card did not. "
        "Always empty on the caller's own cards.",
    )
    images: list[CheckListImageRead] = Field(
        description="The images on the card, in their order.",
    )
