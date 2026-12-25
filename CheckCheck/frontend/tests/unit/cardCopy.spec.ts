// Card copy actions ("Duplicate card", "Move checked items to new card"):
// the pure optimistic plan, the op builders, and the outbox engine rules for the
// two new op kinds. The store wiring has its own spec (cardCopyStore.spec.ts).
import { describe, it, expect } from "vitest";
import { planCardCopy, planCopyPlacement, suffixedName, type CardCopySource, type PlacementCard } from "@/utils/cardCopy";
import {
  checklistDuplicateOp,
  checklistLabelAddOp,
  checklistLabelRemoveOp,
  checklistMoveCheckedOp,
  checklistUpdateOp,
  itemCreateOp,
  itemDeleteOp,
  itemStateOp,
  itemUpdateOp,
} from "@/utils/outboxOps";
import {
  affectsSidebarCounts,
  coalesce,
  opOwnWrites,
  partitionResync,
  pendingChecklistIds,
  queuedCreateIds,
  type OutboxOp,
  type OutboxOpInput,
} from "@/utils/outbox";

const NOW = "2026-11-14T10:00:00.000Z";

function item(id: string, index: number, checked: boolean, indentation = 0): CheckListItemType {
  return {
    id,
    checklist_id: "src",
    text: `text ${id}`,
    updated_at: NOW,
    position: { index, indentation, updated_at: NOW },
    state: { checked, updated_at: NOW },
  } as CheckListItemType;
}

function sourceCard(): CheckListType {
  return {
    id: "src",
    name: "Packing list",
    text: "notes",
    color_id: "blue",
    color: { id: "blue", display_name: "Blue" },
    checked_items_seperated: false,
    checked_items_collapsed: true,
    suggest_existing_items: false,
    owner_id: "someone-else",
    my_permission: "edit",
    updated_at: NOW,
    position: { index: 3, pinned: true, archived: false, checked_items_collapsed: true, updated_at: NOW },
    labels: [{ id: "lbl", display_name: "trips" }],
  } as unknown as CheckListType;
}

function source(over: Partial<CardCopySource> = {}): CardCopySource {
  return {
    card: sourceCard(),
    items: [item("a", 1, true), item("b", 2, false, 1), item("c", 3, true)],
    fullyLoaded: true,
    counts: { total: 3, checked: 2, unchecked: 1 },
    ...over,
  };
}

function ids() {
  let n = 0;
  return () => `copy-${++n}`;
}

const opts = () => ({ newId: "new", ownerId: "me", index: 42, pinned: false, now: NOW, newItemId: ids() });

function op(seq: number, input: OutboxOpInput): OutboxOp {
  return { ...input, seq, opId: `op${seq}`, enqueuedAt: seq, attempts: 0 };
}

function checklistDelete(id: string): OutboxOpInput {
  return {
    entityType: "checklist",
    entityId: id,
    kind: "delete",
    request: { method: "delete", path: "/api/checklist/{checklist_id}", pathParams: { checklist_id: id } },
  };
}

// ── suffixedName ─────────────────────────────────────────────────────────────

describe("suffixedName", () => {
  it("appends the suffix, and stands alone for an empty title", () => {
    expect(suffixedName("Packing list", "(copy)")).toBe("Packing list (copy)");
    expect(suffixedName("  Shopping ", "(done)")).toBe("Shopping (done)");
    expect(suffixedName("", "(copy)")).toBe("(copy)");
    expect(suffixedName(null, "(done)")).toBe("(done)");
  });
});

// ── planCardCopy ─────────────────────────────────────────────────────────────

describe("planCardCopy: duplicate", () => {
  it("copies the card fields and every loaded item, all unchecked, in order", () => {
    const plan = planCardCopy("duplicate", source(), opts());

    expect(plan.card).toMatchObject({
      id: "new",
      name: "Packing list (copy)",
      text: "notes",
      color_id: "blue",
      checked_items_seperated: false,
      suggest_existing_items: false,
      owner_id: "me",
      my_permission: "owner",
      position: { index: 42, pinned: false, archived: false },
    });
    expect(plan.card.labels.map((l) => l.id)).toEqual(["lbl"]);
    expect(plan.items.map((i) => i.text)).toEqual(["text a", "text b", "text c"]);
    expect(plan.items.every((i) => i.state.checked === false)).toBe(true);
    expect(plan.items.every((i) => i.checklist_id === "new")).toBe(true);
    expect(plan.items.map((i) => i.position.indentation)).toEqual([0, 1, 0]);
    // The client ids of the copies, keyed by source id, go to the server.
    expect(plan.itemIds).toEqual({ a: "copy-1", b: "copy-2", c: "copy-3" });
    expect(plan.items.map((i) => i.id)).toEqual(["copy-1", "copy-2", "copy-3"]);
    expect(plan.counts).toEqual({ total: 3, checked: 0, unchecked: 3 });
    expect(plan.fullyLoaded).toBe(true);
    expect(plan.movedSourceItemIds.size).toBe(0);
  });

  it("for a preview-only source keeps the whole card's counts and stays a preview", () => {
    const plan = planCardCopy(
      "duplicate",
      source({ items: [item("a", 1, false)], fullyLoaded: false, counts: { total: 40, checked: 5, unchecked: 35 } }),
      opts()
    );
    expect(plan.items).toHaveLength(1);
    expect(plan.counts).toEqual({ total: 40, checked: 0, unchecked: 40 });
    expect(plan.fullyLoaded).toBe(false);
  });
});

describe("planCardCopy: placement", () => {
  it("takes the index and pin state it is given", () => {
    const plan = planCardCopy("duplicate", source(), { ...opts(), index: 2.5, pinned: true });
    expect(plan.card.position).toMatchObject({ index: 2.5, pinned: true, archived: false });
  });
});

// ── planCopyPlacement ────────────────────────────────────────────────────────

describe("planCopyPlacement", () => {
  const c = (id: string, index: number, pinned = false, archived = false): PlacementCard => ({
    id,
    position: { index, pinned, archived },
  });

  it("goes between the source and the next card in reading order (next lower index)", () => {
    const board = [c("a", 10), c("src", 8), c("b", 4), c("d", 1)];
    expect(planCopyPlacement(board[1]!, board, { complete: false })).toEqual({ index: 6, pinned: false });
  });

  it("ignores card order in the input, other sections and archived cards", () => {
    const board = [c("d", 1), c("pinned-between", 6, true), c("archived-between", 7, false, true), c("b", 4), c("src", 8)];
    expect(planCopyPlacement(c("src", 8), board, { complete: false })).toEqual({ index: 6, pinned: false });
  });

  it("a pinned source keeps the copy in the pinned section", () => {
    const board = [c("src", 8, true), c("p2", 7, true), c("n", 7.9)];
    expect(planCopyPlacement(board[0]!, board, { complete: false })).toEqual({ index: 7.5, pinned: true });
  });

  it("after the last card: an end gap on a complete board, a small step otherwise", () => {
    const board = [c("a", 10), c("src", 8)];
    expect(planCopyPlacement(board[1]!, board, { complete: true })).toEqual({ index: 7.6, pinned: false });
    expect(planCopyPlacement(board[1]!, board, { complete: false })).toEqual({ index: 7.9999, pinned: false });
  });

  it("stays exact on decimal indexes (no binary float drift)", () => {
    const board = [c("src", 0.3), c("b", 0.1)];
    expect(planCopyPlacement(board[0]!, board, { complete: false }).index).toBe(0.2);
  });

  it("a copy of an archived card goes to the top of the board, unpinned", () => {
    const board = [c("a", 10, true), c("b", 4)];
    expect(planCopyPlacement(c("src", 8, true, true), board, { complete: true })).toEqual({
      index: 10.4,
      pinned: false,
    });
    expect(planCopyPlacement(c("src", 8, false, true), [], { complete: true })).toEqual({ index: 0, pinned: false });
  });
});

describe("planCardCopy: move checked", () => {
  it("takes only the checked items, still checked, and marks them as leaving the source", () => {
    const plan = planCardCopy("move_checked", source(), opts());

    expect(plan.card.name).toBe("Packing list (done)");
    expect(plan.items.map((i) => i.text)).toEqual(["text a", "text c"]);
    expect(plan.items.every((i) => i.state.checked)).toBe(true);
    expect(plan.itemIds).toEqual({ a: "copy-1", c: "copy-2" });
    expect([...plan.movedSourceItemIds].sort()).toEqual(["a", "c"]);
    expect(plan.counts).toEqual({ total: 2, checked: 2, unchecked: 0 });
  });

  it("keeps ticked groups and turns a subitem whose item stays behind into an item", () => {
    const items = [item("A", 1, true), item("a", 2, true, 1), item("B", 3, false), item("b", 4, true, 1)];
    const plan = planCardCopy("move_checked", { ...source(), items }, opts());
    expect(plan.items.map((i) => i.position.indentation)).toEqual([0, 1, 0]);
  });
});

// ── op builders ──────────────────────────────────────────────────────────────

describe("card copy op builders", () => {
  it("key the op on the new card and point the request at the source", () => {
    const body = { position: { index: 7 }, item_ids: { a: "x" } };
    expect(checklistDuplicateOp("src", "new", body)).toEqual({
      entityType: "checklist",
      entityId: "new",
      kind: "duplicate",
      request: {
        method: "post",
        path: "/api/checklist/{checklist_id}/duplicate",
        pathParams: { checklist_id: "src" },
        body: { position: { index: 7 }, item_ids: { a: "x" }, id: "new" },
      },
    });
    const move = checklistMoveCheckedOp("src", "new", body);
    expect(move.kind).toBe("move_checked");
    expect(move.request.path).toBe("/api/checklist/{checklist_id}/items/move-checked");
    expect(move.request.body?.id).toBe("new");
  });

  it("record no guarded own-write except the board slot of the new card", () => {
    const writes = opOwnWrites(checklistDuplicateOp("src", "new", { position: { index: 7 }, item_ids: { a: "x" } }));
    expect(writes).toEqual([{ kind: "checklist", id: "new", field: "position.index", value: 7 }]);
  });
});

// ── outbox engine rules for the copy kinds ───────────────────────────────────

describe("outbox rules for card copy ops", () => {
  const dup = () => checklistDuplicateOp("src", "new", { item_ids: { a: "copy-a" } });
  const move = () => checklistMoveCheckedOp("src", "new", { item_ids: { a: "copy-a" } });
  const editOnNewCard = () => itemStateOp("new", "copy-a", { checked: true });

  it("count as a queued create of the new card (kept out of known=)", () => {
    expect(queuedCreateIds([op(1, dup())], "checklist")).toEqual(new Set(["new"]));
    expect(queuedCreateIds([op(1, move())], "checklist")).toEqual(new Set(["new"]));
  });

  it("a duplicate is cancelled with its child ops when the new card is deleted before it drained", () => {
    const queue = [op(1, dup()), op(2, editOnNewCard())];
    expect(coalesce(queue, op(3, checklistDelete("new")))).toEqual([]);
  });

  it("a move is NOT cancelled by deleting the new card: the move still runs, then the delete", () => {
    const queue = [op(1, move()), op(2, editOnNewCard())];
    const next = coalesce(queue, op(3, checklistDelete("new")));
    expect(next.map((o) => o.kind)).toEqual(["move_checked", "state", "delete"]);
  });

  it("a duplicate in flight is not cancelled (the server may already have it)", () => {
    const queue = [op(1, dup())];
    const next = coalesce(queue, op(2, checklistDelete("new")), new Set([1]));
    expect(next.map((o) => o.kind)).toEqual(["duplicate", "delete"]);
  });

  it("deleting the SOURCE card keeps a queued copy, which drains first", () => {
    const queue = [op(1, move())];
    const next = coalesce(queue, op(2, checklistDelete("src")));
    expect(next.map((o) => `${o.kind}:${o.entityId}`)).toEqual(["move_checked:new", "delete:src"]);
  });

  // Everything below: the server copies what the source contains when the op runs.
  const createSource = () => ({ entityType: "checklist", entityId: "src", kind: "create", request: { method: "post", path: "/api/checklist" } }) as OutboxOpInput;
  const kinds = (ops: OutboxOp[]) => ops.map((o) => `${o.kind}:${o.entityId}`);

  it.each([["duplicate", dup], ["move_checked", move]] as const)(
    "a new source card that is deleted after a %s is still sent, or the copy would be lost",
    (kind, copy) => {
      const queue = [op(1, createSource()), op(2, itemCreateOp("src", "a", { text: "a" } as any)), op(3, copy())];
      expect(kinds(coalesce(queue, op(4, checklistDelete("src"))))).toEqual(["create:src", "create:a", `${kind}:new`, "delete:src"]);
    }
  );

  it("a copy of a copy survives the delete of the one in the middle", () => {
    const next = coalesce([op(1, dup()), op(2, checklistDuplicateOp("new", "third", {}))], op(3, checklistDelete("new")));
    expect(kinds(next)).toEqual(["duplicate:new", "duplicate:third", "delete:new"]);
  });

  it("deleting a new item in the source after the copy keeps it in the copy", () => {
    const queue = [op(1, itemCreateOp("src", "a", { text: "a" } as any)), op(2, dup())];
    expect(kinds(coalesce(queue, op(3, itemDeleteOp("src", "a"))))).toEqual(["create:a", "duplicate:new", "delete:a"]);
    // Only what the copy contains: an item added later still cancels out.
    const later = [op(1, dup()), op(2, itemCreateOp("src", "a", { text: "a" } as any))];
    expect(kinds(coalesce(later, op(3, itemDeleteOp("src", "a"))))).toEqual(["duplicate:new"]);
  });

  it("edits of the source after the copy do not end up in the copy", () => {
    const edits: Array<[OutboxOpInput, OutboxOpInput]> = [
      [itemStateOp("src", "a", { checked: false }), itemStateOp("src", "a", { checked: true })],
      [itemUpdateOp("src", "a", { text: "1" }), itemUpdateOp("src", "a", { text: "2" })],
      [checklistUpdateOp("src", { name: "1" }), checklistUpdateOp("src", { name: "2" })],
    ];
    for (const [before, after] of edits) {
      const next = coalesce([op(1, before), op(2, move())], op(3, after));
      expect(next.map((o) => o.seq)).toEqual([1, 2, 3]);
    }
  });

  it("a label taken off the source after the copy stays on the copy", () => {
    const queue = [op(1, checklistLabelAddOp("src", "l")), op(2, dup())];
    expect(coalesce(queue, op(3, checklistLabelRemoveOp("src", "l"))).map((o) => o.seq)).toEqual([1, 2, 3]);
  });

  it("light the pending badge on the new card, and on the source for a move", () => {
    expect(pendingChecklistIds([op(1, dup())])).toEqual(new Set(["new"]));
    expect(pendingChecklistIds([op(1, move())])).toEqual(new Set(["new", "src"]));
  });

  it("move the sidebar counts (a new card)", () => {
    expect(affectsSidebarCounts(op(1, dup()))).toBe(true);
    expect(affectsSidebarCounts(op(1, move()))).toBe(true);
  });

  it("survive a full resync only while the source card exists, and keep their new card's ops alive", () => {
    const queue = [op(1, dup()), op(2, editOnNewCard())];
    const withSource = partitionResync(queue, new Set(["src"]));
    expect(withSource.kept.map((o) => o.kind)).toEqual(["duplicate", "state"]);
    const withoutSource = partitionResync(queue, new Set());
    expect(withoutSource.kept).toEqual([]);
    expect(withoutSource.dropped.map((o) => o.kind)).toEqual(["duplicate", "state"]);
  });

  it("a copy of a queued copy survives a resync when the first source exists", () => {
    const second = checklistDuplicateOp("new", "newer", {});
    const { kept } = partitionResync([op(1, dup()), op(2, second)], new Set(["src"]));
    expect(kept.map((o) => o.entityId)).toEqual(["new", "newer"]);
  });
});
