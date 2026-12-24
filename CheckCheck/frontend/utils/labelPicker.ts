import { isPrivateChip, isSharedLabel, mayAttachLabel, mayRemoveLabel, type LabelRuleCard } from "@/utils/labelRules";

// What the label picker of a card lists: the labels on the card, and those the user may
// put on it. The rules themselves are in utils/labelRules.ts.

export type PickerEntry = {
  label: LabelType;
  /** On the card, and not the user's to remove. */
  fixed: boolean;
  /** What the user has to know about it before or after attaching. */
  hint: "will-share" | "shares" | "private" | "fixed" | null;
};

export function pickerEntries(
  card: LabelRuleCard,
  labels: LabelType[]
): { entries: PickerEntry[]; hiddenHint: string | null } {
  const attached = new Set((card.labels ?? []).map((l) => l.id));
  const entries: PickerEntry[] = [];
  let hidden = false;
  for (const label of labels) {
    const shared = isSharedLabel(label);
    if (!attached.has(label.id)) {
      if (mayAttachLabel(card, label)) entries.push({ label, fixed: false, hint: shared ? "will-share" : null });
      else hidden = true;
      continue;
    }
    const fixed = !mayRemoveLabel(card, label.id);
    const hint = fixed ? "fixed" : !shared ? null : isPrivateChip(card, label.id) ? "private" : "shares";
    entries.push({ label, fixed, hint });
  }
  let hiddenHint: string | null = null;
  if (hidden) {
    hiddenHint =
      card.my_permission === "owner"
        ? "Labels shared with you without edit rights are not listed."
        : "Only the owner of a card can add it to a shared label.";
  }
  return { entries, hiddenHint };
}
