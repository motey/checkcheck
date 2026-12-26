// ── Prepare a photo for the upload (issue #49) ───────────────────────────────
//
// The server takes PNG, JPEG, WebP and GIF up to a size limit. Phones deliver more than
// that: HEIC files and photos with 50 megapixels and more. A photo is prepared before it
// is stored or queued, so what waits offline is small and will be accepted later.
//
// Files that already fit are passed on unchanged. The server removes the metadata.

import { ImageProblem } from "@/utils/imageProblems";

/** Long edge in px. Also the largest canvas iOS allows (4096 x 4096). */
export const MAX_EDGE = 4096;
/** Tried one after the other until the file fits the size limit. */
const EDGES = [MAX_EDGE, 3072, 2048, 1536];
const JPEG_QUALITIES = [0.9, 0.8];

export interface PreparedImage {
  blob: Blob;
  width: number;
  height: number;
}

type ImageFormat = "jpeg" | "png" | "webp" | "gif" | "heic" | "avif";

/** A decoded picture, already the right way up. */
export interface DecodedImage {
  width: number;
  height: number;
  source: CanvasImageSource;
  close: () => void;
}

/** What needs a browser. Replaced in tests. */
export interface ImageCodec {
  decode(blob: Blob): Promise<DecodedImage>;
  /** For HEIC where the browser cannot decode it. */
  decodeHeic(blob: Blob): Promise<DecodedImage>;
  hasTransparency(image: DecodedImage): boolean;
  encode(image: DecodedImage, width: number, height: number, type: string, quality?: number): Promise<Blob>;
}

// ── Type from the header ─────────────────────────────────────────────────────

const HEIC_BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "hevm", "hevs", "mif1", "msf1"]);

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

/** The format by content. Extension and declared type are often wrong. */
export function detectFormat(bytes: Uint8Array): ImageFormat | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  if (bytes[0] === 0x89 && ascii(bytes, 1, 7) === "PNG\r\n\x1a\n") return "png";
  if (/^GIF8[79]a$/.test(ascii(bytes, 0, 6))) return "gif";
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return "webp";
  if (ascii(bytes, 4, 4) !== "ftyp") return null;
  const boxEnd = Math.min(new DataView(bytes.buffer, bytes.byteOffset).getUint32(0), bytes.length);
  const brands = [ascii(bytes, 8, 4)];
  for (let i = 16; i + 4 <= boxEnd; i += 4) brands.push(ascii(bytes, i, 4));
  // `mif1` only says "a picture in a HEIF container", so AVIF comes first.
  if (brands.includes("avif") || brands.includes("avis")) return "avif";
  return brands.some((brand) => HEIC_BRANDS.has(brand)) ? "heic" : null;
}

/** Whether decoding and encoding again would lose the animation. */
export function isAnimated(bytes: Uint8Array, format: ImageFormat): boolean {
  if (format === "gif") return true; // or not, a GIF is small enough either way
  if (format === "webp") return ascii(bytes, 12, 4) === "VP8X" && (bytes[20]! & 0x02) !== 0;
  if (format !== "png") return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 8; i + 8 <= bytes.length; i += 12 + view.getUint32(i)) {
    const chunk = ascii(bytes, i + 4, 4);
    if (chunk === "acTL") return true;
    if (chunk === "IDAT") return false;
  }
  return false;
}

export function fitWithin(width: number, height: number, edge: number): { width: number; height: number } {
  const scale = Math.min(1, edge / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

// ── Preparation ──────────────────────────────────────────────────────────────

async function decodeAny(blob: Blob, format: ImageFormat, codec: ImageCodec): Promise<DecodedImage> {
  try {
    return await codec.decode(blob);
  } catch (err) {
    if (format === "heic") return codec.decodeHeic(blob);
    throw new ImageProblem(format === "avif" ? "image_unsupported" : "image_unreadable", { cause: err });
  }
}

async function prepare(file: Blob, maxFileSize: number | null, codec: ImageCodec): Promise<PreparedImage> {
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    // Read once and completely: a picked file can become unreadable later.
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch (err) {
    throw new ImageProblem("image_unreadable", { cause: err });
  }
  const format = detectFormat(bytes);
  if (!format) throw new ImageProblem("image_unsupported");
  const original = new Blob([bytes], { type: `image/${format}` });
  const fits = (blob: Blob) => maxFileSize === null || blob.size <= maxFileSize;

  const image = await decodeAny(original, format, codec);
  try {
    const { width, height } = image;
    if (isAnimated(bytes, format)) {
      if (!fits(original)) throw new ImageProblem("image_too_large");
      return { blob: original, width, height };
    }
    const accepted = format !== "heic" && format !== "avif";
    if (accepted && fits(original) && Math.max(width, height) <= MAX_EDGE) {
      return { blob: original, width, height };
    }
    const transparent = format !== "jpeg" && format !== "heic" && codec.hasTransparency(image);
    const type = transparent ? "image/png" : "image/jpeg";
    let tried = 0;
    for (const edge of EDGES) {
      const target = fitWithin(width, height, edge);
      if (target.width === tried) continue; // smaller than this edge anyway
      tried = target.width;
      for (const quality of transparent ? [undefined] : JPEG_QUALITIES) {
        const blob = await codec.encode(image, target.width, target.height, type, quality);
        if (fits(blob)) return { blob, ...target };
      }
    }
    throw new ImageProblem("image_too_large");
  } finally {
    image.close();
  }
}

/** One photo at a time: a decoded one takes up to 200 MB. */
let chain: Promise<unknown> = Promise.resolve();

/** @throws ImageProblem */
export function prepareImage(
  file: Blob,
  maxFileSize: number | null,
  codec: ImageCodec = browserCodec
): Promise<PreparedImage> {
  const result = chain.then(async () => {
    try {
      return await prepare(file, maxFileSize, codec);
    } catch (err) {
      throw err instanceof ImageProblem ? err : new ImageProblem("image_unreadable", { cause: err });
    }
  });
  chain = result.catch(() => {});
  return result;
}

// ── Browser ──────────────────────────────────────────────────────────────────

function drawOnCanvas<T>(
  image: DecodedImage,
  width: number,
  height: number,
  use: (canvas: HTMLCanvasElement, context: CanvasRenderingContext2D) => T
): T {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("no canvas");
  context.imageSmoothingQuality = "high";
  context.drawImage(image.source, 0, 0, width, height);
  return use(canvas, context);
}

export const browserCodec: ImageCodec = {
  // An <img> and not createImageBitmap: it applies the EXIF orientation in every browser.
  async decode(blob) {
    const url = URL.createObjectURL(blob);
    const close = () => URL.revokeObjectURL(url);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return { width: img.naturalWidth, height: img.naturalHeight, source: img, close };
    } catch (err) {
      close();
      throw err;
    }
  },
  async decodeHeic(blob) {
    let converter: typeof import("heic-to/csp");
    try {
      // 3 MB, so only when needed and not in the offline copy of the app (nuxt.config.ts).
      converter = await import("heic-to/csp");
    } catch (err) {
      throw new ImageProblem("image_converter_unavailable", { cause: err });
    }
    const bitmap = await converter.heicTo({ blob, type: "bitmap" });
    return { width: bitmap.width, height: bitmap.height, source: bitmap, close: () => bitmap.close() };
  },
  hasTransparency(image) {
    // On a small copy: a transparent area of any relevant size still shows there.
    const { width, height } = fitWithin(image.width, image.height, 64);
    return drawOnCanvas(image, width, height, (_, context) => {
      const { data } = context.getImageData(0, 0, width, height);
      for (let i = 3; i < data.length; i += 4) if (data[i]! < 255) return true;
      return false;
    });
  },
  encode(image, width, height, type, quality) {
    return drawOnCanvas(
      image,
      width,
      height,
      (canvas) =>
        new Promise<Blob>((resolve, reject) =>
          canvas.toBlob(
            (blob) => {
              // Safari keeps the memory of a canvas for a while otherwise.
              canvas.width = canvas.height = 0;
              if (blob) resolve(blob);
              else reject(new Error("encoding failed"));
            },
            type,
            quality
          )
        )
    );
  },
};
