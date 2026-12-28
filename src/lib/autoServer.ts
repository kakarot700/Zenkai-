// ─────────────────────────────────────────────────────────────
//  Smart Auto-Server Engine (EWMA Latency + Reliability + Backoff)
//
//  Pure ranking and telemetry core for Otaku's multi-engine direct HLS racer.
//  Learns per-engine speed and success rate using an Exponentially Weighted
//  Moving Average (EWMA), applies exponential cooldowns on consecutive
//  failures, and picks verified hot-standby backups for <100ms mid-episode
//  failover without ever showing an error or spinner.
// ─────────────────────────────────────────────────────────────

import type { Variant } from "./hls.js";
import type { SkipSpan } from "./nativeSource.js";

export interface EngineTelemetry {
  ewmaMs: number;
  successes: number;
  failures: number;
  consecutiveFailures: number;
  lastUsedAt: number;
  cooldownUntil: number;
}

export type EngineTelemetryMap = Record<string, EngineTelemetry>;

export interface HotBackupStream {
  sourceId: string;
  label: string;
  playlist: string;
  tracks: { url: string; label: string }[];
  thumbnails?: string | null;
  intro?: SkipSpan | null;
  outro?: SkipSpan | null;
  latencyMs?: number;
  variants?: Variant[];
}

const STORAGE_KEY = "otaku-auto-server-telemetry-v1";
const EWMA_ALPHA = 0.35;
const BASE_COOLDOWN_MS = 45_000;
const MAX_COOLDOWN_MS = 10 * 60_000;
export const ENGINE_TELEMETRY_STALE_MS = 24 * 60 * 60_000;
const STALE_MS = ENGINE_TELEMETRY_STALE_MS;

/** Prior quality preference before any live measurements exist on this device. */
const PRIOR_BONUS: Record<string, number> = {
  megaplay: 18,
  kuroko: 16,
  megavid: 14,
  zoko: 12,
  "megaplay-ani": 11,
  xxiku: 10,
  vidhawk: 9,
  tryembed: 8,
  vidnest: 7,
  aniembed: 6,
  babastream: 5,
  vidy: 4,
  "megavid-ani": 5,
  "zoko-ani": 4,
  "xxiku-mal": 3,
  "vidhawk-ani": 3,
  "tryembed-mal": 3,
  "vidnest-animepahe": 3,
  "megaplay-mirror": 2,
};

/** Pure update when an engine resolves and plays successfully. */
export function updateEngineStatsOnSuccess(
  prev: EngineTelemetry | undefined,
  latencyMs: number,
  now = Date.now()
): EngineTelemetry {
  const safeLatency = Number.isFinite(latencyMs) ? Math.max(20, Math.min(12_000, Math.round(latencyMs))) : 700;
  const ewmaMs =
    prev && prev.successes > 0
      ? Math.round(prev.ewmaMs * (1 - EWMA_ALPHA) + safeLatency * EWMA_ALPHA)
      : safeLatency;
  return {
    ewmaMs,
    successes: (prev?.successes ?? 0) + 1,
    failures: prev?.failures ?? 0,
    consecutiveFailures: 0,
    lastUsedAt: now,
    cooldownUntil: 0,
  };
}

/** Pure update when an engine fails or stalls during playback. */
export function updateEngineStatsOnFailure(
  prev: EngineTelemetry | undefined,
  now = Date.now()
): EngineTelemetry {
  const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
  // Exponential backoff: 45s -> 90s -> 180s -> 360s -> max 10m
  const cooldownMs =
    consecutiveFailures >= 2
      ? Math.min(MAX_COOLDOWN_MS, BASE_COOLDOWN_MS * Math.pow(2, consecutiveFailures - 2))
      : 0;
  return {
    ewmaMs: prev?.ewmaMs ?? 1_600,
    successes: prev?.successes ?? 0,
    failures: (prev?.failures ?? 0) + 1,
    consecutiveFailures,
    lastUsedAt: now,
    cooldownUntil: cooldownMs > 0 ? now + cooldownMs : prev?.cooldownUntil ?? 0,
  };
}

export function isEngineCoolingDown(stats: EngineTelemetry | undefined, now = Date.now()): boolean {
  if (!stats || stats.cooldownUntil <= 0) return false;
  return stats.cooldownUntil > now;
}

/**
 * Compute a higher-is-better health & speed score for an engine.
 * Combines Laplace-smoothed reliability (0..100), speed reward (0..55),
 * prior track record (0..18), and a heavy penalty when cooling down.
 */
export function scoreEngine(
  id: string,
  stats: EngineTelemetry | undefined,
  now = Date.now()
): number {
  const prior = PRIOR_BONUS[id] ?? 0;
  if (!stats || now - stats.lastUsedAt > STALE_MS) {
    // Untested or stale engine gets a neutral-positive baseline so it stays discoverable
    return 75 + prior;
  }

  // Laplace-smoothed reliability so 1/1 doesn't obliterate 9/10
  const reliability = (stats.successes + 2) / (stats.successes + stats.failures + 3);
  const reliabilityScore = reliability * 100;

  // Latency reward: 100ms -> ~52 pts, 500ms -> ~38 pts, 2500ms -> ~14 pts, 6000ms -> ~6 pts
  const latencyScore = 55 / (1 + stats.ewmaMs / 1_100);

  const streakPenalty = stats.consecutiveFailures * 18;
  const cooldownPenalty = isEngineCoolingDown(stats, now) ? 250 : 0;

  return Math.round((reliabilityScore + latencyScore + prior - streakPenalty - cooldownPenalty) * 10) / 10;
}

/**
 * Rank candidate engine IDs in optimal race order.
 * Respects user-pinned engine first, filters exclusions, then sorts by EWMA health score.
 */
export function rankEngines(
  engineIds: string[],
  telemetry: EngineTelemetryMap,
  options: { preferredId?: string | null; excludeIds?: string[]; now?: number } = {}
): string[] {
  const excluded = new Set(options.excludeIds ?? []);
  const now = options.now ?? Date.now();
  const filtered = engineIds.filter((id) => !excluded.has(id));

  return [...filtered].sort((a, b) => {
    if (options.preferredId) {
      if (a === options.preferredId && b !== options.preferredId) return -1;
      if (b === options.preferredId && a !== options.preferredId) return 1;
    }
    const diff = scoreEngine(b, telemetry[b], now) - scoreEngine(a, telemetry[a], now);
    if (diff !== 0) return diff;
    return engineIds.indexOf(a) - engineIds.indexOf(b);
  });
}

/**
 * Extract the canonical provider family name from a source/engine ID so Wave 1
 * racing covers distinct upstream families instead of redundant mirrors
 * (e.g. `megaplay`, `megaplay-ani`, `megaplay-mirror` all map to `megaplay`).
 */
export function extractProviderFamily(sourceId: string): string {
  const clean = sourceId.trim().toLowerCase();
  if (!clean) return "unknown";
  const sep = clean.search(/[-:_/]/);
  return sep > 0 ? clean.slice(0, sep) : clean;
}

/**
 * Partition ranked candidates into a family-diverse Wave 1 (up to `maxWave1`
 * distinct provider families before filling any remaining slots) and Wave 2.
 */
export function selectFamilyDiverseWave1<T extends { id: string }>(
  candidates: readonly T[],
  maxWave1 = 5
): { wave1: T[]; wave2: T[] } {
  const limit = Math.max(1, maxWave1);
  if (candidates.length <= limit) {
    return { wave1: [...candidates], wave2: [] };
  }

  const wave1: T[] = [];
  const overflow: T[] = [];
  const seenFamilies = new Set<string>();

  for (let i = 0; i < candidates.length; i += 1) {
    const item = candidates[i];
    const family = extractProviderFamily(item.id);
    if (wave1.length < limit && !seenFamilies.has(family)) {
      seenFamilies.add(family);
      wave1.push(item);
    } else {
      overflow.push(item);
    }
  }

  // If fewer than `limit` distinct families exist, backfill Wave 1 from top-ranked overflow
  while (wave1.length < limit && overflow.length > 0) {
    const next = overflow.shift();
    if (next) wave1.push(next);
  }

  return { wave1, wave2: overflow };
}

/**
 * Select the fastest verified hot-standby backup that hasn't already failed.
 */
export function pickHotBackup(
  backups: readonly HotBackupStream[] | undefined,
  excludeIds: readonly string[] = []
): HotBackupStream | null {
  if (!backups || !backups.length) return null;
  const excluded = new Set(excludeIds);
  const available = backups.filter((b) => Boolean(b.playlist) && !excluded.has(b.sourceId));
  if (!available.length) return null;
  return [...available].sort((a, b) => (a.latencyMs ?? 9_999) - (b.latencyMs ?? 9_999))[0] ?? null;
}

/**
 * Validate whether an upstream playlist pre-flight response actually looks
 * like a playable HLS manifest or direct video stream (rejecting 403/404/500/HTML).
 */
export function isPlayableManifestProbe(
  status: number,
  contentType: string,
  bodySnippet: string
): boolean {
  if (status < 200 || status >= 400) return false;
  // Redirects (3xx) are checked separately by caller; reject HTML error/challenge pages
  const ct = contentType.toLowerCase();
  const trimmed = bodySnippet.trimStart();
  if (ct.includes("text/html") || /^<!doctype html|^<html/i.test(trimmed)) return false;
  if (trimmed.startsWith("#EXTM3U")) return true;
  if (ct.includes("mpegurl") || ct.includes("video/") || ct.includes("application/octet-stream")) {
    return true;
  }
  return false;
}

/* ── Browser-side persistent telemetry store ───────────────────────────────── */

let memoryCache: EngineTelemetryMap | null = null;
const telemetryListeners = new Set<() => void>();

export function subscribeEngineTelemetry(listener: () => void): () => void {
  telemetryListeners.add(listener);
  return () => {
    telemetryListeners.delete(listener);
  };
}

function notifyEngineTelemetry(): void {
  for (const listener of telemetryListeners) {
    try {
      listener();
    } catch {
      /* ignore listener errors */
    }
  }
}

export function readEngineTelemetry(): EngineTelemetryMap {
  if (memoryCache) return memoryCache;
  try {
    if (typeof localStorage === "undefined") {
      memoryCache = {};
      return memoryCache;
    }
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      memoryCache = {};
      return memoryCache;
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      memoryCache = {};
      return memoryCache;
    }
    memoryCache = parsed as EngineTelemetryMap;
    return memoryCache;
  } catch {
    memoryCache = {};
    return memoryCache;
  }
}

function writeEngineTelemetry(map: EngineTelemetryMap): void {
  memoryCache = map;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
    }
  } catch {
    /* ignore quota errors */
  }
  notifyEngineTelemetry();
}

export function recordAutoServerSuccess(sourceId: string, latencyMs: number, now = Date.now()): void {
  const map = { ...readEngineTelemetry() };
  map[sourceId] = updateEngineStatsOnSuccess(map[sourceId], latencyMs, now);
  writeEngineTelemetry(map);
}

export function recordAutoServerFailure(sourceId: string, now = Date.now()): void {
  const map = { ...readEngineTelemetry() };
  map[sourceId] = updateEngineStatsOnFailure(map[sourceId], now);
  writeEngineTelemetry(map);
}

export function resetAutoServerTelemetry(): void {
  memoryCache = {};
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(STORAGE_KEY);
    }
  } catch {
    /* ignore */
  }
  notifyEngineTelemetry();
}
