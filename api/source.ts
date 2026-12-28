// ─────────────────────────────────────────────────────────────
//  Multi-server direct HLS stream extractor & parallel racer.
//
//  Answers "does this source have this episode, and what is its direct ad-free
//  HLS stream?" server-side, completely bypassing provider embed pages, popups,
//  and browser CORS preflight blocks.
//
//  Supports:
//    - Single-source query: /api/source?h=...&k=mal|ani&id=...&ep=...&lang=sub|dub[&fast=1]
//    - Single-round-trip parallel race: /api/source?mode=race&mal=...&ani=...&ep=...&lang=sub|dub[&pref=...&exclude=...]
//
//  Extractors:
//    - MegaPlay (megaplay.buzz, ani.megaplay.su): AES-decrypted /videojs/stream/getSources
//    - MegaVid (megavid.buzz): /{mal|ani}/{id}/{ep}/{lang}/source JSON + CDN reachability check
//    - Zokoanime (zokoanime.video): window.__P XOR-decoded stream JSON (skips ad scripts)
//    - XXIKU (player.xxiku.com): window.__D upstream stream list -> allowlisted direct host
// ─────────────────────────────────────────────────────────────

import type { IncomingMessage, ServerResponse } from "node:http";
import { applyCorsHeaders, handleCorsPreflight, isPublicHost, rateLimit } from "../src/server/guard.js";
import { fetchUpstream, upstreamHeaders } from "./media.js";
import { resolveStream } from "../src/lib/megaplay.js";
import {
  DIRECT_EXTRACTOR_SPECS,
  parseSourcePayload,
  providerApiUrl,
  type NativeSpec,
  type ResolvedSource,
} from "../src/lib/nativeSource.js";
import { isPlayableManifestProbe, selectFamilyDiverseWave1 } from "../src/lib/autoServer.js";
import { isMaster, parseMaster, type Variant } from "../src/lib/hls.js";
import {
  buildUniversalEmbedUrls,
  extractStreamsFromHtml,
  UNIVERSAL_PROVIDER_HOSTS,
} from "../src/lib/universalExtractor.js";

/** Every host allowed for server-side stream resolution. */
const HOSTS = new Set(Object.values(DIRECT_EXTRACTOR_SPECS).map((spec) => spec.host));

const ID = /^\d{1,9}$/;
const EPISODE = /^\d{1,5}(\.\d{1,2})?$/;
const ZOKO_XOR_KEY = "otaku-embed-v1";

/** Short-lived server cache for fast=1 and mode=race requests (4 min TTL). */
const CACHE_TTL_MS = 4 * 60_000;
/** Freshness window within which a warm cache hit is served without re-probing. */
export const CACHE_FRESH_MS = 30_000;
const CACHE_MAX = 250;

interface CacheEntry {
  value: ResolvedSource | null;
  reason?: "missing" | "unavailable";
  at: number;
  verifiedAt: number;
}

const sourceCache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<ExtractOutcome>>();

type ExtractOutcome =
  | { ok: true; source: ResolvedSource }
  | { ok: false; reason: "missing" | "unavailable" };

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  // `private`: the answer names a CDN URL that may be signed or IP-gated, so a
  // shared cache in front of the deployment must not replay it to someone else.
  res.setHeader("cache-control", status === 200 ? "private, max-age=240" : "no-store");
  res.end(JSON.stringify(body));
};

function cacheSet(key: string, outcome: ExtractOutcome, now = Date.now()): void {
  // Only cache successes or definitive "missing" results; transient failures stay retryable.
  if (!outcome.ok && outcome.reason !== "missing") return;
  sourceCache.set(key, {
    value: outcome.ok ? outcome.source : null,
    reason: outcome.ok ? undefined : outcome.reason,
    at: now,
    verifiedAt: now,
  });
  if (sourceCache.size > CACHE_MAX) {
    const oldest = sourceCache.keys().next().value;
    if (oldest) sourceCache.delete(oldest);
  }
}

export function clearSourceCache(): void {
  sourceCache.clear();
}

export function seedSourceCacheForTest(
  key: string,
  outcome: ExtractOutcome,
  timestamps: { at: number; verifiedAt: number }
): void {
  sourceCache.set(key, {
    value: outcome.ok ? outcome.source : null,
    reason: outcome.ok ? undefined : outcome.reason,
    at: timestamps.at,
    verifiedAt: timestamps.verifiedAt,
  });
}

async function getLiveCachedSource(
  key: string,
  refererHost: string,
  signal?: AbortSignal
): Promise<ExtractOutcome | null> {
  const hit = sourceCache.get(key);
  if (!hit) return null;
  const now = Date.now();
  if (now - hit.at >= CACHE_TTL_MS) {
    sourceCache.delete(key);
    return null;
  }
  if (!hit.value) {
    return { ok: false, reason: hit.reason ?? "unavailable" };
  }
  if (now - hit.verifiedAt < CACHE_FRESH_MS) {
    return { ok: true, source: hit.value };
  }
  const alive = await verifyPlayablePlaylist(hit.value.playlist, refererHost, signal);
  if (!alive) {
    sourceCache.delete(key);
    return null;
  }
  hit.verifiedAt = Date.now();
  return { ok: true, source: hit.value };
}

/** Decode Zokoanime's `window.__P` base64 + XOR payload safely without eval. */
export function decodeZokoPayload(encoded: string): unknown | null {
  try {
    const bytes = Buffer.from(encoded, "base64");
    const out = new Uint8Array(bytes.length);
    for (let i = 0; i < bytes.length; i += 1) {
      out[i] = bytes[i] ^ ZOKO_XOR_KEY.charCodeAt(i % ZOKO_XOR_KEY.length);
    }
    const text = new TextDecoder("utf-8", { fatal: false }).decode(out);
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function createLinkedAbortController(parent?: AbortSignal): {
  controller: AbortController;
  cleanup: () => void;
} {
  const controller = new AbortController();
  if (!parent) {
    return { controller, cleanup: () => undefined };
  }
  if (parent.aborted) {
    controller.abort(parent.reason);
    return { controller, cleanup: () => undefined };
  }
  const onAbort = () => controller.abort(parent.reason);
  parent.addEventListener("abort", onAbort, { once: true });
  return {
    controller,
    cleanup: () => parent.removeEventListener("abort", onAbort),
  };
}

/**
 * Run independent probes concurrently and return the first non-null result,
 * immediately aborting slower sibling probes via a linked child AbortController.
 */
async function raceFirstValid<T, R>(
  items: readonly T[],
  probe: (item: T, signal: AbortSignal) => Promise<R | null>,
  parentSignal?: AbortSignal
): Promise<R | null> {
  if (!items.length || parentSignal?.aborted) return null;
  const { controller, cleanup } = createLinkedAbortController(parentSignal);
  return new Promise<R | null>((resolve) => {
    let settled = false;
    let remaining = items.length;
    const onParentAbort = () => finish(null);
    const finish = (value: R | null) => {
      if (settled) return;
      settled = true;
      parentSignal?.removeEventListener("abort", onParentAbort);
      if (value !== null) {
        controller.abort();
      }
      cleanup();
      resolve(value);
    };
    parentSignal?.addEventListener("abort", onParentAbort, { once: true });
    for (const item of items) {
      Promise.resolve()
        .then(() => probe(item, controller.signal))
        .then((result) => {
          remaining -= 1;
          if (result !== null) {
            finish(result);
          } else if (remaining === 0) {
            finish(null);
          }
        })
        .catch(() => {
          remaining -= 1;
          if (remaining === 0) {
            finish(null);
          }
        });
    }
  });
}

/**
 * Validate up to `maxTracks` subtitle tracks concurrently while deduplicating
 * `isPublicHost` DNS lookups per hostname and preserving original track order.
 */
async function filterUsableTracks(
  tracks: readonly { url: string; label: string }[],
  maxTracks = 12
): Promise<{ url: string; label: string }[]> {
  const candidates = tracks.slice(0, maxTracks);
  if (!candidates.length) return [];

  const hostChecks = new Map<string, Promise<boolean>>();
  const checkHost = (hostname: string): Promise<boolean> => {
    const key = hostname.toLowerCase();
    let pending = hostChecks.get(key);
    if (!pending) {
      pending = isPublicHost(key);
      hostChecks.set(key, pending);
    }
    return pending;
  };

  const checked = await Promise.all(
    candidates.map(async (track) => {
      try {
        const parsed = new URL(track.url);
        if (parsed.protocol !== "https:") return null;
        return (await checkHost(parsed.hostname)) ? track : null;
      } catch {
        return null;
      }
    })
  );

  return checked.filter((track): track is { url: string; label: string } => track !== null);
}

async function filterUsableThumbnail(raw: string | null | undefined): Promise<string | null> {
  if (!raw || typeof raw !== "string") return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:") return null;
    return (await isPublicHost(parsed.hostname)) ? parsed.toString() : null;
  } catch {
    return null;
  }
}

/** Verify the extracted playlist URL points to a real public HTTPS host. */
async function isUsablePlaylist(playlistUrl: string): Promise<boolean> {
  try {
    const parsed = new URL(playlistUrl);
    if (parsed.protocol !== "https:") return false;
    return await isPublicHost(parsed.hostname);
  } catch {
    return false;
  }
}

export interface PlaylistProbeResult {
  playable: boolean;
  variants?: Variant[];
}

/**
 * Fast server-side pre-flight check confirming the extracted playlist actually
 * returns HTTP 200/206 with an `#EXTM3U` manifest (or valid video stream) rather
 * than a 403/404/Cloudflare HTML error page that would stall the player.
 * Also parses HLS master `#EXT-X-STREAM-INF` variants from the same response
 * bytes (0 extra RTTs) so the player and download sheet can display qualities
 * immediately on stream resolution.
 */
export async function probePlayablePlaylist(
  playlistUrl: string,
  refererHost?: string,
  signal?: AbortSignal
): Promise<PlaylistProbeResult> {
  if (signal?.aborted) return { playable: false };
  let currentUrl: URL;
  try {
    currentUrl = new URL(playlistUrl);
  } catch {
    return { playable: false };
  }
  const { controller: probeController, cleanup } = createLinkedAbortController(signal);
  const timer = setTimeout(() => probeController.abort(), 2_500);
  const MAX_REDIRECTS = 2;
  const MAX_PROBE_BYTES = 4096;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (probeController.signal.aborted) return { playable: false };
      if (currentUrl.protocol !== "https:" || !(await isPublicHost(currentUrl.hostname))) {
        return { playable: false };
      }
      const headers: Record<string, string> = {
        ...upstreamHeaders(currentUrl),
        range: "bytes=0-4095",
      };
      if (refererHost) {
        headers.referer = `${refererHost}/`;
        headers.origin = refererHost;
      }
      const response = await fetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: probeController.signal,
        headers,
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => undefined);
        if (!location || hop === MAX_REDIRECTS) return { playable: false };
        currentUrl = new URL(location, currentUrl);
        continue;
      }
      if (response.status !== 200 && response.status !== 206) {
        await response.body?.cancel().catch(() => undefined);
        return { playable: false };
      }
      const ct = response.headers.get("content-type") ?? "";
      // Read up to 4 KiB to verify `#EXTM3U` and extract master variants in 0 extra RTTs
      const reader = response.body?.getReader();
      let snippet = "";
      if (reader) {
        try {
          const chunks: Uint8Array[] = [];
          let total = 0;
          while (total < MAX_PROBE_BYTES) {
            const { value, done } = await reader.read();
            if (done || !value) break;
            const take = Math.min(value.byteLength, MAX_PROBE_BYTES - total);
            chunks.push(take === value.byteLength ? value : value.subarray(0, take));
            total += take;
            // For non-HLS binary streams, first chunk is enough
            if (chunks.length === 1 && !/mpegurl|text|plain|application\/octet-stream/i.test(ct)) {
              break;
            }
          }
          if (total > 0) {
            const merged = new Uint8Array(total);
            let offset = 0;
            for (const chunk of chunks) {
              merged.set(chunk, offset);
              offset += chunk.byteLength;
            }
            snippet = new TextDecoder("utf-8", { fatal: false }).decode(merged);
          }
        } finally {
          await reader.cancel().catch(() => undefined);
        }
      }
      const playable = isPlayableManifestProbe(response.status, ct, snippet.slice(0, 512));
      if (!playable) return { playable: false };
      const variants = isMaster(snippet) ? parseMaster(snippet, currentUrl.toString()) : [];
      return variants.length ? { playable: true, variants } : { playable: true };
    }
    return { playable: false };
  } catch {
    return { playable: false };
  } finally {
    clearTimeout(timer);
    cleanup();
  }
}

export async function verifyPlayablePlaylist(
  playlistUrl: string,
  refererHost?: string,
  signal?: AbortSignal
): Promise<boolean> {
  const result = await probePlayablePlaylist(playlistUrl, refererHost, signal);
  return result.playable;
}

function makeOriginScopedFetch(allowedHost: string): typeof fetch {
  return async (input, init) => {
    const nextUrl = new URL(String(input));
    if (nextUrl.origin !== allowedHost) {
      throw new Error("Cross-origin subrequest refused.");
    }
    if (!(await isPublicHost(nextUrl.hostname))) {
      throw new Error("Refused non-public host.");
    }
    return fetchUpstream(nextUrl, { method: init?.method ?? "GET", signal: init?.signal });
  };
}

async function resolveMegaPlayPage(
  host: string,
  streamPageUrl: string,
  signal?: AbortSignal,
  verifyManifest = true
): Promise<ExtractOutcome> {
  if (!(await isPublicHost(new URL(host).hostname))) {
    return { ok: false, reason: "unavailable" };
  }
  const safeFetch = makeOriginScopedFetch(host);
  try {
    const extracted = await resolveStream(streamPageUrl, {
      fetchImpl: safeFetch,
      cacheKeys: true,
      signal,
    });
    if (!extracted) return { ok: false, reason: "unavailable" };
    const probe = verifyManifest
      ? await probePlayablePlaylist(extracted.playlist, host, signal)
      : { playable: await isUsablePlaylist(extracted.playlist) };
    if (!probe.playable) {
      return { ok: false, reason: "unavailable" };
    }
    const safeThumbnails = await filterUsableThumbnail(extracted.thumbnails);
    return {
      ok: true,
      source: {
        playlist: extracted.playlist,
        tracks: extracted.tracks,
        ...(safeThumbnails ? { thumbnails: safeThumbnails } : {}),
        ...(extracted.intro ? { intro: extracted.intro } : {}),
        ...(extracted.outro ? { outro: extracted.outro } : {}),
        ...(probe.variants?.length ? { variants: probe.variants } : {}),
      },
    };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}

async function resolveMegaVid(
  host: string,
  keyed: "mal" | "ani",
  id: string,
  ep: string,
  lang: "sub" | "dub",
  signal?: AbortSignal
): Promise<ExtractOutcome> {
  const target = new URL(`${host}/${keyed}/${id}/${ep}/${lang}/source`);
  if (!(await isPublicHost(target.hostname))) {
    return { ok: false, reason: "unavailable" };
  }
  try {
    const response = await fetch(target, {
      method: "GET",
      redirect: "manual",
      signal,
      headers: {
        ...upstreamHeaders(target),
        referer: `${host}/${keyed}/${id}/${ep}/${lang}`,
        origin: host,
        "x-requested-with": "XMLHttpRequest",
        accept: "application/json, */*",
      },
    });
    if (response.status === 404 || response.status === 410) {
      return { ok: false, reason: "missing" };
    }
    if (!response.ok) return { ok: false, reason: "unavailable" };
    const parsed = parseSourcePayload(await response.json());
    const probe = parsed ? await probePlayablePlaylist(parsed.playlist, host, signal) : null;
    if (!parsed || !probe?.playable) {
      return { ok: false, reason: "unavailable" };
    }
    return {
      ok: true,
      source: probe.variants?.length ? { ...parsed, variants: probe.variants } : parsed,
    };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}

async function resolveZoko(
  host: string,
  keyed: "mal" | "ani",
  id: string,
  ep: string,
  lang: "sub" | "dub",
  signal?: AbortSignal
): Promise<ExtractOutcome> {
  const keySegment = keyed === "ani" ? "anilist" : "mal";
  const target = new URL(`${host}/stream/${keySegment}/${id}/${ep}/${lang}?autoplay=0`);
  if (!(await isPublicHost(target.hostname))) {
    return { ok: false, reason: "unavailable" };
  }
  try {
    const response = await fetchUpstream(target, { method: "GET", signal });
    if (response.status === 404 || response.status === 410) {
      return { ok: false, reason: "missing" };
    }
    if (!response.ok) return { ok: false, reason: "unavailable" };
    const html = await response.text();
    const match = html.match(/window\.__P\s*=\s*"([A-Za-z0-9+/=_-]+)"/);
    if (!match) return { ok: false, reason: "unavailable" };
    const payload = decodeZokoPayload(match[1]);
    const parsed = parseSourcePayload(payload);
    const probe = parsed ? await probePlayablePlaylist(parsed.playlist, host, signal) : null;
    if (!parsed || !probe?.playable) {
      return { ok: false, reason: "unavailable" };
    }
    return {
      ok: true,
      source: probe.variants?.length ? { ...parsed, variants: probe.variants } : parsed,
    };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}

async function resolveXxiku(
  host: string,
  keyed: "mal" | "ani",
  id: string,
  ep: string,
  lang: "sub" | "dub",
  signal?: AbortSignal
): Promise<ExtractOutcome> {
  const path = keyed === "mal" ? `/embed/anime/mal/${id}/${ep}/${lang}` : `/embed/anime/${id}/${ep}/${lang}`;
  const target = new URL(`${host}${path}`);
  if (!(await isPublicHost(target.hostname))) {
    return { ok: false, reason: "unavailable" };
  }
  try {
    const response = await fetchUpstream(target, { method: "GET", signal });
    if (response.status === 404 || response.status === 410) {
      return { ok: false, reason: "missing" };
    }
    if (!response.ok) return { ok: false, reason: "unavailable" };
    const html = await response.text();
    // Extract any allowlisted megaplay stream URL embedded inside window.__D
    const streamMatch = html.match(/https?:\\?\/\\?\/(megaplay\.buzz|ani\.megaplay\.su)\\?\/stream\\?\/[^"'\s\\<>]+/i);
    if (!streamMatch) return { ok: false, reason: "unavailable" };
    const cleanUrl = streamMatch[0].replace(/\\\//g, "/");
    const parsedUrl = new URL(cleanUrl);
    if (!HOSTS.has(parsedUrl.origin)) return { ok: false, reason: "unavailable" };
    return await resolveMegaPlayPage(parsedUrl.origin, parsedUrl.toString(), signal, true);
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}

/** Extract the best HLS stream & subtitles from Kuroko's multi-provider JSON API. */
export function parseKurokoPayload(payload: unknown, lang: "sub" | "dub"): ResolvedSource | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  if (!Array.isArray(record.servers) || !record.servers.length) return null;

  type KurokoServer = {
    name?: string;
    provider?: string;
    type?: string;
    url?: string;
    isM3U8?: boolean;
    thumbnails?: string;
    subs?: { url?: string; label?: string; lang?: string; kind?: string }[];
  };

  const servers = (record.servers as unknown[]).filter(
    (s): s is KurokoServer => Boolean(s && typeof s === "object" && typeof (s as KurokoServer).url === "string")
  );
  if (!servers.length) return null;

  const scoreServer = (s: KurokoServer): number => {
    const type = (s.type ?? "").toLowerCase();
    const name = (s.name ?? "").toLowerCase();
    const isHls = s.isM3U8 === true || String(s.url ?? "").startsWith("/p/");
    let score = isHls ? 100 : 10;
    if (lang === "sub") {
      if (type === "sub") score += 60;
      else if (type === "multi" && /japanese|jpn/i.test(name)) score += 25;
      else if (type === "dub") score -= 80;
    } else {
      if (type === "dub") score += 60;
      else if (type === "multi" && /english|eng/i.test(name)) score += 35;
      else if (type === "sub") score -= 80;
    }
    if (Array.isArray(s.subs) && s.subs.length > 0) score += 20;
    return score;
  };

  const ranked = [...servers].sort((a, b) => scoreServer(b) - scoreServer(a));
  const best = ranked[0];
  if (!best?.url || scoreServer(best) < 0) return null;

  let playlist: string;
  try {
    const resolved = new URL(best.url, "https://kuroko.cc/");
    if (resolved.protocol !== "https:") return null;
    playlist = resolved.toString();
  } catch {
    return null;
  }

  const tracks: { url: string; label: string }[] = [];
  let thumbnails: string | null = null;
  const rawThumb =
    (typeof best.thumbnails === "string" && best.thumbnails) ||
    (typeof record.thumbnails === "string" && record.thumbnails) ||
    null;
  if (rawThumb) {
    try {
      const resolvedThumb = new URL(rawThumb, "https://kuroko.cc/");
      if (resolvedThumb.protocol === "https:") thumbnails = resolvedThumb.toString();
    } catch {
      /* ignore malformed thumbnails */
    }
  }
  if (Array.isArray(best.subs)) {
    for (const sub of best.subs) {
      if (!sub?.url || typeof sub.url !== "string") continue;
      try {
        const rawUrl = new URL(sub.url, "https://kuroko.cc/");
        // Unwrap Kuroko's `/api/stream?url=https%3A%2F%2F...` subtitle proxy cleanly
        const inner = rawUrl.pathname.includes("/api/stream") ? rawUrl.searchParams.get("url") : null;
        const finalUrl = inner ? new URL(inner) : rawUrl;
        if (finalUrl.protocol !== "https:") continue;
        const kind = typeof sub.kind === "string" ? sub.kind.trim().toLowerCase() : "";
        if (kind === "thumbnails") {
          if (!thumbnails) thumbnails = finalUrl.toString();
          continue;
        }
        if (kind === "chapters") continue;
        tracks.push({
          url: finalUrl.toString(),
          label:
            (typeof sub.label === "string" && sub.label) ||
            (typeof sub.lang === "string" && sub.lang) ||
            "English",
        });
      } catch {
        /* ignore malformed track */
      }
    }
  }

  const meta = parseSourcePayload({
    source: playlist,
    intro: record.intro,
    outro: record.outro,
    chapters: record.chapters,
  });

  return {
    playlist,
    tracks,
    ...(thumbnails ? { thumbnails } : {}),
    ...(meta?.intro ? { intro: meta.intro } : {}),
    ...(meta?.outro ? { outro: meta.outro } : {}),
  };
}

async function resolveKuroko(
  host: string,
  id: string,
  ep: string,
  lang: "sub" | "dub",
  signal?: AbortSignal
): Promise<ExtractOutcome> {
  const target = new URL(`${host}/index.php?page=api.stream&id=${encodeURIComponent(id)}&ep=${encodeURIComponent(ep)}`);
  if (!(await isPublicHost(target.hostname))) {
    return { ok: false, reason: "unavailable" };
  }
  try {
    const response = await fetch(target, {
      method: "GET",
      redirect: "manual",
      signal,
      headers: {
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        referer: `${host}/embed/ani/${id}/${ep}/${lang}`,
        origin: host,
        "sec-fetch-site": "same-origin",
        "sec-fetch-mode": "cors",
        accept: "application/json, */*",
      },
    });
    if (response.status === 404 || response.status === 410) {
      return { ok: false, reason: "missing" };
    }
    if (!response.ok) return { ok: false, reason: "unavailable" };
    const parsed = parseKurokoPayload(await response.json(), lang);
    const probe = parsed ? await probePlayablePlaylist(parsed.playlist, host, signal) : null;
    if (!parsed || !probe?.playable) {
      return { ok: false, reason: "unavailable" };
    }
    // Verify unwrapped subtitle & storyboard hosts are also public (concurrently, deduplicated by host)
    const [safeTracks, safeThumbnails] = await Promise.all([
      filterUsableTracks(parsed.tracks, 12),
      filterUsableThumbnail(parsed.thumbnails),
    ]);
    return {
      ok: true,
      source: {
        ...parsed,
        tracks: safeTracks,
        ...(safeThumbnails ? { thumbnails: safeThumbnails } : { thumbnails: undefined }),
        ...(probe.variants?.length ? { variants: probe.variants } : {}),
      },
    };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}

async function resolveUniversalProvider(
  host: string,
  keyed: "mal" | "ani",
  id: string,
  ep: string,
  lang: "sub" | "dub",
  signal?: AbortSignal
): Promise<ExtractOutcome> {
  if (!UNIVERSAL_PROVIDER_HOSTS.has(host)) {
    return { ok: false, reason: "unavailable" };
  }
  const embedUrls = buildUniversalEmbedUrls(host, keyed, id, ep, lang).slice(0, 2);
  const hit = await raceFirstValid(
    embedUrls,
    async (rawUrl, embedSignal): Promise<ExtractOutcome | null> => {
      try {
        const target = new URL(rawUrl);
        if (!(await isPublicHost(target.hostname))) return null;
        const response = await fetchUpstream(target, { method: "GET", signal: embedSignal });
        if (response.status === 404 || response.status === 410 || !response.ok) {
          await response.body?.cancel().catch(() => undefined);
          return null;
        }
        const html = await response.text();
        if (embedSignal.aborted) return null;
        const extracted = extractStreamsFromHtml(html, host);

        const verifiedStream = await raceFirstValid(
          extracted.streams.slice(0, 4),
          async (streamUrl, streamSignal) => {
            const probe = await probePlayablePlaylist(streamUrl, host, streamSignal);
            return probe.playable ? { streamUrl, variants: probe.variants } : null;
          },
          embedSignal
        );
        if (verifiedStream) {
          const [safeTracks, safeThumbnails] = await Promise.all([
            filterUsableTracks(extracted.tracks, 12),
            filterUsableThumbnail(extracted.thumbnails),
          ]);
          return {
            ok: true,
            source: {
              playlist: verifiedStream.streamUrl,
              tracks: safeTracks,
              ...(safeThumbnails ? { thumbnails: safeThumbnails } : {}),
              ...(extracted.intro ? { intro: extracted.intro } : {}),
              ...(extracted.outro ? { outro: extracted.outro } : {}),
              ...(verifiedStream.variants?.length ? { variants: verifiedStream.variants } : {}),
            },
          };
        }

        // Bounded 1-hop concurrent follow for allowlisted nested direct providers when direct streams fail
        const nestedOutcome = await raceFirstValid(
          extracted.nestedEmbeds.slice(0, 2),
          async (nestedUrl, nestedSignal): Promise<ExtractOutcome | null> => {
            const parsedNested = new URL(nestedUrl);
            if (!HOSTS.has(parsedNested.origin)) return null;
            let nested: ExtractOutcome | null = null;
            if (
              parsedNested.origin === "https://megaplay.buzz" ||
              parsedNested.origin === "https://ani.megaplay.su"
            ) {
              nested = await resolveMegaPlayPage(parsedNested.origin, parsedNested.toString(), nestedSignal, true);
            } else if (parsedNested.origin === "https://megavid.buzz") {
              nested = await resolveMegaVid(parsedNested.origin, keyed, id, ep, lang, nestedSignal);
            } else if (parsedNested.origin === "https://zokoanime.video") {
              nested = await resolveZoko(parsedNested.origin, keyed, id, ep, lang, nestedSignal);
            } else if (parsedNested.origin === "https://kuroko.cc") {
              nested = await resolveKuroko(parsedNested.origin, id, ep, lang, nestedSignal);
            }
            return nested?.ok ? nested : null;
          },
          embedSignal
        );
        if (nestedOutcome) return nestedOutcome;
      } catch {
        // Ignore individual embed variant failure
      }
      return null;
    },
    signal
  );
  return hit ?? { ok: false, reason: "unavailable" };
}

async function resolveSingleFast(
  host: string,
  keyed: "mal" | "ani",
  id: string,
  ep: string,
  lang: "sub" | "dub",
  signal?: AbortSignal
): Promise<ExtractOutcome> {
  const key = `${host}|${keyed}|${id}|${ep}|${lang}`;
  const cached = await getLiveCachedSource(key, host, signal);
  if (cached) return cached;

  const existing = inflight.get(key);
  if (existing) return existing;

  const task = (async (): Promise<ExtractOutcome> => {
    let outcome: ExtractOutcome;
    if (host === "https://megaplay.buzz" || host === "https://ani.megaplay.su") {
      const pageUrl =
        host === "https://ani.megaplay.su"
          ? `${host}/${keyed}/${id}/${ep}/${lang}`
          : `${host}/stream/${keyed}/${id}/${ep}/${lang}`;
      outcome = await resolveMegaPlayPage(host, pageUrl, signal, true);
    } else if (host === "https://megavid.buzz") {
      outcome = await resolveMegaVid(host, keyed, id, ep, lang, signal);
    } else if (host === "https://kuroko.cc") {
      outcome = await resolveKuroko(host, id, ep, lang, signal);
    } else if (host === "https://zokoanime.video") {
      outcome = await resolveZoko(host, keyed, id, ep, lang, signal);
    } else if (host === "https://player.xxiku.com") {
      outcome = await resolveXxiku(host, keyed, id, ep, lang, signal);
    } else if (UNIVERSAL_PROVIDER_HOSTS.has(host)) {
      outcome = await resolveUniversalProvider(host, keyed, id, ep, lang, signal);
    } else {
      outcome = { ok: false, reason: "unavailable" };
    }
    cacheSet(key, outcome);
    return outcome;
  })().finally(() => {
    inflight.delete(key);
  });

  inflight.set(key, task);
  return task;
}

const RACE_ORDER: { id: string; label: string }[] = [
  { id: "megaplay", label: "MegaPlay" },
  { id: "kuroko", label: "Kuroko" },
  { id: "megavid", label: "MegaVid" },
  { id: "megaplay-ani", label: "MegaPlay" },
  { id: "zoko", label: "Zokoanime" },
  { id: "xxiku", label: "XXIKU" },
  { id: "vidhawk", label: "VidHawk" },
  { id: "tryembed", label: "TryEmbed" },
  { id: "vidnest", label: "VidNest" },
  { id: "aniembed", label: "AniEmbed" },
  { id: "babastream", label: "BabaStream" },
  { id: "vidy", label: "Vidy" },
  { id: "megavid-ani", label: "MegaVid" },
  { id: "zoko-ani", label: "Zokoanime" },
  { id: "xxiku-mal", label: "XXIKU" },
  { id: "vidhawk-ani", label: "VidHawk" },
  { id: "tryembed-mal", label: "TryEmbed" },
  { id: "vidnest-animepahe", label: "VidNest Pahe" },
  { id: "megaplay-mirror", label: "MegaPlay Mirror" },
];

export type RaceCandidate = {
  id: string;
  label: string;
  spec: NativeSpec;
  idVal: string;
  keyParam: "mal" | "ani";
};

export type RaceHit = {
  id: string;
  label: string;
  source: ResolvedSource;
  latencyMs: number;
};

export type WaveResult = {
  winner: RaceHit;
  backups: RaceHit[];
};

const NODE_WAVE2_CONCURRENCY = 6;

const serializeHit = (hit: RaceHit) => ({
  sourceId: hit.id,
  label: hit.label,
  playlist: hit.source.playlist,
  tracks: hit.source.tracks,
  ...(hit.source.thumbnails ? { thumbnails: hit.source.thumbnails } : {}),
  latencyMs: hit.latencyMs,
  ...(hit.source.intro ? { intro: hit.source.intro } : {}),
  ...(hit.source.outro ? { outro: hit.source.outro } : {}),
  ...(hit.source.variants?.length ? { variants: hit.source.variants } : {}),
});

function composeAbortSignal(parent: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!parent) return timeout;
  return AbortSignal.any([parent, timeout]);
}

export interface RunWaveOptions {
  signal?: AbortSignal;
  maxConcurrency?: number;
  resolver?: typeof resolveSingleFast;
}

/**
 * Race a batch of independent stream engines in parallel.
 * Once the fastest verified engine responds, holds a tiny grace window
 * to bundle any immediate sibling hits into `backups[]` for <100ms client failover,
 * then aborts all remaining losing probes immediately.
 */
export function runWave(
  batch: RaceCandidate[],
  ep: string,
  lang: "sub" | "dub",
  timeoutMs: number,
  backupGraceMs = 380,
  options: RunWaveOptions = {}
): Promise<WaveResult | null> {
  const parentSignal = options.signal;
  if (!batch.length || parentSignal?.aborted) return Promise.resolve(null);
  const resolver = options.resolver ?? resolveSingleFast;
  const limit = Math.max(1, Math.min(options.maxConcurrency ?? batch.length, batch.length));

  return new Promise((resolve) => {
    let settled = false;
    let nextIndex = 0;
    let activeCount = 0;
    let completedCount = 0;
    const hits: RaceHit[] = [];
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    const waveCtrl = new AbortController();

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      parentSignal?.removeEventListener("abort", onParentAbort);
      if (!waveCtrl.signal.aborted) {
        waveCtrl.abort();
      }
      if (parentSignal?.aborted || !hits.length) {
        resolve(null);
        return;
      }
      // Prefer a winner that has subtitles when two engines arrive nearly simultaneously
      const sorted = [...hits].sort((a, b) => {
        const subDiff = (b.source.tracks.length > 0 ? 1 : 0) - (a.source.tracks.length > 0 ? 1 : 0);
        if (subDiff !== 0 && Math.abs(a.latencyMs - b.latencyMs) <= 220) return subDiff;
        return a.latencyMs - b.latencyMs;
      });
      const [winner, ...rest] = sorted;
      // Deduplicate backups by playlist URL
      const seen = new Set<string>([winner.source.playlist]);
      const backups: RaceHit[] = [];
      for (const item of rest) {
        if (seen.has(item.source.playlist)) continue;
        seen.add(item.source.playlist);
        backups.push(item);
        if (backups.length >= 3) break;
      }
      resolve({ winner, backups });
    };

    const onParentAbort = () => {
      if (!waveCtrl.signal.aborted) {
        waveCtrl.abort(parentSignal?.reason);
      }
      finish();
    };
    parentSignal?.addEventListener("abort", onParentAbort, { once: true });

    const timer = setTimeout(finish, timeoutMs);

    const schedule = () => {
      while (!settled && !waveCtrl.signal.aborted && activeCount < limit && nextIndex < batch.length) {
        const cand = batch[nextIndex];
        nextIndex += 1;
        activeCount += 1;
        const started = Date.now();
        const perCandSignal = composeAbortSignal(waveCtrl.signal, Math.min(6_500, timeoutMs + 1_800));
        resolver(cand.spec.host, cand.keyParam, cand.idVal, ep, lang, perCandSignal)
          .then((outcome) => {
            activeCount -= 1;
            completedCount += 1;
            if (settled || waveCtrl.signal.aborted) return;
            if (outcome.ok) {
              hits.push({
                id: cand.id,
                label: cand.label,
                source: outcome.source,
                latencyMs: Math.max(1, Date.now() - started),
              });
              if (hits.length === 1) {
                if (completedCount === batch.length || backupGraceMs <= 0) {
                  finish();
                  return;
                }
                graceTimer = setTimeout(finish, backupGraceMs);
                schedule();
                return;
              }
              if (hits.length >= 2 || completedCount === batch.length) {
                finish();
                return;
              }
            }
            if (completedCount === batch.length) {
              finish();
              return;
            }
            schedule();
          })
          .catch(() => {
            activeCount -= 1;
            completedCount += 1;
            if (settled || waveCtrl.signal.aborted) return;
            if (completedCount === batch.length) {
              finish();
              return;
            }
            schedule();
          });
      }
    };

    schedule();
  });
}

async function collectLiveCachedHits(
  candidates: RaceCandidate[],
  ep: string,
  lang: "sub" | "dub",
  signal?: AbortSignal
): Promise<RaceHit[]> {
  if (signal?.aborted) return [];
  const present = candidates.filter((cand) =>
    sourceCache.has(`${cand.spec.host}|${cand.keyParam}|${cand.idVal}|${ep}|${lang}`)
  );
  if (!present.length) return [];
  const checked = await Promise.all(
    present.map(async (cand) => {
      const key = `${cand.spec.host}|${cand.keyParam}|${cand.idVal}|${ep}|${lang}`;
      const cached = await getLiveCachedSource(key, cand.spec.host, signal);
      return cached?.ok ? { cand, source: cached.source } : null;
    })
  );
  const hits: RaceHit[] = [];
  const seen = new Set<string>();
  for (const item of checked) {
    if (!item || seen.has(item.source.playlist)) continue;
    seen.add(item.source.playlist);
    hits.push({ id: item.cand.id, label: item.cand.label, source: item.source, latencyMs: 1 });
  }
  return hits;
}

async function handleRace(url: URL, res: ServerResponse, signal?: AbortSignal): Promise<void> {
  const mal = url.searchParams.get("mal") ?? "";
  const ani = url.searchParams.get("ani") ?? "";
  const ep = url.searchParams.get("ep") ?? "";
  const lang = url.searchParams.get("lang") ?? "sub";
  const pref = url.searchParams.get("pref") ?? "";
  const excludeRaw = url.searchParams.get("exclude") ?? "";
  const orderRaw = url.searchParams.get("order") ?? "";

  const malValid = ID.test(mal);
  const aniValid = ID.test(ani);
  if ((!malValid && !aniValid) || !EPISODE.test(ep) || (lang !== "sub" && lang !== "dub")) {
    json(res, 400, { ok: false, reason: "unavailable" });
    return;
  }

  const excluded = new Set(excludeRaw.split(",").map((s) => s.trim()).filter(Boolean));
  const preferredOrder = orderRaw
    .split(",")
    .map((s) => s.trim())
    .filter((id) => Boolean(DIRECT_EXTRACTOR_SPECS[id]));

  const candidates: RaceCandidate[] = [];

  for (const entry of RACE_ORDER) {
    if (excluded.has(entry.id)) continue;
    const spec = DIRECT_EXTRACTOR_SPECS[entry.id];
    if (!spec) continue;
    const keyParam: "mal" | "ani" = spec.keyed === "mal" ? "mal" : "ani";
    const idVal = keyParam === "mal" ? (malValid ? mal : "") : aniValid ? ani : "";
    if (!idVal) continue;
    candidates.push({ id: entry.id, label: entry.label, spec, idVal, keyParam });
  }

  if (!candidates.length) {
    json(res, 200, { ok: false, reason: "unavailable" });
    return;
  }

  if (preferredOrder.length) {
    const rankIndex = new Map(preferredOrder.map((id, i) => [id, i]));
    candidates.sort((a, b) => (rankIndex.get(a.id) ?? 999) - (rankIndex.get(b.id) ?? 999));
  }

  if (pref) {
    candidates.sort((a, b) => (a.id === pref ? -1 : b.id === pref ? 1 : 0));
  }

  const respondWith = async (
    winner: RaceHit,
    extraBackups: RaceHit[],
    preVerifiedCached?: RaceHit[]
  ) => {
    if (signal?.aborted) return;
    const seen = new Set<string>([winner.source.playlist]);
    const backups: RaceHit[] = [];
    const liveCached =
      preVerifiedCached ??
      (await collectLiveCachedHits(
        candidates.filter((cand) => cand.id !== winner.id),
        ep,
        lang,
        signal
      ));
    if (signal?.aborted) return;
    for (const item of [...extraBackups, ...liveCached]) {
      if (item.id === winner.id || seen.has(item.source.playlist)) continue;
      seen.add(item.source.playlist);
      backups.push(item);
      if (backups.length >= 3) break;
    }
    json(res, 200, {
      ok: true,
      ...serializeHit(winner),
      backups: backups.map(serializeHit),
    });
  };

  // If the user explicitly pinned a specific direct server, try that server first
  // (fast 2.4s window), then fall through to the full parallel pool so it never fails!
  if (pref && candidates[0]?.id === pref) {
    const pinned = candidates[0];
    const pinKey = `${pinned.spec.host}|${pinned.keyParam}|${pinned.idVal}|${ep}|${lang}`;
    const pinCached = await getLiveCachedSource(pinKey, pinned.spec.host, signal);
    if (signal?.aborted) return;
    if (pinCached?.ok) {
      const cachedBackups = await collectLiveCachedHits(candidates.slice(1), ep, lang, signal);
      if (signal?.aborted) return;
      await respondWith(
        { id: pinned.id, label: pinned.label, source: pinCached.source, latencyMs: 1 },
        [],
        cachedBackups
      );
      return;
    }
    const pinResult = await runWave([pinned], ep, lang, 2_600, 0, { signal, maxConcurrency: 1 });
    if (signal?.aborted) return;
    if (pinResult) {
      await respondWith(pinResult.winner, pinResult.backups);
      return;
    }
    // Remove the already-failed pinned server so Wave 1/Wave 2 never wastes a slot re-probing it.
    candidates.shift();
  }
  if (!candidates.length) {
    json(res, 200, { ok: false, reason: "unavailable" });
    return;
  }

  // Instant return if any candidate is already warm and verified live in server cache!
  const warmHits = await collectLiveCachedHits(candidates, ep, lang, signal);
  if (signal?.aborted) return;
  if (warmHits.length) {
    await respondWith(warmHits[0], [], warmHits.slice(1));
    return;
  }

  // Wave 1: Race up to 5 distinct provider families simultaneously, launching Wave 2
  // as a 1.4s hedged fallback so slow/dead Wave 1 families never add 4.2s tail latency.
  const { wave1, wave2 } = selectFamilyDiverseWave1(candidates, 5);
  const WAVE2_HEDGE_DELAY_MS = 1_400;

  let result: { winner: RaceHit; backups: RaceHit[] } | null = null;
  if (!wave2.length) {
    result = await runWave(wave1, ep, lang, 4_200, 200, { signal });
  } else {
    const { controller: hedgeCtrl, cleanup: cleanupHedge } = createLinkedAbortController(signal);
    let hedgeTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      result = await new Promise<{ winner: RaceHit; backups: RaceHit[] } | null>((resolve) => {
        let settled = false;
        let pendingWaves = 1;
        let wave2Started = false;

        const onAbort = () => finish(null);
        const finish = (hit: { winner: RaceHit; backups: RaceHit[] } | null) => {
          if (settled) return;
          settled = true;
          hedgeCtrl.signal.removeEventListener("abort", onAbort);
          if (hedgeTimer !== null) {
            clearTimeout(hedgeTimer);
            hedgeTimer = null;
          }
          if (hit) hedgeCtrl.abort();
          resolve(hit);
        };

        if (hedgeCtrl.signal.aborted) {
          finish(null);
          return;
        }
        hedgeCtrl.signal.addEventListener("abort", onAbort, { once: true });

        const launchWave2 = () => {
          if (settled || wave2Started) return;
          if (hedgeCtrl.signal.aborted) {
            finish(null);
            return;
          }
          wave2Started = true;
          pendingWaves += 1;
          runWave(wave2, ep, lang, 4_200, 150, {
            signal: hedgeCtrl.signal,
            maxConcurrency: NODE_WAVE2_CONCURRENCY,
          })
            .then((hit) => {
              pendingWaves -= 1;
              if (hit) finish(hit);
              else if (pendingWaves === 0) finish(null);
            })
            .catch(() => {
              pendingWaves -= 1;
              if (pendingWaves === 0) finish(null);
            });
        };

        hedgeTimer = setTimeout(launchWave2, WAVE2_HEDGE_DELAY_MS);

        runWave(wave1, ep, lang, 4_200, 200, { signal: hedgeCtrl.signal })
          .then((hit) => {
            pendingWaves -= 1;
            if (hit) {
              finish(hit);
            } else if (!wave2Started) {
              if (hedgeTimer !== null) {
                clearTimeout(hedgeTimer);
                hedgeTimer = null;
              }
              launchWave2();
            } else if (pendingWaves === 0) {
              finish(null);
            }
          })
          .catch(() => {
            pendingWaves -= 1;
            if (!wave2Started) {
              if (hedgeTimer !== null) {
                clearTimeout(hedgeTimer);
                hedgeTimer = null;
              }
              launchWave2();
            } else if (pendingWaves === 0) {
              finish(null);
            }
          });
      });
    } finally {
      if (hedgeTimer !== null) clearTimeout(hedgeTimer);
      cleanupHedge();
    }
  }
  if (signal?.aborted) return;

  if (!result) {
    json(res, 200, { ok: false, reason: "unavailable" });
    return;
  }

  await respondWith(result.winner, result.backups);
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  if (handleCorsPreflight(req, res, "GET, OPTIONS")) return;
  applyCorsHeaders(req, res);

  if (req.method !== "GET") {
    res.statusCode = 405;
    res.setHeader("allow", "GET, OPTIONS");
    res.end("Method not allowed");
    return;
  }

  const budget = rateLimit(req);
  if (!budget.allowed) {
    res.statusCode = 429;
    res.setHeader("retry-after", String(budget.retryAfterSeconds));
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ ok: false, reason: "unavailable" }));
    return;
  }

  const requestCtrl = new AbortController();
  const onReqAborted = () => requestCtrl.abort();
  const onReqClose = () => {
    if (!req.complete && !res.writableEnded) requestCtrl.abort();
  };
  const onResClose = () => {
    if (!res.writableEnded) requestCtrl.abort();
  };
  req.on?.("aborted", onReqAborted);
  req.on?.("close", onReqClose);
  res.on?.("close", onResClose);

  try {
    const url = new URL(req.url ?? "/", "https://local.invalid");

    if (url.searchParams.get("mode") === "race") {
      await handleRace(url, res, requestCtrl.signal);
      return;
    }

    const host = url.searchParams.get("h") ?? "";
    const keyed = url.searchParams.get("k") ?? "";
    const id = url.searchParams.get("id") ?? "";
    const ep = url.searchParams.get("ep") ?? "";
    const lang = url.searchParams.get("lang") ?? "sub";
    const fast = url.searchParams.get("fast") === "1";

    if (
      !HOSTS.has(host) ||
      (keyed !== "mal" && keyed !== "ani") ||
      !ID.test(id) ||
      !EPISODE.test(ep) ||
      (lang !== "sub" && lang !== "dub")
    ) {
      json(res, 400, { ok: false, reason: "unavailable" });
      return;
    }

    const singleSourceTimeoutMs = 10_000;
    const singleSignal = composeAbortSignal(requestCtrl.signal, singleSourceTimeoutMs);

    // Fast path: skip dead /api/* probes and use specialized extractors + 4-min cache.
    if (
      fast ||
      host === "https://kuroko.cc" ||
      host === "https://zokoanime.video" ||
      host === "https://player.xxiku.com" ||
      UNIVERSAL_PROVIDER_HOSTS.has(host)
    ) {
      const outcome = await resolveSingleFast(host, keyed, id, ep, lang, singleSignal);
      if (requestCtrl.signal.aborted) return;
      if (!outcome.ok) {
        json(res, 200, { ok: false, reason: outcome.reason });
        return;
      }
      json(res, 200, {
        ok: true,
        playlist: outcome.source.playlist,
        tracks: outcome.source.tracks,
        ...(outcome.source.thumbnails ? { thumbnails: outcome.source.thumbnails } : {}),
        ...(outcome.source.intro ? { intro: outcome.source.intro } : {}),
        ...(outcome.source.outro ? { outro: outcome.source.outro } : {}),
        ...(outcome.source.variants?.length ? { variants: outcome.source.variants } : {}),
      });
      return;
    }

    // Standard documented `/api/{mal|ani}/...` route (preserved for direct callers & tests).
    const target = providerApiUrl(host, keyed, id, ep, lang);
    if (!(await isPublicHost(new URL(target).hostname))) {
      json(res, 200, { ok: false, reason: "unavailable" });
      return;
    }
    let upstream: Response;
    try {
      upstream = await fetchUpstream(new URL(target), { method: "GET", signal: singleSignal });
    } catch {
      if (requestCtrl.signal.aborted) return;
      json(res, 200, { ok: false, reason: "unavailable" });
      return;
    }

    if (upstream.status === 404 || upstream.status === 410) {
      await upstream.body?.cancel().catch(() => undefined);
      json(res, 200, { ok: false, reason: "missing" });
      return;
    }
    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => undefined);
      json(res, 200, { ok: false, reason: "unavailable" });
      return;
    }

    const contentType = upstream.headers.get("content-type") ?? "";
    let resolved: ResolvedSource | null = null;
    if (/text\/html/i.test(contentType)) {
      await upstream.body?.cancel().catch(() => undefined);
      const streamPageUrl = `${host}/stream/${keyed}/${id}/${ep}/${lang}`;
      const outcome = await resolveMegaPlayPage(host, streamPageUrl, singleSignal, false);
      if (outcome.ok) resolved = outcome.source;
    } else {
      try {
        resolved = parseSourcePayload(await upstream.json());
      } catch {
        resolved = null;
      }
    }

    if (requestCtrl.signal.aborted) return;

    if (!resolved) {
      json(res, 200, { ok: false, reason: "unavailable" });
      return;
    }

    json(res, 200, {
      ok: true,
      playlist: resolved.playlist,
      tracks: resolved.tracks,
      ...(resolved.thumbnails ? { thumbnails: resolved.thumbnails } : {}),
      ...(resolved.intro ? { intro: resolved.intro } : {}),
      ...(resolved.outro ? { outro: resolved.outro } : {}),
    });
  } finally {
    req.off?.("aborted", onReqAborted);
    req.off?.("close", onReqClose);
    res.off?.("close", onResClose);
  }
}
