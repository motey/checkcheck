// @vitest-environment jsdom
// (createSharedComposable only shares in a browser.)
// Images from the store action to the server and back: real stores, outbox, delta path and
// photo storage. Only the HTTP client and the toasts are fakes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia, type Pinia } from "pinia";

const h = vi.hoisted(() => ({ checkapi: vi.fn(), toast: vi.fn(), pinia: null as any, localFirst: true }));
vi.mock("@/utils/localFirst", () => ({ isLocalFirstEnabled: () => h.localFirst }));

import { useCheckListsStore } from "@/stores/checklist";
import { useCheckListsItemStore } from "@/stores/checklist_item";
import { usePublicConfigStore } from "@/stores/publicConfig";
import { useOutbox } from "@/composables/useOutbox";
import { useSyncNotices } from "@/composables/useSyncNotices";
import { setConnectivity } from "@/utils/connectivity";
import { __resetTabCursorForTests, applyDelta, clearLocalState } from "@/utils/localSnapshot";
import { useImageSrc } from "@/composables/useImageSrc";
import * as photoDb from "@/utils/photoDb";

const UPLOAD = "post /api/checklist/{checklist_id}/image";
const DELETE = "delete /api/checklist/{checklist_id}/image/{image_id}";
const MOVE = "patch /api/checklist/{checklist_id}/image/{image_id}";
const CARD = "get /api/checklist/{checklist_id}";
const DELTA = "get /api/changes";

const image = (id: string, index: number): CardImageType => ({
  id,
  index,
  width: 40,
  height: 30,
  size: 3,
  mime_type: "image/png",
});
const card = (id: string, images: CardImageType[] = []): any => ({
  id,
  name: `card ${id}`,
  text: "",
  owner_id: "me",
  my_permission: "owner",
  labels: [],
  private_label_ids: [],
  images,
  position: { index: 1, pinned: false, archived: false },
});
const delta = (over: any = {}) => ({
  next_cursor: 0,
  full_resync: false,
  checklists: [],
  items: [],
  labels: [],
  checklist_tombstones: [],
  item_tombstones: [],
  label_tombstones: [],
  removed_checklist_ids: [],
  ...over,
});
const refused = (status: number, code?: string) =>
  Object.assign(new Error(`HTTP ${status}`), { status, data: { detail: code ? { code } : "no" } });
const photo = (s = "img") => ({ blob: new Blob([s], { type: "image/png" }), width: 40, height: 30 });

let answers: Record<string, (opts: any) => unknown>;
const requests = (call: string) =>
  h.checkapi.mock.calls.filter(([path, opts]: any) => `${opts.method} ${path}` === call).map(([, opts]: any) => opts);

vi.stubGlobal("useNuxtApp", () => ({ $checkapi: h.checkapi, $pinia: h.pinia }));
vi.stubGlobal("useToast", () => ({ add: h.toast }));
vi.stubGlobal("useCheckListsItemStore", (p?: Pinia) => useCheckListsItemStore(p));
h.pinia = createPinia();
setActivePinia(h.pinia);
useSyncNotices();

const store = useCheckListsStore();
const images = (id = "C") => store.get(id)!.images.map((i) => i.id);

beforeEach(() => {
  h.localFirst = true;
  setConnectivity(true);
  h.checkapi.mockReset();
  h.toast.mockReset();
  answers = { [DELTA]: () => delta() };
  h.checkapi.mockImplementation(async (path: string, opts: any) => answers[`${opts.method} ${path}`]?.(opts) ?? {});
  store.$reset();
  usePublicConfigStore().$patch({ config: { image_max_per_card: 3, image_max_file_size: 5 * 1024 * 1024 } as any });
  store.checkLists = [card("C")];
});
afterEach(async () => {
  vi.restoreAllMocks();
  await clearLocalState();
  __resetTabCursorForTests();
});

describe("adding a photo", () => {
  it("offline: on the card right away, uploaded later, then no longer stored", async () => {
    setConnectivity(false);
    await store.addImage("C", photo("one"));
    await store.addImage("C", photo("two"));
    const [first, second] = images() as [string, string];
    expect(store.get("C")!.images[0]).toMatchObject({ width: 40, height: 30, size: 3, mime_type: "image/png", index: 0 });
    expect(useOutbox().imageSources.value.get(first)).toEqual({ photoId: first });
    expect(await (await photoDb.readPhoto(first))!.text()).toBe("one");
    expect(h.checkapi).not.toHaveBeenCalled();

    setConnectivity(true);
    await vi.waitFor(() => expect(useOutbox().pendingCount.value).toBe(0));
    const uploads = requests(UPLOAD);
    expect(uploads.map((o) => o.query)).toEqual([
      { id: first, index: 0 },
      { id: second, index: 0.4 },
    ]);
    expect(uploads[0]).toMatchObject({ path: { checklist_id: "C" }, headers: { "Content-Type": "image/png" } });
    expect(uploads[0].body.size).toBe(3);
    await vi.waitFor(async () => expect(await photoDb.readPhoto(second)).toBeNull());
    expect(useOutbox().imageSources.value.size).toBe(0);
    expect(images()).toEqual([first, second]);
  });

  it("not stored: the card does not change and nothing is queued", async () => {
    setConnectivity(false);
    const put = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    await expect(store.addImage("C", photo())).rejects.toMatchObject({ code: "image_storage_failed" });
    put.mockRestore();
    expect(images()).toEqual([]);
    expect(useOutbox().pendingCount.value).toBe(0);
  });

  it("full card: refused before anything is stored", async () => {
    store.checkLists = [card("C", [image("a", 0), image("b", 1), image("c", 2)])];
    const save = vi.spyOn(IDBObjectStore.prototype, "put");
    await expect(store.addImage("C", photo())).rejects.toMatchObject({ code: "image_card_limit" });
    expect(save).not.toHaveBeenCalled();
  });

  it("removed before the upload: nothing is sent, the photo is gone", async () => {
    setConnectivity(false);
    await store.addImage("C", photo());
    const id = images()[0]!;
    await store.removeImage("C", id);
    expect(images()).toEqual([]);
    expect(useOutbox().pendingCount.value).toBe(0);
    await vi.waitFor(async () => expect(await photoDb.readPhoto(id)).toBeNull());
  });

  it("logout removes stored photos", async () => {
    setConnectivity(false);
    await store.addImage("C", photo());
    const id = images()[0]!;
    await clearLocalState();
    expect(await photoDb.readPhoto(id)).toBeNull();
  });
});

describe("a refused upload", () => {
  it.each([
    ["Q", 413, "image_quota_exceeded", "storage is full"],
    ["P", 413, undefined, "proxy"],
    ["S", 403, undefined, "no longer edit"],
  ])("card %s, %s %s: one message, the images leave the card", async (id, status, code, reason) => {
    store.checkLists = [card(id, [image("old", 0)])];
    setConnectivity(false);
    await store.addImage(id, photo());
    await store.addImage(id, photo());
    const photoId = images(id)[1]!;
    answers[UPLOAD] = () => Promise.reject(refused(status, code));
    // Also while the card cannot be read again.
    answers[CARD] = () => Promise.reject(refused(502));
    setConnectivity(true);
    await vi.waitFor(() => expect(images(id)).toEqual(["old"]));
    expect(h.toast).toHaveBeenCalledTimes(1);
    expect(h.toast.mock.calls[0]![0].title).toContain(`“card ${id}”`);
    expect(h.toast.mock.calls[0]![0].description).toContain(reason);
    await vi.waitFor(async () => expect(await photoDb.readPhoto(photoId)).toBeNull());
  });

  it("is tried again after a server error, with the same photo", async () => {
    setConnectivity(false);
    await store.addImage("C", photo());
    answers[UPLOAD] = () => Promise.reject(refused(503));
    setConnectivity(true);
    await vi.waitFor(() => expect(requests(UPLOAD)).toHaveLength(1));
    delete answers[UPLOAD];
    await vi.waitFor(() => {
      useOutbox().drainNow();
      expect(useOutbox().pendingCount.value).toBe(0);
    });
    expect(requests(UPLOAD).at(-1).body.size).toBe(3);
  });
});

describe("a photo that is not stored here any more", () => {
  const addAndLose = async (id: string) => {
    store.checkLists = [card(id)];
    setConnectivity(false);
    await store.addImage(id, photo());
    await photoDb.clearPhotos();
  };

  it("another tab has uploaded it: all is well", async () => {
    await addAndLose("T");
    setConnectivity(true);
    await vi.waitFor(() => expect(useOutbox().pendingCount.value).toBe(0));
    expect(requests(UPLOAD)[0].body.size).toBe(0);
    expect(images("T")).toHaveLength(1);
    expect(h.toast).not.toHaveBeenCalled();
  });

  it("nobody has: the image leaves the card, with a message", async () => {
    await addAndLose("L");
    answers[UPLOAD] = () => Promise.reject(refused(422, "image_unsupported"));
    answers[CARD] = () => card("L");
    setConnectivity(true);
    await vi.waitFor(() => expect(images("L")).toEqual([]));
    expect(h.toast.mock.calls[0]![0].description).toContain("no longer stored");
  });
});

describe("order and removal", () => {
  beforeEach(() => {
    store.checkLists = [card("C", [image("a", 0), image("b", 1), image("c", 2)])];
    store.searchResults = [card("C", [image("a", 0), image("b", 1), image("c", 2)])];
  });

  it("shows and sends a move, in every list", async () => {
    await store.moveImage("C", "c", 0);
    expect(images()).toEqual(["c", "a", "b"]);
    expect(store.searchResults![0]!.images.map((i) => i.id)).toEqual(["c", "a", "b"]);
    await vi.waitFor(() => expect(requests(MOVE)).toHaveLength(1));
    expect(requests(MOVE)[0]).toMatchObject({ path: { checklist_id: "C", image_id: "c" }, body: { index: -0.4 } });
  });

  it("a refused removal brings the image back", async () => {
    answers[DELETE] = () => Promise.reject(refused(403));
    answers[CARD] = () => card("C", [image("a", 0), image("b", 1)]);
    await store.removeImage("C", "a");
    expect(images()).toEqual(["b", "c"]);
    await vi.waitFor(() => expect(images()).toEqual(["a", "b"]));
    expect(h.toast.mock.calls[0]![0].title).toBe("An image couldn’t be removed from “card C”");
  });
});

it("a copy has the images of its source, under the ids the server is told", async () => {
  store.checkLists = [card("C", [image("a", 0)])];
  setConnectivity(false);
  await store.addImage("C", photo());
  const [, queued] = images();
  const copy = await store.duplicate("C");
  const sources = useOutbox().imageSources.value;
  expect(copy.images.map((i) => sources.get(i.id))).toEqual([{ checklistId: "C", imageId: "a" }, { photoId: queued }]);

  setConnectivity(true);
  await vi.waitFor(() => expect(useOutbox().pendingCount.value).toBe(0));
  const [request] = requests("post /api/checklist/{checklist_id}/duplicate");
  expect(request.body.image_ids).toEqual({ a: copy.images[0]!.id, [queued!]: copy.images[1]!.id });
});

describe("the address of an image", () => {
  const { srcOf } = useImageSrc({ checklistId: "C" });
  beforeEach(() => {
    // jsdom has no object URLs.
    let n = 0;
    URL.createObjectURL = () => `blob:${n++}`;
    URL.revokeObjectURL = vi.fn();
  });

  it("is the photo on this device until the upload is through", async () => {
    setConnectivity(false);
    await store.addImage("C", photo());
    const id = images()[0]!;
    expect(srcOf(id, 160)).toBeNull(); // still reading
    await vi.waitFor(() => expect(srcOf(id, 160)).toBe("blob:0"));
    expect(srcOf(id)).toBe("blob:0");
    const copy = await store.duplicate("C");
    expect(srcOf(copy.images[0]!.id, 160)).toBe("blob:0");

    setConnectivity(true);
    await vi.waitFor(() => expect(srcOf(id, 160)).toBe(`/api/checklist/C/image/${id}/preview/160`));
    await clearLocalState();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:0");
  });

  it("is the image of the source card for a queued copy", async () => {
    store.checkLists = [card("C", [image("a", 0)])];
    setConnectivity(false);
    const copy = await store.duplicate("C");
    const { srcOf: ofCopy } = useImageSrc({ checklistId: copy.id });
    expect(ofCopy(copy.images[0]!.id, 160)).toBe("/api/checklist/C/image/a/preview/160");
  });

  it("is the server when the photo is not here", async () => {
    setConnectivity(false);
    await store.addImage("C", photo());
    const id = images()[0]!;
    await photoDb.clearPhotos();
    await vi.waitFor(() => expect(srcOf(id)).toBe(`/api/checklist/C/image/${id}`));
  });
});

it("a server reset keeps a photo that waits for its upload", async () => {
  setConnectivity(false);
  await store.addImage("C", photo());
  const [queued] = images();
  answers[DELTA] = () => delta({ full_resync: true, next_cursor: 1, checklists: [card("C")] });
  await applyDelta(h.pinia);
  expect(images()).toEqual([queued]);
  expect(await photoDb.readPhoto(queued!)).not.toBeNull();
});

it("without the local-first mode images go straight to the server", async () => {
  h.localFirst = false;
  answers[UPLOAD] = ({ query }) => image(query.id, 7);
  await store.addImage("C", photo());
  expect(store.get("C")!.images).toMatchObject([{ index: 7 }]);
  await store.removeImage("C", images()[0]!);
  expect(requests(DELETE)).toHaveLength(1);
  expect(images()).toEqual([]);
  expect(useOutbox().pendingCount.value).toBe(0);
});
