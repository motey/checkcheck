"""Access to a card from two sources: a direct share and a shared label (issue #50).

``checklist_collaborator`` keeps both sources in one row, ``permission`` and ``status``
are the combined result. These tests look at that row alone: they write the label part
into the database themselves, without a real label share behind it (that is what
tests_sharing_labels.py is for), and drive everything else through the API.

Runs in the default suite and in the invite-flow pass (see tests_sharing_invites.py).
"""

import asyncio
import importlib.util
import os
import pathlib
import uuid

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy.ext.asyncio import create_async_engine

from checkcheckserver.model.checklist_collaborator import (
    CheckListCollaborator,
    SharePermission,
    ShareStatus,
)
from utils import authorize_for_access_token, create_test_user, req, server_config

requires_invite_on = pytest.mark.skipif(
    not server_config.SHARING_REQUIRE_INVITE_ACCEPT, reason="runs in the invite pass"
)
requires_invite_off = pytest.mark.skipif(
    server_config.SHARING_REQUIRE_INVITE_ACCEPT, reason="runs in the default suite"
)


# ── helpers ───────────────────────────────────────────────────────────────────


def _run(body):
    """Run *body* with a fresh session against the test database."""
    import checkcheckserver.model._tables  # noqa: F401  (registers every table)
    from checkcheckserver.db._engine import db_engine
    from checkcheckserver.db._session import get_async_session_context

    async def _main():
        try:
            async with get_async_session_context() as session:
                return await body(session)
        finally:
            await db_engine.dispose()

    return asyncio.run(_main())


class Share:
    """A card of the admin and one other user."""

    def __init__(self):
        name = f"sources-{uuid.uuid4().hex[:10]}"
        create_test_user(name, f"{name}_pw_secure1", f"{name}@test.de")
        self.token = authorize_for_access_token(name, f"{name}_pw_secure1")
        self.user_id = req("api/user/me", access_token=self.token)["id"]
        card = req("api/checklist", "post", b={"name": name, "color_id": "yellow"})
        self.cl_id = card["id"]
        self.owner_id = card["owner_id"]
        self.label_id = req("api/label", "post", b={"display_name": name[:20]})["id"]
        self.path = f"api/checklist/{self.cl_id}"

    def share(self, permission: str) -> dict:
        return req(
            f"{self.path}/shares/{self.user_id}", "put", b={"permission": permission}
        )

    def revoke(self, status: int = 204, **kw):
        req(f"{self.path}/shares/{self.user_id}", "delete", expected_http_code=status, **kw)

    def answer(self, answer: str, status: int, **kw):
        return req(
            f"{self.path}/invites/{answer}",
            "post",
            access_token=self.token,
            expected_http_code=status,
            **kw,
        )

    def add_label(self, permission: str):
        from checkcheckserver.api.share_ops import ensure_position
        from checkcheckserver.db.checklist_position import CheckListPositionCRUD

        ids = {"checklist_id": uuid.UUID(self.cl_id), "user_id": uuid.UUID(self.user_id)}

        async def body(session):
            row = await session.get(
                CheckListCollaborator, (ids["checklist_id"], ids["user_id"])
            ) or CheckListCollaborator(**ids)
            row.label_permission = SharePermission(permission)
            row.via_label_id = uuid.UUID(self.label_id)
            assert row.combine_sources()
            session.add(row)
            await session.commit()
            await ensure_position(
                **ids, checklist_position_crud=CheckListPositionCRUD(session)
            )

        _run(body)

    def remove_label(self):
        from checkcheckserver.api.share_ops import remove_user_access
        from checkcheckserver.db.checklist_collaborator import CheckListCollaboratorCRUD
        from checkcheckserver.db.checklist_position import CheckListPositionCRUD
        from checkcheckserver.db.sync_notification import SyncNotifiationCRUD

        async def body(session):
            await remove_user_access(
                checklist_id=uuid.UUID(self.cl_id),
                user_id=uuid.UUID(self.user_id),
                owner_id=uuid.UUID(self.owner_id),
                checklist_collaborator_crud=CheckListCollaboratorCRUD(session),
                checklist_position_crud=CheckListPositionCRUD(session),
                sync_crud=SyncNotifiationCRUD(session),
                source="label",
            )

        _run(body)

    def set_direct_status(self, status: ShareStatus):
        """An invite, also on a server that does not ask for acceptance."""

        async def body(session):
            row = await session.get(
                CheckListCollaborator, (uuid.UUID(self.cl_id), uuid.UUID(self.user_id))
            )
            row.direct_status = status
            assert row.combine_sources()
            session.add(row)
            await session.commit()

        _run(body)

    def level(self) -> "str | None":
        """The level the user has on their board. None if the card is not there."""
        cards = req("api/checklist", access_token=self.token)["items"]
        level = next((c["my_permission"] for c in cards if c["id"] == self.cl_id), None)
        # The board and the card itself must always agree.
        req(
            self.path,
            access_token=self.token,
            expected_http_code=200 if level else 403,
        )
        return level

    def row(self) -> "tuple | None":
        """(permission, status, direct_permission, direct_status, label_permission)"""

        async def body(session):
            row = await session.get(
                CheckListCollaborator, (uuid.UUID(self.cl_id), uuid.UUID(self.user_id))
            )
            return row and (
                row.permission,
                row.status,
                row.direct_permission,
                row.direct_status,
                row.label_permission,
            )

        return _run(body)

    def invites(self) -> list:
        return [
            i["permission"]
            for i in req("api/user/me/invites", access_token=self.token)
            if i["checklist_id"] == self.cl_id
        ]

    def cursor(self) -> int:
        return req("api/changes", access_token=self.token)["next_cursor"]

    def changes(self, since: int) -> dict:
        return req(
            "api/changes",
            q={"since": since, "known": self.cl_id},
            access_token=self.token,
        )


# ── the combining function ────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "direct, label, expected",
    [
        (("view", "accepted"), None, ("view", "accepted")),
        (None, "check", ("check", "accepted")),
        (("view", "accepted"), "edit", ("edit", "accepted")),
        (("edit", "accepted"), "check", ("edit", "accepted")),
        (("edit", "pending"), "view", ("view", "accepted")),
        (("edit", "declined"), "view", ("view", "accepted")),
        (("edit", "pending"), None, ("edit", "pending")),
        (("check", "declined"), None, ("check", "declined")),
        (None, None, None),
    ],
)
def test_combine_sources(direct, label, expected):
    row = CheckListCollaborator(checklist_id=uuid.uuid4(), user_id=uuid.uuid4())
    if direct:
        row.direct_permission, row.direct_status = direct
    row.label_permission = label
    assert row.combine_sources() is (expected is not None)
    if expected:
        assert (row.permission, row.status) == expected


# ── direct share and label together ───────────────────────────────────────────


@requires_invite_off
@pytest.mark.parametrize("label_first", [True, False])
@pytest.mark.parametrize("direct, label", [("view", "edit"), ("edit", "view")])
def test_highest_level_wins_in_any_order(direct, label, label_first):
    s = Share()
    steps = [(lambda: s.share(direct), direct), (lambda: s.add_label(label), label)]
    if label_first:
        steps.reverse()
    steps[0][0]()
    assert s.level() == steps[0][1]
    steps[1][0]()
    assert s.level() == "edit"


@requires_invite_off
@pytest.mark.parametrize("label_first", [True, False])
def test_revoking_in_any_order(label_first):
    s = Share()
    s.share("edit")
    s.add_label("view")
    cursor = s.cursor()
    if label_first:
        s.remove_label()
        assert s.level() == "edit"
        s.revoke()
    else:
        s.revoke()
        assert s.level() == "view"
        # The card stays, an offline device learns the new level.
        feed = s.changes(cursor)
        assert feed["removed_checklist_ids"] == []
        assert [c["my_permission"] for c in feed["checklists"]] == ["view"]
        s.remove_label()
    assert s.level() is None
    assert s.row() is None
    assert s.changes(cursor)["removed_checklist_ids"] == [s.cl_id]


@requires_invite_off
def test_changing_the_direct_level_keeps_the_label():
    s = Share()
    s.add_label("check")
    s.share("edit")
    assert s.share("view")["permission"] == "check"
    assert s.row() == ("check", "accepted", "view", "accepted", "check")


@requires_invite_off
def test_group_share_next_to_a_label():
    s = Share()
    group = f"group-{s.user_id}"
    req(f"api/user/{s.user_id}", "patch", b={"oidc_groups": [group]})
    path = f"{s.path}/shares/group/{group}"
    s.add_label("check")
    req(path, "put", b={"permission": "edit"})
    assert s.level() == "edit"
    req(path, "put", b={"permission": "view"})
    assert s.row() == ("check", "accepted", "view", "accepted", "check")
    req(path, "delete", expected_http_code=204)
    assert s.row() == ("check", "accepted", None, None, "check")
    assert s.level() == "check"


def test_label_access_alone_cannot_be_ended_on_the_card():
    s = Share()
    s.add_label("edit")
    s.revoke(409)  # by the owner
    s.revoke(409, access_token=s.token)  # leaving
    req(s.path, "delete", access_token=s.token, expected_http_code=409)
    assert s.level() == "edit"


@requires_invite_off
def test_leaving_ends_the_direct_share_only():
    s = Share()
    s.share("edit")
    s.add_label("view")
    req(s.path, "delete", access_token=s.token)
    assert s.level() == "view"
    assert s.row() == ("view", "accepted", None, None, "view")


@pytest.mark.parametrize("label", ["view", "edit"])
def test_join_through_a_public_link_adds_a_direct_share(label):
    s = Share()
    s.add_label(label)
    link = req(f"{s.path}/public-links", "post", b={"permission": "check"})
    joined = req(f"api/public/checklist/{link['token']}/join", "post", access_token=s.token)
    best = "edit" if label == "edit" else "check"
    assert joined["my_permission"] == best
    assert s.row() == (best, "accepted", "check", "accepted", label)
    s.remove_label()
    assert s.level() == "check"


def test_transfer_of_ownership():
    s = Share()
    s.add_label("view")
    req(f"{s.path}/transfer-ownership", "post", b={"new_owner_id": s.user_id})
    assert s.level() == "owner"
    assert s.row() is None  # the owner is no collaborator, whatever the source
    assert req(s.path)["my_permission"] == "edit"


# ── an open invite next to label access ───────────────────────────────────────


@pytest.fixture
def invited() -> Share:
    """Label access at 'view' and an open invite at 'edit'."""
    s = Share()
    s.share("edit")
    s.set_direct_status(ShareStatus.pending)
    s.add_label("view")
    return s


def test_open_invite_survives_label_access(invited):
    assert invited.level() == "view"
    assert invited.invites() == ["edit"]
    invited.remove_label()
    # The row stays as the open invite, the card leaves the board.
    assert invited.row() == ("edit", "pending", "edit", "pending", None)
    assert invited.level() is None
    assert invited.invites() == ["edit"]
    assert invited.answer("accept", 200)["my_permission"] == "edit"
    assert invited.level() == "edit"


def test_losing_the_label_reaches_an_offline_device(invited):
    cursor = invited.cursor()
    invited.remove_label()
    assert invited.changes(cursor)["removed_checklist_ids"] == [invited.cl_id]


def test_accept_next_to_a_label(invited):
    assert invited.answer("accept", 200)["my_permission"] == "edit"
    assert invited.row() == ("edit", "accepted", "edit", "accepted", "view")
    assert invited.invites() == []


def test_decline_next_to_a_label(invited):
    invited.answer("decline", 204)
    assert invited.level() == "view"
    assert invited.invites() == []
    invited.remove_label()
    assert invited.row() == ("edit", "declined", "edit", "declined", None)
    assert invited.level() is None


def test_owner_withdraws_the_invite_but_the_user_cannot_leave(invited):
    invited.revoke(409, access_token=invited.token)
    assert invited.invites() == ["edit"]
    invited.revoke()
    assert invited.invites() == []
    assert invited.level() == "view"


@requires_invite_on
def test_invite_for_a_user_with_label_access():
    s = Share()
    s.add_label("view")
    s.share("edit")
    assert s.row() == ("view", "accepted", "edit", "pending", "view")
    assert s.level() == "view"
    assert s.invites() == ["edit"]


# ── migration 0022 ────────────────────────────────────────────────────────────


def test_migration_fills_existing_rows():
    """Runs on the database of this test run (SQLite or Postgres), on a table as an
    older version left it, with shares in it."""
    path = pathlib.Path(__file__).parent.parent / "migrations/versions/0022_shared_labels.py"
    spec = importlib.util.spec_from_file_location("migration_0022", path)
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    url = os.environ["SQL_DATABASE_URL"]
    postgres = url.startswith("postgres")
    old_rows = [
        (1, "edit", "accepted", None, 11),
        (2, "view", "pending", None, 12),
        (3, "check", "declined", None, 13),
        (4, "check", "accepted", "team", 14),
    ]

    def rows(conn, columns):
        return [
            tuple(row)
            for row in conn.execute(
                sa.text(f"SELECT {columns} FROM checklist_collaborator ORDER BY user_id")
            )
        ]

    def run(conn):
        migration.op = Operations(MigrationContext.configure(conn))
        if postgres:
            # A schema of its own, so the real tables are out of sight.
            conn.execute(sa.text("CREATE SCHEMA migration_0022"))
            conn.execute(sa.text("SET LOCAL search_path TO migration_0022"))
        migration.upgrade()  # no table yet: nothing to do
        uuid_type = "UUID" if postgres else "CHAR(32)"
        conn.execute(sa.text(f"CREATE TABLE label (id {uuid_type} PRIMARY KEY)"))
        conn.execute(sa.text(f'CREATE TABLE "user" (id {uuid_type} PRIMARY KEY)'))
        conn.execute(
            sa.text("CREATE TABLE checklist_position (checklist_id INTEGER, user_id INTEGER)")
        )
        conn.execute(
            sa.text(
                "CREATE TABLE checklist_collaborator (user_id INTEGER PRIMARY KEY, "
                "checklist_id INTEGER DEFAULT 1, "
                "permission VARCHAR NOT NULL, status VARCHAR NOT NULL, "
                "via_group VARCHAR, server_seq INTEGER)"
            )
        )
        for row in old_rows:
            conn.execute(
                sa.text(
                    "INSERT INTO checklist_collaborator "
                    "(user_id, permission, status, via_group, server_seq) "
                    "VALUES (:u, :p, :s, :g, :q)"
                ),
                dict(zip("upsgq", row)),
            )
        migration.upgrade()
        assert rows(conn, "user_id, permission, status, via_group, server_seq") == old_rows
        sources = "direct_permission, direct_status, label_permission, via_label_id"
        copied = [(p, s, None, None) for _, p, s, _, _ in old_rows]
        assert rows(conn, sources) == copied
        foreign_key = sa.inspect(conn).get_foreign_keys("checklist_collaborator")
        assert [fk["referred_table"] for fk in foreign_key] == ["label"]

        # A second run changes nothing, also not on a row with label access only.
        conn.execute(
            sa.text(
                "INSERT INTO checklist_collaborator "
                "(user_id, permission, status, label_permission) "
                "VALUES (5, 'view', 'accepted', 'view')"
            )
        )
        migration.upgrade()
        assert rows(conn, sources) == copied + [(None, None, "view", None)]

        for name in ("label_share", "label_group_share"):
            assert sa.inspect(conn).has_table(name)

        # The downgrade ends label access: next to an open invite (2), next to a share
        # (4) and on its own (5).
        conn.execute(
            sa.text(
                "UPDATE checklist_collaborator SET permission = 'edit', "
                "status = 'accepted', label_permission = 'edit' WHERE user_id IN (2, 4)"
            )
        )
        for user_id in (1, 2, 4, 5):
            conn.execute(
                sa.text(f"INSERT INTO checklist_position VALUES (1, {user_id})")
            )
        migration.downgrade()
        assert rows(conn, "user_id, permission, status, via_group, server_seq") == old_rows
        left = conn.execute(sa.text("SELECT user_id FROM checklist_position ORDER BY 1"))
        assert left.scalars().all() == [1, 4]
        assert {t for t in sa.inspect(conn).get_table_names()} == {
            "checklist_collaborator",
            "checklist_position",
            "label",
            "user",
        }

    async def main():
        engine = create_async_engine(url if postgres else "sqlite+aiosqlite://")
        async with engine.connect() as conn:
            await conn.run_sync(run)
            await conn.rollback()
        await engine.dispose()

    asyncio.run(main())
