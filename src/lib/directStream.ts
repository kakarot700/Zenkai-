// ─────────────────────────────────────────────────────────────
//  Zero-Ad, Instant-Start Direct Stream Engine
//
//  Races all ad-free direct HLS extractors in parallel (MegaPlay, MegaVid,
//  Zokoanime, XXIKU across MAL & AniList IDs) in a single ultra-fast server
//  round trip, caches results for 4 minutes, prefetches the next episode, and
//  remembers which CDNs need the same-origin `/api/media` relay.
// ─────────────────────────────────────────────────────────────

import { resolveStream, type ResolveOptions } from "@/lib/megaplay";
import {
  pickHotBackup,
  rankEngines,
  readEngineTelemetry,
  recordAutoServerFailure,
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
  intro?: SkipSpan | null;
  outro?: SkipSpan | null;
  resolvedMs: number;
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
}

const DIRECT_ONLY_KEY = "otaku-direct-only";
const STREAM_CACHE_TTL_MS = 4 * 60_000;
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

const streamCache = new Map<string, { value: DirectStreamResult; at: number }>();
const inflightPrefetch = new Map<string, AbortController>();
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

export function recordDirectFailure(sourceId: string, now = Date.now()): void {
  const prev = hostHealth.get(sourceId) ?? { failures: 0, cooldownUntil: 0 };
  const failures = prev.failures + 1;
  hostHealth.set(sourceId, {
    failures,
    cooldownUntil: failures >= FAILURES_BEFORE_COOLDOWN ? now + HOST_COOLDOWN_MS : prev.cooldownUntil,
  });
  recordAutoServerFailure(sourceId, now);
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
  return {
    sourceId: next.sourceId,
    label: next.label,
    method: "api",
    playlist: next.playlist,
    tracks: next.tracks,
    intro: next.intro ?? current.intro ?? null,
    outro: next.outro ?? current.outro ?? null,
    resolvedMs: next.latencyMs ?? 1,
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
  streamCache.set(key, { value, at: now });
  if (streamCache.size > STREAM_CACHE_MAX) {
    const oldest = streamCache.keys().next().value;
    if (oldest) streamCache.delete(oldest);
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
  for (const controller of inflightPrefetch.values()) controller.abort();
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
        intro?: SkipSpan;
        outro?: SkipSpan;
        latencyMs?: number;
        backups?: HotBackupStream[];
      };
      if (!body?.ok || typeof body.playlist !== "string" || !body.playlist) return null;
      const backups: HotBackupStream[] = Array.isArray(body.backups)
        ? body.backups.filter((b) => Boolean(b && typeof b.playlist === "string" && b.playlist))
        : [];
      return {
        sourceId: body.sourceId || preferredId || "megaplay",
        label: body.label || getServer(body.sourceId || "megaplay").label,
        method: "api",
        playlist: body.playlist,
        tracks: Array.isArray(body.tracks) ? body.tracks : [],
        intro: body.intro ?? null,
        outro: body.outro ?? null,
        resolvedMs: typeof body.latencyMs === "number" ? body.latencyMs : Date.now() - started,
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
  signal: AbortSignal,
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
        intro: resolved.intro ?? null,
        outro: resolved.outro ?? null,
        resolvedMs: Date.now() - started,
      };
    }

    const res = await fetchApi(candidate.target, signal);
    if (!res.ok) return null;
    return {
      sourceId: candidate.id,
      label: candidate.label,
      method: "api",
      playlist: res.playlist,
      tracks: res.tracks,
      intro: res.intro ?? null,
      outro: res.outro ?? null,
      resolvedMs: Date.now() - started,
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
  } = options;

  if (!bypassCache) {
    const cached = getCachedDirectStream(ids, ep, lang, excludeIds);
    if (cached && (!preferredId || cached.sourceId === preferredId || !DIRECT_EXTRACTOR_SPECS[preferredId])) {
      return { winner: cached, tried: [cached.sourceId] };
    }
  }

  const candidates = directCandidatesFor(ids, ep, lang, { preferredId, excludeIds });
  if (!candidates.length || signal?.aborted) {
    return { winner: null, tried: [] };
  }

  // Ultra-fast browser path: 1 single HTTP round-trip server-side parallel race with EWMA ranking & hot backups.
  if (parallelRace && !fetchApi && !resolvePage && typeof window !== "undefined") {
    const raceController = new AbortController();
    const onParentAbort = () => raceController.abort();
    signal?.addEventListener("abort", onParentAbort, { once: true });
    const timer = setTimeout(() => raceController.abort(), timeoutMs);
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
    if (signal?.aborted) return { winner: null, tried: [] };
  }

  const activeResolvePage = resolvePage ?? resolveStream;
  const activeFetchApi = fetchApi ?? ((url: string, sig?: AbortSignal) => fetchSource(url, fetch, sig));

  // Sequential mode when parallelRace is disabled in Settings
  if (!parallelRace) {
    const seqBatch = candidates.slice(0, 6);
    const seqTried: string[] = [];
    const seqController = new AbortController();
    const onParentAbort = () => seqController.abort();
    signal?.addEventListener("abort", onParentAbort, { once: true });
    const timer = setTimeout(() => seqController.abort(), timeoutMs);
    try {
      for (const candidate of seqBatch) {
        if (seqController.signal.aborted) break;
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
        if (!seqController.signal.aborted) {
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

  const batch = candidates.slice(0, 4);
  const raceController = new AbortController();
  const onParentAbort = () => raceController.abort();
  signal?.addEventListener("abort", onParentAbort, { once: true });

  const tried = batch.map((c) => c.id);

  try {
    const winner = await new Promise<DirectStreamResult | null>((resolve) => {
      let settled = false;
      let pending = batch.length;

      const finish = (result: DirectStreamResult | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (result) {
          recordDirectSuccess(result.sourceId);
          setCachedDirectStream(ids, ep, lang, result);
          raceController.abort();
        }
        resolve(result);
      };

      const timer = setTimeout(() => {
        raceController.abort();
        finish(null);
      }, timeoutMs);

      raceController.signal.addEventListener(
        "abort",
        () => {
          if (!settled && signal?.aborted) finish(null);
        },
        { once: true }
      );

      for (const candidate of batch) {
        attemptCandidate(candidate, raceController.signal, activeResolvePage, activeFetchApi)
          .then((result) => {
            if (result) {
              finish(result);
              return;
            }
            if (!raceController.signal.aborted) {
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

    return { winner, tried };
  } finally {
    signal?.removeEventListener("abort", onParentAbort);
    raceController.abort();
  }
}

export function prefetchDirectStream(
  ids: NativeIds,
  ep: number | string | null,
  lang: StreamLang
): void {
  if (ep === null || ep === "") return;
  const key = directCacheKey(ids, ep, lang);
  if (getCachedDirectStream(ids, ep, lang) || inflightPrefetch.has(key)) return;

  const controller = new AbortController();
  inflightPrefetch.set(key, controller);
  void raceDirectStreams({
    ids,
    ep,
    lang,
    timeoutMs: 6_000,
    signal: controller.signal,
  }).finally(() => {
    inflightPrefetch.delete(key);
  });
}
