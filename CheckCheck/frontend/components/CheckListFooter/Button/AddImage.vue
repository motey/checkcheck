<template>
  <template v-if="canAdd">
    <!-- Touch devices choose between the camera and the photos. Elsewhere the file dialog
         opens right away. -->
    <UDropdownMenu v-if="isTouch" :items="items">
      <CheckListColoredButton
        variant="ghost"
        icon="i-lucide-image-plus"
        aria-label="Add image"
        :checkListId="checkListId"
        data-testid="add-image"
        @click.stop
      />
    </UDropdownMenu>
    <UTooltip v-else text="Add image">
      <CheckListColoredButton
        variant="ghost"
        icon="i-lucide-image-plus"
        aria-label="Add image"
        :checkListId="checkListId"
        data-testid="add-image"
        @click.stop="picker.open()"
      />
    </UTooltip>
  </template>
</template>

<script setup lang="ts">
import type { DropdownMenuItem } from "@nuxt/ui";
import { useFileDialog, useMediaQuery } from "@vueuse/core";
import { useAddImages } from "@/composables/useAddImages";

const props = defineProps({
  checkListId: { type: String, required: true },
});

const { canAdd, addFiles } = useAddImages(() => props.checkListId);
const isTouch = useMediaQuery("(pointer: coarse)");

// `reset`: the same photo can be chosen twice in a row. Two dialogs, because `capture`
// sticks to the file input behind it.
const picker = useFileDialog({ accept: "image/*", multiple: true, reset: true });
const cameraInput = document.createElement("input");
cameraInput.setAttribute("capture", "environment");
const camera = useFileDialog({ input: cameraInput, accept: "image/*", multiple: false, reset: true });
picker.onChange((files) => void addFiles(files));
camera.onChange((files) => void addFiles(files));

const items: DropdownMenuItem[] = [
  {
    label: "Take photo",
    icon: "i-lucide-camera",
    "data-testid": "add-image-camera",
    onSelect: () => camera.open(),
  },
  {
    label: "Choose from gallery",
    icon: "i-lucide-images",
    "data-testid": "add-image-gallery",
    onSelect: () => picker.open(),
  },
];
</script>
