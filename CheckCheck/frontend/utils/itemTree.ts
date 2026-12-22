// ── Subitems (issue #48) ─────────────────────────────────────────────────────
//
// A card is ONE flat list ordered by `(position.index, id)`. `indentation` 1 marks
// a subitem, which belongs to the nearest level 0 item above it. The first item of
// a card has nothing above it, so it always counts as level 0, whatever is stored.
// There is no parent id anywhere, so positions, the fractional index and sync keep
// working on the flat list.
//
// This module is the one place that knows those rules: who belongs to whom, which
// rows a list shows, and which position writes an action needs. It is pure (no
// store, no Vue), so the authed card and the public link viewer share it and it is
// unit-testable. The level and parent rules are an exact twin of the backend's
// `checkcheckserver/item_tree.py`; change one side only together with the other.
//
// Every function takes ALL items of the card (or all that are loaded), not just the
// ones a list shows: with "separate checked items" on, a subitem and its item can be
// in different lists.

import { fractionalIndexBetween, fractionalIndicesBetween } from "@/utils/outboxOps";

export interface TreeItem {
  id: string;
  position: { index: number; indentation?: number | null };
  state: { checked: boolean };
}

export type ItemLevel = 0 | 1;

export interface ItemNode<T> {
  item: T;
  level: ItemLevel;
  /** The item a subitem belongs to; null for a level 0 item. */
  parent: T | null;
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
  let current: T | null = null;
  return sorted.map((item) => {
    if (!current || !item.position.indentation) {
      current = item;
      return { item, level: 0, parent: null };
    }
    return { item, level: 1, parent: current };
  });
}

/** The item plus its subitems, in list order. Just the item for a subitem. */
export function itemGroup<T extends TreeItem>(items: readonly T[], id: string): T[] {
  return buildItemTree(items)
    .filter((n) => n.item.id === id || n.parent?.id === id)
    .map((n) => n.item);
}

// ── What a list shows ────────────────────────────────────────────────────────

export interface ItemRow<T> {
  item: T;
  level: ItemLevel;
  /** Set on the first shown subitem of an item that is NOT in this list: its text
   *  is shown as a dimmed line above, so the subitem keeps its context. */
  contextParent: T | null;
  /** Whether "Indent" has something to attach the item to. */
  canIndent: boolean;
}

/**
 * The rows of a list: all items, or only the checked / unchecked ones, at most
 * `limit` of them.
 */
export function itemRows<T extends TreeItem>(
  items: readonly T[],
  checked: boolean | null = null,
  limit: number | null = null
): ItemRow<T>[] {
  let shown = buildItemTree(items).filter((n) => checked === null || n.item.state.checked === checked);
  if (limit !== null) shown = shown.slice(0, limit);
  const shownIds = new Set(shown.map((n) => n.item.id));
  return shown.map((n, i) => ({
    item: n.item,
    level: n.level,
    contextParent:
      n.parent && !shownIds.has(n.parent.id) && shown[i - 1]?.parent?.id !== n.parent.id ? n.parent : null,
    canIndent: n.level === 0 && i > 0,
  }));
}

// ── Which writes an action needs ─────────────────────────────────────────────

/** End (exclusive) of the group that the node at `at` belongs to. */
function groupEnd<T extends TreeItem>(nodes: readonly ItemNode<T>[], at: number): number {
  let end = at + 1;
  while (nodes[end]?.level === 1) end++;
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
    const effective = i === 0 ? 0 : stored;
    if ((movedIds.has(item.id) ? stored : effective) !== level) write.indentation = level;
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

/**
 * Drop: `shownOrder` is what the list shows after `movedId` was dragged to its new
 * place (its subitems, hidden while dragging, may be anywhere in it).
 *
 * A subitem moves alone and belongs to whatever is above its new place; at the very
 * top it becomes a normal item. An item takes its subitems along, and never splits
 * another group: dropped inside one, it lands after it.
 */
export function planDrop<T extends TreeItem>(
  items: readonly T[],
  shownOrder: readonly string[],
  movedId: string
): PositionWrite[] {
  const nodes = buildItemTree(items);
  const moved = nodes.find((n) => n.item.id === movedId);
  if (!moved) return [];
  const block = nodes.filter((n) => n === moved || n.parent?.id === movedId);
  const blockIds = new Set(block.map((n) => n.item.id));
  const rest = nodes.filter((n) => !blockIds.has(n.item.id));
  const shown = shownOrder.filter((id) => id === movedId || !blockIds.has(id));
  const slot = shown.indexOf(movedId);
  const positionOf = (id: string | undefined) => (id ? rest.findIndex((n) => n.item.id === id) : -1);

  const above = positionOf(shown[slot - 1]);
  if (above !== -1) {
    const at = moved.level === 1 ? above + 1 : groupEnd(rest, above);
    return writesFor(nodes, withBlockAt(rest, block, at), blockIds);
  }
  const below = positionOf(shown[slot + 1]);
  if (below === -1) return [];
  const asItem = block.map((n) => (n === moved ? { ...n, level: 0 as const } : n));
  return writesFor(nodes, withBlockAt(rest, asItem, groupStart(rest, below)), blockIds);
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
  if (at < 1 || nodes[at]!.level === 1 || !aboveId) return [];
  const block = nodes.slice(at, groupEnd(nodes, at));
  const blockIds = new Set(block.map((n) => n.item.id));
  const rest = nodes.filter((n) => !blockIds.has(n.item.id));
  const above = rest.findIndex((n) => n.item.id === aboveId);
  if (above === -1) return [];
  const indented = block.map((n) => ({ item: n.item, level: 1 as const }));
  return writesFor(nodes, withBlockAt(rest, indented, groupEnd(rest, above)), blockIds);
}

/** Outdent a subitem. The subitems below it in its group now belong to it. */
export function planOutdent<T extends TreeItem>(items: readonly T[], id: string): PositionWrite[] {
  const node = buildItemTree(items).find((n) => n.item.id === id);
  return node?.level === 1 ? [{ id, indentation: 0 }] : [];
}

/** The writes for subitems whose item is about to go: they become normal items. */
export function planOrphans<T extends TreeItem>(
  items: readonly T[],
  removedIds: ReadonlySet<string>
): PositionWrite[] {
  return buildItemTree(items)
    .filter((n) => n.parent && removedIds.has(n.parent.id) && !removedIds.has(n.item.id))
    .map((n) => ({ id: n.item.id, indentation: 0 }));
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
