<template>
  <div v-if="colorsReady && labels.length" class="flex flex-wrap items-center gap-2">
    <!-- Inherit the card's text colour (opacity for a muted look) rather than a
         fixed grey token, which can fail contrast on saturated card swatches. -->
    <UIcon name="i-lucide-tags" class="shrink-0 opacity-60"></UIcon>
    <CheckListFooterLabelsItem
      v-for="label in labels"
      :key="label.id"
      :chip="label"
      :isPrivate="isPrivateChip(checkList!, label.id)"
      :showHint="showHints"
      :fallbackColor="checkListColor"
    />
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useCheckListsStore } from "@/stores/checklist";
import { isPrivateChip } from "@/utils/labelRules";

const props = defineProps({
  checkListId: { type: String, required: true },
  // In the card editor there is room to spell out what is special about a chip.
  showHints: { type: Boolean, default: false },
});

const checkListStore = useCheckListsStore();
const checkListColorSchemeStore = useCheckListsColorSchemeStore();

const checkList = computed(() => checkListStore.get(props.checkListId));
const labels = computed(() => checkList.value?.labels ?? []);
const checkListColor = computed(() => checkList.value?.color ?? undefined);
const colorsReady = computed(() => checkListColorSchemeStore.colors.length > 0);
</script>
