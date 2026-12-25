// @vitest-environment jsdom
// (createSharedComposable only shares in a browser.)
// Shared labels in the stores (issue #50): refused attach and remove operations, shares
// and invites, and the live refresh. Real stores, real delta path, real outbox engine
// with an in-memory queue; only the HTTP client and the toasts are fakes.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPinia, setActivePinia, type Pinia } from "pinia";

const h = vi.hoisted(() => ({
  checkapi: vi.fn(),
  toast: vi.fn(),
  cursor: 0,
  pinia: null as any,
}));

vi.mock("@/utils/localFirst", () => ({ isLocalFirstEnabled: () => true }));
vi.mock("@/utils/snapshotDb", () => ({
  readCursor: async () => h.cursor,
  writeCursor: async (c: number) => void (h.cursor = c),
  dropSnapshot: async () => {},
  readSnapshot: async () => undefined,
  writeSnapshots: async () => {},
  readSnapshotOwner: async () => null,
  writeSnapshotOwner: async () => {},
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
import { useCheckListsLabelStore } from "@/stores/label";
import { useLabelShareStore } from "@/stores/labelShare";
import { useInviteStore } from "@/stores/invite";
import { useUserStore } from "@/stores/user";
import { useOutbox } from "@/composables/useOutbox";
import { useSyncNotices } from "@/composables/useSyncNotices";
import { useSync } from "@/composables/useSync";
import { __resetTabCursorForTests, applyDelta } from "@/utils/localSnapshot";
import { OfflineError, setConnectivity } from "@/utils/connectivity";

const label = (id: string, over: any = {}): any => ({
  id,
  display_name: id,
  sort_order: 10,
  my_permission: "owner",
  is_shared: false,
  ...over,
});
const card = (id: string, my_permission: string, labels: any[] = [], private_label_ids: string[] = []): any => ({
  id,
  name: `card ${id}`,
  text: "",
  owner_id: my_permission === "owner" ? "me" : "ben",
  my_permission,
  labels,
  private_label_ids,
  position: { index: 1, pinned: false, archived: false },
});
const refused = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });
const emptyDelta = () => ({
  next_cursor: h.cursor,
  full_resync: false,
  checklists: [],
  items: [],
  labels: [],
  checklist_tombstones: [],
  item_tombstones: [],
  label_tombstones: [],
  removed_checklist_ids: [],
});

/** Answers per "method path"; everything else is an empty delta or an empty list. */
let answers: Record<string, (opts: any) => unknown>;
const calls = () => h.checkapi.mock.calls.map(([path, opts]: any) => `${opts.method} ${path}`);
const count = (call: string) => calls().filter((c) => c === call).length;

const ATTACH = "put /api/checklist/{checklist_id}/label/{label_id}";
const REMOVE = "delete /api/checklist/{checklist_id}/label/{label_id}";
const CARD = "get /api/checklist/{checklist_id}";
const SHARES = "get /api/label/{label_id}/shares";
const GROUPS = "get /api/label/{label_id}/shares/group";
const INVITES = "get /api/user/me/label-invites";

let eventSource: any;
class FakeEventSource {
  onmessage: any;
  constructor() {
    eventSource = this;
  }
  addEventListener() {}
  close() {}
}

vi.stubGlobal("EventSource", FakeEventSource);
vi.stubGlobal("useNuxtApp", () => ({ $checkapi: h.checkapi, $pinia: h.pinia }));
vi.stubGlobal("useToast", () => ({ add: h.toast }));
vi.stubGlobal("useCheckListsStore", (p?: Pinia) => useCheckListsStore(p));

// The composables are shared for the whole app and hold on to their stores, so all tests
// use one Pinia and reset the state.
h.pinia = createPinia();
setActivePinia(h.pinia);
useSyncNotices();
useSync();

beforeEach(async () => {
  setConnectivity(true);
  h.checkapi.mockReset();
  h.toast.mockReset();
  h.cursor = 0;
  answers = {};
  h.checkapi.mockImplementation(async (path: string, opts: any) => {
    const answer = answers[`${opts.method} ${path}`];
    if (answer) return answer(opts);
    return path === "/api/changes" ? emptyDelta() : [];
  });
  for (const store of [useCheckListsStore(), useCheckListsLabelStore(), useLabelShareStore(), useInviteStore()]) {
    (store as any).$reset();
  }
  useUserStore().$patch({ me: { id: "me" } as any });
});
afterEach(async () => {
  await useOutbox().clearAll();
  __resetTabCursorForTests();
});

const chips = (id: string) => useCheckListsStore().get(id)!.labels.map((l) => l.id);

// ── refused operations ───────────────────────────────────────────────────────

describe("an attach the server refuses", () => {
  it.each([403, 404])("%s: the chip goes away, with one notice", async (status) => {
    const id = `C${status}`; // the same card would not get a second notice
    const L = label("L", { my_permission: "edit", is_shared: true });
    useCheckListsLabelStore().labels = [L];
    useCheckListsStore().checkLists = [card(id, "owner")];
    setConnectivity(false);
    await useCheckListsLabelStore().addCheckListLabel(id, "L");
    expect(chips(id)).toEqual(["L"]);

    answers[ATTACH] = () => Promise.reject(refused(status));
    answers[CARD] = () => card(id, "owner");
    setConnectivity(true);
    await vi.waitFor(() => expect(chips(id)).toEqual([]));

    expect(count(ATTACH)).toBe(1);
    expect(useOutbox().pendingCount.value).toBe(0);
    expect(h.toast).toHaveBeenCalledTimes(1);
    expect(h.toast.mock.calls[0]![0].title).toBe(`“L” couldn’t be added to “card ${id}”`);
  });

  it("the card keeps edits that are still waiting", async () => {
    useCheckListsLabelStore().labels = [label("L")];
    useCheckListsStore().checkLists = [card("D", "owner")];
    setConnectivity(false);
    await useCheckListsLabelStore().addCheckListLabel("D", "L");
    await useCheckListsStore().update("D", { name: "renamed offline" } as CheckListUpdateType);

    answers[ATTACH] = () => Promise.reject(refused(403));
    answers["patch /api/checklist/{checklist_id}"] = () => Promise.reject(refused(503));
    answers[CARD] = () => card("D", "owner");
    setConnectivity(true);
    await vi.waitFor(() => expect(chips("D")).toEqual([]));
    expect(useCheckListsStore().get("D")!.name).toBe("renamed offline");
  });

  it("reads the card later when that fails at first", async () => {
    useCheckListsLabelStore().labels = [label("L")];
    useCheckListsStore().checkLists = [card("E", "owner")];
    answers[ATTACH] = () => Promise.reject(refused(403));
    answers[CARD] = () => Promise.reject(refused(502));
    await useCheckListsLabelStore().addCheckListLabel("E", "L");
    await vi.waitFor(() => expect(count(CARD)).toBe(1));
    expect(chips("E")).toEqual(["L"]);

    answers[CARD] = () => card("E", "owner");
    expect(await applyDelta(h.pinia)).toBe(true);
    expect(chips("E")).toEqual([]);
    await applyDelta(h.pinia);
    expect(count(CARD)).toBe(2);
  });

  it("puts the card right in lists that were replaced meanwhile, also in a filtered view", async () => {
    const store = useCheckListsStore();
    useCheckListsLabelStore().labels = [label("L")];
    store.checkLists = [card("K", "owner")];
    answers[ATTACH] = () => Promise.reject(refused(403));
    answers[CARD] = () => {
      store.checkLists = store.checkLists.map((c) => ({ ...c }));
      store.searchResults = [card("K", "owner", [label("L")])];
      return card("K", "owner");
    };
    await useCheckListsLabelStore().addCheckListLabel("K", "L");
    await vi.waitFor(() => expect(chips("K")).toEqual([]));
    expect(store.searchResults![0]!.labels).toEqual([]);
  });

  it("does not bring back a card that is gone by now", async () => {
    useCheckListsLabelStore().labels = [label("L")];
    useCheckListsStore().checkLists = [card("F", "view")];
    answers[ATTACH] = () => Promise.reject(refused(403));
    answers["get /api/changes"] = () => ({ ...emptyDelta(), removed_checklist_ids: ["F"] });
    await useCheckListsLabelStore().addCheckListLabel("F", "L");
    await vi.waitFor(() => expect(useCheckListsStore().checkLists).toEqual([]));
    await applyDelta(h.pinia);
    expect(count(CARD)).toBe(0);
  });
});

describe("a removal the server refuses", () => {
  it("403: the chip of the card owner comes back, with a notice", async () => {
    const L = label("L", { is_shared: true });
    useCheckListsLabelStore().labels = [L];
    useCheckListsStore().checkLists = [card("G", "edit", [L])];
    answers[REMOVE] = () => Promise.reject(refused(403));
    answers[CARD] = () => card("G", "edit", [L]);
    await useCheckListsLabelStore().removeCheckListLabel("G", "L");
    expect(chips("G")).toEqual([]);
    await vi.waitFor(() => expect(chips("G")).toEqual(["L"]));
    expect(h.toast.mock.calls[0]![0].title).toBe("“L” couldn’t be removed from “card G”");
  });

  it("404: the card is gone, no notice", async () => {
    useCheckListsStore().checkLists = [card("H", "edit", [label("L")])];
    answers[REMOVE] = () => Promise.reject(refused(404));
    answers[CARD] = () => Promise.reject(refused(404));
    await useCheckListsLabelStore().removeCheckListLabel("H", "L");
    await vi.waitFor(() => expect(count(CARD)).toBe(1));
    expect(h.toast).not.toHaveBeenCalled();
  });
});

it("a chip added on the card of somebody else is private", async () => {
  setConnectivity(false);
  const labels = useCheckListsLabelStore();
  labels.labels = [label("L")];
  useCheckListsStore().checkLists = [card("I", "view"), card("J", "owner")];
  await labels.addCheckListLabel("I", "L");
  await labels.addCheckListLabel("J", "L");
  expect(useCheckListsStore().get("I")!.private_label_ids).toEqual(["L"]);
  expect(useCheckListsStore().get("J")!.private_label_ids).toEqual([]);
  await labels.removeCheckListLabel("I", "L");
  expect(useCheckListsStore().get("I")!.private_label_ids).toEqual([]);
});

// ── shares and invites ───────────────────────────────────────────────────────

describe("shares and invites are online-only", () => {
  it.each<[string, () => Promise<unknown>]>([
    ["share", () => useLabelShareStore().upsertShare("L", "ben", "view")],
    ["end a share", () => useLabelShareStore().revokeShare("L", "ben")],
    ["leave", () => useLabelShareStore().leave("L")],
    ["share with a group", () => useLabelShareStore().upsertGroupShare("L", "team", "view")],
    ["end a group share", () => useLabelShareStore().revokeGroupShare("L", "team")],
    ["accept", () => useInviteStore().acceptLabel("L")],
    ["decline", () => useInviteStore().declineLabel("L")],
  ])("offline: %s is refused, nothing is sent or queued", async (_, act) => {
    setConnectivity(false);
    useInviteStore().pendingLabels = [{ label_id: "L" } as any];
    await expect(act()).rejects.toBeInstanceOf(OfflineError);
    expect(h.checkapi).not.toHaveBeenCalled();
    expect(useOutbox().pendingCount.value).toBe(0);
    expect(useInviteStore().pendingLabels).toHaveLength(1);
  });

  it("keeps the lists in step with the answers", async () => {
    const store = useLabelShareStore();
    const path = "/api/label/{label_id}/shares/{user_id}";
    answers[`put ${path}`] = ({ path: p, body }) => ({ user_id: p.user_id, ...body });
    await store.upsertShare("L", "ben", "view");
    await store.upsertShare("L", "me", "view");
    await store.upsertShare("L", "ben", "edit");
    expect(store.sharesFor("L")).toEqual([
      { user_id: "ben", permission: "edit" },
      { user_id: "me", permission: "view" },
    ]);
    await store.leave("L");
    expect(h.checkapi).toHaveBeenLastCalledWith(
      path,
      expect.objectContaining({ method: "delete", path: { label_id: "L", user_id: "me" } })
    );
    expect(store.sharesFor("L").map((s) => s.user_id)).toEqual(["ben"]);
  });

  it("accepting an invite sorts the label in, declining only drops the invite", async () => {
    const invites = useInviteStore();
    invites.pendingLabels = [{ label_id: "L" }, { label_id: "M" }] as any;
    useCheckListsLabelStore().labels = [label("low")];
    answers["post /api/label/{label_id}/invites/accept"] = () => label("L", { my_permission: "view", sort_order: 20 });
    await invites.acceptLabel("L");
    await invites.declineLabel("M");
    expect(useCheckListsLabelStore().labels.map((l) => l.id)).toEqual(["L", "low"]);
    expect(invites.pendingLabels).toEqual([]);
  });
});

// ── live refresh ─────────────────────────────────────────────────────────────

describe("live refresh", () => {
  const event = (upd_prop: string, cl_id: string) =>
    eventSource.onmessage({ data: JSON.stringify({ upd_prop, cl_id, cli_id: null }) });

  beforeEach(() => {
    useSync().connect();
    useCheckListsLabelStore().labels = [label("L", { is_shared: true }), label("M", { my_permission: "view" })];
  });
  afterEach(() => useSync().disconnect());

  it("a `label` event reads the open shares and the invites again", async () => {
    useLabelShareStore().setOpen("L");
    answers[SHARES] = () => [{ user_id: "ben" }];
    answers[INVITES] = () => [{ label_id: "N" }];
    event("label", "L");
    await vi.waitFor(() => expect(useLabelShareStore().sharesFor("L")).toHaveLength(1));
    await vi.waitFor(() => expect(useInviteStore().pendingLabels).toHaveLength(1));
    expect(count(GROUPS)).toBe(1);
  });

  it("reads no shares of another label, or of a label of somebody else", async () => {
    useLabelShareStore().setOpen("L");
    event("label", "M");
    useLabelShareStore().setOpen("M");
    event("label", "M");
    await vi.waitFor(() => expect(count(INVITES)).toBe(2));
    expect(count(SHARES)).toBe(0);
  });

  it("so does a change that arrives with the delta only", async () => {
    // Who is poked for a card gets no `label` event for the same change.
    useLabelShareStore().setOpen("L");
    useInviteStore().pendingLabels = [{ label_id: "N" }] as any;
    let sent = false;
    answers["get /api/changes"] = () => {
      const labels = sent ? [] : [label("L", { is_shared: true }), label("N", { my_permission: "view" })];
      sent = true;
      return { ...emptyDelta(), labels };
    };
    event("changes_available", "C");
    await vi.waitFor(() => expect(count(SHARES)).toBe(1));
    await vi.waitFor(() => expect(useInviteStore().pendingLabels).toEqual([]));
  });
});
