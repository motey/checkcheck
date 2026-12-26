/**
 * "Checked items" count reactivity (bug: count stays 0 after checking an item).
 *
 * Regression guard: CheckListItemCollection/Seperated.vue read the checked /
 * unchecked counts via `getItemCount` (which returns a plain number) into plain
 * consts at setup time. Those consts froze at their mount-time value, so an item
 * checked *after* the view mounted never updated the "N checked items" label —
 * the count stuck at 0. Making them `computed` fixes it.
 *
 * This proves BOTH surfaces update from the shared store: the count label inside
 * the editor, and the "+ N checked items" separator on the background board card.
 *
 * Runs online (localFirst is the default path); the reactivity is store-driven,
 * not transport-driven.
 *
 * Also here: folding the checked section takes a fixed time (issue #47).
 */
import { test, expect, type Page } from "@playwright/test";

async function apiPost(page: Page, path: string, body: object) {
  const res = await page.request.post(path, {
    data: body,
    headers: { "Content-Type": "application/json" },
  });
  expect(res.ok(), `POST ${path} failed: ${res.status()}`).toBeTruthy();
  return res.json();
}

async function apiDelete(page: Page, path: string) {
  await page.request.delete(path).catch(() => {});
}

test.describe("checked-items count reactivity", () => {
  const cleanup: string[] = [];

  test.afterEach(async ({ page }) => {
    for (const id of cleanup) await apiDelete(page, `/api/checklist/${id}`);
    cleanup.length = 0;
    await page.goto("about:blank").catch(() => {});
  });

  test("checking an item updates the count in the editor AND on the board card", async ({ page }) => {
    const tag = Date.now();
    const clName = `CheckedCount-${tag}`;

    // A card with three unchecked items — the reported scenario.
    const cl = await apiPost(page, "/api/checklist", { name: clName });
    cleanup.push(cl.id);
    for (const t of ["one", "two", "three"]) {
      await apiPost(page, `/api/checklist/${cl.id}/item`, { text: `${t}-${tag}` });
    }

    await page.goto("/?localFirst=1");
    await page.waitForSelector("[data-testid=checklist-board]");

    // The board card mounts with zero checked items → no "checked items" separator.
    const card = page
      .locator("[data-testid=checklist-board] .checklist-preview")
      .filter({ hasText: clName });
    await expect(card).toBeVisible();
    await expect(card).not.toContainText("checked items");

    // Open the editor — Seperated.vue mounts here with checkedItemCount = 0. This
    // is the mount at which the buggy const froze.
    await card.locator("[data-testid=card-title]").click();
    const dialog = page.locator('[role="dialog"]:has(.checklist)');
    await expect(dialog).toBeVisible({ timeout: 5_000 });
    await expect(dialog.locator("[data-testid=item-row]")).toHaveCount(3, { timeout: 5_000 });
    // Nothing checked yet: no "0 checked items" header (issue #22).
    await expect(dialog.locator("[data-testid=editor-checked-section]")).toHaveCount(0);

    // Check the first item AFTER mount — the crux of the bug.
    await dialog.locator("li").first().getByRole("checkbox").click();

    // The header appears and reflects 1 (before the fix it stayed at 0).
    await expect(dialog).toContainText(/1\s+checked items/, { timeout: 5_000 });

    // Close the editor; the background board card must ALSO update to its
    // "+ 1 checked items" separator (before the fix the separator never appeared).
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(page.locator('[role="dialog"]:has(.checklist)')).toHaveCount(0, { timeout: 5_000 });
    await expect(card).toContainText(/1\s+checked items/, { timeout: 5_000 });
  });

  test.describe("with animations", () => {
    test.use({ reducedMotion: "no-preference" });

    test("folding a long checked section takes no longer than a short one", async ({ page }) => {
      const cl = await apiPost(page, "/api/checklist", {
        name: `CheckedFold-${Date.now()}`,
        checked_items_seperated: true,
        checked_items_collapsed: false,
      });
      cleanup.push(cl.id);
      const count = 40;
      for (let i = 0; i < count; i++) {
        await apiPost(page, `/api/checklist/${cl.id}/item`, { text: `done ${i}`, state: { checked: true } });
      }

      await page.goto("/");
      await page.locator("[data-testid=card-title]", { hasText: cl.name }).click();
      const dialog = page.locator('[role="dialog"]:has(.checklist)');
      const header = dialog.locator("[data-testid=editor-checked-section]");
      await expect(header).toContainText(`${count} checked items`);
      const section = dialog.locator("[data-collapse]");
      await expect(section.locator("[data-testid=item-row]")).toHaveCount(count);

      // The duration of each finished height transition, as the browser reports it.
      await section.evaluate((el) => {
        el.addEventListener("transitionend", (event) => {
          const e = event as TransitionEvent;
          if (e.target === el && e.propertyName === "height") {
            el.setAttribute("data-durations", `${el.getAttribute("data-durations") ?? ""}${e.elapsedTime} `);
          }
        });
      });

      await header.click();
      await expect(section).toHaveAttribute("data-collapse", "collapsed", { timeout: 5_000 });
      await expect(section).toBeHidden();
      await header.click();
      await expect(section).toHaveAttribute("data-collapse", "expanded", { timeout: 5_000 });
      const durations = ((await section.getAttribute("data-durations")) ?? "").trim().split(" ").map(Number);
      expect(durations.length).toBeGreaterThanOrEqual(2);
      expect(Math.max(...durations)).toBe(0.2);
    });
  });
});
