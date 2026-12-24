<template>
  <!-- Share dialog of an own label. Whoever shares it has to know what becomes visible:
       every own card with the label, and nothing of other people. -->
  <ShareModalFrame
    :title="`Share the label “${label?.display_name ?? ''}”`"
    description="Everyone you share this label with sees all your cards that have it, also the ones you add later."
    offline-text="Sharing changes need a connection. Reconnect to invite people or manage access."
    @close="emit('close')"
  >
    <div class="flex flex-col gap-2 text-sm" data-testid="label-share-cards">
      <p class="flex items-start gap-2">
        <UIcon name="i-lucide-eye" class="mt-0.5 size-4 shrink-0 text-muted" />
        <span data-testid="label-share-visible">{{ visibleText }}</span>
      </p>
      <p v-if="counts.private" class="flex items-start gap-2">
        <UIcon name="i-lucide-lock" class="mt-0.5 size-4 shrink-0 text-muted" />
        <span data-testid="label-share-private">{{ privateText }}</span>
      </p>
    </div>

    <div
      :inert="!online"
      :class="['flex flex-col gap-6', { 'opacity-50 pointer-events-none': !online }]"
    >
      <ShareModalPeopleAndGroups
        :target="target"
        people-description="Choose what each one can do with the cards. With Edit, people can also add their own cards to the label, and you can edit those."
      />
    </div>
  </ShareModalFrame>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, watch } from "vue";
import { useCheckListsStore } from "@/stores/checklist";
import { useCheckListsLabelStore } from "@/stores/label";
import { useLabelShareStore } from "@/stores/labelShare";
import type { ShareTarget } from "@/composables/useShareTarget";
import { countLabelCards, isSharedLabel } from "@/utils/labelRules";

const props = defineProps<{ labelId: string }>();
const emit = defineEmits<{ close: [] }>();

const { online } = useConnectivity();
const labelShareStore = useLabelShareStore();
const labelStore = useCheckListsLabelStore();
const checkListsStore = useCheckListsStore();

const target = computed<ShareTarget>(() => ({ kind: "label", id: props.labelId }));
const label = computed(() => labelStore.getLabel(props.labelId));
// The board's store holds all cards of the user, archived ones too.
const counts = computed(() => countLabelCards(checkListsStore.checkLists, props.labelId));

const visibleText = computed(() => {
  const { shared, archived } = counts.value;
  if (!shared) return "No card has this label yet. Cards you add to it later become visible.";
  const cards = `${shared} ${shared === 1 ? "card" : "cards"}`;
  const fromArchive = archived ? ` (${archived} from your archive)` : "";
  return label.value && isSharedLabel(label.value)
    ? `${cards}${fromArchive} ${shared === 1 ? "is" : "are"} visible to everyone in this label.`
    : `${cards}${fromArchive} will become visible.`;
});
const privateText = computed(() => {
  const n = counts.value.private;
  return n === 1
    ? "You also put this label on a card of somebody else. That card stays private, only you see the label on it."
    : `You also put this label on ${n} cards of other people. Those cards stay private, only you see the label on them.`;
});

// Tells useSync to refresh the lists of this label live.
onMounted(() => labelShareStore.setOpen(props.labelId));
onUnmounted(() => labelShareStore.setOpen(null));

// Deleted on another device: nothing left to share.
watch(label, (now) => {
  if (!now) emit("close");
});
</script>
