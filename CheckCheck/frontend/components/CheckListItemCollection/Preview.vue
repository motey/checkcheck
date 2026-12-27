<template>
  <!--<ul ref="ItemsView" :v-if="draggableItems" class="px-0 py-0 sm:px-0 sm:py-0 md:px-0 md:py-0 lg:px-0 lg:py-0" :class="!editModeActive ? ['max-h-52', 'overflow-hidden'] : []">-->
    
  <ul class="px-0 py-0 sm:px-0 sm:py-0 md:px-0 md:py-0 lg:px-0 lg:py-0">
    <li v-for="{ item, level, heading, contextParent, sectionTitle } in rows" :key="item.id" :aria-level="level + 1"
      :data-in-section="inSection({ item, heading }) || undefined"
      class="px-0 py-0 sm:px-0 sm:py-0 md:px-0 md:py-0 lg:px-0 lg:py-0">
      <CardPartsSectionTitle v-if="sectionTitle" :heading="sectionTitle" />
      <CardPartsSubitemContext v-if="contextParent" :parent="contextParent" />
      <CheckListItem class="px-0 py-0 sm:px-0 sm:py-0 md:px-0 md:py-0 lg:px-0 lg:py-0 text-[13px] sm:text-sm"
        :parentCheckList="parentCheckList" :checkListItem="item" :parentEditMode="false" :level="level"></CheckListItem>
    </li>
    <div v-if="showThereIsMoreHint && showMaxItems" class="no-drag pl-4 pt-2">
      <b>...</b> <span class="opacity-70">+ {{ thereIsMoreCount }} items</span>
    </div>
  </ul>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useCheckListsItemStore } from "@/stores/checklist_item";
import { hiddenItemCount, inSection, itemRows } from "@/utils/itemTree";
import type { PropType } from "vue";

const checkListsItemStore = useCheckListsItemStore();
const props = defineProps({
  parentCheckList: { type: Object as PropType<CheckListType>, required: true },
  filterCheckedItems: { type: Boolean, required: false },
  showMaxItems: { type: Number, required: false, watch: true },
});
const rows = computed(() =>
  itemRows(
    checkListsItemStore.getCheckListItems(props.parentCheckList.id),
    props.filterCheckedItems,
    props.showMaxItems
  )
);
const thereIsMoreCount = computed(() =>
  hiddenItemCount(
    rows.value,
    checkListsItemStore.getItemCount(props.parentCheckList.id, props.filterCheckedItems),
    checkListsItemStore.getSectionCounts(props.parentCheckList.id),
    props.filterCheckedItems
  )
);
const showThereIsMoreHint = computed(() => thereIsMoreCount.value > 0);
</script>
