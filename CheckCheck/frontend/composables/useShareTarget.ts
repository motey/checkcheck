import { computed } from "vue";
import { useCheckListsStore } from "@/stores/checklist";
import { useCheckListsLabelStore } from "@/stores/label";
import { useLabelShareStore } from "@/stores/labelShare";
import { useShareStore } from "@/stores/share";

/** What the people and group parts of the share dialogs work on: a card or a label. */
export type ShareTarget = { kind: "card" | "label"; id: string };

/** Somebody with access of their own, an individual share or one through a group. */
export type PersonShare = {
  user_id: string;
  name: string;
  permission: SharePermission;
  status: string;
  via_group: string | null;
};

/** Somebody who has access to a card because it is in a shared label. */
export type LabelAccess = {
  user_id: string;
  name: string;
  permission: SharePermission;
  labelName: string;
};

/**
 * One interface over the shares of a card (stores/share.ts) and of a label
 * (stores/labelShare.ts). The two differ in one point only: a card also
 * lists people who have access through a shared label, which can only be changed on the
 * label.
 */
export function useShareTarget(target: () => ShareTarget) {
  const cardShares = useShareStore();
  const labelShares = useLabelShareStore();
  const cards = useCheckListsStore();
  const labels = useCheckListsLabelStore();

  const id = computed(() => target().id);
  const store = computed(() => (target().kind === "label" ? labelShares : cardShares));

  /** How texts call the target. */
  const noun = computed(() => (target().kind === "label" ? "label" : "list"));

  const ownerId = computed(() =>
    target().kind === "label" ? labels.getLabel(id.value)?.owner_id : cards.get(id.value)?.owner_id
  );

  const people = computed<PersonShare[]>(() => {
    if (target().kind === "label") {
      return labelShares.sharesFor(id.value).map((s) => ({
        user_id: s.user_id,
        name: personName(s),
        permission: s.permission,
        status: s.status,
        via_group: s.via_group ?? null,
      }));
    }
    return cardShares.sharesFor(id.value).flatMap((s) =>
      s.direct_permission
        ? {
            user_id: s.user_id,
            name: personName(s),
            permission: s.direct_permission,
            status: s.direct_status ?? "accepted",
            via_group: s.via_group ?? null,
          }
        : []
    );
  });

  const labelAccess = computed<LabelAccess[]>(() =>
    target().kind === "label"
      ? []
      : cardShares.sharesFor(id.value).flatMap((s) =>
          s.via_label
            ? {
                user_id: s.user_id,
                name: personName(s),
                permission: s.via_label.permission,
                labelName: s.via_label.display_name,
              }
            : []
        )
  );

  const groups = computed(() => store.value.groupSharesFor(id.value));

  return {
    noun,
    ownerId,
    people,
    labelAccess,
    groups,
    /** Read both lists. Only the owner may (403 otherwise). */
    load: () =>
      Promise.all([
        store.value.listShares(id.value).catch(() => {}),
        store.value.listGroupShares(id.value).catch(() => {}),
      ]),
    upsertShare: (userId: string, permission: SharePermission): Promise<unknown> =>
      store.value.upsertShare(id.value, userId, permission),
    revokeShare: (userId: string) => store.value.revokeShare(id.value, userId),
    upsertGroupShare: (group: string, permission: SharePermission) =>
      store.value.upsertGroupShare(id.value, group, permission),
    revokeGroupShare: (group: string) => store.value.revokeGroupShare(id.value, group),
  };
}

function personName(s: { user_id: string; user_name?: string | null; display_name?: string | null }): string {
  return s.display_name || s.user_name || s.user_id;
}
