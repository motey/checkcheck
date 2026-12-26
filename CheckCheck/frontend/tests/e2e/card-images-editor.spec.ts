// Adding, moving and removing images (issue #49).
import { test, expect, type Locator, type Page } from "@playwright/test";
import { api, cardOnBoard, closeSession, createCard, loginAsTestUser, TEST_USER } from "./helpers/labels";
import { addImages, loadedImages, png, serverImages } from "./helpers/images";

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

const pngFile = (name: string, width: number) => ({ name, mimeType: "image/png", buffer: png(width, 60) });
const dialog = (page: Page) => page.getByRole("dialog");
const widths = async (page: Page, cardId: string) => (await serverImages(page, cardId)).map((i) => i.width);

async function choose(page: Page, files: Parameters<import("@playwright/test").FileChooser["setFiles"]>[0]) {
  const chooser = page.waitForEvent("filechooser");
  await dialog(page).getByTestId("add-image").click();
  await (await chooser).setFiles(files);
}

/** Fire a drag or paste event with files (and text) on an element. Returns whether it was taken. */
function send(target: Locator, types: string[], file: { name: string; mimeType: string; buffer: Buffer }, text?: string) {
  return target.evaluate(
    (el, { types, name, mimeType, base64, text }) => {
      const data = new DataTransfer();
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      data.items.add(new File([bytes], name, { type: mimeType }));
      if (text) data.setData("text/plain", text);
      return types.map((type) => {
        const init = { bubbles: true, cancelable: true };
        const event =
          type === "paste"
            ? new ClipboardEvent(type, { ...init, clipboardData: data })
            : new DragEvent(type, { ...init, dataTransfer: data });
        return !el.dispatchEvent(event);
      });
    },
    { types, name: file.name, mimeType: file.mimeType, base64: file.buffer.toString("base64"), text }
  );
}

test("the picker adds several images in order; drag and remove", async ({ page }) => {
  const card = await newCard(page, "Picker");
  await page.goto(`/card/${card.id}`);
  await choose(page, [pngFile("a.png", 101), pngFile("b.png", 102), pngFile("c.png", 103)]);
  const tiles = dialog(page).getByTestId("image-grid-tile");
  await expect(tiles).toHaveCount(3);
  await expect.poll(() => widths(page, card.id)).toEqual([101, 102, 103]);
  await expect.poll(() => loadedImages(page, "[data-testid=image-grid]")).toBe(3);

  // The last one to the front.
  const [from, to] = [await tiles.nth(2).boundingBox(), await tiles.nth(0).boundingBox()];
  await page.mouse.move(from!.x + from!.width / 2, from!.y + from!.height / 2);
  await page.mouse.down();
  await page.mouse.move(from!.x + from!.width / 2 - 8, from!.y + from!.height / 2, { steps: 5 });
  await page.mouse.move(to!.x + to!.width / 4, to!.y + to!.height / 2, { steps: 30 });
  await page.mouse.up();
  await expect.poll(() => widths(page, card.id)).toEqual([103, 101, 102]);
  await expect(page.getByTestId("image-viewer")).toHaveCount(0);

  await tiles.nth(1).hover();
  await tiles.nth(1).getByTestId("image-remove").click();
  await page.getByTestId("image-delete-confirm").click();
  await expect(tiles).toHaveCount(2);
  await expect.poll(() => widths(page, card.id)).toEqual([103, 102]);
});

test("the open card shows all images", async ({ page }) => {
  const card = await newCard(page, "All", 6);
  await page.goto(`/card/${card.id}`);
  await expect(dialog(page).getByTestId("image-grid-tile")).toHaveCount(6);
  await expect.poll(() => loadedImages(page, "[data-testid=image-grid]")).toBe(6);
});

test("a file that is no image is refused with a reason, the others are added", async ({ page }) => {
  const card = await newCard(page, "Refused");
  await page.goto(`/card/${card.id}`);
  await choose(page, [
    { name: "notes.png", mimeType: "image/png", buffer: Buffer.from("no picture") },
    pngFile("b.png", 102),
  ]);
  await expect(page.getByText("Image not added", { exact: true })).toBeVisible();
  await expect(dialog(page).getByTestId("card-cover")).toBeVisible();
  await expect.poll(() => widths(page, card.id)).toEqual([102]);
});

test("a file dropped on a card is added, next to it nothing happens", async ({ page }) => {
  const card = await newCard(page, "Drop");
  await page.goto("/");
  const title = cardOnBoard(page, card.title).getByTestId("card-title");
  const file = pngFile("a.png", 101);
  expect(await send(title, ["dragenter", "dragover"], file)).toEqual([true, true]);
  await expect(page.getByTestId("image-drop-hint")).toBeVisible();
  expect(await send(title, ["drop"], file)).toEqual([true]);
  await expect(cardOnBoard(page, card.title).getByTestId("card-cover")).toBeVisible();
  await expect(page.getByTestId("image-drop-hint")).toHaveCount(0);
  expect(new URL(page.url()).pathname).toBe("/");
  await expect.poll(() => widths(page, card.id)).toEqual([101]);
  // Taken as well, so the browser does not leave the app to show the file.
  expect(await send(page.locator("main"), ["dragover", "drop"], file)).toEqual([true, true]);
});

test("paste: an image is added, with text it is left to the field", async ({ page }) => {
  const card = await newCard(page, "Paste");
  await page.goto(`/card/${card.id}`);
  const title = dialog(page).getByPlaceholder("Enter a checklist title...");
  const file = pngFile("a.png", 101);
  expect(await send(title, ["paste"], file, "some text")).toEqual([false]);
  expect(await send(title, ["paste"], file)).toEqual([true]);
  await expect(dialog(page).getByTestId("card-cover")).toBeVisible();
  await expect.poll(() => widths(page, card.id)).toEqual([101]);
});

test("offline: a photo shows at once, survives a reload and is uploaded later", async ({ page, context }) => {
  const card = await newCard(page, "Later");
  await page.goto("/");
  await page.waitForFunction(() => navigator.serviceWorker?.ready.then(() => true));
  await page.goto(`/card/${card.id}`);
  await expect(dialog(page).getByTestId("add-image")).toBeVisible();
  await context.setOffline(true);
  await choose(page, pngFile("a.png", 101));
  const cover = "[role=dialog] [data-testid=card-cover]";
  await expect.poll(() => loadedImages(page, cover)).toBe(1);
  await page.waitForTimeout(600); // the snapshot is written with a delay
  await page.reload();
  await expect.poll(() => loadedImages(page, cover)).toBe(1);
  await context.setOffline(false);
  await expect.poll(() => widths(page, card.id), { timeout: 15_000 }).toEqual([101]);
  await expect.poll(() => loadedImages(page, cover)).toBe(1);
});

test("no button without the right to edit", async ({ page, browser }) => {
  const card = await newCard(page, "View", 2);
  await api(page, "put", `/api/checklist/${card.id}/shares/${TEST_USER.id}`, { permission: "view" });
  const other = await loginAsTestUser(browser);
  try {
    await other.page.goto(`/card/${card.id}`);
    await expect(dialog(other.page).getByTestId("image-grid-tile")).toHaveCount(2);
    await expect(dialog(other.page).getByTestId("card-options-menu")).toBeVisible();
    await expect(dialog(other.page).getByTestId("add-image")).toHaveCount(0);
    await expect(dialog(other.page).getByTestId("image-remove")).toHaveCount(0);
  } finally {
    await closeSession(other.ctx);
  }
});

test("switched off on the server: images are shown, none can be added", async ({ page }) => {
  await page.route("**/api/public-config", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), images_enabled: false } });
  });
  const card = await newCard(page, "Off", 1);
  await page.goto(`/card/${card.id}`);
  await expect(dialog(page).getByTestId("card-cover")).toBeVisible();
  await expect(dialog(page).getByTestId("card-options-menu")).toBeVisible();
  await expect(dialog(page).getByTestId("add-image")).toHaveCount(0);
});

test("the settings show the used storage", async ({ page }) => {
  await newCard(page, "Quota", 1);
  await page.goto("/");
  await page.getByTestId("user-menu").click();
  await page.getByTestId("menu-images").click();
  await expect(page.getByTestId("image-storage-usage")).toHaveText(/less than 0\.1 MB\s+of .+ used/);
  expect(new URL(page.url()).pathname).toBe("/settings/images");
});
