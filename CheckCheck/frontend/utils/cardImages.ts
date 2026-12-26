// ── Images on cards: rules (issue #49) ───────────────────────────────────────
//
// Order, layout, URLs and limits, shared by the board card, the editor and the
// public link. Framework-free, unit-tested in plain vitest.

import { fractionalIndexBetween } from "@/utils/outboxOps";

/** The preview sizes the server makes (longer edge in px). */
export const PREVIEW_SIZES = [160, 320, 480, 640, 960] as const;
export type PreviewSize = (typeof PREVIEW_SIZES)[number];

/** In the order of the card. The id decides when two devices picked the same index. */
export function sortImages(images: readonly CardImageType[]): CardImageType[] {
  return [...images].sort((a, b) => a.index - b.index || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// ── Layout ───────────────────────────────────────────────────────────────────

/** One image is a cover above the title, more are a gallery below the note. */
export function imageLayout(images: readonly unknown[]): "none" | "cover" | "gallery" {
  if (!images.length) return "none";
  return images.length === 1 ? "cover" : "gallery";
}

/** Width divided by height. A tall photo is cropped to a square, a panorama to 3:1. */
export const COVER_RATIO_MIN = 1;
export const COVER_RATIO_MAX = 3;

export function coverRatio(image: Pick<CardImageType, "width" | "height">): number {
  if (!(image.width > 0) || !(image.height > 0)) return COVER_RATIO_MIN;
  return Math.min(COVER_RATIO_MAX, Math.max(COVER_RATIO_MIN, image.width / image.height));
}

export interface GalleryTile {
  image: CardImageType;
  /** Spans both columns. */
  wide: boolean;
  /** How many images are not shown, on the last tile only ("+3"). */
  more: number;
}

const GALLERY_TILES_MAX = 4;

/** Tiles of a two column grid: 2 side by side, 3 with a wide one on top, else 2x2. */
export function galleryTiles(images: readonly CardImageType[]): GalleryTile[] {
  const shown = images.slice(0, GALLERY_TILES_MAX);
  return shown.map((image, i) => ({
    image,
    wide: images.length === 3 && i === 0,
    more: i === GALLERY_TILES_MAX - 1 ? images.length - GALLERY_TILES_MAX : 0,
  }));
}

/** The smallest preview that fills a box (CSS px) without being enlarged. */
export function previewSizeFor(
  image: Pick<CardImageType, "width" | "height">,
  boxWidth: number,
  boxHeight: number,
  pixelRatio = 1
): PreviewSize {
  const largest = PREVIEW_SIZES[PREVIEW_SIZES.length - 1]!;
  if (!(image.width > 0) || !(image.height > 0)) return largest;
  const scale = Math.max(boxWidth / image.width, boxHeight / image.height);
  const longEdge = Math.max(image.width, image.height) * scale * pixelRatio;
  return PREVIEW_SIZES.find((size) => size >= longEdge) ?? largest;
}

// ── URLs ─────────────────────────────────────────────────────────────────────

/** Through which access the images are read. */
export type ImageAccess =
  | { checklistId: string }
  /** `grant`: proof that the passphrase of the link was entered. */
  | { token: string; grant?: string | null };

/** URL for an `<img>`: a preview, or the full image without `size`. */
export function imageUrl(access: ImageAccess, imageId: string, size?: PreviewSize): string {
  const base =
    "token" in access
      ? `/api/public/checklist/${encodeURIComponent(access.token)}`
      : `/api/checklist/${encodeURIComponent(access.checklistId)}`;
  const url = `${base}/image/${encodeURIComponent(imageId)}${size ? `/preview/${size}` : ""}`;
  return "token" in access && access.grant ? `${url}?share_grant=${encodeURIComponent(access.grant)}` : url;
}

// ── Limits and places ────────────────────────────────────────────────────────

/** How many images still fit on the card. `null`: the limit is not known. */
export function imageSlotsLeft(images: readonly unknown[], maxPerCard: number | null): number {
  return maxPerCard === null ? Infinity : Math.max(0, maxPerCard - images.length);
}

/** Index for a new image at the end. */
export function nextImageIndex(images: readonly CardImageType[]): number {
  return fractionalIndexBetween(sortImages(images).at(-1)?.index, null);
}

/**
 * The index changes that move an image to place `to` (counted without the image itself).
 * Usually one. When there is no room between the neighbours (two devices added an image
 * offline and picked the same index), all images are numbered again.
 */
export function planImageMove(
  images: readonly CardImageType[],
  imageId: string,
  to: number
): Array<{ id: string; index: number }> {
  const sorted = sortImages(images);
  const from = sorted.findIndex((image) => image.id === imageId);
  if (from === -1) return [];
  const [moved] = sorted.splice(from, 1);
  const place = Math.min(Math.max(0, to), sorted.length);
  if (place === from) return [];
  const before = sorted[place - 1]?.index;
  const after = sorted[place]?.index;
  const index = fractionalIndexBetween(before, after);
  if ((before === undefined || index > before) && (after === undefined || index < after)) {
    return [{ id: imageId, index }];
  }
  sorted.splice(place, 0, moved!);
  return sorted.flatMap((image, i) => (image.index === i ? [] : [{ id: image.id, index: i }]));
}
