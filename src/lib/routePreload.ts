// ─────────────────────────────────────────────────────────────
//  Idempotent, bounded speculative route chunk pre-warmers.
//
//  Used by AnimeCard pointer/touch intent preloading so clicking
//  a show card opens AnimeDetail or WatchAnime with zero chunk wait.
// ─────────────────────────────────────────────────────────────

import { readNetworkHint } from "./network";
import { preloadHlsEngine } from "./hlsPreload";

let watchPreloaded = false;
let nativePlayerPreloaded = false;
let detailPreloaded = false;
let lastIntentWarmAt = 0;
const warmedShowIds = new Set<string>();
const MAX_WARMED_SHOWS = 40;
const INTENT_THROTTLE_MS = 180;

export function preloadWatchAnimeRoute(): void {
  if (watchPreloaded) return;
  if (readNetworkHint().saveData) return;
  watchPreloaded = true;
  void import("@/pages/WatchAnime").catch(() => {
    watchPreloaded = false;
  });
}

export function preloadNativePlayerChunk(): void {
  if (nativePlayerPreloaded) return;
  if (readNetworkHint().saveData) return;
  nativePlayerPreloaded = true;
  void import("@/components/NativePlayer").catch(() => {
    nativePlayerPreloaded = false;
  });
}

/**
 * 1-hop speculative watch boot: warms WatchAnime, NativePlayer, and hls.js
 * chunks in parallel on pointer/touch/focus intent (respecting saveData & offline).
 */
export function preloadWatchBundle(): void {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  if (readNetworkHint().saveData) return;
  preloadWatchAnimeRoute();
  preloadNativePlayerChunk();
  void preloadHlsEngine().catch(() => undefined);
}

export function preloadAnimeDetailRoute(): void {
  if (detailPreloaded) return;
  if (readNetworkHint().saveData) return;
  detailPreloaded = true;
  void import("@/pages/AnimeDetail").catch(() => {
    detailPreloaded = false;
  });
}

/**
 * Bounded intent gate so rapid scrolling on touch screens never spams
 * speculative preloads. Returns `true` when the caller should proceed.
 */
export function claimSpeculativeWarmSlot(showId: string, now = Date.now()): boolean {
  if (!showId) return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
  if (readNetworkHint().saveData) return false;
  if (warmedShowIds.has(showId)) return false;
  if (now - lastIntentWarmAt < INTENT_THROTTLE_MS) return false;

  lastIntentWarmAt = now;
  if (warmedShowIds.size >= MAX_WARMED_SHOWS) {
    const oldest = warmedShowIds.values().next().value;
    if (oldest) warmedShowIds.delete(oldest);
  }
  warmedShowIds.add(showId);
  return true;
}

export function resetSpeculativeWarmStateForTest(): void {
  watchPreloaded = false;
  nativePlayerPreloaded = false;
  detailPreloaded = false;
  lastIntentWarmAt = 0;
  warmedShowIds.clear();
}
