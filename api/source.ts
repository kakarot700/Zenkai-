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
import { corsFor, isPublicHost, rateLimit } from "../src/server/guard.js";
import { fetchUpstream, upstreamHeaders } from "./media.js";
import { resolveStream } from "../src/lib/megaplay.js";
import {
  DIRECT_EXTRACTOR_SPECS,
  parseSourcePayload,
  providerApiUrl,
  type NativeSpec,
  type ResolvedSource,
} from "../src/lib/nativeSource.js";
import { isPlayableManifestProbe } from "../src/lib/autoServer.js";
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
const CACHE_MAX = 250;

interface CacheEntry {
  value: ResolvedSource | null;
  reason?: "missing" | "unavailable";
  at: number;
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

function cacheGet(key: string): ExtractOutcome | null {
  const hit = sourceCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at >= CACHE_TTL_MS) {
    sourceCache.delete(key);
    return null;
  }
  return hit.value
    ? { ok: true, source: hit.value }
    : { ok: false, reason: hit.reason ?? "unavailable" };
}

function cacheSet(key: string, outcome: ExtractOutcome): void {
  // Only cache successes or definitive "missing" results; transient failures stay retryable.
  if (!outcome.ok && outcome.reason !== "missing") return;
  sourceCache.set(key, {
    value: outcome.ok ? outcome.source : null,
    reason: outcome.ok ? undefined : outcome.reason,
    at: Date.now(),
  });
  if (sourceCache.size > CACHE_MAX) {
    const oldest = sourceCache.keys().next().value;
    if (oldest) sourceCache.delete(oldest);
  }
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

/**
 * Fast server-side pre-flight check confirming the extracted playlist actually
 * returns HTTP 200/206 with an `#EXTM3U` manifest (or valid video stream) rather
 * than a 403/404/Cloudflare HTML error page that would stall the player.
 */
async function verifyPlayablePlaylist(
  playlistUrl: string,
  refererHost?: string,
  signal?: AbortSignal
): Promise<boolean> {
  if (!(await isUsablePlaylist(playlistUrl))) return false;
  const parsed = new URL(playlistUrl);
  const probeController = new AbortController();
  const onAbort = () => probeController.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => probeController.abort(), 1_900);
  try {
    const headers: Record<string, string> = {
      ...upstreamHeaders(parsed),
      range: "bytes=0-1023",
    };
    if (refererHost) {
      headers.referer = `${refererHost}/`;
      headers.origin = refererHost;
    }
    const response = await fetch(parsed, {
      method: "GET",
      redirect: "manual",
      signal: probeController.signal,
      headers,
    });
    // Allow single-hop redirect to another verified public HTTPS host
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (!location) return false;
      const nextUrl = new URL(location, parsed);
      return nextUrl.protocol === "https:" && (await isPublicHost(nextUrl.hostname));
    }
    const ct = response.headers.get("content-type") ?? "";
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return false;
    }
    // Read just enough bytes to verify `#EXTM3U` or reject HTML error pages
    const reader = response.body?.getReader();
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
    return isPlayableManifestProbe(response.status, ct, snippet);
  } catch {
    // If probe timed out due to slow CDN but URL passed host checks, let only fast failures reject
    return false;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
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
    const playable = verifyManifest
      ? await verifyPlayablePlaylist(extracted.playlist, host, signal)
      : await isUsablePlaylist(extracted.playlist);
    if (!playable) {
      return { ok: false, reason: "unavailable" };
    }
    return {
      ok: true,
      source: {
        playlist: extracted.playlist,
        tracks: extracted.tracks,
        ...(extracted.intro ? { intro: extracted.intro } : {}),
        ...(extracted.outro ? { outro: extracted.outro } : {}),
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
    if (!parsed || !(await verifyPlayablePlaylist(parsed.playlist, host, signal))) {
      return { ok: false, reason: "unavailable" };
    }
    return { ok: true, source: parsed };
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
    if (!parsed || !(await verifyPlayablePlaylist(parsed.playlist, host, signal))) {
      return { ok: false, reason: "unavailable" };
    }
    return { ok: true, source: parsed };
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
    subs?: { url?: string; label?: string; lang?: string }[];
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
  if (Array.isArray(best.subs)) {
    for (const sub of best.subs) {
      if (!sub?.url || typeof sub.url !== "string") continue;
      try {
        const rawUrl = new URL(sub.url, "https://kuroko.cc/");
        // Unwrap Kuroko's `/api/stream?url=https%3A%2F%2F...` subtitle proxy cleanly
        const inner = rawUrl.pathname.includes("/api/stream") ? rawUrl.searchParams.get("url") : null;
        const finalUrl = inner ? new URL(inner) : rawUrl;
        if (finalUrl.protocol !== "https:") continue;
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
    if (!parsed || !(await verifyPlayablePlaylist(parsed.playlist, host, signal))) {
      return { ok: false, reason: "unavailable" };
    }
    // Verify unwrapped subtitle hosts are also public
    const safeTracks: { url: string; label: string }[] = [];
    for (const track of parsed.tracks) {
      if (await isUsablePlaylist(track.url)) safeTracks.push(track);
    }
    return { ok: true, source: { ...parsed, tracks: safeTracks } };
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
  const embedUrls = buildUniversalEmbedUrls(host, keyed, id, ep, lang);
  for (const rawUrl of embedUrls) {
    try {
      const target = new URL(rawUrl);
      if (!(await isPublicHost(target.hostname))) continue;
      const response = await fetchUpstream(target, { method: "GET", signal });
      if (response.status === 404 || response.status === 410) continue;
      if (!response.ok) continue;
      const html = await response.text();
      const extracted = extractStreamsFromHtml(html, host);

      for (const streamUrl of extracted.streams.slice(0, 4)) {
        if (await verifyPlayablePlaylist(streamUrl, host, signal)) {
          const safeTracks: { url: string; label: string }[] = [];
          for (const tr of extracted.tracks.slice(0, 12)) {
            if (await isUsablePlaylist(tr.url)) safeTracks.push(tr);
          }
          return {
            ok: true,
            source: {
              playlist: streamUrl,
              tracks: safeTracks,
              ...(extracted.intro ? { intro: extracted.intro } : {}),
              ...(extracted.outro ? { outro: extracted.outro } : {}),
            },
          };
        }
      }

      // Bounded 1-hop follow for allowlisted nested direct providers
      for (const nestedUrl of extracted.nestedEmbeds.slice(0, 2)) {
        const parsedNested = new URL(nestedUrl);
        if (!HOSTS.has(parsedNested.origin)) continue;
        if (
          parsedNested.origin === "https://megaplay.buzz" ||
          parsedNested.origin === "https://ani.megaplay.su"
        ) {
          const nested = await resolveMegaPlayPage(parsedNested.origin, parsedNested.toString(), signal, true);
          if (nested.ok) return nested;
        } else if (parsedNested.origin === "https://megavid.buzz") {
          const nested = await resolveMegaVid(parsedNested.origin, keyed, id, ep, lang, signal);
          if (nested.ok) return nested;
        } else if (parsedNested.origin === "https://zokoanime.video") {
          const nested = await resolveZoko(parsedNested.origin, keyed, id, ep, lang, signal);
          if (nested.ok) return nested;
        } else if (parsedNested.origin === "https://kuroko.cc") {
          const nested = await resolveKuroko(parsedNested.origin, id, ep, lang, signal);
          if (nested.ok) return nested;
        }
      }
    } catch {
      // Try next variant URL if available
    }
  }
  return { ok: false, reason: "unavailable" };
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
  const cached = cacheGet(key);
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

type RaceCandidate = {
  id: string;
  label: string;
  spec: NativeSpec;
  idVal: string;
  keyParam: "mal" | "ani";
};

type RaceHit = {
  id: string;
  label: string;
  source: ResolvedSource;
  latencyMs: number;
};

type WaveResult = {
  winner: RaceHit;
  backups: RaceHit[];
};

const serializeHit = (hit: RaceHit) => ({
  sourceId: hit.id,
  label: hit.label,
  playlist: hit.source.playlist,
  tracks: hit.source.tracks,
  latencyMs: hit.latencyMs,
  ...(hit.source.intro ? { intro: hit.source.intro } : {}),
  ...(hit.source.outro ? { outro: hit.source.outro } : {}),
});

/**
 * Race a batch of independent stream engines in parallel.
 * Once the fastest verified engine responds, holds a tiny 200ms grace window
 * to bundle any immediate sibling hits into `backups[]` for <100ms client failover.
 */
function runWave(
  batch: RaceCandidate[],
  ep: string,
  lang: "sub" | "dub",
  timeoutMs: number,
  backupGraceMs = 380
): Promise<WaveResult | null> {
  if (!batch.length) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    let pending = batch.length;
    const hits: RaceHit[] = [];
    let graceTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (!hits.length) {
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

    const timer = setTimeout(finish, timeoutMs);

    for (const cand of batch) {
      const started = Date.now();
      // Independent per-candidate timeout so siblings finish warming the server
      // cache for <10ms instant failover even after we reply!
      const perCandSignal = AbortSignal.timeout(Math.min(6_500, timeoutMs + 1_800));
      resolveSingleFast(cand.spec.host, cand.keyParam, cand.idVal, ep, lang, perCandSignal)
        .then((outcome) => {
          pending -= 1;
          if (outcome.ok) {
            hits.push({
              id: cand.id,
              label: cand.label,
              source: outcome.source,
              latencyMs: Math.max(1, Date.now() - started),
            });
            if (hits.length === 1 && !settled) {
              if (pending === 0 || backupGraceMs <= 0) {
                finish();
              } else {
                graceTimer = setTimeout(finish, backupGraceMs);
              }
              return;
            }
            if (hits.length >= 2 || pending === 0) {
              finish();
            }
            return;
          }
          if (pending === 0) finish();
        })
        .catch(() => {
          pending -= 1;
          if (pending === 0) finish();
        });
    }
  });
}

function collectCachedHits(
  candidates: RaceCandidate[],
  ep: string,
  lang: "sub" | "dub"
): RaceHit[] {
  const hits: RaceHit[] = [];
  const seen = new Set<string>();
  for (const cand of candidates) {
    const key = `${cand.spec.host}|${cand.keyParam}|${cand.idVal}|${ep}|${lang}`;
    const cached = cacheGet(key);
    if (cached?.ok && !seen.has(cached.source.playlist)) {
      seen.add(cached.source.playlist);
      hits.push({ id: cand.id, label: cand.label, source: cached.source, latencyMs: 1 });
    }
  }
  return hits;
}

async function handleRace(url: URL, res: ServerResponse): Promise<void> {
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

  const respondWith = (winner: RaceHit, extraBackups: RaceHit[]) => {
    const seen = new Set<string>([winner.source.playlist]);
    const backups: RaceHit[] = [];
    for (const item of [...extraBackups, ...collectCachedHits(candidates, ep, lang)]) {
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
    const pinCached = cacheGet(pinKey);
    if (pinCached?.ok) {
      respondWith({ id: pinned.id, label: pinned.label, source: pinCached.source, latencyMs: 1 }, []);
      return;
    }
    const pinResult = await runWave([pinned], ep, lang, 2_600, 0);
    if (pinResult) {
      respondWith(pinResult.winner, pinResult.backups);
      return;
    }
  }

  // Instant return if any candidate is already warm in server cache!
  const warmHits = collectCachedHits(candidates, ep, lang);
  if (warmHits.length) {
    respondWith(warmHits[0], warmHits.slice(1));
    return;
  }

  // Wave 1: Race the top 5 EWMA-ranked independent engines simultaneously!
  const wave1 = candidates.slice(0, 5);
  const wave2 = candidates.slice(5);

  let result = await runWave(wave1, ep, lang, 4_200, 200);
  // Wave 2: If Wave 1 yielded nothing, automatically sweep remaining mirrors & XXIKU!
  if (!result && wave2.length) {
    result = await runWave(wave2, ep, lang, 4_200, 150);
  }

  if (!result) {
    json(res, 200, { ok: false, reason: "unavailable" });
    return;
  }

  respondWith(result.winner, result.backups);
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const cors = corsFor(req);
  res.setHeader("access-control-allow-origin", cors);
  if (cors !== "*") res.setHeader("vary", "origin");

  if (req.method !== "GET") {
    res.statusCode = 405;
    res.setHeader("allow", "GET");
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

  const url = new URL(req.url ?? "/", "https://local.invalid");

  if (url.searchParams.get("mode") === "race") {
    await handleRace(url, res);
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

  // Fast path: skip dead /api/* probes and use specialized extractors + 4-min cache.
  if (
    fast ||
    host === "https://kuroko.cc" ||
    host === "https://zokoanime.video" ||
    host === "https://player.xxiku.com" ||
    UNIVERSAL_PROVIDER_HOSTS.has(host)
  ) {
    const outcome = await resolveSingleFast(host, keyed, id, ep, lang);
    if (!outcome.ok) {
      json(res, 200, { ok: false, reason: outcome.reason });
      return;
    }
    json(res, 200, {
      ok: true,
      playlist: outcome.source.playlist,
      tracks: outcome.source.tracks,
      ...(outcome.source.intro ? { intro: outcome.source.intro } : {}),
      ...(outcome.source.outro ? { outro: outcome.source.outro } : {}),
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
    upstream = await fetchUpstream(new URL(target), { method: "GET" });
  } catch {
    json(res, 200, { ok: false, reason: "unavailable" });
    return;
  }

  if (upstream.status === 404 || upstream.status === 410) {
    json(res, 200, { ok: false, reason: "missing" });
    return;
  }
  if (!upstream.ok) {
    json(res, 200, { ok: false, reason: "unavailable" });
    return;
  }

  const contentType = upstream.headers.get("content-type") ?? "";
  let resolved: ResolvedSource | null = null;
  if (/text\/html/i.test(contentType)) {
    await upstream.body?.cancel().catch(() => undefined);
    const streamPageUrl = `${host}/stream/${keyed}/${id}/${ep}/${lang}`;
    const outcome = await resolveMegaPlayPage(host, streamPageUrl, undefined, false);
    if (outcome.ok) resolved = outcome.source;
  } else {
    try {
      resolved = parseSourcePayload(await upstream.json());
    } catch {
      resolved = null;
    }
  }

  if (!resolved) {
    json(res, 200, { ok: false, reason: "unavailable" });
    return;
  }

  json(res, 200, {
    ok: true,
    playlist: resolved.playlist,
    tracks: resolved.tracks,
    ...(resolved.intro ? { intro: resolved.intro } : {}),
    ...(resolved.outro ? { outro: resolved.outro } : {}),
  });
}
