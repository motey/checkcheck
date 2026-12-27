/**
 * Headings (issue #45): sections inside a card's item list.
 *
 * Creating and converting headings, collapsing with sync to another session, moving a
 * whole section, the section menu, offline work, the checked list, the board preview
 * and the public link viewer per permission.
 *
 * Cards are written and read as an outline: "#H" is a heading, "#H<" a collapsed one,
 * "A" an item, "-a" a subitem, "A*" a checked item; "[H]" is a small section title in
 * the checked list. The rules themselves are unit tested in tests/unit/headings.spec.ts.
 */
import { test, expect, type Browser, type Locator, type Page } from "@playwright/test";

test.describe("headings", () => {
  const cleanup: string[] = [];

  test.afterEach(async ({ page }) => {
    await page.context().setOffline(false);
    for (const id of cleanup) await page.request.delete(`/api/checklist/${id}`).catch(() => {});
    cleanup.length = 0;
    await page.goto("about:blank").catch(() => {});
  });

  async function post(page: Page, path: string, data: object) {
    const res = await page.request.post(path, { data });
    expect(res.ok(), `POST ${path}: ${res.status()}`).toBeTruthy();
    return res.json();
  }

  async function makeCard(page: Page, outline: string, separated = true) {
    const card = await post(page, "/api/checklist", {
      name: `Headings-${Date.now()}`,
      checked_items_seperated: separated,
      checked_items_collapsed: false,
    });
    cleanup.push(card.id);
    for (const entry of outline.split(" ").filter(Boolean)) {
      await post(page, `/api/checklist/${card.id}/item`, {
        text: entry.replace(/[-*#<]/g, ""),
        kind: entry.startsWith("#") ? "heading" : "item",
        collapsed: entry.endsWith("<"),
        position: { indentation: entry.startsWith("-") ? 1 : 0 },
        state: { checked: entry.endsWith("*") },
      });
    }
    return card as { id: string; name: string };
  }

  /** The card as the server holds it. */
  async function serverOutline(page: Page, id: string): Promise<string> {
    const items = (await (await page.request.get(`/api/checklist/${id}/item?limit=999`)).json()).items;
    return items
      .map((i: any) =>
        i.kind === "heading"
          ? `#${i.text}${i.collapsed ? "<" : ""}`
          : `${"-".repeat(i.position.indentation)}${i.text}${i.state.checked ? "*" : ""}`
      )
      .join(" ");
  }

  /** The rows as shown, in order. */
  async function shownOutline(root: Locator): Promise<string> {
    return root
      .locator("[data-testid=item-row], [data-testid=heading-row], [data-testid=section-title]")
      .evaluateAll((els) =>
        els
          .filter((el) => (el as HTMLElement).offsetParent !== null)
          .map((el) => {
            const text =
              el.querySelector("textarea")?.value ??
              el.querySelector(".md-inline, [data-testid=item-text-rendered]")?.textContent?.trim() ??
              "";
            const kind = el.getAttribute("data-testid");
            if (kind === "section-title") return `[${text}]`;
            if (kind === "heading-row") return `#${text}`;
            const checked = el.querySelector('[role="checkbox"]')?.getAttribute("aria-checked") === "true";
            return `${"-".repeat(Number(el.getAttribute("data-level")))}${text}${checked ? "*" : ""}`;
          })
          .join(" ")
      );
  }

  const row = (root: Locator, text: string) =>
    root
      .locator("[data-testid=item-row], [data-testid=heading-row]")
      .filter({ has: root.page().getByText(text, { exact: true }) });

  const preview = (page: Page, name: string) =>
    page.locator("[data-testid=checklist-board] .checklist-preview").filter({ hasText: name });

  async function openCard(page: Page, name: string): Promise<Locator> {
    await page.goto("/");
    await preview(page, name).locator("[data-testid=card-title]").click();
    const dialog = page.locator('[role="dialog"]:has(.checklist)');
    await expect(dialog).toBeVisible();
    return dialog;
  }

  async function menu(root: Locator, text: string, entry: string) {
    await row(root, text).hover();
    await row(root, text).locator("[data-testid=item-menu]").click();
    await root.page().getByRole("menuitem", { name: entry, exact: true }).click();
  }

  async function drag(page: Page, source: Locator, target: Locator, targetYFraction = 0.8, folds = true) {
    await source.hover();
    const src = (await source.locator(".list-item-drag-handle").boundingBox())!;
    const x = src.x + src.width / 2;
    const y = src.y + src.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 2, y + 6, { steps: 5 });
    // Read the target only now: folding rows away for the drag moves it. With a heading
    // in hand only headings stay in the list, unless it is the only one.
    if (folds && (await source.getAttribute("data-testid")) === "heading-row") {
      const list = source.locator("xpath=ancestor::ul[1]");
      await expect(list.locator("[data-testid=item-row]:visible")).toHaveCount(0);
    }
    // Straight down or up: moving sideways would indent.
    const tgt = (await target.boundingBox())!;
    await page.mouse.move(x, tgt.y + tgt.height * targetYFraction, { steps: 30 });
    await page.mouse.up();
  }

  async function publicPage(browser: Browser) {
    const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    return { context, anon: await context.newPage() };
  }

  test("a heading is added, filled and turned back into an item", async ({ page }) => {
    const card = await makeCard(page, "Milk");
    const dialog = await openCard(page, card.name);

    await dialog.locator("[data-testid=add-heading]").click();
    await page.keyboard.type("Drinks");
    // Enter: the first item of the section.
    await page.keyboard.press("Enter");
    await page.keyboard.type("Water");
    await expect.poll(() => shownOutline(dialog)).toBe("Milk #Drinks Water");
    await expect.poll(() => serverOutline(page, card.id)).toBe("Milk #Drinks Water");

    await row(dialog, "Drinks").locator("[data-testid=section-add-item]").click();
    await page.keyboard.type("Juice");
    await expect.poll(() => serverOutline(page, card.id)).toBe("Milk #Drinks Juice Water");
    await expect(row(dialog, "Drinks").getByRole("checkbox")).toHaveCount(0);

    // Backspace in the empty heading: an item again, and the field keeps the focus.
    await row(dialog, "Drinks").locator("[data-testid=item-text-rendered]").click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");
    await expect(dialog.locator("[data-testid=heading-row]")).toHaveCount(0);
    await page.keyboard.type("Tea");
    await expect.poll(() => serverOutline(page, card.id)).toBe("Milk Tea Juice Water");
  });

  test("typing '# ' and the menu turn an item into a heading", async ({ page }) => {
    const card = await makeCard(page, "Milk Bag -Soap -Comb");
    const dialog = await openCard(page, card.name);

    await dialog.locator("[data-testid=add-item]").click();
    // Longer than the text debounce between "#" and the space: the "#" was sent.
    await page.keyboard.type("#");
    await expect.poll(() => serverOutline(page, card.id)).toBe("Milk Bag -Soap -Comb #");
    await page.keyboard.type(" Dairy");
    await expect.poll(() => shownOutline(dialog)).toBe("Milk Bag -Soap -Comb #Dairy");
    await page.keyboard.press("Enter");
    await page.keyboard.type("# Fast");
    await expect.poll(() => shownOutline(dialog)).toBe("Milk Bag -Soap -Comb #Dairy #Fast");
    // Both kinds look alike in the outline of the server, so ask for the kind as well.
    await expect
      .poll(async () => {
        const items = (await (await page.request.get(`/api/checklist/${card.id}/item?limit=999`)).json()).items;
        return items.filter((i: any) => i.kind === "heading").map((i: any) => i.text);
      })
      .toEqual(["Dairy", "Fast"]);

    // Its subitems become normal items.
    await menu(dialog, "Bag", "Turn into heading");
    await expect.poll(() => shownOutline(dialog)).toBe("Milk #Bag Soap Comb #Dairy #Fast");
    await expect.poll(() => serverOutline(page, card.id)).toBe("Milk #Bag Soap Comb #Dairy #Fast");
    await expect(page.getByText("edited elsewhere")).toHaveCount(0);
  });

  test("collapsing shows up in a second session", async ({ page, browser }) => {
    const card = await makeCard(page, "Milk #Drinks Water Juice Tea*");
    const context = await browser.newContext({ storageState: "tests/e2e/.auth/state.json" });
    const other = await context.newPage();
    try {
      const dialog = await openCard(page, card.name);
      const second = await openCard(other, card.name);
      await expect.poll(() => shownOutline(second)).toBe("Milk #Drinks Water Juice [Drinks] Tea*");

      await row(dialog, "Drinks").locator("[data-testid=section-toggle]").click();
      for (const view of [dialog, second]) {
        // The checked item stays in the checked list.
        await expect.poll(() => shownOutline(view)).toBe("Milk #Drinks [Drinks] Tea*");
        await expect(row(view, "Drinks").locator("[data-testid=section-open-count]")).toHaveText("2 items");
      }

      // A new item unfolds the section, for both.
      await row(second, "Drinks").locator("[data-testid=section-add-item]").click();
      await other.keyboard.type("Beer");
      for (const view of [second, dialog]) {
        await expect.poll(() => shownOutline(view)).toBe("Milk #Drinks Beer Water Juice [Drinks] Tea*");
      }
    } finally {
      await other.goto("about:blank").catch(() => {});
      await context.close();
    }
  });

  test("a heading is dragged with its whole section", async ({ page }) => {
    const card = await makeCard(page, "Milk #Bath Bag -Soap Old* #Food Bread #Rest< Pen");
    const dialog = await openCard(page, card.name);
    await expect.poll(() => shownOutline(dialog)).toBe("Milk #Bath Bag -Soap #Food Bread #Rest [Bath] Old*");

    await drag(page, row(dialog, "Bath"), row(dialog, "Food"));
    await expect.poll(() => shownOutline(dialog)).toBe("Milk #Food Bread #Bath Bag -Soap #Rest [Bath] Old*");
    await expect.poll(() => serverOutline(page, card.id)).toBe("Milk #Food Bread #Bath Bag -Soap Old* #Rest< Pen");

    // Upwards, a collapsed one.
    await drag(page, row(dialog, "Rest"), row(dialog, "Food"), 0.2);
    await expect.poll(() => shownOutline(dialog)).toBe("Milk #Rest #Food Bread #Bath Bag -Soap [Bath] Old*");
    await expect.poll(() => serverOutline(page, card.id)).toBe("Milk #Rest< Pen #Food Bread #Bath Bag -Soap Old*");

    // An item dropped right below the collapsed heading goes into that section.
    await drag(page, row(dialog, "Milk"), row(dialog, "Rest"));
    await expect.poll(() => serverOutline(page, card.id)).toBe("#Rest< Milk Pen #Food Bread #Bath Bag -Soap Old*");
    await expect(row(dialog, "Rest").locator("[data-testid=section-open-count]")).toHaveText("2 items");
  });

  test.describe("with animations", () => {
    test.use({ reducedMotion: "no-preference" });

    test("the items fold away around the dragged heading and come back", async ({ page }) => {
      const card = await makeCard(page, "Milk #Bath Bag -Soap Towel #Food Bread #Rest Pen");
      const dialog = await openCard(page, card.name);
      await expect.poll(() => shownOutline(dialog)).toBe("Milk #Bath Bag -Soap Towel #Food Bread #Rest Pen");
      const items = dialog.locator("[data-testid=item-row]:visible");
      const food = row(dialog, "Food");

      await food.hover();
      const handle = (await food.locator(".list-item-drag-handle").boundingBox())!;
      const x = handle.x + handle.width / 2;
      const y = handle.y + handle.height / 2;
      const before = (await food.boundingBox())!;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 2, y + 6, { steps: 5 });
      await expect(items).toHaveCount(0);
      expect(Math.abs((await food.boundingBox())!.y - before.y)).toBeLessThan(2);
      await expect(row(dialog, "Bath").locator("[data-testid=section-open-count]")).toHaveText("3 items");

      const bath = (await row(dialog, "Bath").boundingBox())!;
      await page.mouse.move(x, bath.y + bath.height * 0.2, { steps: 20 });
      await page.mouse.up();
      await expect.poll(() => shownOutline(dialog)).toBe("Milk #Food Bread #Bath Bag -Soap Towel #Rest Pen");
      await expect.poll(() => serverOutline(page, card.id)).toBe("Milk #Food Bread #Bath Bag -Soap Towel #Rest Pen");
      // Nothing of the animation is left behind.
      await expect
        .poll(() =>
          food.locator("xpath=ancestor::ul[1]").evaluate((list: HTMLElement) =>
            [list, ...(Array.from(list.children) as HTMLElement[])]
              .filter((el) => el.style.overflow || el.style.overflowAnchor || el.style.paddingTop || el.style.paddingBottom || el.getAnimations().length)
              .length
          )
        )
        .toBe(0);
      await expect(dialog.locator("[data-testid=section-open-count]")).toHaveCount(0);
    });
  });

  test("the only heading is dragged alone, the items stay in view", async ({ page }) => {
    const card = await makeCard(page, "Milk Bag -Soap #Bath Bread");
    const dialog = await openCard(page, card.name);
    await expect.poll(() => shownOutline(dialog)).toBe("Milk Bag -Soap #Bath Bread");

    await drag(page, row(dialog, "Bath"), row(dialog, "Milk"), 0.2, false);
    await expect.poll(() => shownOutline(dialog)).toBe("#Bath Milk Bag -Soap Bread");
    await expect.poll(() => serverOutline(page, card.id)).toBe("#Bath Milk Bag -Soap Bread");

    await drag(page, row(dialog, "Bath"), row(dialog, "Milk"), 0.8, false);
    await expect.poll(() => serverOutline(page, card.id)).toBe("Milk #Bath Bag -Soap Bread");
  });

  test("items below a heading are indented, also while dragged, and the lines follow", async ({ page }) => {
    const card = await makeCard(page, "Milk #Bath Bag -Soap Old* #Food Bread");
    /** Where the checkboxes start, relative to the one of Milk. */
    const starts = async (root: Locator, ...texts: string[]) => {
      const left = async (text: string) => (await row(root, text).getByRole("checkbox").boundingBox())!.x;
      const milk = await left("Milk");
      return Promise.all(texts.map(async (text) => Math.round((await left(text)) - milk)));
    };
    await page.goto("/");
    await expect(preview(page, card.name)).toBeVisible();
    expect(await starts(preview(page, card.name), "Bag", "Soap", "Bread")).toEqual([12, 36, 12]);

    const dialog = await openCard(page, card.name);
    await expect.poll(() => shownOutline(dialog)).toBe("Milk #Bath Bag -Soap #Food Bread [Bath] Old*");
    expect(await starts(dialog, "Bag", "Soap", "Bread", "Old")).toEqual([12, 36, 12, 12]);

    const list = dialog.locator("ul.item-list").first();
    /** For each row of the open list, how far the first line is from a level 0 checkbox. */
    const gaps = () =>
      list.evaluate((el) =>
        [...el.querySelectorAll<HTMLElement>(":scope > [data-row-id]")].map((li) => {
          const root = li.firstElementChild!;
          const style = getComputedStyle(root);
          if (!style.backgroundImage.includes("gradient")) return "none";
          const checkbox = li.querySelector("[role=checkbox]")!.getBoundingClientRect().left;
          const step = li.querySelector('[data-level="1"]') ? 24 : 0;
          return Math.round(checkbox - step - root.getBoundingClientRect().left - parseFloat(style.backgroundPositionX));
        })
      );
    /** Hold `text` over the middle of `target`. */
    const hold = async (text: string, target: string) => {
      const handle = (await row(dialog, text).locator(".list-item-drag-handle").boundingBox())!;
      const x = handle.x + handle.width / 2;
      const y = handle.y + handle.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 2, y + 3, { steps: 5 });
      const to = (await row(dialog, target).boundingBox())!;
      await page.mouse.move(x, to.y + to.height / 2, { steps: 20 });
    };

    // Out of its section: at the edge before the drop. Every item has the lines in its
    // own columns, the headings have none.
    await hold("Bread", "Milk");
    await expect.poll(() => shownOutline(dialog)).toBe("Bread Milk #Bath Bag -Soap #Food [Bath] Old*");
    await expect.poll(() => starts(dialog, "Bread", "Bag")).toEqual([0, 12]);
    expect(await gaps()).toEqual([7, 7, "none", 7, 7, "none"]);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect.poll(() => starts(dialog, "Bread")).toEqual([12]);

    // And into one.
    const milkBefore = (await row(dialog, "Milk").getByRole("checkbox").boundingBox())!.x;
    await hold("Milk", "Bag");
    await expect.poll(() => shownOutline(dialog)).toBe("#Bath Bag -Milk -Soap #Food Bread [Bath] Old*");
    // In the middle of a group it is a subitem.
    await expect
      .poll(async () => Math.round((await row(dialog, "Milk").getByRole("checkbox").boundingBox())!.x - milkBefore))
      .toBe(36);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect.poll(() => serverOutline(page, card.id)).toBe("Milk #Bath Bag -Soap Old* #Food Bread");
  });

  test("the section menu only touches its own section", async ({ page }) => {
    const card = await makeCard(page, "Milk* #Bath Bag -Soap #Food Bread");
    const dialog = await openCard(page, card.name);

    await menu(dialog, "Bath", "Check all in section");
    await expect.poll(() => serverOutline(page, card.id)).toBe("Milk* #Bath Bag* -Soap* #Food Bread");
    await expect(row(dialog, "Bath").locator("[data-testid=section-done]")).toBeVisible();
    await menu(dialog, "Bath", "Uncheck all in section");
    await expect.poll(() => serverOutline(page, card.id)).toBe("Milk* #Bath Bag -Soap #Food Bread");

    await row(dialog, "Soap").getByRole("checkbox").click();
    await menu(dialog, "Bath", "Delete checked in section");
    await expect(page.locator("[data-testid=section-confirm-text]")).toContainText("1 checked item in this section");
    await page.locator("[data-testid=confirm-section]").click();
    await expect.poll(() => serverOutline(page, card.id)).toBe("Milk* #Bath Bag #Food Bread");

    await menu(dialog, "Bath", "Remove heading only");
    await expect.poll(() => serverOutline(page, card.id)).toBe("Milk* Bag #Food Bread");
    await menu(dialog, "Food", "Delete heading and items");
    await expect(page.locator("[data-testid=section-confirm-text]")).toContainText("The heading and its 1 item will");
    await page.locator("[data-testid=confirm-section]").click();
    await expect.poll(() => shownOutline(dialog)).toBe("Bag Milk*");
    await expect.poll(() => serverOutline(page, card.id)).toBe("Milk* Bag");
  });

  test("offline changes to sections reach the server afterwards", async ({ page }) => {
    const card = await makeCard(page, "Milk #Bath Bag -Soap #Food Bread");
    const dialog = await openCard(page, card.name);
    await expect.poll(() => shownOutline(dialog)).toBe("Milk #Bath Bag -Soap #Food Bread");

    await page.context().setOffline(true);
    await drag(page, row(dialog, "Bath"), row(dialog, "Food"));
    await menu(dialog, "Bath", "Check all in section");
    await row(dialog, "Food").locator("[data-testid=section-toggle]").click();
    await dialog.locator("[data-testid=add-heading]").click();
    await page.keyboard.type("New");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Pen");
    await menu(dialog, "Milk", "Turn into heading");
    const shown = "#Milk #Food #Bath #New Pen [Bath] Bag* -Soap*";
    await expect.poll(() => shownOutline(dialog)).toBe(shown);

    await page.context().setOffline(false);
    await expect
      .poll(() => serverOutline(page, card.id), { timeout: 15_000 })
      .toBe("#Milk #Food< Bread #Bath Bag* -Soap* #New Pen");
    await expect.poll(() => shownOutline(dialog)).toBe(shown);
  });

  test("the board preview shows headings and counts items only", async ({ page }) => {
    const items = Array.from({ length: 12 }, (_, i) => `i${i}`).join(" ");
    const card = await makeCard(page, `Milk #Bath< Bag Soap Old* #Food ${items}`, false);
    await page.goto("/");
    const board = preview(page, card.name);
    // Ten rows, headings included; the items folded in "Bath" are not among the rest.
    await expect.poll(() => shownOutline(board)).toBe("Milk #Bath #Food i0 i1 i2 i3 i4 i5 i6");
    await expect(board).toContainText("+ 5 items");
    await expect(row(board, "Bath").locator("[data-testid=section-open-count]")).toHaveText("2 items");
    await expect(board.locator("[data-testid=item-menu], [data-testid=section-add-item]")).toHaveCount(0);

    // Unfolding right there, without opening the card.
    await row(board, "Bath").locator("[data-testid=section-toggle]").click();
    await expect.poll(() => serverOutline(page, card.id)).toContain("#Bath Bag");
    await expect(page.locator('[role="dialog"]')).toHaveCount(0);
    await expect.poll(() => shownOutline(board)).toBe("Milk #Bath Bag Soap Old* #Food i0 i1 i2 i3");
    await expect(board).toContainText("+ 8 items");
  });

  test("the public link viewer follows the permission of the link", async ({ page, browser }) => {
    const card = await makeCard(page, "Milk #Bath Bag -Soap #Food< Bread");
    const link = async (permission: string) =>
      (await post(page, `/api/checklist/${card.id}/public-links`, { permission })).token as string;
    const { context, anon } = await publicPage(browser);
    const items = anon.locator("[data-testid=public-items]");
    // Online only: the new row is there once the server has answered.
    const typeIntoNewRow = async (text: string) => {
      await expect(items.locator("textarea:focus")).toHaveValue("");
      await anon.keyboard.type(text);
    };
    try {
      await anon.goto(`/p/${await link("view")}`);
      await expect.poll(() => shownOutline(items)).toBe("Milk #Bath Bag -Soap #Food");
      await expect(row(items, "Food").locator("[data-testid=section-open-count]")).toHaveText("1 item");
      const controls = "[data-testid=section-toggle], [data-testid=item-menu], [data-testid=section-add-item]";
      await expect(items.locator(controls)).toHaveCount(0);

      await anon.goto(`/p/${await link("check")}`);
      await row(items, "Bath").locator("[data-testid=section-toggle]").click();
      await expect.poll(() => shownOutline(items)).toBe("Milk #Bath #Food");
      await expect.poll(() => serverOutline(page, card.id)).toBe("Milk #Bath< Bag -Soap #Food< Bread");
      await expect(items.locator("[data-testid=item-menu], [data-testid=section-add-item]")).toHaveCount(0);

      await anon.goto(`/p/${await link("edit")}`);
      await row(items, "Bath").locator("[data-testid=section-add-item]").click();
      await typeIntoNewRow("Towel");
      await expect.poll(() => serverOutline(page, card.id)).toBe("Milk #Bath Towel Bag -Soap #Food< Bread");
      await menu(items, "Bath", "Check all in section");
      await expect.poll(() => shownOutline(items)).toBe("Milk #Bath #Food [Bath] Towel* Bag* -Soap*");
      await drag(anon, row(items, "Food"), row(items, "Bath"), 0.2);
      await expect.poll(() => serverOutline(page, card.id)).toBe("Milk #Food< Bread #Bath Towel* Bag* -Soap*");
      await menu(items, "Food", "Delete heading and items");
      await anon.locator("[data-testid=confirm-section]").click();
      await expect.poll(() => serverOutline(page, card.id)).toBe("Milk #Bath Towel* Bag* -Soap*");

      // "# " while the "#" is still waiting to be sent.
      await items.locator("[data-testid=public-add-item]").click();
      await typeIntoNewRow("# Rest");
      await expect.poll(() => shownOutline(items)).toBe("Milk #Bath #Rest [Bath] Towel* Bag* -Soap*");
      await expect.poll(() => serverOutline(page, card.id)).toBe("Milk #Bath Towel* Bag* -Soap* #Rest");
      await items.locator("[data-testid=public-add-heading]").click();
      await typeIntoNewRow("Last");
      await expect.poll(() => serverOutline(page, card.id)).toBe("Milk #Bath Towel* Bag* -Soap* #Rest #Last");
    } finally {
      await anon.goto("about:blank").catch(() => {});
      await context.close();
    }
  });
});
