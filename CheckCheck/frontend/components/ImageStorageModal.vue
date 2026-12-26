<template>
  <UModal
    v-model:open="open"
    title="Image storage"
    description="How much space your images use on the server."
    :ui="{ content: 'max-w-md w-[calc(100vw-1rem)] sm:w-full rounded-2xl ring ring-default' }"
  >
    <template #content>
      <div class="p-4 sm:p-6 flex flex-col gap-4" data-testid="image-storage">
        <div class="flex items-start justify-between gap-4">
          <div>
            <h2 class="text-lg font-semibold">Image storage</h2>
            <p class="text-sm text-muted">How much space your images use on the server.</p>
          </div>
          <UButton icon="i-lucide-x" color="neutral" variant="ghost" aria-label="Close" @click="open = false" />
        </div>

        <template v-if="usage">
          <p class="text-sm" data-testid="image-storage-usage">
            <strong>{{ formatBytes(usage.used) }}</strong>
            {{ usage.quota === null ? "used, there is no limit" : `of ${formatBytes(usage.quota)} used` }}
          </p>
          <UProgress
            v-if="usage.quota !== null"
            :model-value="Math.min(usage.used, usage.quota)"
            :max="Math.max(usage.quota, 1)"
            :color="usage.used >= usage.quota * 0.9 ? 'error' : 'primary'"
          />
          <p class="text-sm text-muted">
            Images you add to shared cards count for you. To free space, remove images or delete cards you no longer need.
          </p>
        </template>
        <p v-else-if="failed" class="text-sm text-muted" data-testid="image-storage-failed">
          {{ online ? "Could not read the usage. Please try again later." : "You're offline. Reconnect to see the usage." }}
        </p>
        <UIcon v-else name="i-lucide-loader-circle" class="size-6 animate-spin self-center text-muted" />
      </div>
    </template>
  </UModal>
</template>

<script setup lang="ts">
import { ref, watch } from "vue";
import { useConnectivity } from "@/composables/useConnectivity";
import { formatBytes } from "@/utils/formatBytes";

const open = defineModel<boolean>("open", { default: false });
const { online } = useConnectivity();

const usage = ref<ImageStorageUsageType | null>(null);
const failed = ref(false);

// Read on every opening, and again when the connection is back.
watch(
  [open, online],
  async ([isOpen]) => {
    if (!isOpen) return;
    failed.value = false;
    try {
      usage.value = await useNuxtApp().$checkapi("/api/user/me/image-storage", { skipErrorToast: true });
    } catch {
      usage.value = null;
      failed.value = true;
    }
  },
  { immediate: true }
);
</script>
