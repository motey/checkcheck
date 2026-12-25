<template>
  <UPopover v-model:open="isOpen">
    <CheckListColoredButton
      variant="ghost"
      icon="i-lucide-tags"
      aria-label="Labels"
      data-testid="label-picker"
      :checkListId="checkListId"
      @click.stop
    />

    <template #content>
      <div v-if="isOpen" class="p-2 w-64 max-w-[90vw]" data-testid="label-picker-panel">
        <UInput v-model="query" class="w-full" placeholder="Enter Label name..." />
        <div v-if="loading" class="grid gap-2 mt-2">
          <div class="flex gap-2"><USkeleton class="h-4 w-[16px]" /><USkeleton class="h-4 w-[90px]" /></div>
          <div class="flex gap-2"><USkeleton class="h-4 w-[16px]" /><USkeleton class="h-4 w-[90px]" /></div>
          <div class="flex gap-2"><USkeleton class="h-4 w-[16px]" /><USkeleton class="h-4 w-[90px]" /></div>
        </div>
        <template v-else>
          <UCheckboxGroup
            :model-value="attachedIds"
            value-key="id"
            :items="filteredItems"
            class="pl-1 pt-2 max-h-72 overflow-y-auto"
            @update:model-value="(ids) => apply(ids as string[])"
          />
          <p v-if="hiddenHint" class="px-1 pt-2 text-xs text-muted" data-testid="label-picker-hidden">
            {{ hiddenHint }}
          </p>
        </template>
        <template v-if="canCreate">
          <USeparator class="pt-2" />
          <UTooltip :text="online ? 'Create New Label' : 'Creating a label needs a connection'">
            <UButton
              icon="i-lucide-plus"
              color="neutral"
              variant="link"
              size="md"
              class="pt-2 pl-0.5"
              :disabled="!online"
              @click="createLabel"
            >
              {{ query }}
            </UButton>
          </UTooltip>
        </template>
      </div>
    </template>
  </UPopover>
</template>

<script setup lang="ts">
import { ref, computed, watch } from "vue";
import { useCheckListsStore } from "@/stores/checklist";
import { useCheckListsLabelStore } from "@/stores/label";
import { isLocalFirstEnabled } from "@/utils/localFirst";
import { pickerEntries, type PickerEntry } from "@/utils/labelPicker";

const props = defineProps({
  checkListId: { type: String, required: true },
});

const checkListStore = useCheckListsStore();
const labelStore = useCheckListsLabelStore();
const { online } = useConnectivity();
const isOpen = ref(false);
const query = ref("");
const loading = ref(false);

const checkList = computed(() => checkListStore.get(props.checkListId));
// The card in the store is the state: a change made elsewhere, or one the server
// refused, shows up here too.
const attachedIds = computed(() => (checkList.value?.labels ?? []).map((l) => l.id));

const picker = computed(() =>
  checkList.value ? pickerEntries(checkList.value, labelStore.labels) : { entries: [], hiddenHint: null }
);
const hiddenHint = computed(() => picker.value.hiddenHint);

const HINTS: Record<NonNullable<PickerEntry["hint"]>, string> = {
  "will-share": "Everyone in this label will see the card",
  shares: "Everyone in this label sees the card",
  private: "Only visible to you",
  fixed: "Added by the owner of the card",
};
const items = computed(() =>
  picker.value.entries.map((e) => ({
    id: e.label.id,
    label: e.label.display_name || "",
    description: e.hint ? HINTS[e.hint] : undefined,
    disabled: e.fixed,
  }))
);

// Filter items by search query
const filteredItems = computed(() =>
  !query.value
    ? items.value
    : items.value.filter((item) => item.label.toLowerCase().includes(query.value.toLowerCase()))
);
const canCreate = computed(
  () => !!query.value.trim() && !filteredItems.value.some((item) => item.label === query.value)
);

// Without local-first nothing keeps the labels of the card fresh, so read them again.
// With it the store is the truth, and it also knows changes still waiting to be sent.
watch(isOpen, async (open) => {
  if (!open || isLocalFirstEnabled()) return;
  loading.value = true;
  try {
    await labelStore.getChecklistLabels(props.checkListId);
  } catch {
    // Keep what the card shows.
  } finally {
    loading.value = false;
  }
});

async function apply(ids: string[]) {
  const before = attachedIds.value;
  const calls = [
    ...ids.filter((id) => !before.includes(id)).map((id) => labelStore.addCheckListLabel(props.checkListId, id)),
    // The group only knows the entries it shows. Labels filtered out by the search stay.
    ...before
      .filter((id) => !ids.includes(id) && filteredItems.value.some((item) => item.id === id))
      .map((id) => labelStore.removeCheckListLabel(props.checkListId, id)),
  ];
  // The API plugin has shown the error.
  await Promise.all(calls).catch(() => {});
}

async function createLabel() {
  const label = await labelStore.createLabel({ display_name: query.value } as LabelCreateType);
  await labelStore.addCheckListLabel(props.checkListId, label.id);
  query.value = "";
}
</script>
