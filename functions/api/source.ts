// ─────────────────────────────────────────────────────────────
//  Cloudflare Pages Function: Multi-Server Direct HLS Racer (/api/source)
//
//  Mirrors `/api/source.ts` on pure Web Fetch for Cloudflare Edge (supports
//  both `mode=race` parallel wave racing with hot-standby backups and
//  single-host extraction across MegaPlay, Kuroko, MegaVid, Zokoanime, XXIKU).
// ─────────────────────────────────────────────────────────────

import {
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
import { isPlayableManifestProbe } from "../../src/lib/autoServer";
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

async function verifyPlayablePlaylist(
  playlistUrl: string,
  refererHost?: string,
  signal?: AbortSignal
): Promise<boolean> {
  const parsed = edgeTargetUrl(playlistUrl);
  if (!parsed) return false;
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(), 1_900);
  try {
    const headers: Record<string, string> = {
      ...edgeUpstreamHeaders(parsed),
      range: "bytes=0-1023",
    };
    if (refererHost) {
      headers.referer = `${refererHost}/`;
      headers.origin = refererHost;
    }
    const response = await fetch(parsed.toString(), {
      method: "GET",
      redirect: "manual",
      signal: ctrl.signal,
      headers,
    });
    if (response.status >= 300 && response.status < 400) {
      const loc = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (!loc) return false;
      return Boolean(edgeTargetUrl(new URL(loc, parsed).toString()));
    }
    const ct = response.headers.get("content-type") ?? "";
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return false;
    }
    const reader = response.body?.getReader();
    let snippet = "";
    if (reader) {
      try {
        const { value } = await reader.read();
        if (value) snippet = new TextDecoder("utf-8", { fatal: false }).decode(value.subarray(0, 512));
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    }
    return isPlayableManifestProbe(response.status, ct, snippet);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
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
    subs?: { url?: string; label?: string; lang?: string }[];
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
  for (const sub of best.subs ?? []) {
    if (!sub?.url || typeof sub.url !== "string") continue;
    try {
      const raw = new URL(sub.url, "https://kuroko.cc/");
      const inner = raw.pathname.includes("/api/stream") ? raw.searchParams.get("url") : null;
      const final = edgeTargetUrl(inner ?? raw.toString());
      if (!final) continue;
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
      if (!extracted || !(await verifyPlayablePlaylist(extracted.playlist, host, signal))) {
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
      if (!parsed || !(await verifyPlayablePlaylist(parsed.playlist, host, signal))) {
        return { ok: false, reason: "unavailable" };
      }
      return { ok: true, source: parsed };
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
      if (!parsed || !(await verifyPlayablePlaylist(parsed.playlist, host, signal))) {
        return { ok: false, reason: "unavailable" };
      }
      return { ok: true, source: parsed };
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
      if (!parsed || !(await verifyPlayablePlaylist(parsed.playlist, host, signal))) {
        return { ok: false, reason: "unavailable" };
      }
      return { ok: true, source: parsed };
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
      if (!extracted || !(await verifyPlayablePlaylist(extracted.playlist, parsedUrl.origin, signal))) {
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
    }

    if (UNIVERSAL_PROVIDER_HOSTS.has(host)) {
      const embedUrls = buildUniversalEmbedUrls(host, keyed, id, ep, lang);
      for (const rawUrl of embedUrls) {
        const target = edgeTargetUrl(rawUrl);
        if (!target) continue;
        try {
          const res = await edgeFetchUpstream(target, { method: "GET", signal });
          if (res.status === 404 || res.status === 410 || !res.ok) continue;
          const html = await res.text();
          const extracted = extractStreamsFromHtml(html, host);
          for (const streamUrl of extracted.streams.slice(0, 4)) {
            if (await verifyPlayablePlaylist(streamUrl, host, signal)) {
              const safeTracks = extracted.tracks
                .slice(0, 12)
                .filter((tr) => Boolean(edgeTargetUrl(tr.url)));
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
          for (const nestedUrl of extracted.nestedEmbeds.slice(0, 2)) {
            const parsedUrl = edgeTargetUrl(nestedUrl);
            if (!parsedUrl || !HOSTS.has(parsedUrl.origin)) continue;
            if (
              parsedUrl.origin === "https://megaplay.buzz" ||
              parsedUrl.origin === "https://ani.megaplay.su"
            ) {
              const extractedNested = await resolveStream(parsedUrl.toString(), {
                fetchImpl: makeOriginScopedFetch(parsedUrl.origin),
                cacheKeys: true,
                signal,
              });
              if (
                extractedNested &&
                (await verifyPlayablePlaylist(extractedNested.playlist, parsedUrl.origin, signal))
              ) {
                return {
                  ok: true,
                  source: {
                    playlist: extractedNested.playlist,
                    tracks: extractedNested.tracks,
                    ...(extractedNested.intro ? { intro: extractedNested.intro } : {}),
                    ...(extractedNested.outro ? { outro: extractedNested.outro } : {}),
                  },
                };
              }
            }
          }
        } catch {
          // Try next embed variant
        }
      }
      return { ok: false, reason: "unavailable" };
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

type RaceCandidate = { id: string; label: string; spec: NativeSpec; idVal: string; keyParam: "mal" | "ani" };
type RaceHit = { id: string; label: string; source: ResolvedSource; latencyMs: number };

const serializeHit = (hit: RaceHit) => ({
  sourceId: hit.id,
  label: hit.label,
  playlist: hit.source.playlist,
  tracks: hit.source.tracks,
  latencyMs: hit.latencyMs,
  ...(hit.source.intro ? { intro: hit.source.intro } : {}),
  ...(hit.source.outro ? { outro: hit.source.outro } : {}),
});

function runWave(
  batch: RaceCandidate[],
  ep: string,
  lang: "sub" | "dub",
  timeoutMs: number,
  graceMs = 220
): Promise<{ winner: RaceHit; backups: RaceHit[] } | null> {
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

    const timer = setTimeout(finish, timeoutMs);

    for (const cand of batch) {
      const started = Date.now();
      resolveSingle(cand.spec.host, cand.keyParam, cand.idVal, ep, lang, AbortSignal.timeout(timeoutMs + 800))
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
              if (pending === 0 || graceMs <= 0) finish();
              else graceTimer = setTimeout(finish, graceMs);
              return;
            }
            if (hits.length >= 2 || pending === 0) finish();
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

    if (pref && candidates[0]?.id === pref) {
      const pin = await runWave([candidates[0]], ep, lang, 2_600, 0);
      if (pin) {
        return edgeJson(request, env, 200, {
          ok: true,
          ...serializeHit(pin.winner),
          backups: pin.backups.map(serializeHit),
        });
      }
    }

    let result = await runWave(candidates.slice(0, 5), ep, lang, 4_200, 200);
    if (!result && candidates.length > 5) {
      result = await runWave(candidates.slice(5), ep, lang, 4_200, 150);
    }
    if (!result) return edgeJson(request, env, 200, { ok: false, reason: "unavailable" });
    return edgeJson(request, env, 200, {
      ok: true,
      ...serializeHit(result.winner),
      backups: result.backups.map(serializeHit),
    });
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

  const outcome = await resolveSingle(host, keyed, id, ep, lang, AbortSignal.timeout(6_500));
  if (!outcome.ok) return edgeJson(request, env, 200, { ok: false, reason: outcome.reason });
  return edgeJson(request, env, 200, {
    ok: true,
    playlist: outcome.source.playlist,
    tracks: outcome.source.tracks,
    ...(outcome.source.intro ? { intro: outcome.source.intro } : {}),
    ...(outcome.source.outro ? { outro: outcome.source.outro } : {}),
  });
}
