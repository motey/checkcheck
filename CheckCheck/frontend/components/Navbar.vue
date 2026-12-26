<template>
  <div
    class="sticky z-50 top-0 w-full border-b border-default bg-default/75 backdrop-blur"
    style="padding-top: env(safe-area-inset-top)"
  >
    <div class="flex items-center gap-2 px-3 h-14">
      <!-- Hamburger: mobile only -->
      <UButton
        class="md:hidden shrink-0"
        variant="ghost"
        color="neutral"
        icon="i-lucide-menu"
        aria-label="Open menu"
        @click="emit('toggleSidebar')"
      />

      <!-- Hidden on mobile: the amber logo tile read as a tappable button next
           to the create button and confused first-time users. Branding still
           lives in the slide-menu drawer header. Shown from md up. -->
      <Logo class="shrink-0 hidden md:flex" />

      <div class="flex-1 flex justify-center min-w-0">
        <CreateCheckListBox />
      </div>

      <div class="flex items-center gap-1 shrink-0">
        <SyncStatusIndicator />
        <NotificationBell />

        <UDropdownMenu
          :items="userMenuItems"
          :content="{ align: 'end' }"
          :ui="{ content: 'min-w-56' }"
        >
          <UButton
            variant="ghost"
            color="neutral"
            data-testid="user-menu"
            aria-label="User menu"
            class="p-1"
          >
            <UAvatar :text="initials" size="sm" />
          </UButton>

          <template #content-top>
            <div class="px-2 py-1.5 border-b border-default">
              <p v-if="displayName" class="text-sm font-medium text-highlighted truncate">{{ displayName }}</p>
              <p v-if="email" class="text-xs text-muted truncate">{{ email }}</p>
            </div>
            <div class="flex items-center justify-between gap-2 px-2 py-1.5 border-b border-default">
              <span class="text-sm text-muted">Theme</span>
              <ColorModeSwitch />
            </div>
          </template>

          <template #notification-settings-leading>
            <UIcon name="i-lucide-bell-ring" class="size-5 shrink-0 text-muted" />
          </template>
          <template #notification-settings-label>
            <span data-testid="menu-notification-settings">Notifications</span>
            <span v-if="!online" class="ml-1 text-xs text-muted">(offline)</span>
          </template>

          <template #api-keys-leading>
            <UIcon name="i-lucide-key-round" class="size-5 shrink-0 text-muted" />
          </template>
          <template #api-keys-label>
            <span data-testid="menu-api-keys">API keys</span>
          </template>

          <template #images-leading>
            <UIcon name="i-lucide-images" class="size-5 shrink-0 text-muted" />
          </template>
          <template #images-label>
            <span data-testid="menu-images">Image storage</span>
          </template>

          <template #logout-leading>
            <UIcon name="i-lucide-log-out" class="size-5 shrink-0 text-error" />
          </template>
          <template #logout-label>
            <span data-testid="logout-button">Logout</span>
            <span v-if="!online" class="ml-1 text-xs text-muted">(offline)</span>
          </template>
        </UDropdownMenu>
      </div>
    </div>

    <!-- The panes are places: the URL is the single source of truth and the
         modals mount once (declarative v-model:open, so they can't
         double-dialog). Every close path (the close button, Escape, a backdrop
         click) lands in the setter below and therefore in closeSettings(),
         because a dialog that closes while the URL still names it cannot be
         reopened without navigating away first. -->
    <ApiKeysModal v-model:open="apiKeysOpen" />
    <NotificationSettingsModal v-model:open="notificationSettingsOpen" />
    <ImageStorageModal v-model:open="imagesOpen" />
  </div>
</template>

<script setup lang="ts">
import type { DropdownMenuItem } from "@nuxt/ui";
import { useUserStore } from "@/stores/user";
import { usePublicConfigStore } from "@/stores/publicConfig";
import { useConnectivity } from "@/composables/useConnectivity";
import { useAppRoute, type SettingsPane } from "~/composables/useAppRoute";
import { isLocalFirstEnabled } from "@/utils/localFirst";
import { clearLocalState } from "@/utils/localSnapshot";
import { unregisterPushOnLogout } from "@/utils/pushLifecycle";

const emit = defineEmits<{ toggleSidebar: [] }>();

// Logout stays online-only (WI-12/WI-13): it must reach the server to invalidate
// the session, and it hard-navigates to /login — doing that offline would strand
// the user on a dead login page and drop their still-usable cached board. The
// offline-auth grace keeps them working; disabling logout keeps them there.
const { online } = useConnectivity();

const userStore = useUserStore();
const me = computed(() => userStore.me);
const displayName = computed(() => me.value?.display_name ?? "");
const email = computed(() => me.value?.email ?? "");

const initials = computed(() => {
  const source = displayName.value || email.value;
  if (!source) return "?";
  const parts = source.trim().split(/[\s@._-]+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
});

// The settings panes are URL-reflected places (/settings/notifications,
// /settings/api-keys, /settings/images), so no component holds a boolean for one: these
// computeds read the route and their setters navigate.
const { settingsPane, openSettings, closeSettings } = useAppRoute();

function paneModel(pane: SettingsPane) {
  return computed({
    get: () => settingsPane.value === pane,
    set: (open: boolean) => {
      // Only the user closing the dialog drives a route change; opening is
      // already what put the pane in the URL. And only the pane that is really
      // on screen may act on it: the dialogs are mounted at all times and share
      // one closeSettings(), so a stray `update:open=false` from the closed one
      // (Reka emits on mount and on teardown) would otherwise close whichever
      // pane had just opened, leaving the URL back at "/" a frame later.
      if (!open && settingsPane.value === pane) closeSettings();
    },
  });
}
const apiKeysOpen = paneModel("api-keys");
const notificationSettingsOpen = paneModel("notifications");
const imagesOpen = paneModel("images");

// Notifications only exist where sharing does (nothing else emits any), so the
// entry follows the same feature gate as the bell itself: an instance with
// sharing off has no preferences worth a dialog.
const publicConfig = usePublicConfigStore();

const userMenuItems = computed(
  () =>
    [
      ...(publicConfig.sharingEnabled
        ? [
            {
              label: "Notifications",
              slot: "notification-settings" as const,
              // Deliberately NOT disabled offline: the dialog opens and explains
              // that its controls need a connection (WI-12), which is more use
              // than a menu entry that does nothing.
              onSelect: () => openSettings("notifications"),
            },
          ]
        : []),
      {
        label: "API keys",
        slot: "api-keys" as const,
        onSelect: () => openSettings("api-keys"),
      },
      ...(publicConfig.imagesEnabled
        ? [{ label: "Image storage", slot: "images" as const, onSelect: () => openSettings("images") }]
        : []),
      {
        label: "Logout",
        slot: "logout" as const,
        color: "error" as const,
        disabled: !online.value,
        onSelect: logout,
      },
    ] satisfies DropdownMenuItem[]
);

async function logout() {
  const { $checkapi } = useNuxtApp();
  // Take this device's push subscription with the session (N5, finding 5.2):
  // otherwise A's card names, actor names and reminder text keep landing on the
  // lock screen of a browser B is now using, which is a more exposed surface
  // than a mail sitting in an inbox app. Before the logout POST, because
  // deleting the server row needs the cookie that POST is about to invalidate;
  // best-effort and time-boxed inside, so logout never hangs on a push service.
  await unregisterPushOnLogout().catch(() => {});
  try {
    await $checkapi("/api/auth/logout", { method: "POST" });
  } catch {
    // Session may already be invalid; navigate to login regardless.
  }
  // Wipe this user's local-first cache (snapshot + cursor + outbox) so the next
  // user to log in on this browser doesn't inherit it (Chunk A1). Best-effort —
  // the boot-time reconcile is the backstop if this fails.
  if (isLocalFirstEnabled()) {
    await clearLocalState().catch(() => {});
  }
  // ?logout=1 suppresses OIDC AUTO_LOGIN so the user lands on the login form
  // instead of being bounced straight back into their still-active SSO session.
  window.location.href = "/login?logout=1";
}
</script>

<style scoped></style>
