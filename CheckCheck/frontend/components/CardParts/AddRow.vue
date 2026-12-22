<template>
  <div class="flex items-center gap-2">
    <button
      type="button"
      :data-testid="`${testidPrefix}add-item`"
      class="flex items-center gap-1.5 py-1 flex-1 min-w-0 text-left rounded-md cursor-pointer opacity-70 hover:opacity-100 transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-inset"
      @click="emit('add-item')"
    >
      <UIcon name="i-lucide-plus" class="flex-none size-5" />
      <span class="flex-1 min-w-0 text-sm">Add new item</span>
    </button>
    <button
      type="button"
      :data-testid="`${testidPrefix}add-heading`"
      class="flex flex-none items-center gap-1.5 py-1 px-1 rounded-md cursor-pointer opacity-70 hover:opacity-100 transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-inset"
      @click="emit('add-heading')"
    >
      <UIcon name="i-lucide-heading" class="flex-none size-4" />
      <span class="text-sm">Add heading</span>
    </button>
  </div>
</template>

<script setup lang="ts">
// The last row of an editable item list, shared by the open card and the public viewer.
defineProps({ testidPrefix: { type: String, default: "" } });
const emit = defineEmits<{ "add-item": []; "add-heading": [] }>();
</script>
