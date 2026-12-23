import { defineStore } from "pinia";
import { isLocalFirstEnabled } from "@/utils/localFirst";
import { useOutbox } from "@/composables/useOutbox";
import { checklistLabelAddOp, checklistLabelRemoveOp } from "@/utils/outboxOps";
import { assertOnline } from "@/utils/connectivity";
import { compareLabels } from "@/utils/labelRules";

// The user's labels: own ones and ones others share with the user (`my_permission`,
// `is_shared`, `owner_name`), in one order. What may be done with a shared label on a
// card is in utils/labelRules.ts; its shares and invites are in stores/labelShare.ts and
// stores/invite.ts.

/** Show the label on the card, or refresh its chip. A new chip on the card of somebody
 *  else is private (see `isPrivateChip`). */
function putChip(card: CheckListType, label: LabelType): void {
  const index = card.labels.findIndex((l) => l.id == label.id);
  if (index !== -1) {
    card.labels.splice(index, 1, label);
    return;
  }
  card.labels.push(label);
  if (card.my_permission !== "owner") card.private_label_ids?.push(label.id);
}

function takeChip(card: CheckListType, labelId: string): void {
  const index = card.labels.findIndex((l) => l.id == labelId);
  if (index !== -1) card.labels.splice(index, 1);
  const privateIndex = card.private_label_ids?.indexOf(labelId) ?? -1;
  if (privateIndex !== -1) card.private_label_ids.splice(privateIndex, 1);
}

export type CheckListLabelState = {
  labels: LabelType[];
};

export const useCheckListsLabelStore = defineStore("checkListLabelStore", {
  state: () =>
    ({
      labels: [],
    } as CheckListLabelState),
  getters: {
    getLabel: (state) => {
      return (labelId: string) => state.labels.find((label) => label.id == labelId);
    },
  },
  actions: {
    async fetchLabels() {
      const { $checkapi } = useNuxtApp();
      try {
        this.labels = await $checkapi("/api/label", { method: "get" });
      } catch (error) {
        console.error("Could not fetch labels 'GET /api/label'", error);
      }
      await this._sort();
    },
    async getChecklistLabels(checkListId: string, refresh: boolean = true) {
      const checkListStore = useCheckListsStore();
      const checklist = await checkListStore.fetch(checkListId);
      if (refresh) {
        const { $checkapi } = useNuxtApp();
        await this.fetchLabels();
        const labels = await $checkapi("/api/checklist/{checklist_id}/label", {
          method: "get",
          path: { checklist_id: checkListId },
        });
        checklist.labels = labels;
      }
      return checklist.labels;
    },
    async addCheckListLabel(checkListId: string, labelId: string) {
      if (isLocalFirstEnabled()) return this._localAddCheckListLabel(checkListId, labelId);
      const { $checkapi } = useNuxtApp();
      const checkListStore = useCheckListsStore();
      const checklist = await checkListStore.fetch(checkListId);
      try {
        const fresh_label = await $checkapi("/api/checklist/{checklist_id}/label/{label_id}", {
          method: "put",
          path: { checklist_id: checkListId, label_id: labelId },
        });
        putChip(checklist, fresh_label);
      } catch (error) {
        console.error("Could not add label to checklist", error);
        throw error;
      }
      this._sort();
    },
    async removeCheckListLabel(checkListId: string, labelId: string) {
      if (isLocalFirstEnabled()) return this._localRemoveCheckListLabel(checkListId, labelId);
      const { $checkapi } = useNuxtApp();
      const checkListStore = useCheckListsStore();
      const checklist = await checkListStore.fetch(checkListId);
      try {
        await $checkapi("/api/checklist/{checklist_id}/label/{label_id}", {
          method: "delete",
          path: { checklist_id: checkListId, label_id: labelId },
        });
        takeChip(checklist, labelId);
      } catch (error) {
        console.error("Could not remove label from checklist", error);
        throw error;
      }
    },
    async createLabel(label: LabelCreateType) {
      // Label CRUD stays online-only (WI-12): a create/rename/delete/reorder is
      // never queued in the outbox, so offline we refuse up-front rather than
      // silently no-op. The label editor UI disables its affordances and shows
      // an offline hint; this is the belt-and-suspenders backstop.
      assertOnline("Creating a label isn't available offline.");
      const { $checkapi } = useNuxtApp();
      try {
        const fresh_label = await $checkapi("/api/label", { method: "post", body: label });
        this.labels.push(fresh_label);
        this._sort();
        return fresh_label;
      } catch (error) {
        console.error("Could not create label 'POST /api/label'", error);
        throw error;
      }
    },
    async updateLabel(labelId: string, label: LabelUpdateType) {
      assertOnline("Editing a label isn't available offline.");
      const { $checkapi } = useNuxtApp();
      try {
        const fresh_label = await $checkapi("/api/label/{label_id}", {
          method: "patch",
          path: { label_id: labelId },
          body: label,
        });
        const index = this.labels.findIndex((l) => l.id == labelId);
        if (index !== -1) this.labels.splice(index, 1, fresh_label);
        this._sort();
      } catch (error) {
        console.error("Could not update label 'PATCH /api/label/" + labelId + "'", error);
        throw error;
      }
    },
    async deleteLabel(labelId: string) {
      assertOnline("Deleting a label isn't available offline.");
      const { $checkapi } = useNuxtApp();
      try {
        await $checkapi("/api/label/{label_id}", { method: "delete", path: { label_id: labelId } });
        const index = this.labels.findIndex((label) => label.id === labelId);
        if (index !== -1) this.labels.splice(index, 1);
      } catch (error) {
        console.error("Could not delete label 'DELETE /api/label/" + labelId + "'", error);
        throw error;
      }
    },
    /** Own and shared labels together; the server keeps the order per user. */
    async sortLabels(orderedLabelIds: string[]) {
      // `orderedLabelIds` is the desired display order (top -> bottom). Labels
      // are displayed by descending sort_order (see _sort), while the backend
      // assigns ascending sort_order (10, 20, …) to the ids in the order it is
      // given. Reverse so the top-most label ends up with the highest
      // sort_order and the persisted order matches the visual order.
      assertOnline("Reordering labels isn't available offline.");
      const { $checkapi } = useNuxtApp();
      try {
        const fresh_labels = await $checkapi("/api/label/sort", {
          method: "put",
          body: [...orderedLabelIds].reverse(),
        });
        this.labels = fresh_labels;
        this._sort();
      } catch (error) {
        console.error("Could not sort labels 'PUT /api/label/sort'", error);
        throw error;
      }
    },
    // ── Local-first optimistic paths (WI-9) ───────────────────────────────
    //
    // Attaching/detaching a label to a card is a membership toggle on the card's
    // labels array, enqueued as a checklist⇄label association op (PUT/DELETE).
    // The op's entity is the (checklist, label) pair, so an attach-then-detach of
    // the same pair cancels in the outbox (WI-7 coalesce rule 2). Label CRUD
    // (create/update/delete/sort) stays online (WI-12). The server can refuse either
    // for a shared label; composables/useSyncNotices.ts then puts the card right.
    _localAddCheckListLabel(checkListId: string, labelId: string) {
      const checklist = useCheckListsStore().get(checkListId);
      const label = this.getLabel(labelId);
      if (checklist && label) putChip(checklist, label);
      useOutbox().enqueue(checklistLabelAddOp(checkListId, labelId));
    },
    _localRemoveCheckListLabel(checkListId: string, labelId: string) {
      const checklist = useCheckListsStore().get(checkListId);
      if (checklist) takeChip(checklist, labelId);
      useOutbox().enqueue(checklistLabelRemoveOp(checkListId, labelId));
    },
    async _sort() {
      this.labels.sort(compareLabels);
    },
  },
});
