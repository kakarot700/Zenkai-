// ─────────────────────────────────────────────────────────────
//  Direct Stream Exhaustion Auto-Recovery Helpers
//
//  Silently resolves local OPFS / ready-store / Android native
//  offline copies of the active episode before surfacing an error
//  state, keeping WatchAnime.tsx lean and within bundle budgets.
// ─────────────────────────────────────────────────────────────

import { listNativeDownloads } from "./androidDownloader";
import { useDownloadStore } from "./downloadStore";
import { isCapacitorAndroid, type RuntimeWindowLike } from "./pwa";
import type { StreamLang } from "@/server/stream";

export interface OfflineEpisodeMatch {
  url: string;
  label: string;
  lang: StreamLang;
  revokeOnCleanup: boolean;
}

export const EXHAUSTED_BACKGROUND_RETRY_MS = 30_000;
const BINGE_PRECACHE_DIR = "zenkai-binge-precache";

/**
 * Checks whether Wave 2B's OPFS binge pre-cacher already holds warm init/media
 * segments for an episode key so callers can coordinate recovery & binge swaps.
 */
export async function hasPreCachedEpisodeSegments(episodeKey: string): Promise<boolean> {
  if (!episodeKey) return false;
  try {
    const { getSharedOpfsPreCacheManager } = await import("./opfsPreCache");
    const mgr = getSharedOpfsPreCacheManager();
    const status = await mgr.getEpisodeStatus(episodeKey);
    return status.state === "cached" && status.cachedSegments > 0;
  } catch {
    return false;
  }
}

function normalizeTitleSlug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function titlesMatch(a: string, b: string): boolean {
  const na = normalizeTitleSlug(a);
  const nb = normalizeTitleSlug(b);
  if (!na || !nb) return false;
  return na === nb || na.includes(nb) || nb.includes(na);
}

function toCapacitorPlayableUrl(uri: string): string {
  if (!uri) return uri;
  if (/^(?:https?|blob):/i.test(uri)) return uri;
  try {
    const cap = (window as unknown as { Capacitor?: { convertFileSrc?: (path: string) => string } }).Capacitor;
    if (typeof cap?.convertFileSrc === "function") {
      return cap.convertFileSrc(uri);
    }
  } catch {
    // fallback to raw uri
  }
  return uri;
}

/**
 * Checks for an already-downloaded offline copy of the current episode in:
 *  1. In-memory / OPFS-backed `useDownloadStore.ready`
 *  2. Origin Private File System (OPFS) directory entries
 *  3. Capacitor Android native downloads (`ZenkaiDownloader.listDownloads`)
 */
export async function findOfflineEpisodeCopy(params: {
  showId: string;
  title: string;
  ep: number;
  lang: StreamLang;
}): Promise<OfflineEpisodeMatch | null> {
  const { showId, title, ep, lang } = params;

  // 0. Check Offline Vault persistent index (OPFS / IndexedDB / Android MediaStore)
  try {
    const {
      buildOfflineEpisodeId,
      loadOfflineEpisodePlayback,
      useOfflineVaultStore,
    } = await import("./offlineVault");
    const entries = useOfflineVaultStore.getState().entries;
    const altLang: StreamLang = lang === "sub" ? "dub" : "sub";
    const vaultRecord =
      entries[buildOfflineEpisodeId(showId, ep, lang)] ??
      entries[buildOfflineEpisodeId(showId, ep, altLang)] ??
      Object.values(entries).find((item) => item.ep === ep && titlesMatch(item.title, title));
    if (vaultRecord) {
      const playback = await loadOfflineEpisodePlayback(vaultRecord);
      if (playback) {
        return {
          url: playback.url,
          label: "Offline Vault",
          lang: vaultRecord.lang,
          revokeOnCleanup: playback.url.startsWith("blob:"),
        };
      }
    }
  } catch {
    // fallback to remaining offline sources
  }

  // 1. Check active ready download in downloadStore
  const ready = useDownloadStore.getState().ready;
  if (ready && ready.ep === ep) {
    const routeMatches = Boolean(ready.routePath && ready.routePath.includes(showId));
    if (routeMatches || titlesMatch(ready.title, title)) {
      const primary = ready.files.find((f) => f.primary) ?? ready.files[0];
      if (primary?.url) {
        return {
          url: primary.url,
          label: "Offline Copy",
          lang: ready.lang,
          revokeOnCleanup: false,
        };
      }
      if (primary?.nativeUri) {
        return {
          url: toCapacitorPlayableUrl(primary.nativeUri),
          label: "Offline Copy (Device)",
          lang: ready.lang,
          revokeOnCleanup: false,
        };
      }
    }
  }

  // 2. Check OPFS for a persisted .mp4 file matching this episode
  try {
    const storage =
      typeof navigator !== "undefined"
        ? (navigator.storage as StorageManager & {
            getDirectory?: () => Promise<FileSystemDirectoryHandle>;
          })
        : null;
    if (storage && typeof storage.getDirectory === "function") {
      const root = await storage.getDirectory();
      const epTag = `ep${ep}`;
      const epPad = `e${String(ep).padStart(2, "0")}`;
      const slug = normalizeTitleSlug(title);
      const scanDir = async (dir: FileSystemDirectoryHandle): Promise<File | null> => {
        const iterable = dir as unknown as AsyncIterable<[string, FileSystemHandle]>;
        if (typeof iterable?.[Symbol.asyncIterator] !== "function") return null;
        for await (const [name, handle] of iterable) {
          if (name === BINGE_PRECACHE_DIR) continue;
          if (handle.kind === "file" && /\.(?:mp4|webm|m4v)$/i.test(name)) {
            const lower = name.toLowerCase();
            const hasEp =
              lower.includes(epTag) ||
              lower.includes(epPad) ||
              new RegExp(`(?:^|[^0-9])0*${ep}(?:[^0-9]|$)`).test(lower);
            const hasTitle = !slug || slug.split(" ").some((w) => w.length >= 3 && lower.includes(w));
            if (hasEp && hasTitle) {
              const file = await (handle as FileSystemFileHandle).getFile();
              if (file.size > 0) return file;
            }
          }
        }
        return null;
      };
      const foundFile = await scanDir(root);
      if (foundFile && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
        return {
          url: URL.createObjectURL(foundFile),
          label: "Offline Copy (OPFS)",
          lang,
          revokeOnCleanup: true,
        };
      }
    }
  } catch {
    // OPFS unavailable or permission restricted
  }

  // 3. Check Capacitor Android native downloads
  if (
    typeof window !== "undefined" &&
    isCapacitorAndroid(window as unknown as RuntimeWindowLike)
  ) {
    try {
      const downloads = await listNativeDownloads();
      const match = downloads.find(
        (d) =>
          d.stage === "completed" &&
          d.ep === ep &&
          Boolean(d.uri) &&
          ((d.routePath && d.routePath.includes(showId)) || titlesMatch(d.title, title))
      );
      if (match?.uri) {
        return {
          url: toCapacitorPlayableUrl(match.uri),
          label: "Offline Copy (Android)",
          lang: match.lang,
          revokeOnCleanup: false,
        };
      }
    } catch {
      // ignore native bridge failure
    }
  }

  return null;
}
