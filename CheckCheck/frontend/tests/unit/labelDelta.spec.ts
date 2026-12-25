// The delta core with shared labels (issue #50): a label gained, changed, ended and shared
// again, also while attach and remove operations wait in the outbox.
import { describe, it, expect } from "vitest";
import { mergeDelta, type DeltaTarget } from "@/utils/deltaApply";
import { outboxFieldGuard, type OutboxOp, type OutboxOpInput } from "@/utils/outbox";
import { checklistLabelAddOp, checklistLabelRemoveOp } from "@/utils/outboxOps";

const label = (id: string, my_permission = "view", over: any = {}): any => ({
  id,
  display_name: id,
  sort_order: 10,
  my_permission,
  is_shared: my_permission !== "owner",
  ...over,
});
const card = (id: string, my_permission: string, labels: any[] = [], private_label_ids: string[] = []): any => ({
  id,
  name: id,
  text: "",
  my_permission,
  labels,
  private_label_ids,
  position: { index: 1, pinned: false, archived: false },
});
const delta = (over: any): any => over;
const guard = (...ops: OutboxOpInput[]) => outboxFieldGuard(ops as OutboxOp[]);
const chips = (t: DeltaTarget) => Object.fromEntries(t.checkLists.map((c) => [c.id, c.labels.map((l) => l.id)]));

function device(cards: any[] = [], labels: any[] = []): DeltaTarget {
  return { checkLists: cards, items: Object.fromEntries(cards.map((c) => [c.id, []])), labels };
}

describe("mergeDelta with shared labels", () => {
  it("a gained label takes its place in the user's order and brings its cards", () => {
    const t = device([card("mine", "owner")], [label("top", "owner", { sort_order: 30 }), label("low", "owner")]);
    const L = label("L", "edit", { sort_order: 20, owner_name: "Anna" });
    const summary = mergeDelta(t, delta({ labels: [L], checklists: [card("annas", "edit", [L])] }));
    expect(t.labels.map((l) => l.id)).toEqual(["top", "L", "low"]);
    expect(chips(t)).toEqual({ mine: [], annas: ["L"] });
    expect(summary.cardCountDelta).toBe(1);
  });

  it("a changed level, name or share state reaches the chips without the cards being sent", () => {
    const t = device([card("a", "owner", [label("L", "edit")]), card("b", "owner")], [label("L", "edit")]);
    const summary = mergeDelta(t, delta({ labels: [label("L", "view", { display_name: "new" })] }));
    expect(t.checkLists[0]!.labels).toMatchObject([{ id: "L", my_permission: "view", display_name: "new" }]);
    expect(chips(t)).toEqual({ a: ["L"], b: [] });
    expect(summary.cardLevelChanged).toBe(false);
  });

  it("an ended label goes, with its chips and the cards of others, own cards stay", () => {
    const L = label("L", "edit");
    const t = device([card("mine", "owner", [L]), card("annas", "edit", [L])], [L]);
    mergeDelta(t, delta({ label_tombstones: ["L"], removed_checklist_ids: ["annas"] }));
    expect(t.labels).toEqual([]);
    expect(chips(t)).toEqual({ mine: [] });
  });

  it("an ended label goes even while operations on it wait in the outbox", () => {
    const L = label("L", "edit");
    const M = label("M", "owner");
    const t = device([card("mine", "owner", [M, L])], [L, M]);
    const waiting = guard(checklistLabelAddOp("mine", "L"), checklistLabelAddOp("mine", "M"));
    mergeDelta(t, delta({ label_tombstones: ["L"], checklists: [card("mine", "owner")] }), waiting);
    // M was added offline and is still on its way.
    expect(chips(t)).toEqual({ mine: ["M"] });
  });

  it("shared again at a lower level while offline: the label stays, own cards have left it", () => {
    const t = device([card("mine", "owner", [label("L", "edit")])], [label("L", "edit")]);
    const again = label("L", "view");
    mergeDelta(t, delta({ labels: [again], checklists: [card("mine", "owner"), card("annas", "view", [again])] }));
    expect(t.labels).toEqual([again]);
    expect(chips(t)).toEqual({ mine: [], annas: ["L"] });
  });

  it("shared again: a waiting removal keeps the chip away, the private marks go with it", () => {
    const L = label("L", "owner", { is_shared: true });
    const t = device([card("bens", "edit", [], [])], [L]);
    const sent = card("bens", "edit", [L], ["L"]);
    mergeDelta(t, delta({ labels: [L], checklists: [sent] }), guard(checklistLabelRemoveOp("bens", "L")));
    expect(t.checkLists[0]).toMatchObject({ labels: [], private_label_ids: [] });
    mergeDelta(t, delta({ checklists: [sent] }));
    expect(t.checkLists[0]).toMatchObject({ labels: [{ id: "L" }], private_label_ids: ["L"] });
  });

  it("a tombstone for a label the device never had changes nothing", () => {
    const L = label("L", "owner");
    const t = device([card("mine", "owner", [L])], [L]);
    const before = JSON.stringify(t);
    const summary = mergeDelta(t, delta({ label_tombstones: ["never-seen"] }));
    expect(JSON.stringify(t)).toBe(before);
    expect(summary).toMatchObject({ cardLevelChanged: false, cardCountDelta: 0, conflicts: [] });
  });
});
