"""Shared labels on other devices and in notifications (issue #50): the delta feed, the
``label`` event, and the notification types ``label_shared`` and ``label_invited``.

Runs in the default suite and in the invite-flow pass (see tests_sharing_invites.py).
"""

import uuid
from types import SimpleNamespace

import pytest

from tests_sharing_labels import (
    INVITE_REQUIRED,
    User,
    _login_reconcile,
    _set_groups,
    requires_invite_off,
    requires_invite_on,
)
from tests_sharing_sources import _run
from tests_sharing_sync import _SSECollector

NOTIFICATION_TYPE = "label_invited" if INVITE_REQUIRED else "label_shared"


@pytest.fixture
def users():
    return User("anna"), User("ben"), User("cleo")


def _give(owner, label, user, permission="view"):
    """Share the label, and accept it where that is needed."""
    if owner.share(label, user, permission)["status"] == "pending":
        user.req(f"api/label/{label}/invites/accept", "post", 200)


# ── the feed ──────────────────────────────────────────────────────────────────


def test_feed_for_a_label_without_cards(users):
    anna, ben, cleo = users
    label = anna.label("empty")
    for user in users:
        user.device.pull()
    assert anna.device.labels[label]["is_shared"] is False

    # Gained. The owner learns it too, although the label itself did not change.
    _give(anna, label, ben, "check")
    assert [l["id"] for l in ben.device.pull()["labels"]] == [label]
    gained = ben.device.labels[label]
    assert (gained["my_permission"], gained["is_shared"]) == ("check", True)
    account = anna.req("api/user/me")
    assert gained["owner_name"] == (account["display_name"] or anna.name)
    assert [l["id"] for l in anna.device.pull()["labels"]] == [label]
    own = anna.device.labels[label]
    assert (own["my_permission"], own["is_shared"], own["owner_name"]) == ("owner", True, None)

    # Changed: the level on the share, the name and colour on the label.
    anna.share(label, ben, "edit")
    ben.device.pull()
    assert ben.device.labels[label]["my_permission"] == "edit"
    anna.req(f"api/label/{label}", "patch", b={"display_name": "new", "color_id": "yellow"})
    ben.device.pull()
    changed = ben.device.labels[label]
    assert (changed["display_name"], changed["color"]["id"]) == ("new", "yellow")
    assert changed["my_permission"] == "edit"

    # Lost, and not sent again after that.
    anna.end_share(label, ben)
    feed = ben.device.pull()
    assert (feed["labels"], feed["label_tombstones"]) == ([], [label])
    anna.device.pull()
    assert anna.device.labels[label]["is_shared"] is False
    anna.req(f"api/label/{label}", "patch", b={"display_name": "secret"})
    feed = ben.device.pull()
    assert (feed["labels"], feed["label_tombstones"]) == ([], [])

    # Shared again.
    _give(anna, label, ben, "view")
    feed = ben.device.pull()
    assert feed["label_tombstones"] == []
    assert ben.device.labels[label]["display_name"] == "secret"

    # Nobody else ever heard of it.
    feed = cleo.device.pull()
    assert (feed["labels"], feed["label_tombstones"]) == ([], [])


def test_feed_after_a_long_time_offline(users):
    """Only the end result counts, whatever happened in between."""
    anna, ben, _ = users
    ended, back, deleted = anna.label("ended"), anna.label("back"), anna.label("deleted")
    card = anna.card(labels=[ended, back])
    for label in (ended, back, deleted):
        _give(anna, label, ben, "view")
    ben.device.pull()
    assert {ended, back, deleted} <= ben.device.labels.keys()

    anna.end_share(ended, ben)
    anna.end_share(back, ben)
    _give(anna, back, ben, "edit")
    anna.req(f"api/label/{deleted}", "delete", 200)
    feed = ben.device.pull()
    assert set(feed["label_tombstones"]) == {ended, deleted}
    assert ben.device.labels == ben.labels()
    assert ben.device.labels.keys() & {ended, back, deleted} == {back}
    assert ben.device.cards == {card: ("edit", frozenset({back}))}


@requires_invite_on
def test_feed_when_the_label_is_offered_again(users):
    """Ended and offered again while the device was offline: there is no access, so the
    label has to go."""
    anna, ben, _ = users
    label = anna.label()
    _give(anna, label, ben)
    ben.device.pull()
    anna.end_share(label, ben)
    anna.share(label, ben)
    ben.device.pull()
    assert label not in ben.device.labels
    ben.req(f"api/label/{label}/invites/decline", "post", 204)
    ben.device.pull()
    assert label not in ben.device.labels


@requires_invite_off
@pytest.mark.parametrize("direct", [False, True])
def test_feed_brings_back_a_card_the_device_removed(users, direct):
    """The app removes a card before the server answers. If the user keeps it because of
    the label, the next pull has to deliver all of it, although nothing changed."""
    anna, ben, _ = users
    label = anna.label()
    card = anna.card(labels=[label])
    item = anna.req(f"api/checklist/{card}/item", "post", b={"text": "milk"})["id"]
    if direct:
        anna.share_card(card, ben, "edit")
    anna.share(label, ben, "view")
    ben.device.pull()
    assert ben.device.pull()["checklists"] == []

    ben.req(f"api/checklist/{card}", "delete", 204 if direct else 409)
    del ben.device.cards[card]
    feed = ben.device.pull()
    assert ben.device.cards == ben.board() and card in ben.device.cards
    assert [i["id"] for i in feed["items"]] == [item]
    assert ben.device.pull()["checklists"] == []


def test_feed_carries_the_own_order(users):
    anna, ben, _ = users
    shared, own = anna.label("shared"), ben.label("own")
    _give(anna, shared, ben)
    for user in (anna, ben):
        user.device.pull()
    annas_order = anna.device.labels[shared]["sort_order"]
    for order in ([shared, own], [own, shared]):
        ben.req("api/label/sort", "put", b=order)
        ben.device.pull()
        assert sorted(order, key=lambda id_: ben.device.labels[id_]["sort_order"]) == order
        assert ben.device.labels == ben.labels()
    anna.device.pull()
    assert anna.device.labels[shared]["sort_order"] == annas_order


# ── the event ─────────────────────────────────────────────────────────────────


class _Watch:
    """Which of some users an action sends a ``label`` event and a poke."""

    def __init__(self, *users):
        self.users = users
        self.streams = [_SSECollector(user.token) for user in users]

    def __enter__(self):
        for stream in self.streams:
            stream.__enter__()
        return self

    def __exit__(self, *exc):
        for stream in self.streams:
            stream.__exit__(*exc)

    def _settle(self):
        """Wait until everything sent so far has arrived: events keep their order, so
        whoever has the marker has all the others."""
        marker = str(uuid.uuid4())
        _send_marker(marker, self.users)
        for stream in self.streams:
            assert stream.wait_for(lambda e: e["cl_id"] == marker), "stream is dead"

    def told(self, label, action) -> set:
        since = self.users[0].req("api/changes")["next_cursor"]
        self._settle()
        for stream in self.streams:
            stream.events.clear()
        action()
        self._settle()
        told = set()
        for user, stream in zip(self.users, self.streams):
            events = [e for e in stream.events if e["cl_id"] == label]
            if any(e["upd_prop"] == "label" for e in events):
                pokes = [e for e in events if e["upd_prop"] == "changes_available"]
                # Ahead of the cursor, or the device would not pull.
                assert pokes and all(e["server_seq"] > since for e in pokes)
                told.add(user)
        return told


def _send_marker(marker, users):
    async def body(session):
        from checkcheckserver.db.sync_notification import SyncNotifiationCRUD
        from checkcheckserver.model.sync_notifications import SyncNotification

        await SyncNotifiationCRUD(session).create(
            SyncNotification(cl_id=uuid.UUID(marker), upd_prop="notification"),
            target_user_ids=[uuid.UUID(user.id) for user in users],
            target_tokens=[],
        )

    _run(body)


def test_event_for_a_label_without_cards(users):
    anna, ben, cleo = users
    label = anna.label()

    def answer(what, status):
        return lambda: ben.req(f"api/label/{label}/invites/{what}", "post", status)

    with _Watch(anna, ben, cleo) as watch:
        assert watch.told(label, lambda: anna.share(label, ben)) == {anna, ben}
        if INVITE_REQUIRED:
            assert watch.told(label, answer("decline", 204)) == {anna, ben}
            anna.share(label, ben)
            assert watch.told(label, answer("accept", 200)) == {anna, ben}
        assert watch.told(label, lambda: anna.share(label, ben, "edit")) == {anna, ben}
        for change in ({"display_name": "new"}, {"color_id": "yellow"}):
            path = f"api/label/{label}"
            assert watch.told(label, lambda: anna.req(path, "patch", b=change)) == {anna, ben}
        assert watch.told(label, lambda: ben.end_share(label, ben)) == {anna, ben}
        # Not shared any more.
        rename = lambda: anna.req(f"api/label/{label}", "patch", b={"display_name": "x"})
        assert watch.told(label, rename) == {anna}
        _give(anna, label, ben)
        delete = lambda: anna.req(f"api/label/{label}", "delete", 200)
        assert watch.told(label, delete) == {anna, ben}


def test_event_on_renaming_a_label_with_cards(users):
    """The owner hears about the card, everybody else in the label about the label. Who
    is only invited, or only shares the card, hears nothing."""
    anna, ben, cleo = users
    label = anna.label()
    card = anna.card(labels=[label])
    _give(anna, label, ben)
    if INVITE_REQUIRED:
        anna.share(label, cleo)
    else:
        anna.share_card(card, cleo, "view")
    with _Watch(anna, ben, cleo) as watch:
        rename = lambda: anna.req(f"api/label/{label}", "patch", b={"display_name": "x"})
        assert watch.told(label, rename) == {ben}


def test_the_event_needs_recipients():
    async def body(session):
        from checkcheckserver.db.sync_notification import SyncNotifiationCRUD
        from checkcheckserver.model.sync_notifications import SyncNotification

        with pytest.raises(ValueError):
            await SyncNotifiationCRUD(session).create(
                SyncNotification(cl_id=uuid.uuid4(), upd_prop="label")
            )

    _run(body)


# ── notifications ─────────────────────────────────────────────────────────────


def _bell(user):
    return [
        (n["type"], n["cl_id"], n["payload"]["label_id"], n["payload"]["label_name"])
        for n in user.req("api/user/me/notifications")
    ]


def test_one_notification_per_label(users):
    anna, ben, _ = users
    label = anna.label("Team")
    for i in range(3):
        anna.card(f"c{i}", [label])
    once = [(NOTIFICATION_TYPE, None, label, "Team")]
    anna.share(label, ben, "view")
    assert _bell(ben) == once
    # Neither a new level, nor the answer to the invite, nor more cards are news.
    anna.share(label, ben, "check")
    if INVITE_REQUIRED:
        ben.req(f"api/label/{label}/invites/accept", "post", 200)
    anna.share(label, ben, "edit")
    anna.card("later", [label])
    ben.card("ben's", [label])
    assert _bell(ben) == once
    assert _bell(anna) == []
    # Ending is silent. A new share is a new event.
    anna.end_share(label, ben)
    assert _bell(ben) == once
    anna.share(label, ben)
    assert _bell(ben) == once * 2
    actor = ben.req("api/user/me/notifications")[0]["payload"]
    assert (actor["actor_id"], actor["actor_user_name"]) == (anna.id, anna.name)


def test_one_notification_per_label_for_groups(users):
    anna, ben, cleo = users
    team, other = f"team-{anna.id}", f"other-{anna.id}"
    _set_groups(ben, [team, other])
    label = anna.label("Team")
    anna.card(labels=[label])
    once = [(NOTIFICATION_TYPE, None, label, "Team")]
    anna.share_group(label, team, "view")
    anna.share_group(label, team, "edit")
    anna.share_group(label, other, "check")
    anna.share(label, ben, "view")
    assert _bell(ben) == once
    # Joined later.
    _set_groups(cleo, [team])
    _login_reconcile(cleo)
    _login_reconcile(cleo)
    assert _bell(cleo) == once


@requires_invite_on
def test_an_invite_after_a_declined_one_notifies_again(users):
    anna, ben, _ = users
    label = anna.label("Team")
    anna.share(label, ben)
    ben.req(f"api/label/{label}/invites/decline", "post", 204)
    anna.share(label, ben)
    assert len(_bell(ben)) == 2


# In-process from here on, both types in every pass.

LABEL_ID, ACTOR_ID = uuid.uuid4(), uuid.uuid4()
BOTH = pytest.mark.parametrize(
    "type, card_type", [("label_shared", "card_shared"), ("label_invited", "card_invited")]
)


def _config(**overrides):
    from tests_notification_wiring import _config

    return _config(
        **{
            "SERVER_PUBLIC_URL": "https://check.example.com",
            "NOTIFY_WEBHOOK_ENABLED": True,
            "NOTIFY_PUSH_ENABLED": True,
            "NOTIFY_PUSH_CONTENT_MODE": "full",
            "NOTIFY_DEFAULT_MODES": {
                card_type: {"email": "immediate", "webhook": "immediate", "push": "immediate"}
                for card_type in ("card_shared", "card_invited")
            },
            **overrides,
        }
    )


def _deliveries(user, type, config, prefs=None):
    """Emit one notification. Returns the feed entry and the queued payloads."""

    async def body(session):
        from checkcheckserver.db.notification import NotificationCRUD, emit_notification
        from checkcheckserver.db.sync_notification import SyncNotifiationCRUD
        from checkcheckserver.db.user_notification_settings import get_or_create_settings
        from checkcheckserver.model.notification import NotificationType
        from checkcheckserver.model.push_subscription import PushSubscription
        from tests_notification_wiring import _rows, _set_prefs

        user_id = uuid.UUID(user.id)
        settings = await get_or_create_settings(session, user_id)
        settings.webhook_url = "https://hooks.example.com/x"
        session.add(settings)
        session.add(
            PushSubscription(
                user_id=user_id,
                endpoint=f"https://push.example.com/{uuid.uuid4()}",
                p256dh="key",
                auth="auth",
            )
        )
        await session.commit()
        if prefs:
            await _set_prefs(session, user_id, prefs)
        entry = await emit_notification(
            NotificationCRUD(session),
            SyncNotifiationCRUD(session),
            user_id=user_id,
            type=NotificationType(type),
            label_id=LABEL_ID,
            payload={
                "actor_id": str(ACTOR_ID),
                "actor_display_name": "Anna",
                "label_name": "Team",
            },
            config=config,
        )
        return SimpleNamespace(
            entry=entry,
            queued={row.channel: row.payload for row in await _rows(session, user_id)},
            secret=settings.unsubscribe_secret,
        )

    return _run(body)


@BOTH
def test_every_channel_links_to_the_filtered_board(type, card_type):
    from checkcheckserver.notify import unsubscribe

    result = _deliveries(User("ben"), type, _config())
    url = f"https://check.example.com/?label={LABEL_ID}&n={result.entry.id}"
    mail, hook, push = (result.queued[c] for c in ("email", "webhook", "push"))
    wording = {
        "label_shared": 'Anna shared the label "Team" with you',
        "label_invited": 'Anna invited you to the label "Team"',
    }[type]
    assert mail["subject"] == push["title"] == wording
    assert url in mail["text_body"]
    assert push["url"] == hook["body"]["url"] == url
    assert (hook["body"]["type"], hook["body"]["checklist_id"]) == (type, None)
    assert (hook["body"]["label_id"], hook["body"]["label_name"]) == (str(LABEL_ID), "Team")
    # The link in the mail switches off what the settings show: the row for cards.
    token = mail["headers"]["List-Unsubscribe"].split("token=")[1].rstrip(">")
    assert unsubscribe.verify_token(token, secret=result.secret).type == card_type


@BOTH
def test_minimal_mode_does_not_name_the_label(type, card_type):
    config = _config(NOTIFY_EMAIL_CONTENT_MODE="minimal", NOTIFY_PUSH_CONTENT_MODE="minimal")
    result = _deliveries(User("ben"), type, config)
    assert set(result.queued) == {"email", "webhook", "push"}
    for channel, payload in result.queued.items():
        # The context is kept for rendering the message again and is not sent.
        sent = str({k: v for k, v in payload.items() if k != "notify"})
        assert "Team" not in sent and "Anna" not in sent, channel


@BOTH
def test_the_answers_for_cards_apply(type, card_type):
    # No answer of their own to give, so the settings stay as they are.
    ben = User("ben")
    settings = ben.req("api/user/me/notification-settings")
    assert type not in {entry["type"] for entry in settings["types"]}
    ben.req("api/user/me/notification-settings", "put", 400, b={"prefs": {type: {"email": "off"}}})

    off = {channel: "off" for channel in ("in_app", "email", "push")}
    result = _deliveries(ben, type, _config(), prefs={card_type: off})
    assert result.entry is None
    assert set(result.queued) == {"webhook"}
    # What the administrator says about cards, too.
    result = _deliveries(User("cleo"), type, _config(NOTIFY_DISABLED_TYPES=[card_type]))
    assert result.entry is None and result.queued == {}


@requires_invite_off
def test_the_share_row_silences_the_bell(users):
    """The same over the API, as the settings dialog does it."""
    anna, ben, _ = users
    prefs = {"card_shared": {"in_app": "off"}, "card_invited": {"in_app": "off"}}
    ben.req("api/user/me/notification-settings", "put", b={"prefs": prefs})
    anna.share(anna.label(), ben)
    assert _bell(ben) == []
