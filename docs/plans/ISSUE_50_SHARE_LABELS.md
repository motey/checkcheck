# Issue #50: share labels with users and groups

Branch: `feat/issue-50-share-labels`, stacked on `feat/issue-45-headings` (migration `0022`
follows `0021`). Status: approved 2026-12-23. Packages 1 (own branch, PR #55,
merged into this branch on 2026-12-24) to 7 are done. Open: the pull request.

## Rules

1. **A card is in a shared label when the owner of the card attached the label.** In the
   data: `checklist_label.user_id == checklist.owner_id`, and the label has at least one
   accepted recipient. Nothing else decides it.
2. A link made by anybody else is a private chip, visible to that user only. This keeps the
   label owner's own older links on cards of other people alive when the label gets shared
   (decision 1).
3. New links of a shared label on somebody else's card are refused (403), for the label
   owner too. Removing one's own private link always works.
4. Who may put own cards in: the label owner, and recipients with `edit`.
5. Everybody in the label except the card owner gets access to each card in it: recipients
   at the level of their label share, the label owner at `edit` (decision 3).
6. Access from several sources combines, the highest level wins. Direct sources (individual
   or group share of the card) follow today's rules among themselves.
7. Label access to a single card cannot be changed or left on that card, only through the
   label share. The server answers 409 with a sentence saying so. Archiving the card on
   one's own board still works.

## Data model (migration 0022)

**`label_share`**, one row per label and recipient:

| Column | Meaning |
|---|---|
| `label_id`, `user_id` | primary key |
| `permission` | `view`, `check`, `edit` |
| `status` | `pending`, `accepted`, `declined`, `ended`, `left` (ended by the recipient) |
| `via_group` | as on card shares: empty = individual share, which wins over a group share |
| `sort_order` | position of the label in the recipient's own list |

An ended share keeps its row as `ended` instead of being deleted. The row then carries a
fresh `server_seq`, which is how an offline device learns that the label is gone.

**`label_group_share`** (`label_id`, `group`, `permission`, `created_by`): twin of
`checklist_group_share`.

**`checklist_collaborator`** stays the one row per card and user, and `permission` and
`status` keep their meaning: the access that counts. All existing readers (access check,
board, counts, delta feed, live events) therefore stay as they are. New columns hold where
the access comes from:

| Column | Meaning |
|---|---|
| `direct_permission`, `direct_status` | the direct share, empty if there is none |
| `label_permission`, `via_label_id` | the best access through a label, empty if there is none |

`via_group` keeps describing the direct part. One function computes `permission` and
`status` from the parts and is the only place that writes them. The row goes away, together
with the board position, when no part is left. If only a pending or declined direct invite
is left, the row stays and the position goes.

The migration copies `permission` and `status` into the `direct_*` columns of existing rows,
without touching `server_seq`. Tables and columns that exist are skipped (`create_all` runs
before Alembic).

## Reconciling access

One function in a new module `api/label_share_reconcile.py`: given some cards, or all cards
of a label, it compares the label access that should exist (from the links and the accepted
`label_share` rows) with the `label_*` parts that do exist, and fixes the difference. It is
idempotent, loads everything in a few batched queries and commits once. Every trigger only
changes its own source rows and then calls it:

| Trigger | Also does |
|---|---|
| label attached to or removed from a card | |
| label share created, changed, accepted, revoked, left | on ending: removes that recipient's own cards from the label |
| group share changed; login with changed groups | same, for members who no longer qualify |
| label deleted | ends all shares |
| ownership of a card transferred | see below |
| card copied | |

**Transfer of ownership:** the link moves to the new owner if they are the label owner or an
accepted recipient. Otherwise it is removed and the card leaves the label.

**Downgrade** of a recipient from `edit` to `view` or `check`: cards they already put in stay
in the label. They can take them out, but not put any in.

## API

* `GET /label` and the feed's `labels`: own labels plus accepted shared ones. New read-only
  fields `my_permission` (`owner`, `view`, `check`, `edit`), `is_shared`, `owner_name`.
  `sort_order` is the caller's own value.
* `PATCH` and `DELETE /label/{id}`: owner only, 403 for recipients (404 for strangers, as
  today). `PUT /label/sort` accepts shared labels and stores their order on the share row.
* `GET /label/{id}/shares`, `PUT` and `DELETE /label/{id}/shares/{user_id}`; a recipient may
  delete their own share (leave).
* `GET /label/{id}/shares/group`, `PUT` and `DELETE /label/{id}/shares/group/{group}`, with
  the same own-groups restriction as card sharing.
* `GET /user/me/label-invites`, `POST /label/{id}/invites/accept` and `/decline`.
* `ShareRead` (card sharing) gets `via_label` (id and name) and the direct level, so the
  dialog can list both sources.
* Everything is behind `SHARING_ENABLED`; new shares follow `SHARING_REQUIRE_INVITE_ACCEPT`.

## Every place that reads labels or shares

| Place | Behaviour |
|---|---|
| Chips on a card (board, single card, feed) | own links plus the card owner's link if the label is shared with the viewer; no duplicates |
| Label filter and its count | same rule. Today the filter does not look at who attached the label, that gets fixed on the way |
| Sidebar count per label | same rule, each card once |
| Public link | unchanged, shows no labels of other people |
| "Shared by me", "Shared with me" | cards shared through a label count like any shared card |
| Card invites | read `direct_status`, so a pending card invite survives label access |
| Group share reconciler | reads and writes only the direct part |
| Joining through a public link | adds a direct part, also if label access exists |
| Transfer: demotion of the old owner | direct `edit`, as today |
| Leave or delete as collaborator | removes the direct part; 409 if label access is all there is |
| Duplicate, Move checked to new card | the copy stays in the shared label if the caller may add cards (decision 2). Otherwise it gets no shared label |
| Development seed data | writes the new columns, adds one shared label |

## Notifications

Two new types, `label_shared` and `label_invited`: one per label, never one per card. They
appear in the bell, emails, push and webhooks, with a link to the filtered board. In the
settings they join the existing "share" row, so nobody has to configure anything new.
Existing answers for `card_shared` and `card_invited` apply to them.

## Sync and offline

* The feed ships a label when the label or the caller's share row changed.
  `label_tombstones` also contains labels whose share with the caller ended. The client
  already removes such a label and its chips, so older cached app versions work as well.
* Gained cards arrive whole and lost cards as `removed_checklist_ids`, both through the
  existing board position mechanism.
* If a chip changes on a card that a user keeps, the reconciler touches that user's position
  so the card is sent again (as today when a label is removed).
* Live event: `cl_id` of `SyncNotification` is mandatory, and a label without cards has none.
  A new event `label` carries the label id there. It triggers the usual
  `changes_available`, which is all the app acts on.
* Attach and remove stay normal outbox operations. If the server refuses a queued attach
  (share ended or downgraded meanwhile), the operation is dropped with a notice and the card
  is fetched again, so no wrong chip stays behind.
* Managing label shares is online-only.

## Interface

* **Label editor:** a share button per own label. Shared labels of others show "shared by X"
  and "Leave" instead of name, colour and delete. They can be reordered.
* **Share dialog:** the existing one, split into parts that work for a card or a label
  (people, groups). Public links and transfer stay card-only. It states how many cards
  become visible. If the label sits on cards of other people, it says that these stay
  private.
* **Sidebar and chips:** a small "shared" icon. A private link of a shared label
  (rule 2) shows "only visible to you" on the chip.
* **Label picker on a card:** a shared label is only offered where rule 3 and 4 allow it.
  Attaching one says that the card becomes visible to the others in the label.
* **Card sharing dialog:** "via label Y" entries without controls.
* **New card with an active label filter:** gets the label. If the user may not add cards to
  a shared label, the card is created without it and a short notice says so.

## Work packages (one local commit each)

1. **New cards get the active label filter.** Independent of everything else, on its own
   branch from `main`, so it can ship first.
2. **Backend, sources of access:** migration, split into direct and label part, all existing
   sharing code moved to it. No visible change; all existing sharing tests must pass
   unmodified.
   **Done 2026-12-23.** `CheckListCollaborator.combine_sources` computes `permission` and
   `status`; `CheckListCollaboratorCRUD` changes a source and calls it under a row lock.
   `share_ops.remove_user_access(source=...)` ends one source and handles the board
   position.
3. **Backend, label shares:** tables, reconciler, endpoints, invites, groups, transfer,
   copy, visibility queries.
   **Done 2026-12-23.** How it works:
   * `label_access_change(session, checklist_ids=..., label_id=...)` in
     `api/label_share_reconcile.py` wraps every change of a source. Source change and
     resulting access are committed together. On Postgres one advisory lock
     (`lock_access_changes`) lets access changes through one at a time, so a revoke and an
     attach at the same moment leave nothing behind.
   * `visible_link` in `db/label_share.py` is the one rule for chips, label filter and counts.
   * A copy of a card on which the caller has only a **private** chip of a shared label does
     not get that label: the copy would share content that the source does not (follows from
     decisions 1 and 2).
   * Removing a chip that comes from the card owner's link is refused with 403.
   * Live events: one `changes_available` per change with everybody affected, no event per
     card. A change without any card reaches nobody yet.

4. **Backend, feed and notifications**, `openapi.json` and frontend types.
   **Done 2026-12-23.** How it works:
   * The feed sends a label when the label or a share of it changed. For the owner any share
     of the label counts, because `is_shared` depends on them.
   * `label_tombstones` contains every share of the caller that changed and is not accepted,
     not only ended ones: a share that ended and was offered again while the device was
     offline is `pending`, and the label has to go there too.
   * `label_access_change` compares the shares before and after. It sends the `label` event to
     the owner and the changed recipients, except to those who get the poke for a card anyway,
     so everybody gets one poke. Renaming and colour send `label` to all recipients, and to
     the owner if the label is on none of their cards.
   * An invitee gets the `label` event too, so the app can refresh the invites with it.
   * `label_shared` and `label_invited` have no settings of their own. `settings_type` in
     `notify/prefs.py` maps them to `card_shared` and `card_invited` on every level: the user's
     answer, `NOTIFY_DEFAULT_MODES`, `NOTIFY_DISABLED_TYPES`, the unsubscribe link. The settings
     API does not list them, so the settings dialog works unchanged.
   * A notification about a label has no `cl_id`. `label_id` and `label_name` are in the
     payload, the link is `/?label=<id>&n=<notification>`.

   Left for package 6: wording, icon and click target of the two types in the bell (until then
   it says "Update on a list"), and labels in the text of the "share" row. The link of an invite
   leads to a filter for a label the user does not have yet.
5. **Frontend, data:** label and share stores, delta, outbox, card copy.
   **Done 2026-12-24.** How it works:
   * `utils/labelRules.ts` is the one place for the rules in the app: `mayAttachLabel`,
     `mayRemoveLabel`, `isPrivateChip`, `labelsForCopy`, and the order of own and shared
     labels. The stores do not enforce them: the server decides, the label picker of
     package 6 offers only what they allow.
   * New API field, agreed with Tim: `private_label_ids` on every card, the chips only the
     caller sees because the owner of the card did not attach the label. It does not depend on
     whether the label is shared, so nothing has to be sent again when sharing starts.
     `ChecklistLabelCRUD.scope_labels_to_caller` sets it together with `labels` on every route.
     This also closed an old leak: the answer to `PATCH /checklist/{id}` (and to a repeated
     create) contained the labels of all collaborators.
   * Label shares are in `stores/labelShare.ts`, label invites next to the card invites in
     `stores/invite.ts` (`pendingLabels`, `refreshLabelInvites`, `acceptLabel`,
     `declineLabel`). User search and own groups stay in `stores/share.ts`.
   * The event `label` refreshes the open label shares and the invites. Labels in the delta do
     the same (`utils/labelChanges.ts`), because whoever is poked for a card gets no `label`
     event for that change.
   * A label in the delta also refreshes its chips on the cards, they are copies of the label.
   * A refused attach or removal shows a notice and calls `reloadCard` in
     `utils/localSnapshot.ts`. It reads the card again in the queue of the delta pulls, keeps
     fields that still wait in the outbox, and tries again with the next pull if it fails.

   Left for package 6: call `refreshLabelInvites` when the app starts (`NotificationBell.vue`
   does it for card invites) and `setOpen` of the label share store from the dialog.
6. **Frontend, interface.**
   **Done 2026-12-24.** How it works:
   * The share dialogs of a card (`ShareModal/ShareModal.vue`) and a label
     (`ShareModal/Label.vue`) use the same parts. `composables/useShareTarget.ts` gives these
     parts one interface over the two share stores.
   * `utils/labelPicker.ts` decides what the label picker of a card lists and which hint an
     entry gets. The picker shows the card in the store and works offline.
   * `utils/notificationText.ts` has the texts and click targets of the bell.
   * Decided by Tim: the link of an invite shows the invite itself on the filtered board, with
     Accept and Decline (`UnknownLabel.vue`). The same component says so when a label is gone
     or no longer shared.
   * Decided by Tim: leaving a label, and deleting a label that is shared, ask first.
   * On a card the user only sees through a label, the server refuses "Leave list" (409). The
     dialog names the label and explains the refusal.
7. **Docs and full test run:** CHANGELOG, README, `SYNC_PROTOCOL.md`, seed data.
   **Done 2026-12-25.** Before it, in a commit of its own (decided by Tim): the cursor of a
   delta pull is stored in one transaction with the cards it covers. A reload within 500 ms
   used to lose a card that had just arrived, which made `card-copy.spec.ts` fail now and then.
   The seed data has a label "Family" of `admin`, shared with `user1`, with a card of each.

**Review fixes 2026-12-25**, before the merge:
* A transfer removes private chips of the new owner for labels that are shared or offered to
  somebody. They would have put the card into the label.
* A copy works out its labels under the access lock. The board position goes in the same
  transaction as the last access.
* Status `left`: group shares do not bring a label back to somebody who left it. The owner
  has to share it with the person or with a further group.
* The feed ships accessible cards that are missing from `known`. "Delete forever" is not
  offered on cards that a shared label holds.
* Every tab has its own cursor and never stores a board older than the stored one.

**Second review 2026-12-25** (all PRs since 1.1.2, before 1.2.0-beta.1):
* Ending a group share no longer checks the group scope (labels and cards): an owner who
  has left the group could not end it.
* Group routes take `{group:path}`, so names with slashes work.
* A sync event for many recipients is split into several NOTIFY messages (8000 byte limit).
* Outbox: a position after an item delete is not folded into one queued before it. The
  queued ops of a new heading stay when it is deleted after a section op.

**Third review 2026-12-25** (same scope). Fixed (1, 3 and 4 are in 1.1.2 too):
1. A received text was written back by every device showing it. Only typing is written now.
2. Bulk ops decide on the server which items they touch. After them the device reads the
   items of the card again (`cardsToRereadAfter` in utils/outbox.ts).
3. Outbox: nothing queued before a copy or a bulk op is folded or dropped because of a
   change made after it (`dependsOn`).
4. After a refused item change the items of the card are read again.
5. A public link no longer returns labels somebody else shares with the owner of the card.
6. Ownership transfer and "Move checked items" read what they work on under the access
   lock. Sent twice at once, the transfer answered 500 and the move doubled the items.

Known and left open (Tim's decision):
* Sharing a label with a large group blocks other writes for the whole transaction: 30
  cards and 300 people took 31 s, another write waited up to 25 s.
* A copy keeps the copier's own label if its invites are still open. Accepting one then
  shares the copy.

## Tests

* Backend: every trigger in the table above; combination of direct, group and label access
  in both orders of granting and revoking; a card in two shared labels; the same card
  linked by two people; private links stay private; pending, declined and re-invited;
  group joiners and leavers; one notification per label; feed for gaining, losing and
  offline catch-up; migration on a database with existing shares (SQLite and Postgres).
* A randomised test runs triggers in random order and compares the stored access with one
  computed from scratch.
* vitest: attach rules, refused attach, delta with an ended share, copy.
* E2E: share, see, contribute, revoke in two sessions; invite; offline attach; new card in
  a filtered board.
* Final run: backend on SQLite and Postgres, vitest, E2E in 4 shards.

## Decisions by Tim (2026-12-23)

1. **Label on cards of other people when sharing starts:** stays there as a private chip,
   the cards are not shared.
2. **Copies of a card** stay in the shared label, if the person copying may add cards.
3. **The label owner gets `edit`** on cards that recipients put into the label.
