// ─────────────────────────────────────────────────────────────
//  Cloudflare Pages Function: Full-Length Official Anime Theme Songs (/api/themes)
// ─────────────────────────────────────────────────────────────

import { EDGE_UA, edgeJson, edgePreflight, type EdgeContext } from "./_shared";
import {
  classifyThemeKind,
  dedupeAndRankThemes,
  isRelevantToAnime,
  parseMalThemesHtml,
  parseYoutubeSearchHtml,
  rankYoutubeMatches,
  type MalThemeEntry,
  type PlayableThemeTrack,
  type ThemeKind,
  type YoutubeSearchCandidate,
} from "../../src/lib/themeSongs";

function cleanQueryTitle(raw: string): string {
  return raw
    .replace(/\b(season\s*\d+|part\s*\d+|\d+(?:st|nd|rd|th)\s*season|tv)\b/gi, "")
    .replace(/[:!?()[\]]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 90);
}

async function fetchMalThemes(malId: string, signal?: AbortSignal): Promise<MalThemeEntry[]> {
  if (!/^\d{1,8}$/.test(malId)) return [];
  try {
    const res = await fetch(`https://myanimelist.net/anime/${malId}`, {
      method: "GET",
      redirect: "manual",
      signal,
      headers: { "user-agent": EDGE_UA, accept: "text/html" },
    });
    if (!res.ok) return [];
    return parseMalThemesHtml(await res.text());
  } catch {
    return [];
  }
}

async function searchYoutube(query: string, signal?: AbortSignal): Promise<YoutubeSearchCandidate[]> {
  const url = new URL("https://www.youtube.com/results");
  url.searchParams.set("search_query", query);
  try {
    const res = await fetch(url.toString(), {
      method: "GET",
      redirect: "manual",
      signal,
      headers: { "user-agent": EDGE_UA, accept: "text/html", "accept-language": "en-US,en;q=0.9" },
    });
    if (!res.ok) return [];
    return parseYoutubeSearchHtml(await res.text());
  } catch {
    return [];
  }
}

const EDGE_YOUTUBE_CONCURRENCY = 5;

interface InflightThemes {
  promise: Promise<PlayableThemeTrack[]>;
  controller: AbortController;
  callers: number;
}

const inflight = new Map<string, InflightThemes>();

export function clearThemesInflight(): void {
  inflight.clear();
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal,
  worker: (item: T, index: number) => Promise<R>
): Promise<PromiseSettledResult<R>[]> {
  if (!items.length) return [];
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let nextIndex = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length));

  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      if (signal.aborted) return;
      const idx = nextIndex;
      nextIndex += 1;
      try {
        const value = await worker(items[idx], idx);
        results[idx] = { status: "fulfilled", value };
      } catch (reason) {
        results[idx] = { status: "rejected", reason };
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

async function lookupEdgeThemes(
  malId: string,
  baseTitle: string,
  altTitle: string,
  animeTitles: string[],
  explicitSongs: string[],
  signal: AbortSignal
): Promise<PlayableThemeTrack[]> {
  const resolved: PlayableThemeTrack[] = [];

  if (malId) {
    const malEntries = await fetchMalThemes(malId, signal);
    const chosen = [
      ...malEntries.filter((e) => e.kind === "opening").slice(0, 6),
      ...malEntries.filter((e) => e.kind === "ending").slice(0, 6),
    ];
    const settled = await mapWithConcurrency(
      chosen,
      EDGE_YOUTUBE_CONCURRENCY,
      signal,
      async (entry): Promise<PlayableThemeTrack | null> => {
        const clean = entry.title.replace(/\s*\([^)]*\)\s*/g, " ").trim() || entry.title;
        const query = `${clean} ${entry.artist} ${baseTitle || altTitle} full`.replace(/\s+/g, " ").trim();
        const ranked = rankYoutubeMatches(
          await searchYoutube(query, signal),
          entry.title,
          entry.artist,
          animeTitles,
          3
        );
        const best = ranked[0];
        if (!best) return null;
        const fallbackYoutubeIds = ranked.slice(1).map((c) => c.videoId);
        return {
          id: `mal-${entry.kind}-${entry.index}-${best.videoId}`,
          title: entry.title,
          artist: entry.artist || best.author,
          kind: entry.kind,
          youtubeId: best.videoId,
          ...(fallbackYoutubeIds.length ? { fallbackYoutubeIds } : {}),
          artwork: best.artwork,
          durationSec: best.durationSec,
          episodes: entry.episodes,
          source: "mal-youtube",
        };
      }
    );
    for (const item of settled) {
      if (item && item.status === "fulfilled" && item.value) resolved.push(item.value);
    }
  }

  if (!signal.aborted && resolved.length < 3 && baseTitle) {
    const queries: { q: string; kind: ThemeKind; hint?: string }[] = [
      { q: `"${baseTitle}" anime opening full`, kind: "opening" },
      { q: `"${baseTitle}" anime ending full`, kind: "ending" },
      { q: `"${baseTitle}" anime main theme ost`, kind: "ost" },
      ...explicitSongs.slice(0, 4).map((song) => ({
        q: `${song} ${baseTitle} full`,
        kind: "opening" as ThemeKind,
        hint: song,
      })),
    ];
    const settled = await mapWithConcurrency(
      queries,
      EDGE_YOUTUBE_CONCURRENCY,
      signal,
      async ({ q, kind, hint }) => {
        const list: PlayableThemeTrack[] = [];
        for (const c of await searchYoutube(q, signal)) {
          if (!isRelevantToAnime(c.title, c.author, animeTitles, hint)) continue;
          list.push({
            id: `yt-${kind}-${c.videoId}`,
            title: c.title,
            artist: c.author,
            kind: classifyThemeKind(c.title, "", kind),
            youtubeId: c.videoId,
            artwork: c.artwork,
            durationSec: c.durationSec,
            source: "youtube",
          });
          if (list.length >= 5) break;
        }
        return list;
      }
    );
    for (const item of settled) {
      if (item && item.status === "fulfilled") resolved.push(...item.value);
    }
  } else if (!signal.aborted && baseTitle) {
    for (const c of await searchYoutube(`"${baseTitle}" original soundtrack main theme`, signal)) {
      if (!isRelevantToAnime(c.title, c.author, animeTitles)) continue;
      resolved.push({
        id: `yt-ost-${c.videoId}`,
        title: c.title,
        artist: c.author,
        kind: "ost",
        youtubeId: c.videoId,
        artwork: c.artwork,
        durationSec: c.durationSec,
        source: "youtube",
      });
      if (resolved.filter((t) => t.kind === "ost").length >= 2) break;
    }
  }

  return dedupeAndRankThemes(resolved, baseTitle || altTitle, 16);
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
  const malId = (url.searchParams.get("mal") ?? "").trim().slice(0, 12);
  const rawTitle = (url.searchParams.get("title") ?? "").trim().slice(0, 140);
  const rawEnglish = (url.searchParams.get("english") ?? "").trim().slice(0, 140);
  const rawNative = (url.searchParams.get("native") ?? "").trim().slice(0, 140);
  const rawSongs = (url.searchParams.get("songs") ?? "").trim().slice(0, 280);

  const baseTitle = cleanQueryTitle(rawEnglish || rawTitle);
  const altTitle = cleanQueryTitle(rawTitle);
  if (!baseTitle && !malId) {
    return edgeJson(request, env, 400, { ok: false, tracks: [] }, "no-store");
  }

  const cfCaches = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
  const cacheKey = new Request(url.toString(), { method: "GET" });
  if (cfCaches) {
    try {
      const cached = await cfCaches.match(cacheKey);
      if (cached) return cached;
    } catch {
      // ignore outside CF runtime
    }
  }

  const animeTitles = [baseTitle, altTitle, rawEnglish, rawTitle, rawNative]
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  const explicitSongs = rawSongs.split("|").map((s) => s.trim()).filter((s) => s.length >= 2);
  const lookupKey = `${malId}|${baseTitle.toLowerCase()}|${altTitle.toLowerCase()}|${rawNative.toLowerCase()}|${explicitSongs.join("|").toLowerCase()}`;

  let entry = inflight.get(lookupKey);
  if (!entry) {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
    const promise = lookupEdgeThemes(
      malId,
      baseTitle,
      altTitle,
      animeTitles,
      explicitSongs,
      signal
    ).finally(() => {
      inflight.delete(lookupKey);
    });
    entry = { promise, controller, callers: 0 };
    inflight.set(lookupKey, entry);
  }

  entry.callers += 1;
  let released = false;
  const onCallerAbort = () => {
    if (released) return;
    released = true;
    entry.callers -= 1;
    if (entry.callers <= 0) {
      entry.controller.abort(request.signal?.reason);
    }
  };
  if (request.signal?.aborted) {
    onCallerAbort();
  } else {
    request.signal?.addEventListener("abort", onCallerAbort, { once: true });
  }

  let tracks: PlayableThemeTrack[];
  try {
    tracks = await entry.promise;
  } finally {
    request.signal?.removeEventListener("abort", onCallerAbort);
    if (!released) {
      released = true;
      entry.callers -= 1;
    }
  }

  const response = edgeJson(
    request,
    env,
    200,
    { ok: true, tracks },
    tracks.length ? "public, max-age=1800, s-maxage=1800" : "no-store"
  );
  if (cfCaches && tracks.length) {
    context.waitUntil?.(cfCaches.put(cacheKey, response.clone()).catch(() => undefined));
  }
  return response;
}
