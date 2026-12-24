// What the interface derives from the shared-label rules: the label picker of a card, the
// numbers in the share dialog of a label, and the labels a card is shared through.
import { describe, it, expect } from "vitest";
import { pickerEntries } from "@/utils/labelPicker";
import { countLabelCards, sharedLabelsOfCard } from "@/utils/labelRules";

const label = (id: string, my_permission = "owner", is_shared = false): any => ({
  id,
  display_name: id,
  my_permission,
  is_shared,
});
const card = (my_permission: string, labels: any[] = [], private_label_ids: string[] = [], archived = false): any => ({
  my_permission,
  labels,
  private_label_ids,
  position: { archived },
});

const own = label("own");
const ownShared = label("ownShared", "owner", true);
const forEdit = label("forEdit", "edit", true);
const forView = label("forView", "view", true);
const all = [own, ownShared, forEdit, forView];

const listed = (c: any) => pickerEntries(c, all).entries.map((e) => [e.label.id, e.hint, e.fixed]);

describe("label picker", () => {
  it("offers on an own card every label the user may add cards to, and says who will see it", () => {
    expect(listed(card("owner"))).toEqual([
      ["own", null, false],
      ["ownShared", "will-share", false],
      ["forEdit", "will-share", false],
    ]);
    expect(pickerEntries(card("owner"), all).hiddenHint).toMatch(/without edit rights/);
  });

  it("offers no shared label on the card of somebody else", () => {
    expect(listed(card("edit"))).toEqual([["own", null, false]]);
    expect(pickerEntries(card("edit"), all).hiddenHint).toMatch(/Only the owner of a card/);
  });

  it("lists attached labels always, and locks those the owner of the card put there", () => {
    const foreign = card("edit", [ownShared, forView, own], ["ownShared", "own"]);
    expect(listed(foreign)).toEqual([
      ["own", null, false],
      ["ownShared", "private", false],
      ["forView", "fixed", true],
    ]);
  });

  it("lets the owner of a card take it out of a label they may not add cards to", () => {
    expect(listed(card("owner", [forView]))).toContainEqual(["forView", "shares", false]);
  });

  it("gives no hint when nothing is left out", () => {
    expect(pickerEntries(card("owner"), [own, forEdit]).hiddenHint).toBeNull();
  });
});

describe("cards of a label", () => {
  it("counts own cards, archived ones among them, and cards that stay private", () => {
    const cards = [
      card("owner", [ownShared]),
      card("owner", [ownShared, own], [], true),
      card("edit", [ownShared], ["ownShared"]),
      card("edit", [ownShared]), // put in by a recipient
      card("owner", [own]),
    ];
    expect(countLabelCards(cards, "ownShared")).toEqual({ shared: 3, archived: 1, private: 1 });
    expect(countLabelCards([], "ownShared")).toEqual({ shared: 0, archived: 0, private: 0 });
  });

  it("knows the shared labels a card is in, without private chips", () => {
    const c = card("view", [forView, ownShared, own], ["ownShared", "own"]);
    expect(sharedLabelsOfCard(c).map((l) => l.id)).toEqual(["forView"]);
  });
});
