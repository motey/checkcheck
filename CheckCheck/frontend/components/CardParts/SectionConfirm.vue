<template>
  <!-- Confirm for the two section actions that delete items. -->
  <UModal
    v-model:open="open"
    :title="title"
    :ui="{ content: 'max-w-sm w-[calc(100vw-1rem)] sm:w-full rounded-2xl ring ring-default' }"
  >
    <template #content>
      <div class="p-4 sm:p-6 flex flex-col gap-4" @click.stop>
        <div class="flex flex-col gap-1">
          <h2 class="text-lg font-semibold">{{ title }}</h2>
          <p class="text-sm text-muted" data-testid="section-confirm-text">{{ body }} This can't be undone.</p>
        </div>
        <div class="flex justify-end gap-2">
          <UButton color="neutral" variant="ghost" label="Cancel" @click.stop="open = false" />
          <UButton color="error" label="Delete" data-testid="confirm-section" @click.stop="onConfirm()" />
        </div>
      </div>
    </template>
  </UModal>
</template>

<script setup lang="ts">
import { computed } from "vue";
import type { PropType } from "vue";
import type { SectionCounts } from "@/utils/itemTree";

export type SectionConfirmAction = "delete-checked" | "delete-section";

const props = defineProps({
  action: { type: String as PropType<SectionConfirmAction>, required: true },
  counts: { type: Object as PropType<SectionCounts>, required: true },
});
const open = defineModel<boolean>("open", { default: false });
const emit = defineEmits<{ confirm: [] }>();

const items = (n: number, checked = false) => `${n} ${checked ? "checked " : ""}${n === 1 ? "item" : "items"}`;
const title = computed(() =>
  props.action === "delete-section" ? "Delete heading and items?" : "Delete checked items?"
);
const body = computed(() => {
  const { total, checked } = props.counts;
  if (props.action === "delete-checked") return `${items(checked, true)} in this section will be deleted.`;
  if (!total) return "The heading will be deleted.";
  const which = checked ? `, ${checked} of them checked,` : "";
  return `The heading and its ${items(total)}${which} will be deleted.`;
});

function onConfirm() {
  open.value = false;
  emit("confirm");
}
</script>
