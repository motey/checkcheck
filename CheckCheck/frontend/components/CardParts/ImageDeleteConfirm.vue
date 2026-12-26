<template>
  <UModal
    v-model:open="open"
    title="Delete image?"
    :ui="{ content: 'max-w-sm w-[calc(100vw-1rem)] sm:w-full rounded-2xl ring ring-default' }"
  >
    <template #content>
      <div class="p-4 sm:p-6 flex flex-col gap-4" @click.stop>
        <div class="flex flex-col gap-1">
          <h2 class="text-lg font-semibold">Delete image?</h2>
          <p class="text-sm text-muted">The image will be removed from the card. This can't be undone.</p>
        </div>
        <div class="flex justify-end gap-2">
          <UButton color="neutral" variant="ghost" label="Cancel" @click="open = false" />
          <UButton color="error" label="Delete" data-testid="image-delete-confirm" @click="confirm" />
        </div>
      </div>
    </template>
  </UModal>
</template>

<script setup lang="ts">
const open = defineModel<boolean>("open", { default: false });
const emit = defineEmits<{ confirm: [] }>();

function confirm(): void {
  open.value = false;
  emit("confirm");
}
</script>
