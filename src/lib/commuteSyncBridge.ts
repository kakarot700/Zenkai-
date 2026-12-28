// ─────────────────────────────────────────────────────────────
//  Android WorkManager Smart Commute Auto-Sync Bridge
//
//  Thin, typed Capacitor plugin wrapper for `CommuteSyncPlugin`.
//  Zero side effects on import and safe no-op fallbacks outside
//  Capacitor Android.
// ─────────────────────────────────────────────────────────────

import { isCapacitorAndroid, type RuntimeWindowLike } from "./pwa.js";

export type CommuteEpisodeStatus = "queued" | "syncing" | "synced" | "failed";

export interface CommuteBackupSource {
  sourceId: string;
  label?: string;
  playlist: string;
}

export interface CommuteSyncConfig {
  enabled: boolean;
  /** Number of upcoming unwatched episodes to keep synced (clamped 1..3). */
  maxEpisodes: number;
  /** Periodic WorkManager sync interval in hours (clamped 1..24). */
  intervalHours: number;
  /** Require NetworkType.UNMETERED (Wi-Fi). Default: true. */
  wifiOnly: boolean;
  /** Require battery not low. Default: true. */
  requiresBatteryNotLow: boolean;
  /** Optionally require device to be charging. Default: false. */
  requiresCharging: boolean;
  /** Target max video height for commute downloads (default: 720). */
  maxHeight: number;
}

export interface CommuteEpisodeItem {
  jobId?: string;
  animeId: string;
  title: string;
  ep: number;
  lang?: "sub" | "dub";
  routePath?: string | null;
  filename?: string | null;
  mediaUrl?: string | null;
  playlistUrl?: string | null;
  sourceId?: string | null;
  maxHeight?: number;
  subtitleUrl?: string | null;
  apiBaseUrl?: string | null;
  malId?: number;
  aniListId?: number;
  watched?: boolean;
  status?: CommuteEpisodeStatus;
  lastError?: string | null;
  addedAt?: number;
  updatedAt?: number;
  backups?: CommuteBackupSource[];
}

export interface CommuteSyncStatus {
  config: CommuteSyncConfig;
  queue: CommuteEpisodeItem[];
  pendingCount: number;
  syncedCount: number;
  lastRunAt: number;
  lastSyncedCount: number;
  lastError?: string | null;
}

export interface CommuteSyncPluginShape {
  configure?: (
    options: Partial<CommuteSyncConfig>
  ) => Promise<CommuteSyncStatus>;
  setQueue?: (options: {
    episodes: CommuteEpisodeItem[];
    replace?: boolean;
  }) => Promise<{ count: number; queue: CommuteEpisodeItem[] }>;
  enqueueEpisode?: (options: {
    episode: CommuteEpisodeItem;
  }) => Promise<{ jobId: string; count: number }>;
  removeEpisode?: (options: {
    jobId: string;
  }) => Promise<{ removed: boolean; count: number }>;
  markWatched?: (options: {
    jobId?: string;
    animeId?: string;
    ep?: number;
    removeFromQueue?: boolean;
  }) => Promise<{ updated: boolean; count: number }>;
  triggerSyncNow?: (options?: {
    bypassConstraints?: boolean;
  }) => Promise<{ scheduled: boolean; bypassConstraints: boolean }>;
  cancelSync?: (options?: {
    clearQueue?: boolean;
    disablePeriodic?: boolean;
  }) => Promise<{ cancelled: boolean; clearedQueue: boolean }>;
  getStatus?: () => Promise<CommuteSyncStatus>;
}

export interface CommuteSyncWindowLike extends RuntimeWindowLike {
  Capacitor?: RuntimeWindowLike["Capacitor"] & {
    Plugins?: {
      CommuteSync?: CommuteSyncPluginShape;
    };
  };
}

export function getCommuteSyncPlugin(
  win: CommuteSyncWindowLike | null | undefined = typeof window !== "undefined"
    ? (window as unknown as CommuteSyncWindowLike)
    : undefined
): CommuteSyncPluginShape | null {
  if (!win || !isCapacitorAndroid(win)) return null;
  const plugin = win.Capacitor && win.Capacitor.Plugins
    ? win.Capacitor.Plugins.CommuteSync
    : undefined;
  return plugin && typeof plugin.getStatus === "function" ? plugin : null;
}

export function isCommuteSyncAvailable(
  win?: CommuteSyncWindowLike | null
): boolean {
  return getCommuteSyncPlugin(win) !== null;
}

export async function configureCommuteSync(
  options: Partial<CommuteSyncConfig>,
  win?: CommuteSyncWindowLike | null
): Promise<CommuteSyncStatus | null> {
  const plugin = getCommuteSyncPlugin(win);
  if (!plugin || typeof plugin.configure !== "function") return null;
  return plugin.configure(options);
}

export async function setCommuteQueue(
  episodes: CommuteEpisodeItem[],
  replace = true,
  win?: CommuteSyncWindowLike | null
): Promise<{ count: number; queue: CommuteEpisodeItem[] } | null> {
  const plugin = getCommuteSyncPlugin(win);
  if (!plugin || typeof plugin.setQueue !== "function") return null;
  return plugin.setQueue({ episodes, replace });
}

export async function enqueueCommuteEpisode(
  episode: CommuteEpisodeItem,
  win?: CommuteSyncWindowLike | null
): Promise<{ jobId: string; count: number } | null> {
  const plugin = getCommuteSyncPlugin(win);
  if (!plugin || typeof plugin.enqueueEpisode !== "function") return null;
  return plugin.enqueueEpisode({ episode });
}

export async function removeCommuteEpisode(
  jobId: string,
  win?: CommuteSyncWindowLike | null
): Promise<{ removed: boolean; count: number } | null> {
  const plugin = getCommuteSyncPlugin(win);
  if (!plugin || typeof plugin.removeEpisode !== "function" || !jobId) return null;
  return plugin.removeEpisode({ jobId });
}

export async function markCommuteEpisodeWatched(
  options: {
    jobId?: string;
    animeId?: string;
    ep?: number;
    removeFromQueue?: boolean;
  },
  win?: CommuteSyncWindowLike | null
): Promise<{ updated: boolean; count: number } | null> {
  const plugin = getCommuteSyncPlugin(win);
  if (!plugin || typeof plugin.markWatched !== "function") return null;
  return plugin.markWatched(options);
}

export async function triggerCommuteSyncNow(
  bypassConstraints = false,
  win?: CommuteSyncWindowLike | null
): Promise<{ scheduled: boolean; bypassConstraints: boolean } | null> {
  const plugin = getCommuteSyncPlugin(win);
  if (!plugin || typeof plugin.triggerSyncNow !== "function") return null;
  return plugin.triggerSyncNow({ bypassConstraints });
}

export async function cancelCommuteSync(
  options: { clearQueue?: boolean; disablePeriodic?: boolean } = {},
  win?: CommuteSyncWindowLike | null
): Promise<{ cancelled: boolean; clearedQueue: boolean } | null> {
  const plugin = getCommuteSyncPlugin(win);
  if (!plugin || typeof plugin.cancelSync !== "function") return null;
  return plugin.cancelSync(options);
}

export async function getCommuteSyncStatus(
  win?: CommuteSyncWindowLike | null
): Promise<CommuteSyncStatus | null> {
  const plugin = getCommuteSyncPlugin(win);
  if (!plugin || typeof plugin.getStatus !== "function") return null;
  return plugin.getStatus();
}
