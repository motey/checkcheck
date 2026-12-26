// Images on cards on a phone (issue #49).
import { test, expect, type Page } from "@playwright/test";
import { cardOnBoard, createCard } from "./helpers/labels";
import { addImages, png, serverImages } from "./helpers/images";

const cards: string[] = [];
test.afterEach(async ({ page }) => {
  for (const id of cards.splice(0)) await page.request.delete(`/api/checklist/${id}`).catch(() => {});
  await page.goto("about:blank").catch(() => {});
});

async function swipe(page: Page, dx: number, dy: number) {
  const cdp = await page.context().newCDPSession(page);
  const { width, height } = page.viewportSize()!;
  const at = (part: number) => [{ x: width / 2 + dx * part, y: height / 2 + dy * part }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(0) });
  for (const part of [0.25, 0.5, 0.75, 1]) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(part) });
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await cdp.detach();
}

test("the viewer: swipe sideways for the next image, down to close", async ({ page }) => {
  const title = `Swipe-${Date.now()}`;
  const card = await createCard(page, title);
  cards.push(card.id);
  await addImages(page, card.id, 2);
  await page.goto("/");
  await cardOnBoard(page, title).getByTestId("card-gallery-tile").first().tap();
  const position = page.getByTestId("image-viewer-position");
  await expect(position).toHaveText("1 / 2");
  await swipe(page, -150, 0);
  await expect(position).toHaveText("2 / 2");
  // Too short, and nothing after the last one.
  await swipe(page, 30, 0);
  await swipe(page, -150, 0);
  await expect(position).toHaveText("2 / 2");
  await swipe(page, 150, 0);
  await expect(position).toHaveText("1 / 2");
  await swipe(page, 0, 200);
  await expect(page.getByTestId("image-viewer")).toHaveCount(0);
});

test("the button offers camera and photos", async ({ page }) => {
  const card = await createCard(page, `Camera-${Date.now()}`);
  cards.push(card.id);
  await page.goto(`/card/${card.id}`);
  const dialog = page.getByRole("dialog");
  for (const [entry, capture, multiple] of [
    ["add-image-camera", "environment", false],
    ["add-image-gallery", null, true],
  ] as const) {
    await dialog.getByTestId("add-image").tap();
    const chooser = page.waitForEvent("filechooser");
    await page.getByTestId(entry).tap();
    const opened = await chooser;
    expect(await opened.element().getAttribute("capture")).toBe(capture);
    expect(opened.isMultiple()).toBe(multiple);
    await opened.setFiles({ name: "a.png", mimeType: "image/png", buffer: png(100, 60) });
  }
  await expect(dialog.getByTestId("image-grid-tile")).toHaveCount(2);
  await expect.poll(async () => (await serverImages(page, card.id)).length).toBe(2);
});
