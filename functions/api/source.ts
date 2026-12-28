// ─────────────────────────────────────────────────────────────
//  Cloudflare Pages Function: Multi-Server Direct HLS Racer (/api/source)
//
//  Mirrors `/api/source.ts` on pure Web Fetch for Cloudflare Edge (supports
//  both `mode=race` parallel wave racing with hot-standby backups and
//  single-host extraction across MegaPlay, Kuroko, MegaVid, Zokoanime, XXIKU).
// ─────────────────────────────────────────────────────────────

import {
  edgeBaseHeaders,
  edgeFetchUpstream,
  edgeJson,
  edgePreflight,
  edgeTargetUrl,
  edgeUpstreamHeaders,
  type EdgeContext,
} from "./_shared";
import { resolveStream } from "../../src/lib/megaplay";
import {
  DIRECT_EXTRACTOR_SPECS,
  parseSourcePayload,
  type NativeSpec,
  type ResolvedSource,
} from "../../src/lib/nativeSource";
import { isPlayableManifestProbe, selectFamilyDiverseWave1 } from "../../src/lib/autoServer";
import { isMaster, parseMaster, type Variant } from "../../src/lib/hls";
import {
  buildUniversalEmbedUrls,
  extractStreamsFromHtml,
  UNIVERSAL_PROVIDER_HOSTS,
} from "../../src/lib/universalExtractor";

const HOSTS = new Set(Object.values(DIRECT_EXTRACTOR_SPECS).map((spec) => spec.host));
const ID = /^\d{1,9}$/;
const EPISODE = /^\d{1,5}(\.\d{1,2})?$/;
const ZOKO_XOR_KEY = "otaku-embed-v1";

type ExtractOutcome =
  | { ok: true; source: ResolvedSource }
  | { ok: false; reason: "missing" | "unavailable" };

function decodeZokoPayload(encoded: string): unknown | null {
  try {
    const bin = atob(encoded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i) ^ ZOKO_XOR_KEY.charCodeAt(i % ZOKO_XOR_KEY.length);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: false }).decode(out));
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

export interface PlaylistProbeResult {
  playable: boolean;
  variants?: Variant[];
}

export async function probePlayablePlaylist(
  playlistUrl: string,
  refererHost?: string,
  signal?: AbortSignal
): Promise<PlaylistProbeResult> {
  if (signal?.aborted) return { playable: false };
  let current = edgeTargetUrl(playlistUrl);
  if (!current) return { playable: false };
  const { controller: ctrl, cleanup } = createLinkedAbortController(signal);
  const timer = setTimeout(() => ctrl.abort(), 1_900);
  const MAX_REDIRECTS = 2;
  const MAX_PROBE_BYTES = 4096;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (ctrl.signal.aborted) return { playable: false };
      const headers: Record<string, string> = {
        ...edgeUpstreamHeaders(current),
        range: "bytes=0-4095",
      };
      if (refererHost) {
        headers.referer = `${refererHost}/`;
        headers.origin = refererHost;
      }
      const response = await fetch(current.toString(), {
        method: "GET",
        redirect: "manual",
        signal: ctrl.signal,
        headers,
      });
      if (response.status >= 300 && response.status < 400) {
        const loc = response.headers.get("location");
        await response.body?.cancel().catch(() => undefined);
        if (!loc || hop === MAX_REDIRECTS) return { playable: false };
        let resolved: string;
        try {
          resolved = new URL(loc, current).toString();
        } catch {
          return { playable: false };
        }
        const next = edgeTargetUrl(resolved);
        if (!next) return { playable: false };
        current = next;
        continue;
      }
      if (response.status !== 200 && response.status !== 206) {
        await response.body?.cancel().catch(() => undefined);
        return { playable: false };
      }
      const ct = response.headers.get("content-type") ?? "";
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
      const variants = isMaster(snippet) ? parseMaster(snippet, current.toString()) : [];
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

function makeOriginScopedFetch(allowedOrigin: string): typeof fetch {
  return async (input, init) => {
    const next = edgeTargetUrl(String(input));
    if (!next || next.origin !== allowedOrigin) {
      throw new Error("Cross-origin or non-public subrequest refused.");
    }
    return edgeFetchUpstream(next, { method: init?.method ?? "GET", signal: init?.signal });
  };
}

function parseKurokoPayload(payload: unknown, lang: "sub" | "dub"): ResolvedSource | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  if (!Array.isArray(record.servers) || !record.servers.length) return null;

  type KServer = {
    name?: string;
    type?: string;
    url?: string;
    isM3U8?: boolean;
    thumbnails?: string;
    subs?: { url?: string; label?: string; lang?: string; kind?: string }[];
  };
  const servers = (record.servers as unknown[]).filter(
    (s): s is KServer => Boolean(s && typeof s === "object" && typeof (s as KServer).url === "string")
  );
  if (!servers.length) return null;

  const score = (s: KServer): number => {
    const type = (s.type ?? "").toLowerCase();
    const name = (s.name ?? "").toLowerCase();
    let sc = s.isM3U8 === true || String(s.url ?? "").startsWith("/p/") ? 100 : 10;
    if (lang === "sub") {
      if (type === "sub") sc += 60;
      else if (type === "multi" && /japanese|jpn/i.test(name)) sc += 25;
      else if (type === "dub") sc -= 80;
    } else {
      if (type === "dub") sc += 60;
      else if (type === "multi" && /english|eng/i.test(name)) sc += 35;
      else if (type === "sub") sc -= 80;
    }
    if (Array.isArray(s.subs) && s.subs.length > 0) sc += 20;
    return sc;
  };

  const best = [...servers].sort((a, b) => score(b) - score(a))[0];
  if (!best?.url || score(best) < 0) return null;
  const playlistUrl = edgeTargetUrl(new URL(best.url, "https://kuroko.cc/").toString());
  if (!playlistUrl) return null;

  const tracks: { url: string; label: string }[] = [];
  let thumbnails: string | null = null;
  const rawThumb =
    (typeof best.thumbnails === "string" && best.thumbnails) ||
    (typeof record.thumbnails === "string" && record.thumbnails) ||
    null;
  if (rawThumb) {
    try {
      const thumbUrl = edgeTargetUrl(new URL(rawThumb, "https://kuroko.cc/").toString());
      if (thumbUrl) thumbnails = thumbUrl.toString();
    } catch {
      // skip invalid thumbnail
    }
  }
  for (const sub of best.subs ?? []) {
    if (!sub?.url || typeof sub.url !== "string") continue;
    try {
      const raw = new URL(sub.url, "https://kuroko.cc/");
      const inner = raw.pathname.includes("/api/stream") ? raw.searchParams.get("url") : null;
      const final = edgeTargetUrl(inner ?? raw.toString());
      if (!final) continue;
      const kind = typeof sub.kind === "string" ? sub.kind.trim().toLowerCase() : "";
      if (kind === "thumbnails") {
        if (!thumbnails) thumbnails = final.toString();
        continue;
      }
      if (kind === "chapters") continue;
      tracks.push({ url: final.toString(), label: sub.label || sub.lang || "English" });
    } catch {
      // skip invalid track
    }
  }

  const meta = parseSourcePayload({
    source: playlistUrl.toString(),
    intro: record.intro,
    outro: record.outro,
    chapters: record.chapters,
  });
  return {
    playlist: playlistUrl.toString(),
    tracks,
    ...(thumbnails ? { thumbnails } : {}),
    ...(meta?.intro ? { intro: meta.intro } : {}),
    ...(meta?.outro ? { outro: meta.outro } : {}),
  };
}

async function resolveSingle(
  host: string,
  keyed: "mal" | "ani",
  id: string,
  ep: string,
  lang: "sub" | "dub",
  signal?: AbortSignal
): Promise<ExtractOutcome> {
  try {
    if (host === "https://megaplay.buzz" || host === "https://ani.megaplay.su") {
      const pageUrl =
        host === "https://ani.megaplay.su"
          ? `${host}/${keyed}/${id}/${ep}/${lang}`
          : `${host}/stream/${keyed}/${id}/${ep}/${lang}`;
      const extracted = await resolveStream(pageUrl, {
        fetchImpl: makeOriginScopedFetch(host),
        cacheKeys: true,
        signal,
      });
      const probe = extracted ? await probePlayablePlaylist(extracted.playlist, host, signal) : null;
      if (!extracted || !probe?.playable) {
        return { ok: false, reason: "unavailable" };
      }
      const safeThumb = extracted.thumbnails ? edgeTargetUrl(extracted.thumbnails)?.toString() ?? null : null;
      return {
        ok: true,
        source: {
          playlist: extracted.playlist,
          tracks: extracted.tracks,
          ...(safeThumb ? { thumbnails: safeThumb } : {}),
          ...(extracted.intro ? { intro: extracted.intro } : {}),
          ...(extracted.outro ? { outro: extracted.outro } : {}),
          ...(probe.variants?.length ? { variants: probe.variants } : {}),
        },
      };
    }

    if (host === "https://kuroko.cc") {
      const target = edgeTargetUrl(
        `${host}/index.php?page=api.stream&id=${encodeURIComponent(id)}&ep=${encodeURIComponent(ep)}`
      );
      if (!target) return { ok: false, reason: "unavailable" };
      const res = await fetch(target.toString(), {
        method: "GET",
        redirect: "manual",
        signal,
        headers: {
          ...edgeUpstreamHeaders(target),
          referer: `${host}/embed/ani/${id}/${ep}/${lang}`,
          origin: host,
          accept: "application/json, */*",
        },
      });
      if (res.status === 404 || res.status === 410) return { ok: false, reason: "missing" };
      if (!res.ok) return { ok: false, reason: "unavailable" };
      const parsed = parseKurokoPayload(await res.json(), lang);
      const probe = parsed ? await probePlayablePlaylist(parsed.playlist, host, signal) : null;
      if (!parsed || !probe?.playable) {
        return { ok: false, reason: "unavailable" };
      }
      return {
        ok: true,
        source: probe.variants?.length ? { ...parsed, variants: probe.variants } : parsed,
      };
    }

    if (host === "https://megavid.buzz") {
      const target = edgeTargetUrl(`${host}/${keyed}/${id}/${ep}/${lang}/source`);
      if (!target) return { ok: false, reason: "unavailable" };
      const res = await fetch(target.toString(), {
        method: "GET",
        redirect: "manual",
        signal,
        headers: {
          ...edgeUpstreamHeaders(target),
          referer: `${host}/${keyed}/${id}/${ep}/${lang}`,
          origin: host,
          accept: "application/json, */*",
        },
      });
      if (res.status === 404 || res.status === 410) return { ok: false, reason: "missing" };
      if (!res.ok) return { ok: false, reason: "unavailable" };
      const parsed = parseSourcePayload(await res.json());
      const probe = parsed ? await probePlayablePlaylist(parsed.playlist, host, signal) : null;
      if (!parsed || !probe?.playable) {
        return { ok: false, reason: "unavailable" };
      }
      return {
        ok: true,
        source: probe.variants?.length ? { ...parsed, variants: probe.variants } : parsed,
      };
    }

    if (host === "https://zokoanime.video") {
      const seg = keyed === "ani" ? "anilist" : "mal";
      const target = edgeTargetUrl(`${host}/stream/${seg}/${id}/${ep}/${lang}?autoplay=0`);
      if (!target) return { ok: false, reason: "unavailable" };
      const res = await edgeFetchUpstream(target, { method: "GET", signal });
      if (res.status === 404 || res.status === 410) return { ok: false, reason: "missing" };
      if (!res.ok) return { ok: false, reason: "unavailable" };
      const html = await res.text();
      const m = html.match(/window\.__P\s*=\s*"([A-Za-z0-9+/=_-]+)"/);
      if (!m) return { ok: false, reason: "unavailable" };
      const parsed = parseSourcePayload(decodeZokoPayload(m[1]));
      const probe = parsed ? await probePlayablePlaylist(parsed.playlist, host, signal) : null;
      if (!parsed || !probe?.playable) {
        return { ok: false, reason: "unavailable" };
      }
      return {
        ok: true,
        source: probe.variants?.length ? { ...parsed, variants: probe.variants } : parsed,
      };
    }

    if (host === "https://player.xxiku.com") {
      const path =
        keyed === "mal" ? `/embed/anime/mal/${id}/${ep}/${lang}` : `/embed/anime/${id}/${ep}/${lang}`;
      const target = edgeTargetUrl(`${host}${path}`);
      if (!target) return { ok: false, reason: "unavailable" };
      const res = await edgeFetchUpstream(target, { method: "GET", signal });
      if (res.status === 404 || res.status === 410) return { ok: false, reason: "missing" };
      if (!res.ok) return { ok: false, reason: "unavailable" };
      const html = await res.text();
      const m = html.match(/https?:\\?\/\\?\/(megaplay\.buzz|ani\.megaplay\.su)\\?\/stream\\?\/[^"'\s\\<>]+/i);
      if (!m) return { ok: false, reason: "unavailable" };
      const clean = m[0].replace(/\\\//g, "/");
      const parsedUrl = edgeTargetUrl(clean);
      if (!parsedUrl || !HOSTS.has(parsedUrl.origin)) return { ok: false, reason: "unavailable" };
      const extracted = await resolveStream(parsedUrl.toString(), {
        fetchImpl: makeOriginScopedFetch(parsedUrl.origin),
        cacheKeys: true,
        signal,
      });
      const probe = extracted
        ? await probePlayablePlaylist(extracted.playlist, parsedUrl.origin, signal)
        : null;
      if (!extracted || !probe?.playable) {
        return { ok: false, reason: "unavailable" };
      }
      const safeThumb = extracted.thumbnails ? edgeTargetUrl(extracted.thumbnails)?.toString() ?? null : null;
      return {
        ok: true,
        source: {
          playlist: extracted.playlist,
          tracks: extracted.tracks,
          ...(safeThumb ? { thumbnails: safeThumb } : {}),
          ...(extracted.intro ? { intro: extracted.intro } : {}),
          ...(extracted.outro ? { outro: extracted.outro } : {}),
          ...(probe.variants?.length ? { variants: probe.variants } : {}),
        },
      };
    }

    if (UNIVERSAL_PROVIDER_HOSTS.has(host)) {
      const embedUrls = buildUniversalEmbedUrls(host, keyed, id, ep, lang).slice(0, 2);
      const hit = await raceFirstValid(
        embedUrls,
        async (rawUrl, embedSignal): Promise<ExtractOutcome | null> => {
          const target = edgeTargetUrl(rawUrl);
          if (!target) return null;
          try {
            const res = await edgeFetchUpstream(target, { method: "GET", signal: embedSignal });
            if (res.status === 404 || res.status === 410 || !res.ok) {
              await res.body?.cancel().catch(() => undefined);
              return null;
            }
            const html = await res.text();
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
              const safeTracks = extracted.tracks
                .slice(0, 12)
                .filter((tr) => Boolean(edgeTargetUrl(tr.url)));
              const safeThumb = extracted.thumbnails
                ? edgeTargetUrl(extracted.thumbnails)?.toString() ?? null
                : null;
              return {
                ok: true,
                source: {
                  playlist: verifiedStream.streamUrl,
                  tracks: safeTracks,
                  ...(safeThumb ? { thumbnails: safeThumb } : {}),
                  ...(extracted.intro ? { intro: extracted.intro } : {}),
                  ...(extracted.outro ? { outro: extracted.outro } : {}),
                  ...(verifiedStream.variants?.length ? { variants: verifiedStream.variants } : {}),
                },
              };
            }

            const nestedOutcome = await raceFirstValid(
              extracted.nestedEmbeds.slice(0, 2),
              async (nestedUrl, nestedSignal): Promise<ExtractOutcome | null> => {
                const parsedUrl = edgeTargetUrl(nestedUrl);
                if (!parsedUrl || !HOSTS.has(parsedUrl.origin)) return null;
                if (
                  parsedUrl.origin === "https://megaplay.buzz" ||
                  parsedUrl.origin === "https://ani.megaplay.su"
                ) {
                  const extractedNested = await resolveStream(parsedUrl.toString(), {
                    fetchImpl: makeOriginScopedFetch(parsedUrl.origin),
                    cacheKeys: true,
                    signal: nestedSignal,
                  });
                  if (
                    extractedNested &&
                    (await verifyPlayablePlaylist(extractedNested.playlist, parsedUrl.origin, nestedSignal))
                  ) {
                    const safeNestedThumb = extractedNested.thumbnails
                      ? edgeTargetUrl(extractedNested.thumbnails)?.toString() ?? null
                      : null;
                    return {
                      ok: true,
                      source: {
                        playlist: extractedNested.playlist,
                        tracks: extractedNested.tracks,
                        ...(safeNestedThumb ? { thumbnails: safeNestedThumb } : {}),
                        ...(extractedNested.intro ? { intro: extractedNested.intro } : {}),
                        ...(extractedNested.outro ? { outro: extractedNested.outro } : {}),
                      },
                    };
                  }
                }
                return null;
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

    return { ok: false, reason: "unavailable" };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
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

export type RaceCandidate = { id: string; label: string; spec: NativeSpec; idVal: string; keyParam: "mal" | "ani" };
export type RaceHit = { id: string; label: string; source: ResolvedSource; latencyMs: number };

const EDGE_WAVE_CONCURRENCY = 5;
const EDGE_SOURCE_CACHE_CONTROL = "public, s-maxage=240, stale-while-revalidate=120";

type RaceResponsePayload =
  | {
      ok: true;
      sourceId: string;
      label: string;
      playlist: string;
      tracks: { url: string; label: string }[];
      thumbnails?: string;
      latencyMs: number;
      intro?: { start: number; end: number };
      outro?: { start: number; end: number };
      backups: ReturnType<typeof serializeHit>[];
    }
  | { ok: false; reason: "unavailable" };

interface CoalescedEntry<T> {
  promise: Promise<T>;
  controller: AbortController;
  subscribers: number;
}

const inflightRaces = new Map<string, CoalescedEntry<RaceResponsePayload>>();
const inflightSingles = new Map<string, CoalescedEntry<ExtractOutcome>>();

export function __resetSourceEdgeStateForTests(): void {
  inflightRaces.clear();
  inflightSingles.clear();
}

function subscribeCoalesced<T>(
  map: Map<string, CoalescedEntry<T>>,
  key: string,
  entry: CoalescedEntry<T>,
  signal?: AbortSignal
): Promise<T | null> {
  entry.subscribers += 1;
  if (!signal) {
    return entry.promise.finally(() => {
      entry.subscribers = Math.max(0, entry.subscribers - 1);
    });
  }
  if (signal.aborted) {
    entry.subscribers = Math.max(0, entry.subscribers - 1);
    if (entry.subscribers === 0 && !entry.controller.signal.aborted) {
      entry.controller.abort(signal.reason);
      if (map.get(key) === entry) map.delete(key);
    }
    return Promise.resolve(null);
  }
  return new Promise<T | null>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.subscribers = Math.max(0, entry.subscribers - 1);
      if (entry.subscribers === 0 && !entry.controller.signal.aborted) {
        entry.controller.abort(signal.reason);
        if (map.get(key) === entry) map.delete(key);
      }
      resolve(null);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    entry.promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        entry.subscribers = Math.max(0, entry.subscribers - 1);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        entry.subscribers = Math.max(0, entry.subscribers - 1);
        reject(err);
      }
    );
  });
}

function getEdgeCache(): Cache | null {
  try {
    const g = globalThis as unknown as { caches?: { default?: Cache } };
    return g.caches?.default ?? null;
  } catch {
    return null;
  }
}

function buildCanonicalRaceCacheKey(params: {
  mal: string;
  ani: string;
  ep: string;
  lang: string;
  pref: string;
  excluded: string[];
  order: string[];
}): string {
  const sp = new URLSearchParams();
  if (params.mal) sp.set("mal", params.mal);
  if (params.ani) sp.set("ani", params.ani);
  sp.set("ep", params.ep);
  sp.set("lang", params.lang);
  if (params.pref) sp.set("pref", params.pref);
  if (params.excluded.length) sp.set("exclude", [...params.excluded].sort().join(","));
  if (params.order.length) sp.set("order", params.order.join(","));
  return `https://edge-cache.zenkai.internal/api/source/race?${sp.toString()}`;
}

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
  resolver?: typeof resolveSingle;
}

export function runWave(
  batch: RaceCandidate[],
  ep: string,
  lang: "sub" | "dub",
  timeoutMs: number,
  graceMs = 220,
  options: RunWaveOptions = {}
): Promise<{ winner: RaceHit; backups: RaceHit[] } | null> {
  const parentSignal = options.signal;
  if (!batch.length || parentSignal?.aborted) return Promise.resolve(null);
  const resolver = options.resolver ?? resolveSingle;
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
      const sorted = [...hits].sort((a, b) => {
        const subDiff = (b.source.tracks.length > 0 ? 1 : 0) - (a.source.tracks.length > 0 ? 1 : 0);
        if (subDiff !== 0 && Math.abs(a.latencyMs - b.latencyMs) <= 220) return subDiff;
        return a.latencyMs - b.latencyMs;
      });
      const [winner, ...rest] = sorted;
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
        const candSignal = composeAbortSignal(waveCtrl.signal, timeoutMs + 800);
        resolver(cand.spec.host, cand.keyParam, cand.idVal, ep, lang, candSignal)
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
                if (completedCount === batch.length || graceMs <= 0) {
                  finish();
                  return;
                }
                graceTimer = setTimeout(finish, graceMs);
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

export async function onRequest(context: EdgeContext): Promise<Response> {
  const { request, env } = context;
  if (request.method === "OPTIONS") {
    return edgePreflight(request, env, "GET, OPTIONS");
  }
  if (request.method !== "GET") {
    return new Response("Method not allowed", { status: 405, headers: { allow: "GET, OPTIONS" } });
  }

  const url = new URL(request.url);
  if (url.searchParams.get("mode") === "race") {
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
      return edgeJson(request, env, 400, { ok: false, reason: "unavailable" });
    }

    const excluded = new Set(excludeRaw.split(",").map((s) => s.trim()).filter(Boolean));
    const order = orderRaw.split(",").map((s) => s.trim()).filter((id) => Boolean(DIRECT_EXTRACTOR_SPECS[id]));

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
    if (!candidates.length) return edgeJson(request, env, 200, { ok: false, reason: "unavailable" });

    if (order.length) {
      const rank = new Map(order.map((id, i) => [id, i]));
      candidates.sort((a, b) => (rank.get(a.id) ?? 999) - (rank.get(b.id) ?? 999));
    }
    if (pref) candidates.sort((a, b) => (a.id === pref ? -1 : b.id === pref ? 1 : 0));

    const cacheKeyUrl = buildCanonicalRaceCacheKey({
      mal: malValid ? mal : "",
      ani: aniValid ? ani : "",
      ep,
      lang,
      pref,
      excluded: [...excluded],
      order,
    });
    const bypassCache =
      url.searchParams.get("nocache") === "1" ||
      (request.headers.get("cache-control") ?? "").toLowerCase().includes("no-cache");
    const edgeCache = getEdgeCache();

    if (edgeCache && !bypassCache) {
      try {
        const cached = await edgeCache.match(cacheKeyUrl);
        if (cached && cached.ok) {
          const bodyText = await cached.text();
          const headers = edgeBaseHeaders(request, env);
          headers.set("content-type", "application/json; charset=utf-8");
          headers.set("cache-control", EDGE_SOURCE_CACHE_CONTROL);
          headers.set("x-zenkai-cache", "HIT");
          return new Response(bodyText, { status: 200, headers });
        }
      } catch {
        // Ignore edge cache lookup failure and fall through to live race
      }
    }

    let sharedRace = !bypassCache ? inflightRaces.get(cacheKeyUrl) : undefined;
    if (!sharedRace) {
      const controller = new AbortController();
      const racePromise = (async (): Promise<RaceResponsePayload> => {
        if (pref && candidates[0]?.id === pref) {
          const pin = await runWave([candidates[0]], ep, lang, 2_600, 0, {
            signal: controller.signal,
            maxConcurrency: 1,
          });
          if (pin) {
            return {
              ok: true,
              ...serializeHit(pin.winner),
              backups: pin.backups.map(serializeHit),
            };
          }
          if (controller.signal.aborted) return { ok: false, reason: "unavailable" };
          // Remove the already-failed pinned server so Wave 1/Wave 2 never re-probes it.
          candidates.shift();
        }
        if (!candidates.length) return { ok: false, reason: "unavailable" };

        const { wave1, wave2 } = selectFamilyDiverseWave1(candidates, EDGE_WAVE_CONCURRENCY);
        const WAVE2_HEDGE_DELAY_MS = 1_400;
        let result: { winner: RaceHit; backups: RaceHit[] } | null = null;
        if (!wave2.length) {
          result = await runWave(wave1, ep, lang, 4_200, 200, {
            signal: controller.signal,
            maxConcurrency: EDGE_WAVE_CONCURRENCY,
          });
        } else {
          const { controller: hedgeCtrl, cleanup: cleanupHedge } = createLinkedAbortController(controller.signal);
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
                  maxConcurrency: EDGE_WAVE_CONCURRENCY,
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

              runWave(wave1, ep, lang, 4_200, 200, {
                signal: hedgeCtrl.signal,
                maxConcurrency: EDGE_WAVE_CONCURRENCY,
              })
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
        if (!result) return { ok: false, reason: "unavailable" };
        return {
          ok: true,
          ...serializeHit(result.winner),
          backups: result.backups.map(serializeHit),
        };
      })();

      const entry: CoalescedEntry<RaceResponsePayload> = {
        promise: racePromise,
        controller,
        subscribers: 0,
      };
      if (!bypassCache) {
        inflightRaces.set(cacheKeyUrl, entry);
        racePromise.finally(() => {
          if (inflightRaces.get(cacheKeyUrl) === entry) {
            inflightRaces.delete(cacheKeyUrl);
          }
        });
      }
      sharedRace = entry;
    }

    const payload = await subscribeCoalesced(inflightRaces, cacheKeyUrl, sharedRace, request.signal);
    if (!payload || !payload.ok) {
      return edgeJson(request, env, 200, { ok: false, reason: "unavailable" }, "no-store");
    }

    const response = edgeJson(request, env, 200, payload, EDGE_SOURCE_CACHE_CONTROL);
    if (edgeCache) {
      const cacheable = new Response(JSON.stringify(payload), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": EDGE_SOURCE_CACHE_CONTROL,
        },
      });
      const putPromise = edgeCache.put(cacheKeyUrl, cacheable).catch(() => undefined);
      if (typeof context.waitUntil === "function") {
        context.waitUntil(putPromise);
      } else {
        void putPromise;
      }
    }
    return response;
  }

  const host = url.searchParams.get("h") ?? "";
  const keyed = url.searchParams.get("k") ?? "";
  const id = url.searchParams.get("id") ?? "";
  const ep = url.searchParams.get("ep") ?? "";
  const lang = url.searchParams.get("lang") ?? "sub";

  if (
    !HOSTS.has(host) ||
    (keyed !== "mal" && keyed !== "ani") ||
    !ID.test(id) ||
    !EPISODE.test(ep) ||
    (lang !== "sub" && lang !== "dub")
  ) {
    return edgeJson(request, env, 400, { ok: false, reason: "unavailable" });
  }

  const singleKey = `${host}|${keyed}|${id}|${ep}|${lang}`;
  let sharedSingle = inflightSingles.get(singleKey);
  if (!sharedSingle) {
    const controller = new AbortController();
    const singlePromise = resolveSingle(
      host,
      keyed,
      id,
      ep,
      lang,
      composeAbortSignal(controller.signal, 6_500)
    );
    const entry: CoalescedEntry<ExtractOutcome> = {
      promise: singlePromise,
      controller,
      subscribers: 0,
    };
    inflightSingles.set(singleKey, entry);
    singlePromise.finally(() => {
      if (inflightSingles.get(singleKey) === entry) {
        inflightSingles.delete(singleKey);
      }
    });
    sharedSingle = entry;
  }

  const outcome = await subscribeCoalesced(inflightSingles, singleKey, sharedSingle, request.signal);
  if (!outcome || !outcome.ok) {
    return edgeJson(request, env, 200, { ok: false, reason: outcome?.reason ?? "unavailable" }, "no-store");
  }
  return edgeJson(request, env, 200, {
    ok: true,
    playlist: outcome.source.playlist,
    tracks: outcome.source.tracks,
    ...(outcome.source.thumbnails ? { thumbnails: outcome.source.thumbnails } : {}),
    ...(outcome.source.intro ? { intro: outcome.source.intro } : {}),
    ...(outcome.source.outro ? { outro: outcome.source.outro } : {}),
    ...(outcome.source.variants?.length ? { variants: outcome.source.variants } : {}),
  });
}
