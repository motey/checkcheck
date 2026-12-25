// Label invites (issue #50): the server asks the recipient before a shared label counts.
// Runs only in the invite mode, like invites.spec.ts:
//
//     SHARING_REQUIRE_INVITE_ACCEPT=1 ./run_e2e_tests.sh invites
import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import {
  attach,
  cardOnBoard,
  closeSession,
  createCard,
  createLabel,
  loginAsTestUser,
  shareLabel,
  sidebarLabel,
} from "./helpers/labels";

test.describe("label invites", () => {
  test.skip(
    !process.env.SHARING_REQUIRE_INVITE_ACCEPT,
    "requires SHARING_REQUIRE_INVITE_ACCEPT=1 (run: SHARING_REQUIRE_INVITE_ACCEPT=1 ./run_e2e_tests.sh invites)"
  );
  test.setTimeout(30_000);

  const cleanup: string[] = [];
  let secondCtx: BrowserContext | null = null;

  test.afterEach(async ({ page }) => {
    for (const path of cleanup) await page.request.delete(path).catch(() => {});
    cleanup.length = 0;
    await closeSession(secondCtx);
    secondCtx = null;
    await page.goto("about:blank").catch(() => {});
  });

  /** A label with one card, shared with testuser01. */
  async function invite(page: Page) {
    const tag = Date.now();
    const label = await createLabel(page, `Invite-${tag}`);
    const card = await createCard(page, `InCard-${tag}`);
    cleanup.push(`/api/checklist/${card.id}`, `/api/label/${label.id}`);
    await attach(page, card.id, label.id);
    return { label, card, send: () => shareLabel(page, label.id, "check") };
  }

  test("appears live in the bell, Accept brings the label and its cards", async ({ page, browser }) => {
    const { ctx, page: user } = await loginAsTestUser(browser);
    secondCtx = ctx;
    const { label, card, send } = await invite(page);
    await send();

    await user.getByTestId("notification-bell").click();
    const row = user.getByTestId("label-invite-row").filter({ hasText: label.display_name });
    await expect(row).toContainText("invited you to the label", { timeout: 8_000 });
    await expect(row).toContainText("check");
    await expect(sidebarLabel(user, label.id)).toHaveCount(0);
    await expect(cardOnBoard(user, card.name)).toHaveCount(0);

    await row.getByTestId("invite-accept").click();
    await expect(row).toHaveCount(0);
    await expect(sidebarLabel(user, label.id)).toBeVisible();
    await expect(cardOnBoard(user, card.name)).toBeVisible({ timeout: 8_000 });
  });

  test("Decline in the bell, the owner sees it", async ({ page, browser }) => {
    const { label, card, send } = await invite(page);
    await send();
    // Sent before the login: the bell reads the invites when the app starts.
    const { ctx, page: user } = await loginAsTestUser(browser);
    secondCtx = ctx;
    await user.getByTestId("notification-bell").click();
    const row = user.getByTestId("label-invite-row").filter({ hasText: label.display_name });
    await row.getByTestId("invite-decline").click();
    await expect(row).toHaveCount(0);
    await expect(cardOnBoard(user, card.name)).toHaveCount(0);

    await page.goto("/?editlabels=true");
    await page.getByTestId(`label-row-${label.id}`).getByTestId("label-share").click();
    await expect(page.getByTestId("share-collaborator-row")).toContainText("declined");
  });

  test("the link in the message shows the invite on the board", async ({ page, browser }) => {
    const { label, card, send } = await invite(page);
    await send();
    const { ctx, page: user } = await loginAsTestUser(browser);
    secondCtx = ctx;
    const notifications = await (await user.request.get("/api/user/me/notifications")).json();
    const mine = notifications.find((n: any) => n.payload?.label_id === label.id);
    expect(mine?.type).toBe("label_invited");

    await user.goto(`/?label=${label.id}&n=${mine.id}`);
    const offer = user.getByTestId("board-label-invite");
    await expect(offer).toContainText(label.display_name);
    await expect(user).toHaveURL(new RegExp(`/\\?label=${label.id}$`));
    await offer.getByTestId("invite-accept").click();
    await expect(offer).toHaveCount(0);
    await expect(cardOnBoard(user, card.name)).toBeVisible({ timeout: 8_000 });
    await expect(user).toHaveURL(new RegExp(`label=${label.id}`));
  });

  test("declining on the board leads to all cards", async ({ page, browser }) => {
    const { label, send } = await invite(page);
    await send();
    const { ctx, page: user } = await loginAsTestUser(browser);
    secondCtx = ctx;
    await user.goto(`/?label=${label.id}`);
    await user.getByTestId("board-label-invite").getByTestId("invite-decline").click();
    await expect(user).not.toHaveURL(/label=/);
    await expect(user.getByTestId("board-unknown-label")).toHaveCount(0);
  });
});
