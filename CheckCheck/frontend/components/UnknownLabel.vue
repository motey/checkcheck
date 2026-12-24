<template>
  <!-- The board filtered by a label the user does not have. The link of a label invite
       leads here before the invite is accepted, so the invite is answered in place. -->
  <div
    v-if="ready"
    class="flex flex-col items-center justify-center text-center gap-3 py-20 px-6"
    data-testid="board-unknown-label"
  >
    <template v-if="invite">
      <UIcon name="i-lucide-tag" class="size-12 text-dimmed" />
      <p class="text-muted">Accept the invitation to see the cards in this label.</p>
      <InviteRow
        class="w-full max-w-sm text-left rounded-lg border border-default p-4"
        data-testid="board-label-invite"
        :inviter="invite.inviter_display_name || invite.inviter_user_name"
        :subject="`the label &quot;${invite.label_name}&quot;`"
        :permission="invite.permission"
        :created-at="invite.created_at"
        :busy="busy"
        :disabled="!online"
        @accept="accept"
        @decline="decline"
      />
      <p v-if="!online" class="text-xs text-muted">Reconnect to answer the invitation.</p>
    </template>
    <template v-else>
      <UIcon name="i-lucide-tag" class="size-12 text-dimmed" />
      <p class="text-muted">This label does not exist or is not shared with you any more.</p>
      <UButton color="neutral" variant="subtle" label="Show all cards" @click="setLabelFilter(null)" />
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useInviteStore } from "@/stores/invite";
import { useAppRoute } from "~/composables/useAppRoute";

const props = defineProps<{ labelId: string }>();

const inviteStore = useInviteStore();
const { setLabelFilter } = useAppRoute();
const { online } = useConnectivity();

const invite = computed(() => inviteStore.pendingLabels.find((i) => i.label_id === props.labelId));

// Say nothing before the invites were read, or "does not exist" would flash up.
const ready = ref(false);
watch(
  () => props.labelId,
  async () => {
    ready.value = !!invite.value;
    await inviteStore.refreshLabelInvites();
    ready.value = true;
  },
  { immediate: true }
);

const busy = ref(false);
async function answer(call: Promise<void>): Promise<boolean> {
  busy.value = true;
  try {
    await call;
    return true;
  } catch {
    // The invite may be gone meanwhile.
    await inviteStore.refreshLabelInvites();
    return false;
  } finally {
    busy.value = false;
  }
}
// The label is in the store then, so the board shows its cards instead of this.
const accept = () => answer(inviteStore.acceptLabel(props.labelId));
async function decline() {
  if (await answer(inviteStore.declineLabel(props.labelId))) setLabelFilter(null);
}
</script>
