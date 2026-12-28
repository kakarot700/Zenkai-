// ─────────────────────────────────────────────────────────────
//  Persistent Download Checkpointing & Alignment
//
//  Persists per-episode download progress (completedBitmap, bytesWritten,
//  elapsedSeconds, OPFS temp file key, media metadata) in IndexedDB with
//  a clean in-memory fallback so page reloads or mid-download failures
//  never restart from segment 0.
// ─────────────────────────────────────────────────────────────

import type { StreamLang } from "../server/streamTypes.js";

export interface DownloadCheckpoint {
  /** Deterministic key for anime + episode + audio + quality + clip range */
  id: string;
  title: string;
  ep: number;
  lang: StreamLang;
  ids: { malId: number | null; aniListId: number | null };
  quality: number | null;
  mediaUrl: string | null;
  playlistUrl: string | null;
  providerId: string | null;
  mode: "hls" | "progressive";
  /** Total HLS segments or total progressive byte chunks */
  totalUnits: number;
  /** Compact 32-bit bitset of completed segments/chunks */
  completedBitmap: number[];
  /** Next contiguous unit index already committed to the disk sink */
  contiguousWritten: number;
  /** Total bytes written to the sink so far */
  bytesWritten: number;
  /** Cumulative video duration in seconds written so far (for HLS failover alignment) */
  elapsedSeconds: number;
  /** Total byte length for progressive MP4 sources */
  totalBytes?: number;
  /** Chunk size in bytes for progressive MP4 sources */
  chunkSize?: number;
  /** OPFS temp file key so a reload can reopen the partially written file */
  opfsKey?: string;
  updatedAt: number;
}

const DB_NAME = "zenkai-download-checkpoints";
const STORE_NAME = "checkpoints";
const DB_VERSION = 1;
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours

// In-memory mirror / fallback for Node unit tests and restricted WebViews
const memoryCheckpoints = new Map<string, DownloadCheckpoint>();

/** Build a deterministic checkpoint ID for an episode download. */
export function buildCheckpointId(params: {
  malId?: number | null;
  aniListId?: number | null;
  ep: number | string;
  lang: string;
  quality?: number | null;
  range?: { start: number; end: number } | null;
}): string {
  const rangePart = params.range ? `${Math.round(params.range.start)}-${Math.round(params.range.end)}` : "full";
  return `${params.malId ?? ""}:${params.aniListId ?? ""}:${params.ep}:${params.lang}:${params.quality ?? "auto"}:${rangePart}`;
}

/** Allocate a compact 32-bit bitset for `totalUnits` segments or chunks. */
export function createBitmap(totalUnits: number): number[] {
  const words = Math.max(1, Math.ceil(Math.max(0, totalUnits) / 32));
  return new Array<number>(words).fill(0);
}

/** Mark unit `index` as completed in the bitmap. */
export function markBit(bitmap: number[], index: number): void {
  if (index < 0) return;
  const word = index >>> 5;
  while (bitmap.length <= word) bitmap.push(0);
  bitmap[word] = (bitmap[word] | (1 << (index & 31))) >>> 0;
}

/** Check whether unit `index` is marked completed in the bitmap. */
export function hasBit(bitmap: readonly number[], index: number): boolean {
  if (index < 0) return false;
  const word = index >>> 5;
  if (word >= bitmap.length) return false;
  return ((bitmap[word] >>> (index & 31)) & 1) === 1;
}

/** Count how many bits are set in the bitmap (up to optional `totalUnits`). */
export function countBits(bitmap: readonly number[], totalUnits?: number): number {
  let count = 0;
  const limit = totalUnits ?? bitmap.length * 32;
  for (let i = 0; i < limit; i += 1) {
    if (hasBit(bitmap, i)) count += 1;
  }
  return count;
}

/** Find the lowest index >= `from` that is NOT set in the bitmap, or `totalUnits` if all set. */
export function nextUnsetBit(bitmap: readonly number[], totalUnits: number, from = 0): number {
  for (let i = Math.max(0, from); i < totalUnits; i += 1) {
    if (!hasBit(bitmap, i)) return i;
  }
  return totalUnits;
}

/**
 * Align a mid-download HLS provider failover to the exact segment index matching
 * `elapsedSeconds` in the new provider's playlist, falling back to `fallbackIndex`
 * when durations are unavailable.
 */
export function alignHlsSegmentIndex(
  segments: ReadonlyArray<{ duration: number }>,
  elapsedSeconds: number,
  fallbackIndex: number
): number {
  if (!segments.length) return 0;
  if (!(elapsedSeconds > 0)) {
    return Math.min(segments.length, Math.max(0, fallbackIndex));
  }
  let acc = 0;
  for (let i = 0; i < segments.length; i += 1) {
    const dur = segments[i].duration > 0 ? segments[i].duration : 0;
    if (acc + dur * 0.5 >= elapsedSeconds) {
      return i;
    }
    acc += dur;
  }
  return Math.min(segments.length, Math.max(0, fallbackIndex));
}

function hasIndexedDb(): boolean {
  return typeof indexedDB !== "undefined" && indexedDB !== null;
}

let pooledCheckpointDbPromise: Promise<IDBDatabase | null> | null = null;
const pendingSaves = new Map<string, DownloadCheckpoint>();
let flushPromise: Promise<void> | null = null;

function resetCheckpointDb(): void {
  pooledCheckpointDbPromise = null;
}

function openCheckpointDb(): Promise<IDBDatabase | null> {
  if (!hasIndexedDb()) return Promise.resolve(null);
  if (pooledCheckpointDbPromise) return pooledCheckpointDbPromise;

  pooledCheckpointDbPromise = new Promise<IDBDatabase | null>((resolve) => {
    let settled = false;
    const finish = (db: IDBDatabase | null) => {
      if (settled) return;
      settled = true;
      if (!db) resetCheckpointDb();
      resolve(db);
    };
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "id" });
        }
      };
      req.onblocked = () => finish(null);
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          try {
            db.close();
          } catch {
            // ignore
          }
          resetCheckpointDb();
        };
        db.onclose = () => resetCheckpointDb();
        finish(db);
      };
      req.onerror = () => finish(null);
    } catch {
      finish(null);
    }
  });

  return pooledCheckpointDbPromise;
}

/** Flush any coalesced pending checkpoint writes in a single IDB transaction. */
async function flushPendingCheckpointWrites(): Promise<void> {
  if (flushPromise) {
    await flushPromise;
    if (pendingSaves.size === 0) return;
  }
  if (pendingSaves.size === 0) return;

  const batch = Array.from(pendingSaves.values());
  pendingSaves.clear();

  const run = (async () => {
    const db = await openCheckpointDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        for (let i = 0; i < batch.length; i += 1) {
          store.put(batch[i]);
        }
        tx.oncomplete = done;
        tx.onabort = done;
        tx.onerror = done;
      } catch {
        resetCheckpointDb();
        done();
      }
    });
  })();

  flushPromise = run;
  try {
    await run;
  } finally {
    if (flushPromise === run) flushPromise = null;
  }
  if (pendingSaves.size > 0) {
    await flushPendingCheckpointWrites();
  }
}

/** Save or update a download checkpoint (pooled IDB connection + write coalescing). */
export async function saveCheckpoint(checkpoint: DownloadCheckpoint): Promise<void> {
  const copy: DownloadCheckpoint = {
    ...checkpoint,
    completedBitmap: [...checkpoint.completedBitmap],
    updatedAt: checkpoint.updatedAt || Date.now(),
  };
  memoryCheckpoints.set(copy.id, copy);
  pendingSaves.set(copy.id, copy);
  await flushPendingCheckpointWrites();
}

/** Load a persisted download checkpoint by ID, or null if absent/expired. */
export async function loadCheckpoint(
  id: string,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  now = Date.now()
): Promise<DownloadCheckpoint | null> {
  if (pendingSaves.size > 0) {
    await flushPendingCheckpointWrites();
  }
  const db = await openCheckpointDb();
  if (db) {
    const found = await new Promise<DownloadCheckpoint | null>((resolve) => {
      let settled = false;
      const done = (val: DownloadCheckpoint | null) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      try {
        const tx = db.transaction(STORE_NAME, "readonly");
        const req = tx.objectStore(STORE_NAME).get(id);
        req.onsuccess = () => done((req.result as DownloadCheckpoint | undefined) ?? null);
        req.onerror = () => done(null);
        tx.onabort = () => done(null);
      } catch {
        resetCheckpointDb();
        done(null);
      }
    });
    if (found) {
      if (now - found.updatedAt > maxAgeMs) {
        await deleteCheckpoint(id);
        return null;
      }
      memoryCheckpoints.set(id, found);
      return found;
    }
  }

  const mem = memoryCheckpoints.get(id) ?? null;
  if (mem && now - mem.updatedAt > maxAgeMs) {
    memoryCheckpoints.delete(id);
    return null;
  }
  return mem;
}

/** Delete a checkpoint once the download finishes or is explicitly cancelled. */
export async function deleteCheckpoint(id: string): Promise<void> {
  pendingSaves.delete(id);
  memoryCheckpoints.delete(id);
  const db = await openCheckpointDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = done;
      tx.onabort = done;
      tx.onerror = done;
    } catch {
      resetCheckpointDb();
      done();
    }
  });
}

/** List all persisted checkpoints. */
export async function listCheckpoints(): Promise<DownloadCheckpoint[]> {
  if (pendingSaves.size > 0) {
    await flushPendingCheckpointWrites();
  }
  const db = await openCheckpointDb();
  if (db) {
    const items = await new Promise<DownloadCheckpoint[]>((resolve) => {
      let settled = false;
      const done = (val: DownloadCheckpoint[]) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      try {
        const tx = db.transaction(STORE_NAME, "readonly");
        const req = tx.objectStore(STORE_NAME).getAll();
        req.onsuccess = () => done(Array.isArray(req.result) ? (req.result as DownloadCheckpoint[]) : []);
        req.onerror = () => done([]);
        tx.onabort = () => done([]);
      } catch {
        resetCheckpointDb();
        done([]);
      }
    });
    return items;
  }
  return [...memoryCheckpoints.values()];
}

/** Remove checkpoints older than `maxAgeMs`. */
export async function pruneStaleCheckpoints(
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  now = Date.now()
): Promise<number> {
  const all = await listCheckpoints();
  let removed = 0;
  for (const item of all) {
    if (now - item.updatedAt > maxAgeMs) {
      await deleteCheckpoint(item.id);
      removed += 1;
    }
  }
  return removed;
}

/** Clear in-memory checkpoints (for unit tests). */
export function clearMemoryCheckpoints(): void {
  memoryCheckpoints.clear();
}
