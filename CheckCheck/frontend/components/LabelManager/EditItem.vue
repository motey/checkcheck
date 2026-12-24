<template>
  <div class="flex flex-col py-1 px-1" :data-testid="`label-row-${label.id}`">
    <div class="flex items-center gap-2">
      <!-- Drag handle -->
      <UIcon
        name="i-lucide-grip-vertical"
        class="label-item-drag-handle cursor-grab text-muted shrink-0"
      />

      <template v-if="isOwn">
        <!-- Color swatch / picker -->
        <ColorSwatchPicker :model-value="label.color_id ?? null" @update:model-value="setColor">
          <UTooltip text="Change color">
            <button
              class="size-5 rounded-full border-2 shrink-0 transition-colors disabled:opacity-50"
              :style="swatchStyle"
              :disabled="!online"
              @click.stop
            />
          </UTooltip>
        </ColorSwatchPicker>

        <!-- Label name input -->
        <UInput
          v-model="displayName"
          size="sm"
          class="flex-1 min-w-0"
          placeholder="Label name"
          :disabled="!online"
          @update:model-value="debouncedSave"
        />

        <UButton
          v-if="publicConfig.sharingEnabled"
          :icon="shared ? 'i-lucide-users' : 'i-lucide-user-plus'"
          variant="ghost"
          :color="shared ? 'primary' : 'neutral'"
          size="sm"
          class="shrink-0"
          :title="shared ? 'Shared. Manage who has access' : 'Share this label'"
          :aria-label="shared ? 'Shared. Manage who has access' : 'Share this label'"
          data-testid="label-share"
          :disabled="!online"
          @click.stop="shareModal.open({ labelId: label.id })"
        />

        <!-- Delete button -->
        <UButton
          icon="i-lucide-trash-2"
          variant="ghost"
          color="error"
          size="sm"
          class="shrink-0"
          aria-label="Delete label"
          data-testid="label-delete"
          :disabled="!online"
          @click.stop="shared ? (confirming = true) : handleDelete()"
        />
      </template>

      <!-- Label of somebody else: only its place in the list is the user's to change -->
      <template v-else>
        <span class="size-5 rounded-full border-2 shrink-0" :style="swatchStyle" />
        <div class="flex flex-col flex-1 min-w-0 px-2.5">
          <span class="text-sm truncate">{{ label.display_name }}</span>
          <span class="text-xs text-muted truncate" data-testid="label-shared-by">
            shared by {{ label.owner_name ?? "somebody else" }} ({{ label.my_permission }})
          </span>
        </div>
        <UButton
          v-if="publicConfig.sharingEnabled"
          icon="i-lucide-log-out"
          label="Leave"
          variant="ghost"
          color="error"
          size="sm"
          class="shrink-0"
          data-testid="label-leave"
          :disabled="!online"
          @click.stop="confirming = true"
        />
      </template>
    </div>

    <!-- Both take cards away from other people, so ask first. -->
    <div
      v-if="confirming"
      class="mt-1 mb-2 flex flex-col gap-2 rounded-md border border-default p-3"
      data-testid="label-confirm"
    >
      <p class="text-sm">{{ confirmText }}</p>
      <div class="flex justify-end gap-2">
        <UButton color="neutral" variant="ghost" size="sm" label="Cancel" @click.stop="confirming = false" />
        <UButton
          color="error"
          size="sm"
          :label="isOwn ? 'Delete label' : 'Leave label'"
          :loading="busy"
          :disabled="!online"
          data-testid="label-confirm-yes"
          @click.stop="isOwn ? handleDelete() : handleLeave()"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed } from "vue";
import { useDebounceFn } from "@vueuse/core";
import type { PropType } from "vue";
import { useCheckListsLabelStore } from "@/stores/label";
import { useCheckListsColorSchemeStore } from "@/stores/color";
import { useConnectivity } from "@/composables/useConnectivity";
import { useLabelShareStore } from "@/stores/labelShare";
import { usePublicConfigStore } from "@/stores/publicConfig";
import { isSharedLabel } from "@/utils/labelRules";
import { ShareModalLabel } from "#components";

const props = defineProps({
  label: { type: Object as PropType<LabelType>, required: true },
});

const colorMode = useColorMode();
const labelStore = useCheckListsLabelStore();
const colorStore = useCheckListsColorSchemeStore();
const { online } = useConnectivity();
const publicConfig = usePublicConfigStore();
const labelShareStore = useLabelShareStore();
const toast = useToast();
const shareModal = useOverlay().create(ShareModalLabel);

const isOwn = computed(() => (props.label.my_permission ?? "owner") === "owner");
const shared = computed(() => isSharedLabel(props.label));

const isDark = computed(() => colorMode.value === "dark");
const displayName = ref(props.label.display_name ?? "");

const currentColor = computed(() =>
  colorStore.colors.find((c) => c.id === props.label.color_id)
);

const swatchStyle = computed(() => {
  const color = currentColor.value;
  if (!color) {
    return {
      backgroundColor: isDark.value ? "#333" : "#eee",
      borderColor: isDark.value ? "#666" : "#ccc",
    };
  }
  return {
    backgroundColor: isDark.value ? color.backgroundcolor_dark_hex : color.backgroundcolor_light_hex,
    borderColor: isDark.value ? color.accentcolor_dark_hex : color.accentcolor_light_hex,
  };
});

// Label edits are online-only (WI-12). The controls are disabled offline; these
// guards are the belt-and-suspenders backstop for the debounced/async paths.
const debouncedSave = useDebounceFn(async (value: string) => {
  if (!online.value) return;
  await labelStore.updateLabel(props.label.id, { display_name: value });
}, 600);

async function setColor(colorId: string | null) {
  if (!online.value) return;
  await labelStore.updateLabel(props.label.id, { color_id: colorId });
}

const confirming = ref(false);
const busy = ref(false);
const confirmText = computed(() =>
  isOwn.value
    ? "This label is shared. If you delete it, the others lose the cards they see through it, and you lose theirs."
    : "You lose the cards you see through this label, and your own cards leave it. Only a new invitation brings you back."
);

async function handleDelete() {
  if (!online.value || busy.value) return;
  busy.value = true;
  try {
    await labelStore.deleteLabel(props.label.id);
  } finally {
    busy.value = false;
  }
}

async function handleLeave() {
  if (!online.value || busy.value) return;
  busy.value = true;
  const name = props.label.display_name;
  try {
    // The sync takes the label and its cards away.
    await labelShareStore.leave(props.label.id);
    toast.add({ title: `You left the label “${name}”`, color: "primary" });
    confirming.value = false;
  } catch {
    toast.add({ title: "Could not leave the label", color: "error" });
  } finally {
    busy.value = false;
  }
}
</script>
