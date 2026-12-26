// The rules of the preparation. Canvas and decoders are replaced, they need a browser.
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  detectFormat,
  fitWithin,
  isAnimated,
  prepareImage,
  type DecodedImage,
  type ImageCodec,
} from "@/utils/imagePrepare";
import { ImageProblem } from "@/utils/imageProblems";

const text = (s: string) => [...s].map((c) => c.charCodeAt(0));
const u32 = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const chunk = (name: string, length = 0) => [...u32(length), ...text(name), ...Array(length + 4).fill(0)];
const ftyp = (...brands: string[]) => [
  ...u32(12 + brands.length * 4),
  ...text("ftyp"),
  ...text(brands[0]!),
  ...u32(0),
  ...brands.slice(1).flatMap(text),
];
const PNG = [0x89, ...text("PNG\r\n\x1a\n")];
const JPEG = [0xff, 0xd8, 0xff, 0xe0];
const webp = (flags: number) => [...text("RIFF"), 0, 0, 0, 0, ...text("WEBPVP8X"), 10, 0, 0, 0, flags, 0, 0, 0];
const HEIC = ftyp("mif1", "mif1", "heic");
const AVIF = ftyp("mif1", "avif", "mif1");
const bytes = (data: number[]) => new Uint8Array(data);
/** The declared type is wrong on purpose. */
const file = (data: number[]) => new Blob([bytes(data)], { type: "application/pdf" });

describe("format by content", () => {
  it.each([
    ["jpeg", JPEG],
    ["png", PNG],
    ["gif", text("GIF89a")],
    ["webp", webp(0)],
    ["heic", ftyp("heic", "mif1")],
    ["heic", HEIC],
    ["avif", AVIF],
    [null, ftyp("isom", "mp42")],
    [null, text("<svg xmlns=''/>")],
    [null, []],
  ])("%s", (format, data) => expect(detectFormat(bytes(data))).toBe(format));

  it("finds animations", () => {
    expect(isAnimated(bytes(webp(0x02)), "webp")).toBe(true);
    expect(isAnimated(bytes(webp(0x10)), "webp")).toBe(false);
    expect(isAnimated(bytes([...PNG, ...chunk("IHDR", 13), ...chunk("acTL", 8), ...chunk("IDAT")]), "png")).toBe(true);
    expect(isAnimated(bytes([...PNG, ...chunk("IHDR", 13), ...chunk("IDAT"), ...chunk("acTL", 8)]), "png")).toBe(false);
    expect(isAnimated(bytes(PNG), "png")).toBe(false);
  });
});

it("scales down only", () => {
  expect(fitWithin(8000, 6000, 4096)).toEqual({ width: 4096, height: 3072 });
  expect(fitWithin(300, 200, 4096)).toEqual({ width: 300, height: 200 });
  expect(fitWithin(20000, 2, 4096)).toEqual({ width: 4096, height: 1 });
});

describe("preparation", () => {
  let size = { width: 800, height: 600 };
  let transparent = false;
  const close = vi.fn();
  const image = (): DecodedImage => ({ ...size, source: {} as any, close });
  const codec = {
    decode: vi.fn(async (_: Blob) => image()),
    decodeHeic: vi.fn(async (_: Blob) => image()),
    hasTransparency: () => transparent,
    encode: vi.fn(async (_: DecodedImage, width: number, height: number, type: string, quality?: number) => {
      const bytesPerPixel = type === "image/png" ? 0.01 : 0.001 * (quality ?? 1);
      return new Blob([new Uint8Array(Math.round(width * height * bytesPerPixel))], { type });
    }),
  } satisfies ImageCodec;
  const prepare = (data: number[], max: number | null = 1_000_000) => prepareImage(file(data), max, codec);

  beforeEach(() => {
    size = { width: 800, height: 600 };
    transparent = false;
    vi.clearAllMocks();
    codec.decode.mockImplementation(async () => image());
    codec.decodeHeic.mockImplementation(async () => image());
  });

  it("leaves a file that fits as it is, with its real type", async () => {
    const res = await prepare(JPEG);
    expect(res).toMatchObject({ width: 800, height: 600 });
    expect(res.blob.type).toBe("image/jpeg");
    expect(new Uint8Array(await res.blob.arrayBuffer())).toEqual(bytes(JPEG));
    expect(codec.encode).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it("scales a large photo down", async () => {
    size = { width: 8000, height: 6000 };
    expect(await prepare(JPEG)).toMatchObject({ width: 4096, height: 3072, blob: { type: "image/jpeg" } });
  });

  it("keeps transparency", async () => {
    size = { width: 5000, height: 1000 };
    transparent = true;
    expect((await prepare(PNG)).blob.type).toBe("image/png");
    transparent = false;
    expect((await prepare(PNG)).blob.type).toBe("image/jpeg");
  });

  it("converts HEIC and AVIF to JPEG, the converter only where the browser needs it", async () => {
    expect((await prepare(HEIC)).blob.type).toBe("image/jpeg");
    expect((await prepare(AVIF)).blob.type).toBe("image/jpeg");
    expect(codec.decodeHeic).not.toHaveBeenCalled();
    codec.decode.mockRejectedValueOnce(new Error("no HEIC"));
    expect((await prepare(HEIC)).blob.type).toBe("image/jpeg");
    expect(codec.decodeHeic).toHaveBeenCalledOnce();
  });

  it("lowers quality and size until the file fits", async () => {
    size = { width: 4096, height: 4096 };
    // 15.1 kB at 0.9, 13.4 kB at 0.8, then 8.5 kB with an edge of 3072.
    expect((await prepare(HEIC, 14_000)).width).toBe(4096);
    expect((await prepare(HEIC, 9_000)).width).toBe(3072);
    await expect(prepare(HEIC, 100)).rejects.toMatchObject({ code: "image_too_large" });
  });

  it("passes animations on, or refuses them", async () => {
    size = { width: 9000, height: 10 };
    const gif = text("GIF89a-and-some-frames");
    expect(await prepare(gif)).toMatchObject({ width: 9000, blob: { type: "image/gif", size: gif.length } });
    await expect(prepare(gif, 5)).rejects.toMatchObject({ code: "image_too_large" });
    expect(codec.encode).not.toHaveBeenCalled();
  });

  it("says what is wrong", async () => {
    await expect(prepare(text("hello"))).rejects.toMatchObject({ code: "image_unsupported" });
    codec.decode.mockRejectedValueOnce(new Error("damaged"));
    await expect(prepare(JPEG)).rejects.toMatchObject({ code: "image_unreadable" });
    codec.decode.mockRejectedValueOnce(new Error("no HEIC"));
    codec.decodeHeic.mockRejectedValueOnce(new ImageProblem("image_converter_unavailable"));
    await expect(prepare(HEIC)).rejects.toMatchObject({ code: "image_converter_unavailable" });
    codec.decode.mockRejectedValueOnce(new Error("no HEIC"));
    codec.decodeHeic.mockRejectedValueOnce("damaged");
    await expect(prepare(HEIC)).rejects.toMatchObject({ code: "image_unreadable" });
    size = { width: 8000, height: 10 };
    codec.encode.mockRejectedValueOnce(new Error("no canvas"));
    await expect(prepare(JPEG)).rejects.toBeInstanceOf(ImageProblem);
    expect(close).toHaveBeenCalledOnce();
  });

  it("works on one photo at a time, also after a failure", async () => {
    let open = 0;
    let most = 0;
    codec.decode.mockImplementation(async () => {
      most = Math.max(most, ++open);
      await new Promise((r) => setTimeout(r, 1));
      return { ...image(), close: () => open-- };
    });
    const results = await Promise.allSettled([prepare(JPEG), prepare(text("hello")), prepare(PNG), prepare(HEIC)]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled", "fulfilled"]);
    expect(most).toBe(1);
  });
});
