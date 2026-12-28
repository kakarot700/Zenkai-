// ─────────────────────────────────────────────────────────────
//  Full-Length Playable Anime Theme Songs (OP / ED / OST)
//
//  Pure parsing, strict relevance verification, deduplication, and
//  client cache helpers for Otaku's complete-song soundtrack player.
// ─────────────────────────────────────────────────────────────

import { apiUrl } from "./apiOrigin.js";
import { setBoundedMapEntry } from "./boundedCache.js";

export interface CatalogThemeInput {
  type: string;
  title: string;
  audioUrl?: string | null;
}

export type ThemeKind = "opening" | "ending" | "ost";

export interface MalThemeEntry {
  title: string;
  artist: string;
  kind: "opening" | "ending";
  episodes?: string;
  index: number;
}

export interface PlayableThemeTrack {
  id: string;
  title: string;
  artist: string;
  kind: ThemeKind;
  /** Full-length YouTube video ID (e.g. 3:39 complete song, played via YouTube IFrame API) */
  youtubeId?: string;
  /** Backup YouTube video IDs for the exact same song if the primary disables embedding */
  fallbackYoutubeIds?: string[];
  /** Direct HTTPS audio fallback URL if no YouTube ID is attached */
  audioUrl?: string;
  artwork?: string;
  album?: string;
  /** Real track duration in seconds (e.g. 219s for a 3:39 full song) */
  durationSec?: number;
  /** Official episode span (e.g. "eps 1-11") */
  episodes?: string;
  source: "mal-youtube" | "youtube" | "catalog";
}

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;

export function isValidYoutubeId(id: string | null | undefined): id is string {
  return typeof id === "string" && YOUTUBE_ID_RE.test(id);
}

/** Allowed audio/artwork URL validation: strictly public HTTPS links. */
export function isAllowedThemeAudioUrl(raw: string | null | undefined): boolean {
  if (!raw || typeof raw !== "string") return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
      return false;
    }
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) return false;
    return true;
  } catch {
    return false;
  }
}

/** Parse a YouTube duration string like "3:39" or "1:02:15" into seconds. */
export function parseDurationText(raw: string | null | undefined): number | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const parts = raw
    .trim()
    .split(":")
    .map((p) => Number(p));
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) {
    return undefined;
  }
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] * 3600 + parts[1] * 60 + parts[2];
}

/** Decode common HTML entities cleanly without touching the DOM. */
function decodeEntities(raw: string): string {
  return raw
    .replace(/&quot;/gi, '"')
    .replace(/&#039;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return Number.isFinite(code) ? String.fromCharCode(code) : "";
    })
    .trim();
}

/**
 * Extract official Opening & Ending theme song entries (exact title, artist,
 * episode range) from a MyAnimeList anime page HTML string.
 */
export function parseMalThemesHtml(html: string): MalThemeEntry[] {
  if (!html || typeof html !== "string") return [];

  const extractSection = (kind: "opening" | "ending"): MalThemeEntry[] => {
    // MAL intentionally spells its CSS class "opnening" on live pages; support both spellings
    const markers =
      kind === "opening"
        ? ["js-theme-songs opnening", "js-theme-songs opening"]
        : ["js-theme-songs ending"];

    let start = -1;
    for (const marker of markers) {
      start = html.indexOf(marker);
      if (start !== -1) break;
    }
    if (start === -1) return [];

    const nextSection =
      kind === "opening"
        ? html.indexOf("js-theme-songs ending", start + 20)
        : html.indexOf("js-theme-songs", start + 20);
    const blockEnd = nextSection !== -1 ? nextSection : Math.min(html.length, start + 35_000);
    const block = html.slice(start, blockEnd);

    const out: MalThemeEntry[] = [];
    const seen = new Set<string>();

    for (const m of block.matchAll(/<tr[\s\S]*?<\/tr>/gi)) {
      const row = m[0];
      if (!row.includes("theme-song-title")) continue;
      const rawTitle = row.match(/class="theme-song-title"[^>]*>([\s\S]*?)<\/span>/i)?.[1];
      if (!rawTitle) continue;
      const cleanedTitle = decodeEntities(rawTitle.replace(/<[^>]+>/g, ""))
        .replace(/^["“]|["”]$/g, "")
        .trim();
      if (!cleanedTitle) continue;

      const rawArtist = row.match(/class="theme-song-artist"[^>]*>([\s\S]*?)<\/span>/i)?.[1] ?? "";
      const cleanedArtist = decodeEntities(rawArtist.replace(/<[^>]+>/g, ""))
        .replace(/^\s*by\s+/i, "")
        .trim();

      const rawEps = row.match(/class="theme-song-episode"[^>]*>([\s\S]*?)<\/span>/i)?.[1] ?? "";
      const cleanedEps = decodeEntities(rawEps.replace(/<[^>]+>/g, ""))
        .replace(/^\(|\)$/g, "")
        .trim();

      const key = `${kind}:${cleanedTitle.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);

      out.push({
        title: cleanedTitle,
        artist: cleanedArtist,
        kind,
        episodes: cleanedEps || undefined,
        index: out.length + 1,
      });
    }
    return out;
  };

  return [...extractSection("opening"), ...extractSection("ending")];
}

export interface YoutubeSearchCandidate {
  videoId: string;
  title: string;
  author: string;
  durationSec?: number;
  artwork?: string;
}

/**
 * Parse video candidates directly from YouTube search HTML (`ytInitialData`).
 * Filters out live streams, Shorts (<50s), and hour-long compilations (>11m).
 */
export function parseYoutubeSearchHtml(html: string): YoutubeSearchCandidate[] {
  if (!html || typeof html !== "string") return [];
  const match = html.match(/var\s+ytInitialData\s*=\s*(\{[\s\S]*?\});\s*<\/script>/);
  if (!match) return [];

  let data: Record<string, unknown>;
  try {
    data = JSON.parse(match[1]) as Record<string, unknown>;
  } catch {
    return [];
  }

  const contents = (
    data as {
      contents?: {
        twoColumnSearchResultsRenderer?: {
          primaryContents?: {
            sectionListRenderer?: {
              contents?: Array<{
                itemSectionRenderer?: {
                  contents?: Array<{
                    videoRenderer?: {
                      videoId?: string;
                      title?: { runs?: Array<{ text?: string }> };
                      lengthText?: { simpleText?: string };
                      ownerText?: { runs?: Array<{ text?: string }> };
                      thumbnail?: { thumbnails?: Array<{ url?: string }> };
                    };
                  }>;
                };
              }>;
            };
          };
        };
      };
    }
  )?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents;

  if (!Array.isArray(contents)) return [];

  const out: YoutubeSearchCandidate[] = [];
  const seen = new Set<string>();

  for (const section of contents) {
    const items = section?.itemSectionRenderer?.contents;
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      const vr = item?.videoRenderer;
      const videoId = vr?.videoId;
      if (!isValidYoutubeId(videoId) || seen.has(videoId)) continue;
      const title = (vr?.title?.runs ?? []).map((r) => r.text ?? "").join("").trim();
      if (!title) continue;
      const durationSec = parseDurationText(vr?.lengthText?.simpleText);
      // Keep real full songs (55 seconds to 9 minutes) — reject 20s shorts & 1-hour mixes
      if (durationSec !== undefined && (durationSec < 55 || durationSec > 540)) continue;

      const author = vr?.ownerText?.runs?.[0]?.text?.trim() || "Official Audio";
      const thumbs = vr?.thumbnail?.thumbnails;
      const rawThumb = thumbs && thumbs.length > 0 ? thumbs[thumbs.length - 1]?.url : undefined;
      const artwork =
        rawThumb && isAllowedThemeAudioUrl(rawThumb)
          ? rawThumb
          : `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

      seen.add(videoId);
      out.push({ videoId, title, author, durationSec, artwork });
    }
  }
  return out;
}

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "into",
  "your",
  "anime",
  "season",
  "part",
  "opening",
  "ending",
  "theme",
  "song",
  "full",
  "official",
  "version",
  "music",
  "video",
  "audio",
  "movie",
  "ova",
]);

/** Extract distinctive searchable tokens from an anime or song title. */
export function significantTokens(raw: string): string[] {
  return raw
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9faf\s]+/g, " ")
    .split(/\s+/)
    .filter((w) => (w.length >= 3 || /[\u3040-\u30ff\u4e00-\u9faf]/.test(w)) && !STOP_WORDS.has(w));
}

const isBadNoise = (title: string): boolean =>
  /\b(karaoke|off\s*vocal|backing\s*track|8-?bit|ringtone|nightcore|slowed\s*\+|reverb|bass\s*boosted|reaction|reacts|review|guitar\s*lesson|tutorial|synthesia|1\s*hour|loop|lullaby|music\s*box)\b/i.test(
    title
  );

const isCoverNoise = (title: string, author: string): boolean =>
  /\b(english\s+cover|eng\s+cover|fandub|piano\s+cover|violin\s+cover|drum\s+cover|metal\s+cover|acoustic\s+cover|geek\s+music|thai\s+mcgrath|l'orchestra)\b/i.test(
    `${title} ${author}`
  );

/**
 * Check whether a candidate track genuinely belongs to this anime (or its exact
 * official MAL song title). Completely blocks unrelated pop songs like
 * "Sweet Caroline (Opening Night)" or "Hollow Knight Anime Opening".
 */
export function isRelevantToAnime(
  candidateTitle: string,
  candidateAuthor: string,
  animeTitles: string[],
  expectedSongTitle?: string
): boolean {
  const hay = `${candidateTitle} ${candidateAuthor}`.toLowerCase();
  if (isBadNoise(candidateTitle)) return false;

  // If we searched for a specific official MAL song title, require it to match!
  if (expectedSongTitle) {
    const songTokens = significantTokens(expectedSongTitle);
    if (songTokens.length > 0) {
      const matchedSong = songTokens.filter((t) => hay.includes(t)).length;
      const needed = songTokens.length === 1 ? 1 : Math.ceil(songTokens.length * 0.5);
      if (matchedSong >= needed) return true;
    }
  }

  // Otherwise require strong match against the anime's own title tokens!
  for (const animeTitle of animeTitles) {
    const cleanFull = animeTitle
      .toLowerCase()
      .replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9faf\s]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (cleanFull.length >= 4 && hay.includes(cleanFull)) return true;

    const tokens = significantTokens(animeTitle);
    if (!tokens.length) continue;
    const matched = tokens.filter((t) => hay.includes(t)).length;
    if (tokens.length === 1 && matched === 1 && tokens[0].length >= 4) return true;
    if (tokens.length >= 2 && matched >= Math.min(2, tokens.length)) return true;
  }

  return false;
}

/** Rank verified full-length YouTube matches for an official MAL theme song. */
export function rankYoutubeMatches(
  candidates: YoutubeSearchCandidate[],
  songTitle: string,
  artist: string,
  animeTitles: string[],
  maxMatches = 3
): YoutubeSearchCandidate[] {
  const valid = candidates.filter((c) =>
    isRelevantToAnime(c.title, c.author, animeTitles, songTitle)
  );
  if (!valid.length) return [];

  const songTokens = significantTokens(songTitle);
  const artistTokens = significantTokens(artist);

  const score = (c: YoutubeSearchCandidate): number => {
    let s = 0;
    const hay = `${c.title} ${c.author}`.toLowerCase();
    for (const tok of songTokens) if (hay.includes(tok)) s += 20;
    for (const tok of artistTokens) if (hay.includes(tok)) s += 16;
    if (/\b(full|official|music\s+video|mv|original)\b/i.test(c.title)) s += 18;
    // Prefer embed-friendly uploads; Topic/VEVO channels frequently disable third-party embedding
    if (/\b(vevo|-\s*topic)\b/i.test(c.author)) s -= 14;
    else if (/\bofficial\b/i.test(c.author)) s += 8;
    // Prefer complete full songs (2:30 to 5:30) over 1:30 TV size cuts
    if (c.durationSec && c.durationSec >= 165 && c.durationSec <= 360) s += 26;
    else if (c.durationSec && c.durationSec >= 80 && c.durationSec < 165) s += 8;
    if (/\btv\s*size\b/i.test(c.title)) s -= 12;
    if (isCoverNoise(c.title, c.author)) s -= 45;
    return s;
  };

  return [...valid].sort((a, b) => score(b) - score(a)).slice(0, maxMatches);
}

/** Pick the highest-quality full-length YouTube match for an official MAL theme song. */
export function pickBestYoutubeMatch(
  candidates: YoutubeSearchCandidate[],
  songTitle: string,
  artist: string,
  animeTitles: string[]
): YoutubeSearchCandidate | null {
  return rankYoutubeMatches(candidates, songTitle, artist, animeTitles, 1)[0] ?? null;
}

/** Classify whether a track is an Opening (OP), Ending (ED), or Soundtrack (OST). */
export function classifyThemeKind(
  title: string,
  album = "",
  hint?: ThemeKind
): ThemeKind {
  const titleLower = title.toLowerCase();
  const albumLower = album.toLowerCase();
  if (/\b(ending|ed\s*\d*|outro)\b|エンディング/.test(titleLower)) return "ending";
  if (/\b(opening|op\s*\d*|intro)\b|オープニング/.test(titleLower)) return "opening";
  if (/\b(ost|soundtrack|bgm|original\s+score|main\s+theme)\b/.test(titleLower)) return "ost";
  if (hint) return hint;
  const albumHasOp = /\b(opening|op\s*\d*)\b|オープニング/.test(albumLower);
  const albumHasEd = /\b(ending|ed\s*\d*)\b|エンディング/.test(albumLower);
  if (albumHasEd && !albumHasOp) return "ending";
  if (albumHasOp && !albumHasEd) return "opening";
  if (/\b(ost|soundtrack|bgm|original\s+score)\b/.test(albumLower)) return "ost";
  return "opening";
}

/** Normalize a song title for clean deduplication. */
export function normalizeThemeTitle(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\((?:tv\s*size|short\s*ver\.?|full\s*ver\.?|opening\s*theme|ending\s*theme|from\s+[^)]+|feat\.?[^)]+|anime\s*ver\.?)\)/gi, "")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9faf]+/g, " ")
    .trim();
}

/** Deduplicate and rank verified playable theme tracks. */
export function dedupeAndRankThemes(
  tracks: PlayableThemeTrack[],
  animeTitle: string,
  maxTracks = 16
): PlayableThemeTrack[] {
  const valid = tracks.filter(
    (t) =>
      Boolean(t.title?.trim()) &&
      (isValidYoutubeId(t.youtubeId) || isAllowedThemeAudioUrl(t.audioUrl))
  );
  if (!valid.length) return [];

  const titleTokens = significantTokens(animeTitle);

  const scoreTrack = (t: PlayableThemeTrack): number => {
    let score = 0;
    if (t.source === "mal-youtube") score += 90;
    else if (t.source === "catalog") score += 60;
    else if (t.source === "youtube") score += 40;
    if (t.durationSec && t.durationSec >= 150) score += 20;
    const hay = `${t.title} ${t.artist}`.toLowerCase();
    for (const tok of titleTokens) if (hay.includes(tok)) score += 10;
    if (isCoverNoise(t.title, t.artist)) score -= 45;
    if (isBadNoise(t.title)) score -= 80;
    return score;
  };

  // Keep MAL official order intact when source === "mal-youtube", otherwise sort by score
  const malTracks = valid.filter((t) => t.source === "mal-youtube");
  const otherTracks = valid
    .filter((t) => t.source !== "mal-youtube")
    .sort((a, b) => scoreTrack(b) - scoreTrack(a));

  const ordered = [...malTracks, ...otherTracks];
  const seenKeys = new Set<string>();
  const seenIds = new Set<string>();
  const picked: PlayableThemeTrack[] = [];

  for (const track of ordered) {
    const mediaKey = track.youtubeId ? `yt:${track.youtubeId}` : `url:${track.audioUrl}`;
    if (seenIds.has(mediaKey)) continue;
    const norm = normalizeThemeTitle(track.title) || track.title.toLowerCase();
    const dedupeKey = `${track.kind}::${norm}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenIds.add(mediaKey);
    seenKeys.add(dedupeKey);
    picked.push(track);
    if (picked.length >= maxTracks) break;
  }

  return picked;
}

/* ── Client-side cached fetcher ────────────────────────────────────────────── */

const themeCache = new Map<string, { tracks: PlayableThemeTrack[]; at: number }>();
const CLIENT_TTL_MS = 20 * 60_000;

export async function fetchPlayableThemes(
  options: {
    malId?: number | null;
    title: string;
    englishName?: string | null;
    nativeName?: string | null;
    existing?: CatalogThemeInput[];
  },
  signal?: AbortSignal
): Promise<PlayableThemeTrack[]> {
  const primary = (options.englishName || options.title || "").trim();
  if (!primary) return [];

  const cacheKey = `${options.malId ?? ""}|${primary.toLowerCase()}|${(options.title || "").toLowerCase()}`;
  const hit = themeCache.get(cacheKey);
  if (hit && Date.now() - hit.at < CLIENT_TTL_MS) {
    return hit.tracks;
  }

  const catalogPlayable: PlayableThemeTrack[] = [];
  const catalogTitles: string[] = [];

  for (const item of options.existing ?? []) {
    const cleanTitle = item.title?.trim();
    if (!cleanTitle) continue;
    const kind: ThemeKind = /ending/i.test(item.type) ? "ending" : "opening";
    if (isAllowedThemeAudioUrl(item.audioUrl)) {
      catalogPlayable.push({
        id: `cat-${kind}-${cleanTitle}`,
        title: cleanTitle,
        artist: primary,
        kind,
        audioUrl: item.audioUrl!,
        source: "catalog",
      });
    } else {
      catalogTitles.push(cleanTitle);
    }
  }

  const params = new URLSearchParams({ title: options.title.slice(0, 120) });
  if (options.malId && Number.isFinite(options.malId)) {
    params.set("mal", String(options.malId));
  }
  if (options.englishName && options.englishName !== options.title) {
    params.set("english", options.englishName.slice(0, 120));
  }
  if (options.nativeName) {
    params.set("native", options.nativeName.slice(0, 120));
  }
  if (catalogTitles.length) {
    params.set("songs", catalogTitles.slice(0, 6).join("|").slice(0, 260));
  }

  try {
    const res = await fetch(apiUrl(`/api/themes?${params.toString()}`), { signal });
    if (!res.ok) {
      return dedupeAndRankThemes(catalogPlayable, primary);
    }
    const data = (await res.json()) as { ok?: boolean; tracks?: PlayableThemeTrack[] };
    const remote = Array.isArray(data?.tracks) ? data.tracks : [];
    const merged = dedupeAndRankThemes([...remote, ...catalogPlayable], primary);
    if (merged.length > 0) {
      setBoundedMapEntry(themeCache, cacheKey, { tracks: merged, at: Date.now() }, 48);
    }
    return merged;
  } catch {
    return dedupeAndRankThemes(catalogPlayable, primary);
  }
}
