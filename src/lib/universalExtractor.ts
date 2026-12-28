// ─────────────────────────────────────────────────────────────
//  Universal Server-Side Direct HLS/MP4 Stream Harvester
//
//  Pure, zero-eval HTML/JSON extractor shared by Node (/api/source.ts)
//  and Cloudflare Pages Edge (/functions/api/source.ts) so ALL 10 anime
//  server families stream cleanly inside Zenkai's Own Player (NativePlayer).
// ─────────────────────────────────────────────────────────────

import { parseSkipSpan, type SkipSpan } from "./nativeSource.js";

export interface ExtractedTrack {
  url: string;
  label: string;
}

export interface UniversalExtraction {
  /** Ranked candidate HLS (.m3u8) or progressive (.mp4) HTTPS URLs */
  streams: string[];
  /** Extracted WebVTT / SRT subtitle tracks */
  tracks: ExtractedTrack[];
  /** Optional WebVTT storyboard thumbnails URL */
  thumbnails?: string | null;
  /** Optional intro/outro skip ranges */
  intro?: SkipSpan | null;
  outro?: SkipSpan | null;
  /** Allowlisted nested embed URLs (e.g. megaplay/megavid/kuroko/zoko) */
  nestedEmbeds: string[];
}

export const UNIVERSAL_PROVIDER_HOSTS = new Set([
  "https://vidhawk.buzz",
  "https://tryembed.us.cc",
  "https://babastream.top",
  "https://aniembed.se",
  "https://vidnest.fun",
  "https://www.vidy.st",
]);

const NESTED_DIRECT_HOSTS = new Set([
  "megaplay.buzz",
  "ani.megaplay.su",
  "megavid.buzz",
  "zokoanime.video",
  "kuroko.cc",
]);

/** Build the upstream embed page URL for any universal provider host. */
export function buildUniversalEmbedUrls(
  host: string,
  keyed: "mal" | "ani",
  id: string,
  ep: string,
  lang: "sub" | "dub"
): string[] {
  const safeId = encodeURIComponent(id);
  const safeEp = encodeURIComponent(ep);
  switch (host) {
    case "https://vidhawk.buzz":
      return [
        `${host}/embed/${keyed}/${safeId}/${safeEp}/${lang}?server=flow`,
        `${host}/embed/${keyed}/${safeId}/${safeEp}/${lang}?server=zuri`,
      ];
    case "https://tryembed.us.cc":
      return keyed === "mal"
        ? [`${host}/embed/anime/mal/${safeId}/${safeEp}/${lang}?autoNext=false`]
        : [`${host}/embed/anime/${safeId}/${safeEp}/${lang}?autoNext=false`];
    case "https://babastream.top":
      return [`${host}/embed/${safeId}/${safeEp}/${lang}`];
    case "https://aniembed.se":
      return [`${host}/e/${safeId}/${safeEp}?lang=${lang}`];
    case "https://vidnest.fun":
      return [
        `${host}/anime/${safeId}/${safeEp}/${lang}`,
        `${host}/animepahe/${safeId}/${safeEp}/${lang}`,
      ];
    case "https://www.vidy.st":
      return [`${host}/anime/${safeId}/${safeEp}?nextEpisode=true`];
    default:
      return [];
  }
}

function unescapeUrl(raw: string): string {
  return raw
    .replace(/\\u0026/gi, "&")
    .replace(/\\u002f/gi, "/")
    .replace(/\\\//g, "/")
    .replace(/&amp;/g, "&")
    .trim();
}

function normalizeHttpsUrl(raw: string, baseOrigin?: string): string | null {
  const cleaned = unescapeUrl(raw).replace(/^['"]|['"]$/g, "");
  if (!cleaned) return null;
  try {
    const url = cleaned.startsWith("//")
      ? new URL(`https:${cleaned}`)
      : cleaned.startsWith("/") && baseOrigin
        ? new URL(cleaned, baseOrigin)
        : new URL(cleaned);
    if (url.protocol !== "https:") return null;
    if (!url.hostname || !url.hostname.includes(".")) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function isLikelyAdOrAssetUrl(url: string): boolean {
  return /(\.js|\.css|\.png|\.jpe?g|\.webp|\.svg|\.ico|\.woff2?|doubleclick|googlesyndication|popads|adsterra|propeller|disable-devtool)/i.test(
    url
  );
}

function inferTrackLabel(url: string, hint?: string): string {
  if (hint && hint.trim() && !/^https?:/i.test(hint.trim())) {
    return hint.trim();
  }
  const lower = url.toLowerCase();
  if (/eng|en[-_.]/i.test(lower)) return "English";
  if (/jpn|ja[-_.]/i.test(lower)) return "Japanese";
  if (/spa|es[-_.]/i.test(lower)) return "Spanish";
  if (/fra|fr[-_.]/i.test(lower)) return "French";
  if (/ara|ar[-_.]/i.test(lower)) return "Arabic";
  if (/deu|ger|de[-_.]/i.test(lower)) return "German";
  if (/por|pt[-_.]/i.test(lower)) return "Portuguese";
  return "Subtitles";
}

function decodeBase64Utf8(raw: string): string | null {
  try {
    if (typeof atob === "function") {
      const bin = atob(raw);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    }
    if (typeof Buffer !== "undefined") {
      return Buffer.from(raw, "base64").toString("utf-8");
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Pure static extractor for HTML/JSON returned by embedded anime servers.
 * Discovers direct HLS/MP4 playlists, WebVTT/SRT subtitles, intro/outro spans,
 * and allowlisted nested direct-provider embed URLs without ever executing JS.
 */
export function extractStreamsFromHtml(html: string, baseOrigin?: string): UniversalExtraction {
  const streams: string[] = [];
  const seenStreams = new Set<string>();
  const tracks: ExtractedTrack[] = [];
  const seenTracks = new Set<string>();
  const nestedEmbeds: string[] = [];
  const seenEmbeds = new Set<string>();
  let thumbnails: string | null = null;
  let intro: SkipSpan | null = null;
  let outro: SkipSpan | null = null;

  const pushThumbnail = (candidate: string | null) => {
    if (!thumbnails && candidate) thumbnails = candidate;
  };

  const pushStream = (candidate: string | null) => {
    if (!candidate || seenStreams.has(candidate) || isLikelyAdOrAssetUrl(candidate)) return;
    seenStreams.add(candidate);
    streams.push(candidate);
  };

  const pushTrack = (candidate: string | null, labelHint?: string) => {
    if (!candidate || seenTracks.has(candidate)) return;
    if (/(?:thumb|sprite|preview)/i.test(candidate) && /\.vtt(\?|$)/i.test(candidate)) {
      pushThumbnail(candidate);
      return;
    }
    if (/(?:thumb|sprite|preview|bif|chapter)/i.test(candidate)) return;
    seenTracks.add(candidate);
    tracks.push({ url: candidate, label: inferTrackLabel(candidate, labelHint) });
  };

  const pushNested = (candidate: string | null) => {
    if (!candidate || seenEmbeds.has(candidate)) return;
    try {
      const host = new URL(candidate).hostname.toLowerCase();
      if (!NESTED_DIRECT_HOSTS.has(host)) return;
      seenEmbeds.add(candidate);
      nestedEmbeds.push(candidate);
    } catch {
      // ignore invalid URL
    }
  };

  const scanText = (source: string) => {
    if (!source) return;

    // 1. Direct HLS .m3u8 and progressive .mp4 URLs (raw or JSON-escaped)
    const mediaRegex =
      /(?:https?:\\?\/\\?\/|\/\/)[^"'\s<>\\()]+?\.(?:m3u8|mp4)(?:\?[^"'\s<>\\()]*)?/gi;
    for (const match of source.matchAll(mediaRegex)) {
      pushStream(normalizeHttpsUrl(match[0], baseOrigin));
    }

    // 2. Explicit WebVTT / SRT subtitle objects with nearby labels (parsed before bare fields)
    const trackObjRegex =
      /\{[^{}]{0,260}?(?:["']?(?:file|url|src)["']?\s*:\s*["'](https?:\\?\/\\?\/[^"'\s<>]+?\.(?:vtt|srt)(?:\?[^"'\s<>]*)?)["'])[^{}]{0,260}?\}/gi;
    for (const match of source.matchAll(trackObjRegex)) {
      const block = match[0];
      const url = normalizeHttpsUrl(match[1], baseOrigin);
      if (/thumbnails/i.test(block)) {
        if (url && /\.vtt(\?|$)/i.test(url)) pushThumbnail(url);
        continue;
      }
      if (/chapters/i.test(block)) continue;
      const labelMatch = block.match(/["']?(?:label|lang|language)["']?\s*:\s*["']([^"']{1,40})["']/i);
      pushTrack(url, labelMatch?.[1]);
    }

    // 2b. Explicit top-level thumbnails VTT field
    const thumbFieldRegex =
      /["']?thumbnails["']?\s*:\s*["'](https?:\\?\/\\?\/[^"'\s<>]+?\.vtt(?:\?[^"'\s<>]*)?)["']/gi;
    for (const match of source.matchAll(thumbFieldRegex)) {
      pushThumbnail(normalizeHttpsUrl(match[1], baseOrigin));
    }

    // 3. Structured player fields: "file":"...", "hls":"...", "hlsUrl":"...", "streamUrl":"...", "playlist":"..."
    const fieldRegex =
      /["']?(?:file|hls|hlsUrl|streamUrl|playlist|videoUrl|m3u8)["']?\s*:\s*["'](https?:\\?\/\\?\/[^"'\s<>]+?)["']/gi;
    for (const match of source.matchAll(fieldRegex)) {
      const url = normalizeHttpsUrl(match[1], baseOrigin);
      if (!url) continue;
      if (/\.(vtt|srt|ass)(\?|$)/i.test(url)) {
        pushTrack(url);
      } else {
        pushStream(url);
      }
    }

    // 4. Bare .vtt subtitle URLs anywhere in HTML/JSON
    const vttRegex = /(?:https?:\\?\/\\?\/|\/\/)[^"'\s<>\\()]+?\.vtt(?:\?[^"'\s<>\\()]*)?/gi;
    for (const match of source.matchAll(vttRegex)) {
      pushTrack(normalizeHttpsUrl(match[0], baseOrigin));
    }

    // 5. Intro / Outro skip spans in JSON
    if (!intro) {
      const introMatch = source.match(
        /["']?intro["']?\s*:\s*\{\s*["']?start["']?\s*:\s*(\d+(?:\.\d+)?)\s*,\s*["']?end["']?\s*:\s*(\d+(?:\.\d+)?)/i
      );
      if (introMatch) {
        intro = parseSkipSpan({ start: Number(introMatch[1]), end: Number(introMatch[2]) });
      }
    }
    if (!outro) {
      const outroMatch = source.match(
        /["']?outro["']?\s*:\s*\{\s*["']?start["']?\s*:\s*(\d+(?:\.\d+)?)\s*,\s*["']?end["']?\s*:\s*(\d+(?:\.\d+)?)/i
      );
      if (outroMatch) {
        outro = parseSkipSpan({ start: Number(outroMatch[1]), end: Number(outroMatch[2]) });
      }
    }

    // 6. Allowlisted nested direct-provider embeds (MegaPlay, MegaVid, Zoko, Kuroko)
    const nestedRegex =
      /https?:\\?\/\\?\/(?:megaplay\.buzz|ani\.megaplay\.su|megavid\.buzz|zokoanime\.video|kuroko\.cc)\\?\/[^"'\s<>\\]+/gi;
    for (const match of source.matchAll(nestedRegex)) {
      pushNested(normalizeHttpsUrl(match[0], baseOrigin));
    }
  };

  scanText(html);

  // 7. Also inspect safe base64 payloads inside `atob("...")` (no eval, pure decode)
  const atobRegex = /atob\(\s*["']([A-Za-z0-9+/=_-]{24,4000})["']\s*\)/g;
  let decodedCount = 0;
  for (const match of html.matchAll(atobRegex)) {
    if (decodedCount >= 8) break;
    decodedCount += 1;
    const decoded = decodeBase64Utf8(match[1]);
    if (decoded) scanText(decoded);
  }

  // Prefer HLS (.m3u8) ahead of progressive (.mp4) for adaptive quality + subtitles
  streams.sort((a, b) => {
    const aHls = /\.m3u8(\?|$)/i.test(a) ? 0 : 1;
    const bHls = /\.m3u8(\?|$)/i.test(b) ? 0 : 1;
    return aHls - bHls;
  });

  return {
    streams,
    tracks,
    ...(thumbnails ? { thumbnails } : {}),
    ...(intro ? { intro } : {}),
    ...(outro ? { outro } : {}),
    nestedEmbeds,
  };
}
