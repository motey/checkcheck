"""headings in a card: checklist_item.kind and checklist_item.collapsed

Revision ID: 0021
Revises: 0020
Create Date: 2026-12-22

A heading is a checklist item with ``kind = 'heading'``. Everything below it, up to
the next heading, is its section. ``collapsed`` hides the open items of a section and
means nothing on a normal item.

Both columns are NOT NULL with a server default, so every existing row becomes a
normal item. ``server_seq`` stays as it is: nothing changed for a client.

**Idempotency (same trap as 0011 through 0020).** ``create_all`` runs on every boot
before Alembic. It never alters an existing table, but a table it has just created
already has the columns, so each one is only added when it is missing.
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0021"
down_revision: Union[str, None] = "0020"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_TABLE = "checklist_item"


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
    if "kind" not in existing:
        op.add_column(
            _TABLE,
            sa.Column("kind", sa.String(), nullable=False, server_default="item"),
        )
    if "collapsed" not in existing:
        op.add_column(
            _TABLE,
            sa.Column(
                "collapsed", sa.Boolean(), nullable=False, server_default=sa.false()
            ),
        )


def downgrade() -> None:
    for name in ("collapsed", "kind"):
        if name in _columns():
            op.drop_column(_TABLE, name)
