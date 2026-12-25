import { expect, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { waitForSyncLive } from "./sync";

// Shared labels: setup over the API and a second session. The `page` fixture is the admin,
// who owns the labels here; testuser01 is the recipient.

export const TEST_USER = {
  id: "11111111-1111-1111-1111-111111111111",
  username: "testuser01",
  password: "testuserpw_secure1",
  displayName: "Test User 01",
};

export async function api(page: Page, method: "post" | "put" | "delete", path: string, data?: object) {
  const res = await page.request[method](path, { data });
  expect(res.ok(), `${method} ${path} failed: ${res.status()}`).toBeTruthy();
  return res.status() === 204 ? null : res.json();
}

export const createLabel = (page: Page, name: string) => api(page, "post", "/api/label", { display_name: name });
export const createCard = (page: Page, name: string) => api(page, "post", "/api/checklist", { name });
export const attach = (page: Page, cardId: string, labelId: string) =>
  api(page, "put", `/api/checklist/${cardId}/label/${labelId}`);
export const shareLabel = (page: Page, labelId: string, permission: "view" | "check" | "edit") =>
  api(page, "put", `/api/label/${labelId}/shares/${TEST_USER.id}`, { permission });

/** The names of the labels on a card, as the server sees them for this user. */
export async function serverLabels(page: Page, cardId: string): Promise<string[]> {
  const res = await page.request.get(`/api/checklist/${cardId}/label`);
  return res.ok() ? (await res.json()).map((l: { display_name: string }) => l.display_name) : [];
}

export async function loginAsTestUser(browser: Browser): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ reducedMotion: "reduce" });
  const page = await ctx.newPage();
  await page.goto("/login");
  await page.locator("[data-testid=login-username]").fill(TEST_USER.username);
  await page.locator("[data-testid=login-password]").fill(TEST_USER.password);
  await page.locator('form button[type="submit"]').click();
  await page.waitForURL("/");
  await waitForSyncLive(page);
  return { ctx, page };
}

/** Never `await close()` on a context with an open SSE stream: navigate away first. */
export async function closeSession(ctx: BrowserContext | null): Promise<void> {
  if (!ctx) return;
  await Promise.all(ctx.pages().map((p) => p.goto("about:blank").catch(() => {})));
  await ctx.close().catch(() => {});
}

export const cardOnBoard = (page: Page, name: string) =>
  page.locator(".checklist-preview").filter({ hasText: name });
export const sidebarLabel = (page: Page, labelId: string) =>
  page.locator("aside").getByTestId(`sidebar-label-filter-${labelId}`);
