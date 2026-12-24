<template>
  <div class="flex flex-col gap-2">
    <ul class="rounded-md border border-default divide-y divide-default">
      <!-- Owner row (synthetic — the backend list excludes the owner). Only the
           owner sees this list, so it is always the current user. -->
      <li class="flex items-center justify-between px-3 py-2 gap-2">
        <span class="text-sm">
          {{ ownerName
          }}<span v-if="ownerHasName" class="ml-1 text-xs font-bold text-muted"
            >(you)</span
          >
        </span>
        <UBadge color="primary" variant="subtle" size="sm">Owner</UBadge>
      </li>

      <li
        v-for="share in collaborators"
        :key="share.user_id"
        class="flex items-center justify-between px-3 py-2 gap-2"
        data-testid="share-collaborator-row"
      >
        <div class="flex items-center gap-2 min-w-0">
          <span class="text-sm truncate">{{ share.name }}</span>
          <UBadge
            v-if="share.status !== 'accepted'"
            :color="share.status === 'declined' ? 'error' : 'warning'"
            variant="subtle"
            size="sm"
          >
            {{ share.status }}
          </UBadge>
        </div>

        <div class="flex items-center gap-1 shrink-0">
          <USelect
            :model-value="share.permission"
            :items="SHARE_LEVELS"
            size="xs"
            class="w-24"
            :disabled="busyId === share.user_id"
            @update:model-value="(v) => changeLevel(share, v)"
          />
          <UButton
            icon="i-lucide-x"
            color="error"
            variant="ghost"
            size="xs"
            aria-label="Remove"
            :loading="busyId === share.user_id"
            @click="revoke(share)"
          />
        </div>
      </li>
    </ul>

    <!-- Access through a shared label: for information, it can only be changed on
         the label. A label can have many people in it, so the list scrolls. -->
    <template v-if="labelAccess.length">
      <p class="text-xs text-muted">
        These people see this list because of a shared label. Change that on the label.
      </p>
      <ul class="max-h-48 overflow-y-auto rounded-md border border-default divide-y divide-default">
        <li
          v-for="access in labelAccess"
          :key="access.user_id"
          class="flex items-center justify-between px-3 py-2 gap-2"
          data-testid="share-via-label-row"
        >
          <div class="flex flex-col min-w-0">
            <span class="text-sm truncate">{{ access.name }}</span>
            <span class="flex items-center gap-1 text-xs text-muted min-w-0">
              <UIcon name="i-lucide-tag" class="size-3 shrink-0" />
              <span class="truncate">via label “{{ access.labelName }}”</span>
            </span>
          </div>
          <UBadge color="neutral" variant="subtle" size="sm">{{ access.permission }}</UBadge>
        </li>
      </ul>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useUserStore } from "@/stores/user";
import { useShareTarget, type PersonShare, type ShareTarget } from "@/composables/useShareTarget";
import { SHARE_LEVELS } from "@/utils/shareLevels";

const props = defineProps<{ target: ShareTarget }>();

const userStore = useUserStore();
const toast = useToast();
const { people, labelAccess, upsertShare, revokeShare } = useShareTarget(() => props.target);

// Only explicit individual shares are listed here. People who got access from a
// group share (via_group set) are represented by the group in the group-share
// list, not shown per-member — otherwise a large group floods this list, and
// removing such a row wouldn't stick (the reconciler re-adds them).
const collaborators = computed(() => people.value.filter((s) => !s.via_group));

// Split the name from the "(you)" marker so the template can style the marker
// (smaller + bold) distinctly, making clear it isn't part of the name.
const ownerName = computed(() => {
  const me = userStore.me;
  return me?.display_name || me?.user_name || "You";
});
const ownerHasName = computed(() => {
  const me = userStore.me;
  return Boolean(me?.display_name || me?.user_name);
});

const busyId = ref<string | null>(null);

async function changeLevel(share: PersonShare, permission: SharePermission) {
  if (permission === share.permission) return;
  busyId.value = share.user_id;
  try {
    await upsertShare(share.user_id, permission);
  } catch {
    toast.add({ title: "Could not change permission", color: "error" });
  } finally {
    busyId.value = null;
  }
}

async function revoke(share: PersonShare) {
  busyId.value = share.user_id;
  try {
    await revokeShare(share.user_id);
    toast.add({ title: `Removed ${share.name}`, color: "success" });
  } catch {
    toast.add({ title: "Could not remove collaborator", color: "error" });
  } finally {
    busyId.value = null;
  }
}
</script>

<style scoped></style>
