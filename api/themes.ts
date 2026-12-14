// ─────────────────────────────────────────────────────────────
//  Full-Length Official Anime Theme Songs API (/api/themes)
//
//  1. Fetches the official Opening (OP) & Ending (ED) tracklist directly from
//     MyAnimeList when a MAL ID is provided — guaranteeing exact real songs!
//  2. Resolves each official track to a COMPLETE FULL-LENGTH (3–5 min) official
//     YouTube song (never 30-second previews!) with strict relevance validation.
//  3. When no MAL themes exist yet, searches YouTube with strict anime-title
//     verification so unrelated pop tracks can never leak into the tracklist.
// ─────────────────────────────────────────────────────────────

import type { IncomingMessage, ServerResponse } from "node:http";
import { corsFor, isPublicHost, rateLimit } from "../src/server/guard.js";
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
} from "../src/lib/themeSongs.js";

const CACHE_TTL_MS = 30 * 60_000;
const CACHE_MAX = 240;

const cache = new Map<string, { tracks: PlayableThemeTrack[]; at: number }>();

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", status === 200 ? "public, max-age=1800" : "no-store");
  res.end(JSON.stringify(body));
};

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
  const url = new URL(`https://myanimelist.net/anime/${malId}`);
  if (!(await isPublicHost(url.hostname))) return [];
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "manual",
      signal,
      headers: {
        "user-agent": UA,
        accept: "text/html,application/xhtml+xml",
        "accept-language": "en-US,en;q=0.9",
      },
    });
    if (!res.ok) return [];
    const html = await res.text();
    return parseMalThemesHtml(html);
  } catch {
    return [];
  }
}

async function searchYoutube(query: string, signal?: AbortSignal): Promise<YoutubeSearchCandidate[]> {
  const url = new URL("https://www.youtube.com/results");
  url.searchParams.set("search_query", query);
  if (!(await isPublicHost(url.hostname))) return [];
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "manual",
      signal,
      headers: {
        "user-agent": UA,
        accept: "text/html,application/xhtml+xml",
        "accept-language": "en-US,en;q=0.9",
      },
    });
    if (!res.ok) return [];
    const html = await res.text();
    return parseYoutubeSearchHtml(html);
  } catch {
    return [];
  }
}

async function resolveMalEntriesToYoutube(
  entries: MalThemeEntry[],
  animeTitles: string[],
  primaryAnime: string,
  signal?: AbortSignal
): Promise<PlayableThemeTrack[]> {
  // Pick up to 6 Openings and 6 Endings so the response finishes fast (<2.5s) in parallel!
  const ops = entries.filter((e) => e.kind === "opening").slice(0, 6);
  const eds = entries.filter((e) => e.kind === "ending").slice(0, 6);
  const chosen = [...ops, ...eds];

  const results = await Promise.allSettled(
    chosen.map(async (entry): Promise<PlayableThemeTrack | null> => {
      // Clean parenthetical Japanese duplicate inside title for sharper YouTube query
      const searchTitle = entry.title.replace(/\s*\([^)]*\)\s*/g, " ").trim() || entry.title;
      const query = `${searchTitle} ${entry.artist} ${primaryAnime} full`.replace(/\s+/g, " ").trim();
      const candidates = await searchYoutube(query, signal);
      const ranked = rankYoutubeMatches(candidates, entry.title, entry.artist, animeTitles, 3);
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
    })
  );

  const out: PlayableThemeTrack[] = [];
  for (const item of results) {
    if (item.status === "fulfilled" && item.value) out.push(item.value);
  }
  return out;
}

async function resolveDirectYoutubeThemes(
  primaryAnime: string,
  animeTitles: string[],
  explicitSongs: string[],
  signal?: AbortSignal
): Promise<PlayableThemeTrack[]> {
  const queries: { q: string; kind: ThemeKind; songHint?: string }[] = [
    { q: `"${primaryAnime}" anime opening full`, kind: "opening" },
    { q: `"${primaryAnime}" anime ending full`, kind: "ending" },
    { q: `"${primaryAnime}" anime main theme ost`, kind: "ost" },
  ];

  for (const song of explicitSongs.slice(0, 4)) {
    queries.push({ q: `${song} ${primaryAnime} full`, kind: "opening", songHint: song });
  }

  const settled = await Promise.allSettled(
    queries.map(async ({ q, kind, songHint }) => {
      const candidates = await searchYoutube(q, signal);
      const out: PlayableThemeTrack[] = [];
      for (const c of candidates) {
        if (!isRelevantToAnime(c.title, c.author, animeTitles, songHint)) continue;
        out.push({
          id: `yt-${kind}-${c.videoId}`,
          title: c.title,
          artist: c.author,
          kind: classifyThemeKind(c.title, "", kind),
          youtubeId: c.videoId,
          artwork: c.artwork,
          durationSec: c.durationSec,
          source: "youtube",
        });
        if (out.length >= 5) break;
      }
      return out;
    })
  );

  const all: PlayableThemeTrack[] = [];
  for (const item of settled) {
    if (item.status === "fulfilled") all.push(...item.value);
  }
  return all;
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
    json(res, 429, { ok: false, tracks: [] });
    return;
  }

  const url = new URL(req.url ?? "/", "https://local.invalid");
  const malId = (url.searchParams.get("mal") ?? "").trim().slice(0, 12);
  const rawTitle = (url.searchParams.get("title") ?? "").trim().slice(0, 140);
  const rawEnglish = (url.searchParams.get("english") ?? "").trim().slice(0, 140);
  const rawNative = (url.searchParams.get("native") ?? "").trim().slice(0, 140);
  const rawSongs = (url.searchParams.get("songs") ?? "").trim().slice(0, 280);

  const baseTitle = cleanQueryTitle(rawEnglish || rawTitle);
  const altTitle = cleanQueryTitle(rawTitle);
  if (!baseTitle && !malId) {
    json(res, 400, { ok: false, tracks: [] });
    return;
  }

  const animeTitles = [baseTitle, altTitle, rawEnglish, rawTitle, rawNative]
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);

  const cacheKey = `${malId}|${baseTitle.toLowerCase()}|${altTitle.toLowerCase()}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
    json(res, 200, { ok: true, tracks: hit.tracks });
    return;
  }

  const signal = AbortSignal.timeout(8_000);
  const explicitSongs = rawSongs
    .split("|")
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);

  // 1. Official MAL OP/ED list first (exact song names + artists + episode numbers)
  let resolved: PlayableThemeTrack[] = [];
  if (malId) {
    const malEntries = await fetchMalThemes(malId, signal);
    if (malEntries.length > 0) {
      resolved = await resolveMalEntriesToYoutube(malEntries, animeTitles, baseTitle || altTitle, signal);
    }
  }

  // 2. Also add official OST / fallback if MAL had < 3 playable songs
  if (resolved.length < 3 && baseTitle) {
    const direct = await resolveDirectYoutubeThemes(baseTitle, animeTitles, explicitSongs, signal);
    resolved = [...resolved, ...direct];
  } else if (baseTitle) {
    // Grab 1–2 official OST tracks alongside the official OP/EDs
    const ostCandidates = await searchYoutube(`"${baseTitle}" original soundtrack main theme`, signal);
    for (const c of ostCandidates) {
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

  const tracks = dedupeAndRankThemes(resolved, baseTitle || altTitle, 16);
  if (tracks.length > 0) {
    cache.set(cacheKey, { tracks, at: Date.now() });
    if (cache.size > CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest) cache.delete(oldest);
    }
  }

  json(res, 200, { ok: true, tracks });
}
