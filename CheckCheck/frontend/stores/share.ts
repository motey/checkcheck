import { defineStore } from "pinia";
import { assertOnline } from "@/utils/connectivity";
import { CARD_LEAVE_SYNC_TTL_MS, noteCardLeave } from "@/utils/cardMotion";
import { useUserStore } from "@/stores/user";

// Collaborator (per-user) share management, keyed by checklist id.
//
// Mirrors the backend Phase 3/4/10 endpoints. The card's own `my_permission`
// (P0.1) still gates *whether* the management UI is shown; this store only deals
// in the collaborator list + the share mutations the owner performs.
//
// `openForChecklistId` lets useSync refresh the list live: while the ShareModal
// is mounted it records its checklist id, and a `share_added`/`share_removed`
// SSE event for that id re-reads the list (see refreshIfOpen).
//
// Every call here passes `skipErrorToast: true` (F7): this store fully owns its
// error UX — the ShareModal call sites surface friendly, status-aware messages
// ("You can only share with groups you belong to", "This user already has
// access", …), and the read/search calls deliberately swallow. Without the
// opt-out the global handler in `plugins/api.ts` would stack a generic
// "Error <code>" toast on top of those (it runs before any per-call handler).

export type ShareState = {
  // Collaborator lists keyed by checklist id (owner row excluded — see backend).
  shares: Record<string, ShareReadType[]>;
  // Public (anonymous URL) links keyed by checklist id. Tokens are redacted by
  // the backend on list/update — they only ever exist in a createLink result.
  links: Record<string, PublicLinkReadType[]>;
  // Tokens captured at creation, keyed by link id. The server never returns a
  // token again, so this is purely an in-memory convenience: links created while
  // the app is open stay copyable from the list. Lost on reload (by design — the
  // token is a capability we don't persist).
  linkTokens: Record<string, string>;
  // The checklist id whose ShareModal is currently open, if any.
  openForChecklistId: string | null;
  // The current user's OIDC groups (empty for local users → hide group UI).
  // null = not fetched yet.
  myGroups: string[] | null;
  // The OIDC groups each checklist is shared with, keyed by checklist id. These
  // are first-class, living group shares (see backend group_share_reconcile):
  // members gain/lose access as the group changes.
  groupShares: Record<string, GroupShareReadType[]>;
  // Limits and internal-domain hints for mailing a public link (E6). Null until
  // the public-link block asks for them; never snapshotted, since this is an
  // online-only surface.
  publicLinkEmailOptions: PublicLinkEmailOptionsType | null;
};

export const useShareStore = defineStore("share", {
  state: () =>
    ({
      shares: {},
      links: {},
      linkTokens: {},
      openForChecklistId: null,
      myGroups: null,
      groupShares: {},
      publicLinkEmailOptions: null,
    } as ShareState),
  getters: {
    // The cached collaborator list for a checklist (empty until listShares runs).
    sharesFor: (state) => {
      return (checkListId: string): ShareReadType[] => state.shares[checkListId] ?? [];
    },
    // The cached public-link list for a checklist (empty until listLinks runs).
    linksFor: (state) => {
      return (checkListId: string): PublicLinkReadType[] => state.links[checkListId] ?? [];
    },
    // The token captured for a link at creation (this session only), or null.
    tokenFor: (state) => {
      return (linkId: string): string | null => state.linkTokens[linkId] ?? null;
    },
    // The cached group-share list for a checklist (empty until listGroupShares runs).
    groupSharesFor: (state) => {
      return (checkListId: string): GroupShareReadType[] =>
        state.groupShares[checkListId] ?? [];
    },
  },
  actions: {
    async listShares(checkListId: string): Promise<ShareReadType[]> {
      const { $checkapi } = useNuxtApp();
      let res: ShareReadType[];
      try {
        res = await $checkapi("/api/checklist/{checklist_id}/shares", {
          path: { checklist_id: checkListId },
          method: "get",
          skipErrorToast: true,
        });
      } catch (error) {
        console.error("Could not list shares 'GET /checklist/" + checkListId + "/shares'", error);
        throw error;
      }
      this.shares[checkListId] = res;
      return res;
    },

    async upsertShare(
      checkListId: string,
      userId: string,
      permission: SharePermission
    ): Promise<ShareReadType> {
      assertOnline("Sharing isn't available offline.");
      const { $checkapi } = useNuxtApp();
      let res: ShareReadType;
      try {
        res = await $checkapi("/api/checklist/{checklist_id}/shares/{user_id}", {
          path: { checklist_id: checkListId, user_id: userId },
          method: "put",
          body: { permission },
          skipErrorToast: true,
        });
      } catch (error) {
        console.error("Could not upsert share 'PUT .../shares/" + userId + "'", error);
        throw error;
      }
      const list = (this.shares[checkListId] ??= []);
      const idx = list.findIndex((s) => s.user_id === userId);
      if (idx !== -1) list.splice(idx, 1, res);
      else list.push(res);
      return res;
    },

    // Revoke a collaborator. Passing the current user's id is "leave list".
    async revokeShare(checkListId: string, userId: string): Promise<void> {
      assertOnline("Removing access isn't available offline.");
      const { $checkapi } = useNuxtApp();
      try {
        await $checkapi("/api/checklist/{checklist_id}/shares/{user_id}", {
          path: { checklist_id: checkListId, user_id: userId },
          method: "delete",
          skipErrorToast: true,
        });
      } catch (error) {
        console.error("Could not revoke share 'DELETE .../shares/" + userId + "'", error);
        throw error;
      }
      // Revoking one's own share is leaving the card. The sync takes it off the
      // board (the server reports it as gone to this user), so the board can
      // animate it out when that arrives (utils/cardMotion.ts).
      if (userId === useUserStore().myId) noteCardLeave(checkListId, { ttl: CARD_LEAVE_SYNC_TTL_MS });
      const list = this.shares[checkListId];
      if (list) {
        const idx = list.findIndex((s) => s.user_id === userId);
        const viaLabel = list[idx]?.via_label;
        if (viaLabel) {
          // Only the direct share ended, the access through the shared label stays.
          const rest = { permission: viaLabel.permission, status: "accepted" as const };
          list.splice(idx, 1, { ...list[idx]!, ...rest, direct_permission: null, direct_status: null, via_group: null });
        } else if (idx !== -1) list.splice(idx, 1);
      }
    },

    async transferOwnership(
      checkListId: string,
      newOwnerId: string
    ): Promise<TransferOwnershipResultType> {
      assertOnline("Transferring ownership isn't available offline.");
      const { $checkapi } = useNuxtApp();
      try {
        return await $checkapi("/api/checklist/{checklist_id}/transfer-ownership", {
          path: { checklist_id: checkListId },
          method: "post",
          body: { new_owner_id: newOwnerId },
          skipErrorToast: true,
        });
      } catch (error) {
        console.error("Could not transfer ownership 'POST .../transfer-ownership'", error);
        throw error;
      }
    },

    // User search for the "Add people" picker. Caller debounces; we just enforce
    // the 2-char minimum the backend expects (returns [] below it).
    async searchUsers(q: string, limit = 10): Promise<UserSearchResult[]> {
      if (q.trim().length < 2) return [];
      const { $checkapi } = useNuxtApp();
      try {
        return await $checkapi("/api/user/search", {
          method: "get",
          query: { q, limit },
          skipErrorToast: true,
        });
      } catch (error) {
        console.error("Could not search users 'GET /api/user/search'", error);
        return [];
      }
    },

    async listMyGroups(): Promise<string[]> {
      if (this.myGroups !== null) return this.myGroups;
      const { $checkapi } = useNuxtApp();
      try {
        this.myGroups = await $checkapi("/api/user/me/groups", {
          method: "get",
          skipErrorToast: true,
        });
      } catch (error) {
        console.error("Could not list groups 'GET /api/user/me/groups'", error);
        this.myGroups = [];
      }
      return this.myGroups ?? [];
    },

    // The groups a checklist is shared with (owner-only; 403 otherwise).
    async listGroupShares(checkListId: string): Promise<GroupShareReadType[]> {
      const { $checkapi } = useNuxtApp();
      let res: GroupShareReadType[];
      try {
        res = await $checkapi("/api/checklist/{checklist_id}/shares/group", {
          path: { checklist_id: checkListId },
          method: "get",
          skipErrorToast: true,
        });
      } catch (error) {
        console.error("Could not list group shares 'GET .../shares/group'", error);
        throw error;
      }
      this.groupShares[checkListId] = res;
      return res;
    },

    // Share with (or re-level) an OIDC group. Living: current members are granted
    // now, future joiners on their next login. Re-reads the group + collaborator
    // lists so the modal reflects the change immediately.
    async upsertGroupShare(
      checkListId: string,
      group: string,
      permission: SharePermission
    ): Promise<GroupShareResult> {
      assertOnline("Sharing isn't available offline.");
      const { $checkapi } = useNuxtApp();
      let res: GroupShareResult;
      try {
        res = await $checkapi("/api/checklist/{checklist_id}/shares/group/{group}", {
          path: { checklist_id: checkListId, group },
          method: "put",
          body: { permission },
          skipErrorToast: true,
        });
      } catch (error) {
        console.error("Could not share with group 'PUT .../shares/group/" + group + "'", error);
        throw error;
      }
      await Promise.all([
        this.listGroupShares(checkListId).catch(() => {}),
        this.listShares(checkListId).catch(() => {}),
      ]);
      return res;
    },

    // Stop sharing with a group. Members who only had access via the group lose
    // it; explicit individual shares are kept (handled server-side).
    async revokeGroupShare(checkListId: string, group: string): Promise<void> {
      assertOnline("Removing access isn't available offline.");
      const { $checkapi } = useNuxtApp();
      try {
        await $checkapi("/api/checklist/{checklist_id}/shares/group/{group}", {
          path: { checklist_id: checkListId, group },
          method: "delete",
          skipErrorToast: true,
        });
      } catch (error) {
        console.error("Could not revoke group share 'DELETE .../shares/group/" + group + "'", error);
        throw error;
      }
      const list = this.groupShares[checkListId];
      if (list) {
        const idx = list.findIndex((g) => g.group === group);
        if (idx !== -1) list.splice(idx, 1);
      }
      // Members may have been removed — refresh the collaborator list too.
      await this.listShares(checkListId).catch(() => {});
    },

    // ── Public (anonymous URL) links — owner-only, F3 ───────────────────────
    // Tokens are redacted everywhere except the createLink result below. There
    // is no way to recover a token after creation; the owner must delete and
    // recreate a link to get a fresh URL.

    async listLinks(checkListId: string): Promise<PublicLinkReadType[]> {
      const { $checkapi } = useNuxtApp();
      let res: PublicLinkReadType[];
      try {
        res = await $checkapi("/api/checklist/{checklist_id}/public-links", {
          path: { checklist_id: checkListId },
          method: "get",
          skipErrorToast: true,
        });
      } catch (error) {
        console.error("Could not list public links 'GET .../public-links'", error);
        throw error;
      }
      this.links[checkListId] = res;
      return res;
    },

    // Create a link. The returned token is the ONE chance to capture the URL —
    // the caller must surface it immediately. We cache the link (without the
    // token) so the list reflects it right away.
    async createLink(
      checkListId: string,
      body: PublicLinkCreateReq
    ): Promise<PublicLinkCreateRes> {
      assertOnline("Creating a public link isn't available offline.");
      const { $checkapi } = useNuxtApp();
      let res: PublicLinkCreateRes;
      try {
        res = await $checkapi("/api/checklist/{checklist_id}/public-links", {
          path: { checklist_id: checkListId },
          method: "post",
          body,
          skipErrorToast: true,
        });
      } catch (error) {
        console.error("Could not create public link 'POST .../public-links'", error);
        throw error;
      }
      const { token, ...redacted } = res;
      const list = (this.links[checkListId] ??= []);
      list.unshift(redacted);
      // Retain the token in memory so the new link stays copyable from the list
      // (the server won't ever hand it back). Lost on reload — by design.
      this.linkTokens[res.id] = token;
      return res;
    },

    async updateLink(
      checkListId: string,
      linkId: string,
      patch: PublicLinkUpdateReq
    ): Promise<PublicLinkReadType> {
      assertOnline("Updating a public link isn't available offline.");
      const { $checkapi } = useNuxtApp();
      let res: PublicLinkReadType;
      try {
        res = await $checkapi("/api/checklist/{checklist_id}/public-links/{link_id}", {
          path: { checklist_id: checkListId, link_id: linkId },
          method: "patch",
          body: patch,
          skipErrorToast: true,
        });
      } catch (error) {
        console.error("Could not update public link 'PATCH .../public-links/" + linkId + "'", error);
        throw error;
      }
      const list = (this.links[checkListId] ??= []);
      const idx = list.findIndex((l) => l.id === linkId);
      if (idx !== -1) list.splice(idx, 1, res);
      else list.push(res);
      return res;
    },

    async deleteLink(checkListId: string, linkId: string): Promise<void> {
      assertOnline("Deleting a public link isn't available offline.");
      const { $checkapi } = useNuxtApp();
      try {
        await $checkapi("/api/checklist/{checklist_id}/public-links/{link_id}", {
          path: { checklist_id: checkListId, link_id: linkId },
          method: "delete",
          skipErrorToast: true,
        });
      } catch (error) {
        console.error("Could not delete public link 'DELETE .../public-links/" + linkId + "'", error);
        throw error;
      }
      const list = this.links[checkListId];
      if (list) {
        const idx = list.findIndex((l) => l.id === linkId);
        if (idx !== -1) list.splice(idx, 1);
      }
      delete this.linkTokens[linkId];
    },

    // ── Mailing a public link (chunk E6) ────────────────────────────────────

    // The instance's limits plus the operator's own email domains, fetched once
    // per session. Authenticated (unlike /public-config) because the domain list
    // is the operator's information about their organisation, so it cannot be
    // hydrated from the public-config snapshot.
    async fetchPublicLinkEmailOptions(): Promise<PublicLinkEmailOptionsType | null> {
      if (this.publicLinkEmailOptions) return this.publicLinkEmailOptions;
      const { $checkapi } = useNuxtApp();
      try {
        this.publicLinkEmailOptions = await $checkapi(
          "/api/sharing/public-link-email-options",
          { method: "get", skipErrorToast: true }
        );
      } catch (error) {
        // A read the UI can do without: with no options the field simply shows
        // no hint and leaves the length cap to the server.
        console.error("Could not fetch 'GET /api/sharing/public-link-email-options'", error);
      }
      return this.publicLinkEmailOptions;
    },

    // Mail an existing link to an address. Online-only, like the rest of sharing:
    // there is nothing sensible to queue offline, and the send is not idempotent,
    // so a replayed outbox op would mail the same person twice.
    //
    // The response deliberately carries no address, and neither does anything
    // logged here: the server refuses to repeat it, and a console line would
    // undo that on the one machine that has it.
    async sendPublicLinkEmail(
      checkListId: string,
      body: PublicLinkEmailReq
    ): Promise<PublicLinkEmailResultType> {
      assertOnline("Sending a link isn't available offline.");
      const { $checkapi } = useNuxtApp();
      try {
        return await $checkapi("/api/checklist/{checklist_id}/public-share/email", {
          path: { checklist_id: checkListId },
          method: "post",
          body,
          skipErrorToast: true,
        });
      } catch (error) {
        console.error("Could not send a public link 'POST .../public-share/email'");
        throw error;
      }
    },

    // ── ShareModal open-state plumbing (for live SSE refresh) ───────────────
    setOpen(checkListId: string | null) {
      this.openForChecklistId = checkListId;
    },

    // Called from useSync on share_added/share_removed: if the modal is open for
    // this checklist, re-read its collaborator list. Guarded to owners — the
    // GET /shares endpoint is owner-only (403 otherwise, e.g. just after the
    // current user transferred ownership away).
    refreshIfOpen(checkListId: string) {
      if (this.openForChecklistId !== checkListId) return;
      const card = useCheckListsStore().get(checkListId);
      if (card?.my_permission !== "owner") return;
      this.listShares(checkListId).catch(() => {});
    },
  },
});
