"""shared labels: label_share, label_group_share and the sources of access to a card

Revision ID: 0022
Revises: 0021
Create Date: 2026-12-23

``label_share`` (label x user) and ``label_group_share`` (label x OIDC group) say who a
label is shared with.

``checklist_collaborator`` stays the one row per card and user, and ``permission`` and
``status`` stay the access that counts. New columns hold where it comes from:

* ``direct_permission``, ``direct_status``: the direct share (individual or group)
* ``label_permission``, ``via_label_id``: the best access through a shared label

Every existing row is a direct share, so its values are copied into ``direct_*``. The
copy is plain SQL and leaves ``server_seq`` alone: nothing changed for a client.

**Idempotency (same trap as 0011 through 0021).** ``create_all`` runs on every boot
before Alembic. It never alters an existing table, but a table it has just created
already has the columns, so each one is only added when it is missing. The two new
tables normally exist already for the same reason.

**Downgrade** ends all access through labels: a card that is not shared directly leaves
the board of the recipient.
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


def _create_share_table(name: str, *columns: sa.Column) -> None:
    if sa.inspect(op.get_bind()).has_table(name):
        return
    op.create_table(
        name,
        sa.Column(
            "label_id",
            sa.Uuid(),
            sa.ForeignKey("label.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        *columns,
        sa.Column("permission", sa.String(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.Column("server_seq", sa.Integer(), nullable=True),
    )
    op.create_index(op.f(f"ix_{name}_server_seq"), name, ["server_seq"])


def upgrade() -> None:
    existing = _columns()
    if not existing:
        # create_all builds the table from the model on the next boot.
        return
    _create_share_table(
        "label_share",
        sa.Column("user_id", sa.Uuid(), sa.ForeignKey("user.id"), primary_key=True),
        sa.Column("status", sa.String(), nullable=False),
        sa.Column("via_group", sa.String(), nullable=True),
        sa.Column("sort_order", sa.Integer(), nullable=True),
    )
    _create_share_table(
        "label_group_share",
        sa.Column("group", sa.String(), primary_key=True),
        sa.Column("created_by", sa.Uuid(), sa.ForeignKey("user.id"), nullable=False),
    )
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
    if "label_permission" in existing:
        op.execute(
            "DELETE FROM checklist_position WHERE EXISTS ("
            f"SELECT 1 FROM {_TABLE} c "
            "WHERE c.checklist_id = checklist_position.checklist_id "
            "AND c.user_id = checklist_position.user_id "
            "AND c.label_permission IS NOT NULL "
            "AND (c.direct_status IS NULL OR c.direct_status <> 'accepted'))"
        )
        op.execute(f"DELETE FROM {_TABLE} WHERE direct_status IS NULL")
        op.execute(
            f"UPDATE {_TABLE} SET permission = direct_permission, "
            "status = direct_status WHERE label_permission IS NOT NULL"
        )
    for name in (
        "via_label_id",
        "label_permission",
        "direct_status",
        "direct_permission",
    ):
        if name in existing:
            op.drop_column(_TABLE, name)
    for name in ("label_group_share", "label_share"):
        if sa.inspect(op.get_bind()).has_table(name):
            op.drop_table(name)
