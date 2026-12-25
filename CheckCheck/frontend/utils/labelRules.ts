// ── Shared labels: the rules (issue #50) ─────────────────────────────────────
//
// A label can be shared. A card is in a shared label when the OWNER OF THE CARD
// attached the label. A chip anybody else attached is private: only that user sees
// it, and the card is not shared through it. The server decides (the backend's
// api/label_share_ops.py `require_may_attach`, api/checklist_copy.py
// `_labels_for_copy`); this is the one place where the client mirrors it.
//
// Pure functions over the API rows. Fields can be missing on rows from a snapshot
// that an older app version stored; labels could not be shared then.

/** The part of a card the rules read. */
export type LabelRuleCard = Pick<CheckListType, "my_permission"> & {
  labels?: LabelType[];
  private_label_ids?: string[];
};
export type LabelRuleLabel = Pick<LabelType, "id"> & Partial<Pick<LabelType, "my_permission" | "is_shared">>;

/** The user's own order: highest `sort_order` first, labels without one last. Name and
 *  id break ties. Own and shared labels share one order (the backend's `label_order`). */
export function compareLabels(a: LabelType, b: LabelType): number {
  const none = Number(a.sort_order == null) - Number(b.sort_order == null);
  return (
    none ||
    (b.sort_order ?? 0) - (a.sort_order ?? 0) ||
    (a.display_name ?? "").localeCompare(b.display_name ?? "") ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/** Whether somebody else has the label too, as its owner or as a recipient. */
export function isSharedLabel(label: LabelRuleLabel): boolean {
  return !!label.is_shared || (label.my_permission ?? "owner") !== "owner";
}

/** Whether the user may put own cards into the label. */
export function mayAddCards(label: LabelRuleLabel): boolean {
  return ["owner", "edit"].includes(label.my_permission ?? "owner");
}

/** Whether the user may attach the label to the card. A label that is not shared goes on
 *  every card the user sees. */
export function mayAttachLabel(card: LabelRuleCard, label: LabelRuleLabel): boolean {
  return !isSharedLabel(label) || (card.my_permission === "owner" && mayAddCards(label));
}

/** Whether only the user sees this chip of the card, because the user attached it and the
 *  owner of the card did not. */
export function isPrivateChip(card: LabelRuleCard, labelId: string): boolean {
  if (card.my_permission === "owner") return false;
  return card.private_label_ids?.includes(labelId) ?? true;
}

/** Whether the user may take the label off the card: always on an own card, otherwise only
 *  a private chip. The other chips there belong to the owner of the card. */
export function mayRemoveLabel(card: LabelRuleCard, labelId: string): boolean {
  return card.my_permission === "owner" || isPrivateChip(card, labelId);
}

/** The labels a copy of the card gets. A private chip of a shared label stays behind: the
 *  copy would share what the source does not. */
export function labelsForCopy(card: LabelRuleCard): LabelType[] {
  return (card.labels ?? []).filter(
    (label) => !isSharedLabel(label) || (mayAddCards(label) && !isPrivateChip(card, label.id))
  );
}

/** The shared labels the card is in, for everybody in them. Private chips do not count. */
export function sharedLabelsOfCard(card: LabelRuleCard): LabelType[] {
  return (card.labels ?? []).filter((label) => isSharedLabel(label) && !isPrivateChip(card, label.id));
}

/** Whether the user sees the card of somebody else through a shared label. That access
 *  cannot be ended on the card, so deleting or leaving the card would not remove it. */
export function isHeldByLabel(card: LabelRuleCard): boolean {
  return card.my_permission !== "owner" && sharedLabelsOfCard(card).length > 0;
}

/** The owner's cards and chips of one label, for the share dialog. */
export type LabelCardCounts = {
  /** Cards everybody in the label sees: their owner put the label on them. */
  shared: number;
  /** How many of those the user has archived. They appear on the boards of the others. */
  archived: number;
  /** Cards of other people that only the user sees the label on. */
  private: number;
};

export function countLabelCards(
  cards: (LabelRuleCard & { position?: { archived?: boolean | null } })[],
  labelId: string
): LabelCardCounts {
  const counts: LabelCardCounts = { shared: 0, archived: 0, private: 0 };
  for (const card of cards) {
    if (!card.labels?.some((label) => label.id === labelId)) continue;
    if (isPrivateChip(card, labelId)) {
      counts.private++;
      continue;
    }
    counts.shared++;
    if (card.position?.archived) counts.archived++;
  }
  return counts;
}
