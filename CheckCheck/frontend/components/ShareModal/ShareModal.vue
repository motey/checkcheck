<template>
  <ShareModalFrame
    :title="title"
    :description="description"
    offline-text="Sharing changes need a connection. Reconnect to invite people, manage access, or create links."
    @close="emit('close')"
  >
    <!-- Owner: full management ------------------------------------------
         Each section below is a *separate, independent* way to share — the
         owner can use any one of them on its own; none requires the others.
         Keeping them in distinct bordered boxes (rather than one long form)
         makes that "or" relationship obvious.

         Offline (WI-12): the whole management area goes `inert` so no share
         mutation can be triggered; the banner above says why. -->
    <div
      v-if="isOwner"
      :inert="!online"
      :class="['flex flex-col gap-6', { 'opacity-50 pointer-events-none': !online }]"
    >
      <ShareModalPeopleAndGroups
        ref="peopleAndGroups"
        :target="{ kind: 'card', id: checkListId }"
        people-description="Share with individual people and choose what each one can do."
      />

      <ShareModalSection
        v-if="publicConfig.publicLinksEnabled"
        icon="i-lucide-link"
        title="Create a public link"
        description="Anyone with the link can open this list anonymously — no account needed."
      >
        <ShareModalPublicLinks
          :check-list-id="checkListId"
          :can-add-collaborator="publicConfig.userSearchEnabled"
          @add-collaborator="startCollaboratorSearch"
        />
      </ShareModalSection>

      <!-- Advanced: transfer ownership (not a "way to share" — set apart) -->
      <ShareModalSection icon="i-lucide-crown" title="Transfer ownership">
        <template #description>
          Hand this list to another collaborator. You'll be demoted to an
          <strong>edit</strong> collaborator and lose owner controls.
        </template>
        <ShareModalTransferOwnership :check-list-id="checkListId" />
      </ShareModalSection>
    </div>

    <!-- Non-owner: collaborator notice + leave --------------------------
         The collaborator list endpoint (GET /shares) is owner-only, so a
         non-owner can't be shown "People with access". We just confirm
         access and offer to leave. -->
    <template v-else>
      <p class="text-sm text-muted">
        You're a collaborator on this list with
        <strong>{{ card?.my_permission ?? "view" }}</strong> access. Only the
        owner can manage who it's shared with.
      </p>
      <p v-if="labelNames" class="text-sm text-muted" data-testid="share-from-label">
        You see this list because of the shared label {{ labelNames }}.
      </p>

      <div class="border-t border-default pt-4">
        <UButton
          color="error"
          variant="soft"
          icon="i-lucide-log-out"
          :loading="leaving"
          :disabled="!online"
          block
          @click="leaveList"
        >
          Leave list
        </UButton>
        <p class="mt-2 text-xs text-muted">{{ leaveHint }}</p>
      </div>
    </template>
  </ShareModalFrame>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { useCheckListsStore } from "@/stores/checklist";
import { useShareStore } from "@/stores/share";
import { useUserStore } from "@/stores/user";
import { usePublicConfigStore } from "@/stores/publicConfig";
import { sharedLabelsOfCard } from "@/utils/labelRules";
import { httpStatusOf } from "@/utils/outbox";

const props = defineProps({
  checkListId: {
    type: String,
    required: true,
  },
});

// Overlay components close (and resolve the open() promise) by emitting `close`.
const emit = defineEmits<{ close: [] }>();

const checkListsStore = useCheckListsStore();
const shareStore = useShareStore();
const userStore = useUserStore();
const publicConfig = usePublicConfigStore();
const toast = useToast();
const { isOwner: isOwnerOf } = usePermissions();
const { online } = useConnectivity();

const card = computed(() => checkListsStore.get(props.checkListId));
const isOwner = computed(() => isOwnerOf(card.value));

const title = computed(() =>
  isOwner.value ? "Share this list" : "List collaborators"
);
const description = computed(() =>
  isOwner.value
    ? "Invite people, share with a group, or create a public link — use whichever you need."
    : "People with access to this list."
);

onMounted(() => {
  // Record the open checklist so useSync can refresh this list on share SSE.
  shareStore.setOpen(props.checkListId);
});

onUnmounted(() => {
  shareStore.setOpen(null);
});

// The public-link block's internal-address hint ("that looks like a colleague")
// points at the collaborator box, so it has to actually get there: scroll it
// into view and start the search from the address's local part. Searching for a
// whole email address would never match — the user search deliberately does not
// look at email, so that it cannot be used to test whether an address has an
// account here.
const peopleAndGroups = ref<{ startSearch: (term: string) => void } | null>(null);
function startCollaboratorSearch(term: string) {
  peopleAndGroups.value?.startSearch(term);
}

// The shared labels that give the user this card. Leaving the card itself does not end
// that access, so say where it comes from.
const labelNames = computed(() =>
  card.value ? sharedLabelsOfCard(card.value).map((l) => `“${l.display_name}”`).join(", ") : ""
);
const leaveHint = computed(() => {
  if (!online.value) return "You're offline — reconnect to leave this list.";
  if (labelNames.value) return "You keep seeing this list as long as it is in the label.";
  return "You'll lose access to this list. The owner can re-share it with you later.";
});

const leaving = ref(false);
async function leaveList() {
  const myId = userStore.myId;
  if (!myId) return;
  leaving.value = true;
  try {
    await shareStore.revokeShare(props.checkListId, myId);
    // The backend pins `checklist_deleted` to us, so useSync removes the card
    // from the grid — just close the modal.
    toast.add({
      title: "You left the list",
      description: labelNames.value ? `You still see it through the label ${labelNames.value}.` : undefined,
      color: "success",
    });
    emit("close");
  } catch (error) {
    // 409: there is no share of the user's own, only the one through the label.
    const viaLabel = httpStatusOf(error) === 409;
    toast.add({
      title: "Could not leave the list",
      description: viaLabel ? "You see it through a shared label. That can only be changed on the label." : undefined,
      color: "error",
    });
  } finally {
    leaving.value = false;
  }
}
</script>

<style scoped></style>
