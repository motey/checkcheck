/**
 * Local-first persistence + hydration (WI-6).
 *
 * With the `localFirst` flag on, the board must render from the IndexedDB
 * snapshot on reload even when the API is unreachable. The flag is enabled at
 * runtime via `?localFirst=1` (the E2E bundle is a static `nuxt generate` build,
 * so runtimeConfig can't be set per run — see utils/localFirst.ts); the param
 * also persists the choice to localStorage so it survives the reload.
 *
 * "Network blocked" here means the API only: there is no service worker yet
 * (WI-13), so a full offline reload can't fetch the app shell. We abort
 * `**​/api/**` and confirm the board still paints from cache.
 */
import { test, expect, type Page } from "@playwright/test";
import { waitForSyncLive } from "./helpers/sync";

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

// Does the persisted IndexedDB snapshot's checklist store contain this card?
async function snapshotHasCard(page: Page, clId: string): Promise<boolean> {
  return page.evaluate(
    (id) =>
      new Promise<boolean>((resolve) => {
        const req = indexedDB.open("checkcheck-localfirst", 1);
        req.onsuccess = () => {
          try {
            const db = req.result;
            const getReq = db.transaction("kv", "readonly").objectStore("kv").get("checkList");
            getReq.onsuccess = () => {
              const data: any = getReq.result;
              resolve(
                !!data &&
                  Array.isArray(data.checkLists) &&
                  data.checkLists.some((c: any) => c.id === id)
              );
            };
            getReq.onerror = () => resolve(false);
          } catch {
            resolve(false);
          }
        };
        req.onerror = () => resolve(false);
      }),
    clId
  );
}

test.describe("local-first persistence", () => {
  const cleanup: string[] = [];

  test.afterEach(async ({ page }) => {
    await page.unroute("**/api/**").catch(() => {});
    for (const id of cleanup) {
      await apiDelete(page, `/api/checklist/${id}`);
    }
    cleanup.length = 0;
    await page.goto("about:blank").catch(() => {});
  });

  test("board renders from IndexedDB cache when the API is blocked on reload", async ({
    page,
  }) => {
    const clName = `LocalFirst-${Date.now()}`;
    const cl = await apiPost(page, "/api/checklist", { name: clName });
    cleanup.push(cl.id);

    // Flag on — the query param sets localStorage so it survives the reload.
    await page.goto("/?localFirst=1");
    await page.waitForSelector("[data-testid=checklist-board]");

    const card = page
      .locator("[data-testid=checklist-board] .checklist-preview")
      .filter({ hasText: clName });
    await expect(card).toBeVisible();

    // Wait until the debounced snapshot persistence has written the card to
    // IndexedDB — otherwise the offline reload would have nothing to hydrate.
    await expect
      .poll(() => snapshotHasCard(page, cl.id), { timeout: 8_000 })
      .toBe(true);

    // Block every API call, then reload. The app shell still loads (served over
    // HTTP, not /api); the board must hydrate from the snapshot.
    await page.route("**/api/**", (route) => route.abort());
    await page.reload();

    await page.waitForSelector("[data-testid=checklist-board]");
    const cachedCard = page
      .locator("[data-testid=checklist-board] .checklist-preview")
      .filter({ hasText: clName });
    await expect(cachedCard).toBeVisible({ timeout: 10_000 });
  });

  // The cursor says "everything up to here is on this device". Stored ahead of the
  // cards it covers, a reload in between loses them: the server never sends them again.
  test("a card that just arrived is still there after an immediate reload", async ({ page }) => {
    // The cache must hold a card already: on an empty one the first page of the board is
    // read from offset 0 and would hide the loss.
    const older = await apiPost(page, "/api/checklist", { name: `Older-${Date.now()}` });
    cleanup.push(older.id);
    await page.goto("/?localFirst=1");
    await page.waitForSelector("[data-testid=checklist-board]");
    await waitForSyncLive(page);
    await expect.poll(() => snapshotHasCard(page, older.id), { timeout: 8_000 }).toBe(true);

    const clName = `JustArrived-${Date.now()}`;
    const cl = await apiPost(page, "/api/checklist", { name: clName });
    cleanup.push(cl.id);

    // Reload right after the cursor moved past the card, as seen from the page itself:
    // a round trip through the test runner could outlast the snapshot's debounce.
    await page.evaluate(
      (id) =>
        new Promise<void>((resolve) => {
          const seen = () => {
            if (!document.querySelector(`[data-card-id="${id}"]`)) return false;
            observer.disconnect();
            setTimeout(resolve, 100);
            return true;
          };
          const observer = new MutationObserver(seen);
          observer.observe(document.body, { childList: true, subtree: true });
          seen();
        }),
      cl.id
    );
    await page.reload();

    await page.waitForSelector("[data-testid=checklist-board]");
    await expect(page.locator(`[data-card-id="${cl.id}"]`)).toBeVisible({ timeout: 5_000 });
  });

  // All tabs share the stored board and its cursor. A tab that missed something must not
  // take over the cursor of the others, nor store its older board next to it.
  test("a tab that was cut off catches up and does not spoil the stored board", async ({ page, context }) => {
    await page.goto("/");
    await page.waitForSelector("[data-testid=checklist-board]");
    await waitForSyncLive(page);
    const other = await context.newPage();
    await other.goto("/");
    await waitForSyncLive(other);

    await page.route("**/api/changes**", (route) => route.abort());
    const cl = await apiPost(other, "/api/checklist", { name: `Missed-${Date.now()}` });
    cleanup.push(cl.id);
    await expect(other.locator(`[data-card-id="${cl.id}"]`)).toBeVisible();
    await expect.poll(() => snapshotHasCard(other, cl.id), { timeout: 8_000 }).toBe(true);
    await expect(page.locator(`[data-card-id="${cl.id}"]`)).toHaveCount(0);

    await page.unroute("**/api/changes**");
    // What the app does when somebody comes back to the tab.
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(page.locator(`[data-card-id="${cl.id}"]`)).toBeVisible();
    expect(await snapshotHasCard(page, cl.id)).toBe(true);
    await page.reload();
    await expect(page.locator(`[data-card-id="${cl.id}"]`)).toBeVisible();
    await other.goto("about:blank");
    await other.close();
  });
});
