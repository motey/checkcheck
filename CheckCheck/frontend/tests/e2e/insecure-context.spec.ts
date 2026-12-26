/**
 * Without https, browsers offer `crypto.randomUUID` on localhost only. The suite runs on
 * localhost, so it is taken away here to be in the place of a phone in the local network.
 */
import { test, expect } from "@playwright/test";

test("cards and items can be added without crypto.randomUUID", async ({ page }) => {
  await page.addInitScript(() => {
    delete (Crypto.prototype as Partial<Crypto>).randomUUID;
  });
  await page.goto("/");
  expect(await page.evaluate(() => typeof crypto.randomUUID)).toBe("undefined");
  const created = page.waitForResponse((r) => r.request().method() === "POST" && /\/api\/checklist(\?|$)/.test(r.url()));
  await page.locator("[data-testid=new-card-button]").click();
  const response = await created;
  expect(response.ok()).toBeTruthy();
  const { id } = await response.json();
  try {
    const dialog = page.locator('[role="dialog"]:has(.checklist)');
    await dialog.getByText("Add new item").click();
    await expect(dialog.locator("[data-testid=item-row]")).toHaveCount(1);
    await expect
      .poll(async () => (await (await page.request.get(`/api/checklist/${id}/item`)).json()).items.length)
      .toBe(1);
  } finally {
    await page.request.delete(`/api/checklist/${id}`);
  }
});
