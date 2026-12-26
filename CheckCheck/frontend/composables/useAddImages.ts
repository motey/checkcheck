import { computed, reactive, ref, toValue, type MaybeRefOrGetter } from "vue";
import { useCheckListsStore } from "@/stores/checklist";
import { usePublicConfigStore } from "@/stores/publicConfig";
import { usePermissions } from "@/composables/usePermissions";
import { imageSlotsLeft } from "@/utils/cardImages";
import { prepareImage } from "@/utils/imagePrepare";
import { ImageProblem, imageProblemText } from "@/utils/imageProblems";
import { carriesFiles } from "@/utils/imageTransfer";
import { errorCodeOf } from "@/utils/outbox";

/** Photos that are being prepared, per card. Shared: the button and the card both need it. */
const preparing = reactive(new Map<string, number>());

/** Add images to a card, from wherever they come (picker, camera, drop, paste). */
export function useAddImages(checkListId: MaybeRefOrGetter<string>) {
  const store = useCheckListsStore();
  const config = usePublicConfigStore();
  const { can } = usePermissions();
  const toast = useToast();

  const canAdd = computed(() => config.imagesEnabled && can(store.get(toValue(checkListId)), "edit"));
  const addingCount = computed(() => preparing.get(toValue(checkListId)) ?? 0);

  async function addFiles(files: Iterable<File> | null | undefined): Promise<void> {
    const cardId = toValue(checkListId);
    const queue = [...(files ?? [])];
    if (!canAdd.value || !queue.length) return;
    const count = (by: number) => preparing.set(cardId, (preparing.get(cardId) ?? 0) + by);
    const limits = config.imageLimits;
    const problems = new Map<string, number>();
    count(queue.length);
    // One after the other: they keep the order in which they were chosen.
    for (const file of queue) {
      try {
        // Before the work of preparing it. The store checks again.
        if (!imageSlotsLeft(store.get(cardId)?.images ?? [], limits.maxPerCard)) {
          throw new ImageProblem("image_card_limit");
        }
        await store.addImage(cardId, await prepareImage(file, limits.maxFileSize));
      } catch (error) {
        if (!(error instanceof ImageProblem)) console.error("Could not add an image", error);
        const text = problemText(error);
        problems.set(text, (problems.get(text) ?? 0) + 1);
      } finally {
        count(-1);
      }
    }
    for (const [description, n] of problems) {
      toast.add({
        title: n === 1 ? "Image not added" : `${n} images not added`,
        description,
        icon: "i-lucide-image-off",
        color: "error",
      });
    }
  }

  function problemText(error: unknown): string {
    const { imageLimits } = config;
    if (error instanceof ImageProblem) return imageProblemText(error.code, imageLimits);
    const status = (error as { statusCode?: number } | null)?.statusCode;
    return imageProblemText(errorCodeOf(error), imageLimits, status);
  }

  // Files dragged over the card. Bind `dropHandlers` with v-on: in the capture phase, so the
  // drag and drop of cards and items never sees them.
  const dropActive = ref(false);
  function onDrag(event: DragEvent): void {
    if (!carriesFiles(event.dataTransfer) || !canAdd.value) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "copy";
    dropActive.value = true;
  }
  const dropHandlers = {
    dragenterCapture: onDrag,
    dragoverCapture: onDrag,
    dragleaveCapture(event: DragEvent) {
      const card = event.currentTarget as HTMLElement;
      if (!card.contains(event.relatedTarget as Node | null)) dropActive.value = false;
    },
    dropCapture(event: DragEvent) {
      dropActive.value = false;
      if (!carriesFiles(event.dataTransfer) || !canAdd.value) return;
      event.preventDefault();
      event.stopPropagation();
      void addFiles(event.dataTransfer.files);
    },
  };

  return { canAdd, addingCount, addFiles, dropActive, dropHandlers };
}
