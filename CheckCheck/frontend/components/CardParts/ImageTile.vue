<template>
  <!-- One preview. Fills its parent, which decides the size, so nothing moves while it
       loads. The picture ignores the pointer: a long press picks up the card or the tile
       instead of opening the picture menu of the browser. -->
  <span ref="box" class="absolute inset-0 flex items-center justify-center bg-current/10">
    <UIcon v-if="failed" name="i-lucide-image-off" class="size-6 opacity-50" data-testid="image-failed" />
    <img
      v-else-if="shown"
      :src="shown"
      alt=""
      loading="lazy"
      decoding="async"
      draggable="false"
      class="absolute inset-0 size-full pointer-events-none select-none"
      :class="fit === 'contain' ? 'object-contain' : 'object-cover'"
      @error="tryNext"
    />
  </span>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { PropType } from "vue";
import { useElementSize } from "@vueuse/core";
import { PREVIEW_SIZES, previewSizeFor, type ImageAccess, type PreviewSize } from "@/utils/cardImages";
import { useImageSrc } from "@/composables/useImageSrc";
import { useConnectivity } from "@/composables/useConnectivity";

// Key it by the image id: the state below belongs to one image.
const props = defineProps({
  image: { type: Object as PropType<CardImageType>, required: true },
  access: { type: Object as PropType<ImageAccess>, required: true },
  fit: { type: String as PropType<"cover" | "contain">, default: "cover" },
});

const { srcOf } = useImageSrc(() => props.access);

const box = ref<HTMLElement | null>(null);
const { width, height } = useElementSize(box);
/** Only grows, a smaller tile can use the larger preview. */
const size = ref<PreviewSize | null>(null);
watch([width, height], ([w, h]) => {
  if (!w || !h) return;
  const wanted = previewSizeFor(props.image, w, h, window.devicePixelRatio);
  if (!size.value || wanted > size.value) size.value = wanted;
});

// The wanted size first. Offline it may be missing while another one was loaded before, on
// the board for example.
const attempt = ref(0);
const failed = ref(false);
const candidates = computed<PreviewSize[]>(() => {
  const wanted = size.value;
  if (!wanted) return [];
  const others = PREVIEW_SIZES.filter((s) => s !== wanted);
  return [wanted, ...others.filter((s) => s < wanted).reverse(), ...others.filter((s) => s > wanted)];
});
const src = computed(() => {
  const candidate = candidates.value[attempt.value];
  return candidate ? srcOf(props.image.id, candidate) : null;
});

/** What is in the `<img>`. Replaced only by something that is loaded. */
const shown = ref<string | null>(null);
watch(
  src,
  (url) => {
    if (!url || url === shown.value) return;
    if (!shown.value) {
      shown.value = url;
      return;
    }
    const next = new Image();
    next.onload = () => {
      if (src.value === url) shown.value = url;
    };
    next.src = url;
  },
  { immediate: true }
);

function tryNext(): void {
  const failedUrl = shown.value;
  shown.value = null;
  // A photo of this device has the same URL in every size.
  while (attempt.value < candidates.value.length - 1) {
    attempt.value++;
    if (src.value !== failedUrl) return;
  }
  failed.value = true;
}

const { online } = useConnectivity();
watch([online, () => props.access], ([isOnline]) => {
  if (!isOnline || !failed.value) return;
  failed.value = false;
  attempt.value = 0;
});
</script>
