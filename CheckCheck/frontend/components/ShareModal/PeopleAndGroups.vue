<template>
  <!-- The parts of the share dialog that work the same for a card and a label. -->
  <ShareModalSection
    icon="i-lucide-user-plus"
    title="Invite specific people"
    :description="peopleDescription"
  >
    <ShareModalAddPeople v-if="publicConfig.userSearchEnabled" ref="addPeople" :target="target" />
    <ShareModalPeopleList :target="target" />
  </ShareModalSection>

  <ShareModalSection
    v-if="hasGroups"
    icon="i-lucide-users"
    title="Share with a group"
    description="Share with one of your groups. Everyone in it gets access, and people who join the group later get it on their next sign-in."
  >
    <ShareModalShareWithGroup :target="target" />
    <ShareModalGroupShareList :target="target" />
  </ShareModalSection>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useShareStore } from "@/stores/share";
import { usePublicConfigStore } from "@/stores/publicConfig";
import { useShareTarget, type ShareTarget } from "@/composables/useShareTarget";

const props = defineProps<{ target: ShareTarget; peopleDescription: string }>();

const shareStore = useShareStore();
const publicConfig = usePublicConfigStore();
const { groups, load } = useShareTarget(() => props.target);

// Show the group section when the owner has groups to share with, or the target is
// already shared with groups (so those stay listed/revocable even if the owner has
// since left all their groups).
const hasGroups = computed(() => (shareStore.myGroups?.length ?? 0) > 0 || groups.value.length > 0);

onMounted(() => {
  void load();
  shareStore.listMyGroups().catch(() => {});
});

const addPeople = ref<{ startSearch: (term: string) => void } | null>(null);
defineExpose({ startSearch: (term: string) => addPeople.value?.startSearch(term) });
</script>
