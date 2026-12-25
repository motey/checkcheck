<template>
  <!-- The dialog around the share dialogs of a card (ShareModal.vue) and a label (Label.vue). -->
  <UModal :title="title" :description="description">
    <template #content>
      <div class="max-h-[85vh] overflow-y-auto overflow-x-hidden p-4 sm:p-6 flex flex-col gap-6">
        <div class="flex items-start justify-between gap-4">
          <div class="min-w-0">
            <h2 class="text-lg font-semibold break-words">{{ title }}</h2>
            <p class="text-sm text-muted">{{ description }}</p>
          </div>
          <UButton
            icon="i-lucide-x"
            color="neutral"
            variant="ghost"
            aria-label="Close"
            @click="emit('close')"
          />
        </div>

        <!-- Offline notice (WI-12): sharing stays server-authoritative, so all
             the management controls below are inert until reconnected. -->
        <UAlert
          v-if="!online"
          color="neutral"
          variant="subtle"
          icon="i-lucide-wifi-off"
          title="You're offline"
          :description="offlineText"
          data-testid="share-offline-notice"
        />

        <slot />
      </div>
    </template>
  </UModal>
</template>

<script setup lang="ts">
defineProps<{ title: string; description: string; offlineText: string }>();
const emit = defineEmits<{ close: [] }>();
const { online } = useConnectivity();
</script>
