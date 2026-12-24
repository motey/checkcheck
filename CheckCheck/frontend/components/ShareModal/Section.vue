<template>
  <!-- One independent way to share, in its own bordered box. -->
  <div class="flex flex-col gap-3 rounded-lg border border-default p-4">
    <div class="flex items-start gap-3">
      <UIcon :name="icon" class="mt-0.5 size-5 shrink-0 text-muted" />
      <div class="flex flex-col">
        <h3 class="text-sm font-semibold">{{ title }}</h3>
        <p class="text-xs text-muted">
          <slot name="description">{{ description }}</slot>
        </p>
      </div>
    </div>
    <slot />
  </div>
</template>

<script setup lang="ts">
defineProps<{ icon: string; title: string; description?: string }>();
</script>
