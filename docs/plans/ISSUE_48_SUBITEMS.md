# Issue #48: subitems (one level of indentation)

Branch: `feat/issue-48-subitems`. Status: done 2026-12-22.

## Rules

One flat list, no parent id. A subitem (`position.indentation` 1) belongs to the
nearest level 0 item above it; the first item of a card always counts as level 0.
The rules live in one pure module per side, exact twins:
`backend/checkcheckserver/item_tree.py` and `frontend/utils/itemTree.ts`. The
frontend module also plans the position writes of every action (`planDrop`,
`planIndent`, ...), so the authed card and the public viewer share them.

All functions take ALL items of the card, never just the shown list: a subitem and
its item can be in different lists when checked items are separated.

## Decisions

- **Drag and drop library stays.** While an item is dragged its subitems are folded
  away (`v-show`, one tick after dragstart, or the browser cancels the drag); the
  drop position of the group is computed from the shown order. After every drop the
  list resets to its source, because a drop inside a group may change nothing.
- **Ops.** Indent and outdent are one plain position PATCH. A group tick is one
  `bulk_set_checked`, a group move one `bulk_set_positions`. `set-checked` always
  includes the subitems the server knows, so a tick on a half loaded board preview
  is complete. Both skip items that are gone.
- **Outbox.** An edit is no longer folded into one queued before a bulk op of the
  same card (it would replay before it and lose). A queued indent survives the
  delete of its item, since it decides who the subitems below belong to.
- **Delete.** The server outdents what an item leaves behind (delete, delete ticked,
  remove duplicates, move checked). The client also sends the outdent itself before
  a single delete: if the item was never sent, the server never sees the delete.
- **Indent with hidden checked items in between:** the item attaches to the item
  above it in the list the user sees, and moves up past the hidden ones.
- **Board preview:** `GET /api/item` also ships the checked item an open subitem in
  the window belongs to, so an item list can exceed `limit_per_checklist`.
- **Sort by name** (not in the issue): sorts groups, and subitems within them.
- **Multi-line paste:** #24 became "Add items from text", which appends at the end,
  so its items are normal items like those of "Add item".
- **Copy list as text** stays flat.

## For #45 (headings)

"Turn into heading" goes into `menuItems` in `CardParts/ItemRow.vue`. A heading has
to end a group in both tree modules and to disable "Indent" right below it.

## Not covered by automated tests

Reordering by touch (see the header of `touch-movement.spec.ts`): check on a phone.
