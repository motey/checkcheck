import { describe, expect, it } from "vitest";
import { carriesFiles, pastedImages } from "@/utils/imageTransfer";
import { formatBytes } from "@/utils/formatBytes";

const data = (types: string[], files: File[] = []) => ({ types, files }) as unknown as DataTransfer;
const file = (type: string) => new File(["x"], "x", { type });

describe("files that reach a card", () => {
  it("a drag of cards or items is no drag of files", () => {
    expect(carriesFiles(data(["Files"]))).toBe(true);
    expect(carriesFiles(data(["text/plain", "text/html"]))).toBe(false);
    expect(carriesFiles(null)).toBe(false);
  });

  it("a paste with text stays with the text field", () => {
    const image = file("image/png");
    expect(pastedImages(data(["Files"], [image]))).toEqual([image]);
    // "Copy image" in a browser adds HTML, a spreadsheet adds the text.
    expect(pastedImages(data(["text/html", "Files"], [image]))).toEqual([image]);
    expect(pastedImages(data(["text/plain", "text/html", "Files"], [image]))).toEqual([]);
    expect(pastedImages(data(["Files"], [file("application/pdf")]))).toEqual([]);
    expect(pastedImages(null)).toEqual([]);
  });
});

it("formats sizes", () => {
  const MB = 1024 * 1024;
  expect([0, 1000, 0.4 * MB, 12.3 * MB, 1024 * MB, 1536 * MB].map(formatBytes)).toEqual([
    "0 MB",
    "less than 0.1 MB",
    "0.4 MB",
    "12 MB",
    "1 GB",
    "1.5 GB",
  ]);
});
