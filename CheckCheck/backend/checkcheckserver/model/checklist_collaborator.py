from typing import AsyncGenerator, List, Optional, Literal, Sequence, Annotated
import enum
from pydantic import (
    validate_email,
    validator,
    StringConstraints,
    field_validator,
    ValidationInfo,
)
import datetime
from fastapi import Depends
from typing import Optional
from sqlmodel import Field, UniqueConstraint, String

import uuid
from uuid import UUID

from checkcheckserver.model._base_model import BaseTable, TimestampedModel
from checkcheckserver.model.checklist_color_scheme import ChecklistColorScheme

from checkcheckserver.config import Config
from checkcheckserver.log import get_logger


log = get_logger()
config = Config()


class SharePermission(str, enum.Enum):
    """A permission level that can be *granted* to a share target (collaborator or
    public link). Ownership is not grantable via a share — it is transferred via
    the dedicated transfer-ownership action — so it is intentionally absent here.
    See ``checkcheckserver.api.access.ChecklistAccessLevel`` for the full ladder
    (which adds ``owner``) used for authorization checks."""

    view = "view"  # read only
    check = "check"  # toggle item checked-state, but no content edits
    edit = "edit"  # full edit of the card and its items

    @property
    def rank(self) -> int:
        """Position on the ladder, a higher level includes the lower ones."""
        return ("view", "check", "edit").index(self.value)


class ShareStatus(str, enum.Enum):
    """Lifecycle of a share grant. With ``SHARING_REQUIRE_INVITE_ACCEPT`` off
    (default) every share is created ``accepted`` and behaves as it always has.
    With the flag on, a fresh share starts ``pending`` and grants **no** access
    until the target accepts; declining keeps a ``declined`` row (so the owner can
    re-invite and the UI can show "you previously declined")."""

    pending = "pending"  # invited, awaiting the target's decision — no access yet
    accepted = "accepted"  # live access
    declined = "declined"  # the target turned the invite down — no access


class CheckListCollaboratorCreate(TimestampedModel, table=False):
    """A direct share of one card with one user."""

    checklist_id: uuid.UUID = Field(
        foreign_key="checklist.id", primary_key=True, ondelete="CASCADE"
    )
    user_id: uuid.UUID = Field(foreign_key="user.id", primary_key=True)
    permission: SharePermission = Field(
        default=SharePermission.edit,
        sa_type=String,
        description="What the collaborator is allowed to do. Defaults to 'edit' to preserve the behavior of collaborators created before permission levels existed.",
    )
    status: ShareStatus = Field(
        default=ShareStatus.accepted,
        sa_type=String,
        description="Whether this share is a live grant ('accepted'), an unaccepted invite ('pending'), or was turned down ('declined'). Defaults to 'accepted' so shares created when SHARING_REQUIRE_INVITE_ACCEPT is off — and pre-existing rows — grant access immediately.",
    )
    via_group: Optional[str] = Field(
        default=None,
        sa_type=String,
        description=(
            "Provenance marker for living group shares. NULL means this is an "
            "explicit individual share (the historical behavior, and every "
            "pre-existing row) — the group-share reconciler never touches it. A "
            "non-NULL value means the row was materialized from that OIDC group "
            "share; the reconciler owns such rows (recomputing the level across "
            "all matching group shares, and removing the row when the user no "
            "longer qualifies). Explicit shares always win: a member holding an "
            "explicit row is skipped by group materialization."
        ),
    )


class CheckListCollaborator(CheckListCollaboratorCreate, table=True):
    """The access of one user to one card, combined from its sources.

    The access can come from a **direct share** (``direct_*``, for one person or
    through a group, see ``via_group``) and from a **shared label** (``label_*``).
    ``permission`` and ``status`` are the result: the access that counts, and the
    only thing readers have to look at. ``combine_sources`` is the only place that
    writes them. Change a source through ``CheckListCollaboratorCRUD``, which calls it.
    """

    __tablename__ = "checklist_collaborator"

    # No defaults here, unlike on the create model: a row that skipped
    # `combine_sources` must fail on insert instead of granting access.
    permission: SharePermission = Field(
        sa_type=String, description="The permission level that counts."
    )
    status: ShareStatus = Field(
        sa_type=String, description="The status that counts."
    )
    direct_permission: Optional[SharePermission] = Field(
        default=None,
        sa_type=String,
        description="Level of the direct share. NULL if there is none.",
    )
    direct_status: Optional[ShareStatus] = Field(
        default=None,
        sa_type=String,
        description="Status of the direct share or invite. NULL if there is none.",
    )
    label_permission: Optional[SharePermission] = Field(
        default=None,
        sa_type=String,
        description="Best level through a shared label. NULL if there is none.",
    )
    via_label_id: Optional[uuid.UUID] = Field(
        default=None,
        foreign_key="label.id",
        description="The label that grants `label_permission`.",
    )

    def combine_sources(self) -> bool:
        """Set ``permission`` and ``status`` from the sources: the highest level of
        all live sources wins, and an open or declined invite only counts when
        nothing else grants access. Returns False when no source is left, the row
        has to go then."""
        live = []
        if self.direct_status == ShareStatus.accepted:
            live.append(self.direct_permission)
        if self.label_permission is not None:
            live.append(self.label_permission)
        if live:
            self.permission = max(live, key=lambda p: SharePermission(p).rank)
            self.status = ShareStatus.accepted
            return True
        if self.direct_status is not None:
            self.permission = self.direct_permission
            self.status = self.direct_status
            return True
        return False
