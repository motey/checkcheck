// What a row of the notification bell says and where a click on it leads. The payload is
// open: it may be null and any key may be missing.

type BellNotification = Pick<NotificationReadType, "type"> &
  Partial<Pick<NotificationReadType, "cl_id" | "payload">>;

function text(n: BellNotification, key: string): string | null {
  const value = (n.payload as Record<string, unknown> | null | undefined)?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function notificationMessage(n: BellNotification): string {
  const who = text(n, "actor_display_name") ?? text(n, "actor_user_name") ?? "Someone";
  const listName = text(n, "checklist_name");
  const labelName = text(n, "label_name");
  const list = listName ? `"${listName}"` : "a list";
  const label = labelName ? `the label "${labelName}"` : "a label";

  switch (n.type) {
    case "card_shared":
      return `${who} shared ${list} with you`;
    case "card_invited":
      return `${who} invited you to ${list}`;
    case "label_shared":
      return `${who} shared ${label} with you`;
    case "label_invited":
      return `${who} invited you to ${label}`;
    case "public_link_opened":
      return `${who} opened the public link for ${list}`;
    case "reminder_due": {
      // No actor: a reminder is something you set for yourself. The note leads when there
      // is one, as in the mail subject: it is the only part the user wrote themselves.
      const note = text(n, "note");
      return note ? `Reminder about ${list}: ${note}` : `Reminder about ${list}`;
    }
    default:
      return `Update on ${list}`;
  }
}

/** The card or the label a notification is about. For an invite, the board filtered by the
 *  label shows the invite itself (components/UnknownLabel.vue). */
export function notificationTarget(
  n: BellNotification
): { cardId: string } | { labelId: string } | null {
  if (n.cl_id) return { cardId: n.cl_id };
  const labelId = text(n, "label_id");
  return labelId ? { labelId } : null;
}
