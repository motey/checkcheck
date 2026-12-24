<template>
  <!-- Render nothing when there are no pending invites (the common case — invites
       only exist when the server runs in invite mode). Keeps the dropdown clean. -->
  <div
    v-if="store.pending.length > 0 || store.pendingLabels.length > 0"
    class="border-b border-default"
    data-testid="invite-section"
  >
    <div class="px-3 py-2 bg-elevated flex items-center justify-between gap-2">
      <span class="text-sm font-semibold">Invites</span>
      <span
        v-if="!online"
        class="flex items-center gap-1 text-xs text-muted"
        data-testid="invite-offline-hint"
      >
        <UIcon name="i-lucide-wifi-off" class="size-3.5" />
        Offline
      </span>
    </div>

    <InviteRow
      v-for="inv in store.pendingLabels"
      :key="inv.label_id"
      class="px-3 py-2.5 border-t border-default first:border-t-0"
      data-testid="label-invite-row"
      icon="i-lucide-tag"
      :inviter="inv.inviter_display_name || inv.inviter_user_name"
      :subject="`the label &quot;${inv.label_name}&quot;`"
      :permission="inv.permission"
      :created-at="inv.created_at"
      :busy="busy === inv.label_id"
      :disabled="busy !== null || !online"
      @accept="run(inv.label_id, () => store.acceptLabel(inv.label_id))"
      @decline="run(inv.label_id, () => store.declineLabel(inv.label_id))"
    />

    <InviteRow
      v-for="inv in store.pending"
      :key="inv.checklist_id"
      class="px-3 py-2.5 border-t border-default first:border-t-0"
      data-testid="invite-row"
      :inviter="inv.inviter_display_name || inv.inviter_user_name"
      :subject="inv.checklist_name ? `&quot;${inv.checklist_name}&quot;` : 'a list'"
      :permission="inv.permission"
      :created-at="inv.created_at"
      :busy="busy === inv.checklist_id"
      :disabled="busy !== null || !online"
      @accept="run(inv.checklist_id, () => store.accept(inv.checklist_id))"
      @decline="run(inv.checklist_id, () => store.decline(inv.checklist_id))"
    />
  </div>
</template>

<script setup lang="ts">
import { ref } from "vue";
import { useInviteStore } from "@/stores/invite";

const store = useInviteStore();
const { online } = useConnectivity();

// The id currently being accepted/declined (drives the row's loading state and
// disables all buttons so a double-click can't fire two calls).
const busy = ref<string | null>(null);

// On success the store adds what was accepted and drops the invite from its list.
async function run(id: string, answer: () => Promise<void>) {
  if (busy.value) return;
  busy.value = id;
  await answer().catch(() => {});
  busy.value = null;
}
</script>
