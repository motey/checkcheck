// ── Item list rules: subitems (issue #48) and sections (issue #45) ───────────
//
// A card is ONE flat list ordered by `(position.index, id)`. There is no parent id
// and no section id anywhere, so positions, the fractional index and sync keep
// working on the flat list.
//
// - `kind` "heading" marks a heading. Its section is everything below it up to the
//   next heading; items above the first heading form the unnamed section.
// - `indentation` 1 marks a subitem, which belongs to the nearest level 0 item above
//   it in the same section. A heading is always level 0 and never has subitems.
// - The first item of a section has nothing above it to belong to, so it always
//   counts as level 0, whatever is stored.
//
// This module is the one place that knows those rules: who belongs to whom, which
// rows a list shows, and which position writes an action needs. It is pure (no
// store, no Vue), so the authed card and the public link viewer share it and it is
// unit-testable. The rules are an exact twin of the backend's
// `checkcheckserver/item_tree.py`; change one side only together with the other.
// Both are tested against `backend/tests/item_tree_cases.json`.
//
// Every function takes ALL items of the card (or all that are loaded), not just the
// ones a list shows: with "separate checked items" on, a subitem and its item can be
// in different lists.

import { fractionalIndexBetween, fractionalIndicesBetween } from "@/utils/outboxOps";

export interface TreeItem {
  id: string;
  /** Missing on rows cached before headings existed: those are items. */
  kind?: string | null;
  collapsed?: boolean | null;
  position: { index: number; indentation?: number | null };
  state: { checked: boolean };
}

export function isHeading(item: { kind?: string | null }): boolean {
  return item.kind === "heading";
}

export type ItemLevel = 0 | 1;
export type ItemKind = "item" | "heading";

export interface ItemNode<T> {
  item: T;
  level: ItemLevel;
  /** The item a subitem belongs to; null for a level 0 item. */
  parent: T | null;
  /** The heading of its section; null in the unnamed one. A heading has itself. */
  heading: T | null;
  hasSubitems: boolean;
}

/** One position write; omitted fields stay as they are. */
export interface PositionWrite {
  id: string;
  index?: number;
  indentation?: ItemLevel;
}

export function buildItemTree<T extends TreeItem>(items: readonly T[]): ItemNode<T>[] {
  const sorted = items
    .slice()
    .sort((a, b) => a.position.index - b.position.index || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let current: ItemNode<T> | null = null;
  let heading: T | null = null;
  return sorted.map((item) => {
    const node: ItemNode<T> = { item, level: 0, parent: null, heading, hasSubitems: false };
    if (isHeading(item)) {
      node.heading = heading = item;
      current = null;
    } else if (!current || !item.position.indentation) {
      current = node;
    } else {
      node.level = 1;
      node.parent = current.item;
      current.hasSubitems = true;
    }
    return node;
  });
}

/** Whether a row is an item below a heading, which is shown slightly indented. */
export function inSection(row?: { item: TreeItem; heading: TreeItem | null }): boolean {
  return !!row?.heading && !isHeading(row.item);
}

/** The item plus its subitems, in list order. Just the item for a subitem. */
export function itemGroup<T extends TreeItem>(items: readonly T[], id: string): T[] {
  return buildItemTree(items)
    .filter((n) => n.item.id === id || n.parent?.id === id)
    .map((n) => n.item);
}

/** The items of a section, without its heading. Empty if there is no such heading. */
export function sectionItems<T extends TreeItem>(items: readonly T[], headingId: string): T[] {
  return buildItemTree(items)
    .filter((n) => n.heading?.id === headingId && !isHeading(n.item))
    .map((n) => n.item);
}

/** The heading of the section a position (default: the end of the list) falls into. */
export function headingAt<T extends TreeItem>(items: readonly T[], index = Infinity): T | null {
  return (
    buildItemTree(items)
      .filter((n) => isHeading(n.item) && n.item.position.index < index)
      .at(-1)?.item ?? null
  );
}

/** The item counts of a complete list. Headings never count. */
export function countItems(items: readonly TreeItem[]): { total: number; checked: number; unchecked: number } {
  const real = items.filter((it) => !isHeading(it));
  const checked = real.filter((it) => it.state.checked).length;
  return { total: real.length, checked, unchecked: real.length - checked };
}

export interface SectionCounts {
  total: number;
  checked: number;
}

/** Item counts of every section that has a heading, by heading id. */
export function sectionCounts<T extends TreeItem>(items: readonly T[]): Record<string, SectionCounts> {
  const counts: Record<string, SectionCounts> = {};
  for (const { item, heading } of buildItemTree(items)) {
    if (!heading) continue;
    const count = (counts[heading.id] ??= { total: 0, checked: 0 });
    if (isHeading(item)) continue;
    count.total++;
    if (item.state.checked) count.checked++;
  }
  return counts;
}

// ── What a list shows ────────────────────────────────────────────────────────

export interface ItemRow<T> extends ItemNode<T> {
  /** Set on the first shown subitem of an item that is NOT in this list: its text
   *  is shown as a dimmed line above, so the subitem keeps its context. */
  contextParent: T | null;
  /** Checked list only: set on the first row of each section that has a heading,
   *  which is shown as a small title above it. */
  sectionTitle: T | null;
  /** Whether "Indent" has something to attach the item to. */
  canIndent: boolean;
}

/**
 * The rows of a list: everything, or only the checked / unchecked items, at most
 * `limit` rows. Headings are rows of the open list and of the full list; the checked
 * list has section titles instead. A collapsed section hides its items, except in
 * the checked list. A heading whose items fall behind the limit is left out.
 */
export function itemRows<T extends TreeItem>(
  items: readonly T[],
  checked: boolean | null = null,
  limit: number | null = null
): ItemRow<T>[] {
  const all = buildItemTree(items).filter((n) =>
    checked === true
      ? n.item.state.checked && !isHeading(n.item)
      : isHeading(n.item) || (!n.heading?.collapsed && (checked === null || !n.item.state.checked))
  );
  const shown = limit === null ? all : all.slice(0, limit);
  if (shown.length && isHeading(shown.at(-1)!.item) && all[shown.length] && !isHeading(all[shown.length]!.item)) {
    shown.pop();
  }
  const shownIds = new Set(shown.map((n) => n.item.id));
  return shown.map((n, i) => ({
    ...n,
    contextParent:
      n.parent && !shownIds.has(n.parent.id) && shown[i - 1]?.parent?.id !== n.parent.id ? n.parent : null,
    sectionTitle: checked === true && n.heading !== (shown[i - 1]?.heading ?? null) ? n.heading : null,
    canIndent:
      n.level === 0 &&
      i > 0 &&
      !isHeading(n.item) &&
      !isHeading(shown[i - 1]!.item) &&
      n.heading === shown[i - 1]!.heading,
  }));
}

/**
 * How many more items a cut off list has ("+ N items"). Items in a shown collapsed
 * section are not among them, its heading already says how many there are.
 */
export function hiddenItemCount<T extends TreeItem>(
  rows: readonly ItemRow<T>[],
  total: number,
  counts: Record<string, SectionCounts>,
  checked: boolean | null = null
): number {
  let hidden = total;
  for (const { item } of rows) {
    if (!isHeading(item)) hidden--;
    else if (item.collapsed) hidden -= (counts[item.id]?.total ?? 0) - (checked === false ? counts[item.id]?.checked ?? 0 : 0);
  }
  return hidden;
}

// ── Which writes an action needs ─────────────────────────────────────────────

/** End (exclusive) of the group that the node at `at` belongs to. */
function groupEnd<T extends TreeItem>(nodes: readonly ItemNode<T>[], at: number): number {
  let end = at + 1;
  while (nodes[end]?.level === 1) end++;
  return end;
}

/** End (exclusive) of the section that the node at `at` belongs to. */
function sectionEnd<T extends TreeItem>(nodes: readonly ItemNode<T>[], at: number): number {
  let end = at + 1;
  while (nodes[end] && !isHeading(nodes[end]!.item)) end++;
  return end;
}

/** Index of the level 0 item of the group that the node at `at` belongs to. */
function groupStart<T extends TreeItem>(nodes: readonly ItemNode<T>[], at: number): number {
  let start = at;
  while (nodes[start]!.level === 1) start--;
  return start;
}

/**
 * The writes that turn the current list into `wanted` (same items, new order and
 * levels), given that only the consecutive block `movedIds` changed its place.
 */
function writesFor<T extends TreeItem>(
  current: readonly ItemNode<T>[],
  wanted: readonly { item: T; level: ItemLevel }[],
  movedIds: ReadonlySet<string>
): PositionWrite[] {
  const orderChanged = wanted.some((n, i) => n.item.id !== current[i]!.item.id);
  const start = wanted.findIndex((n) => movedIds.has(n.item.id));
  const before = wanted[start - 1]?.item.position.index ?? null;
  const after = wanted[start + movedIds.size]?.item.position.index ?? null;
  const indices = orderChanged ? fractionalIndicesBetween(before, after, movedIds.size) : [];
  const writes: PositionWrite[] = [];
  wanted.forEach(({ item, level }, i) => {
    const write: PositionWrite = { id: item.id };
    if (orderChanged && movedIds.has(item.id)) write.index = indices[i - start]!;
    const stored: ItemLevel = item.position.indentation ? 1 : 0;
    // The first item of a section counts as level 0 whatever is stored.
    const effective = i === 0 || isHeading(wanted[i - 1]!.item) ? 0 : stored;
    if (!isHeading(item) && (movedIds.has(item.id) ? stored : effective) !== level) write.indentation = level;
    if (write.index !== undefined || write.indentation !== undefined) writes.push(write);
  });
  return writes;
}

/** `rest` with `block` put in at `at` (an index into `rest`). */
function withBlockAt<T extends TreeItem>(
  rest: readonly ItemNode<T>[],
  block: readonly { item: T; level: ItemLevel }[],
  at: number
) {
  return [...rest.slice(0, at), ...block, ...rest.slice(at)];
}

/** How far right or left the pointer must go to change the level: one indentation step. */
const INDENT_STEP_PX = 24;

/**
 * The level a dragged item asks for: `base` is the one it had, `current` the one it
 * asked for until now, `dx` how far the pointer is from where it was pressed. Falls
 * back only at half the way, so that it does not flicker.
 */
export function gestureLevel(base: ItemLevel, current: ItemLevel, dx: number): ItemLevel {
  const towards = base === 0 ? dx : -dx;
  const changed = towards >= (current === base ? INDENT_STEP_PX : INDENT_STEP_PX / 2);
  return changed ? (base === 0 ? 1 : 0) : base;
}

/** The ids in `shownOrder` without the subitems of `movedId`, now and before the drag. */
function dragOrders<T extends TreeItem>(nodes: readonly ItemNode<T>[], shownOrder: readonly string[], movedId: string) {
  const own = new Set(nodes.filter((n) => n.parent?.id === movedId).map((n) => n.item.id));
  const order = shownOrder.filter((id) => !own.has(id));
  const shown = new Set(order);
  const before = nodes.map((n) => n.item.id).filter((id) => shown.has(id));
  return { order, inPlace: before.every((id, i) => id === order[i]) };
}

/**
 * The level an item gets when it is dropped where it is in `shownOrder` and asks for
 * `wanted`. `nodes` are the rows of the list (for the preview while dragging) or all
 * items (for the drop itself, see planDrop).
 *
 * In the middle of a group there are only subitems, with two exceptions: an item that has
 * subitems and does not ask to become one lands behind that group, and a subitem that is
 * outdented without being moved splits its own (see planOutdent).
 */
export function dropLevel<T extends TreeItem>(
  nodes: readonly ItemNode<T>[],
  shownOrder: readonly string[],
  movedId: string,
  wanted: ItemLevel
): ItemLevel {
  const byId = new Map(nodes.map((n) => [n.item.id, n]));
  const moved = byId.get(movedId);
  if (!moved || isHeading(moved.item)) return 0;
  const { order, inPlace } = dragOrders(nodes, shownOrder, movedId);
  const slot = order.indexOf(movedId);
  const above = byId.get(order[slot - 1] ?? "");
  const below = byId.get(order[slot + 1] ?? "");
  if (inPlace) {
    // Judged by its own group and section: with separated checked items the row above
    // can belong to others.
    if (wanted === 0 || wanted === moved.level) return wanted;
    return above && !isHeading(above.item) && above.heading?.id === moved.heading?.id ? 1 : 0;
  }
  if (!above || isHeading(above.item)) return 0;
  const insideGroup = !!below?.parent && below.parent.id === (above.parent ?? above.item).id;
  return insideGroup && !moved.hasSubitems ? 1 : wanted;
}

/** The levels an item can get where it is in `shownOrder`. None for a heading, it has no level. */
export function dropLevels<T extends TreeItem>(
  nodes: readonly ItemNode<T>[],
  shownOrder: readonly string[],
  movedId: string
): ItemLevel[] {
  const moved = nodes.find((n) => n.item.id === movedId);
  if (!moved || isHeading(moved.item)) return [];
  return ([0, 1] as const).filter((level) => dropLevel(nodes, shownOrder, movedId, level) === level);
}

/** Whether an item dropped where it is in `shownOrder` ends up below a heading. */
export function dropInSection<T extends TreeItem>(
  nodes: readonly ItemNode<T>[],
  shownOrder: readonly string[],
  movedId: string
): boolean {
  const find = (id: string | undefined) => nodes.find((n) => n.item.id === id);
  const { order, inPlace } = dragOrders(nodes, shownOrder, movedId);
  if (inPlace) return inSection(find(movedId));
  const slot = order.indexOf(movedId);
  const above = find(order[slot - 1]);
  // At the top it joins what is below, see planDrop().
  return above ? !!above.heading : inSection(find(order[slot + 1]));
}

/** The item that an item dropped like that belongs to; null if it is a normal item then. */
export function dropParent<T extends TreeItem>(
  nodes: readonly ItemNode<T>[],
  shownOrder: readonly string[],
  movedId: string,
  wanted: ItemLevel
): T | null {
  if (dropLevel(nodes, shownOrder, movedId, wanted) === 0) return null;
  const { order, inPlace } = dragOrders(nodes, shownOrder, movedId);
  const find = (id: string | undefined) => nodes.find((n) => n.item.id === id);
  const moved = find(movedId)!;
  // The row above can belong to others when its own item is in the other list.
  if (inPlace && moved.parent) return moved.parent;
  const above = find(order[order.indexOf(movedId) - 1]);
  return above ? above.parent ?? above.item : null;
}

/**
 * Drop: `shownOrder` is what the list shows after `movedId` was dragged to its new
 * place (its subitems, hidden while dragging, may be anywhere in it).
 *
 * `wanted` is the level the item asks for, dropLevel() decides whether it gets it. A
 * subitem belongs to whatever is above its new place. An item takes its subitems along
 * and never splits another group: it becomes part of it or lands after it. Dropped right
 * below a heading, collapsed or not, it becomes the first item of that section.
 *
 * A heading takes its whole section along and only lands between two sections: after
 * the one it was dropped into, and never above the unnamed one. The only heading of a
 * card has no other section to pass, so it moves alone, between any two groups.
 */
export function planDrop<T extends TreeItem>(
  items: readonly T[],
  shownOrder: readonly string[],
  movedId: string,
  wanted?: ItemLevel
): PositionWrite[] {
  const nodes = buildItemTree(items);
  const moved = nodes.find((n) => n.item.id === movedId);
  if (!moved) return [];
  const onlyHeading = isHeading(moved.item) && nodes.filter((n) => isHeading(n.item)).length === 1;
  const block = onlyHeading
    ? [moved]
    : nodes.filter((n) => n === moved || n.parent?.id === movedId || n.heading?.id === movedId);
  const blockIds = new Set(block.map((n) => n.item.id));
  const rest = nodes.filter((n) => !blockIds.has(n.item.id));
  const shown = shownOrder.filter((id) => id === movedId || !blockIds.has(id));
  const slot = shown.indexOf(movedId);
  const positionOf = (id: string | undefined) => (id ? rest.findIndex((n) => n.item.id === id) : -1);

  const above = positionOf(shown[slot - 1]);
  if (onlyHeading) {
    // Not moved at all: it must not pass the hidden checked items above it.
    const order = nodes.map((n) => n.item.id).filter((id) => shown.includes(id));
    if (order.every((id, i) => id === shown[i])) return [];
    return writesFor(nodes, withBlockAt(rest, block, above === -1 ? 0 : groupEnd(rest, above)), blockIds);
  }
  if (isHeading(moved.item)) {
    // From -1 (dropped at the top) this ends behind the unnamed section.
    return writesFor(nodes, withBlockAt(rest, block, sectionEnd(rest, above)), blockIds);
  }
  const level = dropLevel(nodes, shownOrder, movedId, wanted ?? moved.level);
  const atLevel = block.map((n) => (n === moved ? { ...n, level } : n));
  if (dragOrders(nodes, shownOrder, movedId).inPlace) {
    if (level === moved.level) return [];
    if (level === 1) return planIndent(items, shown, movedId);
    const next = nodes.find((n) => n.item.id === shown[slot + 1]);
    if (next?.parent && next.parent.id === moved.parent!.id) return planOutdent(items, movedId);
    // The last one shown of its group: behind the hidden ones, it must not adopt them.
    const end = groupEnd(rest, positionOf(moved.parent!.id));
    return writesFor(nodes, withBlockAt(rest, atLevel, end), blockIds);
  }
  if (above !== -1) {
    const at = level === 1 ? above + 1 : groupEnd(rest, above);
    return writesFor(nodes, withBlockAt(rest, atLevel, at), blockIds);
  }
  const below = positionOf(shown[slot + 1]);
  if (below === -1) return [];
  return writesFor(nodes, withBlockAt(rest, atLevel, groupStart(rest, below)), blockIds);
}

/**
 * Indent an item: it and its subitems become subitems of the item above it *in the
 * list the user sees* (`shownIds`). If hidden checked items sit in between, the
 * group moves up past them so it ends up where the user expects it.
 */
export function planIndent<T extends TreeItem>(
  items: readonly T[],
  shownIds: readonly string[],
  id: string
): PositionWrite[] {
  const nodes = buildItemTree(items);
  const at = nodes.findIndex((n) => n.item.id === id);
  const aboveId = shownIds[shownIds.indexOf(id) - 1];
  if (at < 1 || nodes[at]!.level === 1 || isHeading(nodes[at]!.item) || !aboveId) return [];
  const block = nodes.slice(at, groupEnd(nodes, at));
  const blockIds = new Set(block.map((n) => n.item.id));
  const rest = nodes.filter((n) => !blockIds.has(n.item.id));
  const above = rest.findIndex((n) => n.item.id === aboveId);
  if (above === -1 || isHeading(rest[above]!.item) || rest[above]!.heading !== nodes[at]!.heading) return [];
  const indented = block.map((n) => ({ item: n.item, level: 1 as const }));
  return writesFor(nodes, withBlockAt(rest, indented, groupEnd(rest, above)), blockIds);
}

/** Outdent a subitem. The subitems below it in its group now belong to it. */
export function planOutdent<T extends TreeItem>(items: readonly T[], id: string): PositionWrite[] {
  const node = buildItemTree(items).find((n) => n.item.id === id);
  return node?.level === 1 ? [{ id, indentation: 0 }] : [];
}

/**
 * The writes that keep the levels right when `removedIds` go: subitems of a removed
 * item become normal items, and an item that only counts as level 0 because it is
 * first in its section must not become a subitem when the heading above it goes.
 */
export function planOrphans<T extends TreeItem>(
  items: readonly T[],
  removedIds: ReadonlySet<string>
): PositionWrite[] {
  const rest = buildItemTree(items).filter((n) => !removedIds.has(n.item.id));
  return rest
    .filter((n, i) => {
      if (n.parent) return removedIds.has(n.parent.id);
      const first = i === 0 || isHeading(rest[i - 1]!.item);
      return !isHeading(n.item) && !!n.item.position.indentation && !first;
    })
    .map((n) => ({ id: n.item.id, indentation: 0 }));
}

/**
 * The writes, besides `kind`, that turning an item into a heading or back needs. A new
 * heading ends the group it is in, and the subitems below it become normal items. A
 * new item must not adopt the first item of its old section.
 */
export function planSetKind<T extends TreeItem>(items: readonly T[], id: string, kind: ItemKind): PositionWrite[] {
  const nodes = buildItemTree(items);
  const at = nodes.findIndex((n) => n.item.id === id);
  if (at === -1 || isHeading(nodes[at]!.item) === (kind === "heading")) return [];
  const next = nodes[at + 1];
  const changed = [nodes[at]!];
  if (kind === "heading") {
    for (let i = at + 1; nodes[i]?.level === 1; i++) changed.push(nodes[i]!);
  } else if (next && !isHeading(next.item)) {
    changed.push(next);
  }
  return changed.filter((n) => n.item.position.indentation).map((n) => ({ id: n.item.id, indentation: 0 }));
}

/**
 * Put `movedId` (with its subitems) directly above `targetId`, at the target's
 * level: a revived item takes over the slot of the one just typed.
 */
export function planTakeSlot<T extends TreeItem>(
  items: readonly T[],
  movedId: string,
  targetId: string
): PositionWrite[] {
  const nodes = buildItemTree(items);
  const target = nodes.find((n) => n.item.id === targetId);
  const block = nodes
    .filter((n) => n.item.id === movedId || n.parent?.id === movedId)
    .map((n) => (n.item.id === movedId ? { item: n.item, level: target?.level ?? 0 } : n));
  const blockIds = new Set(block.map((n) => n.item.id));
  if (!target || !block.length || blockIds.has(targetId)) return [];
  const rest = nodes.filter((n) => !blockIds.has(n.item.id));
  return writesFor(nodes, withBlockAt(rest, block, rest.indexOf(target)), blockIds);
}

/**
 * Where Enter in an item puts the new one: directly below it, as a subitem when the
 * item is one or has some.
 */
export function planAddAfter<T extends TreeItem>(
  items: readonly T[],
  id: string
): { index: number; indentation: ItemLevel } | null {
  const nodes = buildItemTree(items);
  const at = nodes.findIndex((n) => n.item.id === id);
  if (at === -1) return null;
  const next = nodes[at + 1];
  return {
    index: fractionalIndexBetween(nodes[at]!.item.position.index, next?.item.position.index ?? null),
    indentation: nodes[at]!.level === 1 || next?.level === 1 ? 1 : 0,
  };
}

/**
 * Where a new item goes that is added to a heading: first in its section. `writes`
 * keeps the item that was first until now from becoming its subitem.
 */
export function planAddFirst<T extends TreeItem>(
  items: readonly T[],
  headingId: string
): { position: { index: number; indentation: ItemLevel }; writes: PositionWrite[] } | null {
  const nodes = buildItemTree(items);
  const at = nodes.findIndex((n) => n.item.id === headingId);
  if (at === -1) return null;
  const next = nodes[at + 1]?.item;
  return {
    position: {
      index: fractionalIndexBetween(nodes[at]!.item.position.index, next?.position.index ?? null),
      indentation: 0,
    },
    writes: next && !isHeading(next) && next.position.indentation ? [{ id: next.id, indentation: 0 }] : [],
  };
}

/** The items as text shows them: per section, open items before checked ones if the
 *  card separates them. */
export function itemsInTextOrder<T extends TreeItem>(items: readonly T[], separated: boolean): T[] {
  const nodes = buildItemTree(items);
  if (!separated) return nodes.map((n) => n.item);
  const sections: ItemNode<T>[][] = [[]];
  for (const node of nodes) {
    if (isHeading(node.item)) sections.push([]);
    sections.at(-1)!.push(node);
  }
  return sections.flatMap((section) => [
    ...section.filter((n) => !n.item.state.checked).map((n) => n.item),
    ...section.filter((n) => n.item.state.checked).map((n) => n.item),
  ]);
}
