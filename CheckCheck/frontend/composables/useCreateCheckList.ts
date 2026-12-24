import { ref } from "vue";
import { useAppRoute } from "~/composables/useAppRoute";
import { useCheckListsStore } from "@/stores/checklist";
import { useCheckListsLabelStore } from "@/stores/label";

// Module-scoped so the id of a just-created card is visible to the card editor
// that opens next. The editor autofocuses the title only for this card (a new,
// empty list wants the cursor ready); reopening an existing card must NOT focus
// a field, otherwise mobile keyboards pop up unprompted. Consumed (cleared) by
// CheckList on mount.
const newlyCreatedCardId = ref<string | null>(null);

/**
 * Shared "new list" flow. Creates an empty checklist on the server and opens it
 * in the card editor via the URL (so the freshly created card is shareable and
 * back-button aware). Reused by the navbar "+", the board empty-state CTA, and
 * the mobile FAB so the create behaviour stays in exactly one place.
 *
 * On a board filtered by a label the new card gets that label, otherwise it
 * would vanish from the board as soon as the editor closes. The other filters
 * (search text, shared, archive) do not influence new cards.
 */
export function useCreateCheckList() {
  const checkListsStore = useCheckListsStore();
  const labelStore = useCheckListsLabelStore();
  const { openCard, labelFilter } = useAppRoute();

  async function createAndOpen() {
    // Read before the first await: the filter that was active on the click counts.
    // A label id from an old link may belong to a label that no longer exists.
    const labelId = labelFilter.value;
    const label = labelId ? labelStore.getLabel(labelId) : undefined;
    const checkList = await checkListsStore.create({} as CheckListCreateType);
    if (label) {
      try {
        await labelStore.addCheckListLabel(checkList.id, label.id);
      } catch {
        // The card exists, so open it anyway. The API plugin has shown the error.
      }
    }
    newlyCreatedCardId.value = checkList.id;
    openCard(checkList.id);
  }

  return { createAndOpen, newlyCreatedCardId };
}
