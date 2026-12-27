<template>
  <!-- Always one row: the buttons share the width and get narrower on a small card
       (seven of them on an archived one), up to their normal 40px when there is room. -->
  <div
    data-testid="card-toolbar"
    class="flex justify-center [&>button]:flex-1 [&>button]:min-w-0 [&>button]:max-w-10 [&>button]:px-0 [&>button]:justify-center"
  >
    <CheckListFooterButtonRestore v-if="isArchived" :checkListId="checkListId" />
    <CheckListFooterButtonArchive :checkListId="checkListId" />
    <CheckListFooterButtonColor :checkListId="checkListId" />
    <CheckListFooterButtonAddImage :checkListId="checkListId" />
    <CheckListFooterButtonShare :checkListId="checkListId" />
    <CheckListFooterLabelsSelect :checkListId="checkListId" />
    <CheckListFooterButtonMoreOptionsMenu :checkListId="checkListId" />
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useCheckListsStore } from "@/stores/checklist";

const props = defineProps({
  checkListId: {
    type: String,
    required: true,
  },
});

const checkListsStore = useCheckListsStore();
// The Restore button only makes sense for an archived card (shown in the
// Archive view); a live card just gets the normal action set.
const isArchived = computed(() => checkListsStore.get(props.checkListId)?.position.archived ?? false);
</script>

<style scoped></style>
