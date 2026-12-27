<template>
  <ul ref="ItemsView" @pointerdown.capture="onPress" :style="{ '--guide-x': `${guideX}px` }"
    :data-guide-0="guides[0]" :data-guide-1="guides[1]" class="item-list px-0 py-0 sm:px-0 sm:py-0 md:px-0 md:py-0 lg:px-0 lg:py-0">
    <!-- v-show, not a class: FormKit puts its own classes on the <li>, and a class
         binding would wipe them. -->
    <li v-for="item in draggableItems" :key="item.id" v-show="!foldedRows.has(item.id)" :data-row-id="item.id"
      :aria-level="levelOf(item.id) + 1" :data-drop-parent="item.id === dropParentId || undefined"
      :data-in-section="isInSection(item.id) || undefined" :data-heading="isHeading(item) || undefined"
      class="px-0 py-0 sm:px-0 sm:py-0 md:px-0 md:py-0 lg:px-0 lg:py-0">
      <!-- The row itself is the surface's business: the authed card wraps
           CardPartsItemRow in its store-coupled CheckListItem, the public viewer
           in its own anonymous adapter. Both get the same <li>, the same drag
           wiring and the same ref registration. -->
      <CardPartsSectionTitle v-if="rowsById.get(item.id)?.sectionTitle" :heading="rowsById.get(item.id)!.sectionTitle!" />
      <CardPartsSubitemContext v-if="rowsById.get(item.id)?.contextParent" class="subitem-context pl-7" :parent="rowsById.get(item.id)!.contextParent!"
        :data-drop-parent="rowsById.get(item.id)!.contextParent!.id === dropParentId || undefined" />
      <slot name="item" :item="item" :level="levelOf(item.id)" :can-indent="rowsById.get(item.id)?.canIndent ?? false"
        :register-ref="(el: any) => registerItemRef(item.id, el)" />
    </li>
    <li v-if="showAddRow" class="no-drag px-0 py-0 sm:px-0 sm:py-0 md:px-0 md:py-0 lg:px-0 lg:py-0">
      <slot name="add" />
    </li>
  </ul>
</template>

<script setup lang="ts">
// The card's item list, shared by the authed card and the `/p/<token>` public
// viewer (issue #11). Owns the <ul>/<li> markup, the FormKit drag-and-drop wiring
// and the "focus this item's textarea" plumbing, and nothing else: it reads no
// store and performs no write. It takes the items to show and emits `reorder`
// with the dropped order for the surface to persist however it persists things.
import { useDragAndDrop } from "@formkit/drag-and-drop/vue";
import { animations, parents, type DragState } from "@formkit/drag-and-drop";
import { computed, onBeforeUnmount, provide, ref, watch } from "vue";
import type { PropType } from "vue";
import { dropInSection, dropLevel, dropLevels, dropParent, gestureLevel, inSection, isHeading, type ItemLevel, type ItemRow } from "@/utils/itemTree";
import { touchHold } from "@/utils/touchHold";

const props = defineProps({
  // What to show, from itemRows() in utils/itemTree.ts.
  rows: { type: Array as PropType<ItemRow<CheckListItemType>[]>, required: true },
  // Reordering is an edit. Passed in rather than derived, because "can edit" is
  // resolved differently on each surface (card my_permission vs. link level).
  enableDrag: { type: Boolean, default: true },
  // Render the trailing non-draggable row for the surface's "add new item"
  // control (which is itself the #add slot, since each surface styles its own).
  showAddRow: { type: Boolean, default: false },
});

const emit = defineEmits<{
  /** `level` is the one the user asks for by dragging sideways, see dropLevel(). */
  reorder: [newOrder: CheckListItemType[], movedItem: CheckListItemType, level: ItemLevel];
}>();

// The list handed to FormKit. Kept as its own array (not the prop) because
// FormKit DnD splices it in place as the user drags.
const checklistItems = ref<CheckListItemType[]>([]);

let dragInProgress = false;

// Bumped after every drop, so the list falls back to its source even when the drop
// changed nothing there (an item dropped inside a group it then lands behind, or a
// cancelled drag).
const dropCount = ref(0);

const rowsById = computed(() => new Map(props.rows.map((row) => [row.item.id, row])));
const shownOrder = () => draggableItems.value.map((item) => item.id);
const levelOf = (id: string) =>
  id === draggedId.value
    ? dropLevel(props.rows, shownOrder(), id, wantedLevel.value)
    : rowsById.value.get(id)?.level ?? 0;
// The dragged item takes on the indentation of the section it is in at the moment.
const isInSection = (id: string) => {
  const row = rowsById.value.get(id);
  // Without a row it was deleted elsewhere during the drag.
  return row && id === draggedId.value && !isHeading(row.item)
    ? dropInSection(props.rows, shownOrder(), id)
    : inSection(row);
};
// The item the dragged one will belong to. Its row is highlighted, or the context line
// that stands for it when it is in the other list.
const dropParentId = computed(() =>
  draggedId.value === null
    ? null
    : dropParent(props.rows, shownOrder(), draggedId.value, wantedLevel.value)?.id ?? null
);
// One line for each level that is possible where the dragged item is now, the resulting
// one is active.
const guides = computed<Partial<Record<ItemLevel, "active" | "possible">>>(() => {
  const id = draggedId.value;
  if (id === null) return {};
  const active = levelOf(id);
  return Object.fromEntries(
    dropLevels(props.rows, shownOrder(), id).map((level) => [level, level === active ? "active" : "possible"])
  );
});
// Where the checkbox of a normal item starts in its row. Keeps its value after the drop,
// for the lines that fade out.
const guideX = ref(0);
function measureGuides(id: string) {
  const row = ItemsView.value?.querySelector(`:scope > [data-row-id="${CSS.escape(id)}"] .checklist-item-row`);
  const checkbox = row?.querySelector('[role="checkbox"]');
  if (!row || !checkbox) return; // a heading
  const indent = parseFloat(getComputedStyle(row).paddingLeft);
  guideX.value = checkbox.getBoundingClientRect().left - row.getBoundingClientRect().left - indent;
}

// Dragging sideways indents and outdents. The drag and drop library only knows the
// order, so the pointer is followed here: `dragover` while the browser drags (mouse),
// `pointermove` while the library does (touch).
const draggedId = ref<string | null>(null);
const wantedLevel = ref<ItemLevel>(0);
let pressX = 0;
let pressedByMouse = false;
let baseLevel: ItemLevel = 0;

function onPress(event: PointerEvent) {
  pressX = event.clientX;
  pressedByMouse = event.pointerType === "mouse";
}

function followPointer(event: MouseEvent) {
  wantedLevel.value = gestureLevel(baseLevel, wantedLevel.value, event.clientX - pressX);
}
// What ended the drag, seen before the library sees it: it reports a cancelled drag like
// a drop. The browser sends `drop` for a release anywhere on the page, so only `dragend`
// is left for Escape or a release outside the window.
const END_EVENTS = ["drop", "dragend", "pointerup", "pointercancel"] as const;
let endedBy = "";
const noteEnd = (event: Event) => {
  endedBy = event.type;
};

function startIndentGesture(id: string) {
  endedBy = "";
  measureGuides(id);
  baseLevel = wantedLevel.value = rowsById.value.get(id)?.level ?? 0;
  draggedId.value = id;
  document.addEventListener("dragover", followPointer, true);
  document.addEventListener("pointermove", followPointer, true);
  for (const type of END_EVENTS) document.addEventListener(type, noteEnd, true);
}
function endIndentGesture() {
  draggedId.value = null;
  document.removeEventListener("dragover", followPointer, true);
  document.removeEventListener("pointermove", followPointer, true);
  for (const type of END_EVENTS) document.removeEventListener(type, noteEnd, true);
}
onBeforeUnmount(endIndentGesture);

// A short buzz when the level that results changes, because the finger covers the row. Not
// for the start and the end of the drag, where there is no level before or after. A pen
// drags like a finger. Not every browser can vibrate.
watch(
  () => (draggedId.value === null ? null : levelOf(draggedId.value)),
  (level, before) => {
    if (level !== null && before !== null && !pressedByMouse) navigator.vibrate?.(10);
  }
);

// Rows folded away until the drop. An item takes its subitems along, so they must not
// stay behind as if they did not. While a heading is dragged all items are hidden: what
// remains are the headings, and every place between them is a section border. The only
// heading of a card moves alone, between the items, so nothing is hidden for it.
const { folded: foldedRows, fold, unfold } = useDragFold({
  list: () => ItemsView.value,
  rowOf: (id) => ItemsView.value?.querySelector<HTMLElement>(`:scope > [data-row-id="${CSS.escape(id)}"]`),
  setSorting: (enabled) => {
    const config = ItemsView.value && parents.get(ItemsView.value)?.config;
    if (config) config.sortable = enabled;
  },
});

// While the sections are folded away, their headings say how many items they have.
const sectionDrag = ref(false);
provide("sectionDrag", sectionDrag);

watchEffect(() => {
  void dropCount.value;
  const sourceItems = props.rows.map((row) => row.item);
  // Never reset the drag list while a drag is in progress: mid-drag source
  // updates (from SSE or from a previous drag's async completing) would call
  // splice() and reset FormKit DnD's internal state, causing event.values in
  // onDragend to report the original order instead of the drop destination.
  if (dragInProgress) return;
  const newList = sourceItems.map(item => ({ ...item }));
  checklistItems.value.splice(0, checklistItems.value.length, ...newList);
});

// Track child row components so the surface can move focus to a freshly created
// item. Whatever the surface renders in the #item slot must expose
// `focusTextarea` (CardPartsItemRow does, and a wrapper should re-expose it).
const itemComponentRefs = new Map<string, { focusTextarea: () => void }>();
function registerItemRef(id: string, el: any) {
  if (el) itemComponentRefs.set(id, el);
  else itemComponentRefs.delete(id);
}
function focusItem(id: string) {
  itemComponentRefs.get(id)?.focusTextarea?.();
}
defineExpose({ focusItem });

/** The rows to hide while `id` is dragged. */
function idsToFold(id: string): Set<string> {
  const at = props.rows.findIndex((row) => row.item.id === id);
  if (at !== -1 && isHeading(props.rows[at]!.item)) {
    if (props.rows.filter((row) => isHeading(row.item)).length === 1) return new Set();
    return new Set(props.rows.filter((row) => !isHeading(row.item)).map((row) => row.item.id));
  }
  const ids = new Set<string>();
  if (at === -1 || props.rows[at]!.level === 1) return ids;
  for (const row of props.rows.slice(at + 1)) {
    if (row.level === 0 || row.contextParent) break;
    ids.add(row.item.id);
  }
  return ids;
}

function onDragStarted(id: string) {
  dragInProgress = true;
  startIndentGesture(id);
  const folded = idsToFold(id);
  // Not in the same tick: browsers cancel a native drag when the layout changes
  // during dragstart.
  if (!folded.size) return;
  setTimeout(() => {
    if (!dragInProgress) return;
    sectionDrag.value = props.rows.some((row) => row.item.id === id && isHeading(row.item));
    void fold(folded, id);
  });
}

// Not the `onDragstart` option: the library calls that for mouse drags only. This
// event comes for touch drags as well.
const dragStartPlugin = (list: HTMLElement) => ({
  setup() {
    parents.get(list)?.on("dragStarted", (state) => {
      onDragStarted(((state as DragState<CheckListItemType>).draggedNode.data.value).id);
    });
  },
});

const [ItemsView, draggableItems] = useDragAndDrop(checklistItems, {
  dragHandle: ".list-item-drag-handle",
  // Touch reorder inside the (transformed) editor modal: mirror the board-card
  // fix (memory `mobile-dnd-longpress`). Without longPress the synth drag arms
  // on the first pointermove, which the nested overflow-y-auto scroll container
  // tends to claim as a scroll instead — so no sort ever fires. Requiring a
  // press-and-hold to arm lets a normal touch still scroll the item list.
  // Desktop native mouse drag is unaffected.
  // Pressing a handle takes the focus from the field or button that had it. FormKit's
  // blur handler then makes the pressed row undraggable again (it assumes a list
  // without handles), and the drag never starts. pointerdown has set all it needs.
  handleNodeBlur: () => {},
  longPress: true,
  longPressDuration: 250,
  longPressClass: "list-item-longpress",
  onDragend: (event) => {
    // The library reports a cancelled touch drag twice.
    if (!dragInProgress) return;
    dragInProgress = false;
    sectionDrag.value = false;
    const draggedItem = event.draggedNode.data.value as CheckListItemType;
    const allItems = event.values as CheckListItemType[];
    const cancelled = endedBy === "dragend" || endedBy === "pointercancel";
    // A copy: resetting the list below would change the order the surface gets.
    if (!cancelled) emit("reorder", [...allItems], draggedItem, wantedLevel.value);
    endIndentGesture();
    dropCount.value++;
    void unfold(draggedItem.id);
  },
  draggable: (el) => props.enableDrag && !(el && el.classList.contains('no-drag')),
  plugins: [animations(), touchHold, dragStartPlugin],
});
</script>

<style scoped>
/* The lines for the two levels while an item is dragged. They run through the whole list,
   so that a finger never covers them all. Each row paints its own piece, because the
   items below a heading are indented; the headings have none, and neither has the copy
   under the finger. They run in the gap before the checkboxes,
   which for subitems is also the gap between checkbox and text of the normal items.
   Gradients do not animate, but registered numbers do. */
@property --guide-0 {
  syntax: "<percentage>";
  inherits: false;
  initial-value: 0%;
}
@property --guide-1 {
  syntax: "<percentage>";
  inherits: false;
  initial-value: 0%;
}
.item-list {
  --guide-color-0: color-mix(in srgb, currentColor var(--guide-0), transparent);
  --guide-color-1: color-mix(in srgb, currentColor var(--guide-1), transparent);
  transition: --guide-0 0.15s ease, --guide-1 0.15s ease;
}
.item-list > [data-row-id]:not([data-heading], #dnd-dragged-node-clone) > :deep(:not([data-testid="section-title"])) {
  background-image:
    linear-gradient(var(--guide-color-0), var(--guide-color-0)),
    linear-gradient(var(--guide-color-1), var(--guide-color-1));
  background-size: 2px 100%;
  background-position:
    calc(var(--guide-x) - 7px) 0,
    calc(var(--guide-x) + 1.5rem - 7px) 0; /* 1.5rem: pl-6 of the subitem rows */
  background-repeat: no-repeat;
}
.item-list[data-guide-0] { --guide-0: 30%; }
.item-list[data-guide-1] { --guide-1: 30%; }
.item-list[data-guide-0="active"] { --guide-0: 70%; }
.item-list[data-guide-1="active"] { --guide-1: 70%; }
/* Touch "picked up" cue: the longPress timer adds .list-item-longpress to the
   dragged <li> once the press-and-hold threshold is met, before the synthetic
   drag begins — immediate feedback that the row is now grabbable. Kept subtle
   (no scale, to avoid horizontal overflow / a second transformed ancestor for
   the drag clone) and removed automatically the moment the drag starts. */
:deep(.list-item-longpress) {
  background-color: rgb(0 0 0 / 0.06);
  border-radius: 0.375rem;
  transition: background-color 0.12s ease;
}
/* The item the dragged one will belong to. From the text color, which fits every card
   color. Nothing here may change the layout, or the drag gets confused. */
:deep(.checklist-item-row),
.subitem-context {
  transition: background-color 0.12s ease, box-shadow 0.12s ease, opacity 0.12s ease;
}
[data-drop-parent] :deep(.checklist-item-row),
.subitem-context[data-drop-parent] {
  background-color: color-mix(in srgb, currentColor 16%, transparent);
  box-shadow: inset 0 0 0 1.5px color-mix(in srgb, currentColor 55%, transparent);
  border-radius: 0.375rem;
  opacity: 1;
}
</style>
