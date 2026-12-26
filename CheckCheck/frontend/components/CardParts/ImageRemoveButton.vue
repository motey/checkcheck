<template>
  <!-- In the corner of an image. With a mouse it appears on hover or focus. -->
  <button
    type="button"
    aria-label="Remove image"
    data-testid="image-remove"
    class="absolute right-1 top-1 flex size-8 items-center justify-center rounded-full bg-black/50 text-white outline-none transition-opacity hover:bg-black/70 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-white pointer-fine:opacity-0 pointer-fine:group-hover/tile:opacity-100"
  >
    <UIcon name="i-lucide-x" class="size-4" />
  </button>
</template>
