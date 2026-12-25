"""Headings and sections inside a card (issue #45).

Cards are written as an outline, see ``item_tree_cases.json``: ``#H`` is a heading,
``#H<`` a collapsed one, ``-a`` a subitem, a trailing ``*`` marks a checked item.
"""

import asyncio
import importlib.util
import json
import os
import pathlib
from types import SimpleNamespace
from typing import Dict, List, Optional

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy.ext.asyncio import create_async_engine

from utils import authorize_for_access_token, create_test_user, req

CASES = json.loads(
    (pathlib.Path(__file__).parent / "item_tree_cases.json").read_text()
)


def _parse(entry: str) -> dict:
    return {
        "text": entry.strip("#-*<"),
        "kind": "heading" if entry.startswith("#") else "item",
        "collapsed": entry.endswith("<"),
        "indentation": int(entry.startswith("-")),
        "checked": entry.endswith("*"),
    }


def _card(outline: str, separated: bool = True) -> tuple[str, Dict[str, str]]:
    card = req(
        "api/checklist",
        "post",
        b={"name": "headings", "checked_items_seperated": separated},
    )
    ids = {}
    for entry in outline.split():
        item = _parse(entry)
        ids[item["text"]] = req(
            f"api/checklist/{card['id']}/item",
            "post",
            b={
                "text": item["text"],
                "kind": item["kind"],
                "collapsed": item["collapsed"],
                "position": {"indentation": item["indentation"]},
                "state": {"checked": item["checked"]},
            },
        )["id"]
    return card["id"], ids


def _format(items: List[dict]) -> str:
    return " ".join(
        ("#" if i["kind"] == "heading" else "-" * i["position"]["indentation"])
        + i["text"]
        + ("*" if i["state"]["checked"] else "")
        + ("<" if i["collapsed"] else "")
        for i in sorted(items, key=lambda i: i["position"]["index"])
    )


def _outline(cl_id: str) -> str:
    return _format(req(f"api/checklist/{cl_id}/item", q={"limit": 9999})["items"])


def _bulk(cl_id: str, op: str, body: Optional[dict] = None, **kwargs):
    return req(f"api/checklist/{cl_id}/items/{op}", "post", b=body, **kwargs)


def _cursor() -> int:
    return req("api/changes", q={"since": 0})["next_cursor"]


def _changed_texts(since: int) -> set:
    return {i["text"] for i in req("api/changes", q={"since": since})["items"]}


def _public_base(cl_id: str, permission: str) -> str:
    link = req(
        f"api/checklist/{cl_id}/public-links", "post", b={"permission": permission}
    )
    return f"api/public/checklist/{link['token']}"


# ── the rules, shared with the frontend ───────────────────────────────────────


@pytest.mark.parametrize("case", CASES["resolve"], ids=lambda c: c["card"])
def test_levels_and_sections(case):
    from checkcheckserver.item_tree import ItemTree

    items = []
    for index, entry in enumerate(case["card"].split()):
        item = _parse(entry)
        items.append(
            SimpleNamespace(
                id=item["text"],
                kind=item["kind"],
                collapsed=item["collapsed"],
                position=SimpleNamespace(index=index, indentation=item["indentation"]),
                state=SimpleNamespace(checked=item["checked"]),
            )
        )
    tree = ItemTree(reversed(items))
    assert " ".join(str(tree.level(i.id)) for i in items) == case["levels"]
    headings = [tree.heading[i.id] for i in items]
    assert " ".join(h.id if h else "." for h in headings) == case["headings"]


@pytest.mark.parametrize("case", CASES["remove"], ids=lambda c: c["card"])
def test_removing_rows_keeps_the_levels_of_the_others(case):
    cl_id, ids = _card(case["card"])
    removed = case["remove"].split()
    if len(removed) == 1:
        req(f"api/checklist/{cl_id}/item/{ids[removed[0]]}", "delete")
    else:
        for name in removed[1:]:
            req(f"api/checklist/{cl_id}/item/{ids[name]}", "delete")
        req(f"api/checklist/{cl_id}/item/{ids[removed[0]]}", "delete")
    assert _outline(cl_id) == case["after"]


@pytest.mark.parametrize("case", CASES["kind"], ids=lambda c: c["card"])
def test_converting(case):
    cl_id, ids = _card(case["card"])
    entry = next(e for e in case["card"].split() if _parse(e)["text"] == case["convert"])
    kind = "item" if entry.startswith("#") else "heading"
    body = {"item_id": ids[case["convert"]], "kind": kind}
    assert _bulk(cl_id, "set-kind", body)["affected"] == 1
    assert _outline(cl_id) == case["after"]
    # A replay changes nothing.
    since = _cursor()
    assert _bulk(cl_id, "set-kind", body)["affected"] == 0
    assert _changed_texts(since) == set()


@pytest.mark.parametrize("op", ["sort", "duplicates"])
def test_sort_and_duplicates(op):
    url = {"sort": "sort-by-name", "duplicates": "remove-duplicates"}[op]
    for case in CASES[op]:
        cl_id, _ = _card(case["card"])
        _bulk(cl_id, url)
        assert _outline(cl_id) == case["after"]
        assert _bulk(cl_id, url)["affected"] == 0


# ── headings as rows ──────────────────────────────────────────────────────────


def test_a_heading_is_stored_plain_and_not_counted():
    cl_id, ids = _card("A*")
    heading = req(
        f"api/checklist/{cl_id}/item",
        "post",
        b={
            "text": "H",
            "kind": "heading",
            "position": {"indentation": 1},
            "state": {"checked": True},
        },
    )
    assert heading["kind"] == "heading"
    assert heading["position"]["indentation"] == 0
    assert heading["state"]["checked"] is False
    page = req(f"api/checklist/{cl_id}/item")
    # The page lists every row; the item counts leave headings out.
    assert page["total_count"] == 2
    counts = _bulk(cl_id, "check-all")
    assert (counts["item_count"], counts["item_checked_count"]) == (1, 1)
    req(
        f"api/checklist/{cl_id}/item",
        "post",
        b={"text": "x", "kind": "title"},
        expected_http_code=422,
    )


def test_ticking_a_heading_does_nothing():
    cl_id, ids = _card("#H a")
    state = req(
        f"api/checklist/{cl_id}/item/{ids['H']}/state", "patch", b={"checked": True}
    )
    assert state["checked"] is False
    body = {"item_ids": [ids["H"]], "checked": True}
    assert _bulk(cl_id, "set-checked", body)["affected"] == 0
    assert _outline(cl_id) == "#H a"


def test_convert_reaches_the_delta_feed_with_all_changed_rows():
    cl_id, ids = _card("A B* -b C")
    since = _cursor()
    _bulk(cl_id, "set-kind", {"item_id": ids["B"], "kind": "heading", "text": "New"})
    assert _outline(cl_id) == "A #New b C"
    assert _changed_texts(since) == {"New", "b"}


def test_convert_skips_deleted_and_foreign_items():
    cl_id, ids = _card("A B")
    _, other = _card("X")
    req(f"api/checklist/{cl_id}/item/{ids['A']}", "delete")
    for item_id in (ids["A"], other["X"]):
        body = {"item_id": item_id, "kind": "heading"}
        assert _bulk(cl_id, "set-kind", body)["affected"] == 0


# ── bulk actions ──────────────────────────────────────────────────────────────


def test_section_bulk_actions_touch_only_their_section():
    cl_id, ids = _card("a* #H b -c* #I d*")
    section = {"section_id": ids["H"]}
    since = _cursor()
    assert _bulk(cl_id, "check-all", section)["affected"] == 1
    assert _outline(cl_id) == "a* #H b* -c* #I d*"
    assert _changed_texts(since) == {"b"}
    assert _bulk(cl_id, "uncheck-all", section)["affected"] == 2
    assert _outline(cl_id) == "a* #H b -c #I d*"
    _bulk(cl_id, "set-checked", {"item_ids": [ids["b"]], "checked": True})
    assert _bulk(cl_id, "delete-checked", section)["affected"] == 2
    assert _outline(cl_id) == "a* #H #I d*"


def test_card_bulk_actions_ignore_headings():
    cl_id, _ = _card("a #H b")
    assert _bulk(cl_id, "check-all")["affected"] == 2
    assert _outline(cl_id) == "a* #H b*"
    assert _bulk(cl_id, "delete-checked")["affected"] == 2
    assert _outline(cl_id) == "#H"


def test_delete_section():
    cl_id, ids = _card("a #H b -c* #I -d")
    since = _cursor()
    section = {"section_id": ids["H"]}
    assert _bulk(cl_id, "delete-section", section)["affected"] == 3
    assert _outline(cl_id) == "a #I -d"
    tombstones = set(req("api/changes", q={"since": since})["item_tombstones"])
    assert tombstones == {ids["H"], ids["b"], ids["c"]}
    assert _bulk(cl_id, "delete-section", section)["affected"] == 0


@pytest.mark.parametrize(
    "op", ["check-all", "uncheck-all", "delete-checked", "delete-section"]
)
def test_a_missing_section_never_falls_back_to_the_whole_card(op):
    cl_id, ids = _card("a* b #H c* d")
    # A normal item is no section, and neither is a heading that is gone.
    assert _bulk(cl_id, op, {"section_id": ids["b"]})["affected"] == 0
    req(f"api/checklist/{cl_id}/item/{ids['H']}", "delete")
    assert _bulk(cl_id, op, {"section_id": ids["H"]})["affected"] == 0
    assert _outline(cl_id) == "a* b c* d"
    _bulk(cl_id, op, {"section": ids["H"]}, expected_http_code=422)


# ── permissions and public links ──────────────────────────────────────────────


def test_permissions():
    cl_id, ids = _card("#H a")
    create_test_user("heading-user", "heading_pw_secure1", "heading@test.de")
    token = authorize_for_access_token("heading-user", "heading_pw_secure1")
    user_id = req("api/user/me", access_token=token)["id"]
    section = {"section_id": ids["H"]}
    kind = {"item_id": ids["a"], "kind": "heading"}
    item_url = f"api/checklist/{cl_id}/item/{ids['H']}"

    def share(permission: str):
        req(f"api/checklist/{cl_id}/shares/{user_id}", "put", b={"permission": permission})

    def fold(collapsed: bool, code: int, **extra):
        req(
            item_url,
            "patch",
            b={"collapsed": collapsed, **extra},
            access_token=token,
            expected_http_code=code,
        )

    share("view")
    fold(True, 403)
    share("check")
    fold(True, 200)
    assert _outline(cl_id) == "#H< a"
    fold(False, 403, text="renamed")
    assert _outline(cl_id) == "#H< a"
    _bulk(cl_id, "check-all", section, access_token=token)
    for op, body in (
        ("set-kind", kind),
        ("delete-section", section),
        ("delete-checked", section),
    ):
        _bulk(cl_id, op, body, access_token=token, expected_http_code=403)
    share("edit")
    _bulk(cl_id, "set-kind", kind, access_token=token)
    assert _outline(cl_id) == "#H< #a"


def test_public_links():
    cl_id, ids = _card("x* #H a b")
    section = {"section_id": ids["H"]}

    def call(base: str, path: str, method: str, body: Optional[dict], code: int = 200):
        req(f"{base}/{path}", method, b=body, suppress_auth=True, expected_http_code=code)

    view, check, edit = (_public_base(cl_id, p) for p in ("view", "check", "edit"))
    fold = (f"item/{ids['H']}", "patch", {"collapsed": True})
    call(view, *fold, 403)
    call(check, *fold)
    call(check, f"item/{ids['H']}", "patch", {"text": "no"}, 403)
    assert _outline(cl_id) == "x* #H< a b"

    call(view, "items/check-all", "post", section, 403)
    call(check, "items/check-all", "post", section)
    assert _outline(cl_id) == "x* #H< a* b*"
    call(check, "items/uncheck-all", "post", section)
    assert _outline(cl_id) == "x* #H< a b"
    # A link can only do this per section, never for the whole card.
    for op in ("check-all", "uncheck-all", "delete-checked", "delete-section"):
        call(edit, f"items/{op}", "post", None, 422)

    call(check, "items/set-kind", "post", {"item_id": ids["b"], "kind": "heading"}, 403)
    call(edit, "items/set-kind", "post", {"item_id": ids["b"], "kind": "heading"})
    call(edit, f"item/{ids['a']}/state", "patch", {"checked": True})
    call(edit, f"item/{ids['b']}/state", "patch", {"checked": True})
    assert _outline(cl_id) == "x* #H< a* #b"
    call(check, "items/delete-checked", "post", section, 403)
    call(edit, "items/delete-checked", "post", section)
    call(check, "items/delete-section", "post", section, 403)
    call(edit, "items/delete-section", "post", section)
    assert _outline(cl_id) == "x* #b"
    call(edit, "item", "post", {"text": "New", "kind": "heading"})
    assert _outline(cl_id) == "x* #b #New"


# ── copies ────────────────────────────────────────────────────────────────────


def test_duplicate_copies_headings():
    cl_id, _ = _card("a* #H< b -c*")
    copy = req(f"api/checklist/{cl_id}/duplicate", "post")
    assert _outline(copy["id"]) == "a #H< b -c"


def test_move_checked_brings_the_headings_of_the_affected_sections():
    cl_id, ids = _card("a* #H< b* -c #I d #J -e* f")
    copy_id = "7d0c2a54-1111-4c1e-9a53-0d0b8c5f1a45"
    done = _bulk(cl_id, "move-checked", {"item_ids": {ids["H"]: copy_id}})
    assert _outline(done["id"]) == "a* #H b* #J e*"
    items = req(f"api/checklist/{done['id']}/item")["items"]
    assert copy_id in {i["id"] for i in items}
    assert _outline(cl_id) == "#H< c #I d #J f"


# ── board preview ─────────────────────────────────────────────────────────────


def _preview(cl_id: str, limit: int, **q) -> dict:
    return req("api/item", q={"checklist_ids": cl_id, "limit_per_checklist": limit, **q})[
        cl_id
    ]


def test_preview_counts_per_section():
    cl_id, ids = _card("a #H b c* d #I")
    preview = _preview(cl_id, 1)
    assert _format(preview["items"]) == "a"
    assert preview["item_count"] == 4
    assert preview["item_checked_count"] == 1
    assert preview["item_unchecked_count"] == 3
    assert preview["sections"] == {
        ids["H"]: {"item_count": 3, "item_checked_count": 1},
        ids["I"]: {"item_count": 0, "item_checked_count": 0},
    }


def test_preview_leaves_the_room_of_a_collapsed_section_to_the_others():
    cl_id, _ = _card("#H< a b c d* #I e f")
    assert _format(_preview(cl_id, 4)["items"]) == "#H< #I e f"
    # Then its checked items (they stay visible), then what is folded away.
    assert _format(_preview(cl_id, 5)["items"]) == "#H< d* #I e f"
    assert _format(_preview(cl_id, 6)["items"]) == "#H< a d* #I e f"
    cl_id, _ = _card("#H< a* b #I c", separated=False)
    assert _format(_preview(cl_id, 3)["items"]) == "#H< #I c"


def test_preview_ships_the_heading_and_item_a_row_belongs_to():
    cl_id, _ = _card("a #H -b* -c #I d")
    # "b" is first in its section, so it is the item "c" belongs to.
    assert _format(_preview(cl_id, 3)["items"]) == "a #H -b* -c"
    cl_id, _ = _card("a* #H b*")
    assert _format(_preview(cl_id, 3)["items"]) == "a* #H b*"
    assert _format(_preview(cl_id, 3, checked=True)["items"]) == "a* b*"


def test_a_card_with_only_headings_has_a_preview():
    cl_id, _ = _card("#H")
    preview = _preview(cl_id, 5)
    assert _format(preview["items"]) == "#H"
    assert preview["item_count"] == 0


def test_search_finds_headings():
    cl_id, _ = _card("a #Zwetschgenkuchen")
    found = req("api/checklist", q={"search": "zwetschgenk"})["items"]
    assert [c["id"] for c in found] == [cl_id]


# ── migration 0021 ────────────────────────────────────────────────────────────


def test_migration_fills_existing_rows():
    """Runs on the database of this test run (SQLite or Postgres), on a table as an
    older version left it, with a row in it."""
    path = pathlib.Path(__file__).parent.parent / "migrations/versions/0021_item_headings.py"
    spec = importlib.util.spec_from_file_location("migration_0021", path)
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    url = os.environ["SQL_DATABASE_URL"]
    postgres = url.startswith("postgres")

    def columns(conn):
        return {c["name"]: c for c in sa.inspect(conn).get_columns("checklist_item")}

    def run(conn):
        migration.op = Operations(MigrationContext.configure(conn))
        if postgres:
            # A schema of its own, so the real table is out of sight.
            conn.execute(sa.text("CREATE SCHEMA migration_0021"))
            conn.execute(sa.text("SET LOCAL search_path TO migration_0021"))
        migration.upgrade()  # no table yet: nothing to do
        conn.execute(
            sa.text("CREATE TABLE checklist_item (id INTEGER PRIMARY KEY, text VARCHAR)")
        )
        conn.execute(sa.text("INSERT INTO checklist_item (id, text) VALUES (1, 'old')"))
        migration.upgrade()
        migration.upgrade()  # a table that already has the columns
        row = conn.execute(
            sa.text("SELECT text, kind, collapsed FROM checklist_item")
        ).one()
        assert (row.text, row.kind, bool(row.collapsed)) == ("old", "item", False)
        found = columns(conn)
        assert not found["kind"]["nullable"] and not found["collapsed"]["nullable"]
        migration.downgrade()
        assert set(columns(conn)) == {"id", "text"}

    async def main():
        engine = create_async_engine(url if postgres else "sqlite+aiosqlite://")
        async with engine.connect() as conn:
            await conn.run_sync(run)
            await conn.rollback()
        await engine.dispose()

    asyncio.run(main())
