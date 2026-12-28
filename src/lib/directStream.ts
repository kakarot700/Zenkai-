// ─────────────────────────────────────────────────────────────
//  Zero-Ad, Instant-Start Direct Stream Engine
//
//  Races all ad-free direct HLS extractors in parallel (MegaPlay, MegaVid,
//  Zokoanime, XXIKU across MAL & AniList IDs) in a single ultra-fast server
//  round trip, caches results for 4 minutes, prefetches the next episode, and
//  remembers which CDNs need the same-origin `/api/media` relay.
// ─────────────────────────────────────────────────────────────

import { setBoundedMapEntry } from "@/lib/boundedCache";
import { createAbortController, type CompatAbortController } from "@/lib/browserCompat";
import { resolveStream, type ResolveOptions } from "@/lib/megaplay";
import {
  isPlayableManifestProbe,
  pickHotBackup,
  rankEngines,
  readEngineTelemetry,
  recordAutoServerSuccess,
  resetAutoServerTelemetry,
  type HotBackupStream,
} from "@/lib/autoServer";
import {
  DIRECT_EXTRACTOR_SPECS,
  fetchSource,
  sourceRequest,
  type NativeIds,
  type SkipSpan,
} from "@/lib/nativeSource";
import { getServer, type StreamLang } from "@/server/stream";
import type { Variant } from "./hls.js";
import { normalizeVariants, setCachedMasterManifest } from "./hlsManifestCache.js";
import { apiUrl, isCrossOriginApi } from "./apiOrigin.js";

export interface DirectCandidate {
  id: string;
  label: string;
  method: "page" | "api";
  target: string;
}

export interface DirectStreamResult {
  sourceId: string;
  label: string;
  method: "page" | "api";
  playlist: string;
  tracks: { url: string; label: string }[];
  thumbnails?: string | null;
  intro?: SkipSpan | null;
  outro?: SkipSpan | null;
  resolvedMs: number;
  /** Pre-parsed HLS master variants for 0ms quality discovery in player & download sheet */
  variants?: Variant[];
  /** Pre-verified hot-standby backup engines ready for <100ms mid-episode failover */
  backups?: HotBackupStream[];
}

export interface DirectRaceOutcome {
  winner: DirectStreamResult | null;
  tried: string[];
}

export interface DirectRaceOptions {
  ids: NativeIds;
  ep: number | string;
  lang: StreamLang;
  /** Optional preferred native server ID (e.g. when the user pinned MegaVid or Zokoanime) */
  preferredId?: string | null;
  /** Direct source IDs that already failed playback for this episode */
  excludeIds?: string[];
  /** Hard race timeout in milliseconds (default 8000ms) */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Bypass the episode cache (e.g. after a fatal CDN failure or Rescan) */
  bypassCache?: boolean;
  /** When true (default), race engines concurrently; when false, try sequentially. */
  parallelRace?: boolean;
  /** Dependency injection for unit tests */
  resolvePage?: (url: string, opts?: ResolveOptions) => ReturnType<typeof resolveStream>;
  fetchApi?: (url: string, signal?: AbortSignal) => ReturnType<typeof fetchSource>;
  verifyCachedPlaylist?: (url: string, signal?: AbortSignal) => Promise<boolean>;
  now?: number;
}

const DIRECT_ONLY_KEY = "otaku-direct-only";
const STREAM_CACHE_TTL_MS = 4 * 60_000;
/** Short freshness window during which warm client cache hits skip re-probing. */
export const STREAM_CACHE_FRESH_MS = 30_000;
/** Bounded concurrency per client-side fallback wave so mobile browsers don't open 19 sockets. */
export const CLIENT_FALLBACK_WAVE_SIZE = 4;
const STREAM_CACHE_MAX = 60;
const HOST_COOLDOWN_MS = 2 * 60_000;
const FAILURES_BEFORE_COOLDOWN = 2;

const DEFAULT_RELAY_HOSTS = [
  "megavid.buzz",
  "megavid.se",
  "ani.megaplay.su",
  "kuroko.cc",
  "mysubsplay.com",
  "sssrr.org",
  "g6erz.theforgottenchapter.org",
  "midnightarchives.org",
  "dramahot.top",
  "drama1.cfd",
  "media.hianimetv.ch",
];
const relayHosts = new Set<string>(DEFAULT_RELAY_HOSTS);

const streamCache = new Map<string, { value: DirectStreamResult; at: number; verifiedAt: number }>();
interface InflightPrefetchEntry {
  controller: CompatAbortController;
  promise: Promise<DirectRaceOutcome>;
}
const inflightPrefetch = new Map<string, InflightPrefetchEntry>();
const hostHealth = new Map<string, { failures: number; cooldownUntil: number }>();

export function directCacheKey(ids: NativeIds, ep: number | string, lang: StreamLang): string {
  return `${ids.malId ?? ""}:${ids.aniListId ?? ""}:${ep}:${lang}`;
}

/**
 * Default Strict Ad-Free Mode ON (`true`) so visitors never encounter popup or
 * redirect iframes unless they explicitly opt out in Settings.
 */
export function getDirectOnlyMode(): boolean {
  try {
    return localStorage.getItem(DIRECT_ONLY_KEY) !== "0";
  } catch {
    return true;
  }
}

export function saveDirectOnlyMode(enabled: boolean): void {
  try {
    localStorage.setItem(DIRECT_ONLY_KEY, enabled ? "1" : "0");
  } catch {
    /* ignore */
  }
}

export function hostNeedsRelay(url: string): boolean {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    for (const host of relayHosts) {
      if (hostname === host || hostname.endsWith(`.${host}`)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function markHostNeedsRelay(url: string): void {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    if (hostname) relayHosts.add(hostname);
  } catch {
    /* ignore */
  }
}

const MAX_HOST_HEALTH_ENTRIES = 64;

export function recordDirectFailure(sourceId: string, now = Date.now()): void {
  const prev = hostHealth.get(sourceId) ?? { failures: 0, cooldownUntil: 0 };
  const failures = prev.failures + 1;
  setBoundedMapEntry(
    hostHealth,
    sourceId,
    {
      failures,
      cooldownUntil: failures >= FAILURES_BEFORE_COOLDOWN ? now + HOST_COOLDOWN_MS : prev.cooldownUntil,
    },
    MAX_HOST_HEALTH_ENTRIES
  );
}

export function recordDirectSuccess(sourceId: string, latencyMs = 300, now = Date.now()): void {
  hostHealth.delete(sourceId);
  recordAutoServerSuccess(sourceId, latencyMs, now);
}

export function isDirectCoolingDown(sourceId: string, now = Date.now()): boolean {
  const entry = hostHealth.get(sourceId);
  if (!entry) return false;
  if (entry.cooldownUntil > now) return true;
  if (entry.cooldownUntil > 0) hostHealth.delete(sourceId);
  return false;
}

/**
 * Promote the next verified hot-standby backup engine in <1ms without any network
 * round trip, keeping the remaining backups attached for multi-stage resilience.
 */
export function promoteHotBackup(
  current: DirectStreamResult,
  excludeIds: string[] = []
): DirectStreamResult | null {
  const blocked = [...excludeIds, current.sourceId];
  const next = pickHotBackup(current.backups, blocked);
  if (!next) return null;
  const remainingBackups = (current.backups ?? []).filter(
    (b) => b.sourceId !== next.sourceId && !blocked.includes(b.sourceId)
  );
  if (next.variants?.length) {
    setCachedMasterManifest(next.playlist, next.variants);
  }
  return {
    sourceId: next.sourceId,
    label: next.label,
    method: "api",
    playlist: next.playlist,
    tracks: next.tracks,
    thumbnails: next.thumbnails ?? current.thumbnails ?? null,
    intro: next.intro ?? current.intro ?? null,
    outro: next.outro ?? current.outro ?? null,
    resolvedMs: next.latencyMs ?? 1,
    ...(next.variants?.length ? { variants: next.variants } : {}),
    backups: remainingBackups,
  };
}

export function getCachedDirectStream(
  ids: NativeIds,
  ep: number | string,
  lang: StreamLang,
  excludeIds: string[] = [],
  now = Date.now()
): DirectStreamResult | null {
  const key = directCacheKey(ids, ep, lang);
  const hit = streamCache.get(key);
  if (!hit) return null;
  if (now - hit.at >= STREAM_CACHE_TTL_MS) {
    streamCache.delete(key);
    return null;
  }
  if (excludeIds.includes(hit.value.sourceId)) {
    // Check if a verified hot-standby backup inside the cached entry is still valid!
    const promoted = promoteHotBackup(hit.value, excludeIds);
    return promoted;
  }
  return hit.value;
}

export function setCachedDirectStream(
  ids: NativeIds,
  ep: number | string,
  lang: StreamLang,
  value: DirectStreamResult,
  now = Date.now()
): void {
  const key = directCacheKey(ids, ep, lang);
  setBoundedMapEntry(streamCache, key, { value, at: now, verifiedAt: now }, STREAM_CACHE_MAX);
}

async function verifyClientPlaylistAlive(
  playlistUrl: string,
  signal?: AbortSignal
): Promise<boolean> {
  const probeController = createAbortController();
  const onAbort = () => probeController.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => probeController.abort(), 2_500);

  const checkResponse = async (res: Response): Promise<boolean> => {
    if (res.type === "opaque" || (res.status !== 200 && res.status !== 206)) {
      await res.body?.cancel().catch(() => undefined);
      return false;
    }
    const ct = res.headers.get("content-type") ?? "";
    const reader = res.body?.getReader();
    let snippet = "";
    if (reader) {
      try {
        const { value } = await reader.read();
        if (value) {
          snippet = new TextDecoder("utf-8", { fatal: false }).decode(value.subarray(0, 512));
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    }
    return isPlayableManifestProbe(res.status, ct, snippet);
  };

  try {
    const useRelayFirst = hostNeedsRelay(playlistUrl);
    if (!useRelayFirst) {
      try {
        const direct = await fetch(playlistUrl, {
          method: "GET",
          mode: "cors",
          cache: "no-store",
          signal: probeController.signal,
        });
        if (await checkResponse(direct)) return true;
        if (direct.status === 404 || direct.status === 410 || direct.status === 403) {
          return false;
        }
      } catch {
        // Likely CORS-blocked; try same-origin media relay below
      }
    }

    const relayUrl = apiUrl(`/api/media?u=${encodeURIComponent(playlistUrl)}`);
    const relayed = await fetch(relayUrl, {
      method: "GET",
      cache: "no-store",
      credentials: isCrossOriginApi() ? "omit" : "same-origin",
      signal: probeController.signal,
    });
    return await checkResponse(relayed);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export function invalidateCachedDirectStream(
  ids: NativeIds,
  ep: number | string,
  lang: StreamLang
): void {
  streamCache.delete(directCacheKey(ids, ep, lang));
}

export function clearDirectStreamCache(): void {
  streamCache.clear();
  hostHealth.clear();
}

export function resetDirectStreamState(): void {
  streamCache.clear();
  hostHealth.clear();
  resetAutoServerTelemetry();
  relayHosts.clear();
  for (const host of DEFAULT_RELAY_HOSTS) relayHosts.add(host);
  for (const entry of inflightPrefetch.values()) entry.controller.abort();
  inflightPrefetch.clear();
}

/** All 10 independent ad-free streaming engines shown inside the Own Player HUD. */
export const DIRECT_ENGINE_CHOICES: { id: string; label: string; hint: string }[] = [
  { id: "auto", label: "Auto (Smart Race)", hint: "Verified 10-engine race + instant backup" },
  { id: "megaplay", label: "MegaPlay HD", hint: "Primary HLS · Subtitles" },
  { id: "kuroko", label: "Kuroko", hint: "1080p HLS · Multi-audio" },
  { id: "megavid", label: "MegaVid", hint: "Direct HLS · Chapters" },
  { id: "zoko", label: "Zokoanime", hint: "Fast backup HLS" },
  { id: "xxiku", label: "XXIKU", hint: "AniList mirror pool" },
  { id: "vidhawk", label: "VidHawk", hint: "Flow & Zuri direct HLS" },
  { id: "tryembed", label: "TryEmbed", hint: "Direct HLS extractor" },
  { id: "vidnest", label: "VidNest", hint: "Pahe & AniList direct HLS" },
  { id: "aniembed", label: "AniEmbed", hint: "Direct stream mirror" },
  { id: "babastream", label: "BabaStream", hint: "MAL direct stream" },
  { id: "vidy", label: "Vidy", hint: "Subbed direct mirror" },
];

const DEFAULT_DIRECT_ORDER: { id: string; method: "page" | "api" }[] = [
  { id: "megaplay", method: "api" },
  { id: "kuroko", method: "api" },
  { id: "megavid", method: "api" },
  { id: "zoko", method: "api" },
  { id: "xxiku", method: "api" },
  { id: "vidhawk", method: "api" },
  { id: "tryembed", method: "api" },
  { id: "vidnest", method: "api" },
  { id: "aniembed", method: "api" },
  { id: "babastream", method: "api" },
  { id: "vidy", method: "api" },
  { id: "megaplay-ani", method: "api" },
  { id: "megavid-ani", method: "api" },
  { id: "zoko-ani", method: "api" },
  { id: "xxiku-mal", method: "api" },
  { id: "vidhawk-ani", method: "api" },
  { id: "tryembed-mal", method: "api" },
  { id: "vidnest-animepahe", method: "api" },
  { id: "megaplay-mirror", method: "api" },
];

export function directCandidatesFor(
  ids: NativeIds,
  ep: number | string | null,
  lang: StreamLang,
  options: { preferredId?: string | null; excludeIds?: string[]; now?: number } = {}
): DirectCandidate[] {
  if (ep === null || ep === "") return [];
  const excluded = new Set(options.excludeIds ?? []);
  const now = options.now ?? Date.now();

  const map = new Map<string, DirectCandidate>();
  const availableIds: string[] = [];
  for (const entry of DEFAULT_DIRECT_ORDER) {
    if (excluded.has(entry.id)) continue;
    const spec = DIRECT_EXTRACTOR_SPECS[entry.id];
    if (!spec) continue;
    if (entry.method === "page") {
      const server = getServer(entry.id);
      const url = server.build(ids, ep, lang);
      if (!url) continue;
      map.set(entry.id, { id: entry.id, label: server.label, method: "page", target: url });
      availableIds.push(entry.id);
    } else {
      const req = sourceRequest(spec, ids, ep, lang, { fast: true });
      if (!req) continue;
      const server = getServer(entry.id);
      map.set(entry.id, { id: entry.id, label: server.label, method: "api", target: req });
      availableIds.push(entry.id);
    }
  }

  const ranked = rankEngines(availableIds, readEngineTelemetry(), {
    preferredId: options.preferredId,
    excludeIds: options.excludeIds,
    now,
  });

  // Also ensure any session-cooled hosts sink behind healthy engines
  ranked.sort((a, b) => {
    if (options.preferredId) {
      if (a === options.preferredId && b !== options.preferredId) return -1;
      if (b === options.preferredId && a !== options.preferredId) return 1;
    }
    const aCool = isDirectCoolingDown(a, now) ? 1 : 0;
    const bCool = isDirectCoolingDown(b, now) ? 1 : 0;
    return aCool - bCool;
  });

  return ranked.map((id) => map.get(id)!).filter(Boolean);
}

/** Single-HTTP-request server-side parallel race for minimal latency in browsers. */
async function tryServerRace(
  ids: NativeIds,
  ep: number | string,
  lang: StreamLang,
  preferredId: string | null,
  excludeIds: string[],
  rankedOrder: string[],
  signal?: AbortSignal
): Promise<DirectStreamResult | null> {
  const started = Date.now();
  const params = new URLSearchParams({
    mode: "race",
    ep: String(ep),
    lang,
  });
  if (ids.malId) params.set("mal", String(ids.malId));
  if (ids.aniListId) params.set("ani", String(ids.aniListId));
  if (preferredId && DIRECT_EXTRACTOR_SPECS[preferredId]) params.set("pref", preferredId);
  if (excludeIds.length) params.set("exclude", excludeIds.join(","));
  if (rankedOrder.length) params.set("order", rankedOrder.join(","));

  const requestUrl = apiUrl(`/api/source?${params.toString()}`);
  const fetchInit: RequestInit = {
    signal,
    headers: { accept: "application/json" },
    ...(isCrossOriginApi() ? { credentials: "omit", mode: "cors" } : {}),
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (signal?.aborted) return null;
    try {
      const res = await fetch(requestUrl, fetchInit);
      if (res.status >= 500 && attempt === 0 && !signal?.aborted) {
        await new Promise((r) => setTimeout(r, 260));
        continue;
      }
      if (!res.ok) return null;
      const body = (await res.json()) as {
        ok?: boolean;
        sourceId?: string;
        label?: string;
        playlist?: string;
        tracks?: { url: string; label: string }[];
        thumbnails?: string | null;
        intro?: SkipSpan;
        outro?: SkipSpan;
        latencyMs?: number;
        variants?: Variant[];
        backups?: HotBackupStream[];
      };
      if (!body?.ok || typeof body.playlist !== "string" || !body.playlist) return null;
      const backups: HotBackupStream[] = Array.isArray(body.backups)
        ? body.backups.filter((b) => Boolean(b && typeof b.playlist === "string" && b.playlist))
        : [];
      const variants = Array.isArray(body.variants) ? normalizeVariants(body.variants) : [];
      if (variants.length) {
        setCachedMasterManifest(body.playlist, variants);
      }
      for (const backup of backups) {
        if (Array.isArray(backup.variants) && backup.variants.length) {
          setCachedMasterManifest(backup.playlist, backup.variants);
        }
      }
      const thumbnails =
        typeof body.thumbnails === "string" && /^https:\/\//i.test(body.thumbnails.trim())
          ? body.thumbnails.trim()
          : null;
      return {
        sourceId: body.sourceId || preferredId || "megaplay",
        label: body.label || getServer(body.sourceId || "megaplay").label,
        method: "api",
        playlist: body.playlist,
        tracks: Array.isArray(body.tracks) ? body.tracks : [],
        thumbnails,
        intro: body.intro ?? null,
        outro: body.outro ?? null,
        resolvedMs: typeof body.latencyMs === "number" ? body.latencyMs : Date.now() - started,
        ...(variants.length ? { variants } : {}),
        backups,
      };
    } catch {
      if (attempt === 0 && !signal?.aborted) {
        await new Promise((r) => setTimeout(r, 260));
        continue;
      }
      return null;
    }
  }
  return null;
}

async function attemptCandidate(
  candidate: DirectCandidate,
  signal: AbortSignal | undefined,
  resolvePage: (url: string, opts?: ResolveOptions) => ReturnType<typeof resolveStream>,
  fetchApi: (url: string, sig?: AbortSignal) => ReturnType<typeof fetchSource>
): Promise<DirectStreamResult | null> {
  const started = Date.now();
  try {
    if (candidate.method === "page") {
      const resolved = await resolvePage(candidate.target, { signal });
      if (!resolved?.playlist) return null;
      return {
        sourceId: candidate.id,
        label: candidate.label,
        method: "page",
        playlist: resolved.playlist,
        tracks: resolved.tracks,
        thumbnails: resolved.thumbnails ?? null,
        intro: resolved.intro ?? null,
        outro: resolved.outro ?? null,
        resolvedMs: Date.now() - started,
      };
    }

    const res = await fetchApi(candidate.target, signal);
    if (!res.ok) return null;
    if (res.variants?.length) {
      setCachedMasterManifest(res.playlist, res.variants);
    }
    return {
      sourceId: candidate.id,
      label: candidate.label,
      method: "api",
      playlist: res.playlist,
      tracks: res.tracks,
      thumbnails: res.thumbnails ?? null,
      intro: res.intro ?? null,
      outro: res.outro ?? null,
      resolvedMs: Date.now() - started,
      ...(res.variants?.length ? { variants: res.variants } : {}),
    };
  } catch {
    return null;
  }
}

export async function raceDirectStreams(options: DirectRaceOptions): Promise<DirectRaceOutcome> {
  const {
    ids,
    ep,
    lang,
    preferredId = null,
    excludeIds = [],
    timeoutMs = 14_000,
    signal,
    bypassCache = false,
    parallelRace = true,
    resolvePage,
    fetchApi,
    verifyCachedPlaylist,
    now = Date.now(),
  } = options;

  // Single unified deadline across cache verification, server-side race, client
  // wave/sequential fallback, and opt-in Wave 3 adapters so total wait <= timeoutMs.
  const raceDeadline = Date.now() + Math.max(0, timeoutMs);

  if (!bypassCache) {
    const key = directCacheKey(ids, ep, lang);
    const hit = streamCache.get(key);
    if (hit) {
      if (now - hit.at >= STREAM_CACHE_TTL_MS) {
        streamCache.delete(key);
      } else {
        const cached = excludeIds.includes(hit.value.sourceId)
          ? promoteHotBackup(hit.value, excludeIds)
          : hit.value;
        if (cached && (!preferredId || cached.sourceId === preferredId || !DIRECT_EXTRACTOR_SPECS[preferredId])) {
          if (now - hit.verifiedAt < STREAM_CACHE_FRESH_MS) {
            return { winner: cached, tried: [cached.sourceId] };
          }
          const verifyBudgetMs = Math.min(2_500, Math.max(0, raceDeadline - Date.now()));
          if (verifyBudgetMs > 0) {
            const verifyCtrl = createAbortController();
            const onParentAbort = () => verifyCtrl.abort();
            signal?.addEventListener("abort", onParentAbort, { once: true });
            const verifyTimer = setTimeout(() => verifyCtrl.abort(), verifyBudgetMs);
            try {
              const verifier = verifyCachedPlaylist ?? verifyClientPlaylistAlive;
              const alive = await verifier(cached.playlist, verifyCtrl.signal);
              if (alive) {
                hit.verifiedAt = now;
                return { winner: cached, tried: [cached.sourceId] };
              }
            } catch {
              // Fall through to fresh race within remaining deadline
            } finally {
              clearTimeout(verifyTimer);
              signal?.removeEventListener("abort", onParentAbort);
            }
          }
          // Evict expired signed CDN URL immediately so we fall through to a fresh race.
          streamCache.delete(key);
        }
      }
    }

    // Join an already-in-flight prefetch promise for this exact episode+lang
    // instead of issuing a duplicate network request on navigation.
    if (!preferredId && excludeIds.length === 0) {
      const inflight = inflightPrefetch.get(key);
      if (inflight) {
        if (signal?.aborted) return { winner: null, tried: [] };
        const joinBudgetMs = Math.max(0, raceDeadline - Date.now());
        if (joinBudgetMs <= 0) return { winner: null, tried: [] };
        return new Promise<DirectRaceOutcome>((resolve) => {
          let settled = false;
          const finish = (res: DirectRaceOutcome) => {
            if (settled) return;
            settled = true;
            clearTimeout(joinTimer);
            signal?.removeEventListener("abort", onAbort);
            resolve(res);
          };
          const onAbort = () => finish({ winner: null, tried: [] });
          const joinTimer = setTimeout(() => finish({ winner: null, tried: [] }), joinBudgetMs);
          signal?.addEventListener("abort", onAbort, { once: true });
          inflight.promise
            .then((outcome) => {
              finish(signal?.aborted ? { winner: null, tried: [] } : outcome);
            })
            .catch(() => {
              finish({ winner: null, tried: [] });
            });
        });
      }
    }
  }

  const candidates = directCandidatesFor(ids, ep, lang, { preferredId, excludeIds });
  if (!candidates.length || signal?.aborted || raceDeadline - Date.now() <= 0) {
    return { winner: null, tried: [] };
  }

  // Ultra-fast browser path: 1 single HTTP round-trip server-side parallel race with EWMA ranking & hot backups.
  if (parallelRace && !fetchApi && !resolvePage && typeof window !== "undefined") {
    const remainingForServerMs = Math.max(0, raceDeadline - Date.now());
    if (remainingForServerMs > 0) {
      const raceController = createAbortController();
      const onParentAbort = () => raceController.abort();
      signal?.addEventListener("abort", onParentAbort, { once: true });
      const serverRaceBudgetMs = Math.min(
        remainingForServerMs,
        Math.max(Math.min(4_000, remainingForServerMs), Math.floor(remainingForServerMs * 0.65))
      );
      const timer = setTimeout(() => raceController.abort(), serverRaceBudgetMs);
      try {
        const winner = await tryServerRace(
          ids,
          ep,
          lang,
          preferredId,
          excludeIds,
          candidates.map((c) => c.id),
          raceController.signal
        );
        if (winner) {
          recordDirectSuccess(winner.sourceId, winner.resolvedMs);
          setCachedDirectStream(ids, ep, lang, winner);
          return { winner, tried: [winner.sourceId] };
        }
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onParentAbort);
      }
    }
    if (signal?.aborted) return { winner: null, tried: [] };
  }

  const activeResolvePage = resolvePage ?? resolveStream;
  const activeFetchApi = fetchApi ?? ((url: string, sig?: AbortSignal) => fetchSource(url, fetch, sig));

  // Sequential mode when parallelRace is disabled in Settings — sweeps all eligible candidates
  if (!parallelRace) {
    const seqTried: string[] = [];
    const seqController = createAbortController();
    const onParentAbort = () => seqController.abort();
    signal?.addEventListener("abort", onParentAbort, { once: true });
    const seqBudgetMs = Math.max(0, raceDeadline - Date.now());
    if (seqBudgetMs <= 0) return { winner: null, tried: [] };
    const timer = setTimeout(() => seqController.abort(), seqBudgetMs);
    try {
      for (const candidate of candidates) {
        if (seqController.signal?.aborted) break;
        seqTried.push(candidate.id);
        const result = await attemptCandidate(
          candidate,
          seqController.signal,
          activeResolvePage,
          activeFetchApi
        );
        if (result) {
          recordDirectSuccess(result.sourceId, result.resolvedMs);
          setCachedDirectStream(ids, ep, lang, result);
          return { winner: result, tried: seqTried };
        }
        if (!seqController.signal?.aborted) {
          recordDirectFailure(candidate.id);
        }
      }
      return { winner: null, tried: seqTried };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onParentAbort);
      seqController.abort();
    }
  }

  // Wave-based bounded-concurrency fallback across all eligible candidates
  // using only the remaining budget from `raceDeadline`.
  const tried: string[] = [];
  const deadline = raceDeadline;

  for (let offset = 0; offset < candidates.length; offset += CLIENT_FALLBACK_WAVE_SIZE) {
    if (signal?.aborted) break;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;

    const wave = candidates.slice(offset, offset + CLIENT_FALLBACK_WAVE_SIZE);
    const remainingWaves = Math.ceil((candidates.length - offset) / CLIENT_FALLBACK_WAVE_SIZE);
    const waveTimeoutMs =
      remainingWaves > 1
        ? Math.min(remainingMs, Math.max(2_500, Math.floor(remainingMs / remainingWaves)))
        : remainingMs;

    tried.push(...wave.map((c) => c.id));
    const waveController = createAbortController();
    const onParentAbort = () => waveController.abort();
    signal?.addEventListener("abort", onParentAbort, { once: true });

    try {
      const winner = await new Promise<DirectStreamResult | null>((resolve) => {
        let settled = false;
        let pending = wave.length;

        const finish = (result: DirectStreamResult | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (result) {
            recordDirectSuccess(result.sourceId, result.resolvedMs);
            setCachedDirectStream(ids, ep, lang, result);
            waveController.abort();
          }
          resolve(result);
        };

        const timer = setTimeout(() => {
          waveController.abort();
          finish(null);
        }, waveTimeoutMs);

        waveController.signal?.addEventListener(
          "abort",
          () => {
            if (!settled && signal?.aborted) finish(null);
          },
          { once: true }
        );

        for (const candidate of wave) {
          attemptCandidate(candidate, waveController.signal, activeResolvePage, activeFetchApi)
            .then((result) => {
              if (result) {
                finish(result);
                return;
              }
              if (!waveController.signal?.aborted) {
                recordDirectFailure(candidate.id);
              }
              pending -= 1;
              if (pending === 0) finish(null);
            })
            .catch(() => {
              pending -= 1;
              if (pending === 0) finish(null);
            });
        }
      });

      if (winner) {
        return { winner, tried };
      }
    } finally {
      signal?.removeEventListener("abort", onParentAbort);
      waveController.abort();
    }
  }

  // Opt-in Wave 3 External Adapters fallback (lazy-loaded only when Wave 1/2 had no winner
  // AND remaining unified raceDeadline budget allows it).
  const wave3RemainingMs = raceDeadline - Date.now();
  if (!signal?.aborted && wave3RemainingMs > 150) {
    try {
      const { loadExternalAdaptersConfig, resolveWave3ExternalAdapters } = await import(
        "@/lib/externalAdapters"
      );
      const wave3Cfg = loadExternalAdaptersConfig();
      const anyWave3Enabled =
        (wave3Cfg.consumetEnabled && Boolean(wave3Cfg.consumetBaseUrl)) ||
        (wave3Cfg.tmdbEnabled && Boolean(wave3Cfg.tmdbBridgeUrl)) ||
        (wave3Cfg.userResolverEnabled && Boolean(wave3Cfg.userResolverUrlTemplate));
      const budgetAfterImportMs = raceDeadline - Date.now();
      if (anyWave3Enabled && budgetAfterImportMs > 100) {
        const externalResults = await resolveWave3ExternalAdapters({
          ids,
          ep,
          lang,
          config: wave3Cfg,
          timeoutMs: Math.min(5_000, budgetAfterImportMs),
          signal,
        });
        if (externalResults.length > 0) {
          const primary = externalResults[0];
          tried.push(primary.sourceId);
          const wave3Winner: DirectStreamResult = {
            sourceId: primary.sourceId,
            label: primary.label,
            method: "api",
            playlist: primary.playlist,
            tracks: primary.tracks,
            resolvedMs: primary.resolvedMs,
          };
          setCachedDirectStream(ids, ep, lang, wave3Winner);
          return { winner: wave3Winner, tried };
        }
      }
    } catch {
      /* Wave 3 adapters are strictly opt-in; never fail source resolution */
    }
  }

  return { winner: null, tried };
}

export function getInflightPrefetchPromise(
  ids: NativeIds,
  ep: number | string | null,
  lang: StreamLang
): Promise<DirectRaceOutcome> | null {
  if (ep === null || ep === "") return null;
  return inflightPrefetch.get(directCacheKey(ids, ep, lang))?.promise ?? null;
}

export function prefetchDirectStream(
  ids: NativeIds,
  ep: number | string | null,
  lang: StreamLang,
  options?: {
    signal?: AbortSignal;
    fetchApi?: DirectRaceOptions["fetchApi"];
    resolvePage?: DirectRaceOptions["resolvePage"];
  }
): () => void {
  if (ep === null || ep === "" || options?.signal?.aborted) return () => {};
  const key = directCacheKey(ids, ep, lang);
  if (getCachedDirectStream(ids, ep, lang)) return () => {};

  const existing = inflightPrefetch.get(key);
  if (existing) {
    if (options?.signal) {
      const onAbort = () => {
        existing.controller.abort();
        if (inflightPrefetch.get(key) === existing) inflightPrefetch.delete(key);
      };
      options.signal.addEventListener("abort", onAbort, { once: true });
      return () => {
        options.signal?.removeEventListener("abort", onAbort);
        onAbort();
      };
    }
    return () => {
      existing.controller.abort();
      if (inflightPrefetch.get(key) === existing) inflightPrefetch.delete(key);
    };
  }

  const controller = createAbortController();
  const onParentAbort = () => controller.abort();
  options?.signal?.addEventListener("abort", onParentAbort, { once: true });
  const entry: InflightPrefetchEntry = {
    controller,
    promise: Promise.resolve({ winner: null, tried: [] }),
  };
  // Set entry AFTER starting raceDirectStreams so the inner call doesn't self-join!
  const promise = raceDirectStreams({
    ids,
    ep,
    lang,
    timeoutMs: 6_000,
    signal: controller.signal,
    fetchApi: options?.fetchApi,
    resolvePage: options?.resolvePage,
  }).finally(() => {
    options?.signal?.removeEventListener("abort", onParentAbort);
    if (inflightPrefetch.get(key) === entry) {
      inflightPrefetch.delete(key);
    }
  });
  entry.promise = promise;
  inflightPrefetch.set(key, entry);

  return () => {
    options?.signal?.removeEventListener("abort", onParentAbort);
    controller.abort();
    if (inflightPrefetch.get(key) === entry) {
      inflightPrefetch.delete(key);
    }
  };
}
