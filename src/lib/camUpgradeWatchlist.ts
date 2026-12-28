// ─────────────────────────────────────────────────────────────
//  CAM → HD Auto-Upgrade Watchlist
//
//  Persists titles watched on CAM / TS / HDTS sources in
//  `deviceJSONStorage()` and automatically detects when an
//  HD / WEB / BD release becomes available so the user gets
//  a one-tap upgrade notification.
// ─────────────────────────────────────────────────────────────

import { safeReadDeviceJSON, safeWriteDeviceJSON } from "@/lib/deviceStorage";
import {
  classifySourceQuality,
  isCamQualityTier,
  isHighDefinitionTier,
  type SourceQualityInput,
  type SourceQualityTier,
} from "@/lib/sourceQuality";

export const CAM_WATCHLIST_STORAGE_KEY = "zenkai-cam-upgrade-watchlist-v1";
export const CAM_WATCHLIST_MAX_ENTRIES = 60;

export interface CamUpgradeWatchEntry {
  animeId: string;
  title: string;
  ep: number | string;
  watchedTier: SourceQualityTier;
  recordedAt: number;
  upgradedToTier?: SourceQualityTier;
  upgradedAt?: number;
  notifiedAt?: number;
}

export interface CamUpgradeCheckResult {
  upgraded: boolean;
  entry: CamUpgradeWatchEntry | null;
  newTier: SourceQualityTier;
}

function entryKey(animeId: string, ep: number | string): string {
  return `${animeId}::${String(ep)}`;
}

function readEntries(): CamUpgradeWatchEntry[] {
  const raw = safeReadDeviceJSON<unknown>(CAM_WATCHLIST_STORAGE_KEY, []);
  if (!Array.isArray(raw)) return [];
  const valid: CamUpgradeWatchEntry[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.animeId !== "string" || !rec.animeId) continue;
    valid.push({
      animeId: rec.animeId,
      title: typeof rec.title === "string" ? rec.title : rec.animeId,
      ep: typeof rec.ep === "number" || typeof rec.ep === "string" ? rec.ep : 1,
      watchedTier: (typeof rec.watchedTier === "string" ? rec.watchedTier : "CAM") as SourceQualityTier,
      recordedAt: typeof rec.recordedAt === "number" ? rec.recordedAt : Date.now(),
      upgradedToTier:
        typeof rec.upgradedToTier === "string"
          ? (rec.upgradedToTier as SourceQualityTier)
          : undefined,
      upgradedAt: typeof rec.upgradedAt === "number" ? rec.upgradedAt : undefined,
      notifiedAt: typeof rec.notifiedAt === "number" ? rec.notifiedAt : undefined,
    });
  }
  return valid;
}

function writeEntries(entries: CamUpgradeWatchEntry[]): void {
  const trimmed = entries
    .slice()
    .sort((a, b) => b.recordedAt - a.recordedAt)
    .slice(0, CAM_WATCHLIST_MAX_ENTRIES);
  safeWriteDeviceJSON(CAM_WATCHLIST_STORAGE_KEY, trimmed);
}

/**
 * Records that the user watched `animeId` / `ep` on a `CAM`, `TS`, or `HDTS` source.
 * No-ops if `tier` is not a CAM tier.
 */
export function recordCamWatch(params: {
  animeId: string;
  title: string;
  ep: number | string;
  tier: SourceQualityTier;
  now?: number;
}): CamUpgradeWatchEntry | null {
  if (!params.animeId || !isCamQualityTier(params.tier)) return null;
  const now = params.now ?? Date.now();
  const entries = readEntries();
  const targetKey = entryKey(params.animeId, params.ep);
  const existingIdx = entries.findIndex((e) => entryKey(e.animeId, e.ep) === targetKey);
  const nextEntry: CamUpgradeWatchEntry = {
    animeId: params.animeId,
    title: params.title || params.animeId,
    ep: params.ep,
    watchedTier: params.tier,
    recordedAt: now,
  };
  if (existingIdx >= 0) {
    entries[existingIdx] = nextEntry;
  } else {
    entries.unshift(nextEntry);
  }
  writeEntries(entries);
  return nextEntry;
}

export function listCamUpgradeWatchlist(): CamUpgradeWatchEntry[] {
  return readEntries();
}

export function removeCamWatchEntry(animeId: string, ep: number | string): boolean {
  const entries = readEntries();
  const targetKey = entryKey(animeId, ep);
  const filtered = entries.filter((e) => entryKey(e.animeId, e.ep) !== targetKey);
  if (filtered.length === entries.length) return false;
  writeEntries(filtered);
  return true;
}

export function clearCamUpgradeWatchlist(): void {
  safeWriteDeviceJSON(CAM_WATCHLIST_STORAGE_KEY, []);
}

/**
 * Checks if a newly resolved source upgrades a watched CAM/TS/HDTS entry to HD/WEB/BD.
 */
export function checkCamUpgradeAvailable(params: {
  animeId: string;
  ep: number | string;
  source: SourceQualityInput | SourceQualityTier;
  now?: number;
}): CamUpgradeCheckResult {
  const newTier: SourceQualityTier =
    typeof params.source === "string" ? params.source : classifySourceQuality(params.source).tier;

  if (!isHighDefinitionTier(newTier)) {
    return { upgraded: false, entry: null, newTier };
  }

  const entries = readEntries();
  const targetKey = entryKey(params.animeId, params.ep);
  const idx = entries.findIndex((e) => entryKey(e.animeId, e.ep) === targetKey);
  if (idx < 0) {
    return { upgraded: false, entry: null, newTier };
  }

  const current = entries[idx];
  const now = params.now ?? Date.now();
  const updated: CamUpgradeWatchEntry = {
    ...current,
    upgradedToTier: newTier,
    upgradedAt: current.upgradedAt ?? now,
  };
  entries[idx] = updated;
  writeEntries(entries);

  return {
    upgraded: !current.notifiedAt,
    entry: updated,
    newTier,
  };
}

export function markCamUpgradeNotified(
  animeId: string,
  ep: number | string,
  now = Date.now()
): void {
  const entries = readEntries();
  const targetKey = entryKey(animeId, ep);
  const idx = entries.findIndex((e) => entryKey(e.animeId, e.ep) === targetKey);
  if (idx < 0) return;
  entries[idx] = { ...entries[idx], notifiedAt: now };
  writeEntries(entries);
}
