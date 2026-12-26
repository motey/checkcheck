<template>
  <CardPartsItemList
    ref="itemList"
    :rows="rows"
    :show-add-row="filterCheckedItems != true"
    @reorder="onReorder"
  >
    <template #item="{ item, level, canIndent, registerRef }">
      <CheckListItem class="px-0 py-0 sm:px-0 sm:py-0 md:px-0 md:py-0 lg:px-0 lg:py-0 text-[13px] sm:text-sm"
        :ref="registerRef"
        :parentCheckList="parentCheckList" :checkListItem="item" :parentEditMode="true"
        :level="level" :canIndent="canIndent" @indent-item="indentItem" @outdent-item="outdentItem"
        @add-item-after="addItemAfter" @delete-item="deleteItem" @accept-suggestion="acceptSuggestion"></CheckListItem>
    </template>
    <template #add>
      <CheckListItemCollectionAddNewButton :parentCheckList="parentCheckList" @add-item="addItemAtEnd" @add-heading="addHeadingAtEnd">
      </CheckListItemCollectionAddNewButton>
    </template>
  </CardPartsItemList>
</template>

<script setup lang="ts">
// The authed open card's item list: a store adapter over the shared, store-free
// CardPartsItemList (issue #11). The list markup, the FormKit drag wiring and the
// focus plumbing are shared with the `/p/<token>` viewer; the store reads, the
// create/delete/uncheck-suggestion choreography and the reorder write stay here.
import { ref } from 'vue';
import { useCheckListsItemStore } from "@/stores/checklist_item";
import { isHeading, itemRows, planAddAfter, planAddFirst, planIndent, planOutdent, planTakeSlot, type ItemLevel } from "@/utils/itemTree";
import type { PropType } from "vue";

const checkListsItemStore = useCheckListsItemStore();
const toast = useToast();

const props = defineProps({
  parentCheckList: { type: Object as PropType<CheckListType>, required: true },
  filterCheckedItems: { type: Boolean, required: false },
  showMaxItems: { type: Number, required: false, watch: true },
});

// computed(), so the list always reflects the store. CardPartsItemList makes its
// own drag copy of this and holds it steady while a drag is in progress.
const allItems = () => checkListsItemStore.getCheckListItems(props.parentCheckList.id);
const rows = computed(() => itemRows(allItems(), props.filterCheckedItems, props.showMaxItems));

// The shared list tracks the row components; ask it to move focus by item id.
const itemList = ref<{ focusItem: (id: string) => void } | null>(null);

// Enter on an item textarea: insert a new item right below it and focus it. On a
// heading (also its "+" button) that is the first item of the section.
async function addItemAfter(afterItemId: string) {
  let position = planAddAfter(allItems(), afterItemId);
  if (allItems().some((it) => it.id === afterItemId && isHeading(it))) {
    const first = planAddFirst(allItems(), afterItemId)!;
    position = first.position;
    await checkListsItemStore.applyPositions(props.parentCheckList.id, first.writes);
  }
  if (!position) return;
  const created = await checkListsItemStore.create(props.parentCheckList.id, {
    position,
  } as CheckListItemCreateType);
  await nextTick();
  itemList.value?.focusItem(created.id);
}

function indentItem(itemId: string) {
  const shownIds = rows.value.map((row) => row.item.id);
  void checkListsItemStore.applyPositions(props.parentCheckList.id, planIndent(allItems(), shownIds, itemId));
}

function outdentItem(itemId: string) {
  void checkListsItemStore.applyPositions(props.parentCheckList.id, planOutdent(allItems(), itemId));
}

// "Add new item" button: append an item to the end and focus its textarea.
async function addItemAtEnd() {
  const created = await checkListsItemStore.create(props.parentCheckList.id);
  await nextTick();
  itemList.value?.focusItem(created.id);
}

async function addHeadingAtEnd() {
  const created = await checkListsItemStore.create(props.parentCheckList.id, {
    kind: "heading",
  } as CheckListItemCreateType);
  await nextTick();
  itemList.value?.focusItem(created.id);
}

// Keep-style dedup: the user typed a new item that matches an existing checked
// item, and accepted the suggestion. Uncheck the match (it reactively moves into
// the unchecked section) instead of keeping a duplicate, drop the just-typed
// item (its still-queued create coalesces away in the outbox), and move focus to
// the now-unchecked match.
//
// The match also takes over the just-typed item's slot (issue #8): the user
// placed the new item deliberately, so the revived one has to land there instead
// of reappearing at its old position. Moving it above the typed item and then
// deleting that item leaves it exactly where the user was typing.
async function acceptSuggestion(payload: { currentItemId: string; matchedItemId: string }) {
  const { currentItemId, matchedItemId } = payload;
  await checkListsItemStore.setChecked(props.parentCheckList.id, matchedItemId, false);
  await checkListsItemStore.applyPositions(
    props.parentCheckList.id,
    planTakeSlot(allItems(), matchedItemId, currentItemId)
  );
  await deleteItem(currentItemId, false);
  await nextTick();
  itemList.value?.focusItem(matchedItemId);
}

// Delete an item. When triggered by backspace-on-empty, move focus to the end
// of the previous visible item so keyboard editing flows uninterrupted.
async function deleteItem(itemId: string, focusPrev: boolean) {
  const idx = rows.value.findIndex((row) => row.item.id === itemId);
  const prev = idx > 0 ? rows.value[idx - 1]!.item : undefined;
  await checkListsItemStore.delete(props.parentCheckList.id, itemId);
  if (focusPrev && prev) {
    await nextTick();
    itemList.value?.focusItem(prev.id);
  }
}

function onReorder(newOrder: CheckListItemType[], movedItem: CheckListItemType, level: ItemLevel) {
  (async () => {
    const moved = await checkListsItemStore.reorderChecklistItems(props.parentCheckList.id, newOrder, movedItem, level);
    if (moved) return;
    toast.add({
      title: "Section not moved",
      description: "Not all items of this card are available offline. Try again when connected.",
      color: "neutral",
    });
  })();
}
</script>
