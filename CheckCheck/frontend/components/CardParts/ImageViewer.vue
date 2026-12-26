<template>
  <!-- Full screen viewer. `imageId` is the open image, null closes it. -->
  <UModal
    :open="!!current"
    fullscreen
    title="Image"
    :ui="{ content: 'bg-black text-white divide-y-0 ring-0 rounded-none' }"
    @update:open="(open: boolean) => !open && close()"
  >
    <template #content>
      <div
        v-if="current"
        ref="stage"
        data-testid="image-viewer"
        class="relative size-full overflow-hidden overscroll-none"
        style="touch-action: pinch-zoom"
        @click.stop
      >
        <div
          :key="current.id"
          class="absolute inset-0"
          :class="isSwiping ? '' : 'transition-transform duration-150'"
          :style="{ transform: dragTransform }"
        >
          <!-- The preview is usually loaded already, and all there is offline. -->
          <CardPartsImageTile v-if="!fullLoaded" :image="current" :access="access" fit="contain" class="!bg-transparent" />
          <img
            v-if="fullSrc"
            :src="fullSrc"
            :alt="`Image ${position + 1} of ${sorted.length}`"
            data-testid="image-viewer-full"
            draggable="false"
            class="absolute inset-0 size-full object-contain select-none"
            :class="fullLoaded ? '' : 'opacity-0'"
            @load="fullLoaded = true"
          />
        </div>

        <div
          class="absolute inset-x-0 top-0 flex items-center gap-1 p-2 pt-[max(0.5rem,env(safe-area-inset-top))] bg-gradient-to-b from-black/60 to-transparent"
        >
          <span class="px-2 text-sm tabular-nums" data-testid="image-viewer-position" aria-live="polite">
            {{ position + 1 }} / {{ sorted.length }}
          </span>
          <div class="flex-1" />
          <UButton
            v-if="fullSrc"
            :to="fullSrc"
            :download="fileName"
            external
            icon="i-lucide-download"
            aria-label="Download image"
            data-testid="image-viewer-download"
            v-bind="BUTTON"
          />
          <UButton
            v-if="canEdit"
            icon="i-lucide-trash-2"
            aria-label="Delete image"
            data-testid="image-viewer-delete"
            v-bind="BUTTON"
            @click="confirming = true"
          />
          <UButton icon="i-lucide-x" aria-label="Close" data-testid="image-viewer-close" v-bind="BUTTON" @click="close" />
        </div>

        <template v-if="sorted.length > 1">
          <UButton
            v-for="side in SIDES"
            :key="side.step"
            :icon="side.icon"
            :aria-label="side.label"
            :disabled="!sorted[position + side.step]"
            :class="side.class"
            class="absolute top-1/2 -translate-y-1/2 bg-black/40 disabled:opacity-0"
            v-bind="BUTTON"
            @click="step(side.step)"
          />
        </template>

        <UModal
          v-model:open="confirming"
          title="Delete image?"
          :ui="{ content: 'max-w-sm w-[calc(100vw-1rem)] sm:w-full rounded-2xl ring ring-default' }"
        >
          <template #content>
            <div class="p-4 sm:p-6 flex flex-col gap-4">
              <div class="flex flex-col gap-1">
                <h2 class="text-lg font-semibold">Delete image?</h2>
                <p class="text-sm text-muted">The image will be removed from the card. This can't be undone.</p>
              </div>
              <div class="flex justify-end gap-2">
                <UButton color="neutral" variant="ghost" label="Cancel" @click="confirming = false" />
                <UButton color="error" label="Delete" data-testid="image-delete-confirm" @click="onDelete" />
              </div>
            </div>
          </template>
        </UModal>
      </div>
    </template>
  </UModal>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { PropType } from "vue";
import { useEventListener, useSwipe } from "@vueuse/core";
import { sortImages, type ImageAccess } from "@/utils/cardImages";
import { useImageSrc } from "@/composables/useImageSrc";

const props = defineProps({
  images: { type: Array as PropType<CardImageType[]>, required: true },
  access: { type: Object as PropType<ImageAccess>, required: true },
  canEdit: { type: Boolean, default: false },
});
const imageId = defineModel<string | null>("imageId", { default: null });
const emit = defineEmits<{ delete: [string] }>();

const BUTTON = {
  color: "neutral",
  variant: "ghost",
  class: "size-11 justify-center rounded-full text-white hover:bg-white/15 active:bg-white/15",
  ui: { leadingIcon: "size-6" },
} as const;
const SIDES = [
  { step: -1, icon: "i-lucide-chevron-left", label: "Previous image", class: "left-2" },
  { step: 1, icon: "i-lucide-chevron-right", label: "Next image", class: "right-2" },
];

const sorted = computed(() => sortImages(props.images));
const position = computed(() => sorted.value.findIndex((image) => image.id === imageId.value));
const current = computed(() => sorted.value[position.value]);

function close(): void {
  imageId.value = null;
}
function step(by: number): void {
  const next = sorted.value[position.value + by];
  if (next) imageId.value = next.id;
}

// The open image was removed, here or by somebody else: go on with the one in its place.
watch(sorted, (images, before) => {
  if (!imageId.value || images.some((image) => image.id === imageId.value)) return;
  const place = before.findIndex((image) => image.id === imageId.value);
  imageId.value = (images[place] ?? images.at(-1))?.id ?? null;
});

const { srcOf } = useImageSrc(() => props.access);
const fullSrc = computed(() => (current.value ? srcOf(current.value.id) : null));
const fullLoaded = ref(false);
watch(imageId, () => (fullLoaded.value = false));

const fileName = computed(() => {
  const type = current.value?.mime_type.split("/")[1] ?? "jpeg";
  return `image-${position.value + 1}.${type === "jpeg" ? "jpg" : type}`;
});

const confirming = ref(false);
function onDelete(): void {
  confirming.value = false;
  if (current.value) emit("delete", current.value.id);
}

useEventListener("keydown", (event: KeyboardEvent) => {
  if (!current.value || confirming.value) return;
  if (event.key === "ArrowLeft") step(-1);
  if (event.key === "ArrowRight") step(1);
});

// Swipe sideways for the next image, down to close. Not while the user moves around in a
// picture they have zoomed into.
const SWIPE_MIN = 60;
const stage = ref<HTMLElement | null>(null);
const isZoomed = () => (window.visualViewport?.scale ?? 1) > 1.01;
const { isSwiping, direction, lengthX, lengthY } = useSwipe(stage, {
  threshold: 10,
  onSwipeEnd() {
    if (isZoomed() || confirming.value) return;
    if (direction.value === "left" && lengthX.value > SWIPE_MIN) step(1);
    else if (direction.value === "right" && -lengthX.value > SWIPE_MIN) step(-1);
    else if (direction.value === "down" && -lengthY.value > SWIPE_MIN) close();
  },
});
const dragTransform = computed(() => {
  if (!isSwiping.value || isZoomed()) return "";
  if (direction.value === "left" || direction.value === "right") return `translateX(${-lengthX.value}px)`;
  return direction.value === "down" ? `translateY(${-lengthY.value}px)` : "";
});
</script>
