<template>
  <div
    class="flex min-w-0 gap-1 py-0.5 text-[13px] sm:text-sm opacity-50 select-none"
    data-testid="subitem-context"
  >
    <span class="sr-only">Belongs to:</span>
    <!-- eslint-disable-next-line vue/no-v-html -- sanitised by renderMarkdownInline -->
    <span v-if="parent.text" class="md-inline pointer-events-none truncate" v-html="renderMarkdownInline(parent.text)" />
    <span v-else>Empty item</span>
  </div>
</template>

<script setup lang="ts">
// The dimmed line above a subitem whose item is in the other list ("separate
// checked items"), so it keeps its context. Not interactive, not an item.
import type { PropType } from "vue";
import { renderMarkdownInline } from "@/utils/markdown";

defineProps({
  parent: { type: Object as PropType<CheckListItemType>, required: true },
});
</script>
