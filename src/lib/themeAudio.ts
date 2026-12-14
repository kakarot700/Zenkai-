// ─────────────────────────────────────────────────────────────
//  Full-Length Anime Theme Song Audio Resolver & M4A Builder
//
//  Runtime-neutral (pure Web Fetch API — runs identically on Cloudflare Pages
//  Workers, Vercel Serverless Functions, and local Vite dev).
//
//  Resolves official anime OP / ED / OST tracks to complete 3–5 minute
//  studio-quality 160 kbps AAC (.m4a) or MP3 (.mp3) files with strict
//  allowlisted-host SSRF protection and progressive MP4 indexing.
// ─────────────────────────────────────────────────────────────

import { parseMedia } from "./hls.js";
import { fmp4ToProgressiveMp4 } from "./progressive.js";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const MAX_AUDIO_BYTES = 24 * 1024 * 1024;
const CLIENT_ID_TTL_MS = 6 * 60 * 60_000;
const DOWNLOAD_CONCURRENCY = 12;

let cachedClientId: { value: string; at: number } | null = null;

/** Strict allowlist for outbound audio discovery & CDN fetches (zero SSRF). */
export function isAllowedAudioHost(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    const h = parsed.hostname.toLowerCase();
    return (
      h === "soundcloud.com" ||
      h === "api-v2.soundcloud.com" ||
      h.endsWith(".sndcdn.com") ||
      h.endsWith(".soundcloud.cloud")
    );
  } catch {
    return false;
  }
}

/** Build a filesystem- and HTTP-header-safe audio filename (strips CR/LF, quotes, slashes). */
export function safeAudioFilename(title: string, artist: string, ext: "m4a" | "mp3"): string {
  const cleanPart = (raw: string, max: number) =>
    raw
      .normalize("NFKC")
      .replace(/[\r\n\t\u0000-\u001f<>:"/\\|?*]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[. ]+$/, "")
      .slice(0, max)
      .replace(/[. ]+$/, "");

  const cleanTitle = cleanPart(title, 72) || "Anime Theme";
  const cleanArtist = cleanPart(artist, 42);
  const stem = cleanArtist ? `${cleanTitle} - ${cleanArtist}` : cleanTitle;
  return `${stem}.${ext}`;
}

export function audioContentDisposition(filename: string, inline: boolean): string {
  const ascii =
    filename
      .replace(/[^\x20-\x7e]/g, "")
      .replace(/["\\\r\n]/g, "")
      .trim() || "anime-theme.m4a";
  const mode = inline ? "inline" : "attachment";
  return `${mode}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

interface ScTranscoding {
  url?: string;
  snipped?: boolean;
  format?: { protocol?: string; mime_type?: string };
}

export interface ScTrackCandidate {
  title?: string;
  duration?: number;
  user?: { username?: string };
  media?: { transcodings?: ScTranscoding[] };
}

function normalizeWords(raw: string): string[] {
  return raw
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9faf]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

/** Score a candidate audio track for exact full-song match (rejects snippets, remixes, covers). */
export function scoreAudioCandidate(
  candidate: ScTrackCandidate,
  songTitle: string,
  artist: string,
  animeTitle: string
): number {
  const rawTitle = (candidate.title ?? "").trim();
  const durMs = candidate.duration ?? 0;
  if (!rawTitle || durMs < 65_000 || durMs > 600_000) return -1000;

  const transcodings = candidate.media?.transcodings ?? [];
  const playable = transcodings.filter((t) => t.url && !t.snipped && isAllowedAudioHost(t.url));
  if (!playable.length) return -1000;

  const hay = `${rawTitle} ${candidate.user?.username ?? ""}`.toLowerCase();
  const titleWords = normalizeWords(songTitle);
  const artistWords = normalizeWords(artist);
  const animeWords = normalizeWords(animeTitle);

  let score = 0;
  let titleHits = 0;
  for (const w of titleWords) {
    if (hay.includes(w)) {
      titleHits += 1;
      score += 24;
    }
  }
  if (titleWords.length > 0 && titleHits === 0) return -500;

  for (const w of artistWords) {
    if (hay.includes(w)) score += 16;
  }
  for (const w of animeWords) {
    if (hay.includes(w)) score += 10;
  }

  // Prefer full studio-length songs (2:30 – 6:00) over TV-size (1:30)
  if (durMs >= 150_000 && durMs <= 390_000) score += 28;
  else if (durMs >= 80_000 && durMs < 150_000) score += 6;

  // Prefer high-bitrate AAC MP4 HLS or progressive MP3
  const hasAacHls = playable.some(
    (t) => t.format?.protocol === "hls" && /mp4/i.test(t.format?.mime_type ?? "")
  );
  const hasProgressiveMp3 = playable.some(
    (t) => t.format?.protocol === "progressive" && /mpeg/i.test(t.format?.mime_type ?? "")
  );
  if (hasAacHls) score += 14;
  else if (hasProgressiveMp3) score += 12;

  // Penalize nightcore, slowed/reverb, 8-bit, piano covers, karaoke, and live rips
  if (/\b(nightcore|slowed|reverb|8d|8-bit|8bit|piano|guitar|violin|drum|cover|karaoke|instrumental|off vocal|remix|lofi|lo-fi|mashup|live)\b/i.test(rawTitle)) {
    score -= 45;
  }
  if (/\b(tv\s*size|tv\s*ver|short\s*ver|preview|teaser)\b/i.test(rawTitle)) {
    score -= 22;
  }
  if (/\b(full|official|original)\b/i.test(rawTitle)) {
    score += 12;
  }

  return score;
}

async function discoverClientId(
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
  forceRefresh = false
): Promise<string | null> {
  if (!forceRefresh && cachedClientId && Date.now() - cachedClientId.at < CLIENT_ID_TTL_MS) {
    return cachedClientId.value;
  }
  try {
    const homeRes = await fetchImpl("https://soundcloud.com", {
      method: "GET",
      redirect: "manual",
      signal,
      headers: { "user-agent": UA, accept: "text/html" },
    });
    if (!homeRes.ok) return null;
    const html = await homeRes.text();
    const scripts = [...html.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[A-Za-z0-9._-]+\.js/g)]
      .map((m) => m[0])
      .reverse()
      .slice(0, 8);

    for (const scriptUrl of scripts) {
      if (!isAllowedAudioHost(scriptUrl)) continue;
      try {
        const res = await fetchImpl(scriptUrl, {
          method: "GET",
          redirect: "manual",
          signal,
          headers: { "user-agent": UA },
        });
        if (!res.ok) continue;
        const js = await res.text();
        const m = js.match(/client_id:"([A-Za-z0-9]{20,40})"/);
        if (m?.[1]) {
          cachedClientId = { value: m[1], at: Date.now() };
          return m[1];
        }
      } catch {
        // try next bundle
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function fetchParallelBytes(
  urls: string[],
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<Uint8Array[]> {
  const results: Uint8Array[] = new Array(urls.length);
  let next = 0;
  let totalBytes = 0;

  const worker = async () => {
    while (next < urls.length) {
      const idx = next;
      next += 1;
      const target = urls[idx];
      if (!isAllowedAudioHost(target)) {
        throw new Error("Audio segment pointed outside allowlisted CDN.");
      }
      const res = await fetchImpl(target, {
        method: "GET",
        redirect: "manual",
        signal,
        headers: { "user-agent": UA },
      });
      if (!res.ok) throw new Error(`Audio CDN returned HTTP ${res.status}`);
      const buf = new Uint8Array(await res.arrayBuffer());
      totalBytes += buf.byteLength;
      if (totalBytes > MAX_AUDIO_BYTES) {
        throw new Error("Audio track exceeds maximum allowed size.");
      }
      results[idx] = buf;
    }
  };

  const count = Math.min(DOWNLOAD_CONCURRENCY, urls.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
  return results;
}

export interface BuiltThemeAudio {
  bytes: Uint8Array;
  contentType: "audio/mp4" | "audio/mpeg";
  ext: "m4a" | "mp3";
  filename: string;
  matchedTitle: string;
  durationSec: number;
}

/**
 * Resolve & build a complete, playable, progressive `.m4a` (or `.mp3`) audio file
 * for an anime opening, ending, or OST track.
 */
export async function buildThemeAudio(
  params: {
    title: string;
    artist?: string;
    anime?: string;
  },
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {}
): Promise<BuiltThemeAudio | null> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const signal = options.signal;

  const cleanTitle = params.title.replace(/\s*\([^)]*\)\s*/g, " ").replace(/\s+/g, " ").trim();
  const cleanArtist = (params.artist ?? "").replace(/\s+/g, " ").trim();
  const cleanAnime = (params.anime ?? "").replace(/\s+/g, " ").trim();
  if (!cleanTitle) return null;

  let clientId = await discoverClientId(fetchImpl, signal, false);
  if (!clientId) return null;

  const queries = [
    `${cleanTitle} ${cleanArtist}`.trim(),
    cleanAnime ? `${cleanTitle} ${cleanAnime}`.trim() : "",
  ].filter((q, i, arr) => q.length >= 2 && arr.indexOf(q) === i);

  let best: ScTrackCandidate | null = null;
  let bestScore = -1000;

  for (const query of queries) {
    const searchUrl = `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(query)}&client_id=${encodeURIComponent(clientId)}&limit=8`;
    let res = await fetchImpl(searchUrl, {
      method: "GET",
      redirect: "manual",
      signal,
      headers: { "user-agent": UA, accept: "application/json" },
    });

    if (res.status === 401 || res.status === 403) {
      clientId = await discoverClientId(fetchImpl, signal, true);
      if (!clientId) return null;
      const retryUrl = `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(query)}&client_id=${encodeURIComponent(clientId)}&limit=8`;
      res = await fetchImpl(retryUrl, {
        method: "GET",
        redirect: "manual",
        signal,
        headers: { "user-agent": UA, accept: "application/json" },
      });
    }
    if (!res.ok) continue;

    const json = (await res.json().catch(() => null)) as { collection?: ScTrackCandidate[] } | null;
    for (const item of json?.collection ?? []) {
      const s = scoreAudioCandidate(item, cleanTitle, cleanArtist, cleanAnime);
      if (s > bestScore) {
        bestScore = s;
        best = item;
      }
    }
    if (best && bestScore >= 36) break;
  }

  if (!best || bestScore < 10) return null;

  const transcodings = (best.media?.transcodings ?? []).filter(
    (t) => t.url && !t.snipped && isAllowedAudioHost(t.url)
  );
  // 1. Prefer high-bitrate AAC fMP4 HLS -> progressive .m4a (universal studio quality)
  // 2. Fallback to progressive MP3
  const chosen =
    transcodings.find(
      (t) => t.format?.protocol === "hls" && /mp4/i.test(t.format?.mime_type ?? "")
    ) ??
    transcodings.find(
      (t) => t.format?.protocol === "progressive" && /mpeg/i.test(t.format?.mime_type ?? "")
    ) ??
    transcodings[0];

  if (!chosen?.url) return null;

  const streamMetaRes = await fetchImpl(
    `${chosen.url}?client_id=${encodeURIComponent(clientId)}`,
    {
      method: "GET",
      redirect: "manual",
      signal,
      headers: { "user-agent": UA, accept: "application/json" },
    }
  );
  if (!streamMetaRes.ok) return null;
  const streamMeta = (await streamMetaRes.json().catch(() => null)) as { url?: string } | null;
  if (!streamMeta?.url || !isAllowedAudioHost(streamMeta.url)) return null;

  const durationSec = Math.round((best.duration ?? 0) / 1000);

  // Progressive MP3 direct stream
  if (chosen.format?.protocol === "progressive") {
    const mp3Res = await fetchImpl(streamMeta.url, {
      method: "GET",
      redirect: "manual",
      signal,
      headers: { "user-agent": UA },
    });
    if (!mp3Res.ok) return null;
    const raw = new Uint8Array(await mp3Res.arrayBuffer());
    if (!raw.byteLength || raw.byteLength > MAX_AUDIO_BYTES) return null;
    return {
      bytes: raw,
      contentType: "audio/mpeg",
      ext: "mp3",
      filename: safeAudioFilename(params.title, cleanArtist, "mp3"),
      matchedTitle: best.title ?? params.title,
      durationSec,
    };
  }

  // HLS AAC fMP4 playlist -> parallel fetch all segments -> indexed progressive .m4a
  const playlistRes = await fetchImpl(streamMeta.url, {
    method: "GET",
    redirect: "manual",
    signal,
    headers: { "user-agent": UA },
  });
  if (!playlistRes.ok) return null;
  const m3u8 = await playlistRes.text();
  const media = parseMedia(m3u8, streamMeta.url);
  if (!media.segments.length) return null;

  const urls = [
    ...(media.init ? [media.init] : []),
    ...media.segments.map((s) => s.url),
  ];
  const parts = await fetchParallelBytes(urls, fetchImpl, signal);

  let total = 0;
  for (const p of parts) total += p.byteLength;
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    joined.set(p, offset);
    offset += p.byteLength;
  }

  const isMp4 = Boolean(media.init);
  const finalBytes = isMp4 ? (fmp4ToProgressiveMp4(joined) ?? joined) : joined;
  const ext: "m4a" | "mp3" = isMp4 ? "m4a" : "mp3";

  return {
    bytes: finalBytes,
    contentType: isMp4 ? "audio/mp4" : "audio/mpeg",
    ext,
    filename: safeAudioFilename(params.title, cleanArtist, ext),
    matchedTitle: best.title ?? params.title,
    durationSec,
  };
}
