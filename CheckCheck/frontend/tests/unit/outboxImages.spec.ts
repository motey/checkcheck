import { describe, expect, it } from "vitest";
import {
  coalesce,
  errorCodeOf,
  OutboxEngine,
  opOwnWrites,
  outboxFieldGuard,
  partitionResync,
  pendingChecklistIds,
  queuedImageSources,
  type OutboxEvent,
  type OutboxOp,
  type OutboxOpInput,
} from "@/utils/outbox";
import {
  checklistCreateOp,
  checklistDeleteOp,
  checklistDuplicateOp,
  imageCreateOp,
  imageDeleteOp,
  imagePositionOp,
} from "@/utils/outboxOps";
import { mergeDelta } from "@/utils/deltaApply";

let seq = 0;
const op = (input: OutboxOpInput): OutboxOp => ({ ...input, seq: ++seq, opId: `o${seq}`, enqueuedAt: 0, attempts: 0 });
const queueOf = (...inputs: OutboxOpInput[]) =>
  inputs.reduce<OutboxOp[]>((queue, input) => coalesce(queue, op(input)), []);
const names = (queue: readonly OutboxOp[]) => queue.map((o) => `${o.kind} ${o.entityId}`);
const copy = (source: string, target: string, image_ids: Record<string, string>) =>
  checklistDuplicateOp(source, target, { image_ids });

describe("folding queued image ops", () => {
  it("a removed image is never uploaded", () => {
    expect(queueOf(imageCreateOp("c", "i", 0), imagePositionOp("c", "i", 3), imageDeleteOp("c", "i"))).toEqual([]);
  });

  it("unless the upload is running", () => {
    const upload = op(imageCreateOp("c", "i", 0));
    expect(names(coalesce([upload], op(imageDeleteOp("c", "i")), new Set([upload.seq])))).toEqual([
      "create i",
      "delete i",
    ]);
  });

  it("only the last place is sent, and none for a removed image", () => {
    const moved = queueOf(imagePositionOp("c", "i", 1), imagePositionOp("c", "j", 2), imagePositionOp("c", "i", 3));
    expect(moved.map((o) => o.request.body!.index)).toEqual([3, 2]);
    expect(names(coalesce(moved, op(imageDeleteOp("c", "i"))))).toEqual(["position j", "delete i"]);
  });

  it("a card that never reached the server takes its images along", () => {
    const queue = queueOf(
      checklistCreateOp("c", {}),
      imageCreateOp("c", "i", 0),
      imageCreateOp("other", "j", 0),
      checklistDeleteOp("c")
    );
    expect(names(queue)).toEqual(["create j"]);
  });

  it("a queued copy of the card still gets the image as it was", () => {
    const base = [imageCreateOp("c", "i", 0), copy("c", "copy", { i: "i2" })];
    expect(names(queueOf(...base, imageDeleteOp("c", "i")))).toEqual(["create i", "duplicate copy", "delete i"]);
    const moved = queueOf(imagePositionOp("c", "i", 1), copy("c", "copy", {}), imagePositionOp("c", "i", 2));
    expect(moved.map((o) => o.request.body!.index)).toEqual([1, undefined, 2]);
  });
});

describe("while an image op is queued", () => {
  const queue = queueOf(imageCreateOp("c", "i", 0));

  it("the card is marked as not synced", () => {
    expect([...pendingChecklistIds(queue)]).toEqual(["c"]);
  });

  it("a delta keeps the images of the card, without reporting a conflict", () => {
    const card = (images: unknown[], name = "old"): any => ({ id: "c", name, position: { index: 0 }, labels: [], images });
    const target = { checkLists: [card([{ id: "i" }])], items: {}, labels: [] };
    const delta = { checklists: [card([], "new")] } as unknown as ChangesResponseType;
    const { conflicts } = mergeDelta(target, delta, outboxFieldGuard(queue));
    expect(target.checkLists[0]).toMatchObject({ name: "new", images: [{ id: "i" }] });
    expect(conflicts).toEqual([]);
    mergeDelta(target, delta, outboxFieldGuard([]));
    expect(target.checkLists[0].images).toEqual([]);
  });

  it("its index is not mistaken for the index of a card or an item", () => {
    expect(opOwnWrites(imagePositionOp("c", "i", 1))).toEqual([]);
  });
});

it("after a server reset only images of cards that still exist are sent", () => {
  const queue = queueOf(
    imageCreateOp("known", "new", 0),
    imageCreateOp("gone", "x", 0),
    imagePositionOp("known", "old", 1),
    imageDeleteOp("known", "lost"),
    copy("known", "copy", { old: "old2" }),
    imagePositionOp("copy", "old2", 5)
  );
  const { kept, dropped } = partitionResync(queue, new Set(["known", "old"]));
  expect(names(kept)).toEqual(["create new", "position old", "duplicate copy", "position old2"]);
  expect(names(dropped)).toEqual(["create x", "delete lost"]);
});

it("knows where the images are that the server does not have yet", () => {
  const queue = queueOf(
    imageCreateOp("c", "i", 0),
    copy("c", "c2", { i: "i2", server: "s2" }),
    copy("c2", "c3", { i2: "i3", s2: "s3" })
  );
  const photo = { photoId: "i" };
  const server = { checklistId: "c", imageId: "server" };
  expect(Object.fromEntries(queuedImageSources(queue))).toEqual({ i: photo, i2: photo, i3: photo, s2: server, s3: server });
  // Uploaded: the copies can be read from the source card.
  expect(queuedImageSources(queue.slice(1)).get("i3")).toEqual({ checklistId: "c", imageId: "i" });
});

it("reads the reason of a refusal", () => {
  expect(errorCodeOf({ data: { detail: { code: "image_too_large" } } })).toBe("image_too_large");
  expect(errorCodeOf({ data: { detail: "text" } })).toBeUndefined();
  expect(errorCodeOf(new Error())).toBeUndefined();
});

describe("engine events", () => {
  function engine(transport: (op: OutboxOp) => Promise<void>) {
    const events: OutboxEvent[] = [];
    const pending: number[] = [];
    const outbox = new OutboxEngine({
      store: { load: async () => [], put: async () => {}, remove: async () => {}, clear: async () => {} },
      transport,
      emit: (e) => events.push(e),
      onChange: (n) => pending.push(n),
      isOnline: () => online,
    });
    let online = true;
    return { outbox, events, pending, setOnline: (up: boolean) => (online = up) };
  }

  it("passes the reason on", async () => {
    const refusal = Object.assign(new Error(), { status: 413, data: { detail: { code: "image_quota_exceeded" } } });
    const { outbox, events } = engine(() => Promise.reject(refusal));
    await outbox.enqueue(imageCreateOp("c", "i", 0));
    await expect.poll(() => events[0]).toMatchObject({ type: "op-dropped", status: 413, code: "image_quota_exceeded" });
  });

  it("reports ops that were never sent", async () => {
    const { outbox, events, setOnline } = engine(async () => {});
    setOnline(false);
    await outbox.enqueue(imageCreateOp("c", "i", 0));
    await outbox.enqueue(imageCreateOp("gone", "j", 0));
    await outbox.enqueue(imageDeleteOp("c", "i"));
    await outbox.reconcileResync(new Set(["c"]));
    expect(events.map((e) => (e.type === "idle" ? e.type : `${e.type} ${e.op.entityId}`))).toEqual([
      "op-discarded i",
      "op-discarded j",
    ]);
  });

  it("reports a change in the same tick, before it is stored", () => {
    const { outbox, pending } = engine(async () => {});
    void outbox.enqueue(imageCreateOp("c", "i", 0));
    expect(pending).toEqual([1]);
  });
});
