import { toValue, type MaybeRefOrGetter } from "vue";
import { imageUrl, type ImageAccess, type PreviewSize } from "@/utils/cardImages";
import { photoUrl } from "@/utils/photoUrls";
import { isLocalFirstEnabled } from "@/utils/localFirst";
import { useOutbox } from "@/composables/useOutbox";

/**
 * Where an `<img>` gets an image of a card from: usually the server. An image whose upload
 * is queued is read from this device, and the image of a queued copy from its source card.
 */
export function useImageSrc(access: MaybeRefOrGetter<ImageAccess>) {
  /** Reactive. `null` while a photo of this device is read. */
  function srcOf(imageId: string, size?: PreviewSize): string | null {
    const from = toValue(access);
    // No outbox on a public link, and none without the local-first mode.
    if ("token" in from || !isLocalFirstEnabled()) return imageUrl(from, imageId, size);
    const source = useOutbox().imageSources.value.get(imageId);
    if (!source) return imageUrl(from, imageId, size);
    if ("checklistId" in source) return imageUrl({ checklistId: source.checklistId }, source.imageId, size);
    const local = photoUrl(source.photoId);
    if (local === undefined) return null;
    // Not here: another tab may have uploaded it.
    return local ?? imageUrl(from, imageId, size);
  }
  return { srcOf };
}
