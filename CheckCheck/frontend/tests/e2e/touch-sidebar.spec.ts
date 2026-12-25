// The menu drawer on a phone (issue #50): sharing a label from it.
import { test, expect } from "@playwright/test";
import { TEST_USER, api, createLabel } from "./helpers/labels";

test.skip(!!process.env.SHARING_REQUIRE_INVITE_ACCEPT, "a share needs no answer here");

test("a label is shared from the menu, which makes room for the dialog", async ({ page }) => {
  const label = await createLabel(page, `Menu-${Date.now()}`);
  try {
    await page.goto("/");
    await page.getByRole("button", { name: /menu/i }).first().tap();
    const share = page.getByTestId("drawer-close").locator("xpath=ancestor::*[@role='dialog']")
      .getByTestId(`sidebar-label-share-${label.id}`);
    await share.tap();

    const dialog = page.getByRole("dialog").filter({ hasText: "Share the label" });
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId("drawer-close")).toHaveCount(0);

    // The dialog takes input: the closing drawer left no overlay or focus lock behind.
    await dialog.getByPlaceholder("Search people by name").fill(TEST_USER.username);
    await dialog.getByRole("button", { name: "Add" }).first().tap();
    await expect(
      dialog.getByTestId("share-collaborator-row").filter({ hasText: TEST_USER.displayName })
    ).toBeVisible();
  } finally {
    await api(page, "delete", `/api/label/${label.id}`);
  }
});
