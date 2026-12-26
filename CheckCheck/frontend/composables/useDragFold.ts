// Folds rows of the item list away while something is dragged (a heading hides all
// items, an item its subitems) and brings them back after the drop.
//
// The dragged row must not run away from the pointer while rows above it disappear.
// So the list gets the lost height back as padding, above and below: the dragged row
// stays where it is, the others gather around it, and neither the height of the list
// nor the scroll position changes.
import { nextTick, ref } from "vue";
import { usePreferredReducedMotion } from "@vueuse/core";

const FOLD_MS = 180;
const EASING = "ease-in-out";

export function useDragFold(options: {
  list: () => HTMLElement | null | undefined;
  /** The <li> of an item. */
  rowOf: (id: string) => HTMLElement | null | undefined;
  /** Rows move below the pointer while folding, which must not count as dragging. */
  setSorting: (enabled: boolean) => void;
}) {
  /** The rows to hide (v-show). */
  const folded = ref<ReadonlySet<string>>(new Set());
  const reducedMotion = usePreferredReducedMotion();

  let animations: Animation[] = [];
  let clipped: HTMLElement[] = [];
  // Bumped by every fold and unfold, so that a superseded one stops.
  let run = 0;

  function stop() {
    for (const animation of animations) animation.cancel();
    for (const el of clipped) el.style.overflow = "";
    options.list()?.style.removeProperty("overflow-anchor");
    animations = [];
    clipped = [];
  }

  function setPadding(top: number, bottom: number) {
    const list = options.list();
    if (!list) return;
    list.style.paddingTop = top ? `${top}px` : "";
    list.style.paddingBottom = bottom ? `${bottom}px` : "";
  }

  const rows = (ids: ReadonlySet<string>) =>
    [...ids].map((id) => options.rowOf(id)).filter((el): el is HTMLElement => !!el);

  /** The browser must not scroll to make up for rows that come and go: the padding does. */
  function holdScroll() {
    options.list()?.style.setProperty("overflow-anchor", "none");
  }

  /** Resolves to false when it was stopped. */
  async function play(els: HTMLElement[], padding: { top: number; bottom: number }, direction: "normal" | "reverse") {
    const timing = { duration: FOLD_MS, easing: EASING, direction };
    // Measure all before the first one changes.
    const heights = els.map((el) => el.getBoundingClientRect().height);
    els.forEach((el, i) => {
      el.style.overflow = "hidden";
      clipped.push(el);
      animations.push(
        el.animate([{ height: `${heights[i]}px`, opacity: 1 }, { height: "0px", opacity: 0 }], timing)
      );
    });
    const list = options.list();
    if (list) {
      animations.push(
        list.animate(
          [
            { paddingTop: "0px", paddingBottom: "0px" },
            { paddingTop: `${padding.top}px`, paddingBottom: `${padding.bottom}px` },
          ],
          timing
        )
      );
    }
    try {
      await Promise.all(animations.map((animation) => animation.finished));
      return true;
    } catch {
      return false; // cancelled
    }
  }

  let padding = { top: 0, bottom: 0 };

  /** Fold `ids` away around the row `keepId`. Not to be called during dragstart. */
  async function fold(ids: ReadonlySet<string>, keepId: string) {
    const mine = ++run;
    stop();
    setPadding(0, 0);
    folded.value = new Set();
    await nextTick();
    const keep = options.rowOf(keepId);
    if (mine !== run || !keep) return;

    const els = rows(ids);
    padding = { top: 0, bottom: 0 };
    for (const el of els) {
      const above = !!(el.compareDocumentPosition(keep) & Node.DOCUMENT_POSITION_FOLLOWING);
      padding[above ? "top" : "bottom"] += el.getBoundingClientRect().height;
    }
    holdScroll();
    if (reducedMotion.value !== "reduce") {
      options.setSorting(false);
      const done = await play(els, padding, "normal");
      if (!done || mine !== run) return;
    }
    folded.value = ids;
    await nextTick();
    if (mine !== run) return;
    // Only now that the rows are gone: the list would be too high for a moment, and
    // could scroll.
    setPadding(padding.top, padding.bottom);
    stop();
    holdScroll();
    options.setSorting(true);
  }

  /** Bring everything back after the drop, and show where `keepId` went. */
  async function unfold(keepId: string) {
    const mine = ++run;
    const ids = folded.value;
    stop();
    holdScroll();
    options.setSorting(true);
    setPadding(0, 0);
    if (!ids.size) return stop(); // nothing was hidden yet
    folded.value = new Set();
    await nextTick();
    if (mine !== run) return;
    if (reducedMotion.value !== "reduce") {
      const done = await play(rows(ids), padding, "reverse");
      if (!done || mine !== run) return;
    }
    stop();
    options.rowOf(keepId)?.scrollIntoView({ block: "nearest" });
  }

  onScopeDispose(() => {
    run++;
    stop();
  });

  return { folded, fold, unfold };
}
