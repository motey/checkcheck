<template>
  <!-- The images in the open card: all of them, to look at, move and remove. The board and
       public links show the short form, ImageArea.vue. -->
  <ul ref="grid" data-testid="image-grid" class="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
    <li
      v-for="(image, i) in tiles"
      :key="image.id"
      :data-image-id="image.id"
      data-testid="image-grid-tile"
      role="button"
      tabindex="0"
      :aria-label="`Open image ${i + 1} of ${tiles.length}`"
      class="group/tile relative aspect-[4/3] overflow-hidden rounded-md cursor-zoom-in outline-none focus-visible:ring-2 focus-visible:ring-primary"
      @click.stop="emit('open', image.id)"
      @keydown.enter.space.self.prevent="emit('open', image.id)"
    >
      <CardPartsImageTile :image="image" :access="access" />
      <CardPartsImageRemoveButton v-if="canEdit" @click.stop="emit('remove', image.id)" />
    </li>
  </ul>
</template>

<script setup lang="ts">
import { computed, watch } from "vue";
import type { PropType } from "vue";
import { useDragAndDrop } from "@formkit/drag-and-drop/vue";
import { animations } from "@formkit/drag-and-drop";
import { sortImages, type ImageAccess } from "@/utils/cardImages";
import { touchHold } from "@/utils/touchHold";

const props = defineProps({
  images: { type: Array as PropType<CardImageType[]>, required: true },
  access: { type: Object as PropType<ImageAccess>, required: true },
  /** Key the component by it: whether tiles can be dragged is decided once. */
  canEdit: { type: Boolean, default: false },
});
/** `move`: the place is counted without the image itself. */
const emit = defineEmits<{ open: [string]; remove: [string]; move: [string, number] }>();

const sorted = computed(() => sortImages(props.images));
let dragging = false;

// Press and hold on touch, like the cards on the board: a tap opens, a swipe scrolls.
const [grid, tiles] = useDragAndDrop<CardImageType>([...sorted.value], {
  disabled: !props.canEdit,
  longPress: true,
  longPressDuration: 250,
  longPressClass: "dnd-longpress",
  plugins: [animations(), touchHold],
  onDragstart: () => {
    dragging = true;
  },
  onDragend: (event) => {
    dragging = false;
    const { id } = event.draggedNode.data.value as CardImageType;
    emit("move", id, tiles.value.findIndex((image) => image.id === id));
    show(sorted.value); // what came in during the drag
  },
});
function show(images: CardImageType[]): void {
  tiles.value.splice(0, tiles.value.length, ...images);
}
watch(sorted, (images) => {
  if (!dragging) show(images);
});
</script>

<style scoped>
/* Touch: the tile is picked up and can be moved now. */
:deep(.dnd-longpress) {
  opacity: 0.8;
  box-shadow: 0 0 0 3px currentColor;
}
</style>
