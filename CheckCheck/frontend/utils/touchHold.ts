// Press and hold for drag lists on touch, a plugin for `@formkit/drag-and-drop`.
//
// The library drops the hold on the first `pointermove`, no matter how small. Phones report
// moves of 0 px while the finger rests, so the hold often never completed. Chrome on Android
// then started its own drag after half a second and took the touch away. Reported as
// https://github.com/formkit/drag-and-drop/issues/222, this file can go once that is fixed.
import { isSynthDragState, parents, state, type DNDPlugin } from "@formkit/drag-and-drop";

/** How far the finger may move, in px, and still counts as resting. */
export const HOLD_TOLERANCE = 10;

const listeners = new WeakMap<HTMLElement, AbortController>();

function guard(list: HTMLElement, signal: AbortSignal) {
  /** The touch that may become a drag. Never set for the mouse. */
  let press: { id: number; x: number; y: number; rested: boolean } | null = null;
  // Capture: before the library, which listens on the items and on the document.
  const on = <K extends keyof HTMLElementEventMap>(type: K, handler: (event: HTMLElementEventMap[K]) => void) =>
    list.addEventListener(type, handler, { capture: true, signal });

  on("pointerdown", (event) => {
    if (!event.isPrimary) return;
    press =
      event.pointerType === "mouse"
        ? null
        : { id: event.pointerId, x: event.clientX, y: event.clientY, rested: true };
  });
  on("pointermove", (event) => {
    if (!press?.rested || event.pointerId !== press.id || state.longPress) return;
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) <= HOLD_TOLERANCE) event.stopPropagation();
    else press.rested = false; // a swipe, the library ends the hold
  });
  on("pointerup", (event) => {
    if (event.pointerId === press?.id) press = null;
  });
  on("pointercancel", (event) => {
    if (event.pointerId !== press?.id) return;
    press = null;
    if (isSynthDragState(state)) return;
    // The browser scrolls. The library ignores this without a drag, the hold would go on
    // and the next touch would drag at once.
    clearTimeout(state.longPressTimeout);
    state.longPress = false;
    const held = parents.get(list)?.config.longPressClass;
    if (held) for (const item of list.children) item.classList.remove(held);
  });
  // The browser's own drag and menu for a long press would end the touch.
  on("dragstart", (event) => {
    if (!press) return;
    event.preventDefault();
    event.stopPropagation();
  });
  on("contextmenu", (event) => {
    if (press && state.longPress) event.preventDefault();
  });
}

export const touchHold: DNDPlugin = (list) => ({
  setup() {
    listeners.get(list)?.abort();
    const controller = new AbortController();
    listeners.set(list, controller);
    guard(list, controller.signal);
  },
  tearDown() {
    listeners.get(list)?.abort();
    listeners.delete(list);
  },
});
