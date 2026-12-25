// The rules for shared labels on cards (utils/labelRules.ts), next to the backend tests
// tests_sharing_labels.py, and what they mean for the optimistic copy of a card.
import { describe, it, expect } from "vitest";
import {
  compareLabels,
  isHeldByLabel,
  isPrivateChip,
  labelsForCopy,
  mayAttachLabel,
  mayRemoveLabel,
} from "@/utils/labelRules";
import { planCardCopy } from "@/utils/cardCopy";

const label = (my_permission: string, is_shared: boolean, over: any = {}): any => ({
  id: "L",
  display_name: "food",
  sort_order: 10,
  my_permission,
  is_shared,
  ...over,
});
const own = label("owner", false);
const ownShared = label("owner", true);
const shared = (level: string) => label(level, true);

const card = (my_permission: string, labels: any[] = [], private_label_ids: string[] | undefined = []): any => ({
  id: "C",
  name: "card",
  my_permission,
  labels,
  private_label_ids,
  position: { index: 1 },
});

describe("attaching a label", () => {
  it.each([
    // label, level on the card, allowed
    ["an own label, own card", own, "owner", true],
    ["an own label, card of somebody else", own, "view", true],
    ["an own shared label, own card", ownShared, "owner", true],
    ["an own shared label, card of somebody else", ownShared, "edit", false],
    ["a label shared with edit, own card", shared("edit"), "owner", true],
    ["a label shared with edit, card of somebody else", shared("edit"), "edit", false],
    ["a label shared with check, own card", shared("check"), "owner", false],
    ["a label shared with view, own card", shared("view"), "owner", false],
  ])("%s", (_, l, level, allowed) => {
    expect(mayAttachLabel(card(level), l)).toBe(allowed);
  });

  it("treats a label stored by an older app version as an own one", () => {
    expect(mayAttachLabel(card("view"), { id: "L" })).toBe(true);
  });
});

describe("removing a label", () => {
  it("works on own cards and for private chips, not for a chip of the card owner", () => {
    expect(mayRemoveLabel(card("owner", [shared("view")]), "L")).toBe(true);
    expect(mayRemoveLabel(card("view", [ownShared], ["L"]), "L")).toBe(true);
    expect(mayRemoveLabel(card("edit", [ownShared], []), "L")).toBe(false);
  });

  it("knows no private chips on own cards, and only those on cards from an old snapshot", () => {
    expect(isPrivateChip(card("owner", [own]), "L")).toBe(false);
    expect(isPrivateChip({ my_permission: "view", labels: [own] }, "L")).toBe(true);
  });
});

it.each([
  ["a card of somebody else in a shared label", card("view", [shared("view")]), true],
  ["the label owner, card of a recipient", card("edit", [ownShared]), true],
  ["an own card in a shared label", card("owner", [ownShared]), false],
  ["a private chip of a shared label", card("edit", [ownShared], ["L"]), false],
  ["a card shared directly", card("edit", [own], ["L"]), false],
])("is the card held by a label: %s", (_, c, held) => {
  expect(isHeldByLabel(c)).toBe(held);
});

describe("labels of a copy", () => {
  const copied = (c: any) => labelsForCopy(c).map((l) => l.id);

  it.each([
    ["an own label on an own card", card("owner", [own]), true],
    ["an own label on a card of somebody else", card("view", [own], ["L"]), true],
    ["an own shared label, the card is in it", card("edit", [ownShared]), true],
    ["an own shared label, private chip", card("edit", [ownShared], ["L"]), false],
    ["a label shared with edit", card("edit", [shared("edit")]), true],
    ["a label shared with check", card("check", [shared("check")]), false],
    ["a label shared with view, on an own card", card("owner", [shared("view")]), false],
  ])("%s", (_, source, stays) => {
    expect(copied(source)).toEqual(stays ? ["L"] : []);
  });

  it.each(["duplicate", "move_checked"] as const)("%s uses them", (mode) => {
    const plan = (source: any) =>
      planCardCopy(
        mode,
        { card: source, items: [], fullyLoaded: true, counts: { total: 0, checked: 0, unchecked: 0 } },
        { newId: "N", ownerId: "me", index: 1, pinned: false, now: "", newItemId: () => "" }
      ).card;
    expect(plan(card("edit", [ownShared]))).toMatchObject({ labels: [{ id: "L" }], private_label_ids: [] });
    expect(plan(card("edit", [ownShared], ["L"]))).toMatchObject({ labels: [], private_label_ids: [] });
  });
});

it("sorts own and shared labels by the user's own order", () => {
  const labels = [
    label("owner", false, { id: "a", sort_order: null }),
    label("view", true, { id: "b", sort_order: 20 }),
    label("owner", false, { id: "d", sort_order: 10, display_name: "same" }),
    label("owner", true, { id: "c", sort_order: 10, display_name: "same" }),
    label("owner", true, { id: "e", sort_order: 30 }),
  ];
  expect(labels.sort(compareLabels).map((l) => l.id)).toEqual(["e", "b", "c", "d", "a"]);
});
