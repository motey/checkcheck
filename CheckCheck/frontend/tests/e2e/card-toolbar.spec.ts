/**
 * The action toolbar of a card stays in one row, also on the narrowest board card and
 * with the extra Restore button of an archived card.
 */
import { test, expect, type Page } from "@playwright/test";

// Close the board's SSE (/api/sync) before Playwright tears down each page.
test.afterEach(async ({ page }) => {
  await page.goto("about:blank").catch(() => {});
});

/** The board columns are at least 15rem wide: go through window widths until a card is that narrow. */
async function shrinkCard(page: Page, name: string) {
  const card = page.locator(".checklist-preview").filter({ hasText: name }).first();
  await expect(card).toBeVisible();
  for (let width = 1280; width >= 1000; width -= 20) {
    await page.setViewportSize({ width, height: 800 });
    if ((await card.boundingBox())!.width < 250) return card;
  }
  throw new Error("no window width gives a narrow card");
}

for (const archived of [false, true]) {
  test(`toolbar of a narrow ${archived ? "archived " : ""}card is one row`, async ({ page }) => {
    const name = `Toolbar row ${archived} ${Date.now()}`;
    const res = await page.request.post("/api/checklist", { data: { name } });
    expect(res.ok()).toBeTruthy();
    const { id } = await res.json();
    try {
      if (archived) {
        const patch = await page.request.patch(`/api/checklist/${id}/position`, { data: { archived: true } });
        expect(patch.ok()).toBeTruthy();
      }
      await page.goto(archived ? "/?archived=true" : "/");
      const card = await shrinkCard(page, name);
      await card.hover();

      const buttons = card.getByTestId("card-toolbar").getByRole("button");
      await expect(buttons).toHaveCount(archived ? 7 : 6);
      const cardBox = (await card.boundingBox())!;
      const boxes = await buttons.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON()));
      for (const [i, box] of boxes.entries()) {
        expect(box.top).toBeCloseTo(boxes[0].top, 0);
        expect(box.width).toBeGreaterThanOrEqual(28);
        expect(box.left).toBeGreaterThanOrEqual(i ? boxes[i - 1].right - 0.5 : cardBox.x);
      }
      expect(boxes.at(-1).right).toBeLessThanOrEqual(cardBox.x + cardBox.width);
      await page.screenshot({ path: test.info().outputPath("toolbar.png") });
    } finally {
      await page.request.delete(`/api/checklist/${id}`);
    }
  });
}
