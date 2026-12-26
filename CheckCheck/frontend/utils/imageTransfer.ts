// Files that reach a card by drop or paste (issue #49).

/** A drag that carries files. The drags of cards and items carry none. */
export function carriesFiles(data: DataTransfer | null): data is DataTransfer {
  return !!data && Array.from(data.types).includes("Files");
}

/**
 * The images of a paste, empty when the paste belongs to the text field. Office programs put
 * a picture of the copied text next to the text, there the text is wanted.
 */
export function pastedImages(data: DataTransfer | null): File[] {
  if (!data || Array.from(data.types).includes("text/plain")) return [];
  return Array.from(data.files).filter((file) => file.type.startsWith("image/"));
}
