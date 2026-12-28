// ─────────────────────────────────────────────────────────────
//  Lazy-loaded AniSkip v2 Client
//
//  Dynamically imported after video metadata reports duration > 30s
//  so it stays out of the entry / WatchAnime chunks and never delays
//  stream startup or time-to-first-frame.
//
//  Uses BoundedTtlCache (LRU + TTL) for 2 GB RAM Android WebView safety
//  and deduplicates concurrent in-flight requests per cache key.
// ─────────────────────────────────────────────────────────────

import { BoundedTtlCache } from "@/lib/boundedCache";
import { createAbortController } from "@/lib/browserCompat";
import {
  skipMarkerDefaultLabel,
  type SkipMarker,
  type SkipMarkerType,
} from "@/lib/nativeSource";

const ANISKIP_API_BASE = "https://api.aniskip.com/v2/skip-times";
const ANISKIP_TYPES: readonly SkipMarkerType[] = ["op", "ed", "recap", "mixed-op", "mixed-ed"];
const VALID_TYPES = new Set<string>(ANISKIP_TYPES);

export const ANISKIP_CACHE_MAX_ENTRIES = 80;
export const ANISKIP_CACHE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 4_000;
const DURATION_BUCKET_SEC = 30;

const cache = new BoundedTtlCache<string, SkipMarker[]>(
  ANISKIP_CACHE_MAX_ENTRIES,
  ANISKIP_CACHE_TTL_MS
);
const inFlight = new Map<string, Promise<SkipMarker[]>>();

export interface FetchAniSkipOptions {
  malId: number;
  ep: number;
  duration?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export function aniSkipDurationBucket(duration?: number): number {
  if (typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0) {
    return 0;
  }
  return Math.max(DURATION_BUCKET_SEC, Math.round(duration / DURATION_BUCKET_SEC) * DURATION_BUCKET_SEC);
}

export function aniSkipCacheKey(malId: number, ep: number, duration?: number): string {
  return `${Math.floor(malId)}:${Math.floor(ep)}:${aniSkipDurationBucket(duration)}`;
}

export function buildAniSkipUrl(malId: number, ep: number, duration?: number): string {
  const safeMal = Math.floor(malId);
  const safeEp = Math.floor(ep);
  const epLen =
    typeof duration === "number" && Number.isFinite(duration) && duration > 0
      ? Math.round(duration)
      : 0;
  const queryParts: string[] = [];
  for (let i = 0; i < ANISKIP_TYPES.length; i += 1) {
    queryParts.push(`types=${encodeURIComponent(ANISKIP_TYPES[i])}`);
  }
  queryParts.push(`episodeLength=${epLen}`);
  return `${ANISKIP_API_BASE}/${safeMal}/${safeEp}?${queryParts.join("&")}`;
}

export function parseAniSkipResponse(payload: unknown, duration?: number): SkipMarker[] {
  if (!payload || typeof payload !== "object") return [];
  const record = payload as Record<string, unknown>;
  if (record.found !== true || !Array.isArray(record.results)) return [];

  const hasDuration = typeof duration === "number" && Number.isFinite(duration) && duration > 0;
  const maxEnd = hasDuration ? duration : 86_400;
  const markers: SkipMarker[] = [];

  for (let i = 0; i < record.results.length; i += 1) {
    const item = record.results[i];
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    const rawType = typeof entry.skipType === "string" ? entry.skipType : "";
    if (!VALID_TYPES.has(rawType)) continue;
    const type = rawType as SkipMarkerType;

    const interval = entry.interval;
    if (!interval || typeof interval !== "object") continue;
    const span = interval as Record<string, unknown>;
    const rawStart = Number(span.startTime);
    const rawEnd = Number(span.endTime);

    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue;
    if (rawStart < 0 || rawEnd <= rawStart || rawEnd > 86_400) continue;
    if (hasDuration && rawStart >= maxEnd) continue;

    const clampedEnd = hasDuration ? Math.min(rawEnd, maxEnd) : rawEnd;
    if (clampedEnd <= rawStart + 1) continue;

    markers.push({
      type,
      start: rawStart,
      end: clampedEnd,
      label: skipMarkerDefaultLabel(type),
      source: "aniskip",
    });
  }

  markers.sort((a, b) => a.start - b.start || a.end - b.end);
  return markers;
}

export function clearAniSkipCache(): void {
  cache.clear();
  inFlight.clear();
}

export function getAniSkipCacheSize(): number {
  return cache.size;
}

function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined, fallback: T): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(fallback);
  return new Promise<T>((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      resolve(fallback);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(fallback);
      }
    );
  });
}

/**
 * Fetches skip markers from AniSkip v2 with bounded LRU+TTL caching (including
 * negative 404 / found:false hits) and concurrent in-flight deduplication.
 * Never throws: network errors, CORS blocks, timeouts, 404, and 429 return `[]`.
 */
export async function fetchAniSkipMarkers(options: FetchAniSkipOptions): Promise<SkipMarker[]> {
  const { malId, ep, duration, signal, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch } = options;

  if (!Number.isFinite(malId) || malId <= 0 || !Number.isFinite(ep) || ep <= 0) {
    return [];
  }
  if (signal && signal.aborted) {
    return [];
  }

  const key = aniSkipCacheKey(malId, ep, duration);
  const cached = cache.get(key);
  if (cached !== undefined) {
    return cached;
  }

  const existing = inFlight.get(key);
  if (existing) {
    return awaitWithSignal(existing, signal, []);
  }

  const url = buildAniSkipUrl(malId, ep, duration);

  const requestPromise = (async (): Promise<SkipMarker[]> => {
    const controller = createAbortController();
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            controller.abort();
          }, timeoutMs)
        : null;

    try {
      const response = await fetchImpl(url, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: controller.signal,
        credentials: "omit",
        mode: "cors",
      });

      if (response.status === 404) {
        cache.set(key, []);
        return [];
      }

      if (!response.ok) {
        // Rate limits (429) and 5xx are transient — treat as silent no-op without caching.
        return [];
      }

      const json: unknown = await response.json();
      const markers = parseAniSkipResponse(json, duration);
      cache.set(key, markers);
      return markers;
    } catch {
      return [];
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
      inFlight.delete(key);
    }
  })();

  inFlight.set(key, requestPromise);
  return awaitWithSignal(requestPromise, signal, []);
}
