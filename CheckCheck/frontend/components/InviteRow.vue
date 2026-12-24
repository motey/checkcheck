<template>
  <div class="flex items-start gap-3">
    <UIcon :name="icon" class="mt-0.5 size-4 shrink-0 text-muted" />
    <div class="flex flex-col min-w-0 flex-1 gap-1.5">
      <span class="text-sm break-words">
        <span class="font-medium">{{ inviter || "Someone" }}</span>
        invited you to
        <span class="font-medium">{{ subject }}</span>
      </span>
      <div class="flex items-center gap-2">
        <UBadge color="neutral" variant="subtle" size="sm">{{ permission }}</UBadge>
        <span class="text-xs text-muted">{{ relativeTime(createdAt) }}</span>
      </div>
      <div class="flex items-center gap-2 mt-0.5">
        <UButton
          color="primary"
          size="xs"
          :loading="busy"
          :disabled="disabled || busy"
          data-testid="invite-accept"
          @click="emit('accept')"
        >
          Accept
        </UButton>
        <UButton
          color="neutral"
          variant="subtle"
          size="xs"
          :disabled="disabled || busy"
          data-testid="invite-decline"
          @click="emit('decline')"
        >
          Decline
        </UButton>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
// One pending invite, to a card or a label: in the bell (InviteInbox.vue) and on the
// board (UnknownLabel.vue).
withDefaults(
  defineProps<{
    inviter?: string | null;
    subject: string;
    permission: SharePermission;
    createdAt: string;
    busy?: boolean;
    disabled?: boolean;
    icon?: string;
  }>(),
  { icon: "i-lucide-user-plus" }
);
const emit = defineEmits<{ accept: []; decline: [] }>();

function relativeTime(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "";
  const diffSec = Math.round((Date.now() - then) / 1000);
  if (diffSec < 60) return "just now";
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  return new Date(then).toLocaleDateString();
}
</script>
