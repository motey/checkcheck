import { openDB, deleteDB, type IDBPDatabase } from "idb";

// ── Local-first snapshot store (WI-6) ────────────────────────────────────────
//
// A thin IndexedDB layer that persists a disposable snapshot of the local-first
// Pinia stores (checklist, checklist_item, label, user, publicConfig) plus the
// sync cursor (`next_cursor` from GET /api/changes, see docs/SYNC_PROTOCOL.md).
//
// The snapshot is DISPOSABLE and carries a schema version: on any version
// mismatch (or an unreadable DB) it is dropped wholesale and boot falls back to
// a fresh since=0 bootstrap (protocol §6). There are deliberately NO client-side
// migrations to maintain — bump SNAPSHOT_SCHEMA_VERSION and the old cache is
// thrown away.

const DB_NAME = "checkcheck-localfirst";
const STORE = "kv";

// Bump this whenever the persisted shape of any snapshotted store (or the
// snapshot envelope itself) changes. It is used as the IndexedDB version, so an
// increment triggers `upgrade`, which drops and recreates the object store —
// the disposable-cache contract. No migrations.
export const SNAPSHOT_SCHEMA_VERSION = 1;

// Reserved keys inside the single kv object store. Store snapshots live under
// their Pinia `$id`; these are metadata.
const CURSOR_KEY = "__cursor__";
// The id of the user this local cache belongs to (Chunk A1). Compared on login /
// boot: a mismatch means someone else logged in on this browser, so the cache
// (snapshot + cursor + outbox) must be dropped before it is read or drained.
const OWNER_KEY = "__owner__";

function upgrade(db: IDBPDatabase) {
  // Any version change (first create or a schema bump) resets the store — the
  // snapshot is never migrated, only discarded and rebuilt from the server.
  if (db.objectStoreNames.contains(STORE)) db.deleteObjectStore(STORE);
  db.createObjectStore(STORE);
}

let dbPromise: Promise<IDBPDatabase> | null = null;

function open(): Promise<IDBPDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = (async () => {
    try {
      return await openDB(DB_NAME, SNAPSHOT_SCHEMA_VERSION, { upgrade });
    } catch (err) {
      // A DB left on disk at a HIGHER version (app was downgraded) makes openDB
      // throw a VersionError. The cache is disposable — nuke it and recreate at
      // the current version.
      console.warn("[localFirst] snapshot DB open failed — resetting cache", err);
      await deleteDB(DB_NAME).catch(() => {});
      return openDB(DB_NAME, SNAPSHOT_SCHEMA_VERSION, { upgrade });
    }
  })();
  return dbPromise;
}

function available(): boolean {
  return typeof indexedDB !== "undefined";
}

/** Read the persisted store snapshots and the cursor they belong to, in one transaction:
 *  another tab may store a newer board at any time. */
export async function readSnapshots(
  storeIds: string[]
): Promise<{ snapshots: Record<string, unknown>; cursor: number }> {
  if (!available()) return { snapshots: {}, cursor: 0 };
  try {
    const db = await open();
    const tx = db.transaction(STORE, "readonly");
    const [cursor, ...values] = await Promise.all([CURSOR_KEY, ...storeIds].map((key) => tx.store.get(key)));
    return {
      snapshots: Object.fromEntries(storeIds.map((id, i) => [id, values[i]])),
      cursor: typeof cursor === "number" ? cursor : 0,
    };
  } catch (err) {
    console.warn("[localFirst] failed to read snapshots", err);
    return { snapshots: {}, cursor: 0 };
  }
}

/**
 * Persist one or more store snapshots in a single transaction.
 *
 * All tabs share this database. `coveredSeq` is the cursor up to which the caller knows
 * the board; if another tab has stored a newer one, nothing is written. Without it the
 * entries are always written (they are not part of the board).
 */
export async function writeSnapshots(entries: Record<string, unknown>, coveredSeq?: number): Promise<void> {
  if (!available()) return;
  try {
    const db = await open();
    const tx = db.transaction(STORE, "readwrite");
    if (coveredSeq !== undefined && ((await tx.store.get(CURSOR_KEY)) ?? 0) > coveredSeq) return;
    await Promise.all([
      ...Object.entries(entries).map(([key, value]) => tx.store.put(value, key)),
      tx.done,
    ]);
  } catch (err) {
    console.warn("[localFirst] failed to write snapshots", err);
  }
}

/** The device's stored sync cursor (0 for a fresh device). */
export async function readCursor(): Promise<number> {
  if (!available()) return 0;
  try {
    const db = await open();
    const val = (await db.get(STORE, CURSOR_KEY)) as number | undefined;
    return typeof val === "number" ? val : 0;
  } catch (err) {
    console.warn("[localFirst] failed to read cursor", err);
    return 0;
  }
}

/**
 * Persist the sync cursor (`next_cursor` from GET /api/changes) together with the store
 * state it covers, in one transaction. A cursor ahead of the stored state loses data: the
 * server never sends those rows again. Does nothing if another tab is further already.
 */
export async function writeCursor(cursor: number, snapshots: Record<string, unknown>): Promise<void> {
  await writeSnapshots({ ...snapshots, [CURSOR_KEY]: cursor }, cursor);
}

/** The user id this local cache belongs to (null on a fresh device — Chunk A1). */
export async function readSnapshotOwner(): Promise<string | null> {
  if (!available()) return null;
  try {
    const db = await open();
    const val = (await db.get(STORE, OWNER_KEY)) as string | undefined;
    return typeof val === "string" ? val : null;
  } catch (err) {
    console.warn("[localFirst] failed to read snapshot owner", err);
    return null;
  }
}

/** Record which user this local cache belongs to (Chunk A1). */
export async function writeSnapshotOwner(userId: string): Promise<void> {
  await writeSnapshots({ [OWNER_KEY]: userId });
}

/**
 * Drop the snapshot (all store state AND the cursor). Used on `full_resync`
 * (protocol §5) — the cache is disposable and rebuilt from the server's full
 * state. The `__owner__` key is preserved: it identifies whose cache this is
 * (Chunk A1), which a same-user resync must not forget. An account switch drops
 * it too, but rewrites it to the new owner immediately after (see
 * `reconcileAccount`).
 */
export async function dropSnapshot(): Promise<void> {
  if (!available()) return;
  try {
    const db = await open();
    const owner = (await db.get(STORE, OWNER_KEY)) as string | undefined;
    await db.clear(STORE);
    if (typeof owner === "string") await db.put(STORE, owner, OWNER_KEY);
  } catch (err) {
    console.warn("[localFirst] failed to drop snapshot", err);
  }
}
