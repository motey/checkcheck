<template>
  <!-- Wrapped in its own autocomplete-off form so Firefox scopes credential
       detection here and can't pair this box with the public-link password
       field elsewhere in the modal. The field also carries no login signals
       (no "user"/"username" in name, id or placeholder) for the same reason. -->
  <form ref="form" class="flex flex-col gap-2" autocomplete="off" @submit.prevent>
    <div class="flex gap-2">
      <UInput
        ref="searchField"
        v-model="query"
        class="flex-1"
        type="search"
        name="people-search"
        id="people-search"
        icon="i-lucide-search"
        placeholder="Search people by name…"
        :loading="searching"
        autocomplete="off"
        data-1p-ignore
        data-lpignore="true"
        data-testid="share-user-search"
      />
      <USelect
        v-model="level"
        :items="SHARE_LEVELS"
        class="w-28"
        data-testid="share-add-level"
      />
    </div>

    <!-- Results dropdown -->
    <ul
      v-if="query.trim().length >= 2"
      class="rounded-md border border-default divide-y divide-default"
    >
      <li v-if="searching" class="px-3 py-2 text-sm text-muted">
        Searching…
      </li>
      <li
        v-else-if="results.length === 0"
        class="px-3 py-2 text-sm text-muted"
      >
        No users found.
      </li>
      <li
        v-for="user in results"
        :key="user.id"
        class="flex items-center justify-between px-3 py-2"
      >
        <span class="text-sm">
          {{ user.display_name || user.user_name || user.id }}
          <span v-if="user.display_name && user.user_name" class="text-muted">
            @{{ user.user_name }}
          </span>
        </span>
        <UButton
          size="xs"
          icon="i-lucide-plus"
          :loading="addingId === user.id"
          label="Add"
          @click="add(user)"
        />
      </li>
    </ul>
  </form>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from "vue";
import { useDebounceFn } from "@vueuse/core";
import { useShareStore } from "@/stores/share";
import { useUserStore } from "@/stores/user";
import { useShareTarget, type ShareTarget } from "@/composables/useShareTarget";
import { SHARE_LEVELS } from "@/utils/shareLevels";

const props = defineProps<{ target: ShareTarget }>();

const shareStore = useShareStore();
const userStore = useUserStore();
const { noun, ownerId, people, upsertShare } = useShareTarget(() => props.target);
const toast = useToast();

const form = ref<HTMLFormElement | null>(null);
const searchField = ref<{ $el?: HTMLElement } | null>(null);

const query = ref("");
const level = ref<SharePermission>("edit");

/**
 * Start a search from elsewhere in the dialog, and bring the box into view.
 *
 * Called by the public-link block when somebody types a colleague's address into
 * "send this link to someone without an account": the hint's whole purpose is to
 * offer the thing they probably meant, so it has to land here rather than just
 * point.
 */
function startSearch(term: string) {
  query.value = term;
  form.value?.scrollIntoView({ behavior: "smooth", block: "center" });
  // Focus after the scroll is scheduled, so the caret sits where the user is
  // now looking and they can correct the guessed term straight away.
  nextTick(() => {
    const input = searchField.value?.$el?.querySelector?.("input");
    (input as HTMLInputElement | null)?.focus();
  });
}

defineExpose({ startSearch });
const results = ref<UserSearchResult[]>([]);
const searching = ref(false);
const addingId = ref<string | null>(null);

// Hide users who already have a share, the current user, and the owner. Somebody who sees
// a card only through a shared label can still get a share of their own.
function filterCandidates(users: UserSearchResult[]): UserSearchResult[] {
  const existing = new Set(people.value.map((s) => s.user_id));
  const myId = userStore.myId;
  return users.filter(
    (u) => u.id !== myId && u.id !== ownerId.value && !existing.has(u.id)
  );
}

const runSearch = useDebounceFn(async (q: string) => {
  searching.value = true;
  try {
    const found = await shareStore.searchUsers(q);
    // Guard against a stale response arriving after the query changed.
    if (query.value.trim() === q.trim()) results.value = filterCandidates(found);
  } finally {
    searching.value = false;
  }
}, 300);

watch(query, (q) => {
  const trimmed = q.trim();
  if (trimmed.length < 2) {
    results.value = [];
    searching.value = false;
    return;
  }
  searching.value = true;
  runSearch(trimmed);
});

async function add(user: UserSearchResult) {
  addingId.value = user.id;
  try {
    await upsertShare(user.id, level.value);
    toast.add({
      title: `Shared with ${user.display_name || user.user_name || "user"}`,
      color: "success",
    });
    // Drop the freshly-added user from the visible results.
    results.value = results.value.filter((u) => u.id !== user.id);
  } catch (err) {
    // The candidate list already filters out the owner, the current user, and
    // existing collaborators, so these 4xx branches are belt-and-suspenders
    // against a stale list / a race — but a clearer message still helps.
    // Backend: 400 = target is the owner (incl. yourself); 404 = no such user.
    const status = (err as any)?.statusCode ?? (err as any)?.response?.status;
    const title =
      status === 400
        ? `The owner already has full access to this ${noun.value}`
        : status === 404
        ? "That user could not be found"
        : "Could not share with this user";
    toast.add({ title, color: "error" });
  } finally {
    addingId.value = null;
  }
}
</script>

<style scoped></style>
