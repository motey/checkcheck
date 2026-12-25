<template>
    <UButton
        size="xs"
        class="font-bold rounded-full max-w-full"
        :style="labelStyle"
        :title="hint ?? undefined"
        :trailing-icon="hint ? (isPrivate ? 'i-lucide-lock' : 'i-lucide-users') : undefined"
        :ui="{ trailingIcon: 'size-3' }"
        :data-testid="`label-chip-${label.id}`"
    >
        <span class="truncate">{{ label.display_name }}</span>
        <span v-if="hint" :class="showHint && isPrivate ? 'font-normal' : 'sr-only'">{{ hint }}</span>
    </UButton>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useColorMode } from "#imports";
import { useCheckListsLabelStore } from "@/stores/label";
import { usePublicConfigStore } from "@/stores/publicConfig";
import { isSharedLabel } from "@/utils/labelRules";

const colorMode = useColorMode();
const labelStore = useCheckListsLabelStore();
const checkListColorSchemeStore = useCheckListsColorSchemeStore();

const props = defineProps({
    // The chip as the card carries it. The label store may know a newer version.
    chip: { type: Object as PropType<LabelType>, required: true },
    // Only the user sees this chip (utils/labelRules.ts, isPrivateChip).
    isPrivate: { type: Boolean, default: false },
    // Spell the hint out instead of showing the icon only.
    showHint: { type: Boolean, default: false },
    fallbackColor: { type: Object as PropType<ChecklistColorSchemeType>, required: false },
});

const label = computed(() => labelStore.getLabel(props.chip.id) ?? props.chip);
const publicConfig = usePublicConfigStore();

/** What to know about a chip of a shared label; null for all others. */
const hint = computed(() => {
    if (!publicConfig.sharingEnabled || !isSharedLabel(label.value)) return null;
    return props.isPrivate ? "only visible to you" : "shared label";
});

const labelStyle = computed(() => {
    const colorScheme: ChecklistColorSchemeType | undefined =
        checkListColorSchemeStore.colors.find((c) => c.id === label.value?.color_id)
        ?? props.fallbackColor;
    const dark = colorMode.value === "dark";
    return {
        backgroundColor: dark ? (colorScheme?.backgroundcolor_dark_hex ?? 'transparent') : (colorScheme?.backgroundcolor_light_hex ?? 'transparent'),
        color: dark ? (colorScheme?.textcolor_dark_hex ?? 'unset') : (colorScheme?.textcolor_light_hex ?? 'unset'),
        borderColor: dark ? (colorScheme?.accentcolor_dark_hex ?? 'gray') : (colorScheme?.accentcolor_light_hex ?? 'gray'),
        borderWidth: '1px',
        paddingBlock: 'unset',
    };
});
</script>
