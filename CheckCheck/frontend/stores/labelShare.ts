import { defineStore } from "pinia";
import { assertOnline } from "@/utils/connectivity";
import { useCheckListsLabelStore } from "@/stores/label";
import { useUserStore } from "@/stores/user";

// Who a label is shared with, keyed by label id: the twin of stores/share.ts for labels
// (issue #50). Online-only, nothing here goes to the outbox. The user search and the
// user's own groups come from stores/share.ts; invites are in stores/invite.ts.
//
// What a change means for the board (gained or lost cards, `is_shared` of the label)
// arrives through the delta feed. Every call passes `skipErrorToast`: the caller shows
// the message.

export type LabelShareState = {
  // Recipients, without the owner and without ended shares.
  shares: Record<string, LabelShareReadType[]>;
  groupShares: Record<string, GroupShareReadType[]>;
  // The label whose share dialog is open, if any (live refresh, see refreshIfOpen).
  openForLabelId: string | null;
};

/** Log a failed call and pass the error on. */
async function logged<T>(what: string, call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    console.error(`Could not ${what}`, error);
    throw error;
  }
}

export const useLabelShareStore = defineStore("labelShare", {
  state: () =>
    ({
      shares: {},
      groupShares: {},
      openForLabelId: null,
    } as LabelShareState),
  getters: {
    sharesFor: (state) => {
      return (labelId: string): LabelShareReadType[] => state.shares[labelId] ?? [];
    },
    groupSharesFor: (state) => {
      return (labelId: string): GroupShareReadType[] => state.groupShares[labelId] ?? [];
    },
  },
  actions: {
    // The lists are for the owner of the label only (403 otherwise).
    async listShares(labelId: string): Promise<LabelShareReadType[]> {
      const { $checkapi } = useNuxtApp();
      const res = await logged(
        "list the shares of a label",
        $checkapi("/api/label/{label_id}/shares", {
          path: { label_id: labelId },
          method: "get",
          skipErrorToast: true,
        })
      );
      this.shares[labelId] = res;
      return res;
    },

    async listGroupShares(labelId: string): Promise<GroupShareReadType[]> {
      const { $checkapi } = useNuxtApp();
      const res = await logged(
        "list the group shares of a label",
        $checkapi("/api/label/{label_id}/shares/group", {
          path: { label_id: labelId },
          method: "get",
          skipErrorToast: true,
        })
      );
      this.groupShares[labelId] = res;
      return res;
    },

    /** Share with a user, or change the level. */
    async upsertShare(labelId: string, userId: string, permission: SharePermission): Promise<LabelShareReadType> {
      assertOnline("Sharing isn't available offline.");
      const { $checkapi } = useNuxtApp();
      const res = await logged(
        "share a label",
        $checkapi("/api/label/{label_id}/shares/{user_id}", {
          path: { label_id: labelId, user_id: userId },
          method: "put",
          body: { permission },
          skipErrorToast: true,
        })
      );
      const list = (this.shares[labelId] ??= []);
      const idx = list.findIndex((s) => s.user_id === userId);
      if (idx !== -1) list.splice(idx, 1, res);
      else list.push(res);
      return res;
    },

    async revokeShare(labelId: string, userId: string): Promise<void> {
      assertOnline("Removing access isn't available offline.");
      const { $checkapi } = useNuxtApp();
      await logged(
        "end the share of a label",
        $checkapi("/api/label/{label_id}/shares/{user_id}", {
          path: { label_id: labelId, user_id: userId },
          method: "delete",
          skipErrorToast: true,
        })
      );
      const list = this.shares[labelId];
      if (list) this.shares[labelId] = list.filter((s) => s.user_id !== userId);
    },

    /** Leave a label somebody else shares. The sync takes the label and its cards away. */
    async leave(labelId: string): Promise<void> {
      assertOnline("Leaving a label isn't available offline.");
      const myId = useUserStore().myId;
      if (!myId) throw new Error("The current user is not loaded yet");
      await this.revokeShare(labelId, myId);
    },

    /** Share with a group, or change the level. Members come and go with the group. */
    async upsertGroupShare(labelId: string, group: string, permission: SharePermission): Promise<GroupShareResult> {
      assertOnline("Sharing isn't available offline.");
      const { $checkapi } = useNuxtApp();
      const res = await logged(
        "share a label with a group",
        $checkapi("/api/label/{label_id}/shares/group/{group}", {
          path: { label_id: labelId, group },
          method: "put",
          body: { permission },
          skipErrorToast: true,
        })
      );
      await this._reload(labelId);
      return res;
    },

    /** Stop sharing with a group. Individual shares stay. */
    async revokeGroupShare(labelId: string, group: string): Promise<void> {
      assertOnline("Removing access isn't available offline.");
      const { $checkapi } = useNuxtApp();
      await logged(
        "end the group share of a label",
        $checkapi("/api/label/{label_id}/shares/group/{group}", {
          path: { label_id: labelId, group },
          method: "delete",
          skipErrorToast: true,
        })
      );
      const list = this.groupShares[labelId];
      if (list) this.groupShares[labelId] = list.filter((g) => g.group !== group);
      await this._reload(labelId);
    },

    /** Read both lists again. A failure keeps what is shown. */
    async _reload(labelId: string): Promise<void> {
      await Promise.all([
        this.listShares(labelId).catch(() => {}),
        this.listGroupShares(labelId).catch(() => {}),
      ]);
    },

    setOpen(labelId: string | null) {
      this.openForLabelId = labelId;
    },

    /** Called from useSync when a label or its shares changed. */
    refreshIfOpen(labelId: string) {
      if (this.openForLabelId !== labelId) return;
      if (useCheckListsLabelStore().getLabel(labelId)?.my_permission !== "owner") return;
      void this._reload(labelId);
    },
  },
});
