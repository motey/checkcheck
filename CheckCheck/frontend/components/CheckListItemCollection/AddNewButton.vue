<template>
    <CardPartsAddRow v-if="canEdit" @add-item="emit('addItem')" @add-heading="emit('addHeading')" />
</template>

<script setup lang="ts">
import { computed } from "vue";
import type { PropType } from "vue";

const props = defineProps({
    parentCheckList: { type: Object as PropType<CheckListType>, required: true },
})

const emit = defineEmits(["addItem", "addHeading"]);

// Adding items requires edit access (P0.1 / usePermissions).
const { can } = usePermissions();
const canEdit = computed(() => can(props.parentCheckList, "edit"));

// The parent collection creates the row so it can focus the new textarea, mirroring the
// Enter-to-add-below flow.
</script>
