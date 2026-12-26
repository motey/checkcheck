"""Pictures on a card.

The table only holds what is known about a picture, the files are in
``checkcheckserver/images/storage.py``. A picture never changes its content, only its
place on the card (``index``).
"""

import uuid
from typing import Optional

from sqlmodel import Field

from checkcheckserver.model._base_model import (
    BaseTable,
    SoftDeleteMixin,
    TimestampedModel,
)


class CheckListImageRead(BaseTable):
    id: uuid.UUID
    mime_type: str = Field(description="Type of the full image. Previews are WebP.")
    size: int = Field(description="Size of the full image in bytes.")
    width: int = Field(description="Width of the full image in px.")
    height: int = Field(description="Height of the full image in px.")
    index: float = Field(description="Place on the card, ascending.")


class CheckListImageUpdate(BaseTable):
    index: float = Field(description="New place on the card, ascending.")


class CheckListImage(BaseTable, TimestampedModel, SoftDeleteMixin, table=True):
    __tablename__ = "checklist_image"
    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    checklist_id: uuid.UUID = Field(
        foreign_key="checklist.id", ondelete="CASCADE", index=True
    )
    # Whose quota it counts against: who uploaded it, or who copied the card.
    uploader_id: uuid.UUID = Field(foreign_key="user.id", index=True)
    # Shared by the copies of an image, so it is not unique.
    storage_key: str = Field(index=True)
    mime_type: str
    size: int
    width: int
    height: int
    index: float


class ImageStorageUsage(BaseTable):
    used: int = Field(
        description="Bytes used by the caller's images. An image that was copied along "
        "with a card counts once."
    )
    quota: Optional[int] = Field(description="Bytes the caller may use, null: no limit.")
