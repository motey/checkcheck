// @vitest-environment jsdom
// (createSharedComposable only shares in a browser.)
// When the server did something else than the device showed, no delta corrects the device:
// it reads the items of the card again. Real stores, real delta path, real outbox engine
// with an in-memory queue; only the HTTP client and the toasts are fakes.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPinia, setActivePinia, type Pinia } from "pinia";

const h = vi.hoisted(() => ({ checkapi: vi.fn(), pinia: null as any }));

vi.mock("@/utils/localFirst", () => ({ isLocalFirstEnabled: () => true }));
vi.mock("@/utils/snapshotDb", () => ({
  readCursor: async () => 0,
  writeCursor: async () => {},
  dropSnapshot: async () => {},
  writeSnapshots: async () => {},
}));
vi.mock("@/utils/outboxDb", () => ({
  createOutboxStore: () => ({
    load: async () => [],
    put: async () => {},
    remove: async () => {},
    clear: async () => {},
  }),
}));

import { useCheckListsStore } from "@/stores/checklist";
import { useCheckListsItemStore } from "@/stores/checklist_item";
import { useOutbox } from "@/composables/useOutbox";
import { useSyncNotices } from "@/composables/useSyncNotices";
import { __resetTabCursorForTests } from "@/utils/localSnapshot";
import { clearEditing, markEditing } from "@/utils/editGuard";
import { setConnectivity } from "@/utils/connectivity";

const item = (id: string, index: number, over: any = {}): any => ({
  id,
  checklist_id: "cl",
  text: id,
  kind: "item",
  collapsed: false,
  position: { index, indentation: 0 },
  state: { checked: false },
  ...over,
});
const heading = (id: string, index: number) => item(id, index, { kind: "heading" });

const ITEMS = "/api/checklist/{checklist_id}/item";
let server: any[];
/** Answers a write; may throw or change `server`. */
let onWrite: (path: string) => unknown;
const reads = () => h.checkapi.mock.calls.filter(([path, o]: any) => path === ITEMS && o.method === "get").length;

vi.stubGlobal("useNuxtApp", () => ({ $checkapi: h.checkapi, $pinia: h.pinia }));
vi.stubGlobal("useToast", () => ({ add: () => {} }));
vi.stubGlobal("useCheckListsStore", (p?: Pinia) => useCheckListsStore(p));
vi.stubGlobal("useCheckListsItemStore", (p?: Pinia) => useCheckListsItemStore(p));

h.pinia = createPinia();
setActivePinia(h.pinia);
useSyncNotices();
const store = useCheckListsItemStore();

beforeEach(() => {
  setConnectivity(true);
  onWrite = () => ({ affected: 0 });
  h.checkapi.mockReset();
  h.checkapi.mockImplementation(async (path: string, opts: any) => {
    if (path === "/api/changes") {
      return {
        next_cursor: 1,
        full_resync: false,
        checklists: [],
        items: [],
        labels: [],
        checklist_tombstones: [],
        item_tombstones: [],
        label_tombstones: [],
        removed_checklist_ids: [],
      };
    }
    if (opts.method !== "get") return onWrite(path);
    return path === ITEMS ? { items: structuredClone(server) } : {};
  });
});
afterEach(async () => {
  await useOutbox().clearAll();
  __resetTabCursorForTests();
});

function show(items: any[]): void {
  server = structuredClone(items);
  store.$reset();
  store.checkListsItems.cl = structuredClone(items);
  store.checklistWasFullLoadedOnce.cl = true;
}
const shown = () => store.checkListsItems.cl!.map((i) => i.text + (i.state.checked ? "*" : ""));

describe("items the server left alone come back", () => {
  it("after deleting a section whose heading somebody else removed", async () => {
    show([heading("H", 1), item("a", 2), item("b", 3)]);
    server = server.slice(1);
    await store.deleteSection("cl", "H");
    expect(shown()).toEqual([]);
    await vi.waitFor(() => expect(shown()).toEqual(["a", "b"]));
    expect(store.total_backend_count_per_checklist.cl).toBe(2);
  });

  it("after a refused change", async () => {
    show([item("a", 1), item("b", 2)]);
    onWrite = () => {
      throw Object.assign(new Error("HTTP 403"), { status: 403 });
    };
    await store.delete("cl", "a");
    await store.updateState("cl", "b", { checked: true });
    expect(shown()).toEqual(["b*"]);
    await vi.waitFor(() => expect(shown()).toEqual(["a", "b"]));
    expect(reads()).toBe(1);
  });
});

describe("reading again does not undo local work", () => {
  it("waits until every write of the card is sent", async () => {
    show([item("b", 1), item("a", 2)]);
    let release = () => {};
    onWrite = (path) =>
      path.endsWith("/state") ? new Promise((resolve) => (release = () => resolve({}))) : { affected: 0 };
    await store.sortItemsByName("cl");
    await store.updateState("cl", "a", { checked: true });
    await vi.waitFor(() => expect(useOutbox().pendingCount.value).toBe(1));
    expect(reads()).toBe(0);
    server = [item("a", 1, { state: { checked: true } }), item("b", 2)];
    release();
    await vi.waitFor(() => expect(reads()).toBe(1));
    await vi.waitFor(() => expect(shown()).toEqual(["a*", "b"]));
  });

  it("drops the answer if a new write was queued meanwhile, and reads once more", async () => {
    show([item("b", 1), item("a", 2)]);
    let answer = () => {};
    const normal = h.checkapi.getMockImplementation()!;
    let first = true;
    h.checkapi.mockImplementation(async (path: string, opts: any) => {
      if (path !== ITEMS || opts.method !== "get" || !first) return normal(path, opts);
      first = false;
      const stale = { items: structuredClone(server) };
      return new Promise((resolve) => (answer = () => resolve(stale)));
    });
    await store.sortItemsByName("cl");
    await vi.waitFor(() => expect(reads()).toBe(1));
    let release = () => {};
    onWrite = () => new Promise((resolve) => (release = () => resolve({})));
    await store.updateState("cl", "a", { checked: true });
    answer();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(shown()).toContain("a*");
    server = [item("a", 1, { state: { checked: true } }), item("b", 2)];
    release();
    await vi.waitFor(() => expect(reads()).toBe(2));
    await vi.waitFor(() => expect(shown()).toEqual(["a*", "b"]));
  });

  it("keeps the text that is being typed", async () => {
    show([item("b", 1), item("a", 2)]);
    markEditing("item", "a", "text");
    store.checkListsItems.cl!.find((i) => i.id === "a")!.text = "typing";
    await store.sortItemsByName("cl");
    await vi.waitFor(() => expect(reads()).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(shown()).toContain("typing");
    clearEditing("item", "a", "text");
  });
});
