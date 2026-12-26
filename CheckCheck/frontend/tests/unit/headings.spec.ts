// Headings and sections (issue #45): the rules in utils/itemTree.ts and everything
// built on them, up to the item store's local-first paths with the outbox captured.
//
// Outline: "#H" is a heading, "#H<" a collapsed one, "-a" a subitem, "a*" checked.
// The cases in item_tree_cases.json are shared with the backend's tests_headings.py.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const enqueue = vi.fn();
const queuedItems = new Set<string>();
let online = true;
vi.mock("@/utils/localFirst", () => ({ isLocalFirstEnabled: () => true }));
vi.mock("@/utils/connectivity", () => ({ isOnline: () => online }));
vi.mock("@/composables/useOutbox", () => ({
  useOutbox: () => ({
    enqueue,
    queuedCreateIds: () => queuedItems,
    pendingCardIds: { value: new Set<string>() },
  }),
}));

import { useCheckListsItemStore } from "@/stores/checklist_item";
import { planCardCopy } from "@/utils/cardCopy";
import { mergeDelta } from "@/utils/deltaApply";
import { duplicateItemIdsToRemove, itemsToMarkdown, sortItemsByName } from "@/utils/itemBulk";
import {
  buildItemTree,
  countItems,
  headingAt,
  itemRows,
  itemsInTextOrder,
  planAddFirst,
  dropLevel,
  planDrop,
  planIndent,
  planOrphans,
  planSetKind,
  sectionCounts,
  sectionItems,
  type PositionWrite,
} from "@/utils/itemTree";
import { coalesce, opOwnWrites, outboxFieldGuard, type OutboxOp } from "@/utils/outbox";
import { itemPositionOp, itemUpdateOp, itemsSetKindOp } from "@/utils/outboxOps";
import { parseItemsFromText } from "@/utils/parseItemsFromText";

const cases = JSON.parse(
  readFileSync(new URL("../../../backend/tests/item_tree_cases.json", import.meta.url), "utf8")
);
const CL = "cl";

function card(outline: string): CheckListItemType[] {
  return outline.split(" ").map((entry, i) => {
    const id = entry.replace(/[-*#<]/g, "");
    return {
      id,
      checklist_id: CL,
      text: id,
      kind: entry.startsWith("#") ? "heading" : "item",
      collapsed: entry.endsWith("<"),
      updated_at: "",
      position: { index: i + 1, indentation: entry.startsWith("-") ? 1 : 0, updated_at: "" },
      state: { checked: entry.endsWith("*"), updated_at: "" },
    };
  });
}

function outline(items: CheckListItemType[]): string {
  return buildItemTree(items)
    .map(({ item }) => {
      const mark = item.kind === "heading" ? "#" : "-".repeat(item.position.indentation);
      return `${mark}${item.text}${item.state.checked ? "*" : ""}${item.collapsed ? "<" : ""}`;
    })
    .join(" ");
}

function apply(items: CheckListItemType[], writes: PositionWrite[]): CheckListItemType[] {
  return items.map((it) => {
    const { id: _id, ...pos } = writes.find((w) => w.id === it.id) ?? { id: it.id };
    return { ...it, position: { ...it.position, ...pos } };
  });
}

/** Drag `moved` right below `above` (null = top) in the shown list. */
function drop(of: string, moved: string, above: string | null, checked: boolean | null = null): string {
  const items = card(of);
  const shown = itemRows(items, checked)
    .map((r) => r.item.id)
    .filter((id) => id !== moved);
  shown.splice(above === null ? 0 : shown.indexOf(above) + 1, 0, moved);
  return outline(apply(items, planDrop(items, shown, moved)));
}

describe("rules shared with the backend", () => {
  it.each(cases.resolve)("levels and sections of $card", (c: any) => {
    const nodes = buildItemTree(card(c.card).reverse());
    expect(nodes.map((n) => n.level).join(" ")).toBe(c.levels);
    expect(nodes.map((n) => n.heading?.id ?? ".").join(" ")).toBe(c.headings);
  });

  it.each(cases.remove)("$card without $remove", (c: any) => {
    const items = card(c.card);
    const removed = new Set<string>(c.remove.split(" "));
    const rest = apply(items, planOrphans(items, removed)).filter((it) => !removed.has(it.id));
    expect(outline(rest)).toBe(c.after);
  });

  it.each(cases.kind)("$card converting $convert", async (c: any) => {
    const store = seed(c.card);
    const kind = store.checkListsItems[CL]!.find((i) => i.id === c.convert)!.kind;
    await store.setKind(CL, c.convert, kind === "heading" ? "item" : "heading");
    expect(outline(store.checkListsItems[CL]!)).toBe(c.after);
  });

  it.each(cases.sort)("sorting $card", (c: any) => {
    const sorted = sortItemsByName(card(c.card)).map(({ item, level }, i) => ({
      ...item,
      position: { ...item.position, index: i + 1, indentation: level },
    }));
    expect(outline(sorted)).toBe(c.after);
  });

  it.each(cases.duplicates)("duplicates of $card", (c: any) => {
    const items = card(c.card);
    const remove = duplicateItemIdsToRemove(items);
    expect(outline(items.filter((it) => !remove.includes(it.id)))).toBe(c.after);
  });
});

describe("rows", () => {
  const shown = (of: string, checked: boolean | null, limit: number | null = null) =>
    itemRows(card(of), checked, limit)
      .map((r) => `${r.sectionTitle ? `[${r.sectionTitle.id}]` : ""}${r.item.id}`)
      .join(" ");

  it("folds the items of a collapsed section, but not in the checked list", () => {
    const of = "a x* #H< b c* #I d e*";
    expect(shown(of, false)).toBe("a H I d");
    expect(shown(of, null)).toBe("a x H I d e");
    expect(shown(of, true)).toBe("x [H]c [I]e");
  });

  it("titles each section of the checked list once", () => {
    expect(shown("#H a* b* #I c #J d*", true)).toBe("[H]a b [J]d");
  });

  it("counts a heading as a row, but leaves out one whose items are cut off", () => {
    expect(shown("a #H b c", false, 3)).toBe("a H b");
    expect(shown("a #H b c", false, 2)).toBe("a");
    expect(shown("a #H #I b", false, 2)).toBe("a H");
    expect(shown("a #H< b", false, 2)).toBe("a H");
  });

  it("offers indenting only below an item of the same section", () => {
    const can = (of: string, checked: boolean | null = null) =>
      itemRows(card(of), checked)
        .filter((r) => r.canIndent)
        .map((r) => r.item.id);
    expect(can("a b #H c d")).toEqual(["b", "d"]);
    expect(can("#H a* b", false)).toEqual([]);
    expect(can("a* #H b* c*", true)).toEqual(["c"]);
    const items = card("a* #H b*");
    expect(planIndent(items, ["a", "b"], "b")).toEqual([]);
  });

  it("counts items only", () => {
    const items = card("a* #H b c* #I");
    expect(countItems(items)).toEqual({ total: 3, checked: 2, unchecked: 1 });
    expect(sectionCounts(items)).toEqual({ H: { total: 2, checked: 1 }, I: { total: 0, checked: 0 } });
    expect(sectionItems(items, "H").map((i) => i.id)).toEqual(["b", "c"]);
    expect(sectionItems(items, "a")).toEqual([]);
    expect(headingAt(items)?.id).toBe("I");
    expect(headingAt(items, 1.5)).toBeNull();
  });
});

describe("dragging", () => {
  it("moves a section as a whole, between two others", () => {
    const of = "x #H a -b c* #I d #J e";
    expect(drop(of, "H", "J", false)).toBe("x #I d #J e #H a -b c*");
    expect(drop(of, "H", "d", false)).toBe("x #I d #H a -b c* #J e");
    expect(drop(of, "J", "x", false)).toBe("x #J e #H a -b c* #I d");
    // Into the middle of a section: behind it. Above the unnamed one: below it.
    expect(drop(of, "J", "a", false)).toBe("x #H a -b c* #J e #I d");
    expect(drop(of, "J", null, false)).toBe("x #J e #H a -b c* #I d");
  });

  it("moves a section to the top when there is no unnamed one", () => {
    expect(drop("#H a #I b", "I", null)).toBe("#I b #H a");
    expect(drop("a b #H c #I", "H", null)).toBe("a b #H c #I");
  });

  it("moves the only heading alone, but never into a group", () => {
    expect(drop("a b #H c", "H", null)).toBe("#H a b c");
    expect(drop("a b #H c", "H", "a")).toBe("a #H b c");
    expect(drop("a b #H c", "H", "c")).toBe("a b c #H");
    expect(drop("a -b -c d #H", "H", "a")).toBe("a -b -c #H d");
    expect(drop("a -b -c d #H", "H", "b")).toBe("a -b -c #H d");
  });

  it("keeps levels and hidden checked items when the only heading moves", () => {
    // b only counted as a normal item because it was first in the section.
    expect(drop("a #H -b c", "H", null)).toBe("#H a b c");
    expect(drop("a x* #H b", "H", "a", false)).toBe("a x* #H b");
    expect(drop("a -x* b #H", "H", "a", false)).toBe("a -x* #H b");
  });

  it("keeps the level of a first item that only counts as one", () => {
    expect(drop("x #H -a -b #I c", "I", "x")).toBe("x #I c #H -a -b");
    expect(drop("#H -a #I b", "b", "H")).toBe("#H b a #I");
  });

  it("drops an item right below a heading as the first of its section", () => {
    expect(drop("a -b #H c", "a", "H")).toBe("#H a -b c");
    expect(drop("a -b #H c", "b", "H")).toBe("a #H b c");
    expect(drop("a #H< b c #I d", "d", "H")).toBe("a #H< d b c #I");
  });

  it("moves an item across a heading", () => {
    expect(drop("a #H b c", "b", "a")).toBe("a b #H c");
    expect(drop("#H a #I b", "a", null)).toBe("a #H #I b");
  });

  it("lets an item from another section join a group, but not one that has subitems", () => {
    expect(drop("a -b -c #H d", "d", "a")).toBe("a -d -b -c #H");
    expect(drop("a -b -c #H d -e", "d", "a")).toBe("a -b -c d -e #H");
  });
});

describe("dragging sideways", () => {
  const sideways = (of: string, order: string, moved: string, checked: boolean | null = null) => {
    const items = card(of);
    const shown = order.split(" ");
    const level = dropLevel(itemRows(items, checked), shown, moved, 1);
    return `${level} ${outline(apply(items, planDrop(items, shown, moved, 1)))}`;
  };

  it("indents nothing below a heading, and no heading", () => {
    expect(sideways("a #H b", "a H b", "b")).toBe("0 a #H b");
    expect(sideways("a #H b c", "a H c b", "c")).toBe("0 a #H c b");
    expect(sideways("a #H b #I", "a I H b", "I")).toBe("0 a #I #H b");
  });

  it("stays in its section when the row above in the checked list is in another", () => {
    expect(sideways("a* #H b*", "a b", "b", true)).toBe("0 a* #H b*");
  });
});

describe("adding and text", () => {
  it("adds to a heading first in its section", () => {
    const items = card("a #H -b #I");
    expect(planAddFirst(items, "H")).toEqual({
      position: { index: 2.5, indentation: 0 },
      writes: [{ id: "b", indentation: 0 }],
    });
    expect(planAddFirst(items, "I")).toEqual({ position: { index: 4.4, indentation: 0 }, writes: [] });
    expect(planAddFirst(items, "gone")).toBeNull();
    expect(planSetKind(items, "a", "item")).toEqual([]);
  });

  it("writes and reads sections as Markdown headings", () => {
    const items = card("x* a #H c* b #I d");
    const text = itemsToMarkdown(itemsInTextOrder(items, true));
    expect(text).toBe("- [ ] a\n- [x] x\n\n# H\n- [ ] b\n- [x] c\n\n# I\n- [ ] d");
    expect(parseItemsFromText(text).map((i) => `${i.kind === "heading" ? "#" : ""}${i.text}${i.checked ? "*" : ""}`)).toEqual(
      ["a", "x*", "#H", "b", "c*", "#I", "d"]
    );
    expect(itemsInTextOrder(items, false).map((i) => i.id).join(" ")).toBe("x a H c b I d");
  });

  it("only takes a line that starts with a heading mark for a heading", () => {
    const parsed = parseItemsFromText("## Two\n#1 priority\n- # x\n#");
    expect(parsed.map((i) => [i.text, i.kind])).toEqual([
      ["Two", "heading"],
      ["#1 priority", undefined],
      ["# x", undefined],
      ["#", undefined],
    ]);
  });
});

describe("card copies", () => {
  const plan = (mode: "duplicate" | "move_checked", of: string) => {
    let n = 0;
    return planCardCopy(
      mode,
      { card: { name: "x" } as any, items: card(of), fullyLoaded: true, counts: { total: 0, checked: 0, unchecked: 0 } },
      { newId: "new", ownerId: "me", index: 1, pinned: false, now: "", newItemId: () => `copy${n++}` }
    );
  };

  it("duplicates headings", () => {
    expect(outline(plan("duplicate", "a* #H< b").items)).toBe("a #H< b");
  });

  it("moves checked items together with copies of their headings", () => {
    const moved = plan("move_checked", "a* #H< b* -c* #I d #J -e*");
    expect(outline(moved.items)).toBe("a* #H b* -c* #J e*");
    expect([...moved.movedSourceItemIds].sort()).toEqual(["a", "b", "c", "e"]);
    expect(Object.keys(moved.itemIds).sort()).toEqual(["H", "J", "a", "b", "c", "e"]);
  });
});

// ── store and outbox ─────────────────────────────────────────────────────────

function seed(of: string, unloaded?: { total: number; checked: number }) {
  const store = useCheckListsItemStore();
  const items = card(of);
  const counts = countItems(items);
  store.checkListsItems[CL] = items;
  store.checklistWasFullLoadedOnce[CL] = !unloaded;
  store.total_backend_count_per_checklist[CL] = counts.total + (unloaded?.total ?? 0);
  store.total_backend_count_checked_per_checklist[CL] = counts.checked + (unloaded?.checked ?? 0);
  store.total_backend_count_unchecked_per_checklist[CL] =
    store.total_backend_count_per_checklist[CL]! - store.total_backend_count_checked_per_checklist[CL]!;
  if (unloaded) store.unloaded_section_counts[CL] = { H: unloaded };
  return store;
}
const ops = () => enqueue.mock.calls.map(([op]) => [op.kind, op.request.body]);
const stored = (store: ReturnType<typeof seed>) => outline(store.checkListsItems[CL]!);
const totals = (store: ReturnType<typeof seed>) => [
  store.getItemCount(CL),
  store.getItemCount(CL, true),
  store.getItemCount(CL, false),
];

beforeEach(() => {
  setActivePinia(createPinia());
  enqueue.mockClear();
  queuedItems.clear();
  online = true;
});

describe("item store", () => {
  it("runs section bulk actions as one op each", async () => {
    const store = seed("a* #H b -c* #I d");
    await store.checkAllItems(CL, "H");
    expect(stored(store)).toBe("a* #H b* -c* #I d");
    await store.uncheckAllItems(CL, "H");
    expect(stored(store)).toBe("a* #H b -c #I d");
    await store.setChecked(CL, "b", true);
    await store.deleteCheckedItems(CL, "H");
    expect(stored(store)).toBe("a* #H #I d");
    await store.deleteSection(CL, "I");
    expect(stored(store)).toBe("a* #H");
    expect(ops()).toEqual([
      ["bulk_check", { section_id: "H" }],
      ["bulk_uncheck", { section_id: "H" }],
      ["bulk_set_checked", { item_ids: ["b", "c"], checked: true }],
      ["bulk_delete_checked", { section_id: "H" }],
      ["bulk_delete_section", { section_id: "I" }],
    ]);
  });

  it("keeps the counts of a half loaded card right", async () => {
    const store = seed("x #H a b*", { total: 5, checked: 2 });
    expect(store.getSectionCounts(CL).H).toEqual({ total: 7, checked: 3 });
    await store.setChecked(CL, "a", true);
    expect(store.getSectionCounts(CL).H).toEqual({ total: 7, checked: 4 });
    await store.checkAllItems(CL, "H");
    expect(store.getSectionCounts(CL).H).toEqual({ total: 7, checked: 7 });
    expect(totals(store)).toEqual([8, 7, 1]);
    await store.uncheckAllItems(CL);
    expect(store.getSectionCounts(CL).H).toEqual({ total: 7, checked: 0 });
    await store.checkAllItems(CL, "H");
    await store.deleteCheckedItems(CL, "H");
    expect(store.getSectionCounts(CL).H).toEqual({ total: 0, checked: 0 });
    expect(totals(store)).toEqual([1, 0, 1]);
  });

  it("does not take loaded headings for loaded items when ticking", async () => {
    // Two of three items are loaded: the third may be a subitem of "a".
    const store = seed("#H #I a b", { total: 1, checked: 0 });
    await store.setChecked(CL, "a", true);
    expect(ops()).toEqual([["bulk_set_checked", { item_ids: ["a"], checked: true }]]);
  });

  it("converts with one op and keeps headings out of the counts", async () => {
    const store = seed("a b* -c");
    await store.setKind(CL, "b", "heading", "B");
    expect(stored(store)).toBe("a #B c");
    expect(totals(store)).toEqual([2, 0, 2]);
    await store.setKind(CL, "b", "item");
    expect(stored(store)).toBe("a B c");
    expect(totals(store)).toEqual([3, 0, 3]);
    expect(ops()).toEqual([
      ["bulk_set_kind", { item_id: "b", kind: "heading", text: "B" }],
      ["bulk_set_kind", { item_id: "b", kind: "item" }],
    ]);
  });

  it("sends the levels itself when the converted item was never sent", async () => {
    const store = seed("a -b -c");
    queuedItems.add("b");
    await store.setKind(CL, "b", "heading");
    expect(ops().map(([kind]) => kind)).toEqual(["bulk_set_positions", "bulk_set_kind"]);
    expect(ops()[0]![1]).toEqual({ items: [{ id: "c", indentation: 0 }] });
  });

  it("unfolds a collapsed section an item is added to", async () => {
    const store = seed("a #H< b");
    await store.create(CL, { text: "x" } as CheckListItemCreateType);
    expect(stored(store)).toBe("a #H b x");
    expect(ops()[0]).toEqual(["update", { collapsed: false }]);
    enqueue.mockClear();
    await store.setCollapsed(CL, "H", true);
    await store.create(CL, { text: "y", position: { index: 1.5 } } as CheckListItemCreateType);
    await store.createMany(CL, [{ text: "New", checked: false, kind: "heading" }, { text: "z", checked: true }]);
    expect(stored(store)).toBe("a y #H< b x #New z*");
    expect(totals(store)).toEqual([5, 1, 4]);
  });

  it("refuses to move a section of a half loaded card while offline", async () => {
    const store = seed("#H a #I b", { total: 3, checked: 0 });
    online = false;
    const [h, , i] = store.checkListsItems[CL]!;
    expect(await store.reorderChecklistItems(CL, [i!, h!], i!)).toBe(false);
    expect(ops()).toEqual([]);
    store.checklistWasFullLoadedOnce[CL] = true;
    expect(await store.reorderChecklistItems(CL, [i!, h!], i!)).toBe(true);
    expect(stored(store)).toBe("#I b #H a");
    expect(ops().map(([kind]) => kind)).toEqual(["bulk_set_positions"]);
  });
});

describe("outbox and delta", () => {
  let seq = 0;
  const op = (input: object) => ({ ...input, seq: ++seq, opId: `${seq}`, enqueuedAt: 0, attempts: 0 }) as OutboxOp;

  it("does not fold a later edit over a conversion", () => {
    let queue: OutboxOp[] = [];
    queue = coalesce(queue, op(itemUpdateOp(CL, "a", { text: "1" })));
    queue = coalesce(queue, op(itemPositionOp(CL, "b", { indentation: 1 })));
    queue = coalesce(queue, op(itemsSetKindOp(CL, "a", "heading", "2")));
    queue = coalesce(queue, op(itemUpdateOp(CL, "a", { text: "3" })));
    queue = coalesce(queue, op(itemUpdateOp(CL, "a", { collapsed: true })));
    expect(queue.map((o) => [o.kind, o.request.body])).toEqual([
      ["update", { text: "1" }],
      ["position", { indentation: 1 }],
      ["bulk_set_kind", { item_id: "a", kind: "heading", text: "2" }],
      ["update", { text: "3", collapsed: true }],
    ]);
  });

  it("protects what a queued conversion or fold writes, and knows its echo", () => {
    const convert = itemsSetKindOp(CL, "a", "heading", "A");
    const guard = outboxFieldGuard([op(convert), op(itemUpdateOp(CL, "h", { collapsed: true }))]);
    for (const field of ["kind", "text", "collapsed", "state.checked", "position.indentation"] as const) {
      expect(guard.isEditing("item", "a", field), field).toBe(true);
    }
    expect(guard.isEditing("item", "h", "collapsed")).toBe(true);
    expect(guard.isEditing("item", "h", "text")).toBe(false);
    expect(opOwnWrites(convert)).toContainEqual({ kind: "item", id: "a", field: "kind", value: "heading" });
    expect(opOwnWrites(itemUpdateOp(CL, "h", { collapsed: true }))).toEqual([
      { kind: "item", id: "h", field: "collapsed", value: true },
    ]);
  });

  it.each([undefined, "H"])("keeps the ticks of a queued check or uncheck all (section %s)", async (section) => {
    const store = seed("a* #H b* -c*");
    await store.uncheckAllItems(CL, section);
    const unticked = section ? "a* #H b -c" : "a #H b -c";
    const queued = op(enqueue.mock.calls[0]![0]);
    const stale = { checklists: [], items: card("a* #H b* -c*"), labels: [] } as any;
    const target = { checkLists: [], items: store.checkListsItems, labels: [] };

    mergeDelta(target, stale, outboxFieldGuard([queued]));
    expect(stored(store)).toBe(unticked);

    // Once it is sent, the server wins again.
    mergeDelta(target, stale, outboxFieldGuard([]));
    expect(stored(store)).toBe("a* #H b* -c*");

    await store.uncheckAllItems(CL);
    await store.checkAllItems(CL, section);
    const check = op(enqueue.mock.calls.at(-1)![0]);
    mergeDelta(target, { ...stale, items: card("a #H b -c") }, outboxFieldGuard([check]));
    expect(stored(store)).toBe(section ? "a #H b* -c*" : "a* #H b* -c*");
    expect(opOwnWrites(check)).toContainEqual({ kind: "item", id: "b", field: "state.checked", value: true });
  });

  it("keeps a pending conversion when the server still has the old row, and counts items only", () => {
    const local = card("a #b c*");
    const incoming = { ...card("a b*")[1]!, collapsed: false };
    const itemCounts = { total: { cl: 9 }, checked: { cl: 4 }, unchecked: { cl: 5 }, fullyLoaded: { cl: false } };
    const target = { checkLists: [{ id: CL } as any], items: { cl: local }, labels: [], itemCounts };
    const delta = (items: CheckListItemType[], tombstones: string[] = []) =>
      ({ checklists: [], items, labels: [], item_tombstones: tombstones }) as any;

    mergeDelta(target, delta([incoming]), outboxFieldGuard([op(itemsSetKindOp(CL, "b", "heading"))]));
    expect(outline(target.items.cl)).toBe("a #b c*");
    expect(itemCounts.total.cl).toBe(9);

    // Without a pending op the server wins: the heading is a checked item again.
    mergeDelta(target, delta([incoming]));
    expect(outline(target.items.cl)).toBe("a b* c*");
    expect([itemCounts.total.cl, itemCounts.checked.cl, itemCounts.unchecked.cl]).toEqual([10, 5, 5]);

    mergeDelta(target, delta([{ ...card("x y z #n")[3]! }], ["c"]));
    expect([itemCounts.total.cl, itemCounts.checked.cl, itemCounts.unchecked.cl]).toEqual([9, 4, 5]);
  });
});
