<template>
  <div
    v-if="checkList"
    :style="cardStyle"
    :class="[
      hasColor ? '' : 'bg-elevated',
      previewModeActive ? 'p-3 sm:p-4 shadow-sm hover:shadow-md hover:ring-1 hover:ring-default cursor-pointer' : fullscreen ? '' : 'p-5 sm:p-6',
      // A note-only board card is as tall as its content: the height floor only
      // exists to keep checklist cards from looking ragged in the grid.
      previewModeActive && !noteOnly ? 'sm:min-h-32' : '',
      editModeActive && !fullscreen ? 'max-h-[92dvh] overflow-hidden' : '',
      fullscreen
        ? 'h-full overflow-hidden rounded-none border-0 px-4 pt-[max(0.25rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))]'
        : 'border border-default rounded-xl',
    ]"
    class="checklist group/card relative list-drag-handle textareas-inherit-color flex flex-col gap-1 transition-shadow"
    v-on="dropHandlers"
  >
    <div
      v-if="dropActive"
      data-testid="image-drop-hint"
      class="pointer-events-none absolute inset-0 z-20 flex items-center justify-center gap-2 rounded-[inherit] border-2 border-dashed border-primary bg-default/80 font-medium text-default"
    >
      <UIcon name="i-lucide-image-plus" class="size-5" />
      Add to this card
    </div>

    <!-- One image: a cover over the full width of the card, so it leaves the padding. In
         the open card it is inside the scrolling part instead, see below. -->
    <CardPartsImageArea
      v-if="previewModeActive"
      place="top"
      :images="images"
      :access="imageAccess"
      class="-mx-3 -mt-3 mb-1 w-auto! rounded-t-[calc(var(--radius-xl)-1px)] sm:-mx-4 sm:-mt-4 sm:mb-2"
      @open="(id: string) => (openImageId = id)"
    />

    <!-- Full-screen editor on phones (mobile editor M2): a header bar with the
         caller's close control on the left (slot) and pin plus sync state on
         the right, all 44px targets. Nothing here is absolutely positioned. -->
    <div v-if="fullscreen" data-testid="editor-header" class="flex-none flex items-center gap-2 -mx-2">
      <slot name="header-start" />
      <div class="flex-1" />
      <CheckListSyncIndicator :checkListId="checkListId" inline />
      <CheckListFooterButtonPin
        :checkListId="checkListId"
        class="size-11 justify-center rounded-full"
      />
    </div>
    <template v-else>
      <!-- In the editor the modal renders its own close button at top-right, so
           shift the pin left of it; on board previews there is no close button. -->
      <CheckListFooterButtonPin :checkListId="checkListId" :scrollIntoViewOnPin="previewModeActive" :class="['absolute top-2 z-10', editModeActive ? 'right-10' : 'right-2', previewModeActive && images.length === 1 ? 'bg-elevated/80 backdrop-blur-sm rounded-full' : '']" />
      <!-- Offline-write indicator (WI-11): lights up while this card has queued ops. -->
      <CheckListSyncIndicator :checkListId="checkListId" />
    </template>

    <div v-if="!editModeActive" data-testid="card-title" class="flex-none pr-8 text-base font-semibold leading-snug break-words line-clamp-2" v-html="highlightText(checkList!.name, searchQuery)" />
    <UTextarea
      v-if="editModeActive"
      :autofocus="autofocusTitle"
      autoresize
      :maxrows="4"
      variant="none"
      :rows="0"
      :padded="false"
      :disabled="!canEdit"
      placeholder="Enter a checklist title..."
      :model-value="localName"
      @update:model-value="(v: string | number) => onFieldInput('name', String(v))"
      :class="fullscreen ? '' : 'pr-16'"
      class="flex-none w-full text-xl sm:text-2xl font-semibold"
      @focus="onFieldFocus('name')"
      @blur="onFieldBlur('name')"
    />
    <!-- In edit mode this region scrolls on its own so the title above and the
         footer below stay pinned within the modal viewport. In preview/board
         mode it uses display:contents and behaves as if it weren't here. -->
    <div :class="editModeActive ? 'flex-1 min-h-0 overflow-y-auto overscroll-contain -mx-1 px-1' : 'contents'">
      <div v-if="editModeActive && images.length === 1" class="group/tile relative mb-2">
        <CardPartsImageArea
          place="top"
          :images="images"
          :access="imageAccess"
          class="max-h-[calc(var(--vv-height,100dvh)*0.4)] rounded-lg"
          @open="(id: string) => (openImageId = id)"
        />
        <CardPartsImageRemoveButton v-if="canEdit" @click.stop="askRemoveImage(images[0]!.id)" />
      </div>
      <!-- Board preview: rendered Markdown, read-only, line-clamped. A note-only
           card has nothing else to show, so it gets the long clamp. -->
      <div
        v-if="!editModeActive && checkList!.text"
        data-testid="card-notes-preview"
        :class="previewNotesClampClass(itemCount)"
        class="md-notes flex-none text-sm opacity-80 break-words"
        v-html="renderMarkdown(checkList!.text, { search: searchQuery })"
      />
      <!-- Open card notes: the shared focus-swap notes field (also rendered by the
           `/p/<token>` viewer). The editGuard marks stay here, in the surface. -->
      <CardPartsNotesField
        v-if="editModeActive"
        :model-value="localText"
        @update:model-value="(v: string) => onFieldInput('text', v)"
        :can-edit="canEdit"
        @focus="onFieldFocus('text')"
        @blur="onFieldBlur('text')"
      />
      <CardPartsImageGrid
        v-if="editModeActive && images.length > 1"
        :key="String(canEdit)"
        :images="images"
        :access="imageAccess"
        :can-edit="canEdit"
        class="mt-2"
        @open="(id: string) => (openImageId = id)"
        @remove="askRemoveImage"
        @move="(id: string, to: number) => checkListsStore.moveImage(checkListId, id, to)"
      />
      <CardPartsImageArea
        v-else-if="!editModeActive"
        place="bottom"
        :images="images"
        :access="imageAccess"
        class="mt-2"
        @open="(id: string) => (openImageId = id)"
      />
      <p v-if="addingCount" data-testid="images-adding" class="mt-2 flex flex-none items-center gap-2 text-sm opacity-80">
        <UIcon name="i-lucide-loader-circle" class="size-4 animate-spin" />
        Adding {{ addingCount === 1 ? "image" : `${addingCount} images` }}&hellip;
      </p>
      <!-- No empty item block on a card without items. The open card keeps it
           for an editor, whose "Add new item" row is how the first item gets in. -->
      <div v-if="!noteOnly || (editModeActive && canEdit)" class="checklist-items-collection mt-1">
        <CheckListItemCollectionSeperated
          v-if="checkList?.checked_items_seperated"
          :parentCheckList="checkList"
          :showMaxItems="showMaxItems"
          :editModeActive="editModeActive"
        />
        <CheckListItemCollection
          v-else-if="editModeActive"
          :parentCheckList="checkList!"
          :showMaxItems="showMaxItems"
          :filterCheckedItems="undefined"
        />
        <CheckListItemCollectionPreview
          v-else
          :parentCheckList="checkList!"
          :showMaxItems="showMaxItems"
          :filterCheckedItems="undefined"
        />
      </div>
      <!-- Reminders (R4): the caller's own, on this card, fetched when the
           editor opens. Inside the scroll region and after the items, because a
           reminder is something you set about the card once, not something you
           read every time you open it. -->
      <CheckListReminders
        v-if="editModeActive"
        ref="remindersPanel"
        :checkListId="checkListId"
        class="mt-4"
      />
    </div>

    <!-- Editor: the full action footer is always visible (Keep's model — card
         actions live in the open card, not on the board). -->
    <div
      v-if="editModeActive"
      class="checklist-footer flex-none mt-3 pt-2 border-t border-current/10"
    >
      <CheckListFooter :checkListId="checkListId" />
    </div>
    <!-- Board preview. Labels stay on the card at all times (Keep keeps label
         chips visible; only the action toolbar is hover-revealed) — they're
         metadata you scan the board by, not an action. SelectedList self-hides
         when the card has no labels, so empty cards get no stray row. -->
    <div v-else-if="previewModeActive" class="flex-none">
      <CheckListFooterLabelsSelectedList :checkListId="checkListId" class="mt-3" />
      <!-- Action toolbar is decluttered off the card: on desktop it fades in on
           hover so quick actions (incl. share-button) stay one hover away; on
           touch (no hover) it is hidden entirely — open the card to act. Kept
           mounted (opacity, not v-if) so share-button stays reachable. -->
      <div
        class="checklist-footer hidden sm:block mt-3 pt-2 border-t border-current/10 opacity-0 group-hover/card:opacity-100 transition-opacity"
      >
        <CheckListFooterToolbar :checkListId="checkListId" />
      </div>
    </div>

    <CardPartsImageViewer
      v-if="openImageId"
      v-model:image-id="openImageId"
      :images="images"
      :access="imageAccess"
      :can-edit="canEdit"
      @delete="(id: string) => checkListsStore.removeImage(checkListId, id)"
    />
    <CardPartsImageDeleteConfirm v-if="editModeActive" v-model:open="confirmingRemove" @confirm="removeImage" />
  </div>
</template>

<script setup lang="ts">
const runtimeConfig = useRuntimeConfig();
const appConfig = useAppConfig();
import { useEventListener, useMediaQuery } from "@vueuse/core";
import { useCheckListsStore } from "@/stores/checklist";
import { useCheckListsItemStore } from "@/stores/checklist_item";
import { highlightText } from "@/utils/highlight";
import { renderMarkdown } from "@/utils/markdown";
import { isNoteOnlyCard, previewNotesClampClass } from "@/utils/cardLayout";
import { isLocalFirstEnabled } from "@/utils/localFirst";
import { pastedImages } from "@/utils/imageTransfer";
import { useAddImages } from "@/composables/useAddImages";
import { useOutbox } from "@/composables/useOutbox";
import { markEditing, clearEditing } from "@/utils/editGuard";
import { useCreateCheckList } from "~/composables/useCreateCheckList";
import { useDebouncedCardFields } from "~/composables/useDebouncedCardFields";
import { provideReminderPanel } from "@/composables/useReminderPanel";
const colorMode = useColorMode();

const checkListsStore = useCheckListsStore();
const checkListsItemStore = useCheckListsItemStore();
const route = useRoute();
const searchQuery = computed(() => (route.query.search as string) || null);

const props = defineProps({
  checkListId: {
    type: String,
    required: true,
  },
  editModeActive: { type: Boolean, default: false },
  previewModeActive: { type: Boolean, default: false },
  // Full-screen editor on phones (mobile editor M2): render the header bar
  // (slot `header-start` plus pin and sync state) instead of the floating pin.
  fullscreen: { type: Boolean, default: false },
});

// Autofocus the title only when this editor is opening a card that was JUST
// created (empty list → cursor ready to type). Reopening an existing card must
// leave every field unfocused so mobile keyboards don't pop up unprompted.
// Captured once at setup and cleared immediately so a later reopen of the same
// card doesn't re-trigger it. The modal keys CheckList by id, so setup re-runs
// on every open.
const { newlyCreatedCardId } = useCreateCheckList();
const autofocusTitle =
  props.editModeActive && newlyCreatedCardId.value === props.checkListId;
if (autofocusTitle) newlyCreatedCardId.value = null;

// Phones show fewer preview items so a long list stays short in the denser
// two-column grid; the existing "+N items" hint still surfaces the remainder.
const isMobile = useMediaQuery("(max-width: 639px)");
const showMaxItems = computed<number | undefined>(() => {
  if (!props.previewModeActive) return undefined;
  return isMobile.value ? 5 : appConfig.previewItemCount;
});

// computed() so the component always reads the current store object.
// ref() would cache a pointer to the object at mount-time; if the store
// replaces it (e.g. splice in refresh()), the component becomes stale.
const checkList = computed(() => checkListsStore.get(props.checkListId));

// All items, checked or not, or null while unknown. `getItemCount` falls back to
// the backend's page counts for a card only loaded as a board preview; before
// that first preview page arrives (no `checklistWasFullLoadedOnce` entry yet)
// the count is not known, and the card keeps the checklist layout instead of
// flashing as a note card. The loaded rows are a floor against count drift.
const itemCount = computed<number | null>(() => {
  if (!(props.checkListId in checkListsItemStore.checklistWasFullLoadedOnce)) return null;
  return Math.max(
    checkListsItemStore.getItemCount(props.checkListId),
    checkListsItemStore.checkListsItems[props.checkListId]?.length ?? 0
  );
});
const noteOnly = computed(() => isNoteOnlyCard(itemCount.value));

// Editing the card name/notes requires edit access (P0.1 / usePermissions).
const { can } = usePermissions();
const canEdit = computed(() => can(checkList.value, "edit"));

const images = computed(() => checkList.value?.images ?? []);
const imageAccess = computed(() => ({ checklistId: props.checkListId }));
const openImageId = ref<string | null>(null);

const imageToRemove = ref<string | null>(null);
const confirmingRemove = ref(false);
function askRemoveImage(id: string): void {
  imageToRemove.value = id;
  confirmingRemove.value = true;
}
function removeImage(): void {
  if (imageToRemove.value) void checkListsStore.removeImage(props.checkListId, imageToRemove.value);
}

const { addingCount, addFiles, dropActive, dropHandlers } = useAddImages(() => props.checkListId);
if (props.editModeActive) {
  // On the document: a paste also counts when no field of the card has the focus.
  useEventListener(document, "paste", (event: ClipboardEvent) => {
    const files = pastedImages(event.clipboardData);
    if (!files.length || event.defaultPrevented || openImageId.value) return;
    event.preventDefault();
    void addFiles(files);
  });
}

// When a card has no color theme, we return undefined and let the default
// theme classes (bg-elevated / border-default / inherited text) take over —
// that keeps uncolored cards subtle instead of forcing a stark black border.
const hasColor = computed(() => !!checkList.value?.color);

const textColor = computed(() => {
  const { color } = checkList.value!;
  if (!color) return undefined;
  return colorMode.value === "dark" ? color.textcolor_dark_hex : color.textcolor_light_hex;
});
const accentColor = computed(() => {
  const { color } = checkList.value!;
  if (!color) return undefined;
  return colorMode.value === "dark" ? color.accentcolor_dark_hex : color.accentcolor_light_hex;
});
const backgroundColor = computed(() => {
  const { color } = checkList.value!;
  if (!color) return undefined;
  return colorMode.value === "dark" ? color.backgroundcolor_dark_hex : color.backgroundcolor_light_hex;
});

const cardStyle = computed(() => {
  const style: Record<string, string> = {};
  if (textColor.value) style.color = textColor.value;
  if (backgroundColor.value) style.backgroundColor = backgroundColor.value;
  if (accentColor.value) style.borderColor = accentColor.value;
  return style;
});

// The kebab menu's "Set a reminder" item opens the panel below (R4). Only the
// open card provides the handle: the same menu renders on a board preview,
// where there is no panel to open and the item is therefore not offered.
const remindersPanel = ref<{ open: () => void } | null>(null);
if (props.editModeActive) {
  provideReminderPanel({ open: () => remindersPanel.value?.open() });
}

const nameFocused = ref(false);
const textFocused = ref(false);

// Focus/blur handlers keep the local textarea guard AND the WI-10 store-apply
// guard in sync, so a remote delta never clobbers the field mid-edit (SYNC §4).
function onFieldFocus(field: "name" | "text") {
  if (field === "name") nameFocused.value = true;
  else textFocused.value = true;
  markEditing("checklist", props.checkListId, field);
}
function onFieldBlur(field: "name" | "text") {
  if (field === "name") nameFocused.value = false;
  else textFocused.value = false;
  clearEditing("checklist", props.checkListId, field);
}
onBeforeUnmount(() => {
  // A card closed mid-edit must not leave a stale editing mark pinned.
  clearEditing("checklist", props.checkListId, "name");
  clearEditing("checklist", props.checkListId, "text");
});

if (!props.previewModeActive && props.checkListId) {
  // Ensure the card itself is loaded (supports deep-linking a card that isn't
  // on the current board page yet) before refreshing its items.
  await checkListsStore.fetch(props.checkListId).catch(() => {});
  // Reconcile the card's items. Flag-off always refetches (legacy). Flag-on
  // (WI-10) reconciles via the delta pull instead — and only does a full item
  // GET the FIRST time a card is opened (never fully loaded locally), to backfill
  // a card we'd only seen as a board preview. Once loaded, deltas keep it fresh,
  // so we don't refetch — which also avoids clobbering undrained optimistic edits.
  if (isLocalFirstEnabled()) {
    // A card whose create is still queued (e.g. a fresh copy of a preview-only
    // card) is unknown to the server, so there is nothing to fetch yet; the
    // delta pull after the drain delivers its items.
    const createQueued = useOutbox().queuedCreateIds("checklist").has(props.checkListId);
    if (!checkListsItemStore.checklistWasFullLoadedOnce[props.checkListId] && !createQueued) {
      await checkListsItemStore.refreshAllCheckListItems(props.checkListId).catch(() => {});
    }
  } else {
    await checkListsItemStore.refreshAllCheckListItems(props.checkListId).catch(() => {});
  }
}

// Local copies decoupled from the store so SSE/update patches don't wipe
// text the user is currently typing.
const localName = ref(checkList.value?.name ?? '');
const localText = ref(checkList.value?.text ?? '');

// Sync FROM store only when the respective field is not focused.
watch(() => checkList.value?.name, (n) => { if (!nameFocused.value) localName.value = n ?? ''; });
watch(() => checkList.value?.text, (t) => { if (!textFocused.value) localText.value = t ?? ''; });

// One debounce timer PER field (see useDebouncedCardFields): a single shared
// timer let a notes keystroke within 500ms of a title keystroke replace the
// pending title write, dropping it silently.
const queueFieldWrite = useDebouncedCardFields((field, value) => {
  if (!checkList.value || !canEdit.value) return;
  void checkListsStore.update(checkList.value.id, { [field]: value });
});

// Only what the user types is written. A value that came from the store must not go back:
// it would overwrite a newer one, above all from a device that was offline.
function onFieldInput(field: "name" | "text", value: string) {
  (field === "name" ? localName : localText).value = value;
  queueFieldWrite(field, value);
}

</script>

<style scoped>
.checklist {
  text-align: left;
}

.viewport95 {
  max-height: 95vh;
}
.textareas-inherit-color :is(textarea) {
  color: inherit !important;
}
/* Edit-mode placeholders (title / notes / items) read as guidance, not content. */
:deep(textarea::placeholder) {
  color: var(--ui-text-dimmed);
  opacity: 1;
}

:deep(.ring-accented) {
  --tw-ring-color: currentColor !important;
}
:deep(.border-dashed) {
  border-color: currentColor !important;
}
</style>
