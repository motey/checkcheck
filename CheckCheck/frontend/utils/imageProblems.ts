// ── Why an image could not be added (issue #49) ──────────────────────────────
//
// One list of reasons for both moments: right when the user picks the photo, and
// when a queued upload is refused, possibly days later.

/** `detail.code` of a refused upload (docs/SYNC_PROTOCOL.md, "A refused image"). */
export type ServerImageProblem =
  | "images_disabled"
  | "image_card_limit"
  | "image_too_large"
  | "image_quota_exceeded"
  | "image_unsupported";

/** Reasons that come up on the device. */
export type LocalImageProblem =
  /** The browser cannot read the file or the picture in it. */
  | "image_unreadable"
  /** HEIC, and the converter could not be loaded. */
  | "image_converter_unavailable"
  /** The browser refused to store the photo. */
  | "image_storage_failed"
  /** The stored photo was gone when its turn to upload came. */
  | "image_lost";

export type ImageProblemCode = ServerImageProblem | LocalImageProblem;

export class ImageProblem extends Error {
  constructor(
    readonly code: ImageProblemCode,
    options?: ErrorOptions
  ) {
    super(code, options);
    this.name = "ImageProblem";
  }
}

export interface ImageLimits {
  /** Bytes. `null`: not known. */
  maxFileSize: number | null;
  maxPerCard: number | null;
}

/** A sentence for the user. `status` helps where the server sent no code. */
export function imageProblemText(
  code: string | undefined,
  limits: ImageLimits,
  status?: number
): string {
  switch (code) {
    case "images_disabled":
      return "Images are switched off on this server.";
    case "image_card_limit":
      return limits.maxPerCard === null
        ? "The card has the maximum number of images."
        : `A card can have ${limits.maxPerCard} images at most.`;
    case "image_too_large":
      return limits.maxFileSize === null
        ? "The file is too large."
        : `The file is too large. The limit is ${Math.floor(limits.maxFileSize / (1024 * 1024))} MB.`;
    case "image_quota_exceeded":
      return "Your image storage is full. Remove images you no longer need.";
    case "image_unsupported":
      return "The file is damaged, too large in pixels, or not a supported image format.";
    case "image_unreadable":
      return "The file could not be read as an image.";
    case "image_converter_unavailable":
      return "This photo format (HEIC) has to be converted first, and the converter could not be loaded. Try again when you are online.";
    case "image_storage_failed":
      return "Your browser could not store the photo. The storage of this device may be full.";
    case "image_lost":
      return "The photo was no longer stored on this device, for example because the browser cleared its storage.";
  }
  if (status === 413) return "The file is too large for a proxy in front of the server.";
  if (status === 403) return "You may no longer edit this card.";
  if (status === 404 || status === 410) return "The card or the image no longer exists.";
  return "The server refused it.";
}
