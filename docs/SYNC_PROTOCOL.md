# CheckCheck Sync Protocol

**Status:** Active — the client-facing contract the local-first frontend (WI-6…11)
is built against.
**Consolidates:** decisions made in WI-1…WI-4 (see
[VERSION_2.0_WORK_ITEMS.md](archive/VERSION_2.0_WORK_ITEMS.md) *“Decisions taken
in-session”* blocks). This document invents nothing new; it is the single place a
client author needs to read.

---

## 1. Model

CheckCheck syncs with a **DIY delta-sync** design (no CRDT, no client SQLite):

- The **server is authoritative.** All writes go through the existing
  permission-checked REST endpoints. There is no separate “sync upload” API.
- Each device keeps a **cursor** — a single integer (`server_seq`) — and pulls
  everything that changed since that cursor from one endpoint,
  **`GET /api/changes`**.
- The existing **SSE stream (`GET /api/sync`)** is a *poke*: it tells a connected
  device “there are changes, pull now”. It is never the source of truth and may be
  missed (offline, reconnect) without data loss — the next pull catches up.
- Conflict resolution is **per-field Last-Writer-Wins**, where “last” =
  **server-arrival order** (§4). There is no text CRDT.

A client therefore needs three things: a persisted **cursor**, a persisted
**outbox** of pending writes, and the local **store snapshot**. The server keeps
**no per-client state** — the cursor is entirely client-owned.

---

## 2. The cursor (`server_seq`)

- `server_seq` is a **global, strictly-monotonic integer** handed out by a
  single-row counter table (`sync_seq`). It is stamped on **every** insert and
  update of a syncable row (checklist, item, state, positions, label, link rows)
  by mapper events — no CRUD or bulk path can bypass it. A soft-delete (tombstone)
  bumps it too, so deletes surface.
- Committed `server_seq` values are **monotonic in commit order**: a reader that
  has consumed up to `N` can never later miss a row that commits with a seq `< N`.
  (The allocator holds the counter row lock until commit, serialising the commit
  tail of writes. Acceptable at this app’s scale.)
- The cursor is **opaque to the client** beyond “bigger = newer”. Store the
  `next_cursor` you get back; send it as `since` next time. Start a fresh device
  at `since=0`.
- The sequence is **never reset or garbage-collected**, so a normal cursor is
  never “too old”. The only `full_resync` trigger is a cursor that is *ahead* of
  the server (§5).

---

## 3. `GET /api/changes` — the delta feed

### Request

```
GET /api/changes?since=<cursor>&known=<id>,<id>,...
Authorization: Bearer <token>        (or session cookie)
```

| param   | type            | meaning |
|---------|-----------------|---------|
| `since` | int (default 0) | The device’s cursor. `0` = full bootstrap (§6). |
| `known` | csv of uuids    | Optional. The checklist ids the client currently has cached. Used to compute `removed_checklist_ids` (access revocations, §7) and to ship accessible cards the client is missing. Send it empty when no card is cached, omit it on the first pull. Unparseable ids are skipped, not rejected. |

### Response (`ChangesResponse`)

```jsonc
{
  "next_cursor": 1234,          // persist this; send as `since` next time
  "full_resync": false,         // if true: drop your cache, treat this as bootstrap

  // Changed rows, flat per entity, in the SAME shapes the REST endpoints return
  // (nested position/state/labels, and `my_permission` on each checklist).
  "checklists": [ /* CheckListApiWithSubObj */ ],
  "items":      [ /* CheckListItemRead */ ],
  "labels":     [ /* LabelReadAPI */ ],

  // Removals, as id lists:
  "checklist_tombstones": ["…"],   // cards soft-deleted since `since`
  "item_tombstones":      ["…"],   // items soft-deleted since `since`
  "label_tombstones":     ["…"],   // labels gone since `since`: deleted, or no longer shared with you
  "removed_checklist_ids":["…"]    // cards you LOST ACCESS to (revoked share) — see §7
}
```

### Applying a delta (client algorithm)

1. If `full_resync` is true → **drop the entire local cache** and treat the rest of
   this response as a fresh bootstrap.
2. Upsert every row in `checklists` / `items` / `labels` into the matching store by
   `id` (LWW — the server row always wins; see §4 for the focused-edit caveat).
3. Delete every id in the three `*_tombstones` lists **and** in
   `removed_checklist_ids` from the stores.
4. Persist `next_cursor`, in the same transaction as the rows (§10).

Application is **idempotent**: re-applying the same delta yields the same state, so
delivering a row twice is harmless.

### Grouping / emission rules

- A checklist is emitted at **card level** when its own row, *this user’s* position
  for it, *this user’s* access level, the set of labels *this user* sees on it, or one of
  its images changed. Item edits surface **independently**: an item change does **not** re-emit
  its parent card. Neither does renaming or recolouring a label: the label comes in
  `labels`, and the client has to refresh the copies of it nested in its cards.
- Nested `labels` on a checklist are the labels **the caller sees** on it: those the
  caller attached, plus those the **owner of the card** attached, as far as the caller
  has the label (own, or an accepted share). Labels attached by anybody else are never
  sent. `private_label_ids` names those of them that only the caller sees, because the
  caller attached them and the owner of the card did not. It is always empty on own
  cards and does not depend on whether the label is shared.
- `images` on a checklist holds all images of the card in their order. An image that was
  added, moved or removed re-emits the card, there are no tombstones for images. The files
  are not part of the feed (`GET /api/checklist/{id}/image/{image_id}` and
  `.../preview/{size}`). The content behind an image id never changes.
- `my_permission` on a checklist is the caller’s effective permission, the highest of
  all ways the card is shared with them (directly, through a group, through a label).
- `labels` holds the caller’s own labels and accepted shared ones, each with the
  caller’s own `sort_order`, `my_permission` (`owner`, or the level of the share),
  `is_shared` and `owner_name`. A label is emitted when the label itself or the
  caller’s share of it changed. For the owner, a change of **any** share of the label
  counts, because `is_shared` depends on it.
- `label_tombstones` holds own labels that were deleted and shared ones the caller does
  not have any more: the share was revoked, the caller left, or the label was deleted.
  It also names labels the caller is only **invited** to or declined, since a share may
  have ended and been offered again while the device was away. For a label the device
  never had, the id has no effect. Clients remove the label and its chips from all
  cards. The cards themselves are handled by §7.

### Delivery guarantee: at-least-once, never at-most-once

`next_cursor` is the server high-water mark read **before** the entity queries run.
A row that commits *mid-pull* is therefore delivered in this response **and**
re-delivered on the next one — never skipped. Clients must tolerate duplicates
(step 2 above already does).

### Pagination

There is **no server-side pagination**: a pull returns the whole delta in one
response. Deliberately deferred — account sizes are bounded (Postgres is the
production target at modest scale; SQLite is dev-only). `next_cursor` is exposed
and a client should walk it to empty, but a single healthy pull is expected to
converge. Revisit only if a real account needs page limiting.

---

## 4. Conflict resolution — LWW by server-arrival order

- Every write stamps `updated_at` (naive UTC) and a fresh `server_seq`
  **server-side**. **Client clocks are never trusted for ordering.**
- The **last upload to arrive at the server wins**, per field. Two devices editing
  different fields of the same row both survive (each write re-stamps the row); two
  devices editing the *same* field → the later arrival wins and the earlier value is
  gone.
- **Delete beats edit:** a write to a tombstoned row is rejected (410, §8); the
  tombstone wins. WI-11 surfaces this to the losing editor (a terminal outbox drop
  → "list/item no longer available; your offline change was discarded").
- **Local-edit protection (client duty, WI-11):** when applying a remote delta the
  client must keep the local value of any field the user is *protecting*, and must
  not resurrect a row the user deleted offline. A field is protected when either:
  1. **Focused** — the user is actively editing that `name`/`text` (the legacy path
     already guards focused fields; the local-first path lifts this to the store via
     the focus registry, `utils/editGuard`), **or**
  2. **Pending** — an **undrained outbox op** covers it. Until the op replays, the
     server row still carries the *old* value, so a delta for a *different* field of
     the same row would otherwise revert the pending one (a queued reorder snaps
     back, a check un-checks). `outboxFieldGuard` maps the queue to the DTO field
     paths each entity has pending (`state.checked`, `position.index`, a card's
     `labels`, …); the delta pull composes it with the focus registry
     (`combineGuards`) and hands the result to `mergeDelta`.
  This is a UX guard, not a change to the LWW rule — the kept value is exactly the
  one the pending op will (re-)assert, so LWW still converges once it drains. A
  remote change to a protected field is surfaced as an unobtrusive "also edited
  elsewhere" toast (the local value was kept; no data is lost).

---

## 5. `full_resync`

`full_resync: true` is returned **only** when `since` is unusable:

- `since < 0`, or
- `since > current server high-water mark` — i.e. the client is *ahead* of the
  server, which means the server DB was reset/restored (there is no per-client
  state to consult).

The server then computes the response **as if `since=0`** (full accessible state)
and flags it. The client must **drop its cache** and rebuild from the response.

**Outbox reconcile (WI-11).** A reset server no longer knows the rows a queued
edit/delete targets, so those ops would drain to a silent `404`. Before rebuilding,
the client reconciles the outbox against the resync payload (`partitionResync`):
queued **creates** re-POST their rows (idempotent client id) and survive, along
with edits of rows that still exist (in the payload or re-created by a surviving
create); every other op is **dropped**, and the client surfaces one aggregate
notice ("server was reset; N pending changes couldn't be applied"). The in-flight
op is spared.

A cursor that is merely old (small) is **not** a resync trigger — the sequence is
never GC’d, so old cursors always resolve to a normal delta.

---

## 6. Bootstrap (new device / first load)

Bootstrap is **not a separate endpoint** — it is `GET /api/changes?since=0`:

- Returns the caller’s **entire accessible state** (owned + accepted-collaborator
  cards, their items, and the caller’s labels) with `full_resync: false` and a
  fresh `next_cursor`.
- Omit `known` on the first pull (nothing is cached yet, so there is nothing to
  report as removed).
- The client persists the rows and the `next_cursor`, then switches to incremental
  pulls.

Cost: one response, no pagination (§3). This is acceptable for the largest realistic
account at this app’s scale; if that ever changes, add page limiting behind
`next_cursor` without changing this contract.

---

## 7. Access changes

### Access gained (a card is shared to you)

When a user gains access to a checklist, the **whole tree predates the grant** (its
rows carry a lower `server_seq` than the grant). Every way of gaining access creates
the user’s board position for the card, and the feed keys delivery off the moment that
row was created: when it is `> since`, the card **and all its live items** are shipped
in full, regardless of their own seq. No client action needed beyond normal delta
application. A later change of the permission level only re-emits the card.

This includes access through a **shared label**. A card is in a shared label when the
**owner of the card** attached the label. Everybody who has the label then has access to
the card, so one accepted share, or one attached label, can bring many cards at once.
They arrive like any other gained card.

### Access lost (a share is revoked)

Losing access removes the user’s access and board position with a **hard delete**, so
there is no tombstone/seq signal for it. That goes for a revoked share as well as for a
card or a user leaving a shared label. A card that is still shared with the user in
another way stays, at most with a different `my_permission`. Because the server is
stateless, the client must tell the server what it still holds:

- The client passes its cached checklist ids as `known=<id>,<id>,…`.
- The server returns `removed_checklist_ids = known − currently-accessible −
  already-tombstoned`.
- The client removes those cards from its stores.
- The other way round, accessible cards that are missing from `known` are shipped in full
  (card and all items), even if nothing changed. This brings back a card the client removed
  on its own when the user keeps it: the server refused the delete, or a shared label still
  gives access. Cards with a queued delete therefore belong into `known`, cards with a
  queued create do not.

The label itself is different: an ended label share keeps its row on the server, so it
does have a seq, and the label is reported in `label_tombstones` (§3).

Online clients also learn of a revoke **immediately** via the SSE poke (the revoke
emits `share_removed` / `checklist_deleted` to the removed user, or `changes_available`
alone when the access came from a label, §9); the `known`
diff is the **offline catch-up** path for a device that was away during the revoke.

---

## 8. Error semantics — terminal vs retryable

This is the outbox’s drop-vs-retry contract (enforced by WI-2/WI-3, consumed by the
WI-7 outbox).

| HTTP | when | outbox action |
|------|------|---------------|
| `409 Conflict` | client-supplied create id collides with a **different** existing row | **terminal** — drop the op |
| `410 Gone` | write (or create-replay) targets a **tombstoned** row | **terminal** — drop; the delete won (WI-11 notifies) |
| `403 Forbidden` | access was revoked / insufficient permission | **terminal** — drop; surface “you lost access” |
| `404 Not Found` | row never existed | **terminal** — drop |
| network / `5xx` | transport or server error | **retryable** — keep the op, back off, retry |

Terminal errors must be distinguishable from retryable ones so a dropped op is a
deliberate, surfaced event (WI-11), never a silent loss.

### A refused label

Attaching and removing labels are normal queued writes
(`PUT` / `DELETE /api/checklist/{id}/label/{label_id}`), and shared labels add ways for
the server to refuse them:

- **Attach, `403`:** the label is shared, and the caller is not the owner of the card,
  or has the label without `edit`. A label that is not shared goes on every card the
  caller can see.
- **Attach, `404`:** the caller does not have the label (any more), for example because
  the share ended while the write was queued.
- **Remove, `403`:** the owner of the card attached the label, so it is not the caller’s
  to remove. The caller’s own link can always be removed.

An attach that was already applied is not refused on replay, as long as the caller still
has the label.

The op is dropped like any other, but a pull does **not** repair the card: nothing
changed on the server, so no delta takes the optimistic chip back. The client has to
read the card again (`GET /api/checklist/{id}`), after a pull and in the same queue, and
must keep the fields that still have a queued write (§4). If the read fails, it is
repeated with the next pull that gets through.

### A refused image

`POST /api/checklist/{id}/image?id=<uuid>&index=<n>` takes the file as the plain request
body. Its refusals carry `detail.code` and `detail.message`, so that the client can say why
long after the photo was taken:

| `detail.code` | HTTP | when |
|---|---|---|
| `images_disabled` | 409 | the server has no storage for images |
| `image_card_limit` | 409 | the card has the maximum number of images |
| `image_too_large` | 413 | the file is larger than the limit |
| `image_quota_exceeded` | 413 | the storage quota of the uploader is used up |
| `image_unsupported` | 422 | not a PNG, JPEG, WebP or GIF, damaged, or too many pixels |

All of them are terminal. A `413` without a code comes from a reverse proxy in front of the
server. As with a refused label, no delta takes the optimistic image back: the client reads
the card again.

### Items after a refused write or a bulk operation

The same gap exists for items. No delta corrects the client when

- the server refused a queued item write: the optimistic change stays on screen;
- an operation that picks its items on the server touched other items than the client
  did, because somebody else changed the card meanwhile. These are the
  `/items/...` endpoints without a list of items in the request (`check-all`,
  `uncheck-all`, `delete-checked`, `delete-section`, `sort-by-name`,
  `remove-duplicates`, `set-kind`, `move-checked`) and `duplicate`.

The client then reads the items again (`GET /api/checklist/{id}/item`), for a copy those
of the new card and for `move-checked` those of both cards. It does so after a pull and
only while no write of that card is queued, otherwise the answer would undo that write.

These operations also depend on what was queued before them. A client that merges or
cancels queued writes must not do so across one of them. For example, a new card that is
duplicated and then deleted offline still has to be created, or the copy has no source.

### Idempotent writes (safe replay)

- **Create** accepts an optional client-supplied UUID `id`. Replaying the same
  create returns the **existing row** (200, no duplicate). A create replay against a
  tombstoned id is `410` (never resurrects); against a *different* owner’s/card’s row
  it is `409`.
- **PATCH/PUT** are replay-safe by construction (field-level LWW: applying the same
  op twice yields the same row, only `updated_at`/`server_seq` re-stamp).
- **Re-issuing a delete** is idempotent success (not `410`) — a safe outbox replay.
- **Card copies** (`POST /api/checklist/{id}/duplicate` and
  `POST /api/checklist/{id}/items/move-checked`) take an optional client `id` for
  the new card in the body, and ids for the copied items and images. A replay returns the
  existing copy and moves nothing again.

Because every op carries a client-generated id and every endpoint is replay-safe,
the outbox can retry freely without duplicating or corrupting state.

---

## 9. SSE poke — `GET /api/sync`

The SSE stream is a **notification channel, not a data channel**. Two kinds of
message flow over it; both are `data: {json}\n\n` SSE frames.

### 9a. Legacy per-entity events (unchanged)

Each board mutation emits a targeted `SyncNotification`:

```jsonc
{ "cl_id": "…", "cli_id": "…"|null, "upd_prop": "item_text", "timestamp": 172… }
```

`upd_prop` ∈ `item_state | item_text | item_position | item_created | item_deleted
| checklist | checklist_position | checklist_created | checklist_deleted |
checklist_label | share_added | share_invited | share_removed | notification | label`.

`label` says that a label, or whom it is shared with, changed. A label may be on no card
at all, so here **`cl_id` is the id of the label**, not of a card. It goes to the
owner and the recipients the change concerns (invited ones too), but only to those who
are not told by a message about a card for the same change. A client that shows label
shares or pending label invites therefore refreshes them on this event **and** when a
delta names the label (`labels` or `label_tombstones`). Neither the shares nor the
invites are part of the delta.

The **legacy (flag-off) frontend** switches on `upd_prop` to do a targeted refetch.
These payloads are **frozen** — the local-first work does not change or remove them
while `localFirst` is flag-off (until WI-15).

Routing: an event reaches a connected client if its principal (logged-in `user.id`
or anonymous public-link `token`) is in the event’s target set. Server-side routing
fields (`target_user_ids`, `target_tokens`) are **never** shipped to clients.

### 9b. `changes_available` poke (WI-5) — the local-first signal

Alongside **every board-mutating** per-entity event (i.e. all of the above **except**
`notification`), the server emits an **additional** lightweight message to the same
recipients. A change of access through a shared label is announced to everybody it
affects with this message **alone**, once per user, whatever the number of cards:

```jsonc
{ "cl_id": "…", "cli_id": null, "upd_prop": "changes_available",
  "server_seq": 1234, "timestamp": 172… }
```

- `server_seq` is the server’s global high-water mark at emit time.
- `cl_id` is that of the event the poke belongs to, so it can be the id of a label.
- The **local-first (flag-on) client** subscribes to **only** this event as its
  single “pull `GET /api/changes`” trigger. It may **skip** the pull when
  `server_seq <= its stored cursor` (already caught up).
- The **legacy client ignores it** (unknown `upd_prop` → no-op branch), so both
  paths coexist during the transition.

The poke is a *hint*, not a guarantee — a client that never sees it (was offline)
still converges via a normal pull on reconnect. On SSE **reconnect** a client should
always pull once, since events emitted during the gap were missed.

---

## 10. What a client must implement (summary)

1. Persist a **cursor** (`next_cursor`); pull `GET /api/changes?since=<cursor>` on
   boot, on `changes_available` poke (when `server_seq >` cursor), and on SSE
   reconnect.
2. On each delta: handle `full_resync`, upsert rows, delete tombstones +
   `removed_checklist_ids`, persist the new cursor (§3). Store the cursor **together
   with** the rows it covers, in one transaction: a stored cursor that is ahead of the
   stored rows loses them for good, since the server does not send them again.
3. Send cached ids as `known=` so revocations are reported (§7).
   Clients with several tabs need one cursor per tab: it belongs to the board that tab
   shows. A tab only stores its board if no newer one is stored already.
4. Make all writes through the REST endpoints with **client-generated UUIDs**,
   queued in a persisted **outbox**; drain sequentially, retry on network/5xx, drop
   on 403/404/409/410 and surface it (§8). After a refused label or image, read the card
   again.
5. Preserve the **local-edit** guard when applying a delta — keep fields that are
   focused *or* covered by an undrained outbox op, and don't resurrect offline-
   deleted rows (§4); on `full_resync` reconcile the outbox first (§5).

---

## Deferred (not in this contract yet)

- Server-side pagination of `/api/changes` (§3).
- Tombstone garbage collection (tombstones accumulate; revisit with a GC job).
- Text CRDT for `item.text` (LWW + conflict toast for now; WI-11).
