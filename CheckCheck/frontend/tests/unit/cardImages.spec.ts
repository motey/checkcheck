import { describe, expect, it } from "vitest";
import {
  coverRatio,
  galleryTiles,
  imageLayout,
  imageSlotsLeft,
  imageUrl,
  nextImageIndex,
  planImageMove,
  previewSizeFor,
  sortImages,
} from "@/utils/cardImages";
import { imageProblemText } from "@/utils/imageProblems";

const image = (id: string, index = 0, width = 400, height = 300): CardImageType => ({
  id,
  index,
  width,
  height,
  size: 1,
  mime_type: "image/jpeg",
});
const images = (n: number) => Array.from({ length: n }, (_, i) => image(`i${i}`, i));
const ids = (list: readonly CardImageType[]) => list.map((i) => i.id).join("");

describe("layout", () => {
  it("one image is a cover, more are a gallery", () => {
    expect([0, 1, 2, 9].map((n) => imageLayout(images(n)))).toEqual(["none", "cover", "gallery", "gallery"]);
  });

  it("limits the shape of the cover", () => {
    expect(coverRatio(image("a", 0, 400, 200))).toBe(2);
    expect(coverRatio(image("a", 0, 1080, 2400))).toBe(1);
    expect(coverRatio(image("a", 0, 9000, 1000))).toBe(3);
    expect(coverRatio(image("a", 0, 0, 0))).toBe(1);
  });

  it.each([
    [2, [false, false], 0],
    [3, [true, false, false], 0],
    [4, [false, false, false, false], 0],
    [7, [false, false, false, false], 3],
  ])("%i images", (n, wide, more) => {
    const tiles = galleryTiles(images(n));
    expect(tiles.map((t) => t.wide)).toEqual(wide);
    expect(tiles.at(-1)!.more).toBe(more);
    expect(tiles.slice(0, -1).every((t) => t.more === 0)).toBe(true);
  });

  it("asks for the smallest preview that is sharp", () => {
    expect(previewSizeFor(image("a", 0, 4000, 3000), 240, 180)).toBe(320);
    expect(previewSizeFor(image("a", 0, 4000, 3000), 240, 180, 2)).toBe(480);
    // A tall image in a square box: its width has to fill the box.
    expect(previewSizeFor(image("a", 0, 1000, 2000), 200, 200)).toBe(480);
    expect(previewSizeFor(image("a", 0, 4000, 3000), 2000, 1500)).toBe(960);
  });
});

it("URLs of a card and of a public link", () => {
  expect(imageUrl({ checklistId: "c" }, "i")).toBe("/api/checklist/c/image/i");
  expect(imageUrl({ checklistId: "c" }, "i", 320)).toBe("/api/checklist/c/image/i/preview/320");
  expect(imageUrl({ token: "t" }, "i", 160)).toBe("/api/public/checklist/t/image/i/preview/160");
  expect(imageUrl({ token: "t", grant: "a&b" }, "i")).toBe("/api/public/checklist/t/image/i?share_grant=a%26b");
});

describe("order", () => {
  it("sorts by index, then by id", () => {
    expect(ids(sortImages([image("c", 1), image("b", 2), image("a", 1)]))).toBe("acb");
  });

  it("adds at the end", () => {
    expect(nextImageIndex([])).toBe(0);
    expect(nextImageIndex([image("a", 3), image("b", 1)])).toBe(3.4);
  });

  const move = (list: CardImageType[], id: string, to: number) => {
    const changes = planImageMove(list, id, to);
    const moved = list.map((i) => ({ ...i, index: changes.find((c) => c.id === i.id)?.index ?? i.index }));
    return { changes, order: ids(sortImages(moved)) };
  };
  const abc = [image("a", 0), image("b", 1), image("c", 2)];

  it.each([
    ["a", 2, "bca"],
    ["a", 1, "bac"],
    ["c", 0, "cab"],
    ["b", 99, "acb"],
  ])("moves %s to %i with one change", (id, to, order) => {
    const res = move(abc, id, to);
    expect(res.order).toBe(order);
    expect(res.changes).toHaveLength(1);
  });

  it("changes nothing without a move", () => {
    expect(planImageMove(abc, "b", 1)).toEqual([]);
    expect(planImageMove(abc, "gone", 0)).toEqual([]);
  });

  it("numbers again when two images have the same index", () => {
    const same = [image("a", 1), image("b", 1), image("c", 1)];
    expect(move(same, "c", 1).order).toBe("acb");
    expect(move(same, "a", 1).order).toBe("bac");
  });

  it("numbers again when there is no number left between two images", () => {
    const tight = [image("a", 1), image("b", 1 + Number.EPSILON), image("c", 5)];
    expect(move(tight, "c", 1).order).toBe("acb");
  });
});

it("room on the card", () => {
  expect(imageSlotsLeft(images(3), 10)).toBe(7);
  expect(imageSlotsLeft(images(12), 10)).toBe(0);
  expect(imageSlotsLeft(images(3), null)).toBe(Infinity);
});

it("says why an image was refused", () => {
  const limits = { maxFileSize: 20 * 1024 * 1024, maxPerCard: 10 };
  expect(imageProblemText("image_too_large", limits, 413)).toContain("20 MB");
  expect(imageProblemText("image_card_limit", limits, 409)).toContain("10 images");
  expect(imageProblemText(undefined, limits, 413)).toContain("proxy");
  expect(imageProblemText("something_new", limits, 403)).toContain("edit");
});
