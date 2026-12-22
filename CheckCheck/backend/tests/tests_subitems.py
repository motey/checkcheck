"""Integration tests for subitems (issue #48): one level of indentation in a card's
flat item list, where a subitem belongs to the nearest level 0 item above it.

Cards are written as an outline: ``"A"`` is an item, ``"-a"`` a subitem, and a
trailing ``*`` marks it as checked.
"""

from typing import Dict, List, Optional

from utils import authorize_for_access_token, create_test_user, req


def _card(*outline: str, separated: bool = True) -> tuple[str, Dict[str, str]]:
    card = req(
        "api/checklist",
        "post",
        b={"name": "subitems", "checked_items_seperated": separated},
    )
    ids = {}
    for entry in outline:
        text = entry.strip("-*")
        ids[text] = req(
            f"api/checklist/{card['id']}/item",
            "post",
            b={
                "text": text,
                "position": {"indentation": int(entry.startswith("-"))},
                "state": {"checked": entry.endswith("*")},
            },
        )["id"]
    return card["id"], ids


def _outline(cl_id: str) -> List[str]:
    items = req(f"api/checklist/{cl_id}/item", q={"limit": 9999})["items"]
    return [
        "-" * i["position"]["indentation"]
        + i["text"]
        + ("*" if i["state"]["checked"] else "")
        for i in items
    ]


def _cursor() -> int:
    return req("api/changes", q={"since": 0})["next_cursor"]


def _changed_texts(since: int) -> set:
    return {i["text"] for i in req("api/changes", q={"since": since})["items"]}


def _public_token(cl_id: str, permission: str) -> str:
    return req(
        f"api/checklist/{cl_id}/public-links", "post", b={"permission": permission}
    )["token"]


# ── one level only ────────────────────────────────────────────────────────────


def test_indentation_above_one_is_rejected():
    cl_id, ids = _card("A", "B")
    for call in (
        ("item", "post", {"text": "x", "position": {"indentation": 2}}),
        (f"item/{ids['B']}/position", "patch", {"indentation": 2}),
        (
            "items/set-positions",
            "post",
            {"items": [{"id": ids["B"], "indentation": 2}]},
        ),
    ):
        req(f"api/checklist/{cl_id}/{call[0]}", call[1], b=call[2], expected_http_code=422)
    assert _outline(cl_id) == ["A", "B"]


# ── ticking ───────────────────────────────────────────────────────────────────


def test_set_checked_includes_the_subitems():
    cl_id, ids = _card("A", "-a1", "-a2*", "B", "-b1")
    since = _cursor()
    url = f"api/checklist/{cl_id}/items/set-checked"

    res = req(url, "post", b={"item_ids": [ids["A"]], "checked": True})
    assert res["affected"] == 2
    assert res["item_checked_count"] == 3
    assert _outline(cl_id) == ["A*", "-a1*", "-a2*", "B", "-b1"]
    # Reaches offline clients through the delta feed.
    assert _changed_texts(since) == {"A", "a1"}
    # A replay changes nothing.
    assert req(url, "post", b={"item_ids": [ids["A"]], "checked": True})["affected"] == 0

    req(url, "post", b={"item_ids": [ids["A"]], "checked": False})
    assert _outline(cl_id) == ["A", "-a1", "-a2", "B", "-b1"]


def test_set_checked_of_a_subitem_changes_only_that_subitem():
    cl_id, ids = _card("A", "-a1", "-a2")
    req(
        f"api/checklist/{cl_id}/items/set-checked",
        "post",
        b={"item_ids": [ids["a1"]], "checked": True},
    )
    assert _outline(cl_id) == ["A", "-a1*", "-a2"]


def test_bulk_writes_skip_deleted_and_foreign_items():
    cl_id, ids = _card("A", "B")
    other_id, other_ids = _card("X")
    req(f"api/checklist/{cl_id}/item/{ids['A']}", "delete")
    wanted = [ids["A"], other_ids["X"], ids["B"]]
    res = req(
        f"api/checklist/{cl_id}/items/set-checked",
        "post",
        b={"item_ids": wanted, "checked": True},
    )
    assert res["affected"] == 1
    res = req(
        f"api/checklist/{cl_id}/items/set-positions",
        "post",
        b={"items": [{"id": i, "index": 50} for i in wanted]},
    )
    assert res["affected"] == 1
    assert _outline(cl_id) == ["B*"]
    assert _outline(other_id) == ["X"]


# ── positions ─────────────────────────────────────────────────────────────────


def test_set_positions_moves_a_group_and_keeps_omitted_fields():
    cl_id, ids = _card("A", "-a1", "B", "C")
    since = _cursor()
    url = f"api/checklist/{cl_id}/items/set-positions"
    body = {
        "items": [
            {"id": ids["A"], "index": 10.25},
            {"id": ids["a1"], "index": 10.5},
            {"id": ids["C"], "indentation": 1},
        ]
    }
    assert req(url, "post", b=body)["affected"] == 3
    assert _outline(cl_id) == ["B", "-C", "A", "-a1"]
    assert _changed_texts(since) == {"A", "a1", "C"}
    assert req(url, "post", b=body)["affected"] == 0


def test_bulk_writes_need_the_matching_permission():
    cl_id, ids = _card("A", "-a1")
    create_test_user("subitem-checker", "subitem_pw_secure1", "subitem@test.de")
    token = authorize_for_access_token("subitem-checker", "subitem_pw_secure1")
    user_id = req("api/user/me", access_token=token)["id"]
    check = {"item_ids": [ids["A"]], "checked": True}
    move = {"items": [{"id": ids["A"], "index": 9}]}
    base = f"api/checklist/{cl_id}/items"

    def share(permission: str):
        req(f"api/checklist/{cl_id}/shares/{user_id}", "put", b={"permission": permission})

    share("view")
    req(f"{base}/set-checked", "post", b=check, access_token=token, expected_http_code=403)
    share("check")
    req(f"{base}/set-checked", "post", b=check, access_token=token)
    req(f"{base}/set-positions", "post", b=move, access_token=token, expected_http_code=403)
    share("edit")
    req(f"{base}/set-positions", "post", b=move, access_token=token)


# ── deleting ──────────────────────────────────────────────────────────────────


def test_deleting_an_item_outdents_its_subitems():
    cl_id, ids = _card("Z", "A", "-a1", "-a2*", "B", "-b1")
    since = _cursor()
    req(f"api/checklist/{cl_id}/item/{ids['A']}", "delete")
    assert _outline(cl_id) == ["Z", "a1", "a2*", "B", "-b1"]
    assert _changed_texts(since) == {"a1", "a2"}

    req(f"api/checklist/{cl_id}/item/{ids['b1']}", "delete")
    assert _outline(cl_id) == ["Z", "a1", "a2*", "B"]


def test_delete_checked_keeps_open_subitems_as_normal_items():
    cl_id, _ = _card("Z", "A*", "-a1", "-a2*", "B", "-b1*", "-b2")
    req(f"api/checklist/{cl_id}/items/delete-checked", "post")
    assert _outline(cl_id) == ["Z", "a1", "B", "-b2"]


def test_remove_duplicates_outdents_subitems_of_a_removed_item():
    cl_id, _ = _card("Bag", "-soap", "Other", "Bag", "-towel")
    req(f"api/checklist/{cl_id}/items/remove-duplicates", "post")
    assert _outline(cl_id) == ["Bag", "-soap", "Other", "towel"]


# ── other features ────────────────────────────────────────────────────────────


def test_sort_by_name_sorts_groups_and_their_subitems():
    # The first item counts as level 0 whatever is stored for it.
    cl_id, _ = _card("-Zoo", "-z2", "-z1", "Bag", "-soap", "-comb", "Apple")
    url = f"api/checklist/{cl_id}/items/sort-by-name"
    req(url, "post")
    assert _outline(cl_id) == ["Apple", "Bag", "-comb", "-soap", "Zoo", "-z1", "-z2"]
    assert req(url, "post")["affected"] == 0


def test_move_checked_keeps_groups_and_outdents_separated_subitems():
    cl_id, _ = _card("Z", "A*", "-a1*", "-a2", "B", "-b1*", "-b2")
    done = req(f"api/checklist/{cl_id}/items/move-checked", "post")
    assert _outline(done["id"]) == ["A*", "-a1*", "b1*"]
    assert _outline(cl_id) == ["Z", "a2", "B", "-b2"]


def _preview(cl_id: str, limit: int, checked: Optional[bool] = None) -> List[str]:
    q = {"checklist_ids": cl_id, "limit_per_checklist": limit}
    if checked is not None:
        q["checked"] = checked
    items = req("api/item", q=q)[cl_id]["items"]
    items.sort(key=lambda i: i["position"]["index"])
    return [i["text"] for i in items]


def test_board_preview_ships_the_item_of_a_separated_subitem():
    cl_id, _ = _card("A", "B*", "-b1", "C*", "D")
    # Window of three open rows, plus the checked item "b1" belongs to.
    assert _preview(cl_id, 3) == ["A", "B", "b1", "D"]
    assert _preview(cl_id, 1) == ["A"]
    # An explicit filter stays exact.
    assert _preview(cl_id, 3, checked=False) == ["A", "b1", "D"]


def test_public_link_ticks_moves_and_deletes_groups():
    cl_id, ids = _card("A", "-a1", "B")
    token = _public_token(cl_id, "edit")
    base = f"api/public/checklist/{token}"
    req(
        f"{base}/items/set-checked",
        "post",
        b={"item_ids": [ids["A"]], "checked": True},
        suppress_auth=True,
    )
    assert _outline(cl_id) == ["A*", "-a1*", "B"]
    req(
        f"{base}/items/set-positions",
        "post",
        b={"items": [{"id": ids["A"], "index": 5}, {"id": ids["a1"], "index": 6}]},
        suppress_auth=True,
    )
    assert _outline(cl_id) == ["B", "A*", "-a1*"]
    req(f"{base}/item/{ids['A']}", "delete", suppress_auth=True)
    assert _outline(cl_id) == ["B", "a1*"]

    check_token = _public_token(cl_id, "check")
    req(
        f"api/public/checklist/{check_token}/items/set-positions",
        "post",
        b={"items": [{"id": ids["B"], "index": 9}]},
        suppress_auth=True,
        expected_http_code=403,
    )
