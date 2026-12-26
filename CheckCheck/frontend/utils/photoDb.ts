import { openDB, type IDBPDatabase } from "idb";
import { ImageProblem } from "@/utils/imageProblems";

// ── Photos waiting for their upload (issue #49) ──────────────────────────────
//
// The outbox op of a new image only names the image id, the picture itself is here, so
// loading the queue does not load every photo into memory. A database of its own: photos
// must not be lost with a new snapshot version, and a problem with the largest data must
// not get in the way of the outbox.
//
// Stored as ArrayBuffer, not as Blob: WebKit has a history of losing Blobs in IndexedDB.

const DB_NAME = "checkcheck-photos";
const DB_VERSION = 1;
const STORE = "photos";

interface StoredPhoto {
  id: string;
  type: string;
  data: ArrayBuffer;
  savedAt: number;
}

let dbPromise: Promise<IDBPDatabase> | null = null;

function open(): Promise<IDBPDatabase> {
  dbPromise ??= openDB(DB_NAME, DB_VERSION, {
    upgrade: (db) => void db.createObjectStore(STORE, { keyPath: "id" }),
    terminated: () => (dbPromise = null),
  }).catch((err) => {
    dbPromise = null;
    throw err;
  });
  return dbPromise;
}

/** @throws ImageProblem `image_storage_failed`, e.g. when the storage is full. */
export async function savePhoto(id: string, photo: Blob, now = Date.now()): Promise<void> {
  try {
    const stored: StoredPhoto = { id, type: photo.type, data: await photo.arrayBuffer(), savedAt: now };
    await (await open()).put(STORE, stored);
  } catch (err) {
    throw new ImageProblem("image_storage_failed", { cause: err });
  }
}

/** `null` when there is no such photo. Throws when the storage does not answer. */
export async function readPhoto(id: string): Promise<Blob | null> {
  const stored = (await (await open()).get(STORE, id)) as StoredPhoto | undefined;
  return stored ? new Blob([stored.data], { type: stored.type }) : null;
}

export async function removePhotos(ids: readonly string[]): Promise<void> {
  if (!ids.length) return;
  try {
    const tx = (await open()).transaction(STORE, "readwrite");
    await Promise.all([...ids.map((id) => tx.store.delete(id)), tx.done]);
  } catch (err) {
    // Left over photos are removed by the next `prunePhotos`.
    console.warn("[photos] failed to remove", err);
  }
}

/** Account switch and logout. */
export async function clearPhotos(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  await (await open()).clear(STORE);
}

const PRUNE_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Remove photos no queued op needs, e.g. after a crash between storing a photo and
 * queueing its op. Only old ones: another tab may be between these two steps right now.
 */
export async function prunePhotos(neededIds: ReadonlySet<string>, now = Date.now()): Promise<void> {
  const db = await open();
  const ids = (await db.getAllKeys(STORE)) as string[];
  const unused: string[] = [];
  for (const id of ids) {
    if (neededIds.has(id)) continue;
    const photo = (await db.get(STORE, id)) as StoredPhoto | undefined;
    if (photo && photo.savedAt < now - PRUNE_AGE_MS) unused.push(id);
  }
  await removePhotos(unused);
}
