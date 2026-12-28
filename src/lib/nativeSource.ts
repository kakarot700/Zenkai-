// ─────────────────────────────────────────────────────────────
//  The ad-free road: an episode's own playlist, not the host's page.
//
//  Every provider we list ships a *page* — a player with its own script,
//  its own ad slots and its own idea of what a tap means. But a few of them
//  also document a JSON endpoint behind that page:
//
//      GET <host>/api/{mal|ani}/{id}/{ep}/{sub|dub}
//        → { source: "https://…/master.m3u8", tracks: [{ file, label }],
//            intro: {…}, outro: {…} }
//
//  If the app can read that, it can play the episode itself in a plain
//  <video>. No third-party page is loaded at all, which means no ads, no
//  popups and no redirects — not blocked, *absent*. Availability stops being
//  a guess as well: a missing episode is a 404 or an empty body, known in one
//  request instead of twenty seconds of watching a blank frame.
//
//  The endpoint is origin-gated ("the calling site must be an allowed
//  origin"), so the call is made from our own server, where an allowlist of
//  other people's websites does not apply. What comes back is normalised
//  here, in one place, so the player never has to know which provider it is.
// ─────────────────────────────────────────────────────────────

import type { StreamLang } from "@/server/streamTypes.js";
import type { Variant } from "./hls.js";
import { apiUrl, isCrossOriginApi } from "./apiOrigin.js";

export interface NativeSpec {
  /** provider origin that serves the documented JSON route */
  host: string;
  /** which catalogue id that route expects */
  keyed: "mal" | "anilist";
  /**
   * Which roads lead to the file, in the order worth trying.
   *
   * `page` — the embed page carries a `data-id`, and its own
   *          `/videojs/stream/getSources?id=…` answers JSON to anybody
   *          (checked 2025-12: no headers needed, `Access-Control-Allow-Origin: *`).
   *          This is the road the download pipeline already uses, so it is the
   *          one known to work from a browser.
   * `api`  — the documented `/api/{mal|ani}/{id}/{ep}/{lang}` route.
   *
   *          Nothing lists it any more. Checked against the live hosts, the
   *          route does not answer anybody: megaplay.buzz serves its 404 page
   *          and megavid.buzz answers `{"success":false,"code":403}` — the
   *          origin gate their docs describe, which this app cannot join. A
   *          dead second attempt is not free: it is a round trip spent inside
   *          the resolve deadline, and every one of those the player spends
   *          waiting is a second the page could have been playing.
   *
   *          The type keeps it because the server route still exists and a
   *          host that starts answering may be added back with a live check.
   */
  attempts: ("page" | "api")[];
}

/** Providers with a documented JSON route. */
export const NATIVE_SPECS: Record<string, NativeSpec> = {
  megaplay: { host: "https://megaplay.buzz", keyed: "mal", attempts: ["page"] },
  megavid: { host: "https://megavid.buzz", keyed: "mal", attempts: ["page", "api"] },
  "megaplay-mirror": { host: "https://ani.megaplay.su", keyed: "mal", attempts: ["page", "api"] },
  "megaplay-ani": { host: "https://megaplay.buzz", keyed: "anilist", attempts: ["page"] },
  "megavid-ani": { host: "https://megavid.buzz", keyed: "anilist", attempts: ["page", "api"] },
};

/** All 19 routes across all 10 server families supported by server-side direct extraction in /api/source. */
export const DIRECT_EXTRACTOR_SPECS: Record<string, NativeSpec> = {
  ...NATIVE_SPECS,
  kuroko: { host: "https://kuroko.cc", keyed: "anilist", attempts: ["api"] },
  zoko: { host: "https://zokoanime.video", keyed: "mal", attempts: ["api"] },
  "zoko-ani": { host: "https://zokoanime.video", keyed: "anilist", attempts: ["api"] },
  xxiku: { host: "https://player.xxiku.com", keyed: "anilist", attempts: ["api"] },
  "xxiku-mal": { host: "https://player.xxiku.com", keyed: "mal", attempts: ["api"] },
  vidhawk: { host: "https://vidhawk.buzz", keyed: "mal", attempts: ["api"] },
  "vidhawk-ani": { host: "https://vidhawk.buzz", keyed: "anilist", attempts: ["api"] },
  tryembed: { host: "https://tryembed.us.cc", keyed: "anilist", attempts: ["api"] },
  "tryembed-mal": { host: "https://tryembed.us.cc", keyed: "mal", attempts: ["api"] },
  babastream: { host: "https://babastream.top", keyed: "mal", attempts: ["api"] },
  aniembed: { host: "https://aniembed.se", keyed: "anilist", attempts: ["api"] },
  vidnest: { host: "https://vidnest.fun", keyed: "anilist", attempts: ["api"] },
  "vidnest-animepahe": { host: "https://vidnest.fun", keyed: "anilist", attempts: ["api"] },
  vidy: { host: "https://www.vidy.st", keyed: "anilist", attempts: ["api"] },
};

/**
 * Only explicit progressive video containers should bypass hls.js.
 * Anime CDNs frequently serve HLS master playlists without a `.m3u8` suffix
 * (e.g. MegaVid `/uwu/v1...`, Kuroko `/p/...`, Zoko `/master.txt`).
 */
export function isProgressiveVideoUrl(url: string): boolean {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    return /\.(mp4|webm|m4v|mov|ogv)$/.test(pathname);
  } catch {
    return /\.(mp4|webm|m4v|mov|ogv)(\?|$)/i.test(url);
  }
}

export const nativeSpecFor = (id: string | null | undefined): NativeSpec | null =>
  (id && NATIVE_SPECS[id]) || null;

export const directExtractorFor = (id: string | null | undefined): NativeSpec | null =>
  (id && DIRECT_EXTRACTOR_SPECS[id]) || null;

export interface NativeIds {
  malId: number | null;
  aniListId: number | null;
}

/**
 * The request to this app's own `/api/source`, which does the origin-gated
 * fetch server-side. `null` means this source has no id to ask with.
 */
export function sourceRequest(
  spec: NativeSpec,
  ids: NativeIds,
  ep: number | string | null,
  lang: StreamLang,
  options: { fast?: boolean } = {}
): string | null {
  if (ep === null || ep === "") return null;
  const id = spec.keyed === "mal" ? ids.malId : ids.aniListId;
  if (!id) return null;
  const keyed = spec.keyed === "mal" ? "mal" : "ani";
  const params = new URLSearchParams({
    h: spec.host,
    k: keyed,
    id: String(id),
    ep: String(ep),
    lang,
  });
  if (options.fast) params.set("fast", "1");
  return apiUrl(`/api/source?${params.toString()}`);
}

/** The provider's own documented URL, used by the server route. */
export function providerApiUrl(
  host: string,
  keyed: "mal" | "ani",
  id: string | number,
  ep: string | number,
  lang: StreamLang
): string {
  return `${host}/api/${keyed}/${id}/${ep}/${lang}`;
}

export interface SkipSpan {
  start: number;
  end: number;
}

export type SkipMarkerType = "op" | "ed" | "recap" | "mixed-op" | "mixed-ed";
export type SkipMarkerSource = "provider" | "aniskip";

export interface SkipMarker {
  type: SkipMarkerType;
  start: number;
  end: number;
  label: string;
  source: SkipMarkerSource;
}

export function skipMarkerDefaultLabel(type: SkipMarkerType): string {
  switch (type) {
    case "op":
      return "Opening";
    case "mixed-op":
      return "Mixed Opening";
    case "ed":
      return "Ending";
    case "mixed-ed":
      return "Mixed Ending";
    case "recap":
      return "Recap";
  }
}

export function skipMarkersFromProviderSpans(
  intro?: SkipSpan | null,
  outro?: SkipSpan | null
): SkipMarker[] {
  const markers: SkipMarker[] = [];
  if (intro && Number.isFinite(intro.start) && Number.isFinite(intro.end) && intro.end > intro.start) {
    markers.push({
      type: "op",
      start: intro.start,
      end: intro.end,
      label: skipMarkerDefaultLabel("op"),
      source: "provider",
    });
  }
  if (outro && Number.isFinite(outro.start) && Number.isFinite(outro.end) && outro.end > outro.start) {
    markers.push({
      type: "ed",
      start: outro.start,
      end: outro.end,
      label: skipMarkerDefaultLabel("ed"),
      source: "provider",
    });
  }
  markers.sort((a, b) => a.start - b.start || a.end - b.end);
  return markers;
}

function spansOverlap(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  return a.start < b.end && b.start < a.end;
}

function isValidMarker(marker: SkipMarker): boolean {
  return (
    Number.isFinite(marker.start) &&
    Number.isFinite(marker.end) &&
    marker.start >= 0 &&
    marker.end > marker.start &&
    marker.end <= 86_400
  );
}

/**
 * Deterministically merges provider skip spans and AniSkip markers:
 * - Preserves provider `op` (intro) and `ed` (outro) markers when present.
 * - Fills missing `op` or `ed` markers from AniSkip.
 * - Includes non-overlapping `recap`, `mixed-op`, and `mixed-ed` markers from AniSkip.
 * - Returns all accepted markers sorted by `start` ascending.
 */
export function mergeSkipMarkers(
  providerMarkers: readonly SkipMarker[],
  aniSkipMarkers: readonly SkipMarker[]
): SkipMarker[] {
  const accepted: SkipMarker[] = [];
  let hasProviderOp = false;
  let hasProviderEd = false;

  const sortedProvider = providerMarkers
    .filter(isValidMarker)
    .slice()
    .sort((a, b) => a.start - b.start || a.end - b.end);

  for (const marker of sortedProvider) {
    if (accepted.some((existing) => spansOverlap(existing, marker))) continue;
    accepted.push(marker);
    if (marker.type === "op") hasProviderOp = true;
    if (marker.type === "ed") hasProviderEd = true;
  }

  const sortedAniSkip = aniSkipMarkers
    .filter(isValidMarker)
    .slice()
    .sort((a, b) => a.start - b.start || a.end - b.end);

  for (const marker of sortedAniSkip) {
    if (marker.type === "op" && hasProviderOp) continue;
    if (marker.type === "ed" && hasProviderEd) continue;
    if (accepted.some((existing) => spansOverlap(existing, marker))) continue;
    accepted.push(marker);
  }

  accepted.sort((a, b) => a.start - b.start || a.end - b.end);
  return accepted;
}

export interface ResolvedSource {
  playlist: string;
  tracks: { url: string; label: string }[];
  thumbnails?: string | null;
  intro?: SkipSpan | null;
  outro?: SkipSpan | null;
  /** Pre-parsed HLS master variants extracted during server-side playlist verification (0ms quality discovery). */
  variants?: Variant[];
}

const https = (value: unknown): string | null =>
  typeof value === "string" && /^https:\/\//i.test(value.trim()) ? value.trim() : null;

export function parseSkipSpan(value: unknown): SkipSpan | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const start = Number(record.start);
  const end = Number(record.end);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start < 0 || end <= start || end > 86_400) return null;
  return { start, end };
}

const urlIn = (value: unknown): string | null => {
  if (typeof value === "string") return https(value);
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  return https(record.file) ?? https(record.url) ?? https(record.src);
};

/**
 * Normalise the several shapes these endpoints use. Kept deliberately total:
 * a payload this function does not understand returns `null`, and the caller
 * falls back to the provider's page instead of showing an empty player.
 */
export function parseSourcePayload(payload: unknown): ResolvedSource | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;

  const direct = urlIn(record.source) ?? urlIn(record.sources) ?? urlIn(record.file) ?? urlIn(record.src);
  let playlist = direct;
  if (!playlist) {
    for (const candidate of [record.sources, record.source]) {
      if (Array.isArray(candidate) && candidate.length) {
        playlist = urlIn(candidate[0]);
        if (playlist) break;
      }
    }
  }
  if (!playlist) return null;

  const tracks: { url: string; label: string }[] = [];
  let thumbnails: string | null = urlIn(record.thumbnails);
  const rawTracks = Array.isArray(record.tracks)
    ? record.tracks
    : Array.isArray(record.subtitles)
      ? record.subtitles
      : [];
  for (const track of rawTracks) {
    const url = urlIn(track);
    if (!url) continue;
    const meta = (track ?? {}) as Record<string, unknown>;
    const kind = typeof meta.kind === "string" ? meta.kind.toLowerCase() : "";
    if (kind === "thumbnails") {
      if (!thumbnails) thumbnails = url;
      continue;
    }
    if (kind === "chapters") continue;
    const label =
      (typeof meta.label === "string" && meta.label) ||
      (typeof meta.lang === "string" && meta.lang) ||
      (typeof meta.kind === "string" && meta.kind) ||
      "Subtitles";
    tracks.push({ url, label });
  }

  let intro = parseSkipSpan(record.intro);
  let outro = parseSkipSpan(record.outro);
  if ((!intro || !outro) && Array.isArray(record.chapters)) {
    for (const chapter of record.chapters) {
      if (!chapter || typeof chapter !== "object") continue;
      const item = chapter as Record<string, unknown>;
      const title = typeof item.title === "string" ? item.title.toLowerCase() : "";
      const span = parseSkipSpan(item);
      if (!span) continue;
      if (!intro && /intro|opening|\bop\b/i.test(title)) intro = span;
      else if (!outro && /outro|ending|\bed\b/i.test(title)) outro = span;
    }
  }

  return {
    playlist,
    tracks,
    ...(thumbnails ? { thumbnails } : {}),
    ...(intro ? { intro } : {}),
    ...(outro ? { outro } : {}),
  };
}

/** `{ ok: false, reason: "missing" }` is a fact; every other failure is a guess. */
export type SourceResponse =
  | {
      ok: true;
      playlist: string;
      tracks: { url: string; label: string }[];
      thumbnails?: string | null;
      intro?: SkipSpan | null;
      outro?: SkipSpan | null;
      variants?: Variant[];
    }
  | { ok: false; reason: "missing" | "unavailable" };

/** Ask this app's own relay; never the provider, which only answers allowlisted sites. */
export async function fetchSource(
  request: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<SourceResponse> {
  const init: RequestInit = isCrossOriginApi()
    ? { headers: { accept: "application/json" }, signal, credentials: "omit", mode: "cors" }
    : { headers: { accept: "application/json" }, signal };
  const response = await fetchImpl(request, init);
  if (!response.ok) return { ok: false, reason: "unavailable" };
  try {
    return parseSourceResponse(await response.json());
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}

export function parseSourceResponse(payload: unknown): SourceResponse {
  const record = (payload ?? {}) as Record<string, unknown>;
  if (record.ok === true) {
    const playlist = https(record.playlist);
    if (playlist) {
      const tracks = Array.isArray(record.tracks)
        ? (record.tracks as unknown[]).flatMap((track) => {
            const url = https((track as Record<string, unknown>)?.url);
            if (!url) return [];
            const label = (track as Record<string, unknown>)?.label;
            return [{ url, label: typeof label === "string" && label ? label : "Subtitles" }];
          })
        : [];
      const thumbnails = https(record.thumbnails);
      const intro = parseSkipSpan(record.intro);
      const outro = parseSkipSpan(record.outro);
      const variants = Array.isArray(record.variants)
        ? (record.variants as unknown[]).flatMap((item) => {
            if (!item || typeof item !== "object") return [];
            const v = item as Record<string, unknown>;
            const url = https(v.url);
            if (!url) return [];
            const height =
              typeof v.height === "number" && Number.isFinite(v.height) && v.height > 0
                ? Math.round(v.height)
                : null;
            const bandwidth =
              typeof v.bandwidth === "number" && Number.isFinite(v.bandwidth) && v.bandwidth > 0
                ? Math.round(v.bandwidth)
                : 0;
            return [{ url, bandwidth, height }];
          })
        : [];
      return {
        ok: true,
        playlist,
        tracks,
        ...(thumbnails ? { thumbnails } : {}),
        ...(intro ? { intro } : {}),
        ...(outro ? { outro } : {}),
        ...(variants.length ? { variants } : {}),
      };
    }
  }
  return { ok: false, reason: record.reason === "missing" ? "missing" : "unavailable" };
}
