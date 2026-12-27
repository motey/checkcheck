// The subitem rules (issue #48). Lists are written as an outline: "A" is an item,
// "-a" a subitem, a trailing "*" marks it as checked.
import { describe, expect, it } from "vitest";
import {
  buildItemTree,
  dropInSection,
  dropLevel,
  dropLevels,
  dropParent,
  gestureLevel,
  itemGroup,
  isHeading,
  itemRows,
  planAddAfter,
  planDrop,
  planIndent,
  planOrphans,
  planOutdent,
  planTakeSlot,
  type ItemLevel,
  type PositionWrite,
} from "@/utils/itemTree";

interface Item {
  id: string;
  position: { index: number; indentation: number };
  state: { checked: boolean };
}

function card(outline: string): Item[] {
  return outline.split(" ").map((entry, i) => ({
    id: entry.replace(/[-*]/g, ""),
    position: { index: i + 1, indentation: entry.startsWith("-") ? 1 : 0 },
    state: { checked: entry.endsWith("*") },
  }));
}

function outline(items: Item[]): string {
  return buildItemTree(items)
    .map((n) => `${"-".repeat(n.item.position.indentation)}${n.item.id}${n.item.state.checked ? "*" : ""}`)
    .join(" ");
}

/** The outline after applying the writes. */
function after(items: Item[], writes: PositionWrite[]): string {
  return outline(
    items.map((it) => {
      const { id: _id, ...pos } = writes.find((w) => w.id === it.id) ?? { id: it.id };
      return { ...it, position: { ...it.position, ...pos } };
    })
  );
}

const ids = (items: Item[], checked: boolean | null = null) => itemRows(items, checked).map((r) => r.item.id);

/** Drag `moved` so that it ends up right below `above` (null = top) in the shown list. */
function drop(items: Item[], moved: string, above: string | null, checked: boolean | null = null): string {
  const shown = ids(items, checked).filter((id) => id !== moved);
  shown.splice(above === null ? 0 : shown.indexOf(above) + 1, 0, moved);
  return after(items, planDrop(items, shown, moved));
}

describe("levels and groups", () => {
  it("attaches a subitem to the nearest item above, and never indents the first item", () => {
    const tree = buildItemTree(card("-A -a B -b"));
    expect(tree.map((n) => [n.item.id, n.level, n.parent?.id ?? null])).toEqual([
      ["A", 0, null],
      ["a", 1, "A"],
      ["B", 0, null],
      ["b", 1, "B"],
    ]);
    expect(itemGroup(card("A -a -b B"), "A").map((i) => i.id)).toEqual(["A", "a", "b"]);
    expect(itemGroup(card("A -a -b B"), "a").map((i) => i.id)).toEqual(["a"]);
  });
});

describe("itemRows", () => {
  const rows = (outlineText: string, checked: boolean | null) =>
    itemRows(card(outlineText), checked).map(
      (r) => `${r.contextParent ? `(${r.contextParent.id}) ` : ""}${"-".repeat(r.level)}${r.item.id}`
    );

  it("shows the parent once above subitems that are in the other list", () => {
    expect(rows("A -a* -b* B -c*", true)).toEqual(["(A) -a", "-b", "(B) -c"]);
    expect(rows("A* -a -b* B", false)).toEqual(["(A) -a", "B"]);
    expect(rows("A* -a* B", true)).toEqual(["A", "-a"]);
    expect(rows("A -a* B", null)).toEqual(["A", "-a", "B"]);
  });

  it("offers indent to every normal item but the first shown one", () => {
    expect(itemRows(card("X* A -a B"), false).map((r) => r.canIndent)).toEqual([false, false, true]);
  });
});

describe("planDrop", () => {
  it("moves an item together with its subitems", () => {
    const items = card("A -a -b B C");
    expect(drop(items, "A", "B")).toBe("B A -a -b C");
    expect(drop(items, "A", "C")).toBe("B C A -a -b");
    expect(drop(card("B C A -a"), "A", null)).toBe("A -a B C");
  });

  it("never splits another group", () => {
    // A single item joins the group, one with subitems lands behind it.
    expect(drop(card("A -a -b B"), "B", "a")).toBe("A -a -B -b");
    expect(planDrop(card("A -a -b B -c"), ["A", "a", "B", "b"], "B")).toEqual([]);
    expect(drop(card("B -c A -a -b"), "B", "A")).toBe("A -a -b B -c");
  });

  it("moves a subitem alone; it belongs to what is above it, at the top it is an item", () => {
    expect(drop(card("A -a -b B"), "a", "B")).toBe("A -b B -a");
    expect(drop(card("A -a -b B"), "b", "A")).toBe("A -b -a B");
    expect(drop(card("A -a B"), "a", null)).toBe("a A B");
  });

  it("keeps hidden checked items with their group", () => {
    // Open list shows A B: the checked subitem of A travels along, and B lands
    // behind A's hidden one.
    expect(drop(card("A -a* B"), "A", "B", false)).toBe("B A -a*");
    expect(drop(card("B A -a*"), "B", "A", false)).toBe("A -a* B");
    // Checked list shows (A) a, c: dropped at the top, c does not capture a.
    expect(drop(card("A -a* B -c*"), "c", null, true)).toBe("c* A -a* B");
  });

  it("keeps the old first item an item when something lands above it", () => {
    expect(drop(card("-A B"), "B", null)).toBe("B A");
  });

  it("spreads a moved group between its neighbours", () => {
    const writes = planDrop(card("A -a B C"), ["B", "A", "a", "C"], "A");
    expect(writes).toEqual([
      { id: "A", index: 3 + 1 / 3 },
      { id: "a", index: 3 + 2 / 3 },
    ]);
    expect(planDrop(card("A -a B"), ["B", "A", "a"], "A")).toEqual([
      { id: "A", index: 3.4 },
      { id: "a", index: 3.8 },
    ]);
  });
});

describe("indent and outdent", () => {
  const indent = (text: string, id: string, checked: boolean | null = null) => {
    const items = card(text);
    return after(items, planIndent(items, ids(items, checked), id));
  };

  it("indents an item, with its subitems, under the item above", () => {
    expect(indent("A B -b C", "B")).toBe("A -B -b C");
    expect(indent("A -a B", "B")).toBe("A -a -B");
    expect(indent("A B", "A")).toBe("A B");
  });

  it("attaches to the item above in the shown list, not to a hidden checked one", () => {
    expect(indent("A X* -x* B -b", "B", false)).toBe("A -B -b X* -x*");
    expect(indent("X* A B", "A", false)).toBe("X* A B");
    // The row above is itself a subitem of a hidden item.
    expect(indent("X* -x B", "B", false)).toBe("X* -x -B");
  });

  it("outdenting in the middle of a group splits it", () => {
    const items = card("A -a -b -c");
    expect(after(items, planOutdent(items, "b"))).toBe("A -a b -c");
    expect(planOutdent(items, "A")).toEqual([]);
  });
});

describe("dragging sideways", () => {
  /** Drops like `drop`, asking for `level`, and checks that the preview showed the same. */
  function dropAt(text: string, moved: string, above: string | null, level: ItemLevel, checked: boolean | null = null) {
    const items = card(text);
    const shown = ids(items, checked).filter((id) => id !== moved);
    shown.splice(above === null ? 0 : shown.indexOf(above) + 1, 0, moved);
    const result = after(items, planDrop(items, shown, moved, level));
    const preview = dropLevel(itemRows(items, checked), shown, moved, level);
    expect(result.split(" ").find((entry) => entry.replace(/[-*]/g, "") === moved)!.startsWith("-")).toBe(preview === 1);
    return result;
  }

  it("follows the pointer in one step, and falls back at half the way", () => {
    expect([10, 23, 24].map((dx) => gestureLevel(0, 0, dx))).toEqual([0, 0, 1]);
    expect([13, 11].map((dx) => gestureLevel(0, 1, dx))).toEqual([1, 0]);
    expect([200, -23, -24].map((dx) => gestureLevel(1, 1, dx))).toEqual([1, 1, 0]);
    expect([-13, -11].map((dx) => gestureLevel(1, 0, dx))).toEqual([0, 1]);
  });

  it("indents and outdents in place, writing nothing but the level", () => {
    const items = card("A -a B");
    expect(planDrop(items, ["A", "a", "B"], "B", 1)).toEqual([{ id: "B", indentation: 1 }]);
    expect(planDrop(items, ["A", "a", "B"], "a", 0)).toEqual([{ id: "a", indentation: 0 }]);
    expect(planDrop(items, ["A", "a", "B"], "B", 0)).toEqual([]);
    expect(planDrop(items, ["A", "a", "B"], "A", 1)).toEqual([]);
    // Moved away and back: its own subitem, folded away, is above it in the list now.
    expect(after(card("A B -b C"), planDrop(card("A B -b C"), ["A", "b", "B", "C"], "B", 1))).toBe("A -B -b C");
  });

  it("lets the pointer decide at the end of a group and below a normal item", () => {
    expect(dropAt("A -a B C", "C", "a", 1)).toBe("A -a -C B");
    expect(dropAt("A -a B C", "C", "a", 0)).toBe("A -a C B");
    expect(dropAt("A B C", "C", "A", 1)).toBe("A -C B");
    expect(dropAt("A -a B", "a", "B", 0)).toBe("A B a");
    expect(dropAt("A B", "B", null, 1)).toBe("B A");
  });

  it("keeps a group together", () => {
    expect(dropAt("A -a -b B", "B", "a", 0)).toBe("A -a -B -b");
    // Its own group as well, unless the subitem stays in its place.
    expect(dropAt("A -a -b -c", "c", "a", 0)).toBe("A -a -c -b");
    // With subitems: behind the group, or into it on demand.
    expect(dropAt("A -a -b B -c", "B", "a", 0)).toBe("A -a -b B -c");
    expect(dropAt("A -a -b B -c", "B", "a", 1)).toBe("A -a -B -c -b");
    expect(dropAt("A B -b C", "B", "A", 1)).toBe("A -B -b C");
  });

  it("splits the group when a subitem in its middle is outdented in place, like the menu", () => {
    const like = (text: string, moved: string, above: string, checked: boolean | null = null) => {
      const items = card(text);
      const result = dropAt(text, moved, above, 0, checked);
      expect(result).toBe(after(items, planOutdent(items, moved)));
      expect(planDrop(items, ids(items, checked), moved, 0)).toEqual([{ id: moved, indentation: 0 }]);
      return result;
    };
    expect(like("A -a -b -c B", "a", "A")).toBe("A a -b -c B");
    expect(like("A -a -b -c B", "b", "a")).toBe("A -a b -c B");
    // Hidden ones between it and the next shown one, or behind that, go along.
    expect(like("A -a -x* -b -y* B", "a", "A", false)).toBe("A a -x* -b -y* B");
    expect(like("A* -a -b B", "a", "A", false)).toBe("A* a -b B");
    expect(like("A -a* -x -b* -c* B", "b", "a", true)).toBe("A -a* -x b* -c* B");
  });

  it("copes with items that are in the other list", () => {
    // Open list A B: B is indented past the hidden ones.
    expect(dropAt("A X* B", "B", "A", 1, false)).toBe("A -B X*");
    // The outdented one does not adopt the hidden subitem below it.
    expect(dropAt("A -a -b* B", "a", "A", 0, false)).toBe("A -b* a B");
    // Nor when the next shown row is a subitem of another item.
    expect(dropAt("A -a -b* B* -c", "a", "A", 0, false)).toBe("A -b* a B* -c");
    expect(dropAt("A -a* B C", "C", "A", 0, false)).toBe("A -a* C B");
    // The item of a is hidden: a keeps its level unless it is dragged out.
    expect(dropAt("X A* -a B", "a", "X", 1, false)).toBe("X A* -a B");
    expect(dropAt("X A* -a B", "a", "X", 0, false)).toBe("X A* a B");
  });
});

describe("dropLevels", () => {
  const levels = (text: string, moved: string, shown: string, checked: boolean | null = null) =>
    dropLevels(itemRows(card(text), checked), shown.split(" "), moved);

  it("offers only what is possible at the place", () => {
    expect(levels("A B C", "B", "A B C")).toEqual([0, 1]);
    expect(levels("A B C", "A", "A B C")).toEqual([0]);
    expect(levels("A B C", "B", "B A C")).toEqual([0]);
    expect(levels("A #H B", "B", "A H B")).toEqual([0]);
    // In the middle of a group, unless it is its own place or the item has subitems.
    expect(levels("A -a -b B", "B", "A a B b")).toEqual([1]);
    expect(levels("A -a -b B", "a", "A a b B")).toEqual([0, 1]);
    expect(levels("A -a -b B -c", "B", "A a B c b")).toEqual([0, 1]);
  });

  it("offers none for a heading or an unknown item", () => {
    expect(levels("A #H B", "H", "A H B")).toEqual([]);
    expect(levels("A B", "X", "A B")).toEqual([]);
  });
});

describe("dropParent", () => {
  const parentOf = (text: string, moved: string, shown: string, wanted: ItemLevel, checked: boolean | null = null) =>
    dropParent(itemRows(card(text), checked), shown.split(" "), moved, wanted)?.id ?? null;

  it("names the item above, also one that is in the other list", () => {
    expect(parentOf("A -a B", "a", "A a B", 1)).toBe("A");
    expect(parentOf("A -a B", "a", "A a B", 0)).toBeNull();
    expect(parentOf("A -a B", "B", "A a B", 1)).toBe("A");
    expect(parentOf("A* -a -b B", "b", "a b B", 1, false)).toBe("A");
    expect(parentOf("X A* -a B", "a", "X a B", 1, false)).toBe("A");
    expect(parentOf("X A* -a B", "a", "X B a", 1, false)).toBe("B");
    // Its own subitem, folded away, is still in the list above it.
    expect(parentOf("A B -b C", "B", "A b B C", 1)).toBe("A");
  });

  it("is always the item it belongs to after the drop, like the section", () => {
    // Every card of up to four rows of these kinds, every list, every place.
    const kinds = ["item", "item*", "sub", "sub*", "heading", "collapsed"];
    const wrong: string[] = [];
    let highlighted = 0;
    const check = (cardKinds: string[]) => {
      const items = cardKinds.map((kind, i) => ({
        id: `${i}`,
        kind: kind === "heading" || kind === "collapsed" ? "heading" : "item",
        collapsed: kind === "collapsed",
        position: { index: i + 1, indentation: kind.startsWith("sub") ? 1 : 0 },
        state: { checked: kind.endsWith("*") },
      }));
      for (const checked of [null, false, true]) {
        const rows = itemRows(items, checked);
        for (const { item: moved } of rows) {
          const others = rows.map((r) => r.item.id).filter((id) => id !== moved.id);
          for (let slot = 0; slot <= others.length; slot++) {
            const shown = [...others.slice(0, slot), moved.id, ...others.slice(slot)];
            for (const wanted of [0, 1] as const) {
              const parent = dropParent(rows, shown, moved.id, wanted)?.id ?? null;
              const writes = planDrop(items, shown, moved.id, wanted);
              const dropped = items.map((it) => {
                const { id: _id, ...pos } = writes.find((w) => w.id === it.id) ?? { id: it.id };
                return { ...it, position: { ...it.position, ...pos } };
              });
              const node = buildItemTree(dropped).find((n) => n.item.id === moved.id)!;
              const real = node.parent?.id ?? null;
              if (!isHeading(moved) && dropInSection(rows, shown, moved.id) !== !!node.heading) {
                wrong.push(`${cardKinds} (${checked}): ${moved.id} in ${shown}, ${wanted}: section, not ${!!node.heading}`);
              }
              const level = dropLevel(rows, shown, moved.id, wanted);
              if (parent !== real || (parent !== null) !== (level === 1) || (parent && isHeading(moved))) {
                wrong.push(`${cardKinds} (${checked}): ${moved.id} in ${shown}, ${wanted}: ${parent}, not ${real}`);
              }
              if (!parent) continue;
              highlighted++;
              // The list shows it, as a row or as the context line of one.
              const places = rows.filter((r) => r.item.id === parent || r.contextParent?.id === parent);
              if (places.length !== 1) wrong.push(`${cardKinds} (${checked}): ${parent} shown ${places.length} times`);
            }
          }
        }
      }
      if (cardKinds.length < 4) for (const kind of kinds) check([...cardKinds, kind]);
    };
    check([]);
    expect(wrong).toEqual([]);
    expect(highlighted).toBeGreaterThan(1000);
  });
});

describe("other plans", () => {
  it("outdents what a deleted item leaves behind", () => {
    expect(planOrphans(card("A -a* -b B -c"), new Set(["A", "a"]))).toEqual([{ id: "b", indentation: 0 }]);
  });

  it("adds a new item at the level Enter implies", () => {
    const items = card("A -a -b B");
    expect(planAddAfter(items, "A")).toEqual({ index: 1.5, indentation: 1 });
    expect(planAddAfter(items, "b")).toEqual({ index: 3.5, indentation: 1 });
    expect(planAddAfter(items, "B")).toEqual({ index: 4.4, indentation: 0 });
  });

  it("puts a revived item into the slot and level of the typed one", () => {
    const take = (text: string, moved: string, target: string) => {
      const items = card(text);
      return after(items, planTakeSlot(items, moved, target));
    };
    expect(take("A -new B M -m", "M", "new")).toBe("A -M -m -new B");
    expect(take("A -m B new", "m", "new")).toBe("A B m new");
  });
});
