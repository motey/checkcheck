// ── "These labels changed" signal ────────────────────────────────────────────
//
// Raised by the delta pull (utils/localSnapshot.ts) with the ids of the labels a delta
// brought or took away. The shares and invites of a label are not in the delta, so
// useSync re-reads them where they are on screen. The live event `label` is not enough:
// whoever is poked for a card in the same change does not get it.

type Listener = (labelIds: string[]) => void;

const listeners = new Set<Listener>();

export function emitLabelsChanged(labelIds: string[]): void {
  for (const l of listeners) {
    try {
      l(labelIds);
    } catch (err) {
      console.warn("[labelChanges] listener threw", err);
    }
  }
}

/** Subscribe; returns an unsubscribe fn. */
export function onLabelsChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
