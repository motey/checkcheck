/**
 * Touch (mobile) drag behaviour tests — runs in the "mobile" Playwright project
 * (Pixel 7 = hasTouch + mobile viewport/UA).
 *
 * Scope / why this shape:
 * These assert the behaviour our mobile DnD fix INTRODUCED and that is reliably
 * observable in automation:
 *   1. A plain tap on a card still opens the editor — the longPress we added to
 *      the board must NOT swallow taps.
 *   2. A press-and-hold ARMS the card drag (adds .dnd-longpress) after the
 *      250 ms threshold, while a quick tap does NOT — i.e. the longPress gate
 *      that lets a swipe scroll / a tap open, and only a hold pick up, works.
 *
 * Reordering by touch works in automation only if the pointer events are sent to the
 * element under the finger and leave the list time to render between two moves, see
 * the last test. How it feels on a real device still has to be checked by hand.
 */
import { test, expect, type Locator, type Page } from "@playwright/test";

// ── helpers ──────────────────────────────────────────────────────────────────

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

async function centre(loc: Locator): Promise<{ x: number; y: number }> {
  const b = await loc.boundingBox();
  if (!b) throw new Error("Could not read bounding box");
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

/**
 * Press a touch pointer down on `loc` for `holdMs`, then lift. Returns whether
 * the board's longPress pick-up class (.dnd-longpress) appeared while held — i.e.
 * whether the synthetic drag armed.
 *
 * Uses a hand-dispatched (cancelable) touch PointerEvent rather than CDP touch
 * input on purpose: @formkit/drag-and-drop only ADDS longPressClass when the
 * originating pointerdown is cancelable, and CDP-synthesised pointerdowns are
 * not — so the observable cue only appears for a cancelable event. A real
 * device's touchstart IS cancelable, so this mirrors the on-device cue.
 */
async function touchHold(page: Page, loc: Locator, holdMs: number): Promise<boolean> {
  const p = await centre(loc);
  await loc.evaluate((el, { x, y }) => {
    el.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerType: "touch",
        pointerId: 1,
        isPrimary: true,
        button: 0,
        clientX: x,
        clientY: y,
        bubbles: true,
        cancelable: true,
        composed: true,
      })
    );
  }, p);
  await page.waitForTimeout(holdMs);
  const armed = await page.evaluate(() => !!document.querySelector(".dnd-longpress"));
  // Release so the next interaction starts clean.
  await page.evaluate(({ x, y }) => {
    document.dispatchEvent(
      new PointerEvent("pointerup", {
        pointerType: "touch",
        pointerId: 1,
        isPrimary: true,
        clientX: x,
        clientY: y,
        bubbles: true,
        cancelable: true,
        composed: true,
      })
    );
  }, p);
  return armed;
}

/** The hold that arms the drag, as a phone reports it: with moves of 0 px. */
async function rest(page: Page, at: { x: number; y: number }, ms = 350) {
  await page.evaluate(
    async ({ x, y, ms }) => {
      for (const end = performance.now() + ms; performance.now() < end; ) {
        document.elementFromPoint(x, y)!.dispatchEvent(
          new PointerEvent("pointermove", {
            pointerType: "touch", pointerId: 1, isPrimary: true,
            clientX: x, clientY: y, bubbles: true, cancelable: true, composed: true,
          })
        );
        await new Promise((resolve) => setTimeout(resolve, 16));
      }
    },
    { ...at, ms }
  );
}

/** Record the calls of navigator.vibrate. Call it before the page loads; returns the calls since the last look. */
async function recordBuzzes(page: Page) {
  await page.addInitScript(() => {
    (window as any).buzzes = [];
    Object.defineProperty(navigator, "vibrate", { value: (pattern: unknown) => (window as any).buzzes.push(pattern) });
  });
  return () => page.evaluate(() => (window as any).buzzes.splice(0) as unknown[]);
}

/**
 * Drag the row of a list by touch: `dx` sideways, and to `toY` if given. With `back` the
 * finger returns to where it was sideways. `beforeDrop` can look at the list with the
 * finger still down. `end` "pointercancel" is what the browser sends when it takes the
 * touch away.
 */
async function touchDrag(
  page: Page,
  row: Locator,
  { dx = 0, back = false, toY, beforeDrop, end = "pointerup", handle }: {
    /** Where to press, the drag handle of the row by default. */
    handle?: Locator;
    dx?: number;
    back?: boolean;
    toY?: number;
    beforeDrop?: () => Promise<void>;
    end?: "pointerup" | "pointercancel";
  }
) {
  const at = await centre(handle ?? row.locator(".list-item-drag-handle"));
  const send = (type: string, x: number, y: number) =>
    page.evaluate(
      ({ type, x, y }) =>
        document.elementFromPoint(x, y)!.dispatchEvent(
          new PointerEvent(type, {
            pointerType: "touch", pointerId: 1, isPrimary: true, button: 0,
            clientX: x, clientY: y, bubbles: true, cancelable: true, composed: true,
          })
        ),
      { type, x, y }
    );
  await send("pointerdown", at.x, at.y);
  await rest(page, at);
  const endY = toY ?? at.y;
  for (let i = 1; i <= 10; i++) {
    await send("pointermove", at.x + (dx * i) / 10, at.y + ((endY - at.y) * i) / 10);
    // The list is rendered anew between two moves, as with a real finger.
    await page.waitForTimeout(30);
  }
  for (let i = 9; back && i >= 0; i--) {
    await send("pointermove", at.x + (dx * i) / 10, endY);
    await page.waitForTimeout(30);
  }
  await beforeDrop?.();
  await send(end, back ? at.x : at.x + dx, endY);
}

// ── tests ─────────────────────────────────────────────────────────────────────

test.describe("touch movement", () => {
  test.setTimeout(30_000);

  const cleanup: string[] = [];
  test.afterEach(async ({ page }) => {
    for (const id of cleanup) await apiDelete(page, `/api/checklist/${id}`);
    cleanup.length = 0;
    await page.goto("about:blank").catch(() => {});
  });

  test("a plain tap on a card opens the editor (longPress does not swallow taps)", async ({
    page,
  }) => {
    const name = `Touch-Tap-${Date.now()}`;
    const cl = await apiPost(page, "/api/checklist", { name });
    cleanup.push(cl.id);

    await page.goto("/");
    await page.waitForSelector("[data-testid=checklist-board]");
    const card = page
      .locator("[data-testid=checklist-board] .checklist-preview")
      .filter({ hasText: name });
    await expect(card).toBeVisible();

    // A real touch tap must open the edit modal, not start a drag.
    await card.locator("[data-testid=card-title]").tap();
    await expect(page.locator('[role="dialog"]')).toBeVisible({ timeout: 5_000 });
  });

  test("press-and-hold arms the card drag; a quick tap does not", async ({ page }) => {
    const name = `Touch-Hold-${Date.now()}`;
    const cl = await apiPost(page, "/api/checklist", { name });
    cleanup.push(cl.id);

    await page.goto("/");
    await page.waitForSelector("[data-testid=checklist-board]");
    const card = page
      .locator("[data-testid=checklist-board] .checklist-preview")
      .filter({ hasText: name });
    await expect(card).toBeVisible();

    // A brief touch (below the 250 ms longPress threshold) must NOT pick the
    // card up — otherwise a normal tap/scroll would start a drag.
    expect(await touchHold(page, card, 120), "quick tap should not arm a drag").toBe(false);

    // A press-and-hold past the threshold arms the drag (adds .dnd-longpress).
    expect(await touchHold(page, card, 400), "press-hold should arm the drag").toBe(true);
  });

  test("a card dragged by touch keeps its new place", async ({ page }) => {
    const stamp = Date.now();
    const names = ["C", "B", "A"].map((letter) => `Touch-Board-${letter}-${stamp}`);
    for (const name of names) cleanup.push((await apiPost(page, "/api/checklist", { name })).id);
    await page.goto("/");
    const cards = page
      .locator("[data-testid=checklist-board] > li[data-card-id]:not(#dnd-dragged-node-clone)")
      .filter({ hasText: String(stamp) });
    const titles = cards.locator("[data-testid=card-title]");
    const order = (letters: string) => [...letters].map((letter) => `Touch-Board-${letter}-${stamp}`);
    await expect(titles).toHaveText(order("ABC"));

    // Two columns: straight down from the first to the third.
    const third = (await cards.nth(2).boundingBox())!;
    const saved = page.waitForResponse((r) => r.request().method() !== "GET" && r.url().includes("/api/checklist"));
    await touchDrag(page, cards.nth(0), {
      handle: cards.nth(0).locator("[data-testid=card-title]"),
      toY: third.y + third.height * 0.7,
      beforeDrop: () => expect(titles).toHaveText(order("BCA")),
    });
    expect((await saved).ok()).toBe(true);
    await page.reload();
    await expect(titles).toHaveText(order("BCA"));
  });

  test("a swipe that starts on a card does not leave it picked up", async ({ page }) => {
    const name = `Touch-Swipe-${Date.now()}`;
    cleanup.push((await apiPost(page, "/api/checklist", { name })).id);
    await page.goto("/");
    const card = page.locator("[data-testid=checklist-board] > li").filter({ hasText: name });
    const at = await centre(card);
    const send = (type: string, dy = 0) =>
      card.evaluate(
        (el, { type, x, y }) =>
          el.dispatchEvent(
            new PointerEvent(type, {
              pointerType: "touch", pointerId: 1, isPrimary: true,
              clientX: x, clientY: y, bubbles: true, cancelable: true, composed: true,
            })
          ),
        { type, x: at.x, y: at.y + dy }
      );
    const picked = page.locator(".dnd-longpress, #dnd-dragged-node-clone");
    // The browser takes the touch for scrolling while it still counts as resting.
    await send("pointerdown");
    await send("pointermove", 5);
    await send("pointercancel");
    await page.waitForTimeout(300);
    await expect(picked).toHaveCount(0);
    // Nor does the next touch drag without a hold.
    await send("pointerdown");
    await send("pointermove", 30);
    await expect(picked).toHaveCount(0);
    // A swipe does not become a hold later.
    await page.waitForTimeout(300);
    await send("pointermove", 31);
    await expect(picked).toHaveCount(0);
    await send("pointerup", 31);
  });

  test("dragging a heading by touch folds the items away until the drop", async ({ page }) => {
    const name = `Touch-Section-${Date.now()}`;
    const cl = await apiPost(page, "/api/checklist", { name });
    cleanup.push(cl.id);
    for (const [kind, text] of [["heading", "Bath"], ["item", "Soap"], ["heading", "Food"], ["item", "Bread"]]) {
      await apiPost(page, `/api/checklist/${cl.id}/item`, { kind, text });
    }
    const buzzes = await recordBuzzes(page);

    await page.goto("/");
    const card = page.locator("[data-testid=checklist-board] .checklist-preview").filter({ hasText: name });
    await card.locator("[data-testid=card-title]").tap();
    const dialog = page.locator('[role="dialog"]:has(.checklist)');
    const items = dialog.locator("[data-testid=item-row]:visible");
    await expect(items).toHaveCount(2);

    const handle = dialog.locator("[data-testid=heading-row]").first().locator(".list-item-drag-handle");
    const at = await centre(handle);
    const send = (type: string, dx: number) =>
      handle.evaluate(
        (el, { type, x, y }) =>
          el.dispatchEvent(
            new PointerEvent(type, {
              pointerType: "touch", pointerId: 1, isPrimary: true, button: 0,
              clientX: x, clientY: y, bubbles: true, cancelable: true, composed: true,
            })
          ),
        { type, x: at.x + dx, y: at.y }
      );
    await send("pointerdown", 0);
    // The hold that arms the drag.
    await page.waitForTimeout(350);
    await send("pointermove", 1);
    await expect(items).toHaveCount(0);
    // A heading has no level that could change.
    await send("pointermove", 40);
    await send("pointerup", 40);
    await expect(items).toHaveCount(2);
    expect(await buzzes()).toEqual([]);
  });

  test("dragging an item sideways by touch indents it, also while moving it", async ({ page }) => {
    const name = `Touch-Indent-${Date.now()}`;
    const cl = await apiPost(page, "/api/checklist", { name });
    cleanup.push(cl.id);
    for (const text of ["Bag", "Soap", "Map"]) await apiPost(page, `/api/checklist/${cl.id}/item`, { text });
    const outline = async () =>
      (await (await page.request.get(`/api/checklist/${cl.id}/item?limit=999`)).json()).items
        .map((i: any) => `${"-".repeat(i.position.indentation)}${i.text}`)
        .join(" ");
    const buzzes = await recordBuzzes(page);

    await page.goto("/");
    const card = page.locator("[data-testid=checklist-board] .checklist-preview").filter({ hasText: name });
    await card.locator("[data-testid=card-title]").tap();
    const rows = page.locator('[role="dialog"]:has(.checklist) ul > li:not(#dnd-dragged-node-clone) [data-testid=item-row]');
    await expect(rows).toHaveCount(3);

    const highlighted = page.locator("[data-drop-parent]");
    const showsParent = async (text: string) => {
      await expect(highlighted).toHaveCount(1);
      await expect(highlighted.locator("[data-testid=item-text-rendered]")).toHaveText(text);
    };

    // The lines for the two levels: how strong each one is, in percent.
    const list = page.locator('[role="dialog"] ul.item-list').first();
    const lines = () =>
      list.evaluate((el) =>
        ["--guide-0", "--guide-1"].map((name) => parseFloat(getComputedStyle(el).getPropertyValue(name)))
      );
    const noLines = () => expect.poll(lines).toEqual([0, 0]);

    await touchDrag(page, rows.nth(1), {
      dx: 40,
      beforeDrop: async () => {
        await showsParent("Bag");
        const [normal, sub] = await lines();
        expect(normal).toBeGreaterThan(0);
        expect(sub).toBeGreaterThan(normal!);
        // The row under the finger is a copy, the lines stay in the list.
        const copy = page.locator("#dnd-dragged-node-clone");
        await expect(copy).toHaveCount(1);
        expect(
          await copy.evaluate((el) =>
            [el, ...el.querySelectorAll("*")].filter((e) => getComputedStyle(e).backgroundImage.includes("gradient")).length
          )
        ).toBe(0);
      },
    });
    await expect(highlighted).toHaveCount(0);
    await noLines();
    await expect.poll(outline).toBe("Bag -Soap Map");
    // One buzz when it snaps, none for the start and the drop.
    expect(await buzzes()).toEqual([10]);
    // A subitem that is only picked up, and a drag that the browser cancels.
    await touchDrag(page, rows.nth(1), { beforeDrop: () => showsParent("Bag"), end: "pointercancel" });
    await expect(highlighted).toHaveCount(0);
    await noLines();
    expect(await buzzes()).toEqual([]);
    // First in the list there is only one level.
    await touchDrag(page, rows.nth(0), {
      dx: 40,
      beforeDrop: async () => {
        const [normal, sub] = await lines();
        expect(normal).toBeGreaterThan(0);
        expect(sub).toBe(0);
      },
    });
    await noLines();
    // The finger asks for another level, but the item does not get it.
    expect(await buzzes()).toEqual([]);
    await touchDrag(page, rows.nth(1), { dx: -40, beforeDrop: () => expect(highlighted).toHaveCount(0) });
    await expect.poll(outline).toBe("Bag Soap Map");
    expect(await buzzes()).toEqual([10]);
    await touchDrag(page, rows.nth(1), { dx: 40, back: true });
    await noLines();
    expect(await buzzes()).toEqual([10, 10]);

    const last = (await rows.nth(2).boundingBox())!;
    await touchDrag(page, rows.nth(0), {
      dx: 40,
      toY: last.y + last.height * 0.8,
      beforeDrop: async () => {
        await showsParent("Map");
        // The row under the finger sticks out on the right, the page must not grow.
        expect(await page.evaluate(() => innerWidth)).toBe(page.viewportSize()!.width);
      },
    });
    await expect(highlighted).toHaveCount(0);
    await expect.poll(outline).toBe("Soap Map -Bag");
    expect(await buzzes()).toEqual([10]);

    // Straight down into a group: the place changes the level, not the finger.
    const middle = (await rows.nth(1).boundingBox())!;
    await touchDrag(page, rows.nth(0), { toY: middle.y + middle.height * 0.8, beforeDrop: () => showsParent("Map") });
    await expect.poll(outline).toBe("Map -Soap -Bag");
    expect(await buzzes()).toEqual([10]);
    await touchDrag(page, rows.nth(2), { dx: -40 });
    await expect.poll(outline).toBe("Map -Soap Bag");
    await touchDrag(page, rows.nth(1), { dx: -40 });
    await expect.poll(outline).toBe("Map Soap Bag");
    await buzzes();
    // Cancelled while it is moved and indented: nothing changes, also not later.
    const under = (await rows.nth(1).boundingBox())!;
    const shown = rows.locator("[data-testid=item-text-rendered]");
    await touchDrag(page, rows.nth(0), {
      dx: 40,
      toY: under.y + under.height * 0.8,
      beforeDrop: () => expect(shown).toHaveText(["Soap", "Map", "Bag"]),
      end: "pointercancel",
    });
    await expect(shown).toHaveText(["Map", "Soap", "Bag"]);
    await buzzes();
    // Straight down over normal items.
    const bottom = (await rows.nth(2).boundingBox())!;
    await touchDrag(page, rows.nth(0), { toY: bottom.y + bottom.height * 0.8 });
    await expect.poll(outline).toBe("Soap Bag Map");
    expect(await buzzes()).toEqual([]);
  });

  test("the public link viewer indents by touch, only with edit rights", async ({ page, browser }) => {
    const cl = await apiPost(page, "/api/checklist", { name: `Touch-Public-${Date.now()}` });
    cleanup.push(cl.id);
    for (const text of ["Bag", "Soap", "Map"]) await apiPost(page, `/api/checklist/${cl.id}/item`, { text });
    const outline = async () =>
      (await (await page.request.get(`/api/checklist/${cl.id}/item?limit=999`)).json()).items
        .map((i: any) => `${"-".repeat(i.position.indentation)}${i.text}`)
        .join(" ");
    const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    const anon = await context.newPage();
    try {
      const buzzes = await recordBuzzes(anon);
      const writes: string[] = [];
      anon.on("request", (r) => {
        if (r.method() !== "GET" && r.url().includes("/item")) writes.push(r.url());
      });
      const list = anon.locator("[data-testid=public-unchecked-items]");
      const rows = list.locator("li:not(#dnd-dragged-node-clone) [data-testid=item-row]");
      const texts = rows.locator("[data-testid=item-text-rendered]");
      const highlighted = anon.locator("[data-drop-parent]");
      const open = async (permission: string) => {
        const { token } = await apiPost(page, `/api/checklist/${cl.id}/public-links`, { permission });
        await anon.goto(`/p/${token}`);
        await expect(rows).toHaveCount(3);
      };

      await open("check");
      await expect(list.locator(".list-item-drag-handle")).toHaveCount(0);

      await open("edit");
      const below = (await rows.nth(2).boundingBox())!;
      const shown = async () => {
        await expect(highlighted.locator("[data-testid=item-text-rendered]")).toHaveText("Map");
        await expect(list).toHaveAttribute("data-guide-0", "possible");
        await expect(list).toHaveAttribute("data-guide-1", "active");
      };
      const move = { dx: 40, toY: below.y + below.height * 0.8, beforeDrop: shown };
      await touchDrag(anon, rows.nth(0), { ...move, end: "pointercancel" });
      await expect(texts).toHaveText(["Bag", "Soap", "Map"]);
      await expect(highlighted).toHaveCount(0);
      expect(await buzzes()).toEqual([10]);

      await touchDrag(anon, rows.nth(0), move);
      await expect.poll(outline).toBe("Soap Map -Bag");
      await expect(highlighted).toHaveCount(0);
      await expect(list).not.toHaveAttribute("data-guide-1");
      expect(await buzzes()).toEqual([10]);
      // Only the second drag.
      expect(writes).toHaveLength(1);
    } finally {
      await anon.goto("about:blank").catch(() => {});
      await context.close();
    }
  });
});
