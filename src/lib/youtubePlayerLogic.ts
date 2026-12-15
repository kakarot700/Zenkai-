// ─────────────────────────────────────────────────────────────
//  YouTube-Grade Player Pure Logic
//
//  Decoupled, deterministic helpers for:
//  - Chapter segmentation (Cold Open / Opening / Episode / Ending / Post-Credits)
//  - YouTube speed presets (0.25x–2.0x) & 0.05x fine custom speed clamping
//  - Slide-up fine scrubbing math (0.25x precision when dragging upward)
//  - Timestamped share URL building & `?t=` parsing (HashRouter-safe)
//  - Stats for Nerds bitrate & dropped-frame formatting
// ─────────────────────────────────────────────────────────────

export const YOUTUBE_SPEED_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const;

export const MIN_PLAYBACK_SPEED = 0.25;
export const MAX_PLAYBACK_SPEED = 2;
export const FINE_SCRUB_THRESHOLD_PX = 28;
export const FINE_SCRUB_SCALE = 0.25;

export interface TimeSpan {
  start: number;
  end: number;
}

export type PlayerChapterKind = "cold-open" | "intro" | "episode" | "outro" | "post-credits";

export interface PlayerChapter {
  id: string;
  label: string;
  start: number;
  end: number;
  kind: PlayerChapterKind;
}

export function clampPlaybackSpeed(speed: number): number {
  if (!Number.isFinite(speed)) return 1;
  const clamped = Math.max(MIN_PLAYBACK_SPEED, Math.min(MAX_PLAYBACK_SPEED, speed));
  return Math.round(clamped * 20) / 20;
}

export function formatPlaybackSpeed(speed: number): string {
  const clean = clampPlaybackSpeed(speed);
  if (clean === 1) return "Normal";
  return `${Number(clean.toFixed(2))}×`;
}

/**
 * Builds contiguous chapter segments from anime intro/outro spans so the
 * timeline renders YouTube-style chapter gaps, hover labels, and a chapter drawer.
 */
export function buildPlayerChapters(
  duration: number,
  intro?: TimeSpan | null,
  outro?: TimeSpan | null
): PlayerChapter[] {
  if (!Number.isFinite(duration) || duration <= 5) return [];

  const validIntro =
    intro && Number.isFinite(intro.start) && Number.isFinite(intro.end) && intro.end > intro.start + 1
      ? {
          start: Math.max(0, Math.min(duration, intro.start)),
          end: Math.max(0, Math.min(duration, intro.end)),
        }
      : null;

  const validOutro =
    outro && Number.isFinite(outro.start) && Number.isFinite(outro.end) && outro.end > outro.start + 1
      ? {
          start: Math.max(0, Math.min(duration, outro.start)),
          end: Math.max(0, Math.min(duration, outro.end)),
        }
      : null;

  if (!validIntro && !validOutro) return [];

  const chapters: PlayerChapter[] = [];
  let cursor = 0;

  if (validIntro && validIntro.end > validIntro.start + 1) {
    if (validIntro.start > 3) {
      chapters.push({
        id: "cold-open",
        label: "Cold Open",
        start: 0,
        end: validIntro.start,
        kind: "cold-open",
      });
    }
    const introStart = chapters.length ? validIntro.start : 0;
    chapters.push({
      id: "intro",
      label: "Opening",
      start: introStart,
      end: validIntro.end,
      kind: "intro",
    });
    cursor = validIntro.end;
  }

  if (validOutro && validOutro.start > cursor + 2 && validOutro.end > validOutro.start + 1) {
    chapters.push({
      id: "episode",
      label: "Episode",
      start: cursor,
      end: validOutro.start,
      kind: "episode",
    });
    chapters.push({
      id: "outro",
      label: "Ending",
      start: validOutro.start,
      end: validOutro.end,
      kind: "outro",
    });
    cursor = validOutro.end;
    if (duration - cursor > 4) {
      chapters.push({
        id: "post-credits",
        label: "Post-Credits",
        start: cursor,
        end: duration,
        kind: "post-credits",
      });
    } else if (chapters.length > 0) {
      chapters[chapters.length - 1] = {
        ...chapters[chapters.length - 1],
        end: duration,
      };
    }
  } else if (duration - cursor > 1) {
    chapters.push({
      id: "episode",
      label: "Episode",
      start: cursor,
      end: duration,
      kind: "episode",
    });
  }

  return chapters;
}

export function findChapterAt(
  chapters: readonly PlayerChapter[],
  seconds: number
): PlayerChapter | null {
  if (!chapters.length || !Number.isFinite(seconds)) return null;
  const t = Math.max(0, seconds);
  for (const ch of chapters) {
    if (t >= ch.start && t < ch.end) return ch;
  }
  return chapters[chapters.length - 1] ?? null;
}

/**
 * YouTube-style slide-up fine scrubbing:
 * Pulling the pointer upward by >= 28px while scrubbing slows horizontal
 * movement to 0.25x around the anchor so exact dialogue frames are easy to hit.
 */
export function computeFineScrubRatio(params: {
  pointerRatio: number;
  anchorRatio: number;
  verticalLiftPx: number;
}): { ratio: number; fineScrubbing: boolean } {
  const clamp = (v: number) => Math.max(0, Math.min(1, v));
  const fineScrubbing = params.verticalLiftPx >= FINE_SCRUB_THRESHOLD_PX;
  if (!fineScrubbing) {
    return { ratio: clamp(params.pointerRatio), fineScrubbing: false };
  }
  const delta = (params.pointerRatio - params.anchorRatio) * FINE_SCRUB_SCALE;
  return { ratio: clamp(params.anchorRatio + delta), fineScrubbing: true };
}

/**
 * Parses YouTube-style timestamp parameters: `125`, `125s`, `2m5s`, `1h2m3s`.
 */
export function parseTimestampParam(raw: string | null | undefined): number {
  if (!raw) return 0;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return 0;
  if (/^\d+(\.\d+)?s?$/.test(trimmed)) {
    const val = Number.parseFloat(trimmed);
    return Number.isFinite(val) && val > 0 ? Math.floor(val) : 0;
  }
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(trimmed);
  if (!match) return 0;
  const hours = match[1] ? Number.parseInt(match[1], 10) : 0;
  const mins = match[2] ? Number.parseInt(match[2], 10) : 0;
  const secs = match[3] ? Number.parseInt(match[3], 10) : 0;
  const total = hours * 3600 + mins * 60 + secs;
  return Number.isFinite(total) && total > 0 ? total : 0;
}

/**
 * Produces a clean shareable watch URL with an optional `t=<seconds>` timestamp,
 * supporting both HashRouter (`#/watch/...`) and standard pathname URLs.
 */
export function buildTimestampedWatchUrl(href: string, currentTimeSec?: number): string {
  const sec = currentTimeSec !== undefined ? Math.max(0, Math.floor(currentTimeSec)) : null;
  try {
    const url = new URL(href);
    if (url.hash && url.hash.startsWith("#/")) {
      const hashBody = url.hash.slice(1);
      const qIdx = hashBody.indexOf("?");
      const path = qIdx >= 0 ? hashBody.slice(0, qIdx) : hashBody;
      const params = new URLSearchParams(qIdx >= 0 ? hashBody.slice(qIdx + 1) : "");
      if (sec !== null && sec > 0) {
        params.set("t", String(sec));
      } else {
        params.delete("t");
      }
      const query = params.toString();
      url.hash = `#${path}${query ? `?${query}` : ""}`;
      return url.toString();
    }
    if (sec !== null && sec > 0) {
      url.searchParams.set("t", String(sec));
    } else {
      url.searchParams.delete("t");
    }
    return url.toString();
  } catch {
    return href;
  }
}

export function formatBitrateMbps(bitsPerSec: number | null | undefined): string {
  if (!bitsPerSec || !Number.isFinite(bitsPerSec) || bitsPerSec <= 0) return "Auto";
  const mbps = bitsPerSec / 1_000_000;
  return mbps >= 1 ? `${mbps.toFixed(1)} Mbps` : `${Math.round(bitsPerSec / 1_000)} Kbps`;
}

export function formatFrameDropSummary(dropped: number, total: number): string {
  const safeDropped = Math.max(0, Math.floor(Number.isFinite(dropped) ? dropped : 0));
  const safeTotal = Math.max(0, Math.floor(Number.isFinite(total) ? total : 0));
  if (safeTotal === 0) return "0 dropped of 0";
  return `${safeDropped} dropped of ${safeTotal}`;
}
