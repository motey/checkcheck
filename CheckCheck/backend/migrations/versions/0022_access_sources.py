"""sources of access: direct share and shared label on checklist_collaborator

Revision ID: 0022
Revises: 0021
Create Date: 2026-12-23

``checklist_collaborator`` stays the one row per card and user, and ``permission`` and
``status`` stay the access that counts. New columns hold where it comes from:

* ``direct_permission``, ``direct_status``: the direct share (individual or group)
* ``label_permission``, ``via_label_id``: the best access through a shared label

Every existing row is a direct share, so its values are copied into ``direct_*``. The
copy is plain SQL and leaves ``server_seq`` alone: nothing changed for a client.

**Idempotency (same trap as 0011 through 0021).** ``create_all`` runs on every boot
before Alembic. It never alters an existing table, but a table it has just created
already has the columns, so each one is only added when it is missing.
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0022"
down_revision: Union[str, None] = "0021"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_TABLE = "checklist_collaborator"


def _columns() -> set:
    insp = sa.inspect(op.get_bind())
    if not insp.has_table(_TABLE):
        return set()
    return {column["name"] for column in insp.get_columns(_TABLE)}


def upgrade() -> None:
    existing = _columns()
    if not existing:
        # create_all builds the table from the model on the next boot.
        return
    for name in ("direct_permission", "direct_status", "label_permission"):
        if name not in existing:
            op.add_column(_TABLE, sa.Column(name, sa.String(), nullable=True))
    if "via_label_id" not in existing:
        op.add_column(
            _TABLE,
            sa.Column("via_label_id", sa.Uuid(), sa.ForeignKey("label.id"), nullable=True),
            # SQLite cannot add a constraint to an existing table afterwards.
            inline_references=True,
        )
    # A row without any source can only be one from before this revision.
    op.execute(
        f"UPDATE {_TABLE} SET direct_permission = permission, direct_status = status "
        "WHERE direct_status IS NULL AND label_permission IS NULL"
    )


def downgrade() -> None:
    existing = _columns()
    for name in (
        "via_label_id",
        "label_permission",
        "direct_status",
        "direct_permission",
    ):
        if name in existing:
            op.drop_column(_TABLE, name)
