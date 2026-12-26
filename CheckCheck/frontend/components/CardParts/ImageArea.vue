<template>
  <!-- The images of a card, on the board, in the open card and on a public link. One image
       is a cover (place "top"), more are a gallery (place "bottom"). -->
  <div
    v-if="place === 'top' && layout === 'cover'"
    data-testid="card-cover"
    role="button"
    tabindex="0"
    aria-label="Open image"
    class="relative block w-full flex-none overflow-hidden cursor-zoom-in outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
    :style="{ aspectRatio: String(coverRatio(sorted[0]!)) }"
    @click.stop="emit('open', sorted[0]!.id)"
    @keydown.enter.space.stop.prevent="emit('open', sorted[0]!.id)"
  >
    <CardPartsImageTile :key="sorted[0]!.id" :image="sorted[0]!" :access="access" />
  </div>
  <div v-else-if="place === 'bottom' && layout === 'gallery'" data-testid="card-gallery" class="flex-none grid grid-cols-2 gap-1">
    <div
      v-for="(tile, i) in galleryTiles(sorted)"
      :key="tile.image.id"
      data-testid="card-gallery-tile"
      role="button"
      tabindex="0"
      :aria-label="
        tile.more ? `Open image ${i + 1} of ${sorted.length}, ${tile.more} more` : `Open image ${i + 1} of ${sorted.length}`
      "
      class="relative overflow-hidden rounded-md cursor-zoom-in outline-none focus-visible:ring-2 focus-visible:ring-primary"
      :class="tile.wide ? 'col-span-2 aspect-[2/1]' : 'aspect-[4/3]'"
      @click.stop="emit('open', tile.image.id)"
      @keydown.enter.space.stop.prevent="emit('open', tile.image.id)"
    >
      <CardPartsImageTile :image="tile.image" :access="access" />
      <span
        v-if="tile.more"
        class="absolute inset-0 flex items-center justify-center bg-black/50 text-xl font-semibold text-white"
        data-testid="card-gallery-more"
      >
        +{{ tile.more }}
      </span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import type { PropType } from "vue";
import { coverRatio, galleryTiles, imageLayout, sortImages, type ImageAccess } from "@/utils/cardImages";

const props = defineProps({
  images: { type: Array as PropType<CardImageType[]>, default: () => [] },
  access: { type: Object as PropType<ImageAccess>, required: true },
  place: { type: String as PropType<"top" | "bottom">, required: true },
});
/** The id of the image to open in the viewer. */
const emit = defineEmits<{ open: [string] }>();

const sorted = computed(() => sortImages(props.images));
const layout = computed(() => imageLayout(props.images));
</script>
