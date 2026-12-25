// The share dialogs of a card and a label run on one interface (composables/useShareTarget.ts).
// Real stores, only the HTTP client is a fake.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const checkapi = vi.fn();
vi.stubGlobal("useNuxtApp", () => ({ $checkapi: checkapi }));

import { useShareTarget } from "@/composables/useShareTarget";
import { useShareStore } from "@/stores/share";
import { useLabelShareStore } from "@/stores/labelShare";

const ben = { user_id: "ben", user_name: "ben", display_name: "Ben" };
const direct = { ...ben, permission: "edit", status: "accepted", direct_permission: "check", direct_status: "accepted" };
const via_label = { id: "L", display_name: "Food", permission: "edit" };

beforeEach(() => {
  setActivePinia(createPinia());
  checkapi.mockReset();
});

describe("a card", () => {
  const target = () => useShareTarget(() => ({ kind: "card", id: "C" }));

  it("lists somebody with both kinds of access twice, each with its own level", () => {
    useShareStore().shares.C = [{ ...direct, via_label } as any];
    const { people, labelAccess } = target();
    expect(people.value).toMatchObject([{ name: "Ben", permission: "check", status: "accepted" }]);
    expect(labelAccess.value).toEqual([{ user_id: "ben", name: "Ben", permission: "edit", labelName: "Food" }]);
  });

  it("does not list somebody who only comes through a label among the shares", () => {
    const only = { ...ben, permission: "edit", status: "accepted", direct_permission: null, via_label };
    useShareStore().shares.C = [only as any];
    const { people, labelAccess } = target();
    expect(people.value).toEqual([]);
    expect(labelAccess.value).toHaveLength(1);
  });

  it("keeps the access through the label when the share ends", async () => {
    useShareStore().shares.C = [{ ...direct, via_label } as any];
    const { people, labelAccess, revokeShare } = target();
    await revokeShare("ben");
    expect(people.value).toEqual([]);
    expect(labelAccess.value).toHaveLength(1);
  });

  it("removes the entry when the share was everything", async () => {
    useShareStore().shares.C = [direct as any];
    await target().revokeShare("ben");
    expect(useShareStore().shares.C).toEqual([]);
  });
});

describe("a label", () => {
  it("reads and changes the shares of the label", async () => {
    const share = { ...ben, permission: "view", status: "pending", via_group: null };
    checkapi.mockResolvedValue(share);
    const { people, labelAccess, noun, upsertShare } = useShareTarget(() => ({ kind: "label", id: "L" }));
    await upsertShare("ben", "view");
    expect(checkapi.mock.calls[0]![0]).toBe("/api/label/{label_id}/shares/{user_id}");
    expect(useLabelShareStore().sharesFor("L")).toEqual([share]);
    expect(people.value).toMatchObject([{ name: "Ben", permission: "view", status: "pending" }]);
    expect(labelAccess.value).toEqual([]);
    expect(noun.value).toBe("label");
  });
});
