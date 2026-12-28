// ─────────────────────────────────────────────────────────────
//  Saving an episode to the device, from the player's own stream.
//
//  No download site is involved: the player publishes its HLS playlist
//  with CORS open (see megaplay.ts), and the segments are ordinary files.
//  We fetch the ones we need, restate them as MP4, and hand the result
//  back as files the caller saves from a tap.
// ─────────────────────────────────────────────────────────────

import { resolveStream } from "./megaplay.js";
import { createAbortController, type CompatAbortController } from "./browserCompat.js";
import {
  isMaster,
  parseMaster,
  parseMedia,
  pickVariant,
  sequenceIv,
  sliceSegments,
  totalDuration,
  variantAtHeight,
  type Segment,
  type Variant,
} from "./hls.js";
import {
  clearMasterManifestCache,
  getCachedMasterManifest,
  setCachedMasterManifest,
  variantsToDownloadQualities,
} from "./hlsManifestCache.js";
import { shiftVtt } from "./subtitles.js";
import { createFastMp4Sink, tsToMp4, type Mp4Sink } from "./remux.js";
import { fmp4FragmentsToProgressiveMp4, StreamingMp4Builder } from "./progressive.js";
import { retryDelay } from "./network.js";
import { getP2ConcurrencyCap } from "./networkPriority.js";
import { AIMDDownloadScheduler } from "./downloadSpeed.js";
import { BoundedTtlCache } from "./boundedCache.js";
import {
  createBestDiskSink,
  createOpfsSegmentCache,
  makeOpfsTempKey,
  readOpfsFile,
  supportsOpfs,
  type DiskSink,
  type DiskSinkResult,
  type DiskSinkTier,
  type HlsSegmentCache,
} from "./diskSink.js";
import {
  alignHlsSegmentIndex,
  countBits,
  createBitmap,
  hasBit,
  markBit,
  type DownloadCheckpoint,
} from "./downloadCheckpoint.js";
import { downloadProgressiveRange, fetchWithRangeResume, RANGE_RESUME_SLICE_BYTES } from "./rangeDownloader.js";
import {
  extractHttpStatus,
  extractRetryAfterMs,
  HttpStatusError,
  parseRetryAfterHeaderMs,
} from "./transport.js";
import { apiUrl, isCrossOriginApi } from "./apiOrigin.js";

export type EpisodeStage = "resolving" | "preparing" | "downloading" | "paused" | "saving";

/** Injectable connectivity monitor for offline auto-pause & auto-resume. */
export interface OfflineMonitor {
  isOnline: () => boolean;
  subscribe: (onOnline: () => void, onOffline: () => void) => () => void;
}

function createBrowserOfflineMonitor(): OfflineMonitor {
  return {
    isOnline: () => (typeof navigator === "undefined" ? true : navigator.onLine !== false),
    subscribe: (onOnline, onOffline) => {
      if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
        return () => undefined;
      }
      window.addEventListener("online", onOnline);
      window.addEventListener("offline", onOffline);
      return () => {
        window.removeEventListener("online", onOnline);
        window.removeEventListener("offline", onOffline);
      };
    },
  };
}

/** Short TTL (90s) for probed media playlists so `saveEpisode` skips redundant fetches. */
export const PLAYLIST_CACHE_TTL_MS = 90_000;

interface CachedMediaPlaylist {
  url: string;
  text: string;
}

const mediaPlaylistCache = new BoundedTtlCache<string, CachedMediaPlaylist>(24, PLAYLIST_CACHE_TTL_MS);
const probeResultCache = new BoundedTtlCache<string, EpisodeProbe>(16, PLAYLIST_CACHE_TTL_MS);
const inflightProbes = new Map<string, Promise<EpisodeProbe>>();

/** Clears cached probed playlists and probe results (used by tests or forced refreshes). */
export function clearPlaylistCache(): void {
  mediaPlaylistCache.clear();
  probeResultCache.clear();
  inflightProbes.clear();
  clearMasterManifestCache();
}

/** Reads a cached media playlist entry if present and unexpired. */
export function getCachedPlaylist(url: string, now = Date.now()): CachedMediaPlaylist | undefined {
  return mediaPlaylistCache.get(url, now);
}

/** How far along the download is, beyond the percentage. */
export interface EpisodeProgressInfo {
  /** segments fetched so far */
  done: number;
  /** segments in the window */
  total: number;
  /** bytes received so far */
  bytes: number;
}

export interface TimeRange {
  /** seconds from the start of the episode */
  start: number;
  end: number;
}

export interface QualityOption {
  /** pixels tall, or null for a rendition the master only measures in bitrate */
  height: number | null;
  label: string;
  /** the media playlist to download for this rendition */
  url: string;
  /** declared bitrate, for an honest size estimate before downloading */
  bandwidth: number;
}

/** How many segment requests may be in flight at once. */
export const SEGMENT_CONCURRENCY = 20;

/** How far the pool may grow when the measurement says more parallelism pays. */
export const SEGMENT_CEILING = 48;

/** One flaky request should cost one segment, not the whole episode. */
export const SEGMENT_ATTEMPTS = 3;

/** Cold-start straggler hedge delay before any segment latency samples arrive. */
export const EARLY_HEDGE_FALLBACK_MS = 2_400;

/** Minimum hedge delay while latency history is still warming up (< 4 samples). */
export const EARLY_HEDGE_MIN_MS = 1_600;

/**
 * Pure adaptive delay before firing a hedged backup request for a slow straggler
 * segment. Tightens in the final 20% of segments so the classic "stuck at 95%"
 * tail stall disappears.
 */
export function computeHedgeDelayMs(medianMs: number, remainingRatio: number): number {
  const base = Number.isFinite(medianMs) && medianMs > 0 ? medianMs : 750;
  const multiplier = remainingRatio <= 0.2 ? 1.65 : 2.25;
  return Math.round(Math.max(1_200, Math.min(4_800, base * multiplier)));
}

/**
 * Compute straggler hedge delay across the full download lifecycle, including
 * early segments before 4 latency samples are available:
 * - 0 samples: bounded cold-start fallback (2.4s mid / 1.8s tail) so stalled
 *   wave-1 segments are rescued quickly instead of crawling for 15-30s.
 * - 1..3 samples: uses the live early median with a 1.6s floor so one fast
 *   small segment does not cause premature duplicate requests.
 * - >= 4 samples: full rolling-median `computeHedgeDelayMs`.
 */
export function computeAdaptiveHedgeDelayMs(
  samples: readonly number[],
  remainingRatio: number
): number {
  if (samples.length === 0) {
    return remainingRatio <= 0.2 ? 1_800 : EARLY_HEDGE_FALLBACK_MS;
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  const delay = computeHedgeDelayMs(median, remainingRatio);
  return samples.length < 4 ? Math.max(EARLY_HEDGE_MIN_MS, delay) : delay;
}

/** Decide whether a segment in flight has exceeded its straggler hedge budget. */
export function shouldHedgeSegment(
  elapsedMs: number,
  medianMs: number,
  remainingRatio: number
): boolean {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return false;
  return elapsedMs >= computeHedgeDelayMs(medianMs, remainingRatio);
}

export interface EpisodeSaveOptions {
  embedUrl: string;
  /** file name without extension; the container is decided after remuxing */
  basename: string;
  /** cap the rendition so a phone download stays reasonable */
  maxHeight?: number;
  /** save exactly this rendition, as picked in the sheet */
  height?: number | null;
  /**
   * A media playlist already resolved by the sheet's probe. Skips the player
   * round trips (embed page, source payload, master) at the start of a save.
   */
  mediaUrl?: string | null;
  /**
   * An already-resolved master playlist URL (e.g. from the active player or
   * `/api/source`), skipping embed page extraction even before media probe finishes.
   */
  directPlaylist?: string | null;
  /** segment requests in flight at once; the network is the slow part */
  concurrency?: number;
  /** floor so momentary jitter never crushes speed down to 2 workers */
  minConcurrency?: number;
  /** the most the pool may grow to on a connection that rewards it */
  maxConcurrency?: number;
  /** how many workers AIMD adds per healthy throughput window (default 2) */
  concurrencyStep?: number;
  /** AIMD throughput window duration in ms (shorter = faster Turbo ramp-up) */
  rampWindowMs?: number;
  /** AIMD minimum segment completions per window */
  rampSamples?: number;
  /** maximum concurrent in-flight straggler hedge requests (prevents duplicate storms) */
  maxConcurrentHedges?: number;
  /** let the pool follow the measured goodput; off when concurrency is pinned */
  adaptive?: boolean;
  /** refuse to assemble more than this many bytes (server memory is finite) */
  maxBytes?: number;
  /** download only this window, in seconds */
  range?: TimeRange | null;
  /** subtitle file to keep next to the video */
  subtitleUrl?: string | null;
  /** key pairs for the player's own payload, when a caller has its own */
  keys?: { key: string; iv: string }[];
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  onProgress?: (
    percent: number | null,
    stage: EpisodeStage,
    info?: EpisodeProgressInfo
  ) => void;
  /** skip MP4 remuxing for instant zero-wait MPEG-TS saving */
  fastTs?: boolean;
  /** strictly require a valid playable MP4 output (never silently fall back to .ts) */
  onlyMp4?: boolean;
  /** enable hedged straggler racing for slow tail segments (default true) */
  hedgeStragglers?: boolean;
  /** optional override for hedge delay in ms (mainly for deterministic tests) */
  hedgeDelayMs?: number;
  /** notified when download pauses/resumes due to connectivity drops */
  onPauseChange?: (paused: boolean, reason?: string) => void;
  /** receives a manual resume callback while the download is running */
  onResumeReady?: (resume: (() => void) | null) => void;
  /** injectable connectivity monitor for tests */
  offlineMonitor?: OfflineMonitor;
  /** distinct consecutive segment network failures before auto-pausing (default 3) */
  consecutiveFailurePauseThreshold?: number;
  /** interval in ms between automatic reconnect checks while paused (default 4000) */
  reconnectProbeIntervalMs?: number;
  /** bounded timeout in ms for each connectivity probe before auto-resume (default 3000) */
  reconnectProbeTimeoutMs?: number;
  /** optional bounded connectivity probe run before auto-resuming from pause */
  connectivityProbe?: (signal: AbortSignal) => Promise<boolean>;
  /** injectable for tests */
  remux?: (chunks: ArrayBuffer[]) => Uint8Array | null | Promise<Uint8Array | null>;
  /** Phase 2: Optional external DiskSink (Tier 1 FSA, Tier 2 OPFS, Tier 3 SW stream, or memory) */
  diskSink?: DiskSink;
  /** Phase 2: Enable zero-RAM OPFS streaming inside the remux worker (default true when supported) */
  useOpfs?: boolean;
  /** Phase 2: Existing checkpoint to resume without restarting from segment 0 */
  checkpoint?: DownloadCheckpoint | null;
  /** Phase 2: Deterministic checkpoint ID used to key OPFS segment caching */
  checkpointId?: string;
  /** Phase 2: Optional HLS segment cache override (OPFS by default when available) */
  segmentCache?: HlsSegmentCache | null;
  /** Phase 2: Periodic checkpoint persistence callback */
  onCheckpoint?: (state: {
    mode: "hls" | "progressive";
    completedBitmap: number[];
    contiguousWritten: number;
    totalUnits: number;
    bytesWritten: number;
    elapsedSeconds: number;
    totalBytes?: number;
    chunkSize?: number;
    opfsKey?: string;
  }) => void | Promise<void>;
  /** Phase 2 Level 2: Silent token refresh on HTTP 403/410 mid-download */
  onTokenRefresh?: (ctx: {
    failedUrl: string;
    status: number;
    segmentIndex: number;
    elapsedSeconds: number;
  }) => Promise<{ playlistUrl: string; playlist: string } | null>;
  /** Phase 2 Level 3: Mid-download provider failover aligned by timestamp/segment index */
  onProviderFailover?: (ctx: {
    failedUrl: string;
    segmentIndex: number;
    elapsedSeconds: number;
    bytesWritten: number;
    reason: string;
  }) => Promise<{ playlistUrl: string; playlist: string; providerId?: string } | null>;
  /** Phase 2: Callback fired the instant segment 0 is dispatched (for latency telemetry) */
  onFirstSegmentDispatch?: (elapsedMs: number) => void;
}

export interface EpisodeFile {
  name: string;
  blob: Blob;
  /** True when already written directly to user disk (Tier 1 FSA or Tier 3 SW stream) */
  savedToDisk?: boolean;
  /** Optional cleanup hook to remove OPFS temp files once saved or discarded */
  cleanup?: () => Promise<void>;
}

export interface EpisodeSaveResult {
  files: EpisodeFile[];
  bytes: number;
  segments: number;
  /** mp4 when the transmux worked, ts when it did not */
  container: "mp4" | "ts";
  /** where the saved video starts, in the original episode */
  start: number;
  /** true when only part of the episode was saved */
  truncated: boolean;
  /** the rendition that was saved, when the master named one */
  height: number | null;
  /** Phase 2: Which disk sink tier was used */
  sinkTier?: DiskSinkTier;
  /** Phase 2: True when primary video was streamed directly to user disk */
  savedToDisk?: boolean;
  /** Phase 2: Elapsed ms from saveEpisode() call to segment 0 dispatch */
  firstSegmentDispatchMs?: number;
  /** Phase 2: Count of Level 2 token refreshes performed */
  tokenRefreshes?: number;
  /** Phase 2: Count of Level 3 mid-download provider failovers performed */
  providerFailovers?: number;
}

const NO_STREAM =
  "This player won't hand over its stream to the app, so there is nothing to save from here.";

/** Waits, but wakes up immediately if the download is cancelled. */
const pause = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    }
    signal?.addEventListener("abort", finish, { once: true });
  });

async function decryptSegment(
  data: ArrayBuffer,
  keyBytes: ArrayBuffer,
  iv: Uint8Array<ArrayBuffer>
): Promise<ArrayBuffer> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("This browser cannot decrypt the segments.");
  const key = await subtle.importKey("raw", keyBytes, { name: "AES-CBC" }, false, ["decrypt"]);
  return subtle.decrypt({ name: "AES-CBC", iv }, key, data);
}

const withSuffix = (basename: string, suffix: string, extension: string): string =>
  `${basename}${suffix}.${extension}`;

/**
 * One sub-range of a file the playlist addresses in pieces (`EXT-X-BYTERANGE`).
 * The server's 206 is used when it arrives; a host that ignores `Range` and
 * answers 200 is narrowed here instead, so the bytes are the right ones either
 * way. Cutting from the whole body is the only way to stay correct on hosts
 * that do not implement ranges at all.
 */
async function readRange(
  fetcher: (url: string, init?: RequestInit) => Promise<Response>,
  url: string,
  length: number,
  offset: number
): Promise<ArrayBuffer> {
  // `fragment` is the standard `Range` unit (sec-fetch-dest), and `bytes` is
  // what every HLS packager means. Asking for it keeps a shared file from
  // being pulled down whole once per sub-range.
  const response = await fetcher(url, { headers: { range: `bytes=${offset}-${offset + length - 1}` } });
  if (response.status === 206) return response.arrayBuffer();
  const body = await response.arrayBuffer();
  if (offset + length <= body.byteLength) return body.slice(offset, offset + length);
  // The host refused the range *and* did not give us the whole file: there is
  // no honest slice to take, so say so rather than save the wrong bytes.
  throw new Error("That source would not hand over part of its file.");
}

export interface MediaOptions {
  maxHeight?: number;
  height?: number | null;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /** bypass cached probe results when explicitly refreshing */
  bypassCache?: boolean;
  /** injectable timestamp for deterministic TTL tests */
  now?: number;
  /**
   * Called immediately as soon as master qualities are known (0ms on cache hit,
   * 1 RTT on cold fetch) — before the secondary variant media playlist finishes
   * loading for duration estimation.
   */
  onQualities?: (qualities: QualityOption[], autoUrl: string | null, autoHeight: number | null) => void;
}

const variantFor = (variants: Variant[], options: MediaOptions): Variant | null =>
  options.height ? variantAtHeight(variants, options.height) : pickVariant(variants, options.maxHeight ?? 720);

/**
 * Resolve playlist-relative references against the URL that authored them.
 * The media relay returns raw playlists by default; only `pl=1` asks it to
 * rewrite links for the native player. A raw relayed response therefore needs
 * its upstream `u` URL as the base, not the app's `/api/media` URL.
 */
function playlistBase(response: Response, requestedUrl: string): string {
  const delivered = response.url || requestedUrl;
  try {
    const url = new URL(delivered, requestedUrl);
    if (url.pathname === "/api/media") {
      if (url.searchParams.get("pl") === "1") return url.href;
      const upstream = url.searchParams.get("u");
      if (upstream) return upstream;
    }
    return url.href;
  } catch {
    return delivered || requestedUrl;
  }
}

/**
 * The media playlist behind a player: the source it publishes, narrowed to a
 * rendition when it hands over a master. Shared by the download and by the
 * sheet's timeline, so both see the same segments.
 */
export async function loadMedia(
  playlistUrl: string,
  options: MediaOptions = {}
): Promise<{ url: string; text: string; height: number | null }> {
  const fetcher = options.fetchImpl ?? fetch;
  const read = async (url: string) => {
    const response = await fetcher(url, {
      signal: options.signal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    if (!response.ok) throw new Error(NO_STREAM);
    return response;
  };

  let url = playlistUrl;
  let response = await read(url);
  let text = await response.text();
  url = playlistBase(response, url);
  let height: number | null = null;
  if (isMaster(text)) {
    const variant = variantFor(parseMaster(text, url), options);
    if (!variant) throw new Error("The stream lists no playable quality.");
    url = variant.url;
    height = variant.height;
    response = await read(url);
    text = await response.text();
    url = playlistBase(response, url);
  }
  return { url, text, height };
}

export interface EpisodeProbe {
  /** seconds, when the player says */
  duration: number | null;
  /** every rendition the player offers, best first */
  qualities: QualityOption[];
  /** the playlist "Auto" would save, and the height it is */
  autoUrl: string | null;
  autoHeight: number | null;
}

/**
 * What the player is willing to hand over, without downloading an episode:
 * its renditions (for the quality select) and how long it runs (for the clip
 * timeline). The playlist is already resolved by the caller, so this is one
 * read of the master and at most one of a rendition.
 */
export async function probeMedia(
  playlistUrl: string,
  options: MediaOptions = {}
): Promise<EpisodeProbe> {
  const empty: EpisodeProbe = { duration: null, qualities: [], autoUrl: null, autoHeight: null };
  const now = options.now ?? Date.now();
  const cacheKey = `${playlistUrl}::${options.maxHeight ?? 720}::${options.height ?? ""}`;

  if (!options.bypassCache) {
    const cachedProbe = probeResultCache.get(cacheKey, now);
    if (cachedProbe) {
      if (cachedProbe.qualities.length) {
        options.onQualities?.(cachedProbe.qualities, cachedProbe.autoUrl, cachedProbe.autoHeight);
      }
      return cachedProbe;
    }
  }

  // Deduplicate concurrent probes for the exact same playlist+height when no custom fetcher is injected.
  const canDedupe = !options.bypassCache && !options.fetchImpl;
  if (canDedupe) {
    const existing = inflightProbes.get(cacheKey);
    if (existing) {
      const result = await existing;
      if (result.qualities.length) {
        options.onQualities?.(result.qualities, result.autoUrl, result.autoHeight);
      }
      return result;
    }
  }

  const runProbe = async (): Promise<EpisodeProbe> => {
    try {
      const fetcher = options.fetchImpl ?? fetch;
      const read = async (url: string) => {
        const response = await fetcher(url, {
          signal: options.signal,
          credentials: "omit",
          referrerPolicy: "no-referrer",
        });
        if (!response.ok) throw new Error(NO_STREAM);
        return response;
      };

      // Fast path: reuse master variants already parsed by `/api/source` or `NativePlayer` (0ms!).
      // Respect PLAYLIST_CACHE_TTL_MS so expired probes re-fetch fresh signed CDN URLs.
      const rawCachedMaster = !options.bypassCache ? getCachedMasterManifest(playlistUrl, now) : null;
      const cachedMaster =
        rawCachedMaster && now - rawCachedMaster.updatedAt <= PLAYLIST_CACHE_TTL_MS
          ? rawCachedMaster
          : null;
      let variants: Variant[] | null = cachedMaster?.variants?.length ? cachedMaster.variants : null;

      if (!variants) {
        const masterResponse = await read(playlistUrl);
        const masterText = await masterResponse.text();
        const masterUrl = playlistBase(masterResponse, playlistUrl);
        if (!isMaster(masterText)) {
          const entry: CachedMediaPlaylist = { url: masterUrl, text: masterText };
          mediaPlaylistCache.set(masterUrl, entry, now);
          if (playlistUrl !== masterUrl) mediaPlaylistCache.set(playlistUrl, entry, now);
          const result: EpisodeProbe = {
            duration: totalDuration(masterText) || null,
            qualities: [],
            autoUrl: masterUrl,
            autoHeight: null,
          };
          probeResultCache.set(cacheKey, result, now);
          return result;
        }
        variants = parseMaster(masterText, masterUrl);
        if (variants.length) {
          setCachedMasterManifest(playlistUrl, variants, { now });
        }
      }

      const qualities: QualityOption[] = variantsToDownloadQualities(variants);
      const variant = variantFor(variants, options);
      if (!variant) {
        options.onQualities?.(qualities, null, null);
        return { duration: null, qualities, autoUrl: null, autoHeight: null };
      }

      // Emit qualities immediately so DownloadSheet never waits for the secondary media playlist RTT!
      options.onQualities?.(qualities, variant.url, variant.height);

      // If active playback already reported the episode duration, return in 0ms with 0 network requests!
      if (cachedMaster?.duration && cachedMaster.duration > 1) {
        const result: EpisodeProbe = {
          duration: cachedMaster.duration,
          qualities,
          autoUrl: variant.url,
          autoHeight: variant.height,
        };
        probeResultCache.set(cacheKey, result, now);
        return result;
      }

      // Check cached media playlist before hitting the network for duration.
      const cachedVariantMedia = !options.bypassCache ? mediaPlaylistCache.get(variant.url, now) : undefined;
      if (cachedVariantMedia) {
        const result: EpisodeProbe = {
          duration: totalDuration(cachedVariantMedia.text) || null,
          qualities,
          autoUrl: cachedVariantMedia.url,
          autoHeight: variant.height,
        };
        probeResultCache.set(cacheKey, result, now);
        return result;
      }

      const mediaResponse = await read(variant.url);
      const mediaText = await mediaResponse.text();
      const autoUrl = playlistBase(mediaResponse, variant.url);
      const entry: CachedMediaPlaylist = { url: autoUrl, text: mediaText };
      mediaPlaylistCache.set(autoUrl, entry, now);
      if (variant.url !== autoUrl) mediaPlaylistCache.set(variant.url, entry, now);

      const duration = totalDuration(mediaText) || null;
      if (duration && duration > 1) {
        setCachedMasterManifest(playlistUrl, variants, { duration, now });
      }

      const result: EpisodeProbe = {
        duration,
        qualities,
        autoUrl,
        autoHeight: variant.height,
      };
      probeResultCache.set(cacheKey, result, now);
      return result;
    } catch {
      return empty;
    }
  };

  if (!canDedupe) {
    return runProbe();
  }

  const pending = runProbe().finally(() => {
    if (inflightProbes.get(cacheKey) === pending) {
      inflightProbes.delete(cacheKey);
    }
  });
  inflightProbes.set(cacheKey, pending);
  return pending;
}

const isDirectProgressiveUrl = (url: string | null | undefined): boolean =>
  Boolean(url && /\.(mp4|m4v|webm)(?:[?#]|$)/i.test(url) && !/\.m3u8(?:[?#]|$)/i.test(url));

export async function saveEpisode(options: EpisodeSaveOptions): Promise<EpisodeSaveResult> {
  const saveStartedAt = Date.now();
  let firstSegmentDispatchMs: number | null = null;
  const markFirstSegmentDispatch = () => {
    if (firstSegmentDispatchMs !== null) return;
    firstSegmentDispatchMs = Math.max(0, Date.now() - saveStartedAt);
    options.onFirstSegmentDispatch?.(firstSegmentDispatchMs);
  };

  const fetcher = options.fetchImpl ?? fetch;
  const signal = options.signal;
  const report = options.onProgress ?? (() => undefined);
  const remux = options.remux ?? tsToMp4;
  const read = async (url: string, init?: RequestInit) => {
    const response = await fetcher(url, {
      ...init,
      signal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    if (!response.ok) {
      const retryAfterMs =
        response.status === 429 || response.status === 503
          ? parseRetryAfterHeaderMs(response.headers.get("retry-after"))
          : null;
      throw new HttpStatusError(NO_STREAM, response.status, url, "direct", retryAfterMs);
    }
    return response;
  };

  // Phase 2: Direct progressive MP4 URLs use parallel Range chunking straight to DiskSink.
  const directSourceUrl = options.mediaUrl ?? options.directPlaylist ?? null;
  if (isDirectProgressiveUrl(directSourceUrl) && !options.range) {
    report(null, "downloading");
    const suffix = "";
    const outName = withSuffix(options.basename, suffix, "mp4");
    let resumeCheckpoint: DownloadCheckpoint | null =
      options.checkpoint && options.checkpoint.mode === "progressive" ? options.checkpoint : null;
    let keepExistingOpfs = false;
    if (resumeCheckpoint) {
      if (options.diskSink) {
        // Only trust a progressive checkpoint on an external sink if data is already present.
        if (options.diskSink.bytesWritten <= 0) {
          resumeCheckpoint = null;
        }
      } else if (resumeCheckpoint.opfsKey && supportsOpfs()) {
        const existingOpfs = await readOpfsFile(resumeCheckpoint.opfsKey);
        if (existingOpfs && existingOpfs.size > 0) {
          keepExistingOpfs = true;
        } else {
          // OPFS file was evicted or missing: reset bitmap rather than producing a holey file.
          resumeCheckpoint = null;
        }
      } else {
        resumeCheckpoint = null;
      }
    }
    const sink =
      options.diskSink ??
      (await createBestDiskSink({
        filename: outName,
        mimeType: "video/mp4",
        opfsKey: keepExistingOpfs ? resumeCheckpoint?.opfsKey : undefined,
        keepExistingData: keepExistingOpfs,
      }));
    markFirstSegmentDispatch();
    const rangeResult = await downloadProgressiveRange({
      url: directSourceUrl!,
      sink,
      fetchImpl: fetcher,
      signal,
      checkpoint: resumeCheckpoint,
      onCheckpoint: options.onCheckpoint
        ? (cp) =>
            options.onCheckpoint!({
              mode: "progressive",
              completedBitmap: cp.completedBitmap,
              contiguousWritten: countBits(cp.completedBitmap, cp.totalUnits),
              totalUnits: cp.totalUnits,
              bytesWritten: cp.bytesWritten,
              elapsedSeconds: 0,
              totalBytes: cp.totalBytes,
              chunkSize: cp.chunkSize,
              opfsKey: sink.opfsKey,
            })
        : undefined,
      onTokenRefresh: options.onTokenRefresh
        ? async (ctx) => {
            const refreshed = await options.onTokenRefresh!({
              failedUrl: ctx.failedUrl,
              status: ctx.status,
              segmentIndex: 0,
              elapsedSeconds: 0,
            });
            return refreshed?.playlistUrl ?? null;
          }
        : undefined,
      onProviderFailover: options.onProviderFailover
        ? async (ctx) => {
            const next = await options.onProviderFailover!({
              failedUrl: ctx.failedUrl,
              segmentIndex: 0,
              elapsedSeconds: 0,
              bytesWritten: ctx.byteOffset,
              reason: ctx.reason,
            });
            return next?.playlistUrl ?? null;
          }
        : undefined,
      onProgress: (pct, info) => {
        report(pct, "downloading", {
          done: info.done,
          total: info.total,
          bytes: info.bytes,
        });
      },
    });
    const videoFile: EpisodeFile = {
      name: outName,
      blob: rangeResult.disk.blob ?? new Blob([], { type: "video/mp4" }),
      savedToDisk: rangeResult.disk.savedToDisk,
      cleanup: rangeResult.disk.cleanup,
    };
    return {
      files: [videoFile],
      bytes: rangeResult.bytes,
      segments: rangeResult.chunks,
      container: "mp4",
      start: 0,
      truncated: false,
      height: options.height ?? null,
      sinkTier: rangeResult.disk.tier,
      savedToDisk: rangeResult.disk.savedToDisk,
      firstSegmentDispatchMs: firstSegmentDispatchMs ?? 0,
      tokenRefreshes: rangeResult.tokenRefreshes,
      providerFailovers: rangeResult.providerFailovers,
    };
  }

  // The sheet probes the player as it opens, so most saves already know which
  // media playlist to read. Re-resolving here would cost the embed page, the
  // source payload (usually through the relay) and the master again — a few
  // seconds of round trips before the first byte, which is exactly the waiting
  // the progress bar shows as "Preparing quality…".
  let playlistUrl: string;
  let playlist: string;
  let height: number | null = options.height ?? null;

  if (options.mediaUrl) {
    report(null, "preparing");
    const cached = mediaPlaylistCache.get(options.mediaUrl);
    if (cached) {
      playlistUrl = cached.url;
      playlist = cached.text;
    } else {
      const response = await read(options.mediaUrl);
      playlistUrl = playlistBase(response, options.mediaUrl);
      playlist = await response.text();
    }
  } else if (options.directPlaylist) {
    report(null, "preparing");
    const loaded = await loadMedia(options.directPlaylist, {
      maxHeight: options.maxHeight,
      height: options.height,
      signal,
      fetchImpl: fetcher,
    });
    playlistUrl = loaded.url;
    playlist = loaded.text;
    height = loaded.height;
  } else {
    report(null, "resolving");
    const resolved = await resolveStream(options.embedUrl, {
      fetchImpl: fetcher,
      signal,
      keys: options.keys,
    });
    if (!resolved) throw new Error(NO_STREAM);

    report(null, "preparing");
    const loaded = await loadMedia(resolved.playlist, {
      maxHeight: options.maxHeight,
      height: options.height,
      signal,
      fetchImpl: fetcher,
    });
    playlistUrl = loaded.url;
    playlist = loaded.text;
    height = loaded.height;
  }

  const media = parseMedia(playlist, playlistUrl);
  if (!media.segments.length) throw new Error("The stream has no segments to save.");

  const wanted = options.range
    ? sliceSegments(media.segments, options.range.start, options.range.end)
    : sliceSegments(media.segments);
  if (!wanted.segments.length) {
    throw new Error("That time range is outside the episode.");
  }
  if (options.range && wanted.spliced) {
    // Two sides of an ad break or a splice disagree about time. Cutting across
    // it produces a file whose audio drifts away from its picture; a clip that
    // starts inside one piece is fine, so the message says which to pick.
    throw new Error(
      "That part of the episode contains a break in its timeline, so a clip cut there would drift. Pick a window on one side of it, or download the whole episode."
    );
  }

  const alreadyMp4 = Boolean(media.init);
  const activeSegments: Segment[] = [...wanted.segments];
  const total = activeSegments.length;
  const chunks: ArrayBuffer[] = new Array(total + (alreadyMp4 ? 1 : 0));
  const offset = media.init ? 1 : 0;

  // Phase 2: Disk-backed HLS segment cache for safe post-reload checkpoint resume.
  // Never skip a checkpointed segment unless its bytes are verified present on disk.
  const cacheKey =
    options.checkpoint?.opfsKey ??
    options.checkpointId ??
    (options.onCheckpoint ? makeOpfsTempKey("hls") : null);
  const segmentCache: HlsSegmentCache | null =
    options.segmentCache !== undefined
      ? options.segmentCache
      : cacheKey && supportsOpfs()
        ? createOpfsSegmentCache(cacheKey)
        : null;

  const canResumeCheckpoint =
    Boolean(options.checkpoint) &&
    options.checkpoint!.mode === "hls" &&
    options.checkpoint!.totalUnits === total &&
    Boolean(segmentCache);

  const bitmap = createBitmap(total);
  const cachedOnDiskBitmap = createBitmap(total);
  let received = 0;
  let done = 0;
  let elapsedSeconds = 0;

  if (canResumeCheckpoint && segmentCache) {
    const savedBitmap = options.checkpoint!.completedBitmap;
    for (let i = 0; i < total; i += 1) {
      if (!hasBit(savedBitmap, i)) continue;
      const size = await segmentCache.sizeOf(i);
      if (size > 0) {
        markBit(bitmap, i);
        markBit(cachedOnDiskBitmap, i);
        done += 1;
        received += size;
        elapsedSeconds += activeSegments[i].duration > 0 ? activeSegments[i].duration : 0;
      }
    }
  }
  let lastCheckpointDone = done;
  // One key fetch per URI, however many segments need it and however many are
  // in flight at the same time.
  const keys = new Map<string, Promise<ArrayBuffer>>();
  const keyFor = (uri: string): Promise<ArrayBuffer> => {
    let pending = keys.get(uri);
    if (!pending) {
      // A rejected key fetch must not poison later retries.
      pending = read(uri)
        .then((response) => response.arrayBuffer())
        .catch((problem: unknown) => {
          keys.delete(uri);
          throw problem;
        });
      keys.set(uri, pending);
    }
    return pending;
  };

  let failure: unknown = null;
  let tokenRefreshes = 0;
  let providerFailovers = 0;

  // Optional streaming builder for fMP4 playlists when an external DiskSink is supplied
  const fmp4Builder = alreadyMp4 && options.diskSink ? new StreamingMp4Builder(options.diskSink) : null;
  let fmp4WriteQueue: Promise<void> = Promise.resolve();

  // Start fetching the fMP4 init segment concurrently with segment 0..N workers
  // instead of blocking click-to-first-segment dispatch on a sequential RTT.
  let initReady = !media.init;
  const initPromise: Promise<void> = media.init
    ? read(media.init)
        .then((init) => init.arrayBuffer())
        .then(async (initBuf) => {
          if (fmp4Builder) {
            await fmp4Builder.pushInit(new Uint8Array(initBuf));
          } else {
            chunks[0] = initBuf;
          }
          initReady = true;
        })
        .catch((err) => {
          failure ??= err;
          throw err;
        })
    : Promise.resolve();

  /* The transmux starts concurrently with segment 0 dispatch so clicking Download
     never blocks on worker creation or mux.js load (< 200 ms click-to-segment-0).
     `fastTs` skips remuxing completely for instant save. Tests that inject
     their own `remux` keep the batch path. */
  const skipRemux = Boolean(options.fastTs) && !options.onlyMp4;
  const suffix = options.range ? " - clip" : "";
  const outMp4Name = withSuffix(options.basename, suffix, "mp4");
  const shouldCreateSink = !alreadyMp4 && !skipRemux && !options.remux;

  let sink: Mp4Sink | null = null;
  let sinkDisposed = false;
  let fed = 0;
  let sinkFedCount = 0;
  let contiguousWritten = 0;
  let feedPromise: Promise<void> = Promise.resolve();

  const drainFeed = async (): Promise<void> => {
    try {
      if (!initReady) {
        await initPromise;
      }
      if (fmp4Builder) {
        while (fed < total && !failure) {
          let buf: ArrayBuffer | undefined = chunks[offset + fed];
          if (buf) {
            chunks[offset + fed] = undefined as unknown as ArrayBuffer;
          } else if (hasBit(cachedOnDiskBitmap, fed) && segmentCache) {
            const fromCache = await segmentCache.get(fed);
            if (fromCache) {
              buf = fromCache;
            } else {
              // Evicted mid-download: fetch from network cleanly instead of dropping bytes.
              buf = await fetchSegment(fed, (total - done) / total);
            }
          } else {
            break;
          }
          const bytes = new Uint8Array(buf);
          fmp4WriteQueue = fmp4WriteQueue
            .then(async () => {
              if (failure) return;
              await fmp4Builder.pushFragment(bytes);
            })
            .catch((err) => {
              failure ??= err;
            });
          fed += 1;
          if (fed > contiguousWritten) contiguousWritten = fed;
        }
        return;
      }
      if (!sink || sinkDisposed) return;
      while (fed < total && !failure && !sinkDisposed) {
        let buf: ArrayBuffer | undefined = chunks[offset + fed];
        let fromDiskCache = false;
        if (!buf && hasBit(cachedOnDiskBitmap, fed) && segmentCache) {
          const fromCache = await segmentCache.get(fed);
          if (fromCache) {
            buf = fromCache;
            fromDiskCache = true;
          } else {
            buf = await fetchSegment(fed, (total - done) / total);
          }
        }
        if (!buf) break;
        sink.push(buf);
        sinkFedCount += 1;
        // Release consumed raw TS buffers once mux.js has confirmed a valid
        // init segment (or when streaming to a DiskSink) so RAM stays flat <= 30 MB.
        if (
          !fromDiskCache &&
          ((sinkFedCount > 2 && sink.hasInit()) || Boolean(options.diskSink))
        ) {
          chunks[offset + fed] = undefined as unknown as ArrayBuffer;
        }
        fed += 1;
        if (fed > contiguousWritten) contiguousWritten = fed;
      }
    } catch (err) {
      failure ??= err;
    }
  };

  const feed = (): Promise<void> => {
    if (!fmp4Builder && (!sink || sinkDisposed)) return feedPromise;
    feedPromise = feedPromise.then(() => drainFeed());
    return feedPromise;
  };

  const sinkPromise: Promise<Mp4Sink | null> = shouldCreateSink
    ? createFastMp4Sink({
        diskSink: options.diskSink,
        useOpfs: options.useOpfs,
        filename: outMp4Name,
      }).then((created) => {
        if (sinkDisposed) {
          created?.dispose();
          return null;
        }
        sink = created;
        void feed();
        return created;
      })
    : Promise.resolve(null);

  const disposeSink = () => {
    if (sinkDisposed) return;
    sinkDisposed = true;
    sink?.dispose();
  };
  if (signal?.aborted) {
    disposeSink();
    if (fmp4Builder) await fmp4Builder.abort();
    throw new DOMException("Download cancelled", "AbortError");
  }
  const onSignalAbort = () => {
    disposeSink();
  };
  if (shouldCreateSink && signal) {
    signal.addEventListener("abort", onSignalAbort, { once: true });
  }

  /* Rolling segment latency window (up to last 24 completions) for adaptive
     early + tail straggler hedging. */
  const latencySamples: number[] = [];
  const recordLatency = (ms: number) => {
    latencySamples.push(ms);
    if (latencySamples.length > 24) latencySamples.shift();
  };

  const readWithSignal = async (
    url: string,
    localSignal: AbortSignal | undefined,
    init?: RequestInit
  ): Promise<Response> => {
    markFirstSegmentDispatch();
    const response = await fetcher(url, {
      ...init,
      signal: localSignal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    if (!response.ok) {
      const retryAfterMs =
        response.status === 429 || response.status === 503
          ? parseRetryAfterHeaderMs(response.headers.get("retry-after"))
          : null;
      throw new HttpStatusError(NO_STREAM, response.status, url, "direct", retryAfterMs);
    }
    return response;
  };

  const readOnce = async (
    segment: Segment,
    localSignal: AbortSignal | undefined
  ): Promise<ArrayBuffer> => {
    const scopedRead = (url: string, init?: RequestInit) => readWithSignal(url, localSignal, init);
    let data: ArrayBuffer;
    if (segment.range) {
      data = await readRange(scopedRead, segment.url, segment.range.length, segment.range.offset);
    } else {
      const bytes = await fetchWithRangeResume(
        segment.url,
        (input, init) => scopedRead(typeof input === "string" ? input : String(input), init),
        {
          sliceBytes: RANGE_RESUME_SLICE_BYTES,
          signal: localSignal,
        }
      );
      data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    }
    if (segment.key && segment.key.method === "AES-128") {
      data = await decryptSegment(
        data,
        await keyFor(segment.key.uri),
        segment.key.iv ?? sequenceIv(segment.sequence)
      );
    }
    return data;
  };

  /* Connectivity monitoring for offline auto-pause & auto-resume.
     When the browser goes offline or multiple distinct segments hit network
     errors in a row, workers pause cleanly without burning retry counts and
     automatically resume when connectivity returns. */
  const monitor = options.offlineMonitor ?? createBrowserOfflineMonitor();
  const pauseThreshold = Math.max(2, options.consecutiveFailurePauseThreshold ?? 3);
  const reconnectIntervalMs = Math.max(50, options.reconnectProbeIntervalMs ?? 4_000);
  const probeTimeoutMs = Math.max(50, options.reconnectProbeTimeoutMs ?? 3_000);
  const maxReconnectIntervalMs = Math.max(reconnectIntervalMs * 8, 30_000);
  const MAX_CONSECUTIVE_AUTO_PAUSES = 4;

  let isPaused = false;
  let pausedByOfflineEvent = false;
  let pauseGeneration = 0;
  let failedProbeCount = 0;
  const consecutiveFailedSegments = new Set<number>();
  let consecutiveAutoPauseCount = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let activeProbeController: CompatAbortController | null = null;
  const resumeWaiters: Array<() => void> = [];

  const abortActiveProbe = () => {
    if (activeProbeController) {
      activeProbeController.abort();
      activeProbeController = null;
    }
  };

  const clearReconnectTimer = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    abortActiveProbe();
  };

  const runConnectivityProbe = async (
    probeSignal: AbortSignal | undefined
  ): Promise<boolean> => {
    if (options.connectivityProbe) {
      try {
        return Boolean(await options.connectivityProbe(probeSignal as AbortSignal));
      } catch {
        return false;
      }
    }
    try {
      const response = await fetcher(apiUrl("/api/health"), {
        method: "HEAD",
        cache: "no-store",
        signal: probeSignal,
        credentials: isCrossOriginApi() ? "omit" : "same-origin",
        referrerPolicy: "no-referrer",
      });
      return response.ok || (response.status >= 200 && response.status < 400);
    } catch {
      return false;
    }
  };

  const exitPause = () => {
    if (!isPaused) return;
    isPaused = false;
    pausedByOfflineEvent = false;
    pauseGeneration += 1;
    failedProbeCount = 0;
    consecutiveFailedSegments.clear();
    clearReconnectTimer();
    options.onPauseChange?.(false);
    if (!signal?.aborted) {
      report(Math.round((done / total) * 100), "downloading", { done, total, bytes: received });
    }
    const waiters = resumeWaiters.splice(0);
    for (const wake of waiters) wake();
  };

  const nextReconnectDelayMs = () =>
    Math.min(maxReconnectIntervalMs, reconnectIntervalMs * 2 ** Math.min(failedProbeCount, 5));

  const scheduleReconnectCheck = () => {
    clearReconnectTimer();
    const generation = pauseGeneration;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!isPaused || signal?.aborted || generation !== pauseGeneration) return;
      if (pausedByOfflineEvent && !monitor.isOnline()) {
        scheduleReconnectCheck();
        return;
      }

      const probeController = createAbortController();
      activeProbeController = probeController;
      const onParentAbort = () => probeController.abort();
      signal?.addEventListener("abort", onParentAbort, { once: true });
      const probeTimer = setTimeout(() => {
        probeController.abort();
      }, probeTimeoutMs);

      void runConnectivityProbe(probeController.signal)
        .then((reachable) => {
          if (activeProbeController === probeController) {
            activeProbeController = null;
          }
          if (!isPaused || signal?.aborted || generation !== pauseGeneration) return;
          if (reachable) {
            exitPause();
          } else {
            failedProbeCount += 1;
            scheduleReconnectCheck();
          }
        })
        .catch(() => {
          if (activeProbeController === probeController) {
            activeProbeController = null;
          }
          if (!isPaused || signal?.aborted || generation !== pauseGeneration) return;
          failedProbeCount += 1;
          scheduleReconnectCheck();
        })
        .finally(() => {
          clearTimeout(probeTimer);
          signal?.removeEventListener("abort", onParentAbort);
        });
    }, nextReconnectDelayMs());
  };

  const enterPause = (reason: string, offlineEvent: boolean) => {
    if (signal?.aborted) return;
    if (isPaused) {
      if (offlineEvent) pausedByOfflineEvent = true;
      return;
    }
    isPaused = true;
    pausedByOfflineEvent = offlineEvent;
    pauseGeneration += 1;
    failedProbeCount = 0;
    options.onPauseChange?.(true, reason);
    report(Math.round((done / total) * 100), "paused", { done, total, bytes: received });
    scheduleReconnectCheck();
  };

  const waitWhilePaused = (): Promise<void> => {
    if (!isPaused) return Promise.resolve();
    if (signal?.aborted) {
      return Promise.reject(new DOMException("Download cancelled", "AbortError"));
    }
    return new Promise<void>((resolve, reject) => {
      const onWake = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        const idx = resumeWaiters.indexOf(onWake);
        if (idx >= 0) resumeWaiters.splice(idx, 1);
        reject(new DOMException("Download cancelled", "AbortError"));
      };
      resumeWaiters.push(onWake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  };

  const unsubscribeOffline = monitor.subscribe(
    () => {
      if (isPaused) exitPause();
    },
    () => {
      enterPause("Waiting for connection…", true);
    }
  );
  options.onResumeReady?.(() => exitPause());

  const isLikelyNetworkError = (err: unknown): boolean => {
    if (!monitor.isOnline()) return true;
    if (err instanceof TypeError) return true;
    if (err instanceof Error && /network|offline|failed to fetch|load failed|connection/i.test(err.message)) {
      return true;
    }
    return false;
  };

  // Single-flight deduplication for Level 2 (403/410 token refresh) & Level 3 (provider failover)
  let inflightTokenRefresh: Promise<boolean> | null = null;
  let inflightProviderFailover: Promise<boolean> | null = null;
  let tokenRefreshCountForProvider = 0;

  const persistCheckpointNow = () => {
    if (!options.onCheckpoint) return;
    lastCheckpointDone = done;
    void options.onCheckpoint({
      mode: "hls",
      completedBitmap: [...bitmap],
      contiguousWritten,
      totalUnits: total,
      bytesWritten: received,
      elapsedSeconds,
      opfsKey: segmentCache?.cacheKey,
    });
  };

  const triggerTokenRefresh = async (
    failedUrl: string,
    status: number,
    segmentIndex: number
  ): Promise<boolean> => {
    if (!options.onTokenRefresh || tokenRefreshCountForProvider >= 2) return false;
    if (!inflightTokenRefresh) {
      inflightTokenRefresh = (async () => {
        try {
          const refreshed = await options.onTokenRefresh!({
            failedUrl,
            status,
            segmentIndex,
            elapsedSeconds,
          });
          if (!refreshed) return false;
          const freshMedia = parseMedia(refreshed.playlist, refreshed.playlistUrl);
          const freshSlice = options.range
            ? sliceSegments(freshMedia.segments, options.range.start, options.range.end)
            : sliceSegments(freshMedia.segments);
          if (!freshSlice.segments.length) return false;
          for (let i = 0; i < total; i += 1) {
            if (!hasBit(bitmap, i) && i < freshSlice.segments.length) {
              activeSegments[i] = freshSlice.segments[i];
            }
          }
          tokenRefreshCountForProvider += 1;
          tokenRefreshes += 1;
          persistCheckpointNow();
          return true;
        } catch {
          return false;
        }
      })().finally(() => {
        inflightTokenRefresh = null;
      });
    }
    return inflightTokenRefresh;
  };

  const triggerProviderFailover = async (
    failedUrl: string,
    segmentIndex: number,
    reason: string
  ): Promise<boolean> => {
    if (!options.onProviderFailover || providerFailovers >= 3) return false;
    if (!inflightProviderFailover) {
      inflightProviderFailover = (async () => {
        try {
          const failover = await options.onProviderFailover!({
            failedUrl,
            segmentIndex,
            elapsedSeconds,
            bytesWritten: received,
            reason,
          });
          if (!failover) return false;
          const newMedia = parseMedia(failover.playlist, failover.playlistUrl);
          const newSlice = options.range
            ? sliceSegments(newMedia.segments, options.range.start, options.range.end)
            : sliceSegments(newMedia.segments);
          if (!newSlice.segments.length) return false;
          const alignedStart = alignHlsSegmentIndex(
            newSlice.segments,
            elapsedSeconds,
            segmentIndex
          );
          // Remap every remaining uncompleted segment (including earlier in-flight segments < segmentIndex)
          // to the backup provider's aligned timeline so no in-flight segment is stranded on a dead CDN.
          let firstUncompleted = segmentIndex;
          for (let i = 0; i < segmentIndex; i += 1) {
            if (!hasBit(bitmap, i)) {
              firstUncompleted = i;
              break;
            }
          }
          const deltaBefore = segmentIndex - firstUncompleted;
          let cursorInNew = Math.max(0, alignedStart - deltaBefore);
          for (let i = firstUncompleted; i < total; i += 1) {
            if (!hasBit(bitmap, i)) {
              const mapped =
                newSlice.segments[Math.min(cursorInNew, newSlice.segments.length - 1)];
              if (mapped) activeSegments[i] = mapped;
              cursorInNew += 1;
            }
          }
          tokenRefreshCountForProvider = 0;
          providerFailovers += 1;
          persistCheckpointNow();
          return true;
        } catch {
          return false;
        }
      })().finally(() => {
        inflightProviderFailover = null;
      });
    }
    return inflightProviderFailover;
  };

  const start = Math.max(1, Math.min(options.concurrency ?? SEGMENT_CONCURRENCY, total));
  const ceiling = Math.max(start, Math.min(options.maxConcurrency ?? SEGMENT_CEILING, total));
  const floor = Math.max(1, Math.min(options.minConcurrency ?? Math.max(4, Math.floor(start / 2)), start));
  const adaptive = options.adaptive ?? options.concurrency === undefined;
  const aimd = new AIMDDownloadScheduler({
    start,
    min: floor,
    max: ceiling,
    additiveStep: options.concurrencyStep ?? 2,
    windowMs: options.rampWindowMs,
    samples: options.rampSamples,
    initialHedge: options.hedgeStragglers !== false,
  });
  const maxConcurrentHedges = Math.max(
    1,
    options.maxConcurrentHedges ?? Math.max(2, Math.min(6, Math.ceil(ceiling / 5)))
  );
  let activeHedges = 0;

  /* Segments are independent files: the playlist decides the order, not the
     network. Hedged racing fires a bounded backup request if an early or tail
     segment stalls past its adaptive budget — automatically disabled on
     scarce/rate-limited origins via `aimd.shouldHedge` and capped by
     `maxConcurrentHedges` so network hiccups never cause duplicate storms. */
  const fetchSegment = async (
    segmentIndex: number,
    remainingRatio: number
  ): Promise<ArrayBuffer> => {
    for (let attempt = 1; ; attempt += 1) {
      await waitWhilePaused();
      if (signal?.aborted) {
        throw new DOMException("Download cancelled", "AbortError");
      }
      if (!monitor.isOnline()) {
        enterPause("Waiting for connection…", true);
        attempt -= 1;
        continue;
      }

      const segment = activeSegments[segmentIndex];
      const started = Date.now();
      try {
        const canHedge = aimd.shouldHedge && attempt === 1;
        let data: ArrayBuffer;
        if (!canHedge) {
          const singleController = createAbortController();
          const onParentAbort = () => singleController.abort();
          signal?.addEventListener("abort", onParentAbort, { once: true });
          try {
            data = await readOnce(segment, singleController.signal);
          } finally {
            signal?.removeEventListener("abort", onParentAbort);
          }
        } else {
          const hedgeMs =
            typeof options.hedgeDelayMs === "number" && options.hedgeDelayMs > 0
              ? options.hedgeDelayMs
              : computeAdaptiveHedgeDelayMs(latencySamples, remainingRatio);
          const primaryCtrl = createAbortController();
          const hedgeCtrl = createAbortController();
          data = await new Promise<ArrayBuffer>((resolve, reject) => {
            let settled = false;
            let hedgeStarted = false;
            let hedgeSlotHeld = false;
            let failures = 0;
            let lastErr: unknown;

            const releaseHedgeSlot = () => {
              if (!hedgeSlotHeld) return;
              hedgeSlotHeld = false;
              activeHedges = Math.max(0, activeHedges - 1);
            };

            const cleanup = () => {
              clearTimeout(hedgeTimer);
              signal?.removeEventListener("abort", onParentAbort);
              releaseHedgeSlot();
            };

            const onParentAbort = () => {
              primaryCtrl.abort();
              hedgeCtrl.abort();
              if (settled) return;
              settled = true;
              cleanup();
              reject(new DOMException("Download cancelled", "AbortError"));
            };

            const settleOk = (buf: ArrayBuffer, winner: "primary" | "hedge") => {
              if (settled) return;
              settled = true;
              cleanup();
              if (winner === "primary") hedgeCtrl.abort();
              else primaryCtrl.abort();
              resolve(buf);
            };

            const settleErr = (err: unknown, source: "primary" | "hedge") => {
              if (source === "hedge") releaseHedgeSlot();
              if (settled) return;
              lastErr = err;
              failures += 1;
              if (!hedgeStarted || failures >= 2) {
                settled = true;
                cleanup();
                primaryCtrl.abort();
                hedgeCtrl.abort();
                reject(lastErr);
              }
            };

            signal?.addEventListener("abort", onParentAbort, { once: true });

            const hedgeTimer = setTimeout(() => {
              if (settled || signal?.aborted || !aimd.shouldHedge) return;
              if (activeHedges >= maxConcurrentHedges) return;
              hedgeStarted = true;
              hedgeSlotHeld = true;
              activeHedges += 1;
              readOnce(segment, hedgeCtrl.signal).then(
                (buf) => settleOk(buf, "hedge"),
                (err) => settleErr(err, "hedge")
              );
            }, hedgeMs);

            readOnce(segment, primaryCtrl.signal).then(
              (buf) => settleOk(buf, "primary"),
              (err) => settleErr(err, "primary")
            );
          });
        }
        consecutiveFailedSegments.clear();
        consecutiveAutoPauseCount = 0;
        recordLatency(Math.max(1, Date.now() - started));
        return data;
      } catch (problem) {
        if (signal?.aborted) throw problem;

        // Browser went offline mid-request: pause cleanly without burning retry count.
        if (!monitor.isOnline() || isPaused) {
          enterPause("Waiting for connection…", !monitor.isOnline());
          await waitWhilePaused();
          attempt -= 1;
          continue;
        }

        // Consecutive network failures across distinct segments signal a connection
        // drop even before navigator.onLine flips: pause without burning retries.
        if (isLikelyNetworkError(problem)) {
          consecutiveFailedSegments.add(segmentIndex);
          if (
            consecutiveFailedSegments.size >= pauseThreshold &&
            consecutiveAutoPauseCount < MAX_CONSECUTIVE_AUTO_PAUSES
          ) {
            consecutiveAutoPauseCount += 1;
            enterPause("Waiting for connection…", false);
            await waitWhilePaused();
            attempt -= 1;
            continue;
          }
        }

        // Level 2: HTTP 403/410 (expired signed token) -> silent token refresh on same provider
        const httpStatus = extractHttpStatus(problem);
        if (httpStatus === 429 || httpStatus === 503) {
          aimd.onCongestion("rate-limit");
        } else if (httpStatus === 408 || (httpStatus !== null && httpStatus >= 500)) {
          aimd.onCongestion("timeout");
        }
        if (httpStatus === 403 || httpStatus === 410) {
          const refreshed = await triggerTokenRefresh(
            activeSegments[segmentIndex].url,
            httpStatus,
            segmentIndex
          );
          if (refreshed) {
            attempt = Math.max(0, attempt - 1);
            continue;
          }
        }

        if (attempt < SEGMENT_ATTEMPTS) {
          const retryAfterMs =
            httpStatus === 429 || httpStatus === 503 ? extractRetryAfterMs(problem) : null;
          await pause(retryAfterMs !== null ? Math.max(retryDelay(attempt), retryAfterMs) : retryDelay(attempt), signal);
          continue;
        }

        // Level 3: Provider died mid-download -> failover aligned by timestamp/segment index
        const failedOver = await triggerProviderFailover(
          activeSegments[segmentIndex].url,
          segmentIndex,
          problem instanceof Error ? problem.message : String(problem)
        );
        if (failedOver) {
          attempt = 0;
          continue;
        }

        throw problem;
      }
    }
  };

  /* How many requests this connection wants is a question only the network
     can answer: filling a fast pipe needs several, filling a congested one
     with several just queues them. So the pool starts at a sane number and
     then follows the measurement — see SpeedTuner. */
  const tuner = adaptive && ceiling > start ? aimd : null;
  let active = 0;
  let next = 0;
  const queue: Promise<void>[] = [];
  const MAX_PENDING_CACHE_WRITES = Math.max(12, Math.min(32, ceiling * 2));
  const pendingCacheWrites = new Set<Promise<void>>();

  const enqueueSegmentCacheWrite = (index: number, chunk: ArrayBuffer): void => {
    if (!segmentCache || failure || signal?.aborted) return;
    // Copy the buffer before handing it to the background OPFS writer so zero-copy
    // transferable postMessage to the remux worker never detaches an in-flight write.
    const copy = chunk.slice(0);
    const task = Promise.resolve(segmentCache.put(index, copy))
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        pendingCacheWrites.delete(task);
      });
    pendingCacheWrites.add(task);
  };

  const MAX_REORDER_WINDOW = 24;

  const run = async (): Promise<void> => {
    try {
      while (!failure) {
        if (signal?.aborted) {
          failure = new DOMException("Download cancelled", "AbortError");
          return;
        }
        // Shed excess workers immediately when AIMD backed off on 429/503 or P0 playback needs bandwidth.
        const currentCap = getP2ConcurrencyCap(tuner ? aimd.concurrency : ceiling);
        if (active > currentCap && active > 1) {
          return;
        }
        // Bound out-of-order segment assembly to a 24-segment sliding window when streaming to disk
        // so RAM stays flat even if an early segment stalls behind faster later segments.
        if (
          (fmp4Builder || (sink && !sinkDisposed)) &&
          next - fed >= MAX_REORDER_WINDOW &&
          active > 1
        ) {
          await pause(60, signal);
          continue;
        }
        let index = next;
        while (index < total && hasBit(bitmap, index)) {
          index += 1;
        }
        next = index + 1;
        if (index >= total) return;
        const remainingRatio = (total - done) / total;
        let chunk: ArrayBuffer;
        try {
          chunk = await fetchSegment(index, remainingRatio);
        } catch (problem) {
          failure ??= problem;
          return;
        }
        chunks[offset + index] = chunk;
        if (segmentCache) {
          if (pendingCacheWrites.size >= MAX_PENDING_CACHE_WRITES) {
            await Promise.race(pendingCacheWrites);
          }
          enqueueSegmentCacheWrite(index, chunk);
        }
        markBit(bitmap, index);
        received += chunk.byteLength;
        elapsedSeconds += activeSegments[index].duration > 0 ? activeSegments[index].duration : 0;
        if (options.maxBytes && received > options.maxBytes) {
          failure = new Error(
            `That episode is ${Math.round(received / 1024 / 1024)} MB, more than this server can build in one go. Pick a lower quality, or download a clip.`
          );
          return;
        }
        done += 1;
        void feed();
        if (options.onCheckpoint && (done - lastCheckpointDone >= 4 || done === total)) {
          persistCheckpointNow();
        }
        // Segment count is the only progress signal every playlist offers.
        report(Math.round((done / total) * 100), "downloading", { done, total, bytes: received });

        if (!tuner || failure) continue;
        const rawWant = tuner.observe(chunk.byteLength, Date.now());
        const want = getP2ConcurrencyCap(rawWant);
        if (want > active && active < ceiling && next < total) {
          while (want > active && active < ceiling && next < total) {
            spawn();
          }
        } else if (want < active && active > 1) {
          // Hand the extra request back instead of holding the pipe open.
          return;
        }
      }
    } finally {
      active -= 1;
    }
  };

  const spawn = (): void => {
    active += 1;
    queue.push(run());
  };

  let remuxed: Uint8Array | null = null;
  let diskResult: DiskSinkResult | null = null;
  try {
    // If resuming with fMP4 streaming builder, kick off replay of cached prefix segments immediately.
    if (fmp4Builder && canResumeCheckpoint && done > 0) {
      void feed();
    }
    // Workers add workers mid-flight, so keep draining until none are left.
    for (let index = 0; index < start; index += 1) spawn();
    while (queue.length) await Promise.all(queue.splice(0));
    await initPromise;
    if (failure) throw failure;

    report(null, "saving", { done: total, total, bytes: received });

    // Ensure concurrent worker sink creation finished before draining final segments.
    const activeSink = await sinkPromise;
    await feed();
    if (failure) throw failure;

    // On non-streaming paths (fastTs, custom remux, or in-memory fMP4), materialize
    // any cached segments from OPFS into `chunks` in playlist order.
    if (!fmp4Builder && !activeSink && segmentCache && canResumeCheckpoint) {
      for (let i = 0; i < total; i += 1) {
        if (!chunks[offset + i] && hasBit(cachedOnDiskBitmap, i)) {
          const cachedBuf = await segmentCache.get(i);
          chunks[offset + i] = cachedBuf ?? (await fetchSegment(i, 1 / total));
        }
      }
    }

    if (fmp4Builder) {
      await fmp4WriteQueue;
      diskResult = await fmp4Builder.finish();
    } else if (!alreadyMp4 && !skipRemux) {
      if (activeSink && activeSink.finishToDisk) {
        diskResult = await activeSink.finishToDisk();
      } else if (activeSink) {
        remuxed = await activeSink.finish();
      } else {
        remuxed = await remux(chunks);
      }
    }
  } finally {
    unsubscribeOffline();
    clearReconnectTimer();
    options.onResumeReady?.(null);
    signal?.removeEventListener("abort", onSignalAbort);
    disposeSink();
    if (pendingCacheWrites.size > 0) {
      await Promise.allSettled([...pendingCacheWrites]);
    }
  }

  // An fMP4 playlist is a fragmented file already; rebuild it as an indexed
  // one directly from init + fragment chunks so a phone's gallery states a
  // duration and opens it without allocating a full-episode joined buffer.
  const remainingChunks = chunks.filter((c): c is ArrayBuffer => Boolean(c));
  if (!alreadyMp4 && !skipRemux && !remuxed && !diskResult && sink && remainingChunks.length === total) {
    // One clean batch retry when streaming transmux returned null (e.g. delayed keyframe)
    remuxed = await remux(remainingChunks);
  }
  const indexed =
    !diskResult && alreadyMp4 && remainingChunks.length >= 2
      ? fmp4FragmentsToProgressiveMp4(
          new Uint8Array(remainingChunks[0]),
          remainingChunks.slice(1).map((buf) => new Uint8Array(buf))
        )
      : null;

  const isMp4 = alreadyMp4 || Boolean(indexed) || Boolean(remuxed) || Boolean(diskResult);
  if (options.onlyMp4 && !isMp4) {
    throw new Error("This server's stream could not be converted to MP4 — trying another server.");
  }

  // Clean up OPFS segment cache once the final episode file is assembled.
  if (segmentCache) {
    await segmentCache.clear(total);
  }

  const container: "mp4" | "ts" = isMp4 ? "mp4" : "ts";
  const video: EpisodeFile = {
    name: withSuffix(options.basename, suffix, container),
    blob: diskResult?.blob
      ? diskResult.blob
      : diskResult?.savedToDisk
        ? new Blob([], { type: "video/mp4" })
        : indexed
          ? new Blob([indexed as unknown as BlobPart], { type: "video/mp4" })
          : remuxed
            ? new Blob([remuxed as unknown as BlobPart], { type: "video/mp4" })
            : alreadyMp4
              ? new Blob(remainingChunks, { type: "video/mp4" })
              : new Blob(remainingChunks, { type: "video/mp2t" }),
    savedToDisk: diskResult?.savedToDisk,
    cleanup: diskResult?.cleanup,
  };

  const files: EpisodeFile[] = [video];

  // Subtitles travel beside the video under the same basename, which is what
  // players look for when they auto-load a track.
  if (options.subtitleUrl) {
    try {
      const response = await read(options.subtitleUrl);
      const vtt = shiftVtt(await response.text(), options.range ? wanted.start : 0);
      if (vtt.trim()) {
        files.push({
          name: withSuffix(options.basename, suffix, "vtt"),
          blob: new Blob([vtt], { type: "text/vtt" }),
        });
      }
    } catch {
      /* a missing subtitle file must not lose the video */
    }
  }

  return {
    files,
    bytes: diskResult?.bytes ?? received,
    segments: total,
    container,
    start: wanted.start,
    truncated: wanted.cut,
    height,
    sinkTier: diskResult?.tier ?? "memory",
    savedToDisk: diskResult?.savedToDisk ?? false,
    firstSegmentDispatchMs: firstSegmentDispatchMs ?? 0,
    tokenRefreshes,
    providerFailovers,
  };
}


/** Only the MegaPlay family publishes a readable source. */
export const canSaveEpisode = (embedUrl: string | null | undefined): boolean =>
  Boolean(embedUrl && /^https:\/\/(megaplay\.buzz|ani\.megaplay\.su)\//i.test(embedUrl));
