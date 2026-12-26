<template>
  <NuxtLayout>
    <div class="flex flex-col h-screen">
      <Navbar @toggle-sidebar="mobileNavOpen = !mobileNavOpen" />

      <div class="flex flex-1 overflow-hidden">
        <SideMenu v-model:collapsed="sidebarCollapsed" />
        <main class="flex-1 h-full overflow-y-auto">
          <CheckListBoard />
        </main>
      </div>
    </div>

    <!-- Mobile nav drawer (portaled, lives outside the flex flow) -->
    <SideMenuDrawer v-model:open="mobileNavOpen" />

    <!-- Card editor, driven by the /card/<cardId> path. Declarative (single
         instance) so it can't double-mount the way the old useOverlay wiring
         did — that double-mount was the "card reopens / needs multiple clicks
         to close" bug. -->
    <CheckListEditModal v-if="cardModalId" :checkListId="cardModalId" v-model:open="cardModalOpen" />

    <!-- Label editor, driven by ?editlabels=true -->
    <LabelManagerModal v-model:open="labelEditorOpen" />
  </NuxtLayout>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useSync } from "~/composables/useSync";
import { useAppRoute } from "~/composables/useAppRoute";
import { useNotificationDeepLink } from "~/composables/useNotificationDeepLink";
import { useCheckListsStore } from "@/stores/checklist";
import { useUserStore } from "@/stores/user";
import { usePublicConfigStore } from "@/stores/publicConfig";
import { useEventListener } from "@vueuse/core";
import { carriesFiles } from "@/utils/imageTransfer";
import { isLocalFirstEnabled } from "@/utils/localFirst";
import { runBackgroundSync, reconcileAccount } from "@/utils/localSnapshot";
import { syncTimezoneWithDevice } from "@/utils/timezoneSync";

// This page also responds to `/card/<cardId>` and to the `/settings/*` panes
// (see aliases below). The board and the modals stay mounted across those path
// changes, so an opened card or settings pane is just a URL-reflected overlay
// on top of the board, shareable and back-button aware.
definePageMeta({
  // `/settings/:pane` is one parameterised alias rather than two literal paths
  // on purpose: an alias with no parameter counts as the same route record as
  // the page, so pushing it from "/" is a redundant navigation the router drops.
  // useAppRoute's own comment has the detail.
  alias: ["/card/:cardId", "/settings/:pane"],
  // Stable key so the board (and its FormKit drag instances) is NOT torn down
  // and rebuilt when toggling between "/" and an alias: the card editor and
  // the settings panes are overlays on top of a persistent board, not new
  // pages. Real pages would re-run the local-first boot, reconnect SSE and
  // re-fire the time zone sync every time somebody glances at their settings.
  key: () => "board",
});

// A file dropped next to a card would replace the app with the file. The cards take their
// files themselves (composables/useAddImages.ts), those events do not get here.
useEventListener(window, ["dragover", "drop"], (event: DragEvent) => {
  if (!carriesFiles(event.dataTransfer)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "none";
});

const sidebarCollapsed = ref(false);
const mobileNavOpen = ref(false);

const { connect, disconnect } = useSync();
const userStore = useUserStore();
const publicConfigStore = usePublicConfigStore();
onMounted(() => {
  if (isLocalFirstEnabled()) {
    // Local-first boot needs `me` before the count fetch / delta pull so it can
    // invalidate a stale cache left by a previous user on this browser (A1).
    void bootLocalFirst(useNuxtApp().$pinia as any);
    return;
  }
  // Legacy (flag-off) boot — call order preserved exactly.
  // Load the current user once; needed by the permission/share/notification UI.
  const mePromise = userStore.fetchMe();
  // Load server feature flags once; gates the sharing UI (P0.2).
  publicConfigStore.fetch();
  // Load the sidebar count badges once; kept fresh thereafter by useSync.
  checkListStore.fetchCounts();
  connect();
  // Keep the stored notification time zone on this device's zone (chunk T),
  // once the identity has resolved: the "device zone last seen" marker the sync
  // reads is per account, so running it before `me` would file this boot under
  // the wrong user (or under none).
  void mePromise.then(() => syncTimezoneWithDevice()).catch(() => {});
});

// Local-first boot ordering (Chunk A1). Resolve the authenticated user first,
// then reconcile the hydrated cache against it: if a different user owns the
// local state, it is dropped (snapshot + cursor + outbox) BEFORE the sidebar
// counts fetch, the SSE connect, and the background delta pull run — so none of
// them operate on the previous user's cursor or queued writes.
async function bootLocalFirst(pinia: any): Promise<void> {
  // Independent of identity — gates the sharing UI (P0.2); fire it early.
  publicConfigStore.fetch();
  const me = await userStore.fetchMe();
  if (me?.id) {
    await reconcileAccount(pinia, me.id).catch(() => {});
  }
  // Load the sidebar count badges once; kept fresh thereafter by useSync.
  checkListStore.fetchCounts();
  connect();
  // Advance the sync cursor in the background (best-effort; no-op offline). The
  // board already rendered from the hydrated snapshot (WI-10).
  runBackgroundSync(pinia).catch(() => {});
  // Keep the stored notification time zone on this device's zone (chunk T).
  // After the account reconcile above, so a boot that drops a previous user's
  // cache does not write their zone under the new session, and fire-and-forget:
  // a convenience write nothing else waits on.
  void syncTimezoneWithDevice();
  // (Only writes when this device's own zone has changed since the last sync,
  // so a zone picked in the settings dialog survives a reload. See the module.)
}
onUnmounted(disconnect);

const { cardId, editLabels, closeCard, closeLabelEditor } = useAppRoute();
const checkListStore = useCheckListsStore();

// --- Card editor modal, driven by the /card/<cardId> path ------------------
// The URL is the single source of truth. `cardModalId` retains the last id so
// the modal content stays valid during the close animation (cardId goes null
// before the leave transition finishes).
const cardModalId = ref(cardId.value);
watch(cardId, async (id) => {
  if (!id) return;
  cardModalId.value = id;
  // Make sure the card exists in the store before showing it — supports
  // deep-linking / sharing a card that isn't on the current page yet.
  await checkListStore.fetch(id).catch(() => {});
});

const cardModalOpen = computed({
  get: () => !!cardId.value,
  set: (open) => {
    // Only the user closing the modal (open=false) drives a route change.
    if (!open) closeCard();
  },
});

// --- Email deep links: /?card=<cl_id>&n=<notification_id> (E5) --------------
// Notification mail links here. `?card=` becomes the app's own card route and
// `?n=` marks that one notification read, once the card is really on screen.
// "On screen" is the overlay open *and* its card resolved in the store, so a
// card still being fetched does not count as read.
const cardRendered = computed(
  () => cardModalOpen.value && !!cardModalId.value && !!checkListStore.get(cardModalId.value)
);
useNotificationDeepLink(cardRendered);

// --- Label editor modal, driven by ?editlabels=true ------------------------
const labelEditorOpen = computed({
  get: () => editLabels.value,
  set: (open) => {
    if (!open) closeLabelEditor();
  },
});
</script>

<style scoped></style>
