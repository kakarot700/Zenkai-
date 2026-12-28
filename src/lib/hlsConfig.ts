// ─────────────────────────────────────────────────────────────
//  Mobile-aware HLS.js buffer & quality configuration.
//
//  Pure helpers with zero React / DOM coupling so unit tests can verify
//  Capacitor Android, mobile web, and desktop profiles deterministically.
// ─────────────────────────────────────────────────────────────

import type { HlsConfig } from "hls.js";
import { detectPlatform, isCapacitorAndroid, type RuntimeWindowLike } from "./pwa.js";
import { getLocalMediaProxyConfig, type ApiOriginWindowLike } from "./apiOrigin.js";
import { hostNeedsRelay } from "./directStream.js";
import type { QualityCap } from "./playerSettings.js";
import { deviceJSONStorage } from "./deviceStorage.js";

const EWMA_BANDWIDTH_STORAGE_KEY = "zenkai-hls-ewma-bps-v1";
const EWMA_BANDWIDTH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const EWMA_MIN_BPS = 250_000;
const EWMA_MAX_BPS = 50_000_000;

interface PersistedEwmaRecord {
  bps: number;
  at: number;
}

const ewmaStorage = deviceJSONStorage<PersistedEwmaRecord>();

/**
 * Reads the persisted HLS EWMA bandwidth estimate (in bits/sec) so segment 0
 * selects the right quality rendition immediately instead of starting at lowest.
 */
export function readPersistedEwmaBandwidth(now = Date.now()): number | undefined {
  try {
    const raw = ewmaStorage?.getItem(EWMA_BANDWIDTH_STORAGE_KEY);
    if (!raw || typeof raw !== "object") return undefined;
    const state = (raw as { state?: PersistedEwmaRecord }).state ?? (raw as unknown as PersistedEwmaRecord);
    if (!state || typeof state.bps !== "number" || !Number.isFinite(state.bps)) return undefined;
    if (typeof state.at === "number" && Number.isFinite(state.at) && now - state.at > EWMA_BANDWIDTH_TTL_MS) {
      return undefined;
    }
    if (state.bps <= 0) return undefined;
    return Math.round(Math.max(EWMA_MIN_BPS, Math.min(EWMA_MAX_BPS, state.bps)));
  } catch {
    return undefined;
  }
}

/**
 * Persists a measured HLS EWMA bandwidth estimate (bits/sec) via `deviceJSONStorage()`.
 */
export function writePersistedEwmaBandwidth(bps: number, now = Date.now()): void {
  if (typeof bps !== "number" || !Number.isFinite(bps) || bps <= 0) return;
  const clamped = Math.round(Math.max(EWMA_MIN_BPS, Math.min(EWMA_MAX_BPS, bps)));
  try {
    ewmaStorage?.setItem(EWMA_BANDWIDTH_STORAGE_KEY, {
      state: { bps: clamped, at: now },
      version: 1,
    });
  } catch {
    // Non-fatal storage error
  }
}

export interface HlsRuntimeWindowLike extends ApiOriginWindowLike {
  innerWidth?: number;
  navigator?: RuntimeWindowLike["navigator"] & {
    deviceMemory?: number;
  };
}

export interface HlsConfigOptions {
  win?: HlsRuntimeWindowLike | null;
  startRelayed: boolean;
  /** True when Capacitor Android's local 127.0.0.1 proxy is handling relay traffic (zero cloud egress). */
  usingLocalProxy?: boolean;
  /** Optional adaptive device governor level for thermal/battery/memory pressure. */
  governorLevel?: "unrestricted" | "conserve" | "strict" | "critical";
  /** Optional ABR max height cap from deviceGovernor (e.g. 720, 480, 360). */
  governorMaxHeight?: number | null;
  /** Optional persisted EWMA bandwidth estimate (bits/sec) for segment-0 rendition selection. */
  abrEwmaDefaultEstimate?: number;
  /** Optional known/cached media duration in seconds (enables long-form movie tuning when > 45 min). */
  expectedDurationSec?: number | null;
  /** Optional known segment count (enables long-form movie tuning when >= 1,500 segments). */
  expectedSegmentCount?: number | null;
}

export interface QualityLevelLike {
  index: number;
  height: number;
}

export const MOBILE_VIEWPORT_MAX_WIDTH = 768;
export const LOW_MEMORY_GB_THRESHOLD = 2;
export const LOW_MEMORY_AUTO_MAX_HEIGHT = 720;
export const LONG_FORM_DURATION_THRESHOLD_SEC = 45 * 60;
export const LONG_FORM_SEGMENT_THRESHOLD = 1_500;

export interface LongFormHlsTuning {
  isLongForm: boolean;
  maxBufferLength: number;
  maxMaxBufferLength: number;
  backBufferLength: number;
  maxBufferSize: number;
  manifestLoadingTimeOut: number;
  levelLoadingTimeOut: number;
  fragLoadingTimeOut: number;
  fragLoadingMaxRetry: number;
}

/**
 * Computes safe HLS buffer & timeout overrides for long-form movies
 * (`duration > 45 min` or `>= 1,500` segments) so 2–3 hour streams never suffer
 * mobile RAM eviction thrashing or large-playlist/keyframe timeouts.
 * Returns `null` for standard TV episodes (<= 45 min and < 1,500 segments).
 */
export function resolveLongFormHlsTuning(input: {
  durationSec?: number | null;
  segmentCount?: number | null;
  isMobile: boolean;
  isNativeAndroid: boolean;
  isLowMemory: boolean;
}): LongFormHlsTuning | null {
  const isLongByDuration =
    typeof input.durationSec === "number" &&
    Number.isFinite(input.durationSec) &&
    input.durationSec > LONG_FORM_DURATION_THRESHOLD_SEC;
  const isLongBySegments =
    typeof input.segmentCount === "number" &&
    Number.isFinite(input.segmentCount) &&
    input.segmentCount >= LONG_FORM_SEGMENT_THRESHOLD;

  if (!isLongByDuration && !isLongBySegments) {
    return null;
  }

  if (input.isLowMemory) {
    return {
      isLongForm: true,
      maxBufferLength: 10,
      maxMaxBufferLength: 18,
      backBufferLength: 6,
      maxBufferSize: 10 * 1000 * 1000,
      manifestLoadingTimeOut: 14_000,
      levelLoadingTimeOut: 16_000,
      fragLoadingTimeOut: 22_000,
      fragLoadingMaxRetry: 5,
    };
  }

  if (input.isNativeAndroid) {
    return {
      isLongForm: true,
      maxBufferLength: 15,
      maxMaxBufferLength: 24,
      backBufferLength: 8,
      maxBufferSize: 14 * 1000 * 1000,
      manifestLoadingTimeOut: 14_000,
      levelLoadingTimeOut: 16_000,
      fragLoadingTimeOut: 22_000,
      fragLoadingMaxRetry: 5,
    };
  }

  if (input.isMobile) {
    return {
      isLongForm: true,
      maxBufferLength: 18,
      maxMaxBufferLength: 28,
      backBufferLength: 8,
      maxBufferSize: 18 * 1000 * 1000,
      manifestLoadingTimeOut: 14_000,
      levelLoadingTimeOut: 16_000,
      fragLoadingTimeOut: 22_000,
      fragLoadingMaxRetry: 5,
    };
  }

  return {
    isLongForm: true,
    maxBufferLength: 30,
    maxMaxBufferLength: 60,
    backBufferLength: 20,
    maxBufferSize: 50 * 1000 * 1000,
    manifestLoadingTimeOut: 12_000,
    levelLoadingTimeOut: 14_000,
    fragLoadingTimeOut: 18_000,
    fragLoadingMaxRetry: 5,
  };
}

/** Desktop defaults — preserved so high-bandwidth desktop viewers never see extra rebuffering. */
export const DESKTOP_HLS_BUFFER_PROFILE = {
  capLevelToPlayerSize: false,
  maxBufferLength: 35,
  maxMaxBufferLength: 75,
  backBufferLength: 30,
  maxBufferSize: 60 * 1000 * 1000,
} as const;

/** Bounded mobile browser profile — cuts MSE retention while keeping playback smooth. */
export const MOBILE_HLS_BUFFER_PROFILE = {
  capLevelToPlayerSize: false,
  maxBufferLength: 20,
  maxMaxBufferLength: 30,
  backBufferLength: 12,
  maxBufferSize: 20 * 1000 * 1000,
} as const;

/** Tighter profile for Capacitor Android WebViews (Android 7.0+ memory ceilings). */
export const ANDROID_WEBVIEW_HLS_BUFFER_PROFILE = {
  capLevelToPlayerSize: false,
  maxBufferLength: 15,
  maxMaxBufferLength: 25,
  backBufferLength: 10,
  maxBufferSize: 16 * 1000 * 1000,
} as const;

/** Tightest profile for 2 GB RAM devices (deviceMemory <= 2) to prevent OOM & MSE stalls. */
export const LOW_MEMORY_HLS_BUFFER_PROFILE = {
  capLevelToPlayerSize: true,
  maxBufferLength: 10,
  maxMaxBufferLength: 18,
  backBufferLength: 6,
  maxBufferSize: 10 * 1000 * 1000,
} as const;

/**
 * Leaner buffer caps when streaming through a remote web `/api/media` relay
 * (not direct playback and not Capacitor Android's local 127.0.0.1 proxy).
 * Minimizes discarded relayed segments on seeks and early abandons.
 */
export const REMOTE_RELAY_HLS_BUFFER_CAPS = {
  maxBufferLength: 20,
  maxMaxBufferLength: 30,
  backBufferLength: 12,
  maxBufferSize: 25 * 1000 * 1000,
} as const;

const LOCAL_OR_BLOB_URL_RE = /^(?:blob:|https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/)/i;

/**
 * True when playback should prefer the relay up front.
 * On web, `stream.method === "api"` does NOT force relay; only Capacitor
 * Android (`androidShield`) or hosts already known to require relay
 * (`hostNeedsRelay`) force relay up front.
 */
export function shouldPreferPlaybackRelay(input: {
  androidShield: boolean;
  playlist?: string | null;
}): boolean {
  if (input.androidShield) return true;
  return Boolean(input.playlist && hostNeedsRelay(input.playlist));
}

/**
 * True when relay traffic is going over a remote web relay (e.g. Vercel
 * `/api/media`) rather than direct CDN playback or Capacitor Android's local
 * `127.0.0.1` `LocalMediaProxyServer`.
 */
export function isRemoteWebRelay(input: {
  throughRelay: boolean;
  win?: HlsRuntimeWindowLike | null;
  usingLocalProxy?: boolean;
}): boolean {
  if (!input.throughRelay) return false;
  const localProxy = input.usingLocalProxy ?? getLocalMediaProxyConfig(input.win) !== null;
  return !localProxy;
}

/**
 * True when speculative next-episode pre-warming (dual-<video> standby HLS or
 * OPFS segment pre-caching) should be skipped because the next episode would
 * be fetched through a remote web relay.
 * Keeps speculative pre-warm enabled for direct web playback and for Capacitor
 * Android's local `127.0.0.1` proxy.
 */
export function shouldSkipRemoteRelayPrewarm(input: {
  url: string;
  preferRelay?: boolean;
  win?: HlsRuntimeWindowLike | null;
  usingLocalProxy?: boolean;
}): boolean {
  if (!input.url || LOCAL_OR_BLOB_URL_RE.test(input.url)) return false;
  const localProxy = input.usingLocalProxy ?? getLocalMediaProxyConfig(input.win) !== null;
  if (localProxy) return false;
  const nativeAndroid = isCapacitorAndroid(input.win);
  const wouldRelay = Boolean(input.preferRelay || nativeAndroid || hostNeedsRelay(input.url));
  return wouldRelay;
}

/**
 * Detect constrained-RAM devices (<= 2 GB reported via navigator.deviceMemory).
 * Devices reporting > 2 GB or not exposing deviceMemory return false so 8 GB+
 * flagships and desktops keep full buffer headroom and auto resolution.
 */
export function isLowMemoryDevice(win?: HlsRuntimeWindowLike | null): boolean {
  const mem = win?.navigator?.deviceMemory;
  return typeof mem === "number" && Number.isFinite(mem) && mem > 0 && mem <= LOW_MEMORY_GB_THRESHOLD;
}

/**
 * Maximum auto ABR resolution height for the current runtime environment.
 * Returns 720 on constrained 2 GB RAM devices and null (uncapped) on 4 GB+/8 GB+ devices.
 */
export function resolveAutoMaxQualityHeight(
  win?: HlsRuntimeWindowLike | null,
  governorMaxHeight?: number | null
): number | null {
  const memCap = isLowMemoryDevice(win) ? LOW_MEMORY_AUTO_MAX_HEIGHT : null;
  const govCap =
    typeof governorMaxHeight === "number" && Number.isFinite(governorMaxHeight) && governorMaxHeight > 0
      ? governorMaxHeight
      : null;
  if (memCap !== null && govCap !== null) return Math.min(memCap, govCap);
  return govCap ?? memCap;
}

/**
 * Detect mobile browsers and narrow mobile viewports so HLS.js caps
 * resolution to the player size and bounds MSE buffer memory.
 */
export function isMobileViewport(win?: HlsRuntimeWindowLike | null): boolean {
  if (!win) return false;
  if (isCapacitorAndroid(win)) return true;

  const platform = detectPlatform(
    win.navigator?.userAgent ?? "",
    win.navigator?.maxTouchPoints ?? 0
  );
  if (platform !== "desktop") return true;

  if (typeof win.innerWidth === "number" && win.innerWidth > 0 && win.innerWidth <= MOBILE_VIEWPORT_MAX_WIDTH) {
    return true;
  }

  try {
    if (win.matchMedia?.(`(max-width: ${MOBILE_VIEWPORT_MAX_WIDTH}px)`).matches) {
      return true;
    }
  } catch {
    // matchMedia unavailable in non-browser runtimes
  }

  return false;
}

/**
 * Build the HLS.js configuration for the current runtime environment.
 * Preserves existing desktop defaults while bounding buffer duration, byte
 * size, and viewport resolution on mobile web, Capacitor Android WebViews,
 * and 2 GB RAM (`deviceMemory <= 2`) devices.
 */
export function buildHlsConfig({
  win,
  startRelayed,
  usingLocalProxy,
  governorLevel,
  abrEwmaDefaultEstimate,
  expectedDurationSec,
  expectedSegmentCount,
}: HlsConfigOptions): Partial<HlsConfig> {
  const nativeAndroid = isCapacitorAndroid(win);
  const remoteRelay = isRemoteWebRelay({
    throughRelay: startRelayed,
    win,
    usingLocalProxy,
  });
  const lowMemory =
    isLowMemoryDevice(win) || governorLevel === "strict" || governorLevel === "critical";
  const mobile = nativeAndroid || isMobileViewport(win) || governorLevel === "conserve";
  const profile = lowMemory
    ? LOW_MEMORY_HLS_BUFFER_PROFILE
    : nativeAndroid
      ? ANDROID_WEBVIEW_HLS_BUFFER_PROFILE
      : mobile
        ? MOBILE_HLS_BUFFER_PROFILE
        : DESKTOP_HLS_BUFFER_PROFILE;

  const longForm = resolveLongFormHlsTuning({
    durationSec: expectedDurationSec,
    segmentCount: expectedSegmentCount,
    isMobile: mobile,
    isNativeAndroid: nativeAndroid,
    isLowMemory: lowMemory,
  });

  const baseMaxBufferLength = longForm ? longForm.maxBufferLength : profile.maxBufferLength;
  const baseMaxMaxBufferLength = longForm ? longForm.maxMaxBufferLength : profile.maxMaxBufferLength;
  const baseBackBufferLength = longForm ? longForm.backBufferLength : profile.backBufferLength;
  const baseMaxBufferSize = longForm ? longForm.maxBufferSize : profile.maxBufferSize;

  const maxBufferLength = remoteRelay
    ? Math.min(baseMaxBufferLength, REMOTE_RELAY_HLS_BUFFER_CAPS.maxBufferLength)
    : baseMaxBufferLength;
  const maxMaxBufferLength = remoteRelay
    ? Math.min(baseMaxMaxBufferLength, REMOTE_RELAY_HLS_BUFFER_CAPS.maxMaxBufferLength)
    : baseMaxMaxBufferLength;
  const backBufferLength = remoteRelay
    ? Math.min(baseBackBufferLength, REMOTE_RELAY_HLS_BUFFER_CAPS.backBufferLength)
    : baseBackBufferLength;
  const maxBufferSize = remoteRelay
    ? Math.min(baseMaxBufferSize, REMOTE_RELAY_HLS_BUFFER_CAPS.maxBufferSize)
    : baseMaxBufferSize;

  const ewmaEstimate =
    typeof abrEwmaDefaultEstimate === "number" &&
    Number.isFinite(abrEwmaDefaultEstimate) &&
    abrEwmaDefaultEstimate > 0
      ? Math.round(Math.max(EWMA_MIN_BPS, Math.min(EWMA_MAX_BPS, abrEwmaDefaultEstimate)))
      : readPersistedEwmaBandwidth();

  return {
    // Android WebView OEM builds frequently stall or fail on blob: workers.
    enableWorker: !nativeAndroid,
    startFragPrefetch: !lowMemory,
    startLevel: -1,
    ...(ewmaEstimate !== undefined ? { abrEwmaDefaultEstimate: ewmaEstimate } : {}),
    capLevelToPlayerSize: profile.capLevelToPlayerSize,
    maxBufferLength,
    maxMaxBufferLength,
    backBufferLength,
    maxBufferSize,
    maxBufferHole: 0.5,
    manifestLoadingTimeOut: longForm
      ? longForm.manifestLoadingTimeOut
      : nativeAndroid
        ? 11_000
        : 8_000,
    manifestLoadingMaxRetry: startRelayed ? 3 : 1,
    manifestLoadingRetryDelay: 250,
    levelLoadingTimeOut: longForm
      ? longForm.levelLoadingTimeOut
      : nativeAndroid
        ? 11_000
        : 8_000,
    levelLoadingMaxRetry: 3,
    levelLoadingRetryDelay: 250,
    fragLoadingTimeOut: longForm
      ? longForm.fragLoadingTimeOut
      : nativeAndroid
        ? 16_000
        : 12_000,
    fragLoadingMaxRetry: longForm ? longForm.fragLoadingMaxRetry : 4,
    fragLoadingRetryDelay: 300,
    nudgeMaxRetry: 10,
    nudgeOffset: 0.1,
    highBufferWatchdogPeriod: 1,
  };
}

/**
 * Compute `hls.autoLevelCapping` for Auto ABR mode.
 * On `deviceMemory <= 2` devices, caps automatic ABR to the highest level at or
 * below 720p (or lowest available level) to avoid OOM/decode stalls.
 * Returns `-1` (uncapped) for 4 GB+ / 8 GB+ devices.
 */
export function resolveAutoLevelCapping<T extends QualityLevelLike>(
  sortedLevelsDesc: readonly T[],
  win?: HlsRuntimeWindowLike | null,
  governorMaxHeight?: number | null
): number {
  const maxHeight = resolveAutoMaxQualityHeight(win, governorMaxHeight);
  if (maxHeight === null || !sortedLevelsDesc.length) return -1;
  const capped =
    sortedLevelsDesc.find((level) => level.height <= maxHeight) ??
    sortedLevelsDesc[sortedLevelsDesc.length - 1];
  return capped ? capped.index : -1;
}

/**
 * Pick the best matching HLS level for a saved `preferredQuality` cap
 * (exact match first, then highest level at or below the cap, else lowest).
 * Returns `null` when set to `"auto"` or when no levels are available.
 */
export function resolvePreferredQualityLevel<T extends QualityLevelLike>(
  sortedLevelsDesc: readonly T[],
  preferredQuality: QualityCap
): T | null {
  if (preferredQuality === "auto" || !sortedLevelsDesc.length) return null;
  return (
    sortedLevelsDesc.find((level) => level.height === preferredQuality) ??
    sortedLevelsDesc.find((level) => level.height <= preferredQuality) ??
    sortedLevelsDesc[sortedLevelsDesc.length - 1] ??
    null
  );
}
