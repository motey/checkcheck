// Images on cards (issue #49): board, viewer, public link and offline.
import { test, expect, type Page } from "@playwright/test";
import { api, cardOnBoard, createCard } from "./helpers/labels";
import { addImages, loadedImages, serverImages } from "./helpers/images";
import { waitForSyncLive } from "./helpers/sync";

const cards: string[] = [];
async function newCard(page: Page, name: string, images = 0) {
  const title = `${name}-${Date.now()}`;
  const card = await createCard(page, title);
  cards.push(card.id);
  return { id: card.id as string, title, images: await addImages(page, card.id, images) };
}

test.afterEach(async ({ page, context }) => {
  await context.setOffline(false);
  for (const id of cards.splice(0)) await page.request.delete(`/api/checklist/${id}`).catch(() => {});
  await page.goto("about:blank").catch(() => {});
});

const viewer = (page: Page) => page.getByTestId("image-viewer");
const position = (page: Page) => page.getByTestId("image-viewer-position");

test.describe("board", () => {
  test("one image is a cover, more are a gallery, and only previews are loaded", async ({ page }) => {
    const one = await newCard(page, "Cover", 1);
    const five = await newCard(page, "Gallery", 5);
    const requested: string[] = [];
    page.on("request", (r) => r.url().includes("/image/") && requested.push(r.url()));
    await page.goto("/");

    const cover = cardOnBoard(page, one.title);
    await expect(cover.getByTestId("card-cover")).toBeVisible();
    await expect(cover.getByTestId("card-gallery")).toHaveCount(0);
    const [cardBox, coverBox] = [await cover.boundingBox(), await cover.getByTestId("card-cover").boundingBox()];
    expect(coverBox!.width).toBeGreaterThan(cardBox!.width - 4);

    const gallery = cardOnBoard(page, five.title);
    await expect(gallery.getByTestId("card-gallery-tile")).toHaveCount(4);
    await expect(gallery.getByTestId("card-gallery-more")).toHaveText("+1");
    await expect(gallery.getByTestId("card-cover")).toHaveCount(0);

    await expect.poll(() => loadedImages(page, ".checklist-preview [data-testid=card-gallery]")).toBe(4);
    expect(requested.length).toBeGreaterThan(0);
    expect(requested.filter((url) => !/\/preview\/\d+$/.test(url))).toEqual([]);
  });

  test("an image added elsewhere appears without a reload", async ({ page }) => {
    const card = await newCard(page, "Live");
    await page.goto("/");
    await waitForSyncLive(page);
    await expect(cardOnBoard(page, card.title)).toBeVisible();
    await addImages(page, card.id, 1);
    await expect(cardOnBoard(page, card.title).getByTestId("card-cover")).toBeVisible();
  });
});

test.describe("viewer", () => {
  test("opens on the board, pages with the arrow keys, closes with Esc", async ({ page }) => {
    const card = await newCard(page, "Viewer", 3);
    await page.goto("/");
    await cardOnBoard(page, card.title).getByTestId("card-gallery-tile").nth(1).click();
    await expect(position(page)).toHaveText("2 / 3");
    // The full image, and not the editor behind it.
    await expect.poll(() => loadedImages(page, "[data-testid=image-viewer]")).toBeGreaterThan(0);
    await expect(page.getByTestId("image-viewer-full")).toHaveAttribute("src", new RegExp(`${card.images[1]}$`));
    expect(new URL(page.url()).pathname).toBe("/");

    await page.keyboard.press("ArrowRight");
    await expect(position(page)).toHaveText("3 / 3");
    await page.keyboard.press("ArrowRight");
    await expect(position(page)).toHaveText("3 / 3");
    await page.getByRole("button", { name: "Previous image" }).click();
    await expect(position(page)).toHaveText("2 / 3");
    await page.keyboard.press("Escape");
    await expect(viewer(page)).toHaveCount(0);
  });

  test("downloads and deletes", async ({ page }) => {
    const card = await newCard(page, "Delete", 2);
    await page.goto("/");
    await cardOnBoard(page, card.title).getByTestId("card-gallery-tile").first().click();
    const download = page.waitForEvent("download");
    await page.getByTestId("image-viewer-download").click();
    expect((await download).suggestedFilename()).toBe("image-1.png");

    await page.getByTestId("image-viewer-delete").click();
    await page.getByTestId("image-delete-confirm").click();
    // Goes on with the image that is left.
    await expect(position(page)).toHaveText("1 / 1");
    await expect.poll(async () => (await serverImages(page, card.id)).map((i) => i.id)).toEqual([card.images[1]]);
    await page.getByTestId("image-viewer-close").click();
    await expect(cardOnBoard(page, card.title).getByTestId("card-cover")).toBeVisible();
  });

  test("Esc in the open card closes the viewer only", async ({ page }) => {
    const card = await newCard(page, "Editor", 1);
    await page.goto(`/card/${card.id}`);
    await page.getByRole("dialog").getByTestId("card-cover").click();
    await expect(viewer(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(viewer(page)).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(1);
    expect(new URL(page.url()).pathname).toBe(`/card/${card.id}`);
  });
});

test("a public link with a passphrase shows the images, read only", async ({ page, browser }) => {
  const card = await newCard(page, "Public", 2);
  const link = await api(page, "post", `/api/checklist/${card.id}/public-links`, {
    permission: "edit",
    password: "open sesame",
  });
  const context = await browser.newContext();
  const visitor = await context.newPage();
  try {
    await visitor.goto(`/p/${link.token}`);
    await visitor.getByTestId("public-passphrase").fill("open sesame");
    await visitor.getByTestId("public-unlock-submit").click();
    await expect.poll(() => loadedImages(visitor, "[data-testid=card-gallery]")).toBe(2);
    await visitor.getByTestId("card-gallery-tile").first().click();
    await expect.poll(() => loadedImages(visitor, "[data-testid=image-viewer]")).toBeGreaterThan(0);
    await expect(visitor.getByTestId("image-viewer-delete")).toHaveCount(0);
  } finally {
    await visitor.goto("about:blank");
    await context.close();
  }
});

test("offline: images seen before stay visible, also in another size", async ({ page, context }) => {
  const card = await newCard(page, "Offline", 1);
  await page.goto("/");
  await page.waitForFunction(() => navigator.serviceWorker?.ready.then(() => true));
  await page.reload();
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  const cached = () =>
    page.evaluate(async () => (await (await caches.open("card-image-previews")).keys()).map((r) => r.url));
  await expect.poll(cached).toEqual([expect.stringContaining(card.images[0]!)]);

  await context.setOffline(true);
  await page.reload();
  await expect.poll(() => loadedImages(page, ".checklist-preview [data-testid=card-cover]")).toBe(1);
  await cardOnBoard(page, card.title).getByTestId("card-title").click();
  await expect.poll(() => loadedImages(page, "[role=dialog] [data-testid=card-cover]")).toBe(1);
  await page.getByRole("dialog").getByTestId("card-cover").click();
  await expect.poll(() => loadedImages(page, "[data-testid=image-viewer]")).toBe(1);
});
