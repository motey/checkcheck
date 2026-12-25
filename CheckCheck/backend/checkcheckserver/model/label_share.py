"""Sharing a label with users and OIDC groups (issue #50).

``LabelShare`` is one row per label and recipient, ``LabelGroupShare`` the twin of
``CheckListGroupShare``. Both only say who the label is shared with. The access to the
single cards is derived from them by ``api/label_share_reconcile.py`` and stored in the
``label_*`` columns of ``checklist_collaborator``.
"""

import enum
import uuid
from typing import Optional

from sqlmodel import Field, String

from checkcheckserver.model._base_model import TimestampedModel
from checkcheckserver.model.checklist_collaborator import SharePermission


class LabelShareStatus(str, enum.Enum):
    pending = "pending"  # invited, no access yet
    accepted = "accepted"  # live access
    declined = "declined"  # the recipient turned the invite down
    # Revoked, left the group or label deleted. The row stays: its fresh `server_seq` is
    # how an offline device of the recipient learns that the label is gone.
    ended = "ended"
    # Like `ended`, but the recipient left on their own. A group share does not bring the
    # label back then, only a new invitation by the owner.
    left = "left"


# The states of a share that is over.
OVER = (LabelShareStatus.ended, LabelShareStatus.left)


class LabelShare(TimestampedModel, table=True):
    __tablename__ = "label_share"
    label_id: uuid.UUID = Field(
        foreign_key="label.id", primary_key=True, ondelete="CASCADE"
    )
    user_id: uuid.UUID = Field(foreign_key="user.id", primary_key=True)
    permission: SharePermission = Field(
        sa_type=String,
        description="Level on the cards in the label. With 'edit' the recipient may also put own cards into the label.",
    )
    status: LabelShareStatus = Field(sa_type=String)
    via_group: Optional[str] = Field(
        default=None,
        sa_type=String,
        description="NULL for an individual share, which wins over a group share. Otherwise the group the share comes from.",
    )
    sort_order: Optional[int] = Field(
        default=None,
        description="Position of the label in the recipient's own list.",
    )


class LabelGroupShare(TimestampedModel, table=True):
    __tablename__ = "label_group_share"
    label_id: uuid.UUID = Field(
        foreign_key="label.id", primary_key=True, ondelete="CASCADE"
    )
    group: str = Field(primary_key=True, sa_type=String)
    permission: SharePermission = Field(sa_type=String)
    created_by: uuid.UUID = Field(foreign_key="user.id")
