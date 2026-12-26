# Issue #45: sections with headings inside a card

Branch: `feat/issue-45-headings`. Status: approved 2026-12-22. All packages done 2026-12-23,
not pushed yet; reordering by touch still has to be checked on a real phone.
Builds on [ISSUE_48_SUBITEMS.md](ISSUE_48_SUBITEMS.md).

## Rules

One flat list, no parent id and no section id. All of this lives in the two twin
modules `item_tree.py` and `itemTree.ts`, which always get ALL items of the card.

1. A heading is an item with `kind = "heading"`. Its section is everything below it up
   to the next heading. Items above the first heading form the unnamed section.
2. A heading always counts as level 0 and ends the group above it.
3. The first item of a section has nothing above it to belong to, so it always counts
   as level 0, whatever is stored (today's rule for the first item of a card, applied
   per section). "Indent" is disabled there.
4. A heading is never checked and never counted as an item.
5. When a heading appears, disappears or moves, or items move around it, every item
   whose *effective* level would change by accident gets its level written explicitly.
   Example: heading, then an item stored with indentation 1. Removing the heading must
   not make that item a subitem of the last item of the section above.

## Data model

`checklist_item` gets two columns:

| Column | Type | Default |
|---|---|---|
| `kind` | `VARCHAR`, not null, `item` or `heading` (validated by the API, no native Postgres enum) | `item` |
| `collapsed` | `BOOLEAN`, not null, only meaningful on a heading | `false` |

Migration `0021`: adds both with a server default, so existing rows are filled on
Postgres and SQLite. Skips columns that exist (`create_all` runs before Alembic).
Existing rows keep their `server_seq`: nothing changed for clients, and the frontend
reads a cached row without `kind` as an item.

## API

* Create item: accepts `kind` and `collapsed`. A heading is stored unchecked with
  indentation 0.
* `POST items/set-kind` `{item_id, kind, text?}`: converts in one transaction, including
  the levels of the items below (rule 5) and the text (for the `# ` shortcut). Own
  endpoint instead of a field of the item PATCH, because it changes other items too and
  must not be merged with text edits in the outbox.
* `PATCH item/{id}` accepts `collapsed`. `collapsed` alone needs `check`, `text` needs
  `edit` (same per field rule as `checked_items_collapsed` on public links).
* `items/check-all`, `items/uncheck-all`, `items/delete-checked`: optional body
  `{section_id}`. If that heading is gone, nothing happens. It never falls back to the
  whole card.
* `POST items/delete-section` `{section_id}`: heading and all its items, open and
  checked. "Remove heading only" is the existing item DELETE.
* Public link twins for all of these, same handlers. `section_id` is required there.
* `GET /api/item` (board preview) also returns open and checked counts per heading.
  The board often holds only the first 20 items, and a collapsed heading or the "all
  done" hint would otherwise show wrong numbers.
* Ticking a heading through the state endpoints is ignored, not an error: a queued
  offline tick may meet an item that somebody turned into a heading.

## Every place that reads items

| Place | Behaviour |
|---|---|
| Counts (backend, store, delta merge, snapshot rebuild) | headings never count |
| "Is the card fully loaded" check in `setChecked` | compares items only; headings would make a partial card look complete |
| Note-only card layout | a card with only headings is not note-only |
| Check all, Uncheck all, Delete checked | ignore headings |
| Remove duplicates | ignores headings; still compares across the whole card |
| Suggest existing items | unchanged: only offers checked items, a heading is never one |
| Sort by name | sorts within each section, headings stay in place |
| Checked area | grouped by section with a small title, unnamed section first without one |
| Board preview | a heading uses one row of the limit. The query puts items of collapsed sections last and ships the headings that belong to the shown items |
| Copy card | copies headings with `collapsed` |
| Move checked to new card | copies the headings of the affected sections (expanded), originals stay |
| Copy list as text, Add items from text | headings are `# ` lines in both directions |
| Search | server search already matches the text of every row, so headings are found; hits are highlighted |
| Reminders | nothing to do: they belong to cards, there is no date detection in items |
| Public viewer | same `CardParts` components and plans as the editor |

## Behaviour decided here

* **Collapsing with "separate checked items" off:** hides the checked items of the
  section as well. There is no Checked area to show them in.
* **Enter in a heading** does the same as "+". **Backspace in an empty heading** turns it
  into an item.
* **"All done"** needs at least one item: an empty section is not done.
* **Dragging a heading:** all item rows fold away during the drag, so only headings
  remain and every possible place is a section border. A drop above the unnamed section
  lands below it. The only heading of a card would then have nowhere to go, so it is
  dragged alone, between the items, which all stay in view. Folding is animated
  (`composables/useDragFold.ts`): padding replaces the lost height, so the heading stays
  under the pointer. Meanwhile every heading shows its item count. The FormKit library stays; if this does not work with it, stop and
  ask Tim.
* **Half loaded card offline:** moving a section is refused with a notice, because
  unknown items would be left behind in the wrong section.

## Offline

Each action is one outbox op. New kinds: `bulk_set_kind`, `bulk_delete_section`; the
section variants reuse the existing bulk kinds with a body. All act as a barrier, so
later edits are not folded into earlier ones. `kind` and `collapsed` become guarded
fields, and every value sent is registered as an own write (no false "edited
elsewhere").

## Work packages (one local commit each)

1. **Backend:** columns, migration 0021, `item_tree.py`, endpoints, counts, preview
   query, copy and move, `openapi.json` and frontend types.
2. **Frontend rules and offline:** `itemTree.ts`, `itemBulk.ts`, `cardCopy.ts`, text
   import, outbox, delta merge, item store.
3. **Interface:** heading row, "Add heading", `# ` shortcut, item and heading menus,
   collapsing, Checked area titles, board preview, section drag, public viewer.
4. **Docs and full test run:** CHANGELOG, README, `SYNC_PROTOCOL.md`, phone checklist.

## Tests

* Shared outline test cases for both tree modules, so the twins are checked against the
  same expectations.
* Backend: migration on a database with existing rows (SQLite and Postgres), convert in
  both directions, section bulk actions, missing heading, permissions, public twins,
  preview window and counts, copy and move, delta feed (`server_seq`).
* vitest: planning of drops and section moves, sorting, text round trip, outbox order,
  guards and own writes, counts.
* E2E: create and convert, collapse with sync to a second session, section drag, section
  menu, offline round trip, Checked area, board preview, public link per permission.
* Final run: backend on SQLite and Postgres, vitest, E2E in 4 shards in separate copies.
* Not automatable: reordering by touch, goes on the phone checklist.

## Decisions by Tim (2026-12-22)

1. **Subitems of an item that becomes a heading** become normal items of the new
   section, as when their item is deleted.
2. **Sort by name** sorts within each section, headings stay in place.
3. **A checked item that becomes a heading** loses its tick and stays in place.
4. **Board preview limit:** a heading uses one row of the limit, so cards keep their
   height, but is not counted in "+ N items".
5. **Item dropped on or right below a collapsed heading** becomes the first item of that
   section and disappears into it; the heading's number goes up.
6. **Collapsing without write access** is not possible: view-only visitors and
   collaborators see the shared state and get no toggle. From `check` up they can
   toggle it, for everybody.
7. **Text:** "Copy list as text" writes `# Heading` with the section's items below it
   (open first when separated). "Add items from text" reads `# ` lines as headings.
8. **Adding to a collapsed section** unfolds it, for everybody.
