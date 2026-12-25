import { checklistDeleteOp } from "@/utils/outboxOps";
import { describe, it, expect, vi } from "vitest";
import {
  OutboxEngine,
  affectsSidebarCounts,
  backoffMs,
  classifyError,
  coalesce,
  httpStatusOf,
  opOwnWrites,
  outboxFieldGuard,
  partitionResync,
  pendingChecklistIds,
  queuedCreateIds,
  queuedDeleteIds,
  type OutboxEvent,
  type OutboxOp,
  type OutboxOpInput,
  type OutboxStore,
} from "@/utils/outbox";
import { createOutboxStore } from "@/utils/outboxDb";
import { ANY_OWN_VALUE } from "@/utils/editGuard";
import {
  checklistLabelAddOp,
  checklistPositionOp,
  checklistUpdateOp,
  itemCreateOp,
  itemDeleteOp,
  itemPositionOp,
  itemStateOp,
  itemUpdateOp,
  itemsCheckAllOp,
  itemsDeleteCheckedOp,
  itemsSetCheckedOp,
  itemsSetPositionsOp,
  itemsSortByNameOp,
} from "@/utils/outboxOps";

// ── Helpers ──────────────────────────────────────────────────────────────────

const settle = async (n = 12) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

/** In-memory OutboxStore for engine-logic tests (no IndexedDB). Per-op like the
 *  real store: keyed by `opId`, so concurrent engines don't clobber each other. */
function memStore(initial: OutboxOp[] = []) {
  const map = new Map<string, OutboxOp>(initial.map((o) => [o.opId, o]));
  const store: OutboxStore = {
    async load() {
      return [...map.values()].sort((a, b) => a.seq - b.seq);
    },
    async put(op) {
      map.set(op.opId, op);
    },
    async remove(opId) {
      map.delete(opId);
    },
    async clear() {
      map.clear();
    },
  };
  // `state.ops` kept as a live view for the existing assertions.
  return {
    store,
    state: {
      get ops() {
        return [...map.values()].sort((a, b) => a.seq - b.seq);
      },
    },
  };
}

/** A backoff scheduler we can flush by hand — deterministic retry timing. */
function manualScheduler() {
  const tasks: { fn: () => void }[] = [];
  return {
    scheduler(fn: () => void, _delayMs: number) {
      const task = { fn };
      tasks.push(task);
      return () => {
        const i = tasks.indexOf(task);
        if (i >= 0) tasks.splice(i, 1);
      };
    },
    flush() {
      tasks.splice(0).forEach((t) => t.fn());
    },
    get size() {
      return tasks.length;
    },
  };
}

const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });
const networkError = () => new Error("network down");

// Op input builders (the shape WI-8/WI-9 stores will produce).
function itemCreate(id: string, clId = "cl1"): OutboxOpInput {
  return {
    entityType: "item",
    entityId: id,
    kind: "create",
    request: {
      method: "post",
      path: "/api/checklist/{checklist_id}/item",
      pathParams: { checklist_id: clId },
      body: { id, text: "" },
    },
  };
}
function itemUpdate(id: string, body: Record<string, unknown>, clId = "cl1"): OutboxOpInput {
  return {
    entityType: "item",
    entityId: id,
    kind: "update",
    request: {
      method: "patch",
      path: "/api/checklist/{checklist_id}/item/{checklist_item_id}",
      pathParams: { checklist_id: clId, checklist_item_id: id },
      body,
    },
  };
}
function itemDelete(id: string, clId = "cl1"): OutboxOpInput {
  return {
    entityType: "item",
    entityId: id,
    kind: "delete",
    request: {
      method: "delete",
      path: "/api/checklist/{checklist_id}/item/{checklist_item_id}",
      pathParams: { checklist_id: clId, checklist_item_id: id },
    },
  };
}

function checklistCreate(id: string): OutboxOpInput {
  return {
    entityType: "checklist",
    entityId: id,
    kind: "create",
    request: { method: "post", path: "/api/checklist", body: { id } },
  };
}
function checklistDelete(id: string): OutboxOpInput {
  return {
    entityType: "checklist",
    entityId: id,
    kind: "delete",
    request: {
      method: "delete",
      path: "/api/checklist/{checklist_id}",
      pathParams: { checklist_id: id },
    },
  };
}
/** A checklist⇄label association op (WI-9): entity id is the "{clId}:{labelId}" pair. */
function labelAttach(clId: string, labelId: string): OutboxOpInput {
  return {
    entityType: "label",
    entityId: `${clId}:${labelId}`,
    kind: "create",
    request: {
      method: "put",
      path: "/api/checklist/{checklist_id}/label/{label_id}",
      pathParams: { checklist_id: clId, label_id: labelId },
    },
  };
}

/** A checklist⇄label detach op (WI-9): entity id is the "{clId}:{labelId}" pair. */
function labelDetach(clId: string, labelId: string): OutboxOpInput {
  return {
    entityType: "label",
    entityId: `${clId}:${labelId}`,
    kind: "delete",
    request: {
      method: "delete",
      path: "/api/checklist/{checklist_id}/label/{label_id}",
      pathParams: { checklist_id: clId, label_id: labelId },
    },
  };
}
/** A checklist position op (reorder / archive / pin). */
function checklistPosition(id: string, body: Record<string, unknown>): OutboxOpInput {
  return {
    entityType: "checklist",
    entityId: id,
    kind: "position",
    request: {
      method: "patch",
      path: "/api/checklist/{checklist_id}/position",
      pathParams: { checklist_id: id },
      body,
    },
  };
}

/** A bulk "uncheck all" op: entity is the CARD, kind is append-only. */
function bulkUncheck(clId: string): OutboxOpInput {
  return {
    entityType: "item",
    entityId: clId,
    kind: "bulk_uncheck",
    request: {
      method: "post",
      path: "/api/checklist/{checklist_id}/items/uncheck-all",
      pathParams: { checklist_id: clId },
    },
  };
}
/** A bulk "delete checked" op: entity is the CARD, kind is append-only. */
function bulkDeleteChecked(clId: string): OutboxOpInput {
  return {
    entityType: "item",
    entityId: clId,
    kind: "bulk_delete_checked",
    request: {
      method: "post",
      path: "/api/checklist/{checklist_id}/items/delete-checked",
      pathParams: { checklist_id: clId },
    },
  };
}

/** Materialise an OutboxOp (with seq) from an input — for pure coalesce tests. */
function op(seq: number, input: OutboxOpInput): OutboxOp {
  return { ...input, seq, opId: `op${seq}`, enqueuedAt: seq, attempts: 0 };
}

// ── queuedCreateIds (the `known=` filter for the delta pull) ─────────────────

describe("queuedCreateIds", () => {
  it("returns only ids with a queued create of the requested entity type", () => {
    const queue = [
      op(1, itemCreate("i1")),
      op(2, itemUpdate("i1", { text: "t" })),
      op(3, {
        entityType: "checklist",
        entityId: "cl-new",
        kind: "create",
        request: { method: "post", path: "/api/checklist", body: { id: "cl-new" } },
      }),
      op(4, {
        entityType: "checklist",
        entityId: "cl-old",
        kind: "update",
        request: {
          method: "patch",
          path: "/api/checklist/{checklist_id}",
          pathParams: { checklist_id: "cl-old" },
          body: { name: "n" },
        },
      }),
    ];
    // The delta pull excludes these from `known=` so the server can't report an
    // offline-created card as revoked before its create drains.
    expect(queuedCreateIds(queue, "checklist")).toEqual(new Set(["cl-new"]));
    expect(queuedCreateIds(queue, "item")).toEqual(new Set(["i1"]));
    expect(queuedDeleteIds(queue, "checklist")).toEqual(new Set());
    queue.push(op(5, checklistDeleteOp("cl-old")));
    expect(queuedDeleteIds(queue, "checklist")).toEqual(new Set(["cl-old"]));
    expect(queuedDeleteIds(queue, "item")).toEqual(new Set());
  });
});

// ── Error classification (protocol §8) ───────────────────────────────────────

describe("classifyError", () => {
  it("treats the named terminal statuses as terminal", () => {
    for (const s of [400, 403, 404, 409, 410, 422]) {
      expect(classifyError(s)).toBe("terminal");
    }
  });
  it("treats network (no status) and 5xx as retryable", () => {
    expect(classifyError(undefined)).toBe("retryable");
    for (const s of [500, 502, 503, 504]) expect(classifyError(s)).toBe("retryable");
  });
  it("keeps auth / timeout / rate-limit retryable (documented defaults)", () => {
    for (const s of [401, 408, 429]) expect(classifyError(s)).toBe("retryable");
  });
});

describe("httpStatusOf", () => {
  it("reads status from ofetch-style errors", () => {
    expect(httpStatusOf(Object.assign(new Error(), { status: 409 }))).toBe(409);
    expect(httpStatusOf(Object.assign(new Error(), { statusCode: 410 }))).toBe(410);
    expect(httpStatusOf({ response: { status: 403 } })).toBe(403);
    expect(httpStatusOf(new Error("boom"))).toBeUndefined();
  });
});

describe("backoffMs", () => {
  it("grows exponentially and caps at 30s", () => {
    const noJitter = () => 1; // rand=1 → full delay
    expect(backoffMs(1, noJitter)).toBe(1000);
    expect(backoffMs(2, noJitter)).toBe(2000);
    expect(backoffMs(3, noJitter)).toBe(4000);
    expect(backoffMs(20, noJitter)).toBe(30000); // capped
  });
  it("applies jitter in [0.5x, 1x]", () => {
    expect(backoffMs(1, () => 0)).toBe(500);
    expect(backoffMs(1, () => 1)).toBe(1000);
  });
});

// ── Coalescing ───────────────────────────────────────────────────────────────

describe("coalesce", () => {
  it("collapses consecutive text edits to the same item, latest field wins", () => {
    const queue = [op(1, itemUpdate("i1", { text: "a" }))];
    const next = coalesce(queue, op(2, itemUpdate("i1", { text: "b" })));
    expect(next).toHaveLength(1);
    expect(next[0]!.seq).toBe(1); // merged into the existing op, keeps its slot
    expect(next[0]!.request.body).toEqual({ text: "b" });
  });

  it("merges field-by-field, preserving untouched fields", () => {
    const queue = [op(1, itemUpdate("i1", { text: "a", note: "keep" }))];
    const next = coalesce(queue, op(2, itemUpdate("i1", { text: "b" })));
    expect(next[0]!.request.body).toEqual({ text: "b", note: "keep" });
  });

  it("does not merge edits for different items", () => {
    const queue = [op(1, itemUpdate("i1", { text: "a" }))];
    const next = coalesce(queue, op(2, itemUpdate("i2", { text: "b" })));
    expect(next).toHaveLength(2);
  });

  it("does not merge different kinds for the same item", () => {
    const queue = [op(1, itemUpdate("i1", { text: "a" }))];
    const stateOp: OutboxOpInput = {
      entityType: "item",
      entityId: "i1",
      kind: "state",
      request: { method: "patch", path: "/x", body: { checked: true } },
    };
    const next = coalesce(queue, op(2, stateOp));
    expect(next).toHaveLength(2);
  });

  // A bulk op writes the same fields, so an edit made after it has to replay after it.
  it("does not fold an edit into one queued before a bulk op of the same card", () => {
    const untick = itemStateOp("cl1", "i1", { checked: false });
    const tick = itemStateOp("cl1", "i1", { checked: true });
    const queue = [op(1, tick), op(2, bulkUncheck("cl1"))];
    const next = coalesce(queue, op(3, tick));
    expect(next.map((o) => o.kind)).toEqual(["state", "bulk_uncheck", "state"]);
    // Another card's bulk op is no obstacle, and edits after the bulk op do fold.
    expect(coalesce([op(1, tick), op(2, bulkUncheck("cl2"))], op(3, untick))).toHaveLength(2);
    expect(coalesce(next, op(4, untick))).toHaveLength(3);
  });

  // The server outdents the subitems of a deleted item, so a later indent has to replay after it.
  it("does not fold a position into one queued before an item delete of the same card", () => {
    const queue = [
      op(1, itemPositionOp("cl1", "sub", { indentation: 0 })),
      op(2, itemDeleteOp("cl1", "parent")),
    ];
    const indent = itemPositionOp("cl1", "sub", { indentation: 1 });
    const next = coalesce(queue, op(3, indent));
    expect(next.map((o) => [o.kind, o.request.body?.indentation])).toEqual([
      ["position", 0],
      ["delete", undefined],
      ["position", 1],
    ]);
    // Another card's delete is no obstacle, and other edits still fold.
    expect(coalesce([queue[0]!, op(2, itemDeleteOp("cl2", "x"))], op(3, indent))).toHaveLength(2);
    const text = [op(1, itemUpdateOp("cl1", "sub", { text: "a" })), queue[1]!];
    expect(coalesce(text, op(3, itemUpdateOp("cl1", "sub", { text: "b" })))).toHaveLength(2);
  });

  // Without the heading in its place the server cannot tell which items the section op means.
  it("keeps the queued ops of a heading that is deleted after a section op", () => {
    const create = op(1, itemCreateOp("cl1", "h", { text: "H", kind: "heading" } as any));
    const move = op(2, itemPositionOp("cl1", "h", { index: 5 }));
    for (const section of [itemsCheckAllOp("cl1", "h", ["i1"]), itemsDeleteCheckedOp("cl1", "h")]) {
      const next = coalesce([create, move, op(3, section)], op(4, itemDeleteOp("cl1", "h")));
      expect(next.map((o) => o.seq)).toEqual([1, 2, 3, 4]);
    }
    // A section op on another card is no reason to keep it, nor one from before the heading.
    const other = op(3, itemsCheckAllOp("cl2", "h2", ["i1"]));
    expect(coalesce([create, move, other], op(4, itemDeleteOp("cl1", "h")))).toEqual([other]);
    const before = op(0, itemsCheckAllOp("cl1", "h2", ["i1"]));
    expect(coalesce([before, create, move], op(4, itemDeleteOp("cl1", "h")))).toEqual([before]);
  });

  // The bulk op works on what the server has by then: the new heading divides the list.
  it("keeps a new item that is deleted after a bulk op of its card", () => {
    const create = op(1, itemCreateOp("cl1", "h", { text: "H", kind: "heading" } as any));
    const next = coalesce([create, op(2, itemsSortByNameOp("cl1"))], op(3, itemDeleteOp("cl1", "h")));
    expect(next.map((o) => o.kind)).toEqual(["create", "bulk_sort_by_name", "delete"]);
  });

  it("keeps a queued indent when its item is deleted (it decides who the subitems belong to)", () => {
    const queue = [
      op(1, itemPositionOp("cl1", "i1", { indentation: 1 })),
      op(2, itemUpdate("i1", { text: "b" })),
    ];
    expect(coalesce(queue, op(3, itemDelete("i1"))).map((o) => o.kind)).toEqual(["position", "delete"]);
  });

  it("cancels a queued create when a delete for the same item arrives", () => {
    const queue = [op(1, itemCreate("i1")), op(2, itemUpdate("i1", { text: "a" }))];
    const next = coalesce(queue, op(3, itemDelete("i1")));
    expect(next).toHaveLength(0); // create + edits + delete all vanish
  });

  it("delete supersedes queued edits when there is no queued create", () => {
    const queue = [op(1, itemUpdate("i1", { text: "a" }))];
    const next = coalesce(queue, op(2, itemDelete("i1")));
    expect(next).toHaveLength(1);
    expect(next[0]!.kind).toBe("delete");
  });

  it("leaves other entities untouched when cancelling a create+delete", () => {
    const queue = [op(1, itemCreate("i1")), op(2, itemCreate("i2"))];
    const next = coalesce(queue, op(3, itemDelete("i1")));
    expect(next.map((o) => o.entityId)).toEqual(["i2"]);
  });

  it("cancelling a checklist create drops its queued child item + label ops", () => {
    // Offline: create card, add two items, attach a label, then delete the card.
    const queue = [
      op(1, checklistCreate("cl1")),
      op(2, itemCreate("i1", "cl1")),
      op(3, itemCreate("i2", "cl1")),
      op(4, itemUpdate("i1", { text: "typo" }, "cl1")),
      op(5, labelAttach("cl1", "lab1")),
      // An unrelated item in a different card must survive.
      op(6, itemCreate("i9", "cl2")),
    ];
    const next = coalesce(queue, op(7, checklistDelete("cl1")));
    // Card create + all its children + the delete vanish; the other card is kept.
    expect(next.map((o) => o.entityId)).toEqual(["i9"]);
  });

  it("does not cascade to child ops when the checklist create already drained", () => {
    // No queued create for cl1 → the card exists server-side, so its child ops
    // are legitimate writes and the delete is simply appended.
    const queue = [op(1, itemCreate("i1", "cl1")), op(2, labelAttach("cl1", "lab1"))];
    const next = coalesce(queue, op(3, checklistDelete("cl1")));
    expect(next.map((o) => o.kind)).toEqual(["create", "create", "delete"]);
  });

  it("keeps an in-flight child op when cancelling a checklist create", () => {
    const locked = new Set([2]); // i1's create is mid-flight
    const queue = [op(1, checklistCreate("cl1")), op(2, itemCreate("i1", "cl1")), op(3, itemCreate("i2", "cl1"))];
    const next = coalesce(queue, op(4, checklistDelete("cl1")), locked);
    // The locked child survives; the card create + the other child are dropped.
    expect(next.map((o) => o.entityId)).toEqual(["i1"]);
  });

  it("does NOT merge into or cancel a locked (in-flight) op", () => {
    const locked = new Set([1]);
    // update while an update is in-flight → append, don't clobber the sent body
    const q1 = coalesce([op(1, itemUpdate("i1", { text: "a" }))], op(2, itemUpdate("i1", { text: "b" })), locked);
    expect(q1).toHaveLength(2);
    // delete while the create is in-flight → cannot cancel it, append the delete
    const q2 = coalesce([op(1, itemCreate("i1"))], op(2, itemDelete("i1")), locked);
    expect(q2.map((o) => o.kind)).toEqual(["create", "delete"]);
  });
});

// ── Engine: ordering / drain ─────────────────────────────────────────────────

describe("OutboxEngine drain", () => {
  it("replays queued ops sequentially in enqueue order, then goes idle", async () => {
    const { store } = memStore();
    const sent: string[] = [];
    const events: OutboxEvent[] = [];
    let online = false;
    const engine = new OutboxEngine({
      store,
      isOnline: () => online,
      transport: async (o) => {
        sent.push(`${o.entityId}:${o.kind}`);
      },
      emit: (e) => events.push(e),
    });
    await engine.init();

    await engine.enqueue(itemCreate("i1"));
    await engine.enqueue(itemUpdate("i1", { text: "hi" }));
    await engine.enqueue(itemCreate("i2"));
    expect(sent).toEqual([]); // offline: nothing sent yet
    expect(engine.pending).toBe(3);

    online = true;
    engine.setOnline(true);
    await settle();

    expect(sent).toEqual(["i1:create", "i1:update", "i2:create"]);
    expect(engine.pending).toBe(0);
    // Item-only drain: nothing card-level, so the idle event asks for no refetch.
    expect(events.at(-1)).toEqual({ type: "idle", countsDirty: false });
  });

  it("does not drain while offline", async () => {
    const { store } = memStore();
    const sent: OutboxOp[] = [];
    const engine = new OutboxEngine({
      store,
      isOnline: () => false,
      transport: async (o) => {
        sent.push(o);
      },
    });
    await engine.init();
    await engine.enqueue(itemCreate("i1"));
    await settle();
    expect(sent).toEqual([]);
    expect(engine.pending).toBe(1);
  });
});

// ── Engine: retry with backoff ───────────────────────────────────────────────

describe("OutboxEngine retry", () => {
  it("keeps the op and retries after a network failure, preserving order", async () => {
    const { store } = memStore();
    const sched = manualScheduler();
    const sent: string[] = [];
    let attempts = 0;
    const engine = new OutboxEngine({
      store,
      isOnline: () => true,
      scheduler: sched.scheduler,
      transport: async (o) => {
        attempts++;
        if (attempts === 1) throw networkError(); // first op's first try fails
        sent.push(o.entityId);
      },
    });
    await engine.init();

    await engine.enqueue(itemCreate("i1"));
    await engine.enqueue(itemUpdate("i1", { text: "x" }));
    await settle();

    // First op failed → nothing delivered, one retry scheduled, both ops kept.
    expect(sent).toEqual([]);
    expect(engine.pending).toBe(2);
    expect(sched.size).toBe(1);

    sched.flush(); // fire the backoff retry
    await settle();

    expect(sent).toEqual(["i1", "i1"]); // create retried, then update, in order
    expect(engine.pending).toBe(0);
  });

  // WI-14 manual "Sync now": bypass the armed backoff timer and drain immediately.
  it("kickDrain cancels an armed backoff and drains right away", async () => {
    const { store } = memStore();
    const sched = manualScheduler();
    const sent: string[] = [];
    let attempts = 0;
    const engine = new OutboxEngine({
      store,
      isOnline: () => true,
      scheduler: sched.scheduler,
      transport: async (o) => {
        attempts++;
        if (attempts === 1) throw networkError(); // arm a backoff retry
        sent.push(o.entityId);
      },
    });
    await engine.init();

    await engine.enqueue(itemCreate("i1"));
    await settle();
    expect(sent).toEqual([]);
    expect(sched.size).toBe(1); // a retry is armed

    engine.kickDrain(); // manual sync — cancel the timer and try now
    await settle();

    expect(sent).toEqual(["i1"]);
    expect(engine.pending).toBe(0);
  });

  it("kickDrain is a no-op while offline", async () => {
    const { store } = memStore();
    const sent: string[] = [];
    const engine = new OutboxEngine({
      store,
      isOnline: () => false,
      transport: async (o) => {
        sent.push(o.entityId);
      },
    });
    await engine.init();
    await engine.enqueue(itemCreate("i1"));
    engine.kickDrain();
    await settle();
    expect(sent).toEqual([]);
    expect(engine.pending).toBe(1);
  });
});

// ── Engine: terminal drops ───────────────────────────────────────────────────

describe("OutboxEngine terminal drops", () => {
  it("drops a terminally-failing op, emits op-dropped, and keeps draining", async () => {
    const { store } = memStore();
    const sent: string[] = [];
    const events: OutboxEvent[] = [];
    let online = false;
    const engine = new OutboxEngine({
      store,
      isOnline: () => online,
      emit: (e) => events.push(e),
      transport: async (o) => {
        if (o.entityId === "bad") throw httpError(409); // id collision → terminal
        sent.push(o.entityId);
      },
    });
    await engine.init();

    await engine.enqueue(itemCreate("bad"));
    await engine.enqueue(itemCreate("good"));
    online = true;
    engine.setOnline(true);
    await settle();

    const dropped = events.find((e) => e.type === "op-dropped");
    expect(dropped).toMatchObject({ type: "op-dropped", status: 409 });
    expect((dropped as any).op.entityId).toBe("bad");
    expect(sent).toEqual(["good"]); // drain continued past the drop
    expect(engine.pending).toBe(0);
  });

  it("classifies each terminal status as a drop, retryable as a keep", async () => {
    for (const [status, expectDropped] of [
      [403, true],
      [404, true],
      [410, true],
      [503, false],
    ] as const) {
      const { store } = memStore();
      const events: OutboxEvent[] = [];
      const engine = new OutboxEngine({
        store,
        isOnline: () => true,
        scheduler: () => () => {}, // swallow retries
        emit: (e) => events.push(e),
        transport: async () => {
          throw httpError(status);
        },
      });
      await engine.init();
      await engine.enqueue(itemUpdate("i1", { text: "x" }));
      await settle();
      const dropped = events.some((e) => e.type === "op-dropped");
      expect(dropped, `status ${status}`).toBe(expectDropped);
      expect(engine.pending, `status ${status}`).toBe(expectDropped ? 0 : 1);
    }
  });
});

// ── Engine: coalescing through the queue ─────────────────────────────────────

describe("OutboxEngine coalescing on enqueue", () => {
  it("collapses offline text edits so only the final value is sent", async () => {
    const { store } = memStore();
    const bodies: unknown[] = [];
    let online = false;
    const engine = new OutboxEngine({
      store,
      isOnline: () => online,
      transport: async (o) => {
        bodies.push(o.request.body);
      },
    });
    await engine.init();

    await engine.enqueue(itemUpdate("i1", { text: "a" }));
    await engine.enqueue(itemUpdate("i1", { text: "ab" }));
    await engine.enqueue(itemUpdate("i1", { text: "abc" }));
    expect(engine.pending).toBe(1); // three edits coalesced to one op

    online = true;
    engine.setOnline(true);
    await settle();

    expect(bodies).toEqual([{ text: "abc" }]);
  });

  it("create-then-delete offline sends nothing", async () => {
    const { store } = memStore();
    const sent: OutboxOp[] = [];
    let online = false;
    const engine = new OutboxEngine({
      store,
      isOnline: () => online,
      transport: async (o) => {
        sent.push(o);
      },
    });
    await engine.init();

    await engine.enqueue(itemCreate("i1"));
    await engine.enqueue(itemUpdate("i1", { text: "typo" }));
    await engine.enqueue(itemDelete("i1"));
    expect(engine.pending).toBe(0);

    online = true;
    engine.setOnline(true);
    await settle();
    expect(sent).toEqual([]);
  });
});

// ── Persistence: survive a restart, replay on reconnect ──────────────────────
//
// Uses the REAL IndexedDB store (fake-indexeddb) so this exercises the same code
// path the app runs. Engine A queues writes offline; a fresh Engine B (a new app
// session, same DB) loads and drains them once online — the WI-7 core guarantee.

describe("outbox persistence across a restart", () => {
  it("replays writes queued in a previous offline session", async () => {
    const store = createOutboxStore();

    // Session A — offline: queue a create + an edit, nothing sent.
    const engineA = new OutboxEngine({ store, isOnline: () => false, transport: async () => {} });
    await engineA.init();
    await engineA.enqueue(itemCreate("i1"));
    await engineA.enqueue(itemUpdate("i1", { text: "survives" }));

    // Persisted to IndexedDB (create + update, not coalescable together).
    const persisted = await store.load();
    expect(persisted.map((o) => o.kind)).toEqual(["create", "update"]);

    // Session B — a fresh engine over the same DB, now online.
    const sent: string[] = [];
    const engineB = new OutboxEngine({
      store,
      isOnline: () => true,
      transport: async (o) => {
        sent.push(`${o.entityId}:${o.kind}`);
      },
    });
    await engineB.init(); // loads the two persisted ops and starts draining
    await settle();

    expect(sent).toEqual(["i1:create", "i1:update"]);
    expect((await store.load())).toHaveLength(0); // queue drained + persisted empty
  });

  // WI-14 / review finding #9: a persist failure must reach the UI, not just the
  // console. A value IndexedDB can't structured-clone makes the write throw.
  it("invokes onStorageError when a persist write fails", async () => {
    const onStorageError = vi.fn();
    const store = createOutboxStore({ onStorageError });
    // A value IndexedDB can't structured-clone makes the put throw.
    await store.put({ opId: "boom", seq: 1, boom: () => {} } as unknown as OutboxOp);
    expect(onStorageError).toHaveBeenCalledTimes(1);
  });

  // Chunk A2: two tabs share ONE IndexedDB queue. Per-op persistence means a tab
  // only ever touches the op it enqueued — it must not erase another tab's
  // queued-but-undrained op (the pre-fix whole-queue `clear()`+rewrite did).
  it("does not clobber another tab's queued ops (multi-tab persistence)", async () => {
    const store = createOutboxStore();
    await store.clear(); // start from a clean shared DB

    // Two independent engines (tabs) over the one store, both offline so neither
    // drains; each only knows about the op it enqueued.
    const tabA = new OutboxEngine({ store, isOnline: () => false, transport: async () => {} });
    const tabB = new OutboxEngine({ store, isOnline: () => false, transport: async () => {} });
    await tabA.init();
    await tabB.init();

    // Interleave: A queues op1, then B — which never loaded op1 — queues op2.
    await tabA.enqueue(itemCreate("iA", "clA"));
    await tabB.enqueue(itemCreate("iB", "clB"));

    // Both survive on disk. Pre-fix, B's clear()+rewrite of its own [op2] would
    // have wiped A's op1 — a lost offline write on a reload/crash of tab A.
    const persisted = await store.load();
    expect(persisted.map((o) => o.entityId).sort()).toEqual(["iA", "iB"]);
  });

  // Chunk D finding #4: the same guarantee under a concurrent DRAIN. One tab
  // coming online and draining ITS op must remove only that op (per-op
  // `remove(opId)`), never touch the other tab's still-queued write. The pre-A2
  // whole-queue rewrite drained-then-persisted its own view and would have
  // erased the offline tab's op.
  it("one tab draining its op does not wipe another tab's still-queued op", async () => {
    const store = createOutboxStore();
    await store.clear();

    const sent: string[] = [];
    let tabBOnline = false;
    // Tab A stays offline (keeps its op queued); tab B goes online and drains.
    const tabA = new OutboxEngine({ store, isOnline: () => false, transport: async () => {} });
    const tabB = new OutboxEngine({
      store,
      isOnline: () => tabBOnline,
      transport: async (o) => {
        sent.push(o.entityId);
      },
    });
    await tabA.init();
    await tabB.init();

    await tabA.enqueue(itemCreate("iA", "clA")); // offline: stays queued on disk
    await tabB.enqueue(itemCreate("iB", "clB")); // tab B's own op

    tabBOnline = true;
    tabB.setOnline(true);
    await settle();

    // Tab B delivered + removed only iB; tab A's iA is untouched on disk, ready
    // for tab A to drain later.
    expect(sent).toEqual(["iB"]);
    const persisted = await store.load();
    expect(persisted.map((o) => o.entityId)).toEqual(["iA"]);
  });

  // Chunk A1: account switch / logout wipes the queue in memory and on disk so a
  // new user's session never drains the previous user's writes.
  it("reset() clears the queue in memory and on disk", async () => {
    const store = createOutboxStore();
    await store.clear();
    const engine = new OutboxEngine({ store, isOnline: () => false, transport: async () => {} });
    await engine.init();
    await engine.enqueue(itemCreate("i1"));
    await engine.enqueue(itemCreate("i2"));
    expect(engine.pending).toBe(2);

    await engine.reset();
    expect(engine.pending).toBe(0);
    expect(await store.load()).toHaveLength(0);
  });
});

// ── Extra op builders for the WI-11 guard / resync tests ─────────────────────

function itemState(id: string, checked: boolean, clId = "cl1"): OutboxOpInput {
  return {
    entityType: "item",
    entityId: id,
    kind: "state",
    request: {
      method: "patch",
      path: "/api/checklist/{checklist_id}/item/{checklist_item_id}/state",
      pathParams: { checklist_id: clId, checklist_item_id: id },
      body: { checked },
    },
  };
}
function itemPosition(id: string, body: Record<string, unknown>, clId = "cl1"): OutboxOpInput {
  return {
    entityType: "item",
    entityId: id,
    kind: "position",
    request: {
      method: "patch",
      path: "/api/checklist/{checklist_id}/item/{checklist_item_id}/position",
      pathParams: { checklist_id: clId, checklist_item_id: id },
      body,
    },
  };
}
function checklistUpdate(id: string, body: Record<string, unknown>): OutboxOpInput {
  return {
    entityType: "checklist",
    entityId: id,
    kind: "update",
    request: { method: "patch", path: "/api/checklist/{checklist_id}", pathParams: { checklist_id: id }, body },
  };
}

// ── outboxFieldGuard (WI-11 finding #2) ──────────────────────────────────────

describe("outboxFieldGuard", () => {
  it("protects the DTO fields a queued op will overwrite", () => {
    const guard = outboxFieldGuard([
      op(1, itemPosition("i1", { index: 3 })),
      op(2, itemState("i2", true)),
      op(3, itemUpdate("i3", { text: "t" })),
      op(4, checklistUpdate("cl1", { name: "n", color_id: "red" })),
    ]);
    expect(guard.isEditing("item", "i1", "position.index")).toBe(true);
    expect(guard.isEditing("item", "i1", "state.checked")).toBe(false);
    expect(guard.isEditing("item", "i2", "state.checked")).toBe(true);
    expect(guard.isEditing("item", "i3", "text")).toBe(true);
    expect(guard.isEditing("checklist", "cl1", "name")).toBe(true);
    expect(guard.isEditing("checklist", "cl1", "color_id")).toBe(true);
    expect(guard.isEditing("checklist", "cl1", "text")).toBe(false);
  });

  it("maps a queued label attach/detach to its card's `labels` field", () => {
    const guard = outboxFieldGuard([op(1, labelAttach("cl9", "lbl1"))]);
    expect(guard.isEditing("checklist", "cl9", "labels")).toBe(true);
  });

  it("reports queued-delete rows as removed", () => {
    const guard = outboxFieldGuard([op(1, itemDelete("i1")), op(2, checklistDelete("cl1"))]);
    expect(guard.isRemoved!("item", "i1")).toBe(true);
    expect(guard.isRemoved!("checklist", "cl1")).toBe(true);
    expect(guard.isRemoved!("item", "other")).toBe(false);
  });
});

// ── pendingChecklistIds (WI-11 per-card indicator) ───────────────────────────

describe("pendingChecklistIds", () => {
  it("collects the card of every pending op (checklist, item, label)", () => {
    const ids = pendingChecklistIds([
      op(1, checklistUpdate("clA", { name: "n" })),
      op(2, itemState("i1", true, "clB")),
      op(3, labelAttach("clC", "lbl1")),
    ]);
    expect([...ids].sort()).toEqual(["clA", "clB", "clC"]);
  });

  it("is empty for an empty queue", () => {
    expect(pendingChecklistIds([]).size).toBe(0);
  });
});

// ── partitionResync (WI-11 finding #5) ───────────────────────────────────────

describe("partitionResync", () => {
  it("keeps creates and edits of still-known rows, drops orphaned edits/deletes", () => {
    const queue = [
      op(1, checklistCreate("clNew")), // re-creates → keep
      op(2, itemState("iKnown", true, "clKnown")), // row still exists → keep
      op(3, itemUpdate("iGone", { text: "t" }, "clGone")), // reset server never knew → drop
      op(4, checklistDelete("clGone")), // deleting a row that's gone → drop
    ];
    const known = new Set(["clKnown", "iKnown"]);
    const { kept, dropped } = partitionResync(queue, known);
    expect(kept.map((o) => o.seq)).toEqual([1, 2]);
    expect(dropped.map((o) => o.seq)).toEqual([3, 4]);
  });

  it("keeps edits of a row re-created by a surviving queued create", () => {
    const queue = [op(1, checklistCreate("clNew")), op(2, checklistUpdate("clNew", { name: "n" }))];
    const { kept, dropped } = partitionResync(queue, new Set());
    expect(kept.map((o) => o.seq)).toEqual([1, 2]);
    expect(dropped).toEqual([]);
  });

  it("drops a label attach whose card the reset server no longer knows", () => {
    const queue = [op(1, labelAttach("clGone", "lbl1"))];
    const { kept, dropped } = partitionResync(queue, new Set(["someOtherCard"]));
    expect(kept).toEqual([]);
    expect(dropped.map((o) => o.seq)).toEqual([1]);
  });

  it("keeps a label attach whose card survives the resync", () => {
    const queue = [op(1, labelAttach("clKnown", "lbl1"))];
    const { kept } = partitionResync(queue, new Set(["clKnown"]));
    expect(kept.map((o) => o.seq)).toEqual([1]);
  });

  it("drops an item create whose parent card the reset server no longer knows", () => {
    // Items added offline to a pre-existing card (no queued checklist create) —
    // if that card is gone after the reset, the item route 404s, so pre-drop them.
    const queue = [op(1, itemCreate("iNew", "clGone"))];
    const { kept, dropped } = partitionResync(queue, new Set(["someOtherCard"]));
    expect(kept).toEqual([]);
    expect(dropped.map((o) => o.seq)).toEqual([1]);
  });

  it("keeps an item create whose parent card survives the resync", () => {
    const queue = [op(1, itemCreate("iNew", "clKnown"))];
    const { kept } = partitionResync(queue, new Set(["clKnown"]));
    expect(kept.map((o) => o.seq)).toEqual([1]);
  });

  it("spares a locked (in-flight) op even if its row is gone", () => {
    const queue = [op(1, itemUpdate("iGone", { text: "t" }, "clGone"))];
    const { kept, dropped } = partitionResync(queue, new Set(), new Set([1]));
    expect(kept.map((o) => o.seq)).toEqual([1]);
    expect(dropped).toEqual([]);
  });
});

// ── engine.reconcileResync ───────────────────────────────────────────────────

describe("OutboxEngine.reconcileResync", () => {
  it("drops orphaned ops, persists, and returns them", async () => {
    const { store, state } = memStore();
    const engine = new OutboxEngine({ store, isOnline: () => false, transport: async () => {} });
    await engine.init();
    await engine.enqueue(itemUpdate("iGone", { text: "t" }, "clGone"));
    await engine.enqueue(checklistCreate("clNew"));

    const dropped = await engine.reconcileResync(new Set(["clNew"]));
    expect(dropped.map((o) => o.entityId)).toEqual(["iGone"]);
    expect(engine.queue.map((o) => o.entityId)).toEqual(["clNew"]);
    expect(state.ops.map((o) => o.entityId)).toEqual(["clNew"]); // persisted
  });

  it("returns [] and leaves the queue untouched when nothing is orphaned", async () => {
    const { store } = memStore();
    const engine = new OutboxEngine({ store, isOnline: () => false, transport: async () => {} });
    await engine.init();
    await engine.enqueue(checklistCreate("clNew"));
    const dropped = await engine.reconcileResync(new Set());
    expect(dropped).toEqual([]);
    expect(engine.queue).toHaveLength(1);
  });

  it("keeps a bare (non-pair) label op whose label survives, drops one whose label is gone", () => {
    // Forward-compat: label CRUD is online-only today, but the resync partition
    // must not mangle a future queued label op with a plain-UUID id (finding B3).
    const bareEdit: OutboxOp = {
      ...op(1, { entityType: "label", entityId: "labelX", kind: "update", request: { method: "patch", path: "/api/label/{label_id}", pathParams: { label_id: "labelX" }, body: { name: "n" } } }),
    };
    const bareCreate: OutboxOp = {
      ...op(2, { entityType: "label", entityId: "labelNew", kind: "create", request: { method: "post", path: "/api/label", body: { id: "labelNew" } } }),
    };
    const gone = partitionResync([bareEdit], new Set());
    expect(gone.dropped.map((o) => o.entityId)).toEqual(["labelX"]); // edit of a vanished label
    const survives = partitionResync([bareEdit, bareCreate], new Set(["labelX"]));
    expect(survives.dropped).toEqual([]); // edit's label known, create always survives
  });
});

// ── affectsSidebarCounts (finding B1) ────────────────────────────────────────

describe("affectsSidebarCounts", () => {
  it("is true for card create/delete/archive and label attach/detach", () => {
    expect(affectsSidebarCounts(op(1, checklistCreate("cl1")))).toBe(true);
    expect(affectsSidebarCounts(op(2, checklistDelete("cl1")))).toBe(true);
    expect(affectsSidebarCounts(op(3, checklistPosition("cl1", { archived: true })))).toBe(true);
    expect(affectsSidebarCounts(op(4, labelAttach("cl1", "l1")))).toBe(true);
    expect(affectsSidebarCounts(op(5, labelDetach("cl1", "l1")))).toBe(true);
  });
  it("is false for item ops, card renames, and pure reorders/pins", () => {
    expect(affectsSidebarCounts(op(1, itemCreate("i1")))).toBe(false);
    expect(affectsSidebarCounts(op(2, itemUpdate("i1", { text: "x" })))).toBe(false);
    expect(affectsSidebarCounts(op(3, checklistUpdate("cl1", { name: "n" })))).toBe(false);
    expect(affectsSidebarCounts(op(4, checklistPosition("cl1", { index: 5 })))).toBe(false);
    expect(affectsSidebarCounts(op(5, checklistPosition("cl1", { pinned: true })))).toBe(false);
  });
});

// ── idle `countsDirty` signal (finding B1) ───────────────────────────────────

describe("OutboxEngine idle countsDirty", () => {
  async function drainAll(inputs: OutboxOpInput[]): Promise<OutboxEvent[]> {
    const { store } = memStore();
    const events: OutboxEvent[] = [];
    let online = false;
    const engine = new OutboxEngine({
      store,
      isOnline: () => online,
      transport: async () => {},
      emit: (e) => events.push(e),
    });
    await engine.init();
    for (const input of inputs) await engine.enqueue(input);
    online = true;
    engine.setOnline(true);
    await settle();
    return events;
  }

  it("flags countsDirty when a card create drains", async () => {
    const events = await drainAll([checklistCreate("cl1")]);
    expect(events.at(-1)).toEqual({ type: "idle", countsDirty: true });
  });

  it("flags countsDirty when a label attach drains", async () => {
    const events = await drainAll([labelAttach("cl1", "l1")]);
    expect(events.at(-1)).toEqual({ type: "idle", countsDirty: true });
  });

  it("does not flag countsDirty for an item-only drain", async () => {
    const events = await drainAll([itemCreate("i1"), itemState("i1", true)]);
    expect(events.at(-1)).toEqual({ type: "idle", countsDirty: false });
  });

  it("resets countsDirty after the idle it reports on", async () => {
    const { store } = memStore();
    const events: OutboxEvent[] = [];
    let online = false;
    const engine = new OutboxEngine({
      store,
      isOnline: () => online,
      transport: async () => {},
      emit: (e) => events.push(e),
    });
    await engine.init(); // offline: no drain, no idle yet
    await engine.enqueue(checklistCreate("cl1"));
    online = true;
    engine.setOnline(true);
    await settle();
    // A second, item-only drain must report a *clean* idle — the flag was
    // consumed by the first idle, not left latched.
    await engine.enqueue(itemUpdate("i1", { text: "x" }));
    await settle();
    const idles = events.filter((e) => e.type === "idle");
    expect(idles.map((e) => (e as any).countsDirty)).toEqual([true, false]);
  });
});

// ── Drain-window race: delete must not cancel an already-sent create (B2) ─────

describe("OutboxEngine drain-window race", () => {
  it("does not cancel a create that has already been sent when a delete arrives mid-drain", async () => {
    const { store } = memStore();
    const sent: string[] = [];
    let online = true;
    let releaseCreate: (() => void) | null = null;
    const engine = new OutboxEngine({
      store,
      isOnline: () => online,
      transport: async (o) => {
        sent.push(`${o.entityId}:${o.kind}`);
        if (o.entityId === "cl1" && o.kind === "create") {
          // Hold the create's transport open so we can enqueue a delete while it
          // is in flight (the finding B2 window), then let it resolve.
          await new Promise<void>((resolve) => {
            releaseCreate = resolve;
          });
        }
      },
    });
    await engine.init();

    // Enqueue the create; it starts draining and blocks in transport.
    void engine.enqueue(checklistCreate("cl1"));
    await settle(2);
    expect(sent).toEqual(["cl1:create"]); // in flight, awaiting release

    // Delete the same card while its create is in flight → must NOT cancel it
    // (the create already reached the server); it queues behind the locked op.
    await engine.enqueue(checklistDelete("cl1"));
    releaseCreate!();
    await settle();

    // Both the create (already sent) and the delete replay — the server ends up
    // consistent with the client (card created then deleted), never a card the
    // client thinks was never made.
    expect(sent).toEqual(["cl1:create", "cl1:delete"]);
    expect(engine.pending).toBe(0);
  });
});

// ── Bulk item ops: append-only, order-dependent, card-scoped ─────────────────

describe("bulk item ops (coalesce / resync / pending)", () => {
  it("appends both bulk kinds in order — never merges across kinds", () => {
    // "uncheck all" then "delete checked" are distinct, order-dependent ops; if
    // they coalesced (or a delete cancelled the uncheck) the replay would diverge
    // from what the user did. Both must survive, in enqueue order.
    let q = coalesce([], op(1, bulkUncheck("cl1")));
    q = coalesce(q, op(2, bulkDeleteChecked("cl1")));
    expect(q.map((o) => o.kind)).toEqual(["bulk_uncheck", "bulk_delete_checked"]);
  });

  it("does not let a later bulk op cancel an earlier queued bulk op", () => {
    let q = coalesce([], op(1, bulkDeleteChecked("cl1")));
    q = coalesce(q, op(2, bulkUncheck("cl1")));
    expect(q).toHaveLength(2);
  });

  it("a real item delete does NOT cancel a queued bulk op (different entityId)", () => {
    // The bulk op is keyed by the CARD id; an item delete is keyed by the ITEM id,
    // so rule 2 (delete-cancels-create) never matches it.
    let q = coalesce([], op(1, bulkUncheck("cl1")));
    q = coalesce(q, op(2, itemDelete("i1", "cl1")));
    expect(q.some((o) => o.kind === "bulk_uncheck")).toBe(true);
  });

  it("cancelling a never-sent card create drops its queued bulk child op", () => {
    // isChecklistChild reads pathParams.checklist_id, so a card-create cancel
    // cascades to a queued bulk op targeting that card.
    let q = coalesce([], op(1, checklistCreate("cl1")));
    q = coalesce(q, op(2, bulkUncheck("cl1")));
    q = coalesce(q, op(3, checklistDelete("cl1")));
    expect(q).toHaveLength(0);
  });

  it("pendingChecklistIds includes the card of a queued bulk op (badge)", () => {
    const q = [op(1, bulkUncheck("cl1")), op(2, bulkDeleteChecked("cl2"))];
    expect(pendingChecklistIds(q)).toEqual(new Set(["cl1", "cl2"]));
  });

  it("partitionResync keeps a bulk op while its card exists, drops it when gone", () => {
    const q = [op(1, bulkUncheck("cl-live")), op(2, bulkDeleteChecked("cl-gone"))];
    const { kept, dropped } = partitionResync(q, new Set(["cl-live"]));
    expect(kept.map((o) => o.entityId)).toEqual(["cl-live"]);
    expect(dropped.map((o) => o.entityId)).toEqual(["cl-gone"]);
  });

  it("does not move the sidebar card-count badges (item counts, not card counts)", () => {
    expect(affectsSidebarCounts(op(1, bulkUncheck("cl1")))).toBe(false);
    expect(affectsSidebarCounts(op(2, bulkDeleteChecked("cl1")))).toBe(false);
  });
});

// ── opOwnWrites (self-echo suppression) ──────────────────────────────────────

describe("opOwnWrites", () => {
  it("maps each op kind's body to DTO field paths", () => {
    expect(opOwnWrites(itemUpdateOp("c", "i", { text: "milk" }))).toEqual([
      { kind: "item", id: "i", field: "text", value: "milk" },
    ]);
    expect(opOwnWrites(itemStateOp("c", "i", { checked: true }))).toEqual([
      { kind: "item", id: "i", field: "state.checked", value: true },
    ]);
    expect(opOwnWrites(itemPositionOp("c", "i", { index: 2.5, indentation: 1 }))).toEqual([
      { kind: "item", id: "i", field: "position.index", value: 2.5 },
      { kind: "item", id: "i", field: "position.indentation", value: 1 },
    ]);
    expect(opOwnWrites(checklistPositionOp("c", { pinned: true }))).toEqual([
      { kind: "checklist", id: "c", field: "position.pinned", value: true },
    ]);
  });

  it("reads nested create bodies and skips unguarded keys (id, settings flags)", () => {
    const writes = opOwnWrites(itemCreateOp("c", "i", { text: "", position: { index: 1 }, state: { checked: false } }));
    expect(writes).toEqual([
      { kind: "item", id: "i", field: "text", value: "" },
      { kind: "item", id: "i", field: "position.index", value: 1 },
      { kind: "item", id: "i", field: "state.checked", value: false },
    ]);
    expect(opOwnWrites(checklistUpdateOp("c", { name: "N", checked_items_collapsed: true }))).toEqual([
      { kind: "checklist", id: "c", field: "name", value: "N" },
    ]);
  });

  it("records a label pair-op as any value of the card's label set; deletes record nothing", () => {
    expect(opOwnWrites(checklistLabelAddOp("c", "l"))).toEqual([
      { kind: "checklist", id: "c", field: "labels", value: ANY_OWN_VALUE },
    ]);
    expect(opOwnWrites(itemDeleteOp("c", "i"))).toEqual([]);
  });
});

describe("bulk item ops that name their items", () => {
  const checkedOp = itemsSetCheckedOp("cl1", ["a", "b"], true);
  const positionsOp = itemsSetPositionsOp("cl1", [{ id: "a", index: 2 }, { id: "b", indentation: 0 }]);

  it("guard exactly the fields they write until they drain", () => {
    const guard = outboxFieldGuard([op(1, checkedOp), op(2, positionsOp)]);
    expect(guard.isEditing("item", "b", "state.checked")).toBe(true);
    expect(guard.isEditing("item", "a", "position.index")).toBe(true);
    expect(guard.isEditing("item", "a", "position.indentation")).toBe(false);
    expect(guard.isEditing("item", "b", "position.indentation")).toBe(true);
  });

  it("report the values they send as own writes", () => {
    expect(opOwnWrites(checkedOp)).toEqual([
      { kind: "item", id: "a", field: "state.checked", value: true },
      { kind: "item", id: "b", field: "state.checked", value: true },
    ]);
    expect(opOwnWrites(positionsOp)).toEqual([
      { kind: "item", id: "a", field: "position.index", value: 2 },
      { kind: "item", id: "b", field: "position.indentation", value: 0 },
    ]);
  });
});
