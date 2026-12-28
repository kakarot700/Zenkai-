// ─────────────────────────────────────────────────────────────
//  0ms "Instant-Binge" Predictive Segment Pre-Cacher
//
//  Pre-caches the init segment + first N media segments (default 3)
//  of the upcoming episode once the current episode crosses 75%
//  playback progress.
//
//  Storage hierarchy (Chrome 64+ / Safari 13+ safe):
//    1. Origin Private File System (OPFS) via navigator.storage.getDirectory()
//    2. IndexedDB fallback (when OPFS or FileSystemWritableFileStream is absent)
//    3. Bounded in-memory Map fallback (private browsing / restricted WebViews)
//    4. No-op tier (when explicitly disabled or maxBytes === 0)
// ─────────────────────────────────────────────────────────────

import { createAbortController, type CompatAbortController } from "@/lib/browserCompat";
import { isMaster, parseMaster, parseMedia, pickVariant, type ByteRange } from "@/lib/hls";

export const DEFAULT_PRECACHE_THRESHOLD = 0.75;
export const DEFAULT_PRECACHE_SEGMENT_COUNT = 3;
export const DEFAULT_PRECACHE_MAX_BYTES = 48 * 1024 * 1024; // 48 MiB
export const DEFAULT_L1_RAM_RING_BYTES = 16 * 1024 * 1024; // 16 MiB
export const DEFAULT_PRECACHE_MAX_EPISODES = 4;
export const DEFAULT_PRECACHE_MAX_HEIGHT = 1080;

const OPFS_DIR_NAME = "zenkai-binge-precache";
const OPFS_MANIFEST_FILE = "__manifest.json";
const IDB_NAME = "zenkai-binge-precache-v1";
const IDB_VERSION = 1;
const IDB_SEGMENTS_STORE = "segments";
const IDB_META_STORE = "meta";
const IDB_MANIFEST_KEY = "manifest";

export type PreCacheStorageTier = "opfs" | "indexeddb" | "memory" | "noop";

export type PreCacheEpisodeState = "idle" | "prefetching" | "cached" | "error";

export interface PlaybackProgressSnapshot {
  currentTime: number;
  duration: number;
  online?: boolean;
  saveData?: boolean;
}

export interface PreCacheSegmentTarget {
  url: string;
  isInit: boolean;
  index: number;
  range: ByteRange | null;
}

export interface NextEpisodePreCacheSpec {
  /** Stable unique identifier for the episode (e.g. `${animeId}:${ep}:${lang}`). */
  episodeKey: string;
  /** HLS master or media playlist URL (resolved automatically when `segments` is omitted). */
  playlistUrl?: string;
  /** Optional pre-resolved init segment URL (bypasses playlist fetch when provided with `segmentUrls`). */
  initUrl?: string | null;
  /** Optional pre-resolved media segment URLs (bypasses playlist fetch when provided). */
  segmentUrls?: readonly string[];
  /** Optional max rendition height when selecting from a master playlist. */
  maxHeight?: number;
  /** Optional custom request headers for playlist/segment fetches. */
  headers?: Record<string, string>;
}

export interface PreCacheSegmentRecord {
  storageKey: string;
  url: string;
  isInit: boolean;
  index: number;
  bytes: number;
  contentType: string;
}

export interface PreCacheEpisodeManifestEntry {
  episodeKey: string;
  playlistUrl: string | null;
  initCached: boolean;
  totalBytes: number;
  cachedAt: number;
  lastAccessedAt: number;
  segments: PreCacheSegmentRecord[];
}

export interface PreCacheManifest {
  version: 1;
  episodes: Record<string, PreCacheEpisodeManifestEntry>;
}

export interface CachedSegmentResult {
  data: ArrayBuffer;
  url: string;
  contentType: string;
  isInit: boolean;
  index: number;
  episodeKey: string;
  tier: PreCacheStorageTier;
}

export interface PreCacheEpisodeStatus {
  episodeKey: string;
  state: PreCacheEpisodeState;
  tier: PreCacheStorageTier;
  initCached: boolean;
  cachedSegments: number;
  totalBytes: number;
  segmentUrls: string[];
  lastAccessedAt: number;
  error?: string;
}

export interface PreCacheTriggerResult {
  triggered: boolean;
  reason:
    | "started"
    | "already-cached"
    | "in-flight"
    | "below-threshold"
    | "invalid-progress"
    | "offline"
    | "save-data"
    | "disabled"
    | "aborted"
    | "error";
  status?: PreCacheEpisodeStatus;
}

export interface PreCacheStats {
  tier: PreCacheStorageTier;
  episodeCount: number;
  segmentCount: number;
  totalBytes: number;
  maxBytes: number;
  maxEpisodes: number;
  inFlightEpisodes: string[];
  l1Bytes?: number;
  l1Entries?: number;
  l1Hits?: number;
  l2Hits?: number;
  misses?: number;
}

export interface CacheHitStats {
  l1Hits: number;
  l2Hits: number;
  misses: number;
  l1Bytes: number;
  l1Entries: number;
}

// ── Minimal structural interfaces for OPFS & IndexedDB (Chrome 64+ / testability) ──

export interface OpfsWritableLike {
  write(data: ArrayBuffer | Uint8Array | string): Promise<void>;
  close(): Promise<void>;
}

export interface OpfsFileLike {
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}

export interface OpfsFileHandleLike {
  getFile(): Promise<OpfsFileLike>;
  createWritable?: () => Promise<OpfsWritableLike>;
}

export interface OpfsDirectoryHandleLike {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsDirectoryHandleLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandleLike>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  keys?: () => AsyncIterable<string>;
}

export interface PreCacheStorageBackend {
  readonly tier: PreCacheStorageTier;
  read(key: string): Promise<ArrayBuffer | null>;
  write(key: string, data: ArrayBuffer): Promise<boolean>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
  readMetadata(): Promise<PreCacheManifest | null>;
  writeMetadata(manifest: PreCacheManifest): Promise<void>;
}

export interface OpfsPreCacheOptions {
  /** Playback ratio (0..1) at which prefetch triggers. Default `0.75`. */
  threshold?: number;
  /** Number of media segments to cache after the init segment. Default `3`. */
  segmentCount?: number;
  /** Maximum total bytes retained across all cached episodes. Default `48 MiB`. */
  maxBytes?: number;
  /** Maximum bytes retained in the synchronous L1 RAM ring buffer. Default `16 MiB`. */
  l1MaxBytes?: number;
  /** Disable the off-main-thread Worker SyncAccessHandle OPFS backend probe. */
  disableSyncWorker?: boolean;
  /** Maximum number of episodes retained in the LRU cache. Default `4`. */
  maxEpisodes?: number;
  /** Preferred max HLS rendition height when parsing master playlists. Default `1080`. */
  maxHeight?: number;
  /** Custom `fetch` implementation for testing or relay proxying. */
  fetchImpl?: typeof fetch;
  /** Optional injected storage backend (bypasses auto-detection when provided). */
  backend?: PreCacheStorageBackend;
  /** Optional injected OPFS root provider (defaults to `navigator.storage.getDirectory`). */
  getOpfsRoot?: () => Promise<OpfsDirectoryHandleLike | null>;
  /** Optional injected `IDBFactory` (defaults to global `indexedDB`). */
  indexedDBImpl?: IDBFactory | null;
  /** When true, disables memory fallback and uses `"noop"` if OPFS & IDB fail. */
  disableMemoryFallback?: boolean;
  /** Clock provider for deterministic LRU tests. */
  now?: () => number;
}

// ── Utility helpers ──

function emptyManifest(): PreCacheManifest {
  return { version: 1, episodes: {} };
}

function clampThreshold(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_PRECACHE_THRESHOLD;
  return Math.max(0.05, Math.min(0.99, value));
}

function hashString(input: string): string {
  // FNV-1a 32-bit hash (deterministic, zero deps, safe OPFS filename)
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}`;
}

export function normalizeSegmentCacheUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  try {
    const parsed = trimmed.startsWith("/")
      ? new URL(trimmed, "https://local.invalid")
      : new URL(trimmed);
    // Unwrap web `/api/media?u=...` and Android local proxy `http://127.0.0.1:<port>/media?token=...&u=...`
    // so segments cached via direct or relayed URLs match identically across loaders.
    const isMediaRelayPath =
      parsed.pathname === "/api/media" ||
      (parsed.pathname === "/media" &&
        (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost"));
    if (isMediaRelayPath) {
      const unwrapped = parsed.searchParams.get("u");
      if (unwrapped && /^https?:\/\//i.test(unwrapped.trim())) {
        return normalizeSegmentCacheUrl(unwrapped);
      }
    }
    parsed.hash = "";
    return trimmed.startsWith("/") && parsed.origin === "https://local.invalid"
      ? `${parsed.pathname}${parsed.search}`
      : parsed.toString();
  } catch {
    return trimmed;
  }
}

function buildStorageKey(episodeKey: string, isInit: boolean, index: number, url: string): string {
  const prefix = isInit ? "init" : `seg${index}`;
  return `ep_${hashString(episodeKey)}_${prefix}_${hashString(url)}.bin`;
}

function cloneArrayBuffer(buf: ArrayBuffer): ArrayBuffer {
  return buf.slice(0);
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  return name === "AbortError";
}

/**
 * Evaluates whether playback progress has crossed the predictive pre-cache
 * threshold (default 75%) and network conditions permit prefetching.
 */
export function shouldTriggerPreCache(
  progress: PlaybackProgressSnapshot,
  threshold = DEFAULT_PRECACHE_THRESHOLD
): boolean {
  if (progress.online === false || progress.saveData === true) return false;
  if (
    !Number.isFinite(progress.currentTime) ||
    !Number.isFinite(progress.duration) ||
    progress.duration <= 0 ||
    progress.currentTime < 0
  ) {
    return false;
  }
  const safeThreshold = clampThreshold(threshold);
  return progress.currentTime / progress.duration >= safeThreshold;
}

// ── L1 16 MiB Synchronous RAM Ring Buffer ──

export interface L1RingEntry {
  data: ArrayBuffer;
  url: string;
  contentType: string;
  isInit: boolean;
  index: number;
  episodeKey: string;
  bytes: number;
}

/**
 * Fast synchronous O(1) LRU RAM ring buffer capped at `maxBytes` (default 16 MiB).
 * Serves hot/upcoming HLS segments in sub-millisecond time before falling back to L2 OPFS.
 */
export class L1RamRingBuffer {
  private readonly maxBytes: number;
  private readonly entries = new Map<string, L1RingEntry>();
  private currentBytes = 0;

  constructor(maxBytes = DEFAULT_L1_RAM_RING_BYTES) {
    this.maxBytes = Math.max(0, Math.floor(maxBytes));
  }

  get bytes(): number {
    return this.currentBytes;
  }

  get size(): number {
    return this.entries.size;
  }

  get capacity(): number {
    return this.maxBytes;
  }

  has(normalizedUrl: string): boolean {
    return this.entries.has(normalizedUrl);
  }

  get(normalizedUrl: string): L1RingEntry | null {
    const found = this.entries.get(normalizedUrl);
    if (!found) return null;
    // Promote to MRU tail
    this.entries.delete(normalizedUrl);
    this.entries.set(normalizedUrl, found);
    return found;
  }

  set(normalizedUrl: string, entry: L1RingEntry): boolean {
    if (this.maxBytes <= 0 || entry.bytes <= 0 || entry.bytes > this.maxBytes) {
      return false;
    }
    const existing = this.entries.get(normalizedUrl);
    if (existing) {
      this.currentBytes -= existing.bytes;
      this.entries.delete(normalizedUrl);
    }
    while (this.currentBytes + entry.bytes > this.maxBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) this.currentBytes -= oldest.bytes;
    }
    if (this.currentBytes + entry.bytes > this.maxBytes) return false;
    this.entries.set(normalizedUrl, entry);
    this.currentBytes += entry.bytes;
    return true;
  }

  delete(normalizedUrl: string): void {
    const existing = this.entries.get(normalizedUrl);
    if (!existing) return;
    this.entries.delete(normalizedUrl);
    this.currentBytes = Math.max(0, this.currentBytes - existing.bytes);
  }

  deleteByEpisode(episodeKey: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.episodeKey === episodeKey) {
        this.entries.delete(key);
        this.currentBytes = Math.max(0, this.currentBytes - entry.bytes);
      }
    }
  }

  clear(): void {
    this.entries.clear();
    this.currentBytes = 0;
  }
}

// ── L2 Off-Main-Thread Worker SyncAccessHandle OPFS Backend ──

interface ArenaWorkerResponse {
  id: number;
  ok: boolean;
  supported?: boolean;
  data?: ArrayBuffer | null;
  wrote?: boolean;
  json?: string | null;
  error?: string;
}

export class WorkerSyncOpfsBackend implements PreCacheStorageBackend {
  readonly tier: PreCacheStorageTier = "opfs";
  readonly isSyncAccessHandle = true;
  private readonly worker: Worker;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (res: ArenaWorkerResponse) => void; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(worker: Worker) {
    this.worker = worker;
    this.worker.onmessage = (event: MessageEvent<ArenaWorkerResponse>) => {
      const msg = event.data;
      if (!msg || typeof msg.id !== "number") return;
      const slot = this.pending.get(msg.id);
      if (!slot) return;
      this.pending.delete(msg.id);
      clearTimeout(slot.timer);
      slot.resolve(msg);
    };
    this.worker.onerror = () => {
      for (const [id, slot] of this.pending) {
        clearTimeout(slot.timer);
        slot.resolve({ id, ok: false, error: "worker-error" });
      }
      this.pending.clear();
    };
  }

  private rpc(
    payload: Record<string, unknown>,
    transfer?: Transferable[],
    timeoutMs = 3_000
  ): Promise<ArenaWorkerResponse> {
    const id = this.nextId++;
    return new Promise<ArenaWorkerResponse>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ id, ok: false, error: "timeout" });
      }, timeoutMs);
      this.pending.set(id, { resolve, timer });
      try {
        if (transfer && transfer.length > 0) {
          this.worker.postMessage({ ...payload, id }, transfer);
        } else {
          this.worker.postMessage({ ...payload, id });
        }
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ id, ok: false, error: "post-failed" });
      }
    });
  }

  async probe(): Promise<boolean> {
    const res = await this.rpc({ op: "probe" }, undefined, 1_500);
    return Boolean(res.ok && res.supported);
  }

  async read(key: string): Promise<ArrayBuffer | null> {
    const res = await this.rpc({ op: "read", key });
    return res.ok && res.data instanceof ArrayBuffer ? res.data : null;
  }

  async write(key: string, data: ArrayBuffer): Promise<boolean> {
    const copy = cloneArrayBuffer(data);
    const res = await this.rpc({ op: "write", key, data: copy }, [copy]);
    return Boolean(res.ok && res.wrote);
  }

  async delete(key: string): Promise<void> {
    await this.rpc({ op: "delete", key });
  }

  async clear(): Promise<void> {
    await this.rpc({ op: "clear" });
  }

  async readMetadata(): Promise<PreCacheManifest | null> {
    const res = await this.rpc({ op: "readMetadata" });
    if (!res.ok || typeof res.json !== "string" || !res.json) return null;
    try {
      const parsed: unknown = JSON.parse(res.json);
      if (parsed && typeof parsed === "object" && (parsed as PreCacheManifest).version === 1) {
        return parsed as PreCacheManifest;
      }
    } catch {
      /* ignore corrupt metadata */
    }
    return null;
  }

  async writeMetadata(manifest: PreCacheManifest): Promise<void> {
    try {
      await this.rpc({ op: "writeMetadata", json: JSON.stringify(manifest) });
    } catch {
      /* non-fatal */
    }
  }

  terminate(): void {
    for (const [id, slot] of this.pending) {
      clearTimeout(slot.timer);
      slot.resolve({ id, ok: false, error: "terminated" });
    }
    this.pending.clear();
    try {
      this.worker.terminate();
    } catch {
      /* ignore */
    }
  }
}

async function tryCreateWorkerSyncOpfsBackend(): Promise<WorkerSyncOpfsBackend | null> {
  if (typeof window === "undefined" || typeof Worker !== "function") return null;
  let worker: Worker | null = null;
  try {
    worker = new Worker(new URL("../workers/opfsArenaWorker.ts", import.meta.url), {
      type: "module",
    });
    const backend = new WorkerSyncOpfsBackend(worker);
    const ok = await backend.probe();
    if (ok) return backend;
    backend.terminate();
    return null;
  } catch {
    try {
      worker?.terminate();
    } catch {
      /* ignore */
    }
    return null;
  }
}

// ── Storage Backends ──

export class NoopPreCacheBackend implements PreCacheStorageBackend {
  readonly tier: PreCacheStorageTier = "noop";
  async read(): Promise<ArrayBuffer | null> {
    return null;
  }
  async write(): Promise<boolean> {
    return false;
  }
  async delete(): Promise<void> {}
  async clear(): Promise<void> {}
  async readMetadata(): Promise<PreCacheManifest | null> {
    return null;
  }
  async writeMetadata(): Promise<void> {}
}

export class MemoryPreCacheBackend implements PreCacheStorageBackend {
  readonly tier: PreCacheStorageTier = "memory";
  private readonly blobs = new Map<string, ArrayBuffer>();
  private manifest: PreCacheManifest | null = null;

  async read(key: string): Promise<ArrayBuffer | null> {
    const found = this.blobs.get(key);
    return found ? cloneArrayBuffer(found) : null;
  }

  async write(key: string, data: ArrayBuffer): Promise<boolean> {
    this.blobs.set(key, cloneArrayBuffer(data));
    return true;
  }

  async delete(key: string): Promise<void> {
    this.blobs.delete(key);
  }

  async clear(): Promise<void> {
    this.blobs.clear();
    this.manifest = null;
  }

  async readMetadata(): Promise<PreCacheManifest | null> {
    if (!this.manifest) return null;
    try {
      return JSON.parse(JSON.stringify(this.manifest)) as PreCacheManifest;
    } catch {
      return null;
    }
  }

  async writeMetadata(manifest: PreCacheManifest): Promise<void> {
    try {
      this.manifest = JSON.parse(JSON.stringify(manifest)) as PreCacheManifest;
    } catch {
      this.manifest = manifest;
    }
  }
}

export class OpfsPreCacheBackend implements PreCacheStorageBackend {
  readonly tier: PreCacheStorageTier = "opfs";
  private readonly dir: OpfsDirectoryHandleLike;
  private readonly trackedKeys = new Set<string>();

  constructor(dir: OpfsDirectoryHandleLike) {
    this.dir = dir;
  }

  async read(key: string): Promise<ArrayBuffer | null> {
    try {
      const handle = await this.dir.getFileHandle(key);
      const file = await handle.getFile();
      return await file.arrayBuffer();
    } catch {
      return null;
    }
  }

  async write(key: string, data: ArrayBuffer): Promise<boolean> {
    try {
      const handle = await this.dir.getFileHandle(key, { create: true });
      if (typeof handle.createWritable !== "function") {
        return false;
      }
      const writable = await handle.createWritable();
      try {
        await writable.write(data);
      } finally {
        await writable.close();
      }
      this.trackedKeys.add(key);
      return true;
    } catch {
      return false;
    }
  }

  async delete(key: string): Promise<void> {
    this.trackedKeys.delete(key);
    try {
      await this.dir.removeEntry(key);
    } catch {
      // Entry may already be removed; safe to ignore.
    }
  }

  async clear(): Promise<void> {
    const toRemove = new Set<string>(this.trackedKeys);
    toRemove.add(OPFS_MANIFEST_FILE);
    if (typeof this.dir.keys === "function") {
      try {
        for await (const key of this.dir.keys()) {
          toRemove.add(key);
        }
      } catch {
        // Fallback to tracked keys only.
      }
    }
    for (const key of toRemove) {
      try {
        await this.dir.removeEntry(key);
      } catch {
        // Ignore missing entries.
      }
    }
    this.trackedKeys.clear();
  }

  async readMetadata(): Promise<PreCacheManifest | null> {
    try {
      const handle = await this.dir.getFileHandle(OPFS_MANIFEST_FILE);
      const file = await handle.getFile();
      const raw = await file.text();
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && (parsed as PreCacheManifest).version === 1) {
        const manifest = parsed as PreCacheManifest;
        const episodes = manifest.episodes ?? {};
        for (const epKey of Object.keys(episodes)) {
          const ep = episodes[epKey];
          if (ep && Array.isArray(ep.segments)) {
            for (let i = 0; i < ep.segments.length; i += 1) {
              this.trackedKeys.add(ep.segments[i].storageKey);
            }
          }
        }
        return manifest;
      }
      return null;
    } catch {
      return null;
    }
  }

  async writeMetadata(manifest: PreCacheManifest): Promise<void> {
    try {
      const handle = await this.dir.getFileHandle(OPFS_MANIFEST_FILE, { create: true });
      if (typeof handle.createWritable !== "function") return;
      const writable = await handle.createWritable();
      try {
        await writable.write(JSON.stringify(manifest));
      } finally {
        await writable.close();
      }
    } catch {
      // Non-fatal metadata write error.
    }
  }
}

export class IndexedDbPreCacheBackend implements PreCacheStorageBackend {
  readonly tier: PreCacheStorageTier = "indexeddb";
  private readonly db: IDBDatabase;

  constructor(db: IDBDatabase) {
    this.db = db;
  }

  private runRequest<T>(
    storeName: string,
    mode: IDBTransactionMode,
    op: (store: IDBObjectStore) => IDBRequest<T>
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      try {
        const tx = this.db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        const req = op(store);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
      } catch (error) {
        reject(error);
      }
    });
  }

  async read(key: string): Promise<ArrayBuffer | null> {
    try {
      const result = await this.runRequest<unknown>(IDB_SEGMENTS_STORE, "readonly", (s) =>
        s.get(key)
      );
      if (result instanceof ArrayBuffer) return cloneArrayBuffer(result);
      if (ArrayBuffer.isView(result)) {
        const view = new Uint8Array(result.buffer, result.byteOffset, result.byteLength);
        return view.slice().buffer;
      }
      return null;
    } catch {
      return null;
    }
  }

  async write(key: string, data: ArrayBuffer): Promise<boolean> {
    try {
      await this.runRequest<IDBValidKey>(IDB_SEGMENTS_STORE, "readwrite", (s) =>
        s.put(cloneArrayBuffer(data), key)
      );
      return true;
    } catch {
      return false;
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.runRequest<undefined>(IDB_SEGMENTS_STORE, "readwrite", (s) => s.delete(key));
    } catch {
      // Safe to ignore.
    }
  }

  async clear(): Promise<void> {
    try {
      await this.runRequest<undefined>(IDB_SEGMENTS_STORE, "readwrite", (s) => s.clear());
      await this.runRequest<undefined>(IDB_META_STORE, "readwrite", (s) => s.clear());
    } catch {
      // Safe to ignore.
    }
  }

  async readMetadata(): Promise<PreCacheManifest | null> {
    try {
      const result = await this.runRequest<unknown>(IDB_META_STORE, "readonly", (s) =>
        s.get(IDB_MANIFEST_KEY)
      );
      if (result && typeof result === "object" && (result as PreCacheManifest).version === 1) {
        return result as PreCacheManifest;
      }
      return null;
    } catch {
      return null;
    }
  }

  async writeMetadata(manifest: PreCacheManifest): Promise<void> {
    try {
      await this.runRequest<IDBValidKey>(IDB_META_STORE, "readwrite", (s) =>
        s.put(manifest, IDB_MANIFEST_KEY)
      );
    } catch {
      // Non-fatal metadata write error.
    }
  }
}

function defaultGetOpfsRoot(): Promise<OpfsDirectoryHandleLike | null> {
  if (typeof navigator === "undefined") return Promise.resolve(null);
  const storage = navigator.storage as unknown as {
    getDirectory?: () => Promise<OpfsDirectoryHandleLike>;
  };
  if (!storage || typeof storage.getDirectory !== "function") {
    return Promise.resolve(null);
  }
  return storage.getDirectory().catch(() => null);
}

function openIndexedDb(factory: IDBFactory): Promise<IDBDatabase | null> {
  return new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = factory.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_SEGMENTS_STORE)) {
          db.createObjectStore(IDB_SEGMENTS_STORE);
        }
        if (!db.objectStoreNames.contains(IDB_META_STORE)) {
          db.createObjectStore(IDB_META_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function probeOpfsWritable(dir: OpfsDirectoryHandleLike): Promise<boolean> {
  const probeKey = "__probe__.tmp";
  try {
    const handle = await dir.getFileHandle(probeKey, { create: true });
    if (typeof handle.createWritable !== "function") {
      try {
        await dir.removeEntry(probeKey);
      } catch {
        /* ignore */
      }
      return false;
    }
    const writable = await handle.createWritable();
    await writable.close();
    try {
      await dir.removeEntry(probeKey);
    } catch {
      /* ignore */
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Selects the highest-capability persistent storage backend available in the
 * current runtime: OPFS -> IndexedDB -> Memory -> No-op.
 */
export async function resolvePreCacheBackend(
  options: Pick<
    OpfsPreCacheOptions,
    "backend" | "getOpfsRoot" | "indexedDBImpl" | "disableMemoryFallback" | "maxBytes" | "disableSyncWorker"
  > = {}
): Promise<PreCacheStorageBackend> {
  if (options.backend) return options.backend;
  if (typeof options.maxBytes === "number" && options.maxBytes <= 0) {
    return new NoopPreCacheBackend();
  }

  // Tier 1a: Off-main-thread Worker SyncAccessHandle OPFS Arena (when no custom getOpfsRoot is injected)
  if (!options.getOpfsRoot && !options.disableSyncWorker) {
    const syncBackend = await tryCreateWorkerSyncOpfsBackend();
    if (syncBackend) return syncBackend;
  }

  // Tier 1b: Main-thread Async Origin Private File System (OPFS)
  const getRoot = options.getOpfsRoot ?? defaultGetOpfsRoot;
  try {
    const root = await getRoot();
    if (root && typeof root.getDirectoryHandle === "function") {
      const dir = await root.getDirectoryHandle(OPFS_DIR_NAME, { create: true });
      if (await probeOpfsWritable(dir)) {
        return new OpfsPreCacheBackend(dir);
      }
    }
  } catch {
    // Fall through to IndexedDB.
  }

  // Tier 2: IndexedDB
  const idbFactory =
    options.indexedDBImpl !== undefined
      ? options.indexedDBImpl
      : typeof indexedDB !== "undefined"
        ? indexedDB
        : null;
  if (idbFactory && typeof idbFactory.open === "function") {
    const db = await openIndexedDb(idbFactory);
    if (db) {
      return new IndexedDbPreCacheBackend(db);
    }
  }

  // Tier 3 / 4: In-memory or No-op fallback
  if (options.disableMemoryFallback) {
    return new NoopPreCacheBackend();
  }
  return new MemoryPreCacheBackend();
}

// ── HLS Playlist & Segment Target Resolution ──

export interface ResolvePreCachePlanOptions {
  segmentCount?: number;
  maxHeight?: number;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface ResolvedPreCachePlan {
  mediaPlaylistUrl: string;
  targets: PreCacheSegmentTarget[];
}

/**
 * Resolves an HLS master or media playlist URL into the ordered list of
 * segments to pre-cache: the optional fMP4 init segment (`EXT-X-MAP`)
 * followed by the first `segmentCount` (default 3) media segments.
 */
export async function resolvePreCachePlan(
  playlistUrl: string,
  options: ResolvePreCachePlanOptions = {}
): Promise<ResolvedPreCachePlan> {
  const {
    segmentCount = DEFAULT_PRECACHE_SEGMENT_COUNT,
    maxHeight = DEFAULT_PRECACHE_MAX_HEIGHT,
    headers,
    signal,
    fetchImpl = fetch,
  } = options;

  const count = Math.max(1, Math.floor(segmentCount));

  const firstRes = await fetchImpl(playlistUrl, {
    method: "GET",
    headers,
    signal,
  });
  if (!firstRes.ok) {
    throw new Error(`Playlist fetch failed (${firstRes.status})`);
  }
  let text = await firstRes.text();
  let mediaUrl = firstRes.url || playlistUrl;

  if (isMaster(text)) {
    const variants = parseMaster(text, mediaUrl);
    const chosen = pickVariant(variants, maxHeight);
    if (!chosen) {
      return { mediaPlaylistUrl: mediaUrl, targets: [] };
    }
    const variantRes = await fetchImpl(chosen.url, {
      method: "GET",
      headers,
      signal,
    });
    if (!variantRes.ok) {
      throw new Error(`Variant playlist fetch failed (${variantRes.status})`);
    }
    text = await variantRes.text();
    mediaUrl = variantRes.url || chosen.url;
  }

  const parsed = parseMedia(text, mediaUrl);
  const targets: PreCacheSegmentTarget[] = [];

  if (parsed.init) {
    targets.push({
      url: parsed.init,
      isInit: true,
      index: -1,
      range: null,
    });
  }

  const limit = Math.min(count, parsed.segments.length);
  for (let i = 0; i < limit; i += 1) {
    const seg = parsed.segments[i];
    targets.push({
      url: seg.url,
      isInit: false,
      index: i,
      range: seg.range,
    });
  }

  return { mediaPlaylistUrl: mediaUrl, targets };
}

// ── Main Pre-Cache Manager ──

interface InFlightTask {
  controller: CompatAbortController;
  promise: Promise<PreCacheEpisodeStatus>;
}

interface UrlIndexEntry {
  episodeKey: string;
  record: PreCacheSegmentRecord;
}

export class OpfsPreCacheManager {
  private readonly threshold: number;
  private readonly segmentCount: number;
  private readonly maxBytes: number;
  private readonly maxEpisodes: number;
  private readonly maxHeight: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly backendPromise: Promise<PreCacheStorageBackend>;

  private backend: PreCacheStorageBackend | null = null;
  private manifest: PreCacheManifest = emptyManifest();
  private hydrated = false;
  private hydratePromise: Promise<void> | null = null;

  private readonly urlIndex = new Map<string, UrlIndexEntry>();
  private readonly l1Ring: L1RamRingBuffer;
  private l1Hits = 0;
  private l2Hits = 0;
  private misses = 0;
  private readonly inFlight = new Map<string, InFlightTask>();
  private readonly lastErrors = new Map<string, string>();
  private activeTargetEpisodeKey: string | null = null;
  private disposed = false;

  constructor(options: OpfsPreCacheOptions = {}) {
    this.threshold = clampThreshold(options.threshold);
    this.segmentCount = Math.max(
      1,
      Math.floor(options.segmentCount ?? DEFAULT_PRECACHE_SEGMENT_COUNT)
    );
    this.maxBytes =
      typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes)
        ? Math.max(0, Math.floor(options.maxBytes))
        : DEFAULT_PRECACHE_MAX_BYTES;
    const l1Budget =
      typeof options.l1MaxBytes === "number" && Number.isFinite(options.l1MaxBytes)
        ? Math.max(0, Math.floor(options.l1MaxBytes))
        : Math.min(this.maxBytes, DEFAULT_L1_RAM_RING_BYTES);
    this.l1Ring = new L1RamRingBuffer(l1Budget);
    this.maxEpisodes = Math.max(
      1,
      Math.floor(options.maxEpisodes ?? DEFAULT_PRECACHE_MAX_EPISODES)
    );
    this.maxHeight = Math.max(
      144,
      Math.floor(options.maxHeight ?? DEFAULT_PRECACHE_MAX_HEIGHT)
    );
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.backendPromise = resolvePreCacheBackend({
      backend: options.backend,
      getOpfsRoot: options.getOpfsRoot,
      indexedDBImpl: options.indexedDBImpl,
      disableMemoryFallback: options.disableMemoryFallback,
      disableSyncWorker: options.disableSyncWorker,
      maxBytes: this.maxBytes,
    });
  }

  private async ensureReady(): Promise<PreCacheStorageBackend> {
    if (!this.backend) {
      this.backend = await this.backendPromise;
    }
    if (!this.hydrated) {
      if (!this.hydratePromise) {
        this.hydratePromise = (async () => {
          const loaded = await this.backend!.readMetadata();
          if (loaded && loaded.version === 1 && loaded.episodes) {
            this.manifest = loaded;
            this.rebuildUrlIndex();
          }
          this.hydrated = true;
        })();
      }
      await this.hydratePromise;
    }
    return this.backend;
  }

  private rebuildUrlIndex(): void {
    this.urlIndex.clear();
    const episodeKeys = Object.keys(this.manifest.episodes);
    for (let i = 0; i < episodeKeys.length; i += 1) {
      const epKey = episodeKeys[i];
      const ep = this.manifest.episodes[epKey];
      if (!ep || !Array.isArray(ep.segments)) continue;
      for (let j = 0; j < ep.segments.length; j += 1) {
        const seg = ep.segments[j];
        const norm = normalizeSegmentCacheUrl(seg.url);
        if (norm) {
          this.urlIndex.set(norm, { episodeKey: epKey, record: seg });
        }
      }
    }
  }

  private totalCachedBytes(): number {
    let total = 0;
    const keys = Object.keys(this.manifest.episodes);
    for (let i = 0; i < keys.length; i += 1) {
      total += this.manifest.episodes[keys[i]].totalBytes || 0;
    }
    return total;
  }

  private async enforceLruBudget(
    backend: PreCacheStorageBackend,
    incomingBytes: number,
    protectedEpisodeKey?: string
  ): Promise<void> {
    if (this.maxBytes <= 0) return;

    const getEvictable = (): PreCacheEpisodeManifestEntry[] => {
      const list: PreCacheEpisodeManifestEntry[] = [];
      const keys = Object.keys(this.manifest.episodes);
      for (let i = 0; i < keys.length; i += 1) {
        const entry = this.manifest.episodes[keys[i]];
        if (entry && entry.episodeKey !== protectedEpisodeKey) {
          list.push(entry);
        }
      }
      // Least-recently-accessed first
      list.sort((a, b) => a.lastAccessedAt - b.lastAccessedAt || a.cachedAt - b.cachedAt);
      return list;
    };

    const candidates = getEvictable();
    let idx = 0;

    while (
      idx < candidates.length &&
      (Object.keys(this.manifest.episodes).length > this.maxEpisodes ||
        this.totalCachedBytes() + incomingBytes > this.maxBytes)
    ) {
      const victim = candidates[idx];
      idx += 1;
      await this.deleteEpisodeEntries(backend, victim.episodeKey);
    }
  }

  private async deleteEpisodeEntries(
    backend: PreCacheStorageBackend,
    episodeKey: string
  ): Promise<void> {
    this.l1Ring.deleteByEpisode(episodeKey);
    const entry = this.manifest.episodes[episodeKey];
    if (!entry) return;
    for (let i = 0; i < entry.segments.length; i += 1) {
      await backend.delete(entry.segments[i].storageKey);
    }
    delete this.manifest.episodes[episodeKey];
    this.rebuildUrlIndex();
  }

  /** Returns the resolved storage tier (`"opfs" | "indexeddb" | "memory" | "noop"`). */
  async getTier(): Promise<PreCacheStorageTier> {
    const backend = await this.ensureReady();
    return backend.tier;
  }

  /**
   * Synchronous fast-path check against both the L1 RAM ring and hydrated manifest index.
   * Useful for custom HLS.js loaders to avoid async overhead on cache misses.
   */
  hasCachedSegment(url: string): boolean {
    const norm = normalizeSegmentCacheUrl(url);
    return norm ? this.l1Ring.has(norm) || this.urlIndex.has(norm) : false;
  }

  /**
   * Synchronous sub-millisecond L1 16 MiB RAM ring lookup for hot/upcoming segments.
   * Returns `null` on L1 miss (caller can then check async L2 via `getCachedSegment`).
   */
  getCachedSegmentSync(url: string): CachedSegmentResult | null {
    const norm = normalizeSegmentCacheUrl(url);
    if (!norm) return null;
    const hit = this.l1Ring.get(norm);
    if (!hit) return null;
    this.l1Hits += 1;
    return {
      data: cloneArrayBuffer(hit.data),
      url: hit.url,
      contentType: hit.contentType,
      isInit: hit.isInit,
      index: hit.index,
      episodeKey: hit.episodeKey,
      tier: "memory",
    };
  }

  /** Returns L1/L2 cache hit observability counters. */
  getCacheHitStats(): CacheHitStats {
    return {
      l1Hits: this.l1Hits,
      l2Hits: this.l2Hits,
      misses: this.misses,
      l1Bytes: this.l1Ring.bytes,
      l1Entries: this.l1Ring.size,
    };
  }

  /**
   * Called on playback time updates. Once `currentTime / duration >= threshold`
   * (default 0.75), starts pre-caching the next episode's init + first N media
   * segments, deduplicating repeated ticks and cancelling stale episode targets.
   */
  async onPlaybackProgress(
    progress: PlaybackProgressSnapshot,
    nextEpisode: NextEpisodePreCacheSpec | null | undefined
  ): Promise<PreCacheTriggerResult> {
    if (this.disposed || this.maxBytes <= 0) {
      return { triggered: false, reason: "disabled" };
    }
    if (!nextEpisode || !nextEpisode.episodeKey) {
      return { triggered: false, reason: "invalid-progress" };
    }
    if (progress.online === false) {
      return { triggered: false, reason: "offline" };
    }
    if (progress.saveData === true) {
      return { triggered: false, reason: "save-data" };
    }
    if (
      !Number.isFinite(progress.currentTime) ||
      !Number.isFinite(progress.duration) ||
      progress.duration <= 0 ||
      progress.currentTime < 0
    ) {
      return { triggered: false, reason: "invalid-progress" };
    }

    if (!shouldTriggerPreCache(progress, this.threshold)) {
      return { triggered: false, reason: "below-threshold" };
    }

    const backend = await this.ensureReady();
    if (backend.tier === "noop") {
      return { triggered: false, reason: "disabled" };
    }

    // Cancel any stale in-flight prefetch when the next-episode target changes.
    if (
      this.activeTargetEpisodeKey &&
      this.activeTargetEpisodeKey !== nextEpisode.episodeKey
    ) {
      this.cancelEpisode(this.activeTargetEpisodeKey);
    }
    this.activeTargetEpisodeKey = nextEpisode.episodeKey;

    if (this.manifest.episodes[nextEpisode.episodeKey]) {
      const status = await this.getEpisodeStatus(nextEpisode.episodeKey);
      return { triggered: false, reason: "already-cached", status };
    }

    if (this.inFlight.has(nextEpisode.episodeKey)) {
      const status = await this.getEpisodeStatus(nextEpisode.episodeKey);
      return { triggered: false, reason: "in-flight", status };
    }

    const status = await this.prefetchEpisode(nextEpisode);
    if (status.state === "error") {
      return {
        triggered: true,
        reason: status.error === "aborted" ? "aborted" : "error",
        status,
      };
    }
    return { triggered: true, reason: "started", status };
  }

  /**
   * Explicitly pre-caches an episode's init segment + first N media segments.
   * Concurrent calls for the same `episodeKey` share the in-flight Promise.
   */
  async prefetchEpisode(spec: NextEpisodePreCacheSpec): Promise<PreCacheEpisodeStatus> {
    const backend = await this.ensureReady();
    const { episodeKey } = spec;

    if (this.disposed || backend.tier === "noop" || this.maxBytes <= 0) {
      return {
        episodeKey,
        state: "idle",
        tier: backend.tier,
        initCached: false,
        cachedSegments: 0,
        totalBytes: 0,
        segmentUrls: [],
        lastAccessedAt: 0,
      };
    }

    const existingCached = this.manifest.episodes[episodeKey];
    if (existingCached) {
      existingCached.lastAccessedAt = this.now();
      await backend.writeMetadata(this.manifest);
      return this.statusFromEntry(existingCached, backend.tier);
    }

    const running = this.inFlight.get(episodeKey);
    if (running) {
      return running.promise;
    }

    const controller = createAbortController();
    this.lastErrors.delete(episodeKey);

    const taskPromise = this.executePrefetch(backend, spec, controller).finally(() => {
      const current = this.inFlight.get(episodeKey);
      if (current && current.controller === controller) {
        this.inFlight.delete(episodeKey);
      }
    });

    this.inFlight.set(episodeKey, { controller, promise: taskPromise });
    return taskPromise;
  }

  private async executePrefetch(
    backend: PreCacheStorageBackend,
    spec: NextEpisodePreCacheSpec,
    controller: CompatAbortController
  ): Promise<PreCacheEpisodeStatus> {
    const { episodeKey } = spec;
    const writtenKeys: string[] = [];

    const checkAborted = (): boolean => Boolean(controller.signal && controller.signal.aborted);

    try {
      let targets: PreCacheSegmentTarget[] = [];
      let mediaPlaylistUrl: string | null = spec.playlistUrl ?? null;

      if (spec.segmentUrls && spec.segmentUrls.length > 0) {
        if (spec.initUrl) {
          targets.push({ url: spec.initUrl, isInit: true, index: -1, range: null });
        }
        const limit = Math.min(this.segmentCount, spec.segmentUrls.length);
        for (let i = 0; i < limit; i += 1) {
          targets.push({ url: spec.segmentUrls[i], isInit: false, index: i, range: null });
        }
      } else if (spec.playlistUrl) {
        const plan = await resolvePreCachePlan(spec.playlistUrl, {
          segmentCount: this.segmentCount,
          maxHeight: spec.maxHeight ?? this.maxHeight,
          headers: spec.headers,
          signal: controller.signal,
          fetchImpl: this.fetchImpl,
        });
        mediaPlaylistUrl = plan.mediaPlaylistUrl;
        targets = plan.targets;
      }

      if (checkAborted() || this.disposed) {
        return this.abortedStatus(episodeKey, backend.tier);
      }

      if (targets.length === 0) {
        this.lastErrors.set(episodeKey, "no-segments");
        return {
          episodeKey,
          state: "error",
          tier: backend.tier,
          initCached: false,
          cachedSegments: 0,
          totalBytes: 0,
          segmentUrls: [],
          lastAccessedAt: 0,
          error: "no-segments",
        };
      }

      const cachedRecords: PreCacheSegmentRecord[] = [];
      let episodeBytes = 0;
      let initCached = false;

      for (let i = 0; i < targets.length; i += 1) {
        if (checkAborted() || this.disposed) {
          await this.cleanupKeys(backend, writtenKeys);
          return this.abortedStatus(episodeKey, backend.tier);
        }

        const target = targets[i];
        const reqHeaders: Record<string, string> = spec.headers ? { ...spec.headers } : {};
        if (target.range) {
          const endByte = target.range.offset + target.range.length - 1;
          reqHeaders.Range = `bytes=${target.range.offset}-${endByte}`;
        }

        const res = await this.fetchImpl(target.url, {
          method: "GET",
          headers: Object.keys(reqHeaders).length > 0 ? reqHeaders : undefined,
          signal: controller.signal,
        });

        if (!res.ok) {
          throw new Error(`Segment fetch failed (${res.status})`);
        }

        const buffer = await res.arrayBuffer();
        if (checkAborted() || this.disposed) {
          await this.cleanupKeys(backend, writtenKeys);
          return this.abortedStatus(episodeKey, backend.tier);
        }

        const byteLength = buffer.byteLength;
        if (byteLength === 0 || episodeBytes + byteLength > this.maxBytes) {
          // Skip segments that individually exceed the total byte budget.
          continue;
        }

        // Evict oldest episodes if needed to stay within maxBytes / maxEpisodes.
        await this.enforceLruBudget(backend, episodeBytes + byteLength, episodeKey);

        const storageKey = buildStorageKey(episodeKey, target.isInit, target.index, target.url);
        const wrote = await backend.write(storageKey, buffer);
        if (!wrote) {
          throw new Error("Storage write failed");
        }

        writtenKeys.push(storageKey);
        episodeBytes += byteLength;
        if (target.isInit) initCached = true;

        const contentType = res.headers.get("content-type") ?? "application/octet-stream";
        const normUrl = normalizeSegmentCacheUrl(target.url);
        if (normUrl) {
          this.l1Ring.set(normUrl, {
            data: cloneArrayBuffer(buffer),
            url: target.url,
            contentType,
            isInit: target.isInit,
            index: target.index,
            episodeKey,
            bytes: byteLength,
          });
        }

        cachedRecords.push({
          storageKey,
          url: target.url,
          isInit: target.isInit,
          index: target.index,
          bytes: byteLength,
          contentType,
        });
      }

      if (cachedRecords.length === 0) {
        this.lastErrors.set(episodeKey, "budget-exceeded");
        return {
          episodeKey,
          state: "error",
          tier: backend.tier,
          initCached: false,
          cachedSegments: 0,
          totalBytes: 0,
          segmentUrls: [],
          lastAccessedAt: 0,
          error: "budget-exceeded",
        };
      }

      const timestamp = this.now();
      const entry: PreCacheEpisodeManifestEntry = {
        episodeKey,
        playlistUrl: mediaPlaylistUrl,
        initCached,
        totalBytes: episodeBytes,
        cachedAt: timestamp,
        lastAccessedAt: timestamp,
        segments: cachedRecords,
      };

      this.manifest.episodes[episodeKey] = entry;
      // Enforce maxEpisodes now that the new episode is recorded.
      await this.enforceLruBudget(backend, 0, episodeKey);
      this.rebuildUrlIndex();
      await backend.writeMetadata(this.manifest);

      return this.statusFromEntry(entry, backend.tier);
    } catch (error) {
      await this.cleanupKeys(backend, writtenKeys);
      if (checkAborted() || isAbortError(error)) {
        return this.abortedStatus(episodeKey, backend.tier);
      }
      const message = error instanceof Error ? error.message : String(error);
      this.lastErrors.set(episodeKey, message);
      return {
        episodeKey,
        state: "error",
        tier: backend.tier,
        initCached: false,
        cachedSegments: 0,
        totalBytes: 0,
        segmentUrls: [],
        lastAccessedAt: 0,
        error: message,
      };
    }
  }

  private async cleanupKeys(backend: PreCacheStorageBackend, keys: string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += 1) {
      await backend.delete(keys[i]);
    }
  }

  private abortedStatus(episodeKey: string, tier: PreCacheStorageTier): PreCacheEpisodeStatus {
    this.lastErrors.set(episodeKey, "aborted");
    return {
      episodeKey,
      state: "error",
      tier,
      initCached: false,
      cachedSegments: 0,
      totalBytes: 0,
      segmentUrls: [],
      lastAccessedAt: 0,
      error: "aborted",
    };
  }

  private statusFromEntry(
    entry: PreCacheEpisodeManifestEntry,
    tier: PreCacheStorageTier
  ): PreCacheEpisodeStatus {
    return {
      episodeKey: entry.episodeKey,
      state: "cached",
      tier,
      initCached: entry.initCached,
      cachedSegments: entry.segments.length,
      totalBytes: entry.totalBytes,
      segmentUrls: entry.segments.map((s) => s.url),
      lastAccessedAt: entry.lastAccessedAt,
    };
  }

  /**
   * Reads a pre-cached segment by its URL (L1 16 MiB RAM ring first, then L2
   * OPFS/IndexedDB backend, promoting L2 hits back into L1) and updates LRU.
   */
  async getCachedSegment(url: string): Promise<CachedSegmentResult | null> {
    const norm = normalizeSegmentCacheUrl(url);
    if (!norm) {
      this.misses += 1;
      return null;
    }

    // L1 synchronous RAM ring fast path
    const l1Hit = this.l1Ring.get(norm);
    if (l1Hit) {
      this.l1Hits += 1;
      const backend = this.backend;
      const ep = this.manifest.episodes[l1Hit.episodeKey];
      if (ep) {
        ep.lastAccessedAt = this.now();
        if (backend) void backend.writeMetadata(this.manifest);
      }
      return {
        data: cloneArrayBuffer(l1Hit.data),
        url: l1Hit.url,
        contentType: l1Hit.contentType,
        isInit: l1Hit.isInit,
        index: l1Hit.index,
        episodeKey: l1Hit.episodeKey,
        tier: backend?.tier ?? "memory",
      };
    }

    // L2 persistent backend lookup
    const backend = await this.ensureReady();
    const indexed = this.urlIndex.get(norm);
    if (!indexed) {
      this.misses += 1;
      return null;
    }

    const data = await backend.read(indexed.record.storageKey);
    if (!data) {
      this.misses += 1;
      return null;
    }

    this.l2Hits += 1;
    // Promote L2 hit into L1 RAM ring for instant repeat reads
    this.l1Ring.set(norm, {
      data: cloneArrayBuffer(data),
      url: indexed.record.url,
      contentType: indexed.record.contentType,
      isInit: indexed.record.isInit,
      index: indexed.record.index,
      episodeKey: indexed.episodeKey,
      bytes: data.byteLength,
    });

    const ep = this.manifest.episodes[indexed.episodeKey];
    if (ep) {
      ep.lastAccessedAt = this.now();
      await backend.writeMetadata(this.manifest);
    }

    return {
      data,
      url: indexed.record.url,
      contentType: indexed.record.contentType,
      isInit: indexed.record.isInit,
      index: indexed.record.index,
      episodeKey: indexed.episodeKey,
      tier: backend.tier,
    };
  }

  /** Returns the current cache status for a given episode key. */
  async getEpisodeStatus(episodeKey: string): Promise<PreCacheEpisodeStatus> {
    const backend = await this.ensureReady();
    const entry = this.manifest.episodes[episodeKey];
    if (entry) {
      return this.statusFromEntry(entry, backend.tier);
    }
    if (this.inFlight.has(episodeKey)) {
      return {
        episodeKey,
        state: "prefetching",
        tier: backend.tier,
        initCached: false,
        cachedSegments: 0,
        totalBytes: 0,
        segmentUrls: [],
        lastAccessedAt: 0,
      };
    }
    const err = this.lastErrors.get(episodeKey);
    return {
      episodeKey,
      state: err ? "error" : "idle",
      tier: backend.tier,
      initCached: false,
      cachedSegments: 0,
      totalBytes: 0,
      segmentUrls: [],
      lastAccessedAt: 0,
      error: err,
    };
  }

  /** Cancels an in-flight prefetch for a specific episode key. */
  cancelEpisode(episodeKey: string): void {
    const task = this.inFlight.get(episodeKey);
    if (task) {
      task.controller.abort();
      this.inFlight.delete(episodeKey);
    }
  }

  /** Cancels all in-flight prefetches (e.g. on player unmount or series switch). */
  cancelAll(): void {
    for (const [, task] of this.inFlight) {
      task.controller.abort();
    }
    this.inFlight.clear();
    this.activeTargetEpisodeKey = null;
  }

  /** Evicts a single cached episode and cleans up its stored segment blobs. */
  async evictEpisode(episodeKey: string): Promise<void> {
    this.cancelEpisode(episodeKey);
    const backend = await this.ensureReady();
    await this.deleteEpisodeEntries(backend, episodeKey);
    await backend.writeMetadata(this.manifest);
  }

  /** Clears all cached episodes and metadata across the active storage tier. */
  async clear(): Promise<void> {
    this.cancelAll();
    this.l1Ring.clear();
    const backend = await this.ensureReady();
    await backend.clear();
    this.manifest = emptyManifest();
    this.urlIndex.clear();
    this.lastErrors.clear();
  }

  /** Returns current cache utilization and active tier statistics. */
  async getStats(): Promise<PreCacheStats> {
    const backend = await this.ensureReady();
    const keys = Object.keys(this.manifest.episodes);
    let segmentCount = 0;
    for (let i = 0; i < keys.length; i += 1) {
      segmentCount += this.manifest.episodes[keys[i]].segments.length;
    }
    return {
      tier: backend.tier,
      episodeCount: keys.length,
      segmentCount,
      totalBytes: this.totalCachedBytes(),
      maxBytes: this.maxBytes,
      maxEpisodes: this.maxEpisodes,
      inFlightEpisodes: Array.from(this.inFlight.keys()),
      l1Bytes: this.l1Ring.bytes,
      l1Entries: this.l1Ring.size,
      l1Hits: this.l1Hits,
      l2Hits: this.l2Hits,
      misses: this.misses,
    };
  }

  /** Disposes the manager, aborting any in-flight network requests. */
  dispose(): void {
    this.disposed = true;
    this.cancelAll();
    this.l1Ring.clear();
    if (this.backend instanceof WorkerSyncOpfsBackend) {
      this.backend.terminate();
    }
  }
}

let sharedPreCacheManager: OpfsPreCacheManager | null = null;

/** Shared singleton so WatchAnime prefetching and NativePlayer's HLS loader share L1/L2 cache. */
export function getSharedOpfsPreCacheManager(): OpfsPreCacheManager {
  if (!sharedPreCacheManager) {
    sharedPreCacheManager = new OpfsPreCacheManager();
  }
  return sharedPreCacheManager;
}

export function resetSharedOpfsPreCacheManagerForTest(): void {
  sharedPreCacheManager?.dispose();
  sharedPreCacheManager = null;
}

export function createOpfsPreCacheManager(
  options: OpfsPreCacheOptions = {}
): OpfsPreCacheManager {
  return new OpfsPreCacheManager(options);
}
