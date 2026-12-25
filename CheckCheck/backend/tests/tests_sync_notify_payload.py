"""An event for many recipients is split: Postgres rejects a NOTIFY payload of 8000 bytes
or more, for example after sharing a label with a large group."""

import asyncio
import json
import secrets
import uuid

from checkcheckserver.config import DbBackend


class _Session:
    def __init__(self):
        self.payloads = []

    async def execute(self, _statement, params):
        self.payloads.append(params["payload"])

    async def commit(self):
        pass


def _emit(monkeypatch, users, tokens) -> list[str]:
    from checkcheckserver.db import sync_notification
    from checkcheckserver.model.sync_notifications import SyncNotification

    class _Config:
        db_backend = DbBackend.POSTGRES

    monkeypatch.setattr(sync_notification, "config", _Config())
    session = _Session()
    asyncio.run(
        sync_notification.SyncNotifiationCRUD(session).create(
            SyncNotification(
                cl_id=uuid.uuid4(), upd_prop="changes_available", server_seq=10**9
            ),
            target_user_ids=users,
            target_tokens=tokens,
        )
    )
    return session.payloads


def test_many_recipients_are_split(monkeypatch):
    users = [uuid.uuid4() for _ in range(500)]
    tokens = [secrets.token_urlsafe(32) for _ in range(200)]
    payloads = _emit(monkeypatch, users, tokens)
    assert max(len(p.encode()) for p in payloads) < 8000
    messages = [json.loads(p) for p in payloads]
    # Everybody gets the event exactly once.
    assert [u for m in messages for u in m["target_user_ids"]] == [str(u) for u in users]
    assert [t for m in messages for t in m["target_tokens"]] == tokens


def test_few_recipients_get_one_message(monkeypatch):
    assert len(_emit(monkeypatch, [uuid.uuid4()], [])) == 1
    assert len(_emit(monkeypatch, [], [])) == 1
