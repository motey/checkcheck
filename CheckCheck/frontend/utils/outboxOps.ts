// ── Item outbox-op builders (WI-8) ───────────────────────────────────────────
//
// Maps the checklist-item REST endpoints to the WI-7 outbox op shape
// (`OutboxOpInput`). WI-7 deliberately shipped no builders; this is the first
// batch (items). WI-9 reuses/extends it for positions and the checklist store.
//
// Keeping these in one framework-free module (no Nuxt/Vue/idb imports) means the
// optimistic store actions stay readable — they mutate local state and hand a
// built op to `useOutbox().enqueue(...)` — and the mapping is unit-testable in
// plain vitest.
//
// `path` is the openFetch path *template* with `pathParams` filling the braces
// (the shape `$checkapi` takes and the outbox transport replays), matching how
// stores/checklist_item.ts calls the endpoints on the legacy path.

import { Decimal } from "decimal.js";
import type { OutboxOpInput, OutboxOpKind } from "@/utils/outbox";

const ITEM_COLLECTION_PATH = "/api/checklist/{checklist_id}/item";
const ITEM_PATH = "/api/checklist/{checklist_id}/item/{checklist_item_id}";
const ITEM_STATE_PATH = "/api/checklist/{checklist_id}/item/{checklist_item_id}/state";
const ITEM_POSITION_PATH = "/api/checklist/{checklist_id}/item/{checklist_item_id}/position";
const ITEMS_UNCHECK_ALL_PATH = "/api/checklist/{checklist_id}/items/uncheck-all";
const ITEMS_CHECK_ALL_PATH = "/api/checklist/{checklist_id}/items/check-all";
const ITEMS_DELETE_CHECKED_PATH = "/api/checklist/{checklist_id}/items/delete-checked";
const ITEMS_SORT_BY_NAME_PATH = "/api/checklist/{checklist_id}/items/sort-by-name";
const ITEMS_REMOVE_DUPLICATES_PATH = "/api/checklist/{checklist_id}/items/remove-duplicates";

const ITEMS_SET_CHECKED_PATH = "/api/checklist/{checklist_id}/items/set-checked";
const ITEMS_SET_KIND_PATH = "/api/checklist/{checklist_id}/items/set-kind";
const ITEMS_DELETE_SECTION_PATH = "/api/checklist/{checklist_id}/items/delete-section";
const ITEMS_SET_POSITIONS_PATH = "/api/checklist/{checklist_id}/items/set-positions";

const CHECKLIST_COLLECTION_PATH = "/api/checklist";
const CHECKLIST_PATH = "/api/checklist/{checklist_id}";
const CHECKLIST_POSITION_PATH = "/api/checklist/{checklist_id}/position";
const CHECKLIST_LABEL_PATH = "/api/checklist/{checklist_id}/label/{label_id}";
const CHECKLIST_IMAGE_COLLECTION_PATH = "/api/checklist/{checklist_id}/image";
const CHECKLIST_IMAGE_PATH = "/api/checklist/{checklist_id}/image/{image_id}";
const CHECKLIST_DUPLICATE_PATH = "/api/checklist/{checklist_id}/duplicate";
const CHECKLIST_MOVE_CHECKED_PATH = "/api/checklist/{checklist_id}/items/move-checked";

/**
 * The step between two client-appended item indices (WI-8 decision).
 *
 * Online, the server assigns `position.index` on create. Offline there is no
 * response, so `create` synthesises an append index: `max(existing index) +
 * ITEM_INDEX_STEP`. This is the *minimal* placement WI-8 needs — a new item
 * lands at the end of the list and the binary-search insert
 * (`_insertNewAtCorrectIndex`) stays correct because the value is numeric and
 * larger than every existing one. Full fractional-index reordering (mid-list
 * insert, drag) is WI-9; this is not that.
 */
export const ITEM_INDEX_STEP = 1;

/**
 * The append index for a new item: one step past the largest existing index, or
 * the first step for an empty list. Pure and numeric so the store's binary
 * search over `position.index` keeps working offline.
 */
export function nextItemIndex(
  items: ReadonlyArray<{ position?: { index?: number | null } }>
): number {
  let max = 0;
  let seen = false;
  for (const it of items) {
    const idx = it?.position?.index;
    if (typeof idx === "number" && (!seen || idx > max)) {
      max = idx;
      seen = true;
    }
  }
  return seen ? max + ITEM_INDEX_STEP : ITEM_INDEX_STEP;
}

/**
 * The gap the server leaves when an item/checklist is dropped at either end of a
 * list (`move/{above,under}` with no neighbour). Mirrors the backend's
 * `decimal.Decimal("0.4")` so a client-computed offline reorder lands on the same
 * fractional key the server would have assigned online. Kept as a string so
 * decimal.js parses it exactly (not the lossy `0.4` binary float).
 */
export const POSITION_END_GAP = "0.4";

/**
 * The fractional index for an entity dropped **between** two neighbours (whose
 * current indices are `before` < `after`). This is the client-side twin of the
 * server's `move/{above,under}` math (routes_checklist_item_pos.py /
 * routes_checklist_position.py): the midpoint of two present neighbours, or one
 * `POSITION_END_GAP` past the single neighbour when dropping at an end. Computed
 * with decimal.js so repeated mid-list inserts stay exact instead of drifting on
 * binary-float rounding — the resulting number is PATCHed verbatim (the plain
 * position endpoint stores whatever index it is given), so the client and server
 * converge on the same key.
 *
 * `before` / `after` are the index *values* of the neighbours bracketing the
 * target slot (`null` = that side is the end of the list). Both `null` (a
 * one-element list, so nothing to order against) yields `0`.
 */
export function fractionalIndexBetween(
  before: number | null | undefined,
  after: number | null | undefined
): number {
  const hasBefore = typeof before === "number" && Number.isFinite(before);
  const hasAfter = typeof after === "number" && Number.isFinite(after);
  if (hasBefore && hasAfter) {
    return new Decimal(before as number).plus(after as number).div(2).toNumber();
  }
  if (hasBefore) return new Decimal(before as number).plus(POSITION_END_GAP).toNumber();
  if (hasAfter) return new Decimal(after as number).minus(POSITION_END_GAP).toNumber();
  return 0;
}

/**
 * `count` ascending fractional indices for a block of items (an item with its
 * subitems) dropped into ONE slot: evenly spread between the two neighbours, or
 * `POSITION_END_GAP` apart past a single neighbour. One item gets exactly
 * `fractionalIndexBetween`.
 */
export function fractionalIndicesBetween(
  before: number | null | undefined,
  after: number | null | undefined,
  count: number
): number[] {
  if (count === 1) return [fractionalIndexBetween(before, after)];
  const hasBefore = typeof before === "number" && Number.isFinite(before);
  const hasAfter = typeof after === "number" && Number.isFinite(after);
  const gap = new Decimal(POSITION_END_GAP);
  const step = hasBefore && hasAfter ? new Decimal(after).minus(before).div(count + 1) : gap;
  const start = hasBefore ? new Decimal(before) : hasAfter ? new Decimal(after).minus(gap.times(count + 1)) : gap.neg();
  return Array.from({ length: count }, (_, i) => start.plus(step.times(i + 1)).toNumber());
}

/** Body for a client-generated item create — carries the client `id` (protocol §8). */
export interface ItemCreateOpBody {
  text?: string | null;
  kind?: "item" | "heading";
  collapsed?: boolean;
  position?: { index: number; indentation?: number | null };
  state?: { checked?: boolean };
}

/**
 * `POST /api/checklist/{id}/item` with a client-supplied `id`, so a replay is an
 * idempotent no-op (returns the existing row) rather than a duplicate.
 */
export function itemCreateOp(
  checkListId: string,
  itemId: string,
  body: ItemCreateOpBody
): OutboxOpInput {
  return {
    entityType: "item",
    entityId: itemId,
    kind: "create",
    request: {
      method: "post",
      path: ITEM_COLLECTION_PATH,
      pathParams: { checklist_id: checkListId },
      body: { ...body, id: itemId },
    },
  };
}

/** `PATCH /api/checklist/{id}/item/{itemId}` — text, or folding a section. Replay-safe LWW. */
export function itemUpdateOp(
  checkListId: string,
  itemId: string,
  body: { text?: string | null; collapsed?: boolean }
): OutboxOpInput {
  return {
    entityType: "item",
    entityId: itemId,
    kind: "update",
    request: {
      method: "patch",
      path: ITEM_PATH,
      pathParams: { checklist_id: checkListId, checklist_item_id: itemId },
      body: { ...body },
    },
  };
}

/** `PATCH /api/checklist/{id}/item/{itemId}/state` — check/uncheck. Replay-safe LWW. */
export function itemStateOp(
  checkListId: string,
  itemId: string,
  body: { checked: boolean }
): OutboxOpInput {
  return {
    entityType: "item",
    entityId: itemId,
    kind: "state",
    request: {
      method: "patch",
      path: ITEM_STATE_PATH,
      pathParams: { checklist_id: checkListId, checklist_item_id: itemId },
      body: { ...body },
    },
  };
}

/** `DELETE /api/checklist/{id}/item/{itemId}` — tombstone. Re-issuing is idempotent. */
export function itemDeleteOp(checkListId: string, itemId: string): OutboxOpInput {
  return {
    entityType: "item",
    entityId: itemId,
    kind: "delete",
    request: {
      method: "delete",
      path: ITEM_PATH,
      pathParams: { checklist_id: checkListId, checklist_item_id: itemId },
    },
  };
}

/**
 * `PATCH /api/checklist/{id}/item/{itemId}/position` — a plain position write
 * (WI-9). Offline reorder computes the fractional `index` client-side
 * (`fractionalIndexBetween`) and enqueues this instead of the legacy
 * `move/{above,under}` PUT, since those recompute the index server-side and can't
 * run offline. `kind:"position"` is coalescable — successive drags of the same
 * item collapse to the final index (LWW), so only one PATCH is ever sent.
 */
export function itemPositionOp(
  checkListId: string,
  itemId: string,
  body: { index?: number; indentation?: number }
): OutboxOpInput {
  return {
    entityType: "item",
    entityId: itemId,
    kind: "position",
    request: {
      method: "patch",
      path: ITEM_POSITION_PATH,
      pathParams: { checklist_id: checkListId, checklist_item_id: itemId },
      body: { ...body },
    },
  };
}

// ── Bulk item-operation builders ─────────────────────────────────────────────
//
// Card-level bulk operations (check / uncheck all, delete checked, sort by name,
// remove duplicates), each modelled as ONE outbox op replayed against a dedicated server endpoint
// (the server operates on its current item set, so the client never has to hold
// all items). `entityType: "item"` reuses the existing item plumbing with no
// engine edits:
//   • `isChecklistChild` / `pendingChecklistIds` read `pathParams.checklist_id`,
//     so the per-card "unsynced" badge lights up and a card-create cancel drops
//     a queued bulk op — no change needed.
//   • `partitionResync` keeps the op while its card exists (`entityId =
//     checkListId`) — no change needed.
//   • `coalesce` never merges these kinds (not COALESCABLE, not create/delete),
//     so they append in order — REQUIRED, since the two ops are order-dependent.
// `entityId` is the CARD id (not an item id): the op targets the whole card, and
// partitionResync's `existsAfterResync(entityId)` then holds while the card lives.

/** One card-level bulk op: `POST {path}` for the card. */
function bulkItemsOp(
  checkListId: string,
  kind: OutboxOpKind,
  path: string,
  body?: Record<string, unknown>
): OutboxOpInput {
  return {
    entityType: "item",
    entityId: checkListId,
    kind,
    request: {
      method: "post",
      path,
      pathParams: { checklist_id: checkListId },
      ...(body ? { body } : {}),
    },
  };
}

/** Limits a bulk op to one section. If its heading is gone by then, nothing happens. */
function sectionBody(sectionId?: string): Record<string, unknown> | undefined {
  return sectionId ? { section_id: sectionId } : undefined;
}

/**
 * `POST /api/checklist/{id}/items/uncheck-all` — uncheck every checked item of the
 * card (or of one section) in one server-side operation. Idempotent on replay (nothing left to
 * uncheck). Append-only in the outbox (see `OutboxOpKind`). `itemIds` are the loaded
 * items it changes, see `OutboxOp.itemIds`.
 */
export function itemsUncheckAllOp(checkListId: string, sectionId?: string, itemIds?: string[]): OutboxOpInput {
  return { ...bulkItemsOp(checkListId, "bulk_uncheck", ITEMS_UNCHECK_ALL_PATH, sectionBody(sectionId)), itemIds };
}

/** `POST /api/checklist/{id}/items/check-all`: the counterpart of uncheck-all. */
export function itemsCheckAllOp(checkListId: string, sectionId?: string, itemIds?: string[]): OutboxOpInput {
  return { ...bulkItemsOp(checkListId, "bulk_check", ITEMS_CHECK_ALL_PATH, sectionBody(sectionId)), itemIds };
}

/**
 * `POST /api/checklist/{id}/items/delete-checked` — soft-delete every checked item
 * of the card (or of one section) in one server-side operation. Idempotent on replay
 * (already-tombstoned items are skipped; "delete whatever is checked now"
 * semantics). Append-only in the outbox (see `OutboxOpKind`).
 */
export function itemsDeleteCheckedOp(checkListId: string, sectionId?: string): OutboxOpInput {
  return bulkItemsOp(checkListId, "bulk_delete_checked", ITEMS_DELETE_CHECKED_PATH, sectionBody(sectionId));
}

/**
 * `POST /api/checklist/{id}/items/sort-by-name`: rewrite every item's position to
 * A to Z order (`rank + 1`, rule in utils/itemBulk.ts). Sorts whatever the server
 * holds at replay time; a replay over a sorted card is a no-op.
 */
export function itemsSortByNameOp(checkListId: string): OutboxOpInput {
  return bulkItemsOp(checkListId, "bulk_sort_by_name", ITEMS_SORT_BY_NAME_PATH);
}

/**
 * `POST /api/checklist/{id}/items/remove-duplicates`: soft-delete duplicate items
 * (rule in utils/itemBulk.ts). Removes whatever is duplicated at replay time; a
 * replay finds nothing left to remove.
 */
export function itemsRemoveDuplicatesOp(checkListId: string): OutboxOpInput {
  return bulkItemsOp(checkListId, "bulk_remove_duplicates", ITEMS_REMOVE_DUPLICATES_PATH);
}

/**
 * `POST /api/checklist/{id}/items/set-checked`: tick or untick an item together
 * with its subitems (issue #48). The ids say what changed locally; the server also
 * includes subitems the client had not loaded. Items gone by then are skipped.
 */
export function itemsSetCheckedOp(checkListId: string, itemIds: string[], checked: boolean): OutboxOpInput {
  return bulkItemsOp(checkListId, "bulk_set_checked", ITEMS_SET_CHECKED_PATH, { item_ids: itemIds, checked });
}

/**
 * `POST /api/checklist/{id}/items/set-positions`: several position writes as one
 * op, e.g. an item dragged together with its subitems. Values are stored verbatim,
 * omitted fields stay, items gone by then are skipped.
 */
export function itemsSetPositionsOp(
  checkListId: string,
  items: ReadonlyArray<{ id: string; index?: number; indentation?: number }>
): OutboxOpInput {
  return bulkItemsOp(checkListId, "bulk_set_positions", ITEMS_SET_POSITIONS_PATH, { items: [...items] });
}

/**
 * `POST /api/checklist/{id}/items/set-kind`: turn an item into a heading or back. A
 * bulk op, not a field of the item update, because it also changes the levels of the
 * items below, so its place among the other queued writes matters.
 */
export function itemsSetKindOp(
  checkListId: string,
  itemId: string,
  kind: "item" | "heading",
  text?: string
): OutboxOpInput {
  return bulkItemsOp(checkListId, "bulk_set_kind", ITEMS_SET_KIND_PATH, {
    item_id: itemId,
    kind,
    ...(text === undefined ? {} : { text }),
  });
}

/** `POST /api/checklist/{id}/items/delete-section`: a heading and all items below it. */
export function itemsDeleteSectionOp(checkListId: string, sectionId: string): OutboxOpInput {
  return bulkItemsOp(checkListId, "bulk_delete_section", ITEMS_DELETE_SECTION_PATH, sectionBody(sectionId));
}

// ── Checklist outbox-op builders (WI-9) ──────────────────────────────────────
//
// The checklist store's twin of the item builders above: create (client UUID) /
// update (name/text/color) / delete / position (index/pinned/archived). Same op
// shape and same replay-idempotency guarantee — a `create` carries the client id
// (protocol §8), edits/positions are LWW-coalescable, a `delete` is a tombstone.

/** Body for a client-generated checklist create — carries the client `id` (protocol §8). */
export interface ChecklistCreateOpBody {
  name?: string | null;
  text?: string | null;
  color_id?: string | null;
  position?: { index?: number; pinned?: boolean; archived?: boolean };
}

/**
 * `POST /api/checklist` with a client-supplied `id`, so a replay returns the
 * existing card instead of duplicating it (protocol §8 / WI-3). We send an
 * explicit `position.index` so the server stores the same index the board is
 * already showing (omitting it makes the server compute `highest + 0.4` at replay
 * time, which could diverge from the optimistic placement).
 */
export function checklistCreateOp(checkListId: string, body: ChecklistCreateOpBody): OutboxOpInput {
  return {
    entityType: "checklist",
    entityId: checkListId,
    kind: "create",
    request: {
      method: "post",
      path: CHECKLIST_COLLECTION_PATH,
      body: { ...body, id: checkListId },
    },
  };
}

/** `PATCH /api/checklist/{id}` — content edit (name/text/color). Replay-safe LWW. */
export function checklistUpdateOp(
  checkListId: string,
  body: {
    name?: string | null;
    text?: string | null;
    color_id?: string | null;
    checked_items_seperated?: boolean | null;
    checked_items_collapsed?: boolean | null;
    suggest_existing_items?: boolean | null;
  }
): OutboxOpInput {
  return {
    entityType: "checklist",
    entityId: checkListId,
    kind: "update",
    request: {
      method: "patch",
      path: CHECKLIST_PATH,
      pathParams: { checklist_id: checkListId },
      body: { ...body },
    },
  };
}

/** `DELETE /api/checklist/{id}` — permanent delete. Re-issuing is idempotent. */
export function checklistDeleteOp(checkListId: string): OutboxOpInput {
  return {
    entityType: "checklist",
    entityId: checkListId,
    kind: "delete",
    request: {
      method: "delete",
      path: CHECKLIST_PATH,
      pathParams: { checklist_id: checkListId },
    },
  };
}

/**
 * `PATCH /api/checklist/{id}/position` — index (reorder), pinned or archived
 * (archive lives on the position row). Offline reorder computes the fractional
 * `index` with `fractionalIndexBetween`; archive/pin just flip their flag. LWW-
 * coalescable so a flurry of drags/toggles collapses to the final position.
 */
export function checklistPositionOp(
  checkListId: string,
  body: { index?: number; pinned?: boolean; archived?: boolean }
): OutboxOpInput {
  return {
    entityType: "checklist",
    entityId: checkListId,
    kind: "position",
    request: {
      method: "patch",
      path: CHECKLIST_POSITION_PATH,
      pathParams: { checklist_id: checkListId },
      body: { ...body },
    },
  };
}

// ── Card copy builders (duplicate, move checked items) ───────────────────────
//
// Both actions create a NEW card from a source card in one server call. The op
// is keyed on the new card (`entityType: "checklist"`, `entityId` = the new id)
// so the engine treats it as that card's create (see `isCardCopyKind` in
// utils/outbox.ts: it keeps the optimistic card out of `known=` until it drains,
// item ops queued on the new card cascade with it, and a resync keeps it while
// the source exists). `pathParams.checklist_id` is the source card.
//
// The body carries the client id of the new card (a replay returns the first
// copy instead of copying again), its board slot, and the ids the client gave
// the copies of the items it holds, so the delta pull updates those rows in place.

/** Body of a card copy op (the generated `CheckListCopyRequest`). */
export interface CardCopyOpBody {
  position?: { index: number; pinned?: boolean };
  item_ids?: Record<string, string>;
  image_ids?: Record<string, string>;
}

function cardCopyOp(
  kind: "duplicate" | "move_checked",
  path: string,
  sourceId: string,
  newId: string,
  body: CardCopyOpBody
): OutboxOpInput {
  return {
    entityType: "checklist",
    entityId: newId,
    kind,
    request: {
      method: "post",
      path,
      pathParams: { checklist_id: sourceId },
      body: { ...body, id: newId },
    },
  };
}

/** `POST /api/checklist/{id}/duplicate`: copy a card with all items, unchecked. */
export function checklistDuplicateOp(sourceId: string, newId: string, body: CardCopyOpBody): OutboxOpInput {
  return cardCopyOp("duplicate", CHECKLIST_DUPLICATE_PATH, sourceId, newId, body);
}

/** `POST /api/checklist/{id}/items/move-checked`: move the checked items to a new card. */
export function checklistMoveCheckedOp(sourceId: string, newId: string, body: CardCopyOpBody): OutboxOpInput {
  return cardCopyOp("move_checked", CHECKLIST_MOVE_CHECKED_PATH, sourceId, newId, body);
}

// ── Image builders (issue #49) ───────────────────────────────────────────────
//
// The body of the upload is not in the op: the photo is in utils/photoDb.ts under the
// image id, and the transport (composables/useOutbox.ts) adds it.

/** `POST /api/checklist/{id}/image?id=&index=`: a replay returns the existing image. */
export function imageCreateOp(checkListId: string, imageId: string, index: number): OutboxOpInput {
  return {
    entityType: "image",
    entityId: imageId,
    kind: "create",
    request: {
      method: "post",
      path: CHECKLIST_IMAGE_COLLECTION_PATH,
      pathParams: { checklist_id: checkListId },
      query: { id: imageId, index },
    },
  };
}

/** `PATCH /api/checklist/{id}/image/{imageId}`: move it. The last move wins. */
export function imagePositionOp(checkListId: string, imageId: string, index: number): OutboxOpInput {
  return {
    entityType: "image",
    entityId: imageId,
    kind: "position",
    request: {
      method: "patch",
      path: CHECKLIST_IMAGE_PATH,
      pathParams: { checklist_id: checkListId, image_id: imageId },
      body: { index },
    },
  };
}

/** `DELETE /api/checklist/{id}/image/{imageId}`. Repeating it is not an error. */
export function imageDeleteOp(checkListId: string, imageId: string): OutboxOpInput {
  return {
    entityType: "image",
    entityId: imageId,
    kind: "delete",
    request: {
      method: "delete",
      path: CHECKLIST_IMAGE_PATH,
      pathParams: { checklist_id: checkListId, image_id: imageId },
    },
  };
}

// ── Checklist⇄label association builders (WI-9) ───────────────────────────────
//
// Attaching/detaching a label to a card is a membership toggle, not a label-CRUD
// op (label create/update/delete stay online — WI-12). The op's entity is the
// (checklist, label) PAIR: `entityId = "{checklistId}:{labelId}"` so an
// attach-then-detach of the same pair cancels via the outbox's create/delete
// coalesce (rule 2), while toggles on other pairs are independent. Both endpoints
// are idempotent (PUT upserts the link, DELETE is a no-op if absent), so replay
// is safe.

/** The composite entity id keying a single checklist⇄label association op. */
export function checklistLabelKey(checkListId: string, labelId: string): string {
  return `${checkListId}:${labelId}`;
}

/** `PUT /api/checklist/{id}/label/{labelId}` — attach a label (idempotent upsert). */
export function checklistLabelAddOp(checkListId: string, labelId: string): OutboxOpInput {
  return {
    entityType: "label",
    entityId: checklistLabelKey(checkListId, labelId),
    kind: "create",
    request: {
      method: "put",
      path: CHECKLIST_LABEL_PATH,
      pathParams: { checklist_id: checkListId, label_id: labelId },
    },
  };
}

/** `DELETE /api/checklist/{id}/label/{labelId}` — detach a label. Cancels a queued attach. */
export function checklistLabelRemoveOp(checkListId: string, labelId: string): OutboxOpInput {
  return {
    entityType: "label",
    entityId: checklistLabelKey(checkListId, labelId),
    kind: "delete",
    request: {
      method: "delete",
      path: CHECKLIST_LABEL_PATH,
      pathParams: { checklist_id: checkListId, label_id: labelId },
    },
  };
}
