import { shallowReactive } from "vue";
import { readPhoto } from "@/utils/photoDb";

// ── Object URLs for photos that are only on this device (issue #49) ──────────
//
// Kept until the account changes and not only until the upload: the card shows the photo
// until the preview of the server is loaded, and Blobs in object URLs do not have to stay
// in memory.

/** `null`: there is no such photo here. */
const urls = shallowReactive(new Map<string, string | null>());
const loading = new Set<string>();

/** Reactive. `undefined` while the photo is read, `null` when it is not on this device. */
export function photoUrl(id: string): string | null | undefined {
  if (!urls.has(id) && !loading.has(id)) void load(id);
  return urls.get(id);
}

async function load(id: string): Promise<void> {
  loading.add(id);
  let photo: Blob | null = null;
  try {
    photo = await readPhoto(id);
  } catch (err) {
    console.warn("[photos] failed to read", err);
  }
  // Forgotten meanwhile.
  if (loading.delete(id)) urls.set(id, photo && URL.createObjectURL(photo));
}

export function forgetPhotoUrls(): void {
  for (const url of urls.values()) if (url) URL.revokeObjectURL(url);
  urls.clear();
  loading.clear();
}
