// The rows of the notification bell: what they say and where a click leads.
import { describe, it, expect } from "vitest";
import { notificationMessage, notificationTarget } from "@/utils/notificationText";

const n = (type: string, payload: any = null, cl_id: string | null = null): any => ({ type, payload, cl_id });
const ben = { actor_display_name: "Ben" };

describe("notificationMessage", () => {
  it.each([
    ["card_shared", { ...ben, checklist_name: "Food" }, 'Ben shared "Food" with you'],
    ["card_invited", { ...ben, checklist_name: "Food" }, 'Ben invited you to "Food"'],
    ["label_shared", { ...ben, label_name: "Home" }, 'Ben shared the label "Home" with you'],
    ["label_invited", { ...ben, label_name: "Home" }, 'Ben invited you to the label "Home"'],
    ["label_shared", { actor_user_name: "ben1", label_name: "Home" }, 'ben1 shared the label "Home" with you'],
    ["label_invited", null, "Someone invited you to a label"],
    ["reminder_due", { checklist_name: "Food", note: " buy milk " }, 'Reminder about "Food": buy milk'],
    ["something_new", null, "Update on a list"],
  ])("%s", (type, payload, text) => {
    expect(notificationMessage(n(type, payload))).toBe(text);
  });
});

describe("notificationTarget", () => {
  it("is the card, or the label if there is no card", () => {
    expect(notificationTarget(n("card_shared", null, "c1"))).toEqual({ cardId: "c1" });
    expect(notificationTarget(n("label_shared", { label_id: "l1" }))).toEqual({ labelId: "l1" });
    expect(notificationTarget(n("label_invited", { label_id: "l1" }))).toEqual({ labelId: "l1" });
    expect(notificationTarget(n("label_invited"))).toBeNull();
  });
});
