import type { Pinia } from "pinia";
import { countItems } from "@/utils/itemTree";
import { watchDebounced } from "@vueuse/core";
import { useCheckListsStore } from "@/stores/checklist";
import { useCheckListsItemStore } from "@/stores/checklist_item";
import { useCheckListsLabelStore } from "@/stores/label";
import { useReminderStore } from "@/stores/reminder";
import { useUserStore } from "@/stores/user";
import { usePublicConfigStore } from "@/stores/publicConfig";
import {
  readSnapshots,
  writeSnapshots,
  readCursor,
  writeCursor,
  dropSnapshot,
  readSnapshotOwner,
  writeSnapshotOwner,
} from "@/utils/snapshotDb";
import { mergeAllItems, mergeDelta, type DeltaTarget, type ItemCountMaps } from "@/utils/deltaApply";
import { clearOwnWrites, combineGuards, defaultEditGuard } from "@/utils/editGuard";
import { emitSyncNotice } from "@/utils/syncNotices";
import { beginSync, endSync } from "@/utils/syncStatus";
import { compareLabels } from "@/utils/labelRules";
import { emitLabelsChanged } from "@/utils/labelChanges";
import { httpStatusOf } from "@/utils/outbox";
import { useOutbox } from "@/composables/useOutbox";
import { clearPreviewCache } from "@/utils/previewCache";
import { unsubscribePushLocally } from "@/utils/pushLifecycle";

// ── Store snapshot registry (WI-6) ───────────────────────────────────────────
//
// The five stores WI-6 snapshots. `share` / `invite` / `notification` / `color`
// are deliberately NOT here — they stay online-only (WI-12). Each spec `pick`s
// the slice of $state worth persisting: enough to render the board offline, but
// not transient view state (search results/params are re-derived on demand).
//
// `pick` output is round-tripped through JSON before it hits IndexedDB (see
// `serialize` below): the values are plain API DTOs, so this strips Vue reactive
// proxies (which don't survive IndexedDB's structured clone) and gives a clean
// snapshot.

type PersistSpec = {
  id: string;
  use: (pinia?: Pinia) => { $patch: (partial: any) => void; $state: any };
  pick: (state: any) => Record<string, unknown>;
};

const SPECS: PersistSpec[] = [
  {
    id: "checkList",
    use: useCheckListsStore as any,
    // Board render state only — NOT the server-side filtered view (search /
    // shared / archive), which is re-fetched when a filter is active.
    pick: (s) => ({
      checkLists: s.checkLists,
      total_backend_count: s.total_backend_count,
      counts: s.counts,
    }),
  },
  {
    id: "checkListitem",
    use: useCheckListsItemStore as any,
    pick: (s) => ({
      checkListsItems: s.checkListsItems,
      checklistWasFullLoadedOnce: s.checklistWasFullLoadedOnce,
      total_backend_count_per_checklist: s.total_backend_count_per_checklist,
      total_backend_count_unchecked_per_checklist: s.total_backend_count_unchecked_per_checklist,
      total_backend_count_checked_per_checklist: s.total_backend_count_checked_per_checklist,
      unloaded_section_counts: s.unloaded_section_counts,
    }),
  },
  {
    id: "checkListLabelStore",
    use: useCheckListsLabelStore as any,
    pick: (s) => ({ labels: s.labels }),
  },
  {
    id: "user",
    use: useUserStore as any,
    // Only the current user; API keys are sensitive and re-fetched on demand.
    pick: (s) => ({ me: s.me }),
  },
  {
    id: "publicConfig",
    use: usePublicConfigStore as any,
    pick: (s) => ({ config: s.config }),
  },
];

const SPEC_BY_ID = new Map(SPECS.map((spec) => [spec.id, spec]));

/** Deep-clone to plain JSON — strips reactivity and anything IndexedDB can't clone. */
function serialize<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

/**
 * Hydrate the snapshotted stores from IndexedDB. Best-effort and disposable: a
 * read failure for one store leaves it empty (the background sync / legacy fetch
 * repopulates it) rather than aborting the whole boot.
 *
 * Must run before the board mounts so the first paint is from cache. The
 * local-first plugin awaits this.
 */
export async function hydrateStores(pinia: Pinia): Promise<void> {
  const { snapshots, cursor } = await readSnapshots(SPECS.map((spec) => spec.id));
  for (const spec of SPECS) {
    try {
      const data = snapshots[spec.id];
      if (data) spec.use(pinia).$patch(data);
    } catch (err) {
      console.warn(`[localFirst] failed to hydrate store "${spec.id}"`, err);
    }
  }
  tabCursor = cursor;
}

/**
 * The cursor of the board in the stores of THIS tab. The stored cursor belongs to the
 * stored board, and all tabs share that: another tab may have pulled changes this one has
 * not seen. Pulling from the stored cursor would skip them here for good. `null` until
 * the stores are hydrated.
 */
let tabCursor: number | null = null;

/** Test-only: forget the cursor of the previous test. */
export function __resetTabCursorForTests(): void {
  tabCursor = null;
}

/** The stores a delta writes to. They are stored along with its cursor. */
const BOARD_STORES = ["checkList", "checkListitem", "checkListLabelStore"];

/**
 * Wire debounced persistence: a Pinia plugin that, for each snapshotted store,
 * watches its persisted slice and writes it to IndexedDB 500 ms after the last
 * change (capped at 2 s so a long stream of edits still lands).
 *
 * Pinia applies a plugin registered via `pinia.use()` to already-created stores
 * too, so this is safe to call before or after the stores are instantiated.
 */
export function registerSnapshotPersistence(pinia: Pinia): void {
  pinia.use(({ store }) => {
    const spec = SPEC_BY_ID.get(store.$id);
    if (!spec) return;
    watchDebounced(
      () => spec.pick(store.$state),
      (slice) => {
        // A tab that is behind must not replace the board a newer one has stored. Its own
        // writes are safe in the outbox, and it stores its board again once it caught up.
        const coveredSeq = BOARD_STORES.includes(store.$id) ? (tabCursor ?? 0) : undefined;
        void writeSnapshots({ [store.$id]: serialize(slice) }, coveredSeq);
      },
      { deep: true, debounce: 500, maxWait: 2000 }
    );
  });
}

// ── Account lifecycle (Chunk A1) ─────────────────────────────────────────────
//
// The local cache (snapshot + cursor + outbox) is keyed to ONE user but lives in
// fixed-name IndexedDB DBs shared by whoever uses this browser. If user B logs in
// after user A without invalidation, B inherits A's board (privacy leak), A's
// cursor (B's own older rows are never delivered and nothing heals it — the
// cursor is *valid*, so no `full_resync`), and A's queued writes drain under B.
//
// The fix: stamp the cache with its owning user id and, at every identity
// resolution (post-login / boot once `me` is known), drop everything on a
// mismatch before any pull or drain runs. Offline you cannot switch users (login
// needs the server), so trusting the stored identity offline is sound — this only
// runs when `me` resolved, i.e. online.

/** Reset the in-memory board stores (used on account switch, before a fresh pull). */
function resetBoardStores(pinia: Pinia): void {
  (useCheckListsStore(pinia) as any).$reset();
  (useCheckListsItemStore(pinia) as any).$reset();
  (useCheckListsLabelStore(pinia) as any).$reset();
  // Reminders are keyed by card but belong to the user who set them (R4), so
  // they are exactly the kind of thing user B must not inherit from user A.
  (useReminderStore(pinia) as any).$reset();
}

/**
 * Reconcile the local cache against the authenticated user (Chunk A1). Call once
 * `me` is known (post-login and on boot), BEFORE the boot delta pull / outbox
 * drain. On a mismatch with the cache's recorded owner, drop the snapshot,
 * cursor, and outbox and clear the (already-hydrated) in-memory board, so the
 * boot pull runs fresh from `since=0` for the new user. Returns whether it
 * switched (dropped the cache).
 */
export async function reconcileAccount(pinia: Pinia, userId: string): Promise<boolean> {
  const owner = await readSnapshotOwner();
  if (owner && owner !== userId) {
    // Someone else logged in on this browser — invalidate everything the previous
    // user left behind before it is read or drained under the new session.
    await dropSnapshot(); // clears snapshot + cursor
    await clearPreviewCache();
    tabCursor = 0; // since=0 pull
    try {
      await useOutbox().clearAll();
    } catch (err) {
      console.warn("[localFirst] failed to clear outbox on account switch", err);
    }
    resetBoardStores(pinia); // drop A's hydrated board from memory
    clearOwnWrites(); // A's sent values must not mask a conflict for B
    // The previous session ended without a clean logout (crash, closed tab,
    // expired cookie), so Navbar's unregister never ran and this browser is
    // still subscribed to push for A (N5, finding 5.2). Only the local half is
    // possible here: the server row is A's and B's cookie cannot delete it, so
    // it dies on its next delivery instead (404/410 → the drain drops it).
    await unsubscribePushLocally().catch(() => {});
    await writeSnapshotOwner(userId);
    return true;
  }
  if (owner !== userId) await writeSnapshotOwner(userId); // first login on this device
  return false;
}

/**
 * Wipe all local-first state (snapshot + cursor + outbox) unconditionally —
 * explicit-logout hygiene (Chunk A1). The page reloads to /login right after, so
 * the in-memory stores are torn down anyway; this just makes sure the next user's
 * boot starts from a clean slate rather than the previous user's cache.
 */
export async function clearLocalState(): Promise<void> {
  await dropSnapshot();
  await clearPreviewCache();
  tabCursor = 0;
  clearOwnWrites();
  try {
    await useOutbox().clearAll();
  } catch (err) {
    console.warn("[localFirst] failed to clear outbox on logout", err);
  }
}

// ── Delta application (WI-10) ────────────────────────────────────────────────
//
// The single read path for server truth once the localFirst flag is on: pull
// GET /api/changes from the cursor of this tab and fold the result into the live
// stores (upsert rows, drop tombstones + revoked cards, persist the new cursor).
// Driven on boot (runBackgroundSync), on the SSE `changes_available` poke, and
// on SSE reconnect (composables/useSync.ts) — replacing the legacy per-entity
// refetch. Application is idempotent (utils/deltaApply), so overlapping triggers
// are harmless; a module-level chain still serialises pulls so concurrent pokes
// don't race the cursor.

/** Serialises overlapping pulls (bursty pokes) — idempotent, but avoids churn. */
let syncChain: Promise<unknown> = Promise.resolve();

/** A delta with nothing in it — the signal to stop walking the cursor (§3). */
function isEmptyDelta(res: ChangesResponseType): boolean {
  return (
    !res.checklists.length &&
    !res.items.length &&
    !res.labels.length &&
    !res.checklist_tombstones.length &&
    !res.item_tombstones.length &&
    !res.label_tombstones.length &&
    !res.removed_checklist_ids.length
  );
}

/** The board of this tab, as it has to be stored along with its cursor. */
function deltaSnapshots(pinia: Pinia): Record<string, unknown> {
  return Object.fromEntries(
    BOARD_STORES.map((id) => {
      const spec = SPEC_BY_ID.get(id)!;
      return [id, serialize(spec.pick(spec.use(pinia)))];
    })
  );
}

/** Live store slices as the deltaApply target (mutating these is reactive). */
function deltaTarget(pinia: Pinia): DeltaTarget {
  const itemStore = useCheckListsItemStore(pinia);
  const counts: ItemCountMaps = {
    total: itemStore.total_backend_count_per_checklist,
    checked: itemStore.total_backend_count_checked_per_checklist,
    unchecked: itemStore.total_backend_count_unchecked_per_checklist,
    fullyLoaded: itemStore.checklistWasFullLoadedOnce,
  };
  return {
    checkLists: useCheckListsStore(pinia).checkLists,
    items: itemStore.checkListsItems,
    labels: useCheckListsLabelStore(pinia).labels,
    itemCounts: counts,
  };
}

// Debounced sidebar-count refresh — the same behaviour as the legacy
// `scheduleCountsRefresh` in useSync, but driven only when a delta actually
// changed something card-level (create/delete/archive/pin/label/revoke), not on
// every poke.
let countsTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleCountsRefresh(pinia: Pinia): void {
  if (countsTimer) clearTimeout(countsTimer);
  countsTimer = setTimeout(() => {
    countsTimer = null;
    void useCheckListsStore(pinia).fetchCounts();
  }, 500);
}

// Debounced per-card preview-count refresh. For a card that is NOT fully loaded
// locally, the cached item list is only a preview window: when a delta ships an
// item we don't hold, we cannot tell "brand new" (count +1) from "existed all
// along outside the window" (count unchanged) — and an item tombstone outside
// the window decrements nothing. mergeDelta's incremental adjustment is an
// immediate best-effort estimate; this refetch replaces it with the server's
// authoritative per-card counts (and backfills the preview list if it was empty).
let previewCountsTimer: ReturnType<typeof setTimeout> | null = null;
const pendingPreviewCountIds = new Set<string>();
function schedulePreviewCountsRefresh(pinia: Pinia, ids: Iterable<string>): void {
  for (const id of ids) pendingPreviewCountIds.add(id);
  if (pendingPreviewCountIds.size === 0) return;
  if (previewCountsTimer) clearTimeout(previewCountsTimer);
  previewCountsTimer = setTimeout(() => {
    previewCountsTimer = null;
    const batch = [...pendingPreviewCountIds];
    pendingPreviewCountIds.clear();
    void useCheckListsItemStore(pinia)
      .fetchMultipleChecklistsItemsPreview(batch)
      .catch(() => {});
  }, 500);
}

/** Drop cards the delta removed (tombstone / revoked access) from the open filtered view too. */
function pruneSearchResults(pinia: Pinia, removed: Set<string>): void {
  const store = useCheckListsStore(pinia);
  if (!store.searchResults || removed.size === 0) return;
  const kept = store.searchResults.filter((c) => !removed.has(c.id));
  if (kept.length !== store.searchResults.length) {
    store.searchTotalCount = Math.max(0, store.searchTotalCount - (store.searchResults.length - kept.length));
    store.searchOffset = Math.max(0, store.searchOffset - (store.searchResults.length - kept.length));
    store.searchResults = kept;
  }
}

/**
 * A `full_resync` response is computed as `since=0` (the caller's entire
 * accessible state, §5/§6): drop the disposable cache and rebuild the stores
 * wholesale from it, then persist the fresh cursor.
 */
async function rebuildFromFull(pinia: Pinia, res: ChangesResponseType): Promise<void> {
  // Reconcile the outbox against the reset server BEFORE rebuilding: queued
  // edits/deletes of rows the reset DB never knew would drain to a silent 404
  // (finding #5). Drop them here and surface one aggregate notice; surviving
  // creates + edits of still-known rows keep draining. `knownIds` is every id the
  // resync carries (cards + images + items + labels) — the rows the reset server accepts.
  const knownIds = new Set<string>();
  for (const cl of res.checklists) {
    knownIds.add(cl.id);
    for (const image of cl.images ?? []) knownIds.add(image.id);
  }
  for (const item of res.items) knownIds.add(item.id);
  for (const label of res.labels) knownIds.add(label.id);
  try {
    const dropped = await useOutbox().reconcileResync(knownIds);
    if (dropped.length > 0) emitSyncNotice({ type: "resync-dropped", count: dropped.length });
  } catch (err) {
    console.warn("[localFirst] outbox resync reconcile failed", err);
  }

  await dropSnapshot();
  const checkListStore = useCheckListsStore(pinia);
  const itemStore = useCheckListsItemStore(pinia);
  const labelStore = useCheckListsLabelStore(pinia);

  // A card created offline whose `create` op is still queued is unknown to the
  // reset server, so it is absent from `res.checklists` — the wholesale rebuild
  // below would drop it from the board until the create drains and the next pull
  // returns it (finding B4). Capture the optimistic row (and its cached items)
  // now, before the overwrite, and re-insert it after: the surviving queued ops
  // keep draining, so the offline card stays visible the whole time.
  const outbox = useOutbox();
  const queuedCreates = outbox.queuedCreateIds("checklist");
  const survivingCards: CheckListType[] = [];
  const survivingItems: Record<string, CheckListItemType[]> = {};
  if (queuedCreates.size > 0) {
    const serverIds = new Set(res.checklists.map((c) => c.id));
    for (const card of checkListStore.checkLists) {
      if (queuedCreates.has(card.id) && !serverIds.has(card.id)) {
        survivingCards.push(card);
        survivingItems[card.id] = itemStore.checkListsItems[card.id] ?? [];
      }
    }
  }

  // A photo that still waits for its upload stays on its card.
  const fieldGuard = outbox.fieldGuard();
  for (const card of res.checklists) {
    const local = checkListStore.checkLists.find((c) => c.id === card.id);
    if (local && fieldGuard.isEditing("checklist", card.id, "images")) card.images = local.images;
  }

  // Group the flat item list by checklist. A since=0 pull ships every live item,
  // so every card is fully loaded.
  const itemsByChecklist: Record<string, CheckListItemType[]> = {};
  for (const cl of res.checklists) itemsByChecklist[cl.id] = [];
  for (const item of res.items) {
    (itemsByChecklist[item.checklist_id] ??= []).push(item);
  }
  const total: Record<string, number> = {};
  const checked: Record<string, number> = {};
  const unchecked: Record<string, number> = {};
  const fullyLoaded: Record<string, boolean> = {};
  for (const [clId, list] of Object.entries(itemsByChecklist)) {
    list.sort((a, b) => a.position.index - b.position.index || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const c = countItems(list);
    total[clId] = c.total;
    checked[clId] = c.checked;
    unchecked[clId] = c.unchecked;
    fullyLoaded[clId] = true;
  }

  checkListStore.checkLists = [...res.checklists].sort(
    (a, b) =>
      Number(b.position?.pinned ?? false) - Number(a.position?.pinned ?? false) ||
      (b.position?.index ?? 0) - (a.position?.index ?? 0)
  );
  checkListStore.total_backend_count = res.checklists.length;
  checkListStore.clearSearch();
  itemStore.checkListsItems = itemsByChecklist;
  itemStore.checklistWasFullLoadedOnce = fullyLoaded;
  itemStore.total_backend_count_per_checklist = total;
  itemStore.total_backend_count_checked_per_checklist = checked;
  itemStore.total_backend_count_unchecked_per_checklist = unchecked;
  labelStore.labels = [...res.labels].sort(compareLabels);

  // Re-insert the offline-created cards the reset server doesn't know yet (B4).
  for (const card of survivingCards) {
    checkListStore.checkLists.push(card);
    const list = survivingItems[card.id] ?? [];
    itemStore.checkListsItems[card.id] = list;
    itemStore.checklistWasFullLoadedOnce[card.id] = true;
    const c = countItems(list);
    itemStore.total_backend_count_per_checklist[card.id] = c.total;
    itemStore.total_backend_count_checked_per_checklist[card.id] = c.checked;
    itemStore.total_backend_count_unchecked_per_checklist[card.id] = c.unchecked;
  }
  if (survivingCards.length > 0) {
    checkListStore.total_backend_count += survivingCards.length;
    await checkListStore._sort();
  }

  tabCursor = res.next_cursor;
  await writeCursor(res.next_cursor, deltaSnapshots(pinia));
  void checkListStore.fetchCounts();
}

/**
 * One cursor-walk: pull from the cursor of this tab and apply until the delta is
 * empty. Returns whether the pull reached the server and converged — `false`
 * means an offline / error attempt (the caller's last-synced clock must not
 * advance). "Already caught up" counts as a successful sync.
 */
async function pullAndApply(pinia: Pinia, opts?: { sinceSeq?: number }): Promise<boolean> {
  const { $checkapi } = useNuxtApp();
  const checkListStore = useCheckListsStore(pinia);
  let since = tabCursor ?? (await readCursor());

  // Poke skip (§9b): the poke carries the server's high-water mark; if it is not
  // ahead of our cursor we are already caught up — no request needed.
  if (opts?.sinceSeq != null && opts.sinceSeq <= since) return true;

  // No server-side pagination today (§3), but walk the cursor to empty so a
  // mid-pull commit (delivered again next pull) still converges. Bounded so a
  // write storm can't spin forever.
  for (let page = 0; page < 20; page++) {
    // Report cached checklist ids so the server can compute revocations (§7) —
    // but never a card whose `create` op is still queued in the outbox: the
    // server doesn't know it yet, so it would come back in
    // `removed_checklist_ids` and we would delete our own optimistic card.
    // Cards with a queued delete count as known: the server ships accessible cards that
    // are missing here, and these are missing on purpose.
    const pendingCreates = useOutbox().queuedCreateIds("checklist");
    const known = [
      ...checkListStore.checkLists.map((c) => c.id).filter((id) => !pendingCreates.has(id)),
      ...useOutbox().queuedDeleteIds("checklist"),
    ].join(",");
    let res: ChangesResponseType;
    try {
      res = (await $checkapi("/api/changes", {
        method: "get",
        query: { since, ...(since > 0 || known ? { known } : {}) },
        // We own the outcome (best-effort background pull) — no generic toast.
        skipErrorToast: true,
      })) as ChangesResponseType;
    } catch (err) {
      // Offline / server error — the cursor stands; retried on the next
      // boot, poke, or reconnect.
      console.warn("[localFirst] delta pull failed", err);
      return false;
    }

    const changedLabelIds = [...res.labels.map((l) => l.id), ...res.label_tombstones];

    if (res.full_resync) {
      await rebuildFromFull(pinia, res);
      if (changedLabelIds.length) emitLabelsChanged(changedLabelIds);
      return true;
    }

    // Guard = focused edits (§4) + undrained outbox ops (WI-11 finding #2), so a
    // delta for another field of a row with a pending local edit doesn't revert it.
    const guard = combineGuards(defaultEditGuard, useOutbox().fieldGuard());
    const summary = mergeDelta(deltaTarget(pinia), res, guard);
    tabCursor = res.next_cursor;
    // Surface concurrent edits (the local value was kept; LWW converges on drain).
    for (const c of summary.conflicts) {
      emitSyncNotice({ type: "conflict", entity: c.kind, id: c.id, field: c.field });
    }
    if (checkListStore.total_backend_count >= 0 && summary.cardCountDelta !== 0) {
      checkListStore.total_backend_count = Math.max(0, checkListStore.total_backend_count + summary.cardCountDelta);
    }
    pruneSearchResults(pinia, summary.removedCheckListIds);
    if (summary.cardLevelChanged) scheduleCountsRefresh(pinia);
    // Preview-only (not fully loaded) cards can't derive exact item counts from
    // a delta — re-read their counts from the server (see the helper above).
    const itemStore = useCheckListsItemStore(pinia);
    const previewTouched = [...summary.touchedItemChecklistIds].filter(
      (clId) => !itemStore.checklistWasFullLoadedOnce[clId]
    );
    if (previewTouched.length) schedulePreviewCountsRefresh(pinia, previewTouched);
    await writeCursor(res.next_cursor, deltaSnapshots(pinia));
    if (changedLabelIds.length) emitLabelsChanged(changedLabelIds);

    // Converged: the delta is empty and the cursor didn't advance past where we
    // started this page.
    if (isEmptyDelta(res)) return true;
    if (res.next_cursor <= since) return true;
    since = res.next_cursor;
  }
  // Ran the page bound without converging (write storm) — still a real,
  // server-reaching pull, so count it as synced; the next trigger catches up.
  return true;
}

/** Cards whose local state is known to be wrong although the server has no change to
 *  report. Read again after the next pull that gets through. */
const cardsToReload = new Set<string>();
/** The same for the items of a card. */
const itemsToReload = new Set<string>();

/** Read the items of a card again after the next pull at which no write of the card is
 *  queued. */
export function markItemsForReload(checkListId: string): void {
  itemsToReload.add(checkListId);
}

export function hasItemsToReload(): boolean {
  return itemsToReload.size > 0;
}

/** @returns false when the items of a card could not be read; tried again with the next pull. */
async function reloadMarkedItems(pinia: Pinia): Promise<boolean> {
  const store = useCheckListsItemStore(pinia);
  // The server does not have a queued write yet, its answer would undo it here. The mark
  // stays, and the pull after the queue is empty takes care of it.
  const hasQueuedWrites = (id: string) => useOutbox().pendingCardIds.value.has(id);
  for (const id of [...itemsToReload]) {
    if (hasQueuedWrites(id)) continue;
    // Not on this device (any more). What is loaded later is fresh.
    if (id in store.checkListsItems) {
      try {
        if (store.checklistWasFullLoadedOnce[id]) {
          const { $checkapi } = useNuxtApp();
          const page: CheckListItemsPageType = await $checkapi("/api/checklist/{checklist_id}/item", {
            method: "get",
            path: { checklist_id: id },
            query: { limit: 999999 },
            skipErrorToast: true,
          });
          if (hasQueuedWrites(id)) continue;
          if (id in store.checkListsItems) {
            const items = mergeAllItems(store.checkListsItems[id]!, page.items, defaultEditGuard);
            store.checkListsItems[id] = items;
            const { total, checked, unchecked } = countItems(items);
            store.total_backend_count_per_checklist[id] = total;
            store.total_backend_count_checked_per_checklist[id] = checked;
            store.total_backend_count_unchecked_per_checklist[id] = unchecked;
          }
        } else {
          await store.fetchMultipleChecklistsItemsPreview([id], null, true);
        }
      } catch (err) {
        // A card that is gone by now leaves with the delta.
        if (![403, 404, 410].includes(httpStatusOf(err) ?? 0)) return false;
      }
    }
    itemsToReload.delete(id);
  }
  return true;
}

/** @returns false when a card could not be read; it is tried again with the next pull. */
async function reloadMarkedCards(pinia: Pinia): Promise<boolean> {
  const store = useCheckListsStore(pinia);
  const listsWith = (id: string) =>
    [store.checkLists, store.searchResults ?? []].filter((l) => l.some((c) => c.id === id));
  for (const id of [...cardsToReload]) {
    if (listsWith(id).length) {
      const { $checkapi } = useNuxtApp();
      let card: CheckListType;
      try {
        card = await $checkapi("/api/checklist/{checklist_id}", {
          method: "get",
          path: { checklist_id: id },
          skipErrorToast: true,
        });
      } catch (err) {
        // A card that is gone by now leaves with the delta.
        if (![403, 404, 410].includes(httpStatusOf(err) ?? 0)) return false;
        cardsToReload.delete(id);
        continue;
      }
      const guard = combineGuards(defaultEditGuard, useOutbox().fieldGuard());
      // Looked up again: the store may have replaced its lists meanwhile.
      for (const checkLists of listsWith(id)) {
        const delta = { checklists: [card] } as ChangesResponseType;
        const { cardLevelChanged } = mergeDelta({ checkLists, items: {}, labels: [] }, delta, guard);
        if (cardLevelChanged) scheduleCountsRefresh(pinia);
      }
    }
    cardsToReload.delete(id);
  }
  return true;
}

/**
 * Catch up and read one card again, for a queued write the server refused: nothing
 * changed there, so no delta would take the optimistic change back. Goes through the
 * same queue as the pulls, so an older answer never overwrites a newer one. Fields with
 * a queued write keep their local value.
 */
export function reloadCard(pinia: Pinia, checkListId: string): Promise<boolean> {
  cardsToReload.add(checkListId);
  return applyDelta(pinia);
}

/**
 * Pull GET /api/changes and apply it into the live stores. The single read path
 * for server truth (WI-10). Serialised so overlapping pokes/reconnects don't
 * race; each call is best-effort (a failed pull leaves the cursor untouched).
 *
 * @param opts.sinceSeq the poke's `server_seq`; skips the pull when the client
 *   is already caught up (§9b).
 * @returns whether the pull actually reached the server. Callers that are
 *   *recovering* (an SSE reconnect, a connectivity flip) act on a false to retry;
 *   a stale board with nothing scheduled to fix it is the failure mode of bug B3.
 */
export function applyDelta(pinia: Pinia, opts?: { sinceSeq?: number }): Promise<boolean> {
  const next = syncChain
    .then(async () => {
      // Drive the global sync-status indicator (WI-14): spinner on for the
      // duration, last-synced clock advances only on a server-reaching pull.
      beginSync();
      let ok = false;
      try {
        ok = (await pullAndApply(pinia, opts)) && (await reloadMarkedCards(pinia)) && (await reloadMarkedItems(pinia));
      } finally {
        endSync(ok);
      }
      return ok;
    })
    .catch((err) => {
      console.warn("[localFirst] applyDelta failed", err);
      return false;
    });
  syncChain = next;
  return next;
}

/**
 * Boot delta pull (called from pages/index.vue after hydration). Now the real
 * apply path (WI-10): advances from the cursor of this tab and folds the delta
 * into the stores. Kept as a named wrapper so the boot call site reads clearly.
 */
export async function runBackgroundSync(pinia: Pinia): Promise<void> {
  await applyDelta(pinia);
}
