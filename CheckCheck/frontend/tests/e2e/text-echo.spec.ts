/**
 * A text that arrives from elsewhere must not be sent back. The device would overwrite a
 * newer text with it, above all when it was offline in between.
 */
import { test, expect } from "@playwright/test";
import { waitForSyncLive } from "./helpers/sync";

test("a received text is shown, but never written back", async ({ page }) => {
  const headers = { "Content-Type": "application/json" };
  const name = `Echo ${Date.now()}`;
  const card = await (await page.request.post("/api/checklist", { data: { name, text: "notes" }, headers })).json();
  const cardUrl = `/api/checklist/${card.id}`;
  const item = await (await page.request.post(`${cardUrl}/item`, { data: { text: "first" }, headers })).json();

  await page.goto(`/card/${card.id}`);
  await waitForSyncLive(page);
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("first", { exact: true })).toBeVisible();

  const sent: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "PATCH") sent.push(`${new URL(r.url()).pathname} ${r.postData()}`);
  });
  await page.request.patch(`${cardUrl}/item/${item.id}`, { data: { text: "second" }, headers });
  await page.request.patch(cardUrl, { data: { name: `${name} new`, text: "other notes" }, headers });
  await expect(dialog.getByText("second", { exact: true })).toBeVisible();
  await expect(dialog.getByText("other notes", { exact: true })).toBeVisible();

  // The device's own typing is sent, after the debounce an echo would have waited for too.
  await dialog.getByText("second", { exact: true }).click();
  await dialog.getByTestId("item-text-editor").fill("typed here");
  await expect.poll(() => sent.some((s) => s.includes("typed here"))).toBe(true);
  await page.waitForTimeout(600);
  expect(sent).toEqual([`${cardUrl}/item/${item.id} {"text":"typed here"}`]);

  await page.goto("about:blank"); // closes the event stream
});
