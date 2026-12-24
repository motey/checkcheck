// "New card" on a board filtered by a label: the card gets that label. Uses the
// REAL checklist + label stores with the outbox captured, so the order of the
// queued ops (create first, then attach) is checked too.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { ref } from "vue";
import { createPinia, setActivePinia } from "pinia";

const enqueue = vi.fn();
const openCard = vi.fn();
const labelFilter = ref<string | null>(null);

vi.mock("@/utils/localFirst", () => ({ isLocalFirstEnabled: () => true }));
vi.mock("@/composables/useOutbox", () => ({ useOutbox: () => ({ enqueue }) }));
vi.mock("@/stores/user", () => ({ useUserStore: () => ({ myId: "me" }) }));
vi.mock("~/composables/useAppRoute", () => ({ useAppRoute: () => ({ openCard, labelFilter }) }));

import { useCreateCheckList } from "@/composables/useCreateCheckList";
import { useCheckListsStore } from "@/stores/checklist";
import { useCheckListsItemStore } from "@/stores/checklist_item";
import { useCheckListsLabelStore } from "@/stores/label";

// Nuxt auto-imports the stores use.
vi.stubGlobal("useCheckListsStore", useCheckListsStore);
vi.stubGlobal("useCheckListsItemStore", useCheckListsItemStore);
vi.stubGlobal("useCheckListsColorSchemeStore", () => ({ getColor: () => null }));

const LABEL = { id: "lbl", display_name: "food", sort_order: 10 };

beforeEach(() => {
  setActivePinia(createPinia());
  enqueue.mockClear();
  openCard.mockClear();
  labelFilter.value = null;
  useCheckListsLabelStore().labels = [LABEL as any];
});

describe("createAndOpen", () => {
  it("attaches the filtered label, after the create", async () => {
    labelFilter.value = LABEL.id;
    const { createAndOpen, newlyCreatedCardId } = useCreateCheckList();
    await createAndOpen();

    const [card] = useCheckListsStore().checkLists;
    expect(card!.labels.map((l) => l.id)).toEqual([LABEL.id]);
    expect(useCheckListsStore().getCheckLists({ label_id: LABEL.id })).toHaveLength(1);
    expect(enqueue.mock.calls.map(([op]) => [op.entityType, op.entityId])).toEqual([
      ["checklist", card!.id],
      ["label", `${card!.id}:${LABEL.id}`],
    ]);
    expect(openCard).toHaveBeenCalledWith(card!.id);
    expect(newlyCreatedCardId.value).toBe(card!.id);
  });

  it.each([
    ["edit", true],
    ["check", false],
    ["view", false],
  ])("on a label shared with %s rights: attached %s, otherwise a notice", async (my_permission, attached) => {
    const toast = vi.fn();
    vi.stubGlobal("useToast", () => ({ add: toast }));
    useCheckListsLabelStore().labels = [{ ...LABEL, my_permission, is_shared: true } as any];
    labelFilter.value = LABEL.id;
    await useCreateCheckList().createAndOpen();

    const [card] = useCheckListsStore().checkLists;
    expect(card!.labels).toHaveLength(attached ? 1 : 0);
    expect(enqueue).toHaveBeenCalledTimes(attached ? 2 : 1);
    expect(toast).toHaveBeenCalledTimes(attached ? 0 : 1);
    expect(openCard).toHaveBeenCalledWith(card!.id);
  });

  it.each([
    ["no label filter is active", null],
    ["the filtered label does not exist (any more)", "gone"],
  ])("creates a card without a label when %s", async (_name, filter) => {
    labelFilter.value = filter;
    await useCreateCheckList().createAndOpen();

    const [card] = useCheckListsStore().checkLists;
    expect(card!.labels).toEqual([]);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(openCard).toHaveBeenCalledWith(card!.id);
  });
});
