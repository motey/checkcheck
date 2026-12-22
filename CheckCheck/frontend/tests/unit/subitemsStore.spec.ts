// Subitems in the item store's local-first paths (issue #48): the REAL item store
// with the outbox captured. Checks that the optimistic list and the enqueued ops
// agree with what the server will do.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const enqueue = vi.fn();

vi.mock("@/utils/localFirst", () => ({ isLocalFirstEnabled: () => true }));
vi.mock("@/composables/useOutbox", () => ({ useOutbox: () => ({ enqueue }) }));

import { useCheckListsItemStore } from "@/stores/checklist_item";
import { buildItemTree } from "@/utils/itemTree";

const CL = "cl";

function seed(outline: string, total?: number) {
  const store = useCheckListsItemStore();
  const items = outline.split(" ").map((entry, i) => ({
    id: entry.replace(/[-*]/g, ""),
    checklist_id: CL,
    text: entry,
    updated_at: "",
    position: { index: i + 1, indentation: entry.startsWith("-") ? 1 : 0, updated_at: "" },
    state: { checked: entry.endsWith("*"), updated_at: "" },
  }));
  const checked = items.filter((i) => i.state.checked).length;
  store.checkListsItems[CL] = items as any;
  store.checklistWasFullLoadedOnce[CL] = total === undefined;
  store.total_backend_count_per_checklist[CL] = total ?? items.length;
  store.total_backend_count_checked_per_checklist[CL] = checked;
  store.total_backend_count_unchecked_per_checklist[CL] = (total ?? items.length) - checked;
  return store;
}

const outline = () =>
  buildItemTree(useCheckListsItemStore().checkListsItems[CL]!)
    .map((n) => `${"-".repeat(n.item.position.indentation)}${n.item.id}${n.item.state.checked ? "*" : ""}`)
    .join(" ");
const ops = () => enqueue.mock.calls.map(([op]) => [op.kind, op.request.body]);

beforeEach(() => {
  setActivePinia(createPinia());
  enqueue.mockClear();
});

describe("setChecked", () => {
  it("ticks an item with its subitems as one op", async () => {
    const store = seed("A -a -b* B");
    await store.setChecked(CL, "A", true);
    expect(outline()).toBe("A* -a* -b* B");
    expect(ops()).toEqual([["bulk_set_checked", { item_ids: ["A", "a", "b"], checked: true }]]);
    expect(store.total_backend_count_checked_per_checklist[CL]).toBe(3);
    expect(store.total_backend_count_unchecked_per_checklist[CL]).toBe(1);
  });

  it("uses the plain state write for a subitem or an item without subitems", async () => {
    const store = seed("A -a B");
    await store.setChecked(CL, "a", true);
    await store.setChecked(CL, "B", true);
    expect(outline()).toBe("A -a* B*");
    expect(ops()).toEqual([
      ["state", { checked: true }],
      ["state", { checked: true }],
    ]);
  });

  it("lets the server find subitems that are not loaded", async () => {
    const store = seed("A B", 9);
    await store.setChecked(CL, "B", true);
    expect(ops()).toEqual([["bulk_set_checked", { item_ids: ["B"], checked: true }]]);
  });
});

describe("moving", () => {
  it("drags a group as one op", async () => {
    const store = seed("A -a B");
    const [a, sub, b] = store.checkListsItems[CL]!;
    await store.reorderChecklistItems(CL, [b!, a!, sub!], a!);
    expect(outline()).toBe("B A -a");
    expect(ops()).toEqual([
      ["bulk_set_positions", { items: [{ id: "A", index: 3.4 }, { id: "a", index: 3.8 }] }],
    ]);
  });

  it("drags a single item as a plain position write", async () => {
    const store = seed("A B");
    const [a, b] = store.checkListsItems[CL]!;
    await store.reorderChecklistItems(CL, [b!, a!], a!);
    expect(outline()).toBe("B A");
    expect(ops()).toEqual([["position", { index: 2.4 }]]);
  });
});

describe("deleting", () => {
  it("outdents the subitems before the delete, so a never-sent item leaves them right", async () => {
    const store = seed("Z A -a -b B");
    await store.delete(CL, "A");
    expect(outline()).toBe("Z a b B");
    expect(ops()).toEqual([
      ["bulk_set_positions", { items: [{ id: "a", indentation: 0 }, { id: "b", indentation: 0 }] }],
      ["delete", undefined],
    ]);
  });

  it("delete ticked and remove duplicates outdent locally, the server does the same", async () => {
    const store = seed("Z A* -a -b* B");
    await store.deleteCheckedItems(CL);
    expect(outline()).toBe("Z a B");
    expect(ops().map(([kind]) => kind)).toEqual(["bulk_delete_checked"]);
  });
});
