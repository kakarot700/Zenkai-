// ─────────────────────────────────────────────────────────────
//  Dedicated Offline Vault — Persistent Index & Media Storage
//
//  Indexes completed downloads across:
//   - Web OPFS (`zenkai-offline-vault/` directory)
//   - Web IndexedDB fallback (`zenkai-offline-vault-blobs-v1`, Chrome 64+ safe)
//   - Android MediaStore / Capacitor file URI (via `downloadStore.ts` / native bridge)
//
//  Persists per-episode `.vtt` subtitle tracks, cached AniSkip
//  intro/outro timestamps, storage size, watch progress, and the
//  "Auto-Delete After Watching" preference.
// ─────────────────────────────────────────────────────────────

import { create } from "zustand";
import { persist } from "zustand/middleware";
import { deviceJSONStorage } from "@/lib/deviceStorage";
import type { SkipMarker } from "@/lib/nativeSource";
import type { StreamLang } from "@/server/stream";

export type OfflineStorageTier = "opfs" | "indexeddb" | "android-mediastore" | "memory";

export interface OfflineSubtitleTrack {
  label: string;
  lang: string;
  vtt: string;
}

export interface OfflineEpisodeRecord {
  /** Stable key `${showId}:${ep}:${lang}` */
  id: string;
  showId: string;
  title: string;
  poster: string | null;
  ep: number;
  lang: StreamLang;
  malId: number | null;
  aniListId: number | null;
  fileName: string;
  bytes: number;
  container: string;
  height: number | null;
  storageTier: OfflineStorageTier;
  opfsKey?: string;
  idbKey?: string;
  nativeUri?: string;
  subtitles: OfflineSubtitleTrack[];
  skipMarkers: SkipMarker[];
  downloadedAt: number;
  lastWatchedAt?: number;
  watchedPercent?: number;
  completed?: boolean;
  /** True when OPFS & IndexedDB both hit browser storage quota (session memory fallback only). */
  quotaExceeded?: boolean;
}

export interface OfflineSeriesGroup {
  showId: string;
  title: string;
  poster: string | null;
  totalBytes: number;
  episodeCount: number;
  watchedCount: number;
  latestDownloadedAt: number;
  episodes: OfflineEpisodeRecord[];
}

export interface OfflinePlaybackSource {
  url: string;
  tracks: { url: string; label: string }[];
  skipMarkers: SkipMarker[];
  cleanup: () => void;
}

const OPFS_VAULT_DIR = "zenkai-offline-vault";
const IDB_NAME = "zenkai-offline-vault-blobs-v1";
const IDB_STORE = "videos";
const IDB_SUBTITLES_STORE = "subtitles";
const IDB_VERSION = 2;

// In-memory fallback maps for restricted/private WebViews or unit tests
const memoryBlobs = new Map<string, Blob>();
const memorySubtitles = new Map<string, OfflineSubtitleTrack[]>();

// Per-episode monotonic generation counter + global clear generation to prevent
// two-phase indexCompletedDownload() from resurrecting an episode deleted in-flight.
const episodeGenerations = new Map<string, number>();
let vaultClearGeneration = 0;

function bumpEpisodeGeneration(id: string): number {
  const next = (episodeGenerations.get(id) ?? 0) + 1;
  episodeGenerations.set(id, next);
  return next;
}

export function buildOfflineEpisodeId(showId: string, ep: number, lang: StreamLang): string {
  const safeShow = showId.trim() || "unknown";
  return `${safeShow}:${Math.floor(ep)}:${lang}`;
}

export function extractShowIdFromRoute(routePath: string | null | undefined, fallbackTitle: string): string {
  if (routePath) {
    const match = routePath.match(/\/(?:watch|anime)\/([^/?#]+)/i);
    if (match && match[1]) return decodeURIComponent(match[1]);
  }
  const slug = fallbackTitle
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "offline-show";
}

function sanitizeKeyForFile(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]+/g, "_") + ".mp4";
}

// ── OPFS helpers ──

interface VaultOpfsWritable {
  write(data: Blob): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}

interface VaultOpfsFileHandle {
  getFile(): Promise<File>;
  createWritable?: () => Promise<VaultOpfsWritable>;
}

interface VaultOpfsDirHandle {
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<VaultOpfsDirHandle>;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<VaultOpfsFileHandle>;
  removeEntry(name: string): Promise<void>;
}

async function getOpfsVaultDir(createDir: boolean): Promise<VaultOpfsDirHandle | null> {
  try {
    const storage =
      typeof navigator !== "undefined"
        ? (navigator.storage as StorageManager & {
            getDirectory?: () => Promise<VaultOpfsDirHandle>;
          })
        : null;
    if (!storage || typeof storage.getDirectory !== "function") return null;
    const root = await storage.getDirectory();
    return await root.getDirectoryHandle(OPFS_VAULT_DIR, { create: createDir });
  } catch {
    return null;
  }
}

function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = String((err as { name?: unknown }).name ?? "");
  const message = String((err as { message?: unknown }).message ?? "");
  return (
    name === "QuotaExceededError" ||
    name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    /quota|storage.*full|not enough space/i.test(message)
  );
}

async function writeOpfsBlob(fileKey: string, blob: Blob): Promise<{ ok: boolean; quotaExceeded: boolean }> {
  let writable: VaultOpfsWritable | null = null;
  try {
    const dir = await getOpfsVaultDir(true);
    if (!dir) return { ok: false, quotaExceeded: false };
    const handle = await dir.getFileHandle(fileKey, { create: true });
    if (typeof handle.createWritable !== "function") return { ok: false, quotaExceeded: false };
    writable = await handle.createWritable();
    await writable.write(blob);
    await writable.close();
    writable = null;
    return { ok: true, quotaExceeded: false };
  } catch (err) {
    if (writable && typeof writable.abort === "function") {
      try {
        await writable.abort();
      } catch {
        // ignore abort error
      }
    }
    return { ok: false, quotaExceeded: isQuotaExceededError(err) };
  }
}

async function readOpfsBlob(fileKey: string): Promise<Blob | null> {
  try {
    const dir = await getOpfsVaultDir(false);
    if (!dir) return null;
    const handle = await dir.getFileHandle(fileKey, { create: false });
    const file = await handle.getFile();
    return file.size > 0 ? file : null;
  } catch {
    return null;
  }
}

async function removeOpfsBlob(fileKey: string): Promise<void> {
  try {
    const dir = await getOpfsVaultDir(false);
    if (!dir) return;
    await dir.removeEntry(fileKey);
  } catch {
    // ignore missing file
  }
}

// ── Pooled IndexedDB fallback & subtitle store helpers ──

let pooledVaultDbPromise: Promise<IDBDatabase | null> | null = null;

function resetPooledVaultDb(): void {
  pooledVaultDbPromise = null;
}

function openVaultIdb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (pooledVaultDbPromise) return pooledVaultDbPromise;

  pooledVaultDbPromise = new Promise<IDBDatabase | null>((resolve) => {
    let settled = false;
    const finish = (db: IDBDatabase | null) => {
      if (settled) return;
      settled = true;
      if (!db) resetPooledVaultDb();
      resolve(db);
    };
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
        if (!db.objectStoreNames.contains(IDB_SUBTITLES_STORE)) {
          db.createObjectStore(IDB_SUBTITLES_STORE);
        }
      };
      req.onblocked = () => {
        finish(null);
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          try {
            db.close();
          } catch {
            // ignore
          }
          resetPooledVaultDb();
        };
        db.onclose = () => {
          resetPooledVaultDb();
        };
        finish(db);
      };
      req.onerror = () => finish(null);
    } catch {
      finish(null);
    }
  });

  return pooledVaultDbPromise;
}

async function writeIdbBlob(key: string, blob: Blob): Promise<{ ok: boolean; quotaExceeded: boolean }> {
  const db = await openVaultIdb();
  if (!db) return { ok: false, quotaExceeded: false };
  return new Promise((resolve) => {
    let settled = false;
    const done = (res: { ok: boolean; quotaExceeded: boolean }) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(blob, key);
      tx.oncomplete = () => done({ ok: true, quotaExceeded: false });
      tx.onabort = () => done({ ok: false, quotaExceeded: isQuotaExceededError(tx.error) });
      tx.onerror = () => done({ ok: false, quotaExceeded: isQuotaExceededError(tx.error) });
    } catch (err) {
      resetPooledVaultDb();
      done({ ok: false, quotaExceeded: isQuotaExceededError(err) });
    }
  });
}

async function readIdbBlob(key: string): Promise<Blob | null> {
  const db = await openVaultIdb();
  if (!db) return null;
  return new Promise((resolve) => {
    let settled = false;
    const done = (val: Blob | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => {
        const val = req.result;
        done(val instanceof Blob ? val : null);
      };
      req.onerror = () => done(null);
      tx.onabort = () => done(null);
    } catch {
      resetPooledVaultDb();
      done(null);
    }
  });
}

async function removeIdbBlob(key: string): Promise<void> {
  const db = await openVaultIdb();
  if (!db) return;
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).delete(key);
      tx.oncomplete = done;
      tx.onabort = done;
      tx.onerror = done;
    } catch {
      resetPooledVaultDb();
      done();
    }
  });
}

async function writeIdbSubtitles(key: string, tracks: OfflineSubtitleTrack[]): Promise<boolean> {
  if (!tracks.length) return true;
  const db = await openVaultIdb();
  if (!db) return false;
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    try {
      const tx = db.transaction(IDB_SUBTITLES_STORE, "readwrite");
      tx.objectStore(IDB_SUBTITLES_STORE).put(tracks, key);
      tx.oncomplete = () => done(true);
      tx.onabort = () => done(false);
      tx.onerror = () => done(false);
    } catch {
      resetPooledVaultDb();
      done(false);
    }
  });
}

async function readIdbSubtitles(key: string): Promise<OfflineSubtitleTrack[] | null> {
  const db = await openVaultIdb();
  if (!db) return null;
  return new Promise((resolve) => {
    let settled = false;
    const done = (val: OfflineSubtitleTrack[] | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    try {
      const tx = db.transaction(IDB_SUBTITLES_STORE, "readonly");
      const req = tx.objectStore(IDB_SUBTITLES_STORE).get(key);
      req.onsuccess = () => {
        done(Array.isArray(req.result) ? (req.result as OfflineSubtitleTrack[]) : null);
      };
      req.onerror = () => done(null);
      tx.onabort = () => done(null);
    } catch {
      resetPooledVaultDb();
      done(null);
    }
  });
}

async function removeIdbSubtitles(key: string): Promise<void> {
  const db = await openVaultIdb();
  if (!db) return;
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    try {
      const tx = db.transaction(IDB_SUBTITLES_STORE, "readwrite");
      tx.objectStore(IDB_SUBTITLES_STORE).delete(key);
      tx.oncomplete = done;
      tx.onabort = done;
      tx.onerror = done;
    } catch {
      resetPooledVaultDb();
      done();
    }
  });
}

// ── Zustand Offline Vault Store ──

interface OfflineVaultState {
  entries: Record<string, OfflineEpisodeRecord>;
  autoDeleteAfterWatching: boolean;

  upsertEntry: (record: OfflineEpisodeRecord) => void;
  removeEntry: (id: string) => void;
  removeSeries: (showId: string) => void;
  setAutoDeleteAfterWatching: (enabled: boolean) => void;
  updateWatchProgress: (id: string, percent: number, completed?: boolean) => void;
  clearAll: () => void;
}

export const useOfflineVaultStore = create<OfflineVaultState>()(
  persist(
    (set) => ({
      entries: {},
      autoDeleteAfterWatching: false,

      upsertEntry: (record) =>
        set((state) => ({
          entries: {
            ...state.entries,
            [record.id]: record,
          },
        })),
      removeEntry: (id) =>
        set((state) => {
          bumpEpisodeGeneration(id);
          if (!state.entries[id]) return state;
          const next = { ...state.entries };
          delete next[id];
          return { entries: next };
        }),
      removeSeries: (showId) =>
        set((state) => {
          const next: Record<string, OfflineEpisodeRecord> = {};
          for (const [key, item] of Object.entries(state.entries)) {
            if (item.showId !== showId) next[key] = item;
            else bumpEpisodeGeneration(key);
          }
          return { entries: next };
        }),
      setAutoDeleteAfterWatching: (autoDeleteAfterWatching) => set({ autoDeleteAfterWatching }),
      updateWatchProgress: (id, percent, completed) =>
        set((state) => {
          const prev = state.entries[id];
          if (!prev) return state;
          const clamped = Math.min(100, Math.max(0, Math.round(percent)));
          return {
            entries: {
              ...state.entries,
              [id]: {
                ...prev,
                watchedPercent: Math.max(prev.watchedPercent ?? 0, clamped),
                completed: completed ?? (prev.completed || clamped >= 90),
                lastWatchedAt: Date.now(),
              },
            },
          };
        }),
      clearAll: () => {
        vaultClearGeneration += 1;
        memoryBlobs.clear();
        memorySubtitles.clear();
        set({ entries: {} });
      },
    }),
    {
      storage: deviceJSONStorage(),
      name: "zenkai-offline-vault-v1",
    }
  )
);

// ── Pure Grouping & Storage Metrics ──

export function groupOfflineBySeries(
  entries: Record<string, OfflineEpisodeRecord> | readonly OfflineEpisodeRecord[]
): OfflineSeriesGroup[] {
  const list = Array.isArray(entries) ? entries : Object.values(entries);
  const byShow = new Map<string, OfflineSeriesGroup>();

  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item) continue;
    let group = byShow.get(item.showId);
    if (!group) {
      group = {
        showId: item.showId,
        title: item.title,
        poster: item.poster,
        totalBytes: 0,
        episodeCount: 0,
        watchedCount: 0,
        latestDownloadedAt: 0,
        episodes: [],
      };
      byShow.set(item.showId, group);
    }
    group.episodes.push(item);
    group.totalBytes += Math.max(0, item.bytes || 0);
    group.episodeCount += 1;
    if (item.completed || (item.watchedPercent ?? 0) >= 80) {
      group.watchedCount += 1;
    }
    if (item.downloadedAt > group.latestDownloadedAt) {
      group.latestDownloadedAt = item.downloadedAt;
    }
    if (!group.poster && item.poster) {
      group.poster = item.poster;
    }
  }

  const groups = Array.from(byShow.values());
  for (let i = 0; i < groups.length; i += 1) {
    groups[i].episodes.sort((a, b) => a.ep - b.ep || a.lang.localeCompare(b.lang));
  }
  groups.sort((a, b) => b.latestDownloadedAt - a.latestDownloadedAt || a.title.localeCompare(b.title));
  return groups;
}

export function totalOfflineBytes(
  entries: Record<string, OfflineEpisodeRecord> | readonly OfflineEpisodeRecord[]
): number {
  const list = Array.isArray(entries) ? entries : Object.values(entries);
  let total = 0;
  for (let i = 0; i < list.length; i += 1) {
    total += Math.max(0, list[i]?.bytes || 0);
  }
  return total;
}

// ── High-Level Vault Operations ──

export interface IndexCompletedDownloadInput {
  showId?: string | null;
  routePath?: string | null;
  title: string;
  poster?: string | null;
  ep: number;
  lang: StreamLang;
  malId?: number | null;
  aniListId?: number | null;
  fileName: string;
  bytes: number;
  container?: string;
  height?: number | null;
  blob?: Blob | null;
  nativeUri?: string | null;
  subtitles?: OfflineSubtitleTrack[];
  skipMarkers?: SkipMarker[];
}

/**
 * Persist a completed episode download (OPFS/IndexedDB on Web or MediaStore URI
 * on Android) and index its metadata, `.vtt` subtitles, and cached AniSkip markers.
 */
export async function indexCompletedDownload(
  input: IndexCompletedDownloadInput
): Promise<OfflineEpisodeRecord> {
  const showId =
    (input.showId && input.showId.trim()) ||
    extractShowIdFromRoute(input.routePath, input.title);
  const id = buildOfflineEpisodeId(showId, input.ep, input.lang);
  const fileKey = sanitizeKeyForFile(id);
  const startGen = bumpEpisodeGeneration(id);
  const startClearGen = vaultClearGeneration;

  let storageTier: OfflineStorageTier = "memory";
  let opfsKey: string | undefined;
  let idbKey: string | undefined;
  let nativeUri: string | undefined;
  let quotaExceeded = false;

  const rawSubtitles = input.subtitles ?? [];
  // Keep only lightweight subtitle metadata in Zustand/localStorage; store full .vtt payloads in IDB.
  const lightweightSubtitles: OfflineSubtitleTrack[] = rawSubtitles.map((sub) => ({
    label: sub.label,
    lang: sub.lang,
    vtt: "",
  }));

  const baseRecord: OfflineEpisodeRecord = {
    id,
    showId,
    title: input.title || "Episode",
    poster: input.poster ?? null,
    ep: Math.floor(input.ep),
    lang: input.lang,
    malId: input.malId ?? null,
    aniListId: input.aniListId ?? null,
    fileName: input.fileName || fileKey,
    bytes: input.bytes || input.blob?.size || 0,
    container: input.container || "mp4",
    height: input.height ?? null,
    storageTier: input.nativeUri ? "android-mediastore" : "memory",
    nativeUri: input.nativeUri ?? undefined,
    subtitles: lightweightSubtitles,
    skipMarkers: input.skipMarkers ?? [],
    downloadedAt: Date.now(),
  };

  // Register immediately in memory + Zustand store so opening /downloads right
  // after download completion NEVER shows an empty vault while OPFS/IDB flushes.
  if (input.blob && input.blob.size > 0 && !input.nativeUri) {
    memoryBlobs.set(id, input.blob);
  }
  if (rawSubtitles.length > 0) {
    memorySubtitles.set(id, rawSubtitles);
  }
  useOfflineVaultStore.getState().upsertEntry(baseRecord);

  // Persist .vtt subtitle tracks to pooled IDB store so localStorage never bloats.
  if (rawSubtitles.length > 0) {
    const subsSaved = await writeIdbSubtitles(id, rawSubtitles);
    if (subsSaved) {
      memorySubtitles.delete(id);
    }
  }

  if (input.nativeUri) {
    storageTier = "android-mediastore";
    nativeUri = input.nativeUri;
  } else if (input.blob && input.blob.size > 0) {
    const opfsRes = await writeOpfsBlob(fileKey, input.blob);
    if (opfsRes.ok) {
      storageTier = "opfs";
      opfsKey = fileKey;
      // Release multi-hundred-MB RAM blob immediately once durably committed to OPFS.
      memoryBlobs.delete(id);
    } else {
      const idbRes = await writeIdbBlob(id, input.blob);
      if (idbRes.ok) {
        storageTier = "indexeddb";
        idbKey = id;
        // Release multi-hundred-MB RAM blob immediately once durably committed to IndexedDB.
        memoryBlobs.delete(id);
      } else {
        storageTier = "memory";
        quotaExceeded = opfsRes.quotaExceeded || idbRes.quotaExceeded;
        memoryBlobs.set(id, input.blob);
      }
    }
  }

  // Guard against deletion/clear racing with the async OPFS/IDB flush:
  // never resurrect an episode that was deleted while persisting.
  if (episodeGenerations.get(id) !== startGen || vaultClearGeneration !== startClearGen) {
    if (opfsKey) await removeOpfsBlob(opfsKey);
    if (idbKey) await removeIdbBlob(idbKey);
    if (rawSubtitles.length > 0) await removeIdbSubtitles(id);
    memoryBlobs.delete(id);
    memorySubtitles.delete(id);
    return {
      ...baseRecord,
      storageTier,
      opfsKey,
      idbKey,
      nativeUri,
    };
  }

  const record: OfflineEpisodeRecord = {
    ...baseRecord,
    storageTier,
    opfsKey,
    idbKey,
    nativeUri,
    ...(quotaExceeded ? { quotaExceeded: true } : {}),
  };

  useOfflineVaultStore.getState().upsertEntry(record);
  return record;
}

/**
 * Patch AniSkip markers onto an already-indexed Offline Vault record without
 * blocking initial download registration.
 */
export function updateOfflineEpisodeSkipMarkers(id: string, skipMarkers: SkipMarker[]): void {
  if (!id || !skipMarkers.length) return;
  const store = useOfflineVaultStore.getState();
  const existing = store.entries[id];
  if (!existing) return;
  store.upsertEntry({
    ...existing,
    skipMarkers,
  });
}

function toPlayableNativeUri(uri: string): string {
  if (!uri) return uri;
  if (/^(?:https?|blob):/i.test(uri)) return uri;
  try {
    const cap = (
      window as unknown as { Capacitor?: { convertFileSrc?: (path: string) => string } }
    ).Capacitor;
    if (typeof cap?.convertFileSrc === "function") {
      return cap.convertFileSrc(uri);
    }
  } catch {
    // fallback to raw uri
  }
  return uri;
}

/**
 * Resolve a playable video URL (OPFS/IndexedDB blob URL or Android MediaStore URI)
 * along with local `.vtt` subtitle blob URLs and cached AniSkip timestamps.
 */
export async function loadOfflineEpisodePlayback(
  record: OfflineEpisodeRecord
): Promise<OfflinePlaybackSource | null> {
  const createdUrls: string[] = [];
  let videoUrl: string | null = null;

  if (record.nativeUri) {
    videoUrl = toPlayableNativeUri(record.nativeUri);
  } else {
    let blob: Blob | null = null;
    if (record.opfsKey) {
      blob = await readOpfsBlob(record.opfsKey);
    }
    if (!blob && record.idbKey) {
      blob = await readIdbBlob(record.idbKey);
    }
    if (!blob) {
      blob = memoryBlobs.get(record.id) ?? null;
    }
    if (blob && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
      videoUrl = URL.createObjectURL(blob);
      createdUrls.push(videoUrl);
    }
  }

  if (!videoUrl) return null;

  const tracks: { url: string; label: string }[] = [];
  // Prefer IDB-backed subtitles, then memory fallback, then legacy inline localStorage `.vtt`.
  const resolvedSubs =
    (await readIdbSubtitles(record.id)) ??
    memorySubtitles.get(record.id) ??
    record.subtitles;
  for (let i = 0; i < resolvedSubs.length; i += 1) {
    const sub = resolvedSubs[i];
    if (!sub?.vtt) continue;
    if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
      const subBlob = new Blob([sub.vtt], { type: "text/vtt;charset=utf-8" });
      const subUrl = URL.createObjectURL(subBlob);
      createdUrls.push(subUrl);
      tracks.push({ url: subUrl, label: sub.label || sub.lang || "Subtitles" });
    }
  }

  const cleanup = () => {
    for (let i = 0; i < createdUrls.length; i += 1) {
      try {
        URL.revokeObjectURL(createdUrls[i]);
      } catch {
        // ignore revoke error
      }
    }
  };

  return {
    url: videoUrl,
    tracks,
    skipMarkers: record.skipMarkers ?? [],
    cleanup,
  };
}

/** Delete an offline episode's local file (OPFS/IDB/memory) and index entry. */
export async function deleteOfflineEpisode(id: string): Promise<{ deleted: boolean; freedBytes: number }> {
  bumpEpisodeGeneration(id);
  const store = useOfflineVaultStore.getState();
  const record = store.entries[id];
  if (!record) return { deleted: false, freedBytes: 0 };

  if (record.opfsKey) {
    await removeOpfsBlob(record.opfsKey);
  }
  if (record.idbKey) {
    await removeIdbBlob(record.idbKey);
  }
  await removeIdbSubtitles(id);
  memoryBlobs.delete(id);
  memorySubtitles.delete(id);
  store.removeEntry(id);
  return { deleted: true, freedBytes: record.bytes || 0 };
}

/** Delete all offline episodes for a series. */
export async function deleteOfflineSeries(showId: string): Promise<{ count: number; freedBytes: number }> {
  const store = useOfflineVaultStore.getState();
  const matching = Object.values(store.entries).filter((item) => item.showId === showId);
  let freedBytes = 0;
  for (let i = 0; i < matching.length; i += 1) {
    const res = await deleteOfflineEpisode(matching[i].id);
    freedBytes += res.freedBytes;
  }
  return { count: matching.length, freedBytes };
}

/**
 * Called when an episode finishes watching. If "Auto-Delete After Watching" is
 * enabled, deletes the local offline copy and frees its storage immediately.
 */
export async function handleEpisodeWatchedForAutoDelete(params: {
  showId: string;
  ep: number;
  lang: StreamLang;
}): Promise<{ deleted: boolean; freedBytes: number; id: string }> {
  const store = useOfflineVaultStore.getState();
  const id = buildOfflineEpisodeId(params.showId, params.ep, params.lang);
  const fallbackAltLang: StreamLang = params.lang === "sub" ? "dub" : "sub";
  const targetId = store.entries[id]
    ? id
    : store.entries[buildOfflineEpisodeId(params.showId, params.ep, fallbackAltLang)]
      ? buildOfflineEpisodeId(params.showId, params.ep, fallbackAltLang)
      : id;

  if (!store.entries[targetId]) {
    return { deleted: false, freedBytes: 0, id: targetId };
  }

  store.updateWatchProgress(targetId, 100, true);

  if (!store.autoDeleteAfterWatching) {
    return { deleted: false, freedBytes: 0, id: targetId };
  }

  const res = await deleteOfflineEpisode(targetId);
  return { ...res, id: targetId };
}
