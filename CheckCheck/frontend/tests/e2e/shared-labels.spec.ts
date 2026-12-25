// Shared labels (issue #50) in the interface: share, see, contribute and revoke in two
// sessions, the label picker, offline attach, and a new card on a filtered board. Invites
// are in label-invites.spec.ts, they need another server setting.
import { test, expect, type Browser, type BrowserContext, type Page } from "@playwright/test";
import {
  TEST_USER,
  attach,
  cardOnBoard,
  closeSession,
  createCard,
  createLabel,
  loginAsTestUser,
  serverLabels,
  shareLabel,
  sidebarLabel,
} from "./helpers/labels";
import { waitForSyncLive } from "./helpers/sync";

test.skip(!!process.env.SHARING_REQUIRE_INVITE_ACCEPT, "a share needs no answer here");

test.describe("shared labels", () => {
  test.setTimeout(30_000);

  const cleanup: { page: Page; path: string }[] = [];
  let secondCtx: BrowserContext | null = null;

  test.afterEach(async ({ page }) => {
    for (const { page: owner, path } of cleanup) await owner.request.delete(path).catch(() => {});
    cleanup.length = 0;
    await closeSession(secondCtx);
    secondCtx = null;
    await page.goto("about:blank").catch(() => {});
  });

  async function label(page: Page, name: string) {
    const created = await createLabel(page, name);
    cleanup.push({ page, path: `/api/label/${created.id}` });
    return created;
  }
  async function card(page: Page, name: string, labelId?: string) {
    const created = await createCard(page, name);
    cleanup.push({ page, path: `/api/checklist/${created.id}` });
    if (labelId) await attach(page, created.id, labelId);
    return created;
  }
  async function secondSession(browser: Browser) {
    const { ctx, page } = await loginAsTestUser(browser);
    secondCtx = ctx;
    return page;
  }

  test("share in the dialog, see, contribute, revoke", async ({ page, browser }) => {
    const tag = Date.now();
    const food = await label(page, `Food-${tag}`);
    const first = await card(page, `First-${tag}`, food.id);
    const user = await secondSession(browser);

    // ── The owner shares the label from the sidebar. The button is not part of the filter link.
    await page.goto("/");
    const shareButton = page.locator("aside").getByTestId(`sidebar-label-share-${food.id}`);
    await expect(shareButton).toHaveAttribute("title", "Share this label");
    await shareButton.click();
    await expect(page).toHaveURL("/");
    const dialog = page.getByRole("dialog").filter({ hasText: "Share the label" });
    await expect(dialog.getByTestId("label-share-visible")).toHaveText("1 card will become visible.");
    await expect(dialog.getByTestId("label-share-private")).toHaveCount(0);
    await expect(dialog.getByText("Create a public link")).toHaveCount(0);
    await expect(dialog.getByText("Transfer ownership")).toHaveCount(0);
    await dialog.getByPlaceholder("Search people by name").fill(TEST_USER.username);
    await dialog.getByRole("button", { name: "Add" }).first().click();
    const row = dialog.getByTestId("share-collaborator-row").filter({ hasText: TEST_USER.displayName });
    await expect(row).toBeVisible();
    // The live event reaches the owner too.
    await expect(dialog.getByTestId("label-share-visible")).toHaveText(
      "1 card is visible to everyone in this label."
    );

    // ── The recipient sees label and card, without a reload.
    await expect(cardOnBoard(user, first.name)).toBeVisible({ timeout: 8_000 });
    await expect(sidebarLabel(user, food.id)).toContainText(food.display_name);
    await expect(user.getByTestId(`sidebar-label-shared-${food.id}`)).toBeVisible();
    await expect(user.getByTestId(`sidebar-label-share-${food.id}`)).toHaveCount(0);
    await expect(shareButton).toHaveAttribute("title", "Shared. Manage who has access");

    // ── The recipient puts an own card into the label, with the picker.
    const second = await card(user, `Second-${tag}`);
    await cardOnBoard(user, second.name).getByTestId("card-title").click();
    await user.getByRole("dialog").getByTestId("label-picker").click();
    const panel = user.getByTestId("label-picker-panel");
    await expect(panel.getByText("Everyone in this label will see the card").first()).toBeVisible();
    await panel.getByRole("checkbox", { name: food.display_name }).click();
    await expect(panel.getByText("Everyone in this label sees the card")).toBeVisible();
    await expect(cardOnBoard(page, second.name)).toHaveCount(1, { timeout: 8_000 });

    // ── The card dialog of the owner names the label, without controls.
    await page.goto(`/card/${first.id}`);
    await page.getByRole("dialog").getByTestId("share-button").click();
    const cardDialog = page.getByRole("dialog").filter({ hasText: "Share this list" });
    const viaLabel = cardDialog.getByTestId("share-via-label-row");
    await expect(viaLabel).toContainText(`via label “${food.display_name}”`);
    await expect(viaLabel.getByRole("button")).toHaveCount(0);
    await expect(viaLabel.getByRole("combobox")).toHaveCount(0);
    await expect(cardDialog.getByTestId("share-collaborator-row")).toHaveCount(0);

    // ── Revoke: both lose what they saw through the label.
    await page.goto("/?editlabels=true");
    await page.getByTestId(`label-row-${food.id}`).getByTestId("label-share").click();
    await row.getByRole("button", { name: "Remove" }).click();
    await expect(row).toHaveCount(0);
    await expect(sidebarLabel(user, food.id)).toHaveCount(0, { timeout: 8_000 });
    await expect(cardOnBoard(user, first.name)).toHaveCount(0);
    await expect(cardOnBoard(page, second.name)).toHaveCount(0, { timeout: 8_000 });
    await expect.poll(() => serverLabels(user, second.id)).toEqual([]);
    for (const p of [page, user]) await expect(p.getByText(/Error 4\d\d/)).toHaveCount(0);
  });

  test("a label of somebody else cannot be edited, and leaving asks first", async ({ page, browser }) => {
    const tag = Date.now();
    const food = await label(page, `Leave-${tag}`);
    const theirs = await card(page, `Theirs-${tag}`, food.id);
    await shareLabel(page, food.id, "view");
    const user = await secondSession(browser);
    await expect(cardOnBoard(user, theirs.name)).toBeVisible();

    await user.goto("/?editlabels=true");
    const row = user.getByTestId(`label-row-${food.id}`);
    await expect(row.getByTestId("label-shared-by")).toContainText("shared by");
    await expect(row.getByRole("textbox")).toHaveCount(0);
    await expect(row.getByTestId("label-delete")).toHaveCount(0);
    await expect(row.getByTestId("label-share")).toHaveCount(0);
    await expect(row.locator(".label-item-drag-handle")).toBeVisible();

    await row.getByTestId("label-leave").click();
    await expect(row.getByTestId("label-confirm")).toBeVisible();
    await row.getByRole("button", { name: "Cancel" }).click();
    await expect(row.getByTestId("label-confirm")).toHaveCount(0);
    await row.getByTestId("label-leave").click();
    await row.getByTestId("label-confirm-yes").click();
    await expect(row).toHaveCount(0, { timeout: 8_000 });
    await expect(cardOnBoard(user, theirs.name)).toHaveCount(0);
  });

  test("an archived card of a shared label can be restored, not deleted", async ({ page, browser }) => {
    const tag = Date.now();
    const food = await label(page, `Archive-${tag}`);
    const theirs = await card(page, `Archived-${tag}`, food.id);
    await shareLabel(page, food.id, "edit");
    const user = await secondSession(browser);
    await cardOnBoard(user, theirs.name).getByTestId("card-title").click();
    await user.getByRole("dialog").getByTestId("card-archive").click();
    await expect(cardOnBoard(user, theirs.name)).toHaveCount(0);

    await user.goto("/?archived=true");
    await cardOnBoard(user, theirs.name).getByTestId("card-title").click();
    const editor = user.getByRole("dialog");
    await expect(editor.getByTestId("card-restore")).toBeVisible();
    await expect(editor.getByTestId("card-delete-forever")).toHaveCount(0);
  });

  test("a label on the card of somebody else stays a private chip", async ({ page, browser }) => {
    const tag = Date.now();
    const user = await secondSession(browser);
    const theirs = await card(user, `Private-${tag}`);
    await user.request.put(`/api/checklist/${theirs.id}/shares/${(await me(page)).id}`, {
      data: { permission: "edit" },
    });
    const food = await label(page, `Mine-${tag}`);
    await attach(page, theirs.id, food.id);
    await shareLabel(page, food.id, "edit");

    await page.goto(`/card/${theirs.id}`);
    const editor = page.getByRole("dialog");
    await expect(editor.getByTestId(`label-chip-${food.id}`)).toContainText("only visible to you");
    await editor.getByTestId("label-picker").click();
    await expect(page.getByTestId("label-picker-panel").getByText("Only visible to you")).toBeVisible();

    await page.goto("/?editlabels=true");
    await page.getByTestId(`label-row-${food.id}`).getByTestId("label-share").click();
    await expect(page.getByTestId("label-share-private")).toContainText("stays private");
    // The owner of the card does not see the label on it.
    await expect.poll(() => serverLabels(user, theirs.id)).toEqual([]);
  });

  test("a label attached offline shares the card after reconnecting", async ({ page, context, browser }) => {
    const tag = Date.now();
    const food = await label(page, `Offline-${tag}`);
    const mine = await card(page, `OfflineCard-${tag}`);
    await shareLabel(page, food.id, "view");
    const user = await secondSession(browser);
    await expect(sidebarLabel(user, food.id)).toBeVisible();

    await page.goto(`/card/${mine.id}`);
    const editor = page.getByRole("dialog");
    await expect(editor.getByTestId("label-picker")).toBeVisible();
    await waitForSyncLive(page);
    await context.setOffline(true);
    await editor.getByTestId("label-picker").click();
    const box = page.getByTestId("label-picker-panel").getByRole("checkbox", { name: food.display_name });
    await box.click();
    await expect(box).toBeChecked();
    await expect(editor.getByTestId(`label-chip-${food.id}`)).toBeVisible();
    await expect(cardOnBoard(user, mine.name)).toHaveCount(0);

    await context.setOffline(false);
    await expect(cardOnBoard(user, mine.name)).toBeVisible({ timeout: 10_000 });
    expect(await serverLabels(page, mine.id)).toEqual([food.display_name]);
  });

  for (const level of ["edit", "view"] as const) {
    test(`a new card on a board filtered by a label shared for ${level}`, async ({ page, browser }) => {
      const food = await label(page, `New-${level}-${Date.now()}`);
      await shareLabel(page, food.id, level);
      const user = await secondSession(browser);
      await sidebarLabel(user, food.id).click();
      await expect(user).toHaveURL(new RegExp(`label=${food.id}`));

      await user.getByTestId("new-card-button").click();
      await expect(user).toHaveURL(/\/card\/[0-9a-f-]+/);
      const cardId = new URL(user.url()).pathname.split("/").pop()!;
      cleanup.push({ page: user, path: `/api/checklist/${cardId}` });
      const notice = user.getByText(`Created without the label “${food.display_name}”`, { exact: true });
      if (level === "edit") {
        await expect.poll(() => serverLabels(user, cardId), { timeout: 8_000 }).toEqual([food.display_name]);
        await expect(notice).toHaveCount(0);
        // The owner of the label sees the card.
        expect((await page.request.get(`/api/checklist/${cardId}`)).ok()).toBeTruthy();
      } else {
        await expect(notice).toBeVisible();
        await expect.poll(async () => (await user.request.get(`/api/checklist/${cardId}`)).ok()).toBeTruthy();
        expect(await serverLabels(user, cardId)).toEqual([]);
      }
    });
  }

  test("the bell names the label and opens the filtered board", async ({ page, browser }) => {
    const user = await secondSession(browser);
    const food = await label(page, `Bell-${Date.now()}`);
    await shareLabel(page, food.id, "view");
    await expect(sidebarLabel(user, food.id)).toBeVisible({ timeout: 8_000 });
    await user.getByTestId("notification-bell").click();
    await user.getByTestId("notification-row").filter({ hasText: `shared the label "${food.display_name}"` }).click();
    await expect(user).toHaveURL(new RegExp(`/\\?label=${food.id}$`));
    await expect(user.getByTestId("notification-panel")).toHaveCount(0);
  });

  test("a filter for an unknown label says so and leads back to all cards", async ({ page }) => {
    await page.goto("/?label=00000000-0000-4000-8000-000000000000");
    const note = page.getByTestId("board-unknown-label");
    await expect(note).toContainText("does not exist or is not shared with you");
    await note.getByRole("button", { name: "Show all cards" }).click();
    await expect(page).not.toHaveURL(/label=/);
    await expect(note).toHaveCount(0);
  });
});

async function me(page: Page): Promise<{ id: string }> {
  return (await page.request.get("/api/user/me")).json();
}
