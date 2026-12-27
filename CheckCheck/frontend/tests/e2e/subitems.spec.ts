/**
 * Subitems (issue #48): one level of indentation in a card's item list.
 *
 * Indent / outdent via the row's ⋮ menu and Backspace, Enter inside a group,
 * ticking and dragging an item together with its subitems, the dimmed context line
 * for a subitem whose item is in the other list, and the public link viewer.
 *
 * Cards are written and read as an outline: "A" is an item, "-a" a subitem, a
 * trailing "*" marks it as checked. The rules themselves are unit tested in
 * tests/unit/itemTree.spec.ts.
 */
import { test, expect, type Locator, type Page } from "@playwright/test";

test.describe("subitems", () => {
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
      name: `Subitems-${Date.now()}`,
      checked_items_seperated: separated,
      checked_items_collapsed: false,
    });
    cleanup.push(card.id);
    for (const entry of outline.split(" ")) {
      await post(page, `/api/checklist/${card.id}/item`, {
        text: entry.replace(/[-*]/g, ""),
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
      .map((i: any) => `${"-".repeat(i.position.indentation)}${i.text}${i.state.checked ? "*" : ""}`)
      .join(" ");
  }

  /** The rows as shown, in order; "(X)" is a dimmed context line. */
  async function shownOutline(root: Locator): Promise<string> {
    return root.locator("[data-testid=item-row], [data-testid=subitem-context]").evaluateAll((els) =>
      els
        .filter((el) => (el as HTMLElement).offsetParent !== null)
        .map((el) => {
          const text =
            el.querySelector("textarea")?.value ??
            el.querySelector(".md-inline, [data-testid=item-text-rendered]")?.textContent?.trim() ??
            "";
          if (el.getAttribute("data-testid") === "subitem-context") return `(${text})`;
          const checked = el.querySelector('[role="checkbox"]')?.getAttribute("aria-checked") === "true";
          return `${"-".repeat(Number(el.getAttribute("data-level")))}${text}${checked ? "*" : ""}`;
        })
        .join(" ")
    );
  }

  const row = (root: Locator, text: string) =>
    root.locator("[data-testid=item-row]").filter({ has: root.page().getByText(text, { exact: true }) });

  async function openCard(page: Page, name: string): Promise<Locator> {
    await page.goto("/");
    const card = page.locator("[data-testid=checklist-board] .checklist-preview").filter({ hasText: name });
    await card.locator("[data-testid=card-title]").click();
    const dialog = page.locator('[role="dialog"]:has(.checklist)');
    await expect(dialog).toBeVisible();
    return dialog;
  }

  async function menu(root: Locator, text: string, entry: "Indent" | "Outdent") {
    await row(root, text).hover();
    await row(root, text).locator("[data-testid=item-menu]").click();
    await root.page().getByRole("menuitem", { name: entry, exact: true }).click();
  }

  async function drag(page: Page, source: Locator, target: Locator, targetYFraction = 0.8) {
    await source.hover();
    const src = (await source.locator(".list-item-drag-handle").boundingBox())!;
    const x = src.x + src.width / 2;
    const y = src.y + src.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 2, y + 6, { steps: 5 });
    // Read the target only now: folding the dragged item's subitems away moves it.
    await page.waitForTimeout(100);
    // Straight down or up: moving sideways would indent.
    const tgt = (await target.boundingBox())!;
    await page.mouse.move(x, tgt.y + tgt.height * targetYFraction, { steps: 30 });
    await page.mouse.up();
  }

  test("indent and outdent through the row menu", async ({ page }) => {
    const card = await makeCard(page, "Bag Soap Comb");
    const dialog = await openCard(page, card.name);

    await row(dialog, "Bag").hover();
    await row(dialog, "Bag").locator("[data-testid=item-menu]").click();
    await expect(page.getByRole("menuitem", { name: "Indent", exact: true })).toBeDisabled();
    await page.keyboard.press("Escape");

    await menu(dialog, "Soap", "Indent");
    await menu(dialog, "Comb", "Indent");
    await expect.poll(() => shownOutline(dialog)).toBe("Bag -Soap -Comb");
    await expect(row(dialog, "Soap").locator("xpath=ancestor::li[1]")).toHaveAttribute("aria-level", "2");
    await expect.poll(() => serverOutline(page, card.id)).toBe("Bag -Soap -Comb");

    // Outdenting in the middle: what is below belongs to it now.
    await menu(dialog, "Soap", "Outdent");
    await expect.poll(() => shownOutline(dialog)).toBe("Bag Soap -Comb");
    await expect.poll(() => serverOutline(page, card.id)).toBe("Bag Soap -Comb");
  });

  test("Enter continues a group, Backspace leaves it", async ({ page }) => {
    const card = await makeCard(page, "Bag -Soap Map");
    const dialog = await openCard(page, card.name);

    await row(dialog, "Soap").locator("[data-testid=item-text-rendered]").click();
    await page.keyboard.press("Enter");
    await expect.poll(() => shownOutline(dialog)).toBe("Bag -Soap - Map");
    await page.keyboard.type("Comb");
    await page.keyboard.press("Enter");
    await expect.poll(() => shownOutline(dialog)).toBe("Bag -Soap -Comb - Map");
    // First Backspace outdents, and the field keeps the focus for the second.
    await page.keyboard.press("Backspace");
    await expect.poll(() => shownOutline(dialog)).toBe("Bag -Soap -Comb  Map");
    await page.keyboard.press("Backspace");
    await expect.poll(() => shownOutline(dialog)).toBe("Bag -Soap -Comb Map");

    // Enter in an item with subitems adds its first subitem.
    await row(dialog, "Bag").locator("[data-testid=item-text-rendered]").click();
    await page.keyboard.press("Enter");
    await page.keyboard.type("Razor");
    await expect.poll(() => serverOutline(page, card.id)).toBe("Bag -Razor -Soap -Comb Map");
  });

  test("ticking takes the subitems along and keeps the context of separated ones", async ({ page }) => {
    const card = await makeCard(page, "Bag -Soap -Comb Map");
    const dialog = await openCard(page, card.name);

    await row(dialog, "Soap").getByRole("checkbox").click();
    await expect.poll(() => shownOutline(dialog)).toBe("Bag -Comb Map (Bag) -Soap*");

    await row(dialog, "Bag").getByRole("checkbox").click();
    await expect.poll(() => shownOutline(dialog)).toBe("Map Bag* -Soap* -Comb*");
    await expect.poll(() => serverOutline(page, card.id)).toBe("Bag* -Soap* -Comb* Map");

    // An open subitem of a ticked item: same line the other way round.
    await row(dialog, "Comb").getByRole("checkbox").click();
    await expect.poll(() => shownOutline(dialog)).toBe("(Bag) -Comb Map Bag* -Soap*");

    // The board preview shows the same.
    await page.keyboard.press("Escape");
    const preview = page.locator("[data-testid=checklist-board] .checklist-preview").filter({ hasText: card.name });
    await expect.poll(() => shownOutline(preview)).toBe("(Bag) -Comb Map Bag* -Soap*");
  });

  test("an item is dragged with its subitems and never splits a group", async ({ page }) => {
    const card = await makeCard(page, "Bag -Soap -Comb Map Tent -Pegs");
    const dialog = await openCard(page, card.name);
    await expect.poll(() => shownOutline(dialog)).toBe("Bag -Soap -Comb Map Tent -Pegs");

    await drag(page, row(dialog, "Bag"), row(dialog, "Map"));
    await expect.poll(() => shownOutline(dialog)).toBe("Map Bag -Soap -Comb Tent -Pegs");
    await expect.poll(() => serverOutline(page, card.id)).toBe("Map Bag -Soap -Comb Tent -Pegs");

    // With subitems dropped inside a group: lands after it.
    await drag(page, row(dialog, "Tent"), row(dialog, "Comb"), 0.2);
    await expect.poll(() => serverOutline(page, card.id)).toBe("Map Bag -Soap -Comb Tent -Pegs");
    await expect.poll(() => shownOutline(dialog)).toBe("Map Bag -Soap -Comb Tent -Pegs");

    // Without: joins it.
    await drag(page, row(dialog, "Map"), row(dialog, "Soap"));
    await expect.poll(() => shownOutline(dialog)).toBe("Bag -Soap -Map -Comb Tent -Pegs");
    await expect.poll(() => serverOutline(page, card.id)).toBe("Bag -Soap -Map -Comb Tent -Pegs");

    // A subitem moves alone.
    await drag(page, row(dialog, "Soap"), row(dialog, "Pegs"));
    await expect.poll(() => shownOutline(dialog)).toBe("Bag -Map -Comb Tent -Pegs -Soap");
    await expect.poll(() => serverOutline(page, card.id)).toBe("Bag -Map -Comb Tent -Pegs -Soap");
  });

  /** Drag by `dx` sideways, over the middle of `target` if given; the level shown before the drop. */
  async function dragSideways(page: Page, source: Locator, dx: number, target?: Locator, drop = true) {
    await source.hover();
    const src = (await source.locator(".list-item-drag-handle").boundingBox())!;
    const x = src.x + src.width / 2;
    const y = src.y + src.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 2, y + 3, { steps: 5 });
    await page.waitForTimeout(100);
    const tgt = target && (await target.boundingBox())!;
    const toY = tgt ? tgt.y + tgt.height * 0.8 : y;
    if (tgt) await page.mouse.move(x, toY, { steps: 20 });
    await page.mouse.move(x + dx, toY, { steps: 10 });
    const level = await source.getAttribute("data-level");
    if (drop) await page.mouse.up();
    return level;
  }

  test("dragging sideways indents and outdents", async ({ page }) => {
    const card = await makeCard(page, "Bag Soap Map Tent -Pegs");
    await page.addInitScript(() => {
      (window as any).buzzes = 0;
      Object.defineProperty(navigator, "vibrate", { value: () => ++(window as any).buzzes });
    });
    const dialog = await openCard(page, card.name);
    await expect.poll(() => shownOutline(dialog)).toBe("Bag Soap Map Tent -Pegs");

    // In place, the row shows it before the drop.
    expect(await dragSideways(page, row(dialog, "Soap"), 40)).toBe("1");
    await expect.poll(() => shownOutline(dialog)).toBe("Bag -Soap Map Tent -Pegs");
    await expect.poll(() => serverOutline(page, card.id)).toBe("Bag -Soap Map Tent -Pegs");
    expect(await dragSideways(page, row(dialog, "Soap"), -40)).toBe("0");
    await expect.poll(() => serverOutline(page, card.id)).toBe("Bag Soap Map Tent -Pegs");

    // Too little, and the first item.
    expect(await dragSideways(page, row(dialog, "Soap"), 15)).toBe("0");
    expect(await dragSideways(page, row(dialog, "Bag"), 40)).toBe("0");

    // While moving. The subitems go along.
    expect(await dragSideways(page, row(dialog, "Bag"), 40, row(dialog, "Soap"))).toBe("1");
    await expect.poll(() => serverOutline(page, card.id)).toBe("Soap -Bag Map Tent -Pegs");
    expect(await dragSideways(page, row(dialog, "Tent"), 40)).toBe("1");
    await expect.poll(() => serverOutline(page, card.id)).toBe("Soap -Bag Map -Tent -Pegs");
    await expect.poll(() => shownOutline(dialog)).toBe("Soap -Bag Map -Tent -Pegs");

    // In the middle of its group: the subitems below belong to it now, as in the menu.
    expect(await dragSideways(page, row(dialog, "Tent"), -40)).toBe("0");
    await expect.poll(() => serverOutline(page, card.id)).toBe("Soap -Bag Map Tent -Pegs");
    await expect.poll(() => shownOutline(dialog)).toBe("Soap -Bag Map Tent -Pegs");
    // The vibration is for touch only.
    expect(await page.evaluate(() => (window as any).buzzes)).toBe(0);
  });

  /** The highlighted rows; "(X)" is a context line. */
  const highlighted = (root: Locator) =>
    root.locator("[data-drop-parent]").evaluateAll((els) =>
      els.map((el) => {
        const line = el.getAttribute("data-testid") === "subitem-context";
        const text = el.querySelector(line ? ".md-inline" : "[data-testid=item-text-rendered]")?.textContent?.trim();
        return line ? `(${text})` : text;
      })
    );

  test("the item a dragged one will belong to is highlighted until the drop", async ({ page }) => {
    const card = await makeCard(page, "Bag Soap Map -Pegs");
    const dialog = await openCard(page, card.name);
    await expect.poll(() => shownOutline(dialog)).toBe("Bag Soap Map -Pegs");
    const bag = row(dialog, "Bag");
    const background = () => bag.evaluate((el) => getComputedStyle(el).backgroundColor);
    const plain = await background();
    const size = await bag.boundingBox();

    await dragSideways(page, row(dialog, "Soap"), 40, undefined, false);
    expect(await highlighted(dialog)).toEqual(["Bag"]);
    await expect.poll(background).not.toBe(plain);
    expect(await bag.boundingBox()).toEqual(size);
    // Live: back, and right again.
    const { x, y } = (await row(dialog, "Soap").locator(".list-item-drag-handle").boundingBox())!;
    await page.mouse.move(x - 20, y + 8, { steps: 5 });
    await expect.poll(() => highlighted(dialog)).toEqual([]);
    await page.mouse.move(x + 60, y + 8, { steps: 5 });
    await expect.poll(() => highlighted(dialog)).toEqual(["Bag"]);
    await page.mouse.up();
    await expect.poll(() => highlighted(dialog)).toEqual([]);
    await expect.poll(() => serverOutline(page, card.id)).toBe("Bag -Soap Map -Pegs");
    await expect.poll(background).toBe(plain);

    // A subitem shows its item from the start, and the new one while it moves.
    await dragSideways(page, row(dialog, "Soap"), 10, undefined, false);
    expect(await highlighted(dialog)).toEqual(["Bag"]);
    const pegs = (await row(dialog, "Pegs").boundingBox())!;
    await page.mouse.move(x, pegs.y + pegs.height * 0.8, { steps: 20 });
    await expect.poll(() => highlighted(dialog)).toEqual(["Map"]);
    // Cancelled.
    await page.keyboard.press("Escape");
    await expect.poll(() => highlighted(dialog)).toEqual([]);
    await expect(row(dialog, "Soap")).toBeVisible();
    await page.mouse.up();
  });

  test("the context line is highlighted for an item in the other list", async ({ page }) => {
    const card = await makeCard(page, "Tent Bag* -Soap -Comb Map");
    const dialog = await openCard(page, card.name);
    await expect.poll(() => shownOutline(dialog)).toBe("Tent (Bag) -Soap -Comb Map Bag*");

    await dragSideways(page, row(dialog, "Map"), 40, undefined, false);
    expect(await highlighted(dialog)).toEqual(["(Bag)"]);
    await page.mouse.up();
    await expect.poll(() => highlighted(dialog)).toEqual([]);
    await expect.poll(() => serverOutline(page, card.id)).toBe("Tent Bag* -Soap -Comb -Map");
    // The row that carries the line itself.
    await dragSideways(page, row(dialog, "Soap"), 10, undefined, false);
    expect(await highlighted(dialog)).toEqual(["(Bag)"]);
    await page.mouse.up();
    await expect.poll(() => highlighted(dialog)).toEqual([]);
  });

  /** The guide lines as painted, for normal items and for subitems: "strong", "faint" or "none". */
  const guides = (root: Locator, list = 0) =>
    root.locator("ul.item-list").nth(list).evaluate((list) =>
      ["--guide-0", "--guide-1"]
        .map((name) => parseFloat(getComputedStyle(list).getPropertyValue(name)))
        .map((alpha) => (alpha === 0 ? "none" : alpha > 40 ? "strong" : "faint"))
        .join(" ")
    );

  test("a drag cancelled with Escape changes nothing, a release beside the list counts", async ({ page }) => {
    const card = await makeCard(page, "Bag Soap Map Tent");
    const dialog = await openCard(page, card.name);
    await expect.poll(() => shownOutline(dialog)).toBe("Bag Soap Map Tent");
    const writes: string[] = [];
    page.on("request", (r) => {
      if (r.method() !== "GET" && r.url().includes("/item")) writes.push(`${r.method()} ${r.url()}`);
    });

    await dragSideways(page, row(dialog, "Bag"), 40, row(dialog, "Map"), false);
    await expect.poll(() => shownOutline(dialog)).toBe("Soap Map -Bag Tent");
    await page.keyboard.press("Escape");
    await expect.poll(() => shownOutline(dialog)).toBe("Bag Soap Map Tent");
    await page.mouse.up();

    // The next drag works, also with the pointer far outside the list at the end.
    await dragSideways(page, row(dialog, "Soap"), 40, undefined, false);
    await page.mouse.move(page.viewportSize()!.width - 5, 5, { steps: 5 });
    await page.mouse.up();
    await expect.poll(() => serverOutline(page, card.id)).toBe("Bag -Soap Map Tent");
    await expect.poll(() => shownOutline(dialog)).toBe("Bag -Soap Map Tent");
    // Only the one of the second drag.
    expect(writes).toHaveLength(1);
  });

  test("lines show the two levels until the drop", async ({ page }) => {
    const card = await makeCard(page, "Bag Soap Map -Pegs");
    const dialog = await openCard(page, card.name);
    await expect.poll(() => shownOutline(dialog)).toBe("Bag Soap Map -Pegs");
    expect(await guides(dialog)).toBe("none none");

    await dragSideways(page, row(dialog, "Soap"), 40, undefined, false);
    await expect.poll(() => guides(dialog)).toBe("faint strong");
    // Each just before the checkboxes of its level.
    const gaps = await dialog.locator("ul.item-list").first().evaluate((list) => {
      const row = list.querySelector("[data-row-id] > *")!;
      const left = row.getBoundingClientRect().left;
      const lines = getComputedStyle(row).backgroundPositionX.split(",").map(parseFloat);
      const start = (level: number) =>
        list.querySelector(`[data-level="${level}"] [role=checkbox]`)!.getBoundingClientRect().left - left;
      return [start(0) - lines[0]!, start(1) - lines[1]!];
    });
    for (const gap of gaps) {
      expect(gap).toBeGreaterThan(2);
      expect(gap).toBeLessThan(10);
    }
    const { x, y } = (await row(dialog, "Soap").locator(".list-item-drag-handle").boundingBox())!;
    await page.mouse.move(x - 20, y + 8, { steps: 5 });
    await expect.poll(() => guides(dialog)).toBe("strong faint");
    // First in the list there is only one level, whatever the pointer asks for.
    const bag = (await row(dialog, "Bag").boundingBox())!;
    await page.mouse.move(x + 60, bag.y + bag.height * 0.2, { steps: 20 });
    await expect.poll(() => shownOutline(dialog)).toBe("Soap Bag Map -Pegs");
    await expect.poll(() => guides(dialog)).toBe("strong none");
    await page.mouse.up();
    await expect.poll(() => guides(dialog)).toBe("none none");

    // Cancelled, and with a subitem.
    await dragSideways(page, row(dialog, "Pegs"), 10, undefined, false);
    await expect.poll(() => guides(dialog)).toBe("faint strong");
    await page.keyboard.press("Escape");
    await expect.poll(() => guides(dialog)).toBe("none none");
    await page.mouse.up();
  });

  test("a drag in the checked list shows highlight and lines there only", async ({ page }) => {
    const card = await makeCard(page, "Bag -Soap* Map* Tea* Tent");
    const dialog = await openCard(page, card.name);
    await expect.poll(() => shownOutline(dialog)).toBe("Bag Tent (Bag) -Soap* Map* Tea*");

    // Not the row of Bag in the open list, but the line that stands for it here.
    await dragSideways(page, row(dialog, "Map"), 40, undefined, false);
    expect(await highlighted(dialog)).toEqual(["(Bag)"]);
    await expect.poll(() => guides(dialog, 1)).toBe("faint strong");
    expect(await guides(dialog, 0)).toBe("none none");
    await page.mouse.up();
    await expect.poll(() => highlighted(dialog)).toEqual([]);
    await expect.poll(() => guides(dialog, 1)).toBe("none none");
    await expect.poll(() => serverOutline(page, card.id)).toBe("Bag -Soap* -Map* Tea* Tent");

    await dragSideways(page, row(dialog, "Map"), -40, row(dialog, "Tea"), false);
    expect(await highlighted(dialog)).toEqual([]);
    await expect.poll(() => guides(dialog, 1)).toBe("strong faint");
    await page.mouse.move(0, 0);
    await page.keyboard.press("Escape");
    await expect.poll(() => guides(dialog, 1)).toBe("none none");
    await expect.poll(() => shownOutline(dialog)).toBe("Bag Tent (Bag) -Soap* -Map* Tea*");
    await page.mouse.up();
  });

  test("no lines while a heading is dragged", async ({ page }) => {
    const card = await makeCard(page, "Bag Soap");
    await post(page, `/api/checklist/${card.id}/item`, { kind: "heading", text: "Bath" });
    const dialog = await openCard(page, card.name);
    const heading = dialog.locator("[data-testid=heading-row]");
    await expect(heading).toBeVisible();
    await dragSideways(page, heading, 40, row(dialog, "Soap"), false);
    // It is being dragged: it has changed places.
    await expect(dialog.locator("ul.item-list > li").nth(1)).toContainText("Bath");
    expect(await guides(dialog)).toBe("none none");
    // Cancelled: it goes back.
    await page.keyboard.press("Escape");
    await expect(dialog.locator("ul.item-list > li").nth(2)).toContainText("Bath");
    await page.mouse.up();
  });

  test("offline changes to a group reach the server afterwards", async ({ page }) => {
    const card = await makeCard(page, "Bag -Soap Tent -Pegs Map");
    const dialog = await openCard(page, card.name);
    await expect.poll(() => shownOutline(dialog)).toBe("Bag -Soap Tent -Pegs Map");

    await page.context().setOffline(true);
    await row(dialog, "Bag").getByRole("checkbox").click();
    await row(dialog, "Soap").getByRole("checkbox").click();
    await row(dialog, "Tent").hover();
    await row(dialog, "Tent").locator("[data-testid=delete-item]").click();
    await menu(dialog, "Map", "Indent");
    await expect.poll(() => shownOutline(dialog)).toBe("(Bag) -Soap Pegs -Map Bag*");

    await page.context().setOffline(false);
    await expect.poll(() => serverOutline(page, card.id), { timeout: 15_000 }).toBe("Bag* -Soap Pegs -Map");
    await expect.poll(() => shownOutline(dialog)).toBe("(Bag) -Soap Pegs -Map Bag*");
  });

  test("the public link viewer shows and edits groups", async ({ page, browser }) => {
    const card = await makeCard(page, "Bag -Soap Map");
    const link = async (permission: string) =>
      (await post(page, `/api/checklist/${card.id}/public-links`, { permission })).token as string;
    const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    const anon = await context.newPage();
    try {
      await anon.goto(`/p/${await link("view")}`);
      const viewed = anon.locator("[data-testid=public-items]");
      await expect.poll(() => shownOutline(viewed)).toBe("Bag -Soap Map");
      await expect(viewed.locator("[data-testid=item-menu]")).toHaveCount(0);

      const writes: string[] = [];
      anon.on("request", (r) => {
        if (r.method() !== "GET" && r.url().includes("/item")) writes.push(`${r.method()} ${r.url()}`);
      });
      // Without edit rights there is no handle, and the row itself cannot be dragged.
      for (const permission of ["view", "check"]) {
        await anon.goto(`/p/${await link(permission)}`);
        await expect.poll(() => shownOutline(viewed)).toBe("Bag -Soap Map");
        await expect(viewed.locator(".list-item-drag-handle")).toHaveCount(0);
        const map = (await row(viewed, "Map").boundingBox())!;
        await anon.mouse.move(map.x + map.width / 2, map.y + map.height / 2);
        await anon.mouse.down();
        await anon.mouse.move(map.x + map.width / 2 + 40, map.y - map.height, { steps: 15 });
        expect(await guides(viewed)).toBe("none none");
        await anon.mouse.up();
        await expect.poll(() => shownOutline(viewed)).toBe("Bag -Soap Map");
      }
      expect(writes).toEqual([]);

      await anon.goto(`/p/${await link("edit")}`);
      const items = anon.locator("[data-testid=public-items]");
      await menu(items, "Map", "Indent");
      await expect.poll(() => shownOutline(items)).toBe("Bag -Soap -Map");
      expect(await dragSideways(anon, row(items, "Map"), -40)).toBe("0");
      await expect.poll(() => serverOutline(page, card.id)).toBe("Bag -Soap Map");
      expect(await dragSideways(anon, row(items, "Map"), 40, undefined, false)).toBe("1");
      expect(await highlighted(items)).toEqual(["Bag"]);
      await expect.poll(() => guides(items)).toBe("faint strong");
      // Cancelled first: nothing is written.
      writes.length = 0;
      await anon.keyboard.press("Escape");
      await expect.poll(() => guides(items)).toBe("none none");
      await expect.poll(() => shownOutline(items)).toBe("Bag -Soap Map");
      await anon.mouse.up();
      await dragSideways(anon, row(items, "Map"), 40);
      await expect.poll(() => serverOutline(page, card.id)).toBe("Bag -Soap -Map");
      expect(writes).toHaveLength(1);
      await row(items, "Bag").getByRole("checkbox").click();
      await expect.poll(() => serverOutline(page, card.id)).toBe("Bag* -Soap* -Map*");
      await expect.poll(() => shownOutline(items)).toBe("Bag* -Soap* -Map*");
    } finally {
      await anon.goto("about:blank").catch(() => {});
      await context.close();
    }
  });
});
