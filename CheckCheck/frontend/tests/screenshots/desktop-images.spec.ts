/** Writes: DesktopLightImages.png */
import { test } from "@playwright/test";
import { closeSse, openBoard, openCardWithImages, shootPage } from "./helpers";

test.use({ viewport: { width: 1992, height: 1020 } });
test.afterEach(({ page }) => closeSse(page));

test("DesktopLightImages", async ({ page }) => {
  await openBoard(page, "light");
  await openCardWithImages(page, "Places to visit", 6);
  await shootPage(page, "DesktopLightImages");
});
