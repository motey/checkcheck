<template>
  <div class="min-w-0 pt-2 pb-0.5 text-xs font-semibold opacity-70 truncate select-none" data-testid="section-title">
    <!-- eslint-disable-next-line vue/no-v-html -- sanitised by renderMarkdownInline -->
    <span v-if="heading.text" class="md-inline pointer-events-none" v-html="renderMarkdownInline(heading.text)" />
    <span v-else>Untitled section</span>
  </div>
</template>

<script setup lang="ts">
// The small title above each section's items in the "checked items" list. The heading
// itself is a row of the open list; this one is not interactive.
import type { PropType } from "vue";
import { renderMarkdownInline } from "@/utils/markdown";

defineProps({
  heading: { type: Object as PropType<CheckListItemType>, required: true },
});
</script>
