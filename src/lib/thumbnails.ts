// ─────────────────────────────────────────────────────────────
//  Lazy-loaded WebVTT Storyboard Thumbnail Parser & Loader
//
//  Dynamically imported by NativePlayer only when a stream provides a valid
//  HTTPS storyboard VTT URL and playback metadata is ready or the user
//  interacts with the timeline. Parses `#xywh=x,y,w,h` sprite cues, resolves
//  relative sprite paths against the VTT base URL, enforces the 4 MB buffered
//  response cap, and performs O(log n) binary-search cue lookup.
// ─────────────────────────────────────────────────────────────

/** Matches `MAX_BUFFERED_BYTES` in `api/media.ts` (4 MB). */
export const MAX_STORYBOARD_VTT_BYTES = 4 * 1024 * 1024;

export interface ThumbnailCue {
  start: number;
  end: number;
  /** Strict HTTPS URL of the resolved sprite sheet or thumbnail frame */
  url: string;
  /** Optional `#xywh=x,y,w,h` sprite crop coordinates */
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

export interface FetchStoryboardOptions {
  /** Route through `/api/media?u=...` on the first request */
  preferRelay?: boolean;
  /** Function that wraps a validated HTTPS URL into the same-origin `/api/media` URL */
  relayUrl: (url: string) => string;
  /** Optional credentials/mode overrides when the API origin is cross-origin */
  relayInit?: RequestInit;
  /** Dependency injection for unit tests */
  fetchImpl?: typeof fetch;
  /** Abort in-flight requests on episode/source change */
  signal?: AbortSignal;
  /** Override maximum buffered VTT byte limit (defaults to 4 MB) */
  maxBytes?: number;
}

/** Reject obvious local/private hosts before fetching or passing to `/api/media`, matching `api/media.ts`. */
const BLOCKED_HOST =
  /^(localhost|.*\.localhost|127\.|0\.0\.0\.0|0\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/i;

const FLEX_TIMING =
  /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{3})\s*-->\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{3})/;

const toSeconds = (h: string | undefined, m: string, s: string, ms: string): number =>
  Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;

/**
 * Validate a URL as strict `https:` on a non-private hostname, matching `targetUrl` in `api/media.ts`.
 */
export function isSafeHttpsUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (!parsed.hostname || BLOCKED_HOST.test(parsed.hostname)) return false;
  const literal = parsed.hostname.replace(/^\[|\]$/g, "");
  if (!literal.includes(".") && !literal.includes(":")) return false;
  return true;
}

/**
 * Resolve a sprite image reference (relative or absolute) against the storyboard VTT base URL,
 * stripping any `#xywh=...` fragment and requiring strict `https:`.
 */
export function resolveSpriteUrl(rawRef: string, vttBaseUrl: string): string | null {
  const trimmed = rawRef.trim();
  if (!trimmed) return null;
  if (!isSafeHttpsUrl(vttBaseUrl)) return null;
  const hashIndex = trimmed.indexOf("#");
  const pathPart = (hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed).trim();
  if (!pathPart) return null;
  try {
    const resolved = new URL(pathPart, vttBaseUrl);
    resolved.hash = "";
    const normalized = resolved.toString();
    return isSafeHttpsUrl(normalized) ? normalized : null;
  } catch {
    return null;
  }
}

function parseXywhFragment(fragment: string): { x: number; y: number; w: number; h: number } | null {
  const match = /^xywh=(\d+(?:\.\d+)?),(\d+(?:\.\d+)?),(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/i.exec(
    fragment.trim()
  );
  if (!match) return null;
  const x = Number(match[1]);
  const y = Number(match[2]);
  const w = Number(match[3]);
  const h = Number(match[4]);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) {
    return null;
  }
  if (x < 0 || y < 0 || w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}

/**
 * Parse a WebVTT storyboard file into sorted `ThumbnailCue` entries.
 * Invalid timestamps, malformed `#xywh` rects, non-HTTPS URLs, and oversized payloads are skipped safely.
 */
export function parseStoryboardVtt(
  vttText: string,
  vttBaseUrl: string,
  maxBytes: number = MAX_STORYBOARD_VTT_BYTES
): ThumbnailCue[] {
  if (typeof vttText !== "string" || !vttText || !isSafeHttpsUrl(vttBaseUrl)) return [];
  if (vttText.length > maxBytes) return [];

  const normalized = vttText.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const blocks = normalized.split(/\n{2,}/);
  const cues: ThumbnailCue[] = [];

  for (let i = 0; i < blocks.length; i += 1) {
    const rawLines = blocks[i].split("\n");
    const lines: string[] = [];
    for (let j = 0; j < rawLines.length; j += 1) {
      lines.push(rawLines[j].trim());
    }
    if (!lines.length) continue;

    const head = lines[0];
    if (
      !head ||
      head.startsWith("WEBVTT") ||
      head.startsWith("NOTE") ||
      head.startsWith("STYLE") ||
      head.startsWith("REGION")
    ) {
      continue;
    }

    let timingIdx = -1;
    let timingMatch: RegExpExecArray | null = null;
    for (let j = 0; j < lines.length; j += 1) {
      const m = FLEX_TIMING.exec(lines[j]);
      if (m) {
        timingIdx = j;
        timingMatch = m;
        break;
      }
    }
    if (!timingMatch || timingIdx < 0) continue;

    const start = toSeconds(timingMatch[1], timingMatch[2], timingMatch[3], timingMatch[4]);
    const end = toSeconds(timingMatch[5], timingMatch[6], timingMatch[7], timingMatch[8]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
      continue;
    }

    let payloadLine = "";
    for (let j = timingIdx + 1; j < lines.length; j += 1) {
      if (lines[j]) {
        payloadLine = lines[j];
        break;
      }
    }
    if (!payloadLine) continue;

    const resolvedUrl = resolveSpriteUrl(payloadLine, vttBaseUrl);
    if (!resolvedUrl) continue;

    const hashIndex = payloadLine.indexOf("#");
    if (hashIndex >= 0) {
      const fragment = payloadLine.slice(hashIndex + 1).trim();
      if (/^xywh=/i.test(fragment)) {
        const rect = parseXywhFragment(fragment);
        if (!rect) continue;
        cues.push({
          start,
          end,
          url: resolvedUrl,
          x: rect.x,
          y: rect.y,
          w: rect.w,
          h: rect.h,
        });
        continue;
      }
    }

    cues.push({
      start,
      end,
      url: resolvedUrl,
    });
  }

  // Ensure monotonic start order for O(log n) binary search
  cues.sort((a, b) => a.start - b.start || a.end - b.end);
  return cues;
}

/**
 * O(log n) binary-search lookup for the storyboard cue covering `timeSec`.
 */
export function findThumbnailCue(
  cues: readonly ThumbnailCue[],
  timeSec: number
): ThumbnailCue | null {
  if (!cues.length || !Number.isFinite(timeSec) || timeSec < 0) return null;

  let lo = 0;
  let hi = cues.length - 1;
  let candidate = -1;

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (cues[mid].start <= timeSec) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (candidate < 0) return null;
  const cue = cues[candidate];
  if (timeSec < cue.end) return cue;
  if (timeSec === cue.end && (candidate === cues.length - 1 || cues[candidate + 1].start > timeSec)) {
    return cue;
  }
  return null;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
  }

  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    return text.length <= maxBytes ? text : null;
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    merged.set(chunks[i], offset);
    offset += chunks[i].byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

/**
 * Fetch and parse a storyboard WebVTT file, falling back to `/api/media?u=...` when
 * `preferRelay` is active or a direct CORS request fails.
 */
export async function fetchStoryboardVtt(
  vttUrl: string,
  options: FetchStoryboardOptions
): Promise<ThumbnailCue[]> {
  if (!isSafeHttpsUrl(vttUrl)) return [];
  const {
    preferRelay = false,
    relayUrl,
    relayInit,
    fetchImpl = fetch,
    signal,
    maxBytes = MAX_STORYBOARD_VTT_BYTES,
  } = options;

  if (signal?.aborted) return [];

  const attemptDirect = async (): Promise<string | null> => {
    try {
      const res = await fetchImpl(vttUrl, {
        method: "GET",
        mode: "cors",
        signal,
      });
      return await readBoundedText(res, maxBytes);
    } catch {
      return null;
    }
  };

  const attemptRelay = async (): Promise<string | null> => {
    try {
      const res = await fetchImpl(relayUrl(vttUrl), {
        method: "GET",
        signal,
        ...relayInit,
      });
      return await readBoundedText(res, maxBytes);
    } catch {
      return null;
    }
  };

  let text: string | null = null;
  if (preferRelay) {
    text = await attemptRelay();
  } else {
    text = await attemptDirect();
    if (text === null && !signal?.aborted) {
      text = await attemptRelay();
    }
  }

  if (!text || signal?.aborted) return [];
  return parseStoryboardVtt(text, vttUrl, maxBytes);
}
