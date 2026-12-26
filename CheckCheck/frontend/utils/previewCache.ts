// ── Previews the service worker keeps for offline use (issue #49) ────────────
//
// Filled by the runtime cache in nuxt.config.ts, under the same name.

export const PREVIEW_CACHE = "card-image-previews";

/** Account switch and logout: the next user must not find the pictures of the last one. */
export async function clearPreviewCache(): Promise<void> {
  // Missing without https.
  if (typeof caches === "undefined") return;
  await caches.delete(PREVIEW_CACHE).catch(() => false);
}
