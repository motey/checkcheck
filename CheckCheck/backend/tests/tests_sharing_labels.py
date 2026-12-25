"""Sharing a label with users and groups (issue #50): who gets access to which card.

Runs in the default suite and in the invite-flow pass (see tests_sharing_invites.py).
"""

import asyncio
import os
import random
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest

from tests_sharing_sync import _SSECollector
from utils import authorize_for_access_token, create_test_user, req, server_config

INVITE_REQUIRED = server_config.SHARING_REQUIRE_INVITE_ACCEPT
requires_invite_on = pytest.mark.skipif(
    not INVITE_REQUIRED, reason="runs in the invite pass"
)
requires_invite_off = pytest.mark.skipif(
    INVITE_REQUIRED, reason="runs in the default suite"
)


class Device:
    """A device of a user that only knows the delta feed, and only when it pulls."""

    def __init__(self, user: "User"):
        self.user = user
        self.since = 0
        self.cards: dict = {}
        self.labels: dict = {}

    def pull(self) -> dict:
        """Catch up. Returns the feed."""
        feed = self.user.req(
            "api/changes", q={"since": self.since, "known": ",".join(self.cards)}
        )
        self.since = feed["next_cursor"]
        for id_ in feed["removed_checklist_ids"] + feed["checklist_tombstones"]:
            self.cards.pop(id_, None)
        self.cards.update({card["id"]: User._view(card) for card in feed["checklists"]})
        for id_ in feed["label_tombstones"]:
            self.labels.pop(id_, None)
        self.labels.update({label["id"]: label for label in feed["labels"]})
        return feed


class User:
    """A user driving the API, and an offline device."""

    def __init__(self, name: str):
        self.name = f"{name}-{uuid.uuid4().hex[:8]}"
        password = f"{self.name}_pw_secure1"
        create_test_user(self.name, password, f"{self.name}@test.de")
        self.token = authorize_for_access_token(self.name, password)
        self.id = self.req("api/user/me")["id"]
        self.device = Device(self)

    def req(self, path, method="get", status=None, **kw):
        return req(path, method, access_token=self.token, expected_http_code=status, **kw)

    # cards
    def card(self, name="card", labels=()) -> str:
        card = self.req("api/checklist", "post", b={"name": name})["id"]
        for label in labels:
            self.attach(card, label)
        return card

    def attach(self, card, label, status=200):
        return self.req(f"api/checklist/{card}/label/{label}", "put", status)

    def detach(self, card, label, status=200):
        self.req(f"api/checklist/{card}/label/{label}", "delete", status)

    def duplicate(self, card) -> str:
        return self.req(f"api/checklist/{card}/duplicate", "post", b={})["id"]

    def share_card(self, card, user, permission):
        self.req(f"api/checklist/{card}/shares/{user.id}", "put", b={"permission": permission})

    def end_card_share(self, card, user, status=204):
        self.req(f"api/checklist/{card}/shares/{user.id}", "delete", status)

    def transfer(self, card, user):
        self.req(f"api/checklist/{card}/transfer-ownership", "post", b={"new_owner_id": user.id})

    # labels
    def label(self, name="label") -> str:
        return self.req("api/label", "post", b={"display_name": name})["id"]

    def share(self, label, user, permission="view", status=200):
        return self.req(
            f"api/label/{label}/shares/{user.id}", "put", status, b={"permission": permission}
        )

    def end_share(self, label, user, status=204):
        self.req(f"api/label/{label}/shares/{user.id}", "delete", status)

    def share_group(self, label, group, permission="view", status=200):
        return self.req(
            f"api/label/{label}/shares/group/{group}", "put", status, b={"permission": permission}
        )

    def labels(self) -> dict:
        return {label["id"]: label for label in self.req("api/label")}

    # what the user sees
    @staticmethod
    def _view(card) -> tuple:
        chips = [label["id"] for label in card["labels"]]
        assert len(chips) == len(set(chips)), "a label shows twice on a card"
        return card["my_permission"], frozenset(chips)

    def board(self, **filters) -> dict:
        """Per card on the board: the level and the label chips."""
        page = self.req("api/checklist", q={"limit": 200, **filters})
        assert page["total_count"] == len(page["items"])
        return {card["id"]: self._view(card) for card in page["items"]}

    def level(self, card):
        level = self.board().get(card, (None,))[0]
        self.req(f"api/checklist/{card}", status=200 if level else 403)
        return level


@pytest.fixture
def users():
    return User("anna"), User("ben"), User("cleo")


# ── access ────────────────────────────────────────────────────────────────────


@requires_invite_off
def test_recipient_gets_existing_and_later_cards(users):
    anna, ben, cleo = users
    label = anna.label()
    before = anna.card("before", [label])
    unlabelled = anna.card("unlabelled")
    assert anna.share(label, ben, "check")["status"] == "accepted"
    after = anna.card("after", [label])
    assert ben.board() == {
        before: ("check", frozenset({label})),
        after: ("check", frozenset({label})),
    }
    assert anna.level(unlabelled) == "owner"
    assert cleo.board() == {}

    anna.share(label, ben, "edit")
    assert ben.level(before) == "edit"
    anna.detach(before, label)
    assert set(ben.board()) == {after}
    anna.end_share(label, ben)
    assert ben.board() == {}
    assert label not in ben.labels()


@requires_invite_off
def test_recipient_with_edit_adds_own_cards(users):
    anna, ben, cleo = users
    label = anna.label()
    anna.share(label, ben, "edit")
    anna.share(label, cleo, "view")
    card = ben.card("ben's", [label])
    assert anna.level(card) == "edit"  # the owner of the label always gets edit
    assert cleo.level(card) == "view"

    cleos = cleo.card("cleo's")
    cleo.attach(cleos, label, 403)
    assert anna.level(cleos) is None

    # A downgrade keeps the cards in the label. Ben can take them out, not add more.
    anna.share(label, ben, "view")
    assert anna.level(card) == "edit"
    ben.attach(card, label)  # a replay of the old request
    ben.attach(ben.card(), label, 403)
    ben.detach(card, label)
    assert anna.level(card) is None and cleo.level(card) is None

    # Leaving takes the own cards along.
    anna.share(label, ben, "edit")
    ben.attach(card, label)
    ben.end_share(label, ben)
    assert anna.level(card) is None and cleo.level(card) is None
    assert ben.board()[card] == ("owner", frozenset())


@requires_invite_off
def test_private_chips_stay_private(users):
    """Labels the owner put on cards of others before sharing the label."""
    anna, ben, cleo = users
    label = anna.label()
    card = ben.card()
    ben.share_card(card, anna, "view")
    anna.attach(card, label)
    anna.share(label, cleo, "edit")
    assert cleo.board() == {}
    assert anna.board()[card] == ("view", frozenset({label}))
    assert ben.board()[card] == ("owner", frozenset())
    # New ones are refused now, the old one can go.
    other = ben.card()
    ben.share_card(other, anna, "edit")
    anna.attach(other, label, 403)
    anna.detach(card, label)
    anna.attach(card, label, 403)


@requires_invite_off
def test_only_the_card_owner_removes_a_card_from_the_label(users):
    anna, ben, _ = users
    label = anna.label()
    card = anna.card(labels=[label])
    anna.share(label, ben, "edit")
    ben.detach(card, label, 403)
    ben.end_card_share(card, ben, 409)
    anna.end_card_share(card, ben, 409)
    assert ben.level(card) == "edit"


@requires_invite_off
def test_card_in_two_shared_labels(users):
    anna, ben, _ = users
    low, high = anna.label("low"), anna.label("high")
    card = anna.card(labels=[low, high])
    anna.share(low, ben, "view")
    anna.share(high, ben, "edit")
    share = anna.req(f"api/checklist/{card}/shares")[0]
    assert share["permission"] == "edit"
    assert share["via_label"] == {"id": high, "display_name": "high", "permission": "edit"}
    assert share["direct_permission"] is None
    anna.end_share(high, ben)
    assert ben.board()[card] == ("view", frozenset({low}))
    anna.end_share(low, ben)
    assert ben.board() == {}


@requires_invite_off
def test_direct_share_next_to_the_label(users):
    anna, ben, _ = users
    label = anna.label()
    card = anna.card(labels=[label])
    anna.share_card(card, ben, "view")
    anna.share(label, ben, "edit")
    assert ben.level(card) == "edit"
    anna.end_share(label, ben)
    assert ben.board()[card] == ("view", frozenset())
    anna.share(label, ben, "check")
    anna.end_card_share(card, ben)
    assert ben.level(card) == "check"


@requires_invite_off
def test_deleting_the_label_ends_everything(users):
    anna, ben, _ = users
    label = anna.label()
    card = anna.card(labels=[label])
    anna.share(label, ben, "edit")
    bens = ben.card(labels=[label])
    ben.req(f"api/label/{label}", "delete", 403)
    ben.req(f"api/label/{label}", "patch", 403, b={"display_name": "x"})
    anna.req(f"api/label/{label}", "delete", 200)
    anna.req(f"api/label/{label}", "delete", 200)  # a replay
    assert set(ben.board()) == {bens} and set(anna.board()) == {card}
    assert ben.labels().keys().isdisjoint({label})
    anna.share(label, ben, status=410)


# ── transfer and copies ───────────────────────────────────────────────────────


@requires_invite_off
def test_transfer_inside_and_out_of_the_label(users):
    anna, ben, cleo = users
    label, private = anna.label(), anna.label("private")
    card = anna.card(labels=[label, private])
    anna.share(label, ben, "view")
    # To a recipient: the card stays in the label.
    anna.transfer(card, ben)
    assert ben.board()[card] == ("owner", frozenset({label}))
    assert anna.board()[card] == ("edit", frozenset({label, private}))
    # To somebody outside: it leaves the label, the old owner keeps direct edit.
    ben.transfer(card, cleo)
    assert cleo.board()[card] == ("owner", frozenset())
    assert ben.board()[card] == ("edit", frozenset())
    assert anna.board()[card] == ("edit", frozenset({private}))


@requires_invite_off
@pytest.mark.parametrize("permission, stays", [("edit", True), ("check", False)])
def test_copy_stays_in_the_label_if_allowed(users, permission, stays):
    anna, ben, _ = users
    label = anna.label()
    card = anna.card(labels=[label])
    anna.share(label, ben, permission)
    copy = ben.duplicate(card)
    assert ben.board()[copy] == ("owner", frozenset({label} if stays else ()))
    assert anna.level(copy) == ("edit" if stays else None)


@requires_invite_off
def test_copy_of_a_card_with_a_private_chip_is_not_shared(users):
    anna, ben, cleo = users
    label = anna.label()
    card = ben.card()
    ben.share_card(card, anna, "view")
    anna.attach(card, label)
    anna.share(label, cleo, "view")
    copy = anna.duplicate(card)
    assert anna.board()[copy] == ("owner", frozenset())
    assert cleo.board() == {}


# ── labels in the lists ───────────────────────────────────────────────────────


@requires_invite_off
def test_label_list_order_and_counts(users):
    anna, ben, cleo = users
    shared, own = anna.label("shared"), ben.label("own")
    card = anna.card(labels=[shared])
    assert anna.labels()[shared]["is_shared"] is False
    anna.share(shared, ben, "check")
    mine, theirs = anna.labels()[shared], ben.labels()[shared]
    assert (mine["my_permission"], mine["is_shared"], mine["owner_name"]) == ("owner", True, None)
    assert (theirs["my_permission"], theirs["is_shared"]) == ("check", True)
    account = anna.req("api/user/me")
    assert theirs["owner_name"] == (account["display_name"] or anna.name)
    # The order is everybody's own.
    before = mine["sort_order"]
    for order in ([shared, own], [own, shared]):
        assert [l["id"] for l in ben.req("api/label/sort", "put", b=order)][:2] == order
        listed = [id_ for id_ in ben.labels() if id_ in order]
        assert listed == order[::-1]  # listed from the highest sort_order down
    assert anna.labels()[shared]["sort_order"] == before
    # Filter and count follow the chips.
    for user in (anna, ben):
        assert set(user.board(label_id=shared)) == {card}
        assert user.req("api/checklist/counts")["labels"][shared] == 1
    assert cleo.board(label_id=shared) == {}
    assert cleo.labels().keys().isdisjoint({shared})


@requires_invite_off
def test_label_filter_ignores_chips_of_others(users):
    anna, ben, _ = users
    label = ben.label()
    card = anna.card()
    anna.share_card(card, ben, "view")
    ben.attach(card, label)
    assert set(ben.board(label_id=label)) == {card}
    assert anna.board(label_id=label) == {}


@requires_invite_off
def test_cards_name_the_private_chips(users):
    """`private_label_ids`: chips the caller attached to a card of somebody else. The
    same on every route, whether the label is shared or not."""
    anna, ben, cleo = users
    label = anna.label()
    mine, bens = anna.card(labels=[label]), ben.card()
    ben.share_card(bens, anna, "edit")
    anna.attach(bens, label)

    def check(card, private, user=anna):
        path = f"api/checklist/{card}"
        board = {c["id"]: c for c in user.req("api/checklist", q={"limit": 200})["items"]}
        feed = {c["id"]: c for c in user.req("api/changes", q={"since": 0})["checklists"]}
        patched = user.req(path, "patch", b={"text": "x"})
        for answer in (board[card], feed[card], user.req(path), patched):
            assert [l["id"] for l in answer["labels"]] == [label]
            assert answer["private_label_ids"] == private

    check(mine, [])
    check(bens, [label])
    anna.share(label, cleo, "view")
    check(mine, [])
    check(bens, [label])
    # Now the owner of the card puts it into the label.
    anna.share(label, ben, "edit")
    ben.attach(bens, label)
    check(bens, [])
    check(bens, [], ben)


@requires_invite_off
def test_card_answers_only_carry_the_labels_of_the_caller(users):
    anna, ben, _ = users
    card = anna.card(labels=[anna.label()])
    anna.share_card(card, ben, "edit")
    assert ben.req(f"api/checklist/{card}", "patch", b={"text": "x"})["labels"] == []
    ben.attach(card, ben.label())
    replay = anna.req("api/checklist", "post", b={"id": card, "name": "card"})
    assert len(replay["labels"]) == 1 and replay["private_label_ids"] == []


def test_anonymous_visitors_learn_nothing_about_label_owners(users):
    anna, ben, _ = users
    label = anna.label()
    anna.share(label, ben, "edit")
    if INVITE_REQUIRED:
        ben.req(f"api/label/{label}/invites/accept", "post", 200)
    own = ben.label()
    card = ben.card(labels=[label, own])
    link = ben.req(f"api/checklist/{card}/public-links", "post", b={"permission": "edit"})
    url = f"api/public/checklist/{link['token']}"
    for public in (
        req(url, suppress_auth=True),
        req(url, "patch", b={"name": "new"}, suppress_auth=True),
    ):
        assert anna.name not in str(public) and anna.id not in str(public)
        assert [chip["id"] for chip in public["labels"]] == [own]
    # The owner of the card still sees both.
    assert len(ben.req(f"api/checklist/{card}")["labels"]) == 2


# ── who may do what ───────────────────────────────────────────────────────────


@requires_invite_off
def test_permissions_of_the_share_api(users):
    anna, ben, cleo = users
    label = anna.label()
    anna.share(label, anna, status=400)
    req_path = f"api/label/{label}/shares"
    anna.req(f"{req_path}/{uuid.uuid4()}", "put", 404, b={"permission": "view"})
    ben.req(req_path, status=404)
    ben.share(label, cleo, status=404)
    ben.end_share(label, ben, 404)
    anna.share(label, ben, "edit")
    ben.req(req_path, status=403)
    ben.share(label, cleo, status=403)
    ben.end_share(label, cleo, 403)
    cleo.end_share(label, ben, 404)
    cleo.attach(cleo.card(), label, 404)
    assert [(s["user_id"], s["status"]) for s in anna.req(req_path)] == [(ben.id, "accepted")]
    ben.end_share(label, ben)
    assert anna.req(req_path) == []
    ben.req(req_path, status=404)


@requires_invite_off
def test_transfer_does_not_share_a_private_chip(users):
    """The new owner's own chip of a shared label must not put the card into it."""
    anna, ben, cleo = users
    label = anna.label()
    card = ben.card()
    ben.share_card(card, anna, "edit")
    anna.attach(card, label)
    anna.share(label, cleo, "view")
    assert cleo.level(card) is None
    ben.transfer(card, anna)
    assert anna.board()[card] == ("owner", frozenset())
    assert cleo.level(card) is None


@requires_invite_on
def test_transfer_does_not_share_a_private_chip_with_invitees(users):
    anna, ben, cleo = users
    label, own = anna.label(), anna.label()
    card = ben.card()
    ben.share_card(card, anna, "edit")
    anna.req(f"api/checklist/{card}/invites/accept", "post", 200)
    anna.attach(card, label)
    anna.attach(card, own)
    anna.share(label, cleo, "view")
    ben.transfer(card, anna)
    cleo.req(f"api/label/{label}/invites/accept", "post", 200)
    assert cleo.level(card) is None
    # A label nobody else is invited to stays.
    assert anna.board()[card] == ("owner", frozenset({own}))


@requires_invite_off
def test_copy_while_the_share_ends(users, monkeypatch):
    """The share ends after the copy has started: the copy must not get the label."""
    from checkcheckserver.api import checklist_copy
    from checkcheckserver.db.checklist import CheckListCRUD
    from checkcheckserver.db.checklist_item import CheckListItemCRUD
    from checkcheckserver.db.checklist_label import ChecklistLabelCRUD
    from checkcheckserver.db.checklist_position import CheckListPositionCRUD
    from checkcheckserver.model.checklist import CheckListCopyRequest
    from tests_sharing_sources import _run

    anna, ben, cleo = users
    label = anna.label()
    source = anna.card(labels=[label])
    anna.share(label, ben, "edit")
    anna.share(label, cleo, "view")

    is_pinned = checklist_copy._source_is_pinned

    async def end_share_first(*args):
        # The last read before the copy takes the lock.
        await asyncio.to_thread(anna.end_share, label, ben)
        return await is_pinned(*args)

    monkeypatch.setattr(checklist_copy, "_source_is_pinned", end_share_first)

    async def body(session):
        cards = CheckListCRUD(session)
        copy = await checklist_copy.copy_checklist(
            source=await cards.get(id_=uuid.UUID(source)),
            request=CheckListCopyRequest(),
            user_id=uuid.UUID(ben.id),
            name_suffix="(copy)",
            source_items=[],
            keep_checked_state=False,
            checklist_crud=cards,
            checklist_position_crud=CheckListPositionCRUD(session),
            checklist_label_crud=ChecklistLabelCRUD(session),
            checklist_item_crud=CheckListItemCRUD(session),
        )
        return str(copy.id)

    copy = _run(body)
    assert ben.level(copy) == "owner"
    assert anna.level(copy) is None and cleo.level(copy) is None


@requires_invite_off
def test_label_access_while_the_direct_share_ends(users):
    """The label gives access right after the direct share is gone: the card must be on
    the board, not only accessible."""
    from checkcheckserver.api.share_ops import remove_user_access
    from checkcheckserver.db.checklist_collaborator import CheckListCollaboratorCRUD
    from checkcheckserver.db.checklist_position import CheckListPositionCRUD
    from checkcheckserver.db.sync_notification import SyncNotifiationCRUD
    from tests_sharing_sources import _run

    anna, ben, _ = users
    label = anna.label()
    card = anna.card(labels=[label])
    anna.share_card(card, ben, "view")

    async def body(session):
        crud = CheckListCollaboratorCRUD(session)
        remove_source = crud.remove_source

        async def then_share_label(**kwargs):
            remaining = await remove_source(**kwargs)
            await asyncio.to_thread(anna.share, label, ben, "check")
            return remaining

        crud.remove_source = then_share_label
        await remove_user_access(
            checklist_id=uuid.UUID(card),
            user_id=uuid.UUID(ben.id),
            owner_id=uuid.UUID(anna.id),
            checklist_collaborator_crud=crud,
            checklist_position_crud=CheckListPositionCRUD(session),
            sync_crud=SyncNotifiationCRUD(session),
        )

    _run(body)
    assert ben.level(card) == "check"


# ── groups ────────────────────────────────────────────────────────────────────


def _set_groups(user, groups):
    req(f"api/user/{user.id}", "patch", b={"oidc_groups": groups})


def _login_reconcile(user):
    """What a login with changed OIDC groups does."""
    from checkcheckserver.api.label_share_ops import reconcile_user_label_groups
    from checkcheckserver.db.user import UserCRUD
    from tests_sharing_sources import _run

    async def body(session):
        account = await UserCRUD(session).get(uuid.UUID(user.id))
        await reconcile_user_label_groups(session, account)

    _run(body)


@requires_invite_off
def test_group_share(users):
    anna, ben, cleo = users
    group = f"team-{anna.id}"
    _set_groups(ben, [group])
    label = anna.label()
    card = anna.card(labels=[label])
    result = anna.share_group(label, group, "edit")
    assert (result["total_members"], result["added"]) == (1, 1)
    assert ben.level(card) == "edit"
    bens = ben.card(labels=[label])

    # Joining and leaving count from the next login on.
    _set_groups(cleo, [group])
    _login_reconcile(cleo)
    assert cleo.level(card) == "edit" and cleo.level(bens) == "edit"
    _set_groups(ben, [])
    _login_reconcile(ben)
    assert set(ben.board()) == {bens}
    assert set(anna.board()) == {card}  # ben's card left the label

    # An individual share wins and survives the end of the group share.
    anna.share(label, cleo, "check")
    anna.share_group(label, group, "view")
    assert cleo.level(card) == "check"
    path = f"api/label/{label}/shares/group"
    assert [(g["group"], g["permission"]) for g in anna.req(path)] == [(group, "view")]
    anna.req(f"{path}/{group}", "delete", 204)
    assert anna.req(path) == []
    assert cleo.level(card) == "check"


@requires_invite_off
def test_ending_a_group_share_reaches_former_members(users):
    """Also those who left the group and have not logged in since."""
    anna, ben, _ = users
    group = f"team-{anna.id}"
    _set_groups(ben, [group])
    label = anna.label()
    card = anna.card(labels=[label])
    anna.share_group(label, group, "view")
    _set_groups(ben, [])
    assert ben.level(card) == "view"
    anna.req(f"api/label/{label}/shares/group/{group}", "delete", 204)
    assert ben.level(card) is None


@requires_invite_off
def test_who_left_stays_out_of_group_shares(users):
    """Leaving counts until the owner shares the label again."""
    anna, ben, cleo = users
    group, other = f"team-{anna.id}", f"other-{anna.id}"
    _set_groups(ben, [group, other])
    label = anna.label()
    card = anna.card(labels=[label])
    anna.share_group(label, group, "view")
    ben.end_share(label, ben)
    ben.end_share(label, ben, 404)

    _login_reconcile(ben)
    assert ben.level(card) is None
    anna.share_group(label, group, "edit")  # a new level is no invitation
    assert ben.level(card) is None
    anna.end_share(label, ben)  # nothing to end
    _login_reconcile(ben)
    assert ben.level(card) is None
    assert ben.id not in [s["user_id"] for s in anna.req(f"api/label/{label}/shares")]

    anna.share_group(label, other, "check")
    assert ben.level(card) == "edit"  # the highest level of both groups
    ben.end_share(label, ben)
    anna.share(label, ben, "check")
    assert ben.level(card) == "check"


@requires_invite_off
def test_failed_reconcile_does_not_block_the_login(users, monkeypatch):
    from checkcheckserver.api import label_share_ops
    from checkcheckserver.api.routes.routes_auth import _run_login_step
    from checkcheckserver.db.user import UserCRUD
    from tests_sharing_sources import _run

    anna, ben, _ = users
    group = f"team-{anna.id}"
    label = anna.label()
    card = anna.card(labels=[label])
    anna.share_group(label, group, "view")
    _set_groups(ben, [group])

    async def fail(*args, **kwargs):
        raise RuntimeError("database hiccup")

    async def body(session):
        crud = UserCRUD(session)
        user = await crud.get(uuid.UUID(ben.id))
        reconcile = label_share_ops.reconcile_user_label_groups
        with monkeypatch.context() as patch:
            patch.setattr(label_share_ops, "stage_group_access", fail)
            await _run_login_step(crud, user, reconcile(session, user))
        assert str(user.id) == ben.id  # still readable, the login goes on with it
        await _run_login_step(crud, user, reconcile(session, user))

    _run(body)
    assert ben.level(card) == "view"


# ── invites ───────────────────────────────────────────────────────────────────


def _invites(user):
    return [i["label_id"] for i in user.req("api/user/me/label-invites")]


@requires_invite_on
def test_invite_accept_and_decline(users):
    anna, ben, cleo = users
    label = anna.label()
    card = anna.card(labels=[label])
    assert anna.share(label, ben, "edit")["status"] == "pending"
    invite = ben.req("api/user/me/label-invites")[0]
    assert (invite["label_id"], invite["permission"]) == (label, "edit")
    assert invite["inviter_id"] == anna.id
    # Nothing is shared yet.
    assert ben.board() == {} and label not in ben.labels()
    assert anna.labels()[label]["is_shared"] is False
    ben.attach(ben.card(), label, 404)

    ben.req(f"api/label/{label}/invites/decline", "post", 204)
    assert _invites(ben) == []
    ben.req(f"api/label/{label}/invites/accept", "post", 404)
    anna.share(label, ben, "check")  # invited again
    accepted = ben.req(f"api/label/{label}/invites/accept", "post", 200)
    assert (accepted["my_permission"], accepted["is_shared"]) == ("check", True)
    assert ben.level(card) == "check"
    # A new level does not turn live access into an invite.
    assert anna.share(label, ben, "edit")["status"] == "accepted"
    assert ben.level(card) == "edit"

    # Ended, then invited again.
    anna.end_share(label, ben)
    assert ben.level(card) is None
    assert anna.share(label, ben)["status"] == "pending"
    assert _invites(ben) == [label]
    # The label goes before the answer.
    anna.req(f"api/label/{label}", "delete", 200)
    assert _invites(ben) == []
    ben.req(f"api/label/{label}/invites/accept", "post", 404)


@requires_invite_on
def test_group_members_are_invited(users):
    anna, ben, _ = users
    group = f"team-{anna.id}"
    _set_groups(ben, [group])
    label = anna.label()
    card = anna.card(labels=[label])
    anna.share_group(label, group, "view")
    assert ben.level(card) is None and _invites(ben) == [label]
    ben.req(f"api/label/{label}/invites/accept", "post", 200)
    assert ben.level(card) == "view"


@requires_invite_on
def test_open_card_invite_survives_the_label(users):
    anna, ben, _ = users
    label = anna.label()
    card = anna.card(labels=[label])
    anna.share_card(card, ben, "edit")
    anna.share(label, ben, "view")
    ben.req(f"api/label/{label}/invites/accept", "post", 200)
    assert ben.level(card) == "view"
    assert [i["checklist_id"] for i in ben.req("api/user/me/invites")] == [card]
    anna.end_share(label, ben)
    assert ben.level(card) is None
    ben.req(f"api/checklist/{card}/invites/accept", "post", 200)
    assert ben.level(card) == "edit"


# ── live events, concurrency ──────────────────────────────────────────────────


@requires_invite_off
def test_one_poke_for_many_cards(users):
    anna, ben, _ = users
    label = anna.label()
    cards = [anna.card(f"c{i}", [label]) for i in range(5)]
    with _SSECollector(ben.token) as events:
        for act in (lambda: anna.share(label, ben), lambda: anna.end_share(label, ben)):
            since = ben.req("api/changes")["next_cursor"]
            act()

            # Ahead of the cursor, or the device would not pull.
            def is_new(event):
                return (event["server_seq"] or 0) > since

            poke = events.wait_for(is_new)
            assert poke and poke["upd_prop"] == "changes_available"
            assert poke["cl_id"] in cards
            assert len([e for e in events.events if is_new(e)]) == 1


@requires_invite_off
def test_revoking_while_cards_are_added(users):
    """Whatever the order in which the requests get through, no access stays behind."""
    if not os.environ["SQL_DATABASE_URL"].startswith("postgres"):
        pytest.skip("SQLite has no lock for this and is for development only")
    anna, ben, _ = users
    label = anna.label()
    for _ in range(5):
        anna.share(label, ben, "edit")
        cards = [anna.card() for _ in range(6)]
        start = threading.Barrier(len(cards) + 1)

        def run(action):
            start.wait()
            action()

        with ThreadPoolExecutor(len(cards) + 1) as pool:
            jobs = [
                pool.submit(run, lambda card=card: anna.attach(card, label))
                for card in cards
            ]
            jobs.append(pool.submit(run, lambda: anna.end_share(label, ben)))
            for job in jobs:
                job.result()
        assert ben.board() == {}


def test_transfer_sent_twice_at_once(users):
    if not os.environ["SQL_DATABASE_URL"].startswith("postgres"):
        pytest.skip("SQLite has no lock for this and is for development only")
    anna, ben, cleo = users
    for new_owners in [(ben, ben), (ben, cleo)] * 4:
        card = anna.card()
        start = threading.Barrier(2)

        def transfer(user):
            start.wait()
            return anna.req(
                f"api/checklist/{card}/transfer-ownership",
                "post",
                b={"new_owner_id": user.id},
                tolerated_error_codes=[403],
            )

        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(transfer, new_owners))
        assert len([r for r in results if "new_owner_id" in r]) == 1
        # Whoever lost has nothing left of the attempt.
        assert sorted(filter(None, (u.level(card) for u in (ben, cleo)))) == ["owner"]
        assert anna.level(card) == "edit"


# ── everything in random order ────────────────────────────────────────────────

LEVELS = ["view", "check", "edit"]


class World:
    """What must be true, worked out from the actions alone."""

    def __init__(self, seed: int):
        self.random = random.Random(seed)
        self.users = [User(f"r{i}") for i in range(4)]
        self.label_owner = {u.label(): u for u in self.users[:3]}
        self.card_owner = {u.card(): u for u in self.users for _ in range(2)}
        self.names = {label: "label" for label in self.label_owner}
        self.late = {u: Device(u) for u in self.users}  # these pull only now and then
        self.links: set = set()  # (card, label, user)
        self.shares: dict = {}  # (label, user) -> level
        self.direct: dict = {}  # (card, user) -> level

    def has_label(self, label, user):
        return self.label_owner[label] is user or (label, user) in self.shares

    def is_shared(self, label):
        return any(key[0] == label for key in self.shares)

    def via_label(self, card, user):
        owner = self.card_owner[card]
        levels = [
            "edit" if self.label_owner[label] is user else self.shares[label, user]
            for label in self.label_owner
            if (card, label, owner) in self.links
            and self.is_shared(label)
            and self.has_label(label, user)
        ]
        return max(levels, key=LEVELS.index, default=None)

    def level(self, card, user):
        if self.card_owner[card] is user:
            return "owner"
        levels = {self.direct.get((card, user)), self.via_label(card, user)} - {None}
        return max(levels, key=LEVELS.index, default=None)

    def board(self, user):
        return {
            card: (
                self.level(card, user),
                frozenset(
                    label
                    for label in self.label_owner
                    if self.has_label(label, user)
                    and {(card, label, user), (card, label, owner)} & self.links
                ),
            )
            for card, owner in self.card_owner.items()
            if self.level(card, user)
        }

    def labels(self, user):
        return {
            label: (
                "owner" if owner is user else self.shares[label, user],
                self.is_shared(label),
                self.names[label],
            )
            for label, owner in self.label_owner.items()
            if self.has_label(label, user)
        }

    def check_device(self, device, history):
        user = device.user
        device.pull()
        assert device.cards == self.board(user), ("device", user.name, history)
        listed = user.labels()
        assert device.labels == listed, ("device", user.name, history)
        shown = {
            id_: (label["my_permission"], label["is_shared"], label["display_name"])
            for id_, label in listed.items()
            if id_ in self.names  # not the labels every new account starts with
        }
        assert shown == self.labels(user), (user.name, history)

    def step(self) -> str:
        pick = self.random.choice
        actions = [self.share, self.share, self.end_share, self.attach, self.attach]
        actions += [self.attach, self.detach, self.direct_share, self.end_direct]
        actions += [self.transfer, self.duplicate, self.rename, self.reorder]
        return pick(actions)(pick(list(self.card_owner)), pick(list(self.label_owner)), pick(self.users))

    def share(self, card, label, user):
        owner, level = self.label_owner[label], self.random.choice(LEVELS)
        if owner is user:
            return "nothing"
        owner.share(label, user, level)
        self.shares[label, user] = level
        return f"share label with {user.name} at {level}"

    def end_share(self, card, label, user):
        if (label, user) not in self.shares:
            return "nothing"
        self.random.choice([user, self.label_owner[label]]).end_share(label, user)
        del self.shares[label, user]
        self.links = {l for l in self.links if l[1:] != (label, user)}
        return f"end label share with {user.name}"

    def attach(self, card, label, user):
        owner = self.card_owner[card]
        if not self.level(card, user):
            status = 403
        elif not self.has_label(label, user):
            status = 404
        elif (card, label, user) in self.links or not self.is_shared(label):
            status = 200
        elif owner is not user:
            status = 403
        else:
            may = self.label_owner[label] is user or self.shares[label, user] == "edit"
            status = 200 if may else 403
        user.attach(card, label, status)
        if status == 200:
            self.links.add((card, label, user))
        return f"{user.name} attaches: {status}"

    def detach(self, card, label, user):
        if not self.level(card, user):
            return "nothing"
        shown = label in self.board(user)[card][1]
        own = (card, label, user) in self.links
        user.detach(card, label, 403 if shown and not own else 200)
        self.links.discard((card, label, user))
        return f"{user.name} detaches"

    def direct_share(self, card, label, user):
        owner, level = self.card_owner[card], self.random.choice(LEVELS)
        if owner is user:
            return "nothing"
        owner.share_card(card, user, level)
        self.direct[card, user] = level
        return f"share card with {user.name} at {level}"

    def end_direct(self, card, label, user):
        if self.card_owner[card] is user or not self.level(card, user):
            return "nothing"
        has_direct = (card, user) in self.direct
        self.card_owner[card].end_card_share(card, user, 204 if has_direct else 409)
        # Own chips stay behind as they always did, they show again with new access.
        self.direct.pop((card, user), None)
        return f"end card share with {user.name}"

    def transfer(self, card, label, user):
        owner = self.card_owner[card]
        if owner is user:
            return "nothing"
        owner.transfer(card, user)
        for label in self.label_owner:
            if (card, label, owner) in self.links and self.is_shared(label):
                self.links.remove((card, label, owner))
                if self.has_label(label, user):
                    self.links.add((card, label, user))
        self.card_owner[card] = user
        self.direct.pop((card, user), None)
        self.direct[card, owner] = "edit"
        return f"transfer to {user.name}"

    def duplicate(self, card, label, user):
        if not self.level(card, user) or len(self.card_owner) > 14:
            return "nothing"
        owner = self.card_owner[card]
        chips = self.board(user)[card][1]
        copy = user.duplicate(card)
        self.card_owner[copy] = user
        for label in chips:
            may = self.label_owner[label] is user or self.shares[label, user] == "edit"
            if may and ((card, label, owner) in self.links or not self.is_shared(label)):
                self.links.add((copy, label, user))
        return f"{user.name} duplicates"

    def rename(self, card, label, user):
        self.names[label] = f"label {len(self.names[label])}" + "x" * self.random.randrange(9)
        self.label_owner[label].req(
            f"api/label/{label}", "patch", b={"display_name": self.names[label]}
        )
        return "rename label"

    def reorder(self, card, label, user):
        order = list(self.labels(user))
        if not order:
            return "nothing"
        self.random.shuffle(order)
        user.req("api/label/sort", "put", b=order)
        return f"{user.name} sorts labels"


@requires_invite_off
@pytest.mark.parametrize("seed", range(4))
def test_random_actions(seed):
    world = World(seed)
    history = []
    for _ in range(60):
        history.append(world.step())
        if history[-1] == "nothing":
            continue
        for user in world.users:
            expected = world.board(user)
            assert user.board() == expected, (user.name, history)
            world.check_device(user.device, history)
            if world.random.random() < 0.1:
                world.check_device(world.late[user], history)
    for user in world.users:
        world.check_device(world.late[user], history)
        counts = user.req("api/checklist/counts")["labels"]
        for label in world.label_owner:
            cards = {c for c, (_, chips) in world.board(user).items() if label in chips}
            assert set(user.board(label_id=label)) == cards
            assert counts.get(label, 0) == len(cards)
