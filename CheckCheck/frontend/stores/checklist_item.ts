import { randomUuid } from "@/utils/uuid";
import { defineStore } from "pinia";
import type { Pinia } from "pinia";
import { isLocalFirstEnabled } from "@/utils/localFirst";
import { useOutbox } from "@/composables/useOutbox";
import {
  itemCreateOp,
  itemDeleteOp,
  itemPositionOp,
  itemStateOp,
  itemUpdateOp,
  itemsCheckAllOp,
  itemsDeleteCheckedOp,
  itemsDeleteSectionOp,
  itemsRemoveDuplicatesOp,
  itemsSetCheckedOp,
  itemsSetKindOp,
  itemsSetPositionsOp,
  itemsSortByNameOp,
  itemsUncheckAllOp,
  nextItemIndex,
} from "@/utils/outboxOps";
import { duplicateItemIdsToRemove, sortItemsByName } from "@/utils/itemBulk";
import {
  countItems,
  headingAt,
  isHeading,
  itemGroup,
  planDrop,
  planOrphans,
  planSetKind,
  sectionCounts,
  sectionItems,
  type ItemKind,
  type ItemLevel,
  type PositionWrite,
  type SectionCounts,
} from "@/utils/itemTree";
import { isOnline } from "@/utils/connectivity";

/**
 * Deterministic item order: by fractional `position.index`, then `id` as the
 * tiebreak (WI-9). Two items can share an index after concurrent offline
 * reorders converge on the same midpoint, or transiently mid-drag; ordering by
 * id then keeps the list stable across clients instead of flapping.
 */
function compareByPositionThenId(a: CheckListItemType, b: CheckListItemType): number {
  return a.position.index - b.position.index || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * Recovery for a rejected preview batch (`GET /api/item` 4xx): at least one of
 * the ids we asked about is gone or no longer ours. Reconcile the board against
 * server truth once so those cards disappear instead of lingering half-rendered.
 *
 * Guarded against pile-up: a board mid-load issues several preview batches, and
 * one revoked card can reject all of them. `localSnapshot` is imported lazily
 * because it imports this store back (a static import would close the cycle).
 */
let previewReconcileInFlight = false;
async function reconcileAfterPreviewRejection(): Promise<void> {
  if (previewReconcileInFlight) return;
  previewReconcileInFlight = true;
  try {
    if (isLocalFirstEnabled()) {
      const { applyDelta } = await import("@/utils/localSnapshot");
      await applyDelta(useNuxtApp().$pinia as Pinia);
    } else {
      await useCheckListsStore().resync();
    }
  } catch (error) {
    console.warn("Board reconcile after a rejected preview batch failed", error);
  } finally {
    previewReconcileInFlight = false;
  }
}

export type CheckListItemState = {
  checkListsItems: { [key: string]: CheckListItemType[] };
  checklistWasFullLoadedOnce: { [key: string]: boolean };
  total_backend_count_per_checklist: { [key: string]: number };
  total_backend_count_unchecked_per_checklist: { [key: string]: number };
  total_backend_count_checked_per_checklist: { [key: string]: number };
  /**
   * Per card and heading id: the items of the section that are NOT loaded (board
   * preview). Added to the loaded ones this gives the real counts, and every local
   * change to a loaded item is reflected without extra bookkeeping.
   */
  unloaded_section_counts: { [key: string]: Record<string, SectionCounts> };
};

export const useCheckListsItemStore = defineStore("checkListitem", {
  state: () =>
    ({
      checkListsItems: {},
      checklistWasFullLoadedOnce: {},
      total_backend_count_per_checklist: {},
      total_backend_count_unchecked_per_checklist: {},
      total_backend_count_checked_per_checklist: {},
      unloaded_section_counts: {},
    } as CheckListItemState),
  getters: {
    getCheckListItems: (state) => {
      return (checkListId: string, checked: boolean | null = null, limit: number | null = null) => {
        if (limit === 0) return [];
        const items = state.checkListsItems[checkListId] || [];
        const filtered = checked !== null ? items.filter((item) => item.state.checked === checked) : items;
        return limit !== null ? filtered.slice(0, limit) : filtered;
      };
    },
    /** Item counts per heading id, over all items of the card, loaded or not. */
    getSectionCounts:
      (state) =>
      (checkListId: string): Record<string, SectionCounts> => {
        const counts = sectionCounts(state.checkListsItems[checkListId] ?? []);
        if (state.checklistWasFullLoadedOnce[checkListId]) return counts;
        for (const [id, rest] of Object.entries(state.unloaded_section_counts[checkListId] ?? {})) {
          const loaded = counts[id];
          if (loaded) counts[id] = { total: loaded.total + rest.total, checked: loaded.checked + rest.checked };
        }
        return counts;
      },
    /** Items, checked or not. Headings never count. */
    getItemCount:
      (state) =>
      (checkListId: string, checked: boolean | null = null) => {
        if (checkListId in state.checklistWasFullLoadedOnce && state.checklistWasFullLoadedOnce[checkListId]) {
          return (
            state.checkListsItems[checkListId]?.filter((item) => {
              if (isHeading(item)) return false;
              if (checked === null) return true;
              return item.state.checked === checked;
            }).length ?? 0
          );
        }
        if (checked === true) return state.total_backend_count_checked_per_checklist[checkListId] ?? 0;
        if (checked === false) return state.total_backend_count_unchecked_per_checklist[checkListId] ?? 0;
        return state.total_backend_count_per_checklist[checkListId] ?? 0;
      },
  },

  actions: {
    /**
     * Persist a drag: `newOrder` is what the list shows after the drop. The rules
     * (an item takes its subitems along, a heading its section) are in
     * utils/itemTree.ts.
     *
     * Returns false when a section cannot be moved because only a part of the card is
     * available: the unknown items would be left behind in another section.
     */
    async reorderChecklistItems(checkListId: string, newOrder: CheckListItemType[], movedItem: CheckListItemType, level?: ItemLevel): Promise<boolean> {
      if (isHeading(movedItem) && !(await this.ensureAllItemsLoaded(checkListId))) return false;
      const items = this.checkListsItems[checkListId] ?? [];
      await this.applyPositions(checkListId, planDrop(items, newOrder.map((i) => i.id), movedItem.id, level));
      return true;
    },
    /**
     * Apply position writes planned by utils/itemTree.ts: a single one as a plain
     * position PATCH, several as one bulk op.
     */
    async applyPositions(checkListId: string, writes: PositionWrite[]) {
      if (!writes.length) return;
      if (writes.length === 1) {
        const { id, ...pos } = writes[0]!;
        await this.updatePosition(checkListId, id, pos as CheckListItemPositionUpdateType);
        return;
      }
      if (isLocalFirstEnabled()) return this._localSetPositions(checkListId, writes);
      await this._legacyBulk(checkListId, "/api/checklist/{checklist_id}/items/set-positions", { items: writes });
    },
    /**
     * Tick or untick an item together with its subitems. A plain state write when
     * there is nothing below it. When only a part of the card is loaded (board
     * preview), the server is asked to include subitems we may not know about.
     */
    async setChecked(checkListId: string, itemId: string, checked: boolean) {
      const items = this.checkListsItems[checkListId] ?? [];
      const ids = itemGroup(items, itemId).map((i) => i.id);
      const complete =
        this.checklistWasFullLoadedOnce[checkListId] ||
        countItems(items).total >= (this.total_backend_count_per_checklist[checkListId] ?? 0);
      if (ids.length <= 1 && complete) {
        await this.updateState(checkListId, itemId, { checked } as CheckListItemStateUpdateType);
        return;
      }
      if (isLocalFirstEnabled()) return this._localSetChecked(checkListId, ids, checked);
      await this._legacyBulk(checkListId, "/api/checklist/{checklist_id}/items/set-checked", {
        item_ids: ids,
        checked,
      });
    },
    /**
     * Turn an item into a heading or back, optionally with a new text. The levels of
     * the items below it follow (planSetKind), on the server as well.
     */
    async setKind(checkListId: string, itemId: string, kind: ItemKind, text?: string) {
      if (isLocalFirstEnabled()) return this._localSetKind(checkListId, itemId, kind, text);
      await this._legacyBulk(checkListId, "/api/checklist/{checklist_id}/items/set-kind", {
        item_id: itemId,
        kind,
        ...(text === undefined ? {} : { text }),
      });
    },
    /** Delete a heading together with all items of its section, checked or not. */
    async deleteSection(checkListId: string, sectionId: string) {
      if (isLocalFirstEnabled()) return this._localDeleteSection(checkListId, sectionId);
      await this._legacyBulk(checkListId, "/api/checklist/{checklist_id}/items/delete-section", {
        section_id: sectionId,
      });
    },
    /** Fold or unfold a section, for everybody on the card. */
    async setCollapsed(checkListId: string, headingId: string, collapsed: boolean) {
      await this.update(checkListId, headingId, { collapsed } as CheckListItemUpdateType);
    },
    /**
     * Create an item. One that lands in a collapsed section unfolds it, or it would be
     * invisible while the user types.
     */
    async create(checkListId: string, checklistitem?: CheckListItemCreateType) {
      if (!checkListId) throw new Error("Checklistid empty");
      if (checklistitem?.kind !== "heading") {
        const heading = headingAt(this.checkListsItems[checkListId] ?? [], checklistitem?.position?.index ?? undefined);
        if (heading?.collapsed) await this.setCollapsed(checkListId, heading.id, false);
      }
      if (isLocalFirstEnabled()) return this._localCreate(checkListId, checklistitem);
      const { $checkapi } = useNuxtApp();
      let resChecklistItem: CheckListItemType;
      try {
        resChecklistItem = await $checkapi("/api/checklist/{checklist_id}/item", {
          method: "post",
          path: { checklist_id: checkListId },
          body: checklistitem ?? {},
        });
      } catch (error) {
        console.error("Could not create checklist item 'POST /checklist/" + checkListId + "/item'", error);
        throw error;
      }
      this._insertNewAtCorrectIndex(this.checkListsItems[checkListId]!, resChecklistItem);
      return resChecklistItem;
    },
    /**
     * Append several items in the given order ("Add items from text"). Each is a
     * normal create, so local-first it is one optimistic row plus one outbox op
     * per item (offline capable, idempotent by client id), and each lands one
     * step past the current last index, i.e. where a new item normally goes.
     */
    async createMany(checkListId: string, entries: ReadonlyArray<{ text: string; checked: boolean; kind?: ItemKind }>) {
      const created: CheckListItemType[] = [];
      for (const entry of entries) {
        created.push(
          await this.create(checkListId, {
            text: entry.text,
            kind: entry.kind ?? "item",
            state: { checked: entry.checked },
          } as CheckListItemCreateType)
        );
      }
      return created;
    },
    async update(checkListId: string, checklistidItemId: string, checklistitem: CheckListItemUpdateType) {
      if (!checklistitem || !checklistidItemId || !checkListId) return;
      if (isLocalFirstEnabled()) return this._localUpdate(checkListId, checklistidItemId, checklistitem);
      const { $checkapi } = useNuxtApp();
      let resChecklistItem: CheckListItemType;
      try {
        resChecklistItem = await $checkapi("/api/checklist/{checklist_id}/item/{checklist_item_id}", {
          path: { checklist_id: checkListId, checklist_item_id: checklistidItemId },
          method: "patch",
          body: checklistitem,
        });
      } catch (error) {
        console.error("Could not update checklist item 'PATCH /checklist/" + checkListId + "/item/" + checklistidItemId + "'", error);
        throw error;
      }
      const index = this.checkListsItems[checkListId]!.findIndex((item) => item.id == resChecklistItem.id);
      if (index !== -1) {
        this.checkListsItems[checkListId]!.splice(index, 1, resChecklistItem);
      } else {
        this._insertNewAtCorrectIndex(this.checkListsItems[checkListId]!, resChecklistItem);
      }
      return resChecklistItem;
    },
    async refresh(checkListId: string, checklistidItemId: string) {
      if (!checkListId) return;
      const { $checkapi } = useNuxtApp();
      let resChecklistItem: CheckListItemType;
      try {
        resChecklistItem = await $checkapi("/api/checklist/{checklist_id}/item/{checklist_item_id}", {
          path: { checklist_id: checkListId, checklist_item_id: checklistidItemId },
          method: "get",
        });
      } catch (error) {
        console.error("Could not refresh checklist item 'GET /checklist/" + checkListId + "/item/" + checklistidItemId + "'", error);
        throw error;
      }
      const index = this.checkListsItems[checkListId]!.findIndex((item) => item.id == resChecklistItem.id);
      if (index !== -1) {
        this.checkListsItems[checkListId]!.splice(index, 1, resChecklistItem);
      } else {
        this._insertNewAtCorrectIndex(this.checkListsItems[checkListId]!, resChecklistItem);
      }
      return resChecklistItem;
    },
    async delete(checkListId: string, checklistidItemId: string) {
      if (!checkListId) throw new Error("checkListId empty");
      if (isLocalFirstEnabled()) return this._localDelete(checkListId, checklistidItemId);
      const { $checkapi } = useNuxtApp();
      try {
        await $checkapi("/api/checklist/{checklist_id}/item/{checklist_item_id}", {
          path: { checklist_id: checkListId, checklist_item_id: checklistidItemId },
          method: "delete",
        });
      } catch (error) {
        console.error("Could not delete checklist item 'DELETE /checklist/" + checkListId + "/item/" + checklistidItemId + "'", error);
        throw error;
      }
      this._removeLocally(checkListId, new Set([checklistidItemId]));
    },
    async refreshAllCheckListItems(checkListId: string) {
      if (!checkListId) throw new Error("Checklistid empty");
      const { $checkapi } = useNuxtApp();
      let checkListItems: CheckListItemsPageType;
      try {
        checkListItems = await $checkapi("/api/checklist/{checklist_id}/item", {
          path: { checklist_id: checkListId },
          method: "get",
          query: { limit: 999999 },
        });
      } catch (error) {
        console.error("Could not get checklist items 'GET /checklist/" + checkListId + "/item'", error);
        throw error;
      }
      // Replace with the authoritative server list. Items removed server-side
      // are gone; new items are added; existing items have fresh data.
      this.checkListsItems[checkListId] = checkListItems.items;
      this._sort(checkListId);
      this.checklistWasFullLoadedOnce[checkListId] = true;
      return checkListItems.items;
    },
    dropChecklistItems(checkListId: string) {
      // Forget everything cached for a checklist (e.g. it was deleted server-side).
      delete this.checkListsItems[checkListId];
      delete this.checklistWasFullLoadedOnce[checkListId];
      delete this.total_backend_count_per_checklist[checkListId];
      delete this.total_backend_count_unchecked_per_checklist[checkListId];
      delete this.total_backend_count_checked_per_checklist[checkListId];
      delete this.unloaded_section_counts[checkListId];
    },
    async fetchMultipleChecklistsItemsPreview(
      checklist_ids: string[] = [],
      checked: boolean | null = null,
      force: boolean = false
    ) {
      const { $checkapi } = useNuxtApp();
      const appConfig = useAppConfig();
      let resChecklistPage: CheckListItemsPreviewType;
      try {
        resChecklistPage = await $checkapi("/api/item", {
          method: "get",
          query: { checklist_ids: checklist_ids, limit_per_checklist: appConfig.previewItemCount * 2 },
          // This batch asks for previews of cards the board *believes* it can
          // see. In a shared app that belief goes stale as a normal event: a
          // collaborator deletes a card, an owner revokes a share. The user must
          // not get a raw "Error 4xx / GET /api/item failed" toast for it; we
          // own the recovery below.
          skipErrorToast: true,
        });
      } catch (error) {
        const status = (error as { status?: number; response?: { status?: number } })?.status
          ?? (error as { response?: { status?: number } })?.response?.status;
        if (status !== undefined && status >= 400 && status < 500) {
          // We asked about at least one card we no longer have access to (or that
          // no longer exists). Reconcile against server truth once, which drops
          // those cards from the board; the delta pull re-requests previews for
          // whatever survives. Best-effort: this is already the error path.
          console.warn("Preview batch rejected: reconciling board via delta pull", error);
          void reconcileAfterPreviewRejection();
          return;
        }
        console.error("Could not fetch checklist item previews 'GET /item'", error);
        throw error;
      }
      for (const checkListId of Object.keys(resChecklistPage)) {
        if (force || !(checkListId in this.checkListsItems) || this.checkListsItems[checkListId]!.length == 0) {
          this.checkListsItems[checkListId] = resChecklistPage[checkListId]!.items as CheckListItemType[];
        }
        const loaded = sectionCounts(this.checkListsItems[checkListId]!);
        this.unloaded_section_counts[checkListId] = Object.fromEntries(
          Object.entries(resChecklistPage[checkListId]!.sections ?? {}).map(([id, section]) => [
            id,
            {
              total: Math.max(0, section.item_count - (loaded[id]?.total ?? 0)),
              checked: Math.max(0, section.item_checked_count - (loaded[id]?.checked ?? 0)),
            },
          ])
        );
        this.total_backend_count_per_checklist[checkListId] = resChecklistPage[checkListId]!.item_count;
        this.total_backend_count_unchecked_per_checklist[checkListId] = resChecklistPage[checkListId]!.item_unchecked_count;
        this.total_backend_count_checked_per_checklist[checkListId] = resChecklistPage[checkListId]!.item_checked_count;
        if (!(checkListId in this.checklistWasFullLoadedOnce)) {
          this.checklistWasFullLoadedOnce[checkListId] = false;
        }
      }
      // The server leaves a card out of this map when it has no items (and when
      // the caller lost access to it, which the delta feed reports on its own).
      // Record "no items" for those, so the card's count is known rather than
      // missing: a note-only card is laid out as one (issue #22) only once its
      // count is known. A fully loaded list keeps its own array as the truth.
      for (const checkListId of checklist_ids) {
        if (checkListId in resChecklistPage) continue;
        if (this.checklistWasFullLoadedOnce[checkListId]) continue;
        if (force || !(checkListId in this.checkListsItems)) {
          this.checkListsItems[checkListId] = [];
        }
        this.total_backend_count_per_checklist[checkListId] = 0;
        this.total_backend_count_unchecked_per_checklist[checkListId] = 0;
        this.total_backend_count_checked_per_checklist[checkListId] = 0;
        delete this.unloaded_section_counts[checkListId];
        this.checklistWasFullLoadedOnce[checkListId] = false;
      }
      this._sortAll();
    },
    async updatePosition(
      checkListId: string,
      checklistidItemId: string,
      pos: CheckListItemPositionUpdateType
    ): Promise<CheckListItemPositionType> {
      if (isLocalFirstEnabled()) return this._localUpdatePosition(checkListId, checklistidItemId, pos);
      const { $checkapi } = useNuxtApp();
      try {
        const resPos = await $checkapi("/api/checklist/{checklist_id}/item/{checklist_item_id}/position", {
          path: { checklist_id: checkListId, checklist_item_id: checklistidItemId },
          method: "patch",
          body: pos,
        });
        const index = this.checkListsItems[checkListId]!.findIndex((item) => item.id == checklistidItemId);
        if (index !== -1) this.checkListsItems[checkListId]![index]!.position = resPos;
        await this._sort(checkListId);
        return resPos;
      } catch (error) {
        console.error("Could not update item position 'PATCH /checklist/" + checkListId + "/item/" + checklistidItemId + "/position'", error);
        throw error;
      }
    },
    async updateState(checkListId: string, checklistidItemId: string, state: CheckListItemStateUpdateType) {
      if (isLocalFirstEnabled()) return this._localUpdateState(checkListId, checklistidItemId, state);
      const { $checkapi } = useNuxtApp();
      try {
        const resState = await $checkapi("/api/checklist/{checklist_id}/item/{checklist_item_id}/state", {
          path: { checklist_id: checkListId, checklist_item_id: checklistidItemId },
          method: "patch",
          body: state,
        });
        const index = this.checkListsItems[checkListId]!.findIndex((item) => item.id == checklistidItemId);
        if (index !== -1) this.checkListsItems[checkListId]![index]!.state = resState;
        if (resState.checked) {
          this.total_backend_count_checked_per_checklist[checkListId]!++;
          this.total_backend_count_unchecked_per_checklist[checkListId]!--;
        } else {
          this.total_backend_count_checked_per_checklist[checkListId]!--;
          this.total_backend_count_unchecked_per_checklist[checkListId]!++;
        }
        return resState;
      } catch (error) {
        console.error("Could not update item state 'PATCH /checklist/" + checkListId + "/item/" + checklistidItemId + "/state'", error);
        throw error;
      }
    },
    /**
     * Bulk "uncheck all items" of the card, or of one section. Local-first
     * (offline-safe) — one outbox op, reconciled by the delta pull's
     * preview-count refresh. Legacy path hits the endpoint then re-reads the
     * authoritative counts/items.
     */
    async uncheckAllItems(checkListId: string, sectionId?: string) {
      if (!checkListId) throw new Error("checkListId empty");
      if (isLocalFirstEnabled()) return this._localSetAllChecked(checkListId, false, sectionId);
      const { $checkapi } = useNuxtApp();
      try {
        await $checkapi("/api/checklist/{checklist_id}/items/uncheck-all", {
          method: "post",
          path: { checklist_id: checkListId },
          ...(sectionId ? { body: { section_id: sectionId } } : {}),
        });
      } catch (error) {
        console.error("Could not uncheck all items 'POST /checklist/" + checkListId + "/items/uncheck-all'", error);
        throw error;
      }
      await this.fetchMultipleChecklistsItemsPreview([checkListId], null, true);
    },
    /**
     * Bulk "delete checked items" of the card, or of one section.
     * Local-first (offline-safe) — one outbox op, reconciled by the delta pull.
     * Legacy path hits the endpoint then re-reads the authoritative counts/items.
     */
    async deleteCheckedItems(checkListId: string, sectionId?: string) {
      if (!checkListId) throw new Error("checkListId empty");
      if (isLocalFirstEnabled()) return this._localDeleteChecked(checkListId, sectionId);
      const { $checkapi } = useNuxtApp();
      try {
        await $checkapi("/api/checklist/{checklist_id}/items/delete-checked", {
          method: "post",
          path: { checklist_id: checkListId },
          ...(sectionId ? { body: { section_id: sectionId } } : {}),
        });
      } catch (error) {
        console.error("Could not delete checked items 'POST /checklist/" + checkListId + "/items/delete-checked'", error);
        throw error;
      }
      await this.fetchMultipleChecklistsItemsPreview([checkListId], null, true);
    },
    /** Bulk "check all items": the counterpart of `uncheckAllItems`. */
    async checkAllItems(checkListId: string, sectionId?: string) {
      if (!checkListId) throw new Error("checkListId empty");
      if (isLocalFirstEnabled()) return this._localSetAllChecked(checkListId, true, sectionId);
      await this._legacyBulk(
        checkListId,
        "/api/checklist/{checklist_id}/items/check-all",
        sectionId ? { section_id: sectionId } : undefined
      );
    },
    /**
     * Bulk "sort items by name": the server rewrites every position A to Z (one
     * outbox op); locally the loaded items get the same `rank + 1` indices.
     */
    async sortItemsByName(checkListId: string) {
      if (!checkListId) throw new Error("checkListId empty");
      if (isLocalFirstEnabled()) return this._localSortByName(checkListId);
      await this._legacyBulk(checkListId, "/api/checklist/{checklist_id}/items/sort-by-name");
    },
    /**
     * Bulk "remove duplicates" (rule in utils/itemBulk.ts). Returns how many items
     * were removed locally, which is exact when the card is fully loaded.
     */
    async removeDuplicateItems(checkListId: string): Promise<number> {
      if (!checkListId) throw new Error("checkListId empty");
      if (isLocalFirstEnabled()) return this._localRemoveDuplicates(checkListId);
      const res = await this._legacyBulk(checkListId, "/api/checklist/{checklist_id}/items/remove-duplicates");
      return res.affected;
    },
    /**
     * Make sure every item of the card is in the store, for actions that need the
     * whole list (copy as text, the duplicate count). Returns false when only a
     * partial (preview) list is available: offline, or the card has undrained
     * ops, in which case a full refetch could clobber the optimistic state.
     */
    async ensureAllItemsLoaded(checkListId: string): Promise<boolean> {
      if (this.checklistWasFullLoadedOnce[checkListId]) return true;
      if (isLocalFirstEnabled() && (!isOnline() || useOutbox().pendingCardIds.value.has(checkListId))) {
        return false;
      }
      try {
        await this.refreshAllCheckListItems(checkListId);
        return true;
      } catch {
        return false;
      }
    },
    /** Legacy (flag-off) bulk endpoint call, then re-read the card from the server. */
    async _legacyBulk(checkListId: string, path: string, body?: Record<string, unknown>): Promise<{ affected: number }> {
      const { $checkapi } = useNuxtApp();
      let res: { affected: number };
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        res = await ($checkapi as any)(path, { method: "post", path: { checklist_id: checkListId }, body });
      } catch (error) {
        console.error("Bulk item operation failed 'POST " + path + "' for " + checkListId, error);
        throw error;
      }
      if (this.checklistWasFullLoadedOnce[checkListId]) await this.refreshAllCheckListItems(checkListId);
      else await this.fetchMultipleChecklistsItemsPreview([checkListId], null, true);
      return res;
    },
    async refreshState(checkListId: string, checklistidItemId: string) {
      const { $checkapi } = useNuxtApp();
      try {
        const resState = await $checkapi("/api/checklist/{checklist_id}/item/{checklist_item_id}/state", {
          path: { checklist_id: checkListId, checklist_item_id: checklistidItemId },
          method: "get",
        });
        const index = this.checkListsItems[checkListId]!.findIndex((item) => item.id == checklistidItemId);
        if (index !== -1) this.checkListsItems[checkListId]![index]!.state = resState;
        return resState;
      } catch (error) {
        console.error("Could not refresh item state 'GET /checklist/" + checkListId + "/item/" + checklistidItemId + "/state'", error);
        throw error;
      }
    },
    async _sort(checkListId: string) {
      this.checkListsItems[checkListId]!.sort(compareByPositionThenId);
    },
    async _sortAll() {
      for (const checkListId of Object.keys(this.checkListsItems)) {
        this._sort(checkListId);
      }
    },
    // ── Local-first optimistic paths (WI-8) ───────────────────────────────
    //
    // Flag-on, the four item-content actions mutate the store immediately and
    // enqueue the REST call to the WI-7 outbox instead of awaiting `$checkapi`.
    // Every op carries the client-generated item id, so replay is idempotent
    // (protocol §8) and WI-10's delta pull upserts by the same id with no
    // duplicate. Reconciliation with server truth is still the legacy SSE
    // refetch until WI-10.

    /**
     * Shift the cached count maps by the given deltas. Kept consistent offline
     * so the sidebar badges are right when `checklistWasFullLoadedOnce` is false
     * (when true, `getItemCount` reads the array and these are moot but harmless).
     */
    _adjustCounts(checkListId: string, dTotal: number, dChecked: number, dUnchecked: number) {
      this.total_backend_count_per_checklist[checkListId] =
        (this.total_backend_count_per_checklist[checkListId] ?? 0) + dTotal;
      this.total_backend_count_checked_per_checklist[checkListId] =
        (this.total_backend_count_checked_per_checklist[checkListId] ?? 0) + dChecked;
      this.total_backend_count_unchecked_per_checklist[checkListId] =
        (this.total_backend_count_unchecked_per_checklist[checkListId] ?? 0) + dUnchecked;
    },
    _localCreate(checkListId: string, checklistitem?: CheckListItemCreateType): CheckListItemType {
      const list = this.checkListsItems[checkListId] ?? (this.checkListsItems[checkListId] = []);
      // Client-generated id (or a caller-supplied one) — the create op's `id`, so
      // the eventual server row and delta upsert share it with no duplicate.
      const id = checklistitem?.id ?? randomUuid();
      const now = new Date().toISOString();
      // The server assigns `position.index` online; offline we append past the
      // largest existing index (WI-8 decision — full reorder is WI-9). A caller
      // that passed an explicit index (e.g. "add item after") keeps it.
      const index = checklistitem?.position?.index ?? nextItemIndex(list);
      const indentation = checklistitem?.position?.indentation ?? 0;
      const kind = checklistitem?.kind ?? "item";
      const collapsed = checklistitem?.collapsed ?? false;
      const counts = kind === "heading" ? 0 : 1;
      const checked = counts > 0 && (checklistitem?.state?.checked ?? false);
      const text = checklistitem?.text ?? "";
      const row: CheckListItemType = {
        id,
        checklist_id: checkListId,
        text,
        kind,
        collapsed,
        updated_at: now,
        position: { index, indentation, updated_at: now },
        state: { checked, updated_at: now },
      };
      this._insertNewAtCorrectIndex(list, row);
      this._adjustCounts(checkListId, counts, checked ? 1 : 0, checked ? 0 : counts);
      useOutbox().enqueue(
        itemCreateOp(checkListId, id, {
          text,
          ...(kind === "heading" ? { kind, collapsed } : {}),
          position: { index, indentation },
          state: { checked },
        })
      );
      return row;
    },
    _localUpdate(
      checkListId: string,
      checklistidItemId: string,
      checklistitem: CheckListItemUpdateType
    ): CheckListItemType | undefined {
      const list = this.checkListsItems[checkListId];
      const index = list?.findIndex((item) => item.id == checklistidItemId) ?? -1;
      let row: CheckListItemType | undefined;
      if (list && index !== -1) {
        const now = new Date().toISOString();
        row = { ...list[index]!, ...checklistitem, updated_at: now };
        list.splice(index, 1, row);
      }
      useOutbox().enqueue(itemUpdateOp(checkListId, checklistidItemId, { ...checklistitem }));
      return row;
    },
    _localDelete(checkListId: string, checklistidItemId: string) {
      const list = this.checkListsItems[checkListId] ?? [];
      const removed = list.find((item) => item.id == checklistidItemId);
      if (removed) {
        // The server outdents the subitems of a deleted item itself, but it never
        // sees this delete if the item's own create is still queued (below).
        // applyPositions is synchronous local-first.
        void this.applyPositions(checkListId, planOrphans(list, new Set([checklistidItemId])));
        this._removeLocally(checkListId, new Set([checklistidItemId]));
        if (!isHeading(removed)) {
          this._adjustCounts(checkListId, -1, removed.state.checked ? -1 : 0, removed.state.checked ? 0 : -1);
        }
      }
      // A delete whose create is still queued cancels out in the outbox (WI-7
      // coalesce rule 2), so an item created-then-deleted offline never hits the
      // server.
      useOutbox().enqueue(itemDeleteOp(checkListId, checklistidItemId));
    },
    _localUpdateState(
      checkListId: string,
      checklistidItemId: string,
      state: CheckListItemStateUpdateType
    ): CheckListItemStateType {
      const now = new Date().toISOString();
      const newState: CheckListItemStateType = { checked: state.checked, updated_at: now };
      const list = this.checkListsItems[checkListId];
      const index = list?.findIndex((item) => item.id == checklistidItemId) ?? -1;
      if (list && index !== -1) {
        const wasChecked = list[index]!.state.checked;
        list[index]!.state = newState;
        // Only shift counters on a real flip (an idempotent re-check must not drift).
        if (state.checked !== wasChecked) {
          if (state.checked) this._adjustCounts(checkListId, 0, 1, -1);
          else this._adjustCounts(checkListId, 0, -1, 1);
        }
      }
      useOutbox().enqueue(itemStateOp(checkListId, checklistidItemId, { checked: state.checked }));
      return newState;
    },
    /**
     * Optimistic "check all" / "uncheck all": flip every loaded item and set the
     * count maps directly (all in the target state, total unchanged), then
     * enqueue the single bulk op. For a preview card only the loaded slice is
     * flipped, but the count maps are set from the authoritative total; the
     * delta pull + `schedulePreviewCountsRefresh` converges the rest to server
     * truth. With `sectionId` the same for the items of one section.
     */
    _localSetAllChecked(checkListId: string, checked: boolean, sectionId?: string) {
      const all = this.checkListsItems[checkListId] ?? [];
      const before = sectionId ? this.getSectionCounts(checkListId)[sectionId] : undefined;
      const list = sectionId ? sectionItems(all, sectionId) : all.filter((it) => !isHeading(it));
      const now = new Date().toISOString();
      for (const it of list) {
        if (it.state.checked !== checked) it.state = { ...it.state, checked, updated_at: now };
      }
      for (const [id, rest] of Object.entries(this.unloaded_section_counts[checkListId] ?? {})) {
        if (!sectionId || id === sectionId) rest.checked = checked ? rest.total : 0;
      }
      if (sectionId) {
        const flipped = before ? (checked ? before.total - before.checked : before.checked) : 0;
        this._adjustCounts(checkListId, 0, checked ? flipped : -flipped, checked ? -flipped : flipped);
      } else {
        const total = this.total_backend_count_per_checklist[checkListId] ?? list.length;
        this.total_backend_count_checked_per_checklist[checkListId] = checked ? total : 0;
        this.total_backend_count_unchecked_per_checklist[checkListId] = checked ? 0 : total;
      }
      const build = checked ? itemsCheckAllOp : itemsUncheckAllOp;
      useOutbox().enqueue(build(checkListId, sectionId, list.map((it) => it.id)));
    },
    /**
     * Optimistic "sort by name": give the loaded items the server's `rank + 1`
     * indices (exact on a fully loaded card, so a later offline drag computes the
     * same neighbours the server sees), re-sort, enqueue the single bulk op.
     */
    _localSortByName(checkListId: string) {
      const list = this.checkListsItems[checkListId] ?? [];
      const now = new Date().toISOString();
      sortItemsByName(list).forEach(({ item, level }, rank) => {
        if (item.position.index === rank + 1 && item.position.indentation === level) return;
        item.position = { ...item.position, index: rank + 1, indentation: level, updated_at: now };
      });
      if (this.checkListsItems[checkListId]) this._sort(checkListId);
      useOutbox().enqueue(itemsSortByNameOp(checkListId));
    },
    /**
     * Optimistic "remove duplicates": drop the duplicates among the loaded items
     * (same rule as the server), adjust the count maps, enqueue the single bulk
     * op. Returns the number removed locally.
     */
    _localRemoveDuplicates(checkListId: string): number {
      const list = this.checkListsItems[checkListId] ?? [];
      const remove = new Set(duplicateItemIdsToRemove(list));
      let removedChecked = 0;
      for (const it of list) if (remove.has(it.id) && it.state.checked) removedChecked++;
      if (remove.size) {
        this._removeLocally(checkListId, remove);
        this._adjustCounts(checkListId, -remove.size, -removedChecked, -(remove.size - removedChecked));
      }
      useOutbox().enqueue(itemsRemoveDuplicatesOp(checkListId));
      return remove.size;
    },
    /**
     * Optimistic "delete checked": drop every checked item from the loaded slice
     * and adjust the count maps (total shrinks by the checked count, checked→0),
     * then enqueue the single bulk op. Preview cards reconcile via the delta pull.
     * With `sectionId` the same for one section.
     */
    _localDeleteChecked(checkListId: string, sectionId?: string) {
      const all = this.checkListsItems[checkListId] ?? [];
      const list = sectionId ? sectionItems(all, sectionId) : all;
      const checked = sectionId
        ? this.getSectionCounts(checkListId)[sectionId]?.checked ?? 0
        : this.total_backend_count_checked_per_checklist[checkListId] ?? 0;
      this._removeLocally(checkListId, new Set(list.filter((it) => it.state.checked).map((it) => it.id)));
      for (const [id, rest] of Object.entries(this.unloaded_section_counts[checkListId] ?? {})) {
        if (sectionId && id !== sectionId) continue;
        rest.total -= rest.checked;
        rest.checked = 0;
      }
      if (sectionId) {
        this._adjustCounts(checkListId, -checked, -checked, 0);
        useOutbox().enqueue(itemsDeleteCheckedOp(checkListId, sectionId));
        return;
      }
      const total = this.total_backend_count_per_checklist[checkListId] ?? 0;
      this.total_backend_count_per_checklist[checkListId] = Math.max(0, total - checked);
      this.total_backend_count_checked_per_checklist[checkListId] = 0;
      // unchecked count is unchanged.
      useOutbox().enqueue(itemsDeleteCheckedOp(checkListId));
    },
    /** Optimistic "delete section": one outbox op for the heading and its items. */
    _localDeleteSection(checkListId: string, sectionId: string) {
      const counts = this.getSectionCounts(checkListId)[sectionId];
      if (counts) {
        const ids = sectionItems(this.checkListsItems[checkListId] ?? [], sectionId).map((it) => it.id);
        this._removeLocally(checkListId, new Set([sectionId, ...ids]));
        this._adjustCounts(checkListId, -counts.total, -counts.checked, counts.checked - counts.total);
      }
      useOutbox().enqueue(itemsDeleteSectionOp(checkListId, sectionId));
    },
    /** Optimistic conversion (see `setKind`): one outbox op. */
    _localSetKind(checkListId: string, itemId: string, kind: ItemKind, text?: string) {
      const list = this.checkListsItems[checkListId] ?? [];
      const item = list.find((it) => it.id === itemId);
      if (item && isHeading(item) !== (kind === "heading")) {
        const writes = planSetKind(list, itemId, kind);
        const now = new Date().toISOString();
        for (const it of list) {
          if (writes.some((w) => w.id === it.id)) it.position = { ...it.position, indentation: 0, updated_at: now };
        }
        if (kind === "heading") {
          this._adjustCounts(checkListId, -1, item.state.checked ? -1 : 0, item.state.checked ? 0 : -1);
        } else {
          this._adjustCounts(checkListId, 1, 0, 1);
        }
        item.kind = kind;
        item.collapsed = false;
        item.state = { ...item.state, checked: false, updated_at: now };
        // The server changes the items below itself, but it never sees the conversion
        // if the item is deleted while its own create is still queued.
        const below = writes.filter((w) => w.id !== itemId);
        if (below.length && useOutbox().queuedCreateIds("item").has(itemId)) {
          useOutbox().enqueue(itemsSetPositionsOp(checkListId, below));
        }
      }
      if (item && text !== undefined) item.text = text;
      useOutbox().enqueue(itemsSetKindOp(checkListId, itemId, kind, text));
    },
    /**
     * Optimistic position write (index and/or indentation). Mutates the cached
     * row, re-sorts, and enqueues a plain position PATCH — the endpoint stores the
     * given `index` verbatim, so the client-computed fractional key survives the
     * round-trip. Only the fields actually supplied are sent (so a pure reorder
     * doesn't overwrite indentation and vice-versa).
     */
    _localUpdatePosition(
      checkListId: string,
      checklistidItemId: string,
      pos: CheckListItemPositionUpdateType
    ): CheckListItemPositionType {
      const now = new Date().toISOString();
      const list = this.checkListsItems[checkListId];
      const idx = list?.findIndex((item) => item.id == checklistidItemId) ?? -1;
      let resultPos: CheckListItemPositionType;
      if (list && idx !== -1) {
        const cur = list[idx]!.position;
        resultPos = {
          ...cur,
          ...(pos.index != null ? { index: pos.index } : {}),
          ...(pos.indentation != null ? { indentation: pos.indentation } : {}),
          updated_at: now,
        };
        list[idx]!.position = resultPos;
        this._sort(checkListId);
      } else {
        resultPos = {
          index: pos.index ?? 0,
          indentation: pos.indentation ?? 0,
          updated_at: now,
        } as CheckListItemPositionType;
      }
      const body: { index?: number; indentation?: number } = {};
      if (pos.index != null) body.index = pos.index;
      if (pos.indentation != null) body.indentation = pos.indentation;
      useOutbox().enqueue(itemPositionOp(checkListId, checklistidItemId, body));
      return resultPos;
    },
    /** Optimistic bulk position write (see `applyPositions`): one outbox op. */
    _localSetPositions(checkListId: string, writes: PositionWrite[]) {
      const now = new Date().toISOString();
      const byId = new Map(writes.map((w) => [w.id, w]));
      for (const it of this.checkListsItems[checkListId] ?? []) {
        const write = byId.get(it.id);
        if (!write) continue;
        const { id: _id, ...pos } = write;
        it.position = { ...it.position, ...pos, updated_at: now };
      }
      if (this.checkListsItems[checkListId]) this._sort(checkListId);
      useOutbox().enqueue(itemsSetPositionsOp(checkListId, writes));
    },
    /** Optimistic tick/untick of several items (see `setChecked`): one outbox op. */
    _localSetChecked(checkListId: string, itemIds: string[], checked: boolean) {
      const now = new Date().toISOString();
      const ids = new Set(itemIds);
      let flipped = 0;
      for (const it of this.checkListsItems[checkListId] ?? []) {
        if (!ids.has(it.id) || isHeading(it) || it.state.checked === checked) continue;
        it.state = { ...it.state, checked, updated_at: now };
        flipped++;
      }
      this._adjustCounts(checkListId, 0, checked ? flipped : -flipped, checked ? -flipped : flipped);
      useOutbox().enqueue(itemsSetCheckedOp(checkListId, itemIds, checked));
    },
    /**
     * Drop items from the loaded list; the subitems they leave behind become normal
     * items, exactly as the server does it on every kind of delete.
     */
    _removeLocally(checkListId: string, ids: ReadonlySet<string>) {
      const list = this.checkListsItems[checkListId] ?? [];
      const orphans = new Set(planOrphans(list, ids).map((w) => w.id));
      for (const it of list) if (orphans.has(it.id)) it.position = { ...it.position, indentation: 0 };
      this.checkListsItems[checkListId] = list.filter((it) => !ids.has(it.id));
    },
    async _insertNewAtCorrectIndex(checkListItemList: CheckListItemType[], checklistitem: CheckListItemType) {
      if (checkListItemList.findIndex((item) => item.id == checklistitem.id) !== -1) {
        throw new Error("Item is already in list. Cannot insert as new.");
      }
      let low = 0,
        high = checkListItemList.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (checkListItemList[mid]!.position.index < checklistitem.position.index) {
          low = mid + 1;
        } else {
          high = mid;
        }
      }
      checkListItemList.splice(low, 0, checklistitem);
    },
  },
});
