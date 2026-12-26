/** Writes: mobileDarkImages.png */
import { test } from "@playwright/test";
import { closeSse, openBoard, openCardWithImages, shootPage } from "./helpers";

test.afterEach(({ page }) => closeSse(page));

test("mobileDarkImages", async ({ page }) => {
  await openBoard(page, "dark");
  await openCardWithImages(page, "Hiking weekend", 1);
  await shootPage(page, "mobileDarkImages");
});
