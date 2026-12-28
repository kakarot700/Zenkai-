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

import {
  skipMarkersFromProviderSpans,
  type SkipMarker,
  type SkipMarkerType,
} from "./nativeSource";

export const YOUTUBE_SPEED_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const;

export const MIN_PLAYBACK_SPEED = 0.25;
export const MAX_PLAYBACK_SPEED = 2;
export const FINE_SCRUB_THRESHOLD_PX = 28;
export const FINE_SCRUB_SCALE = 0.25;

export interface TimeSpan {
  start: number;
  end: number;
}

export type PlayerChapterKind = "cold-open" | "recap" | "intro" | "episode" | "outro" | "post-credits";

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

function markerTypeToChapterKind(type: SkipMarkerType): "recap" | "intro" | "outro" {
  switch (type) {
    case "recap":
      return "recap";
    case "op":
    case "mixed-op":
      return "intro";
    case "ed":
    case "mixed-ed":
      return "outro";
  }
}

/**
 * Builds contiguous chapter segments from SkipMarker[] (or legacy intro/outro spans)
 * so the timeline renders YouTube-style chapter gaps, hover labels, and a chapter drawer.
 */
export function buildPlayerChapters(
  duration: number,
  introOrMarkers?: TimeSpan | readonly SkipMarker[] | null,
  outro?: TimeSpan | null
): PlayerChapter[] {
  if (!Number.isFinite(duration) || duration <= 5) return [];

  const rawMarkers: readonly SkipMarker[] = Array.isArray(introOrMarkers)
    ? introOrMarkers
    : skipMarkersFromProviderSpans(introOrMarkers as TimeSpan | null | undefined, outro);

  const normalized: { start: number; end: number; kind: "recap" | "intro" | "outro"; label: string }[] = [];
  for (let i = 0; i < rawMarkers.length; i += 1) {
    const m = rawMarkers[i];
    if (!m || !Number.isFinite(m.start) || !Number.isFinite(m.end)) continue;
    const start = Math.max(0, Math.min(duration, m.start));
    const end = Math.max(0, Math.min(duration, m.end));
    if (end <= start + 1) continue;
    normalized.push({
      start,
      end,
      kind: markerTypeToChapterKind(m.type),
      label: m.label || (m.type === "recap" ? "Recap" : m.type === "ed" || m.type === "mixed-ed" ? "Ending" : "Opening"),
    });
  }

  if (normalized.length === 0) return [];

  normalized.sort((a, b) => a.start - b.start || a.end - b.end);

  const chapters: PlayerChapter[] = [];
  const kindCounts: Record<PlayerChapterKind, number> = {
    "cold-open": 0,
    recap: 0,
    intro: 0,
    episode: 0,
    outro: 0,
    "post-credits": 0,
  };

  const pushChapter = (kind: PlayerChapterKind, label: string, start: number, end: number) => {
    const count = kindCounts[kind];
    kindCounts[kind] = count + 1;
    const id = count === 0 ? kind : `${kind}-${count + 1}`;
    chapters.push({ id, label, start, end, kind });
  };

  let cursor = 0;
  let lastMarkerKind: "recap" | "intro" | "outro" | null = null;

  for (let i = 0; i < normalized.length; i += 1) {
    const marker = normalized[i];
    if (marker.end <= cursor + 1) continue;
    const effectiveStart = Math.max(cursor, marker.start);
    if (marker.end <= effectiveStart + 1) continue;

    if (chapters.length === 0) {
      if (effectiveStart > 3) {
        if (marker.kind === "outro") {
          pushChapter("episode", "Episode", 0, effectiveStart);
        } else {
          pushChapter("cold-open", "Cold Open", 0, effectiveStart);
        }
      }
      const segStart = chapters.length ? effectiveStart : 0;
      pushChapter(marker.kind, marker.label, segStart, marker.end);
    } else {
      if (effectiveStart > cursor + 2) {
        pushChapter("episode", "Episode", cursor, effectiveStart);
        pushChapter(marker.kind, marker.label, effectiveStart, marker.end);
      } else {
        pushChapter(marker.kind, marker.label, cursor, marker.end);
      }
    }

    cursor = marker.end;
    lastMarkerKind = marker.kind;
  }

  if (chapters.length === 0) return [];

  if (lastMarkerKind === "outro") {
    if (duration - cursor > 4) {
      pushChapter("post-credits", "Post-Credits", cursor, duration);
    } else {
      const lastIdx = chapters.length - 1;
      chapters[lastIdx] = {
        ...chapters[lastIdx],
        end: duration,
      };
    }
  } else if (duration - cursor > 1) {
    pushChapter("episode", "Episode", cursor, duration);
  } else {
    const lastIdx = chapters.length - 1;
    chapters[lastIdx] = {
      ...chapters[lastIdx],
      end: duration,
    };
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

// ─────────────────────────────────────────────────────────────
//  Phase 4 — 120fps YouTube UX / Gestures:
//   - 0ms Speculative Desktop Click Coordinator
//   - 110ms-Coalesced Multi-Tap Touch Seek Controller
// ─────────────────────────────────────────────────────────────

export const DESKTOP_DOUBLE_CLICK_WINDOW_MS = 280;
export const TOUCH_SEEK_COALESCE_MS = 110;

export interface DesktopClickCoordinatorOptions {
  windowMs?: number;
  now?: () => number;
  isPaused: () => boolean;
  setPaused: (paused: boolean, options: { silent: boolean }) => void;
  onFullscreen: () => void;
  onSingleClickConfirmed?: () => void;
}

export interface DesktopClickCoordinator {
  handleClick: () => "speculative-toggle" | "double-click-fullscreen";
  cancel: () => void;
}

/**
 * 0ms Speculative Desktop Click coordinator:
 *  - First click immediately toggles playback state (0ms perceived latency)
 *    without waiting 210ms.
 *  - If a second click arrives within `windowMs` (double-click fullscreen),
 *    it silently reverts the speculative play/pause toggle (zero double-icon flash)
 *    and triggers fullscreen.
 */
export function createDesktopClickCoordinator(
  options: DesktopClickCoordinatorOptions
): DesktopClickCoordinator {
  const windowMs = options.windowMs ?? DESKTOP_DOUBLE_CLICK_WINDOW_MS;
  const nowFn = options.now ?? (() => Date.now());
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let lastClickAt = 0;
  let preClickPaused: boolean | null = null;

  const cancel = () => {
    if (pendingTimer !== null) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    preClickPaused = null;
    lastClickAt = 0;
  };

  const handleClick = (): "speculative-toggle" | "double-click-fullscreen" => {
    const now = nowFn();
    if (preClickPaused !== null && now - lastClickAt < windowMs) {
      const revertTo = preClickPaused;
      cancel();
      // Silently restore the pre-click playback state so double-clicking fullscreen
      // never leaves the video unintentionally paused/playing or flashes two icons.
      options.setPaused(revertTo, { silent: true });
      options.onFullscreen();
      return "double-click-fullscreen";
    }

    const wasPaused = options.isPaused();
    preClickPaused = wasPaused;
    lastClickAt = now;

    // 0ms speculative toggle!
    options.setPaused(!wasPaused, { silent: false });

    if (pendingTimer !== null) clearTimeout(pendingTimer);
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      preClickPaused = null;
      options.onSingleClickConfirmed?.();
    }, windowMs);

    return "speculative-toggle";
  };

  return { handleClick, cancel };
}

export interface TouchSeekCoalescerOptions {
  coalesceMs?: number;
  getCurrentTime: () => number;
  getDuration: () => number;
  onCommitSeek: (targetTimeSec: number, totalDeltaSec: number, side: "left" | "right") => void;
}

export interface TouchSeekCoalescer {
  /** Queue a tap delta (e.g. +10 or -10). Returns the immediately predicted target & accumulated delta. */
  tap: (deltaSec: number, side: "left" | "right") => { targetTimeSec: number; pendingDeltaSec: number };
  /** Flush any pending coalesced seek immediately. */
  flush: () => void;
  /** Cancel pending coalesced seek without committing. */
  cancel: () => void;
}

/**
 * 110ms-Coalesced Touch Seek Controller:
 * Rapid multi-taps (e.g. triple-tap +10s/+10s/+10s = +30s) update UI feedback
 * immediately while coalescing the actual `video.currentTime` seek write into a
 * single clean commit after 110ms of tap quiescence, avoiding HLS buffer thrashing.
 */
export function createTouchSeekCoalescer(
  options: TouchSeekCoalescerOptions
): TouchSeekCoalescer {
  const coalesceMs = options.coalesceMs ?? TOUCH_SEEK_COALESCE_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let baseTimeSec: number | null = null;
  let pendingDeltaSec = 0;
  let pendingSide: "left" | "right" = "right";

  const clampTarget = (t: number): number => {
    const dur = options.getDuration();
    const limit = Number.isFinite(dur) && dur > 0 ? dur : Infinity;
    return Math.max(0, Math.min(limit, t));
  };

  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (baseTimeSec === null || pendingDeltaSec === 0) {
      baseTimeSec = null;
      pendingDeltaSec = 0;
      return;
    }
    const target = clampTarget(baseTimeSec + pendingDeltaSec);
    const delta = pendingDeltaSec;
    const side = pendingSide;
    baseTimeSec = null;
    pendingDeltaSec = 0;
    options.onCommitSeek(target, delta, side);
  };

  const cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    baseTimeSec = null;
    pendingDeltaSec = 0;
  };

  const tap = (deltaSec: number, side: "left" | "right") => {
    if (baseTimeSec === null) {
      baseTimeSec = options.getCurrentTime();
      pendingDeltaSec = 0;
    } else if (pendingSide !== side) {
      // Direction switched mid-burst: flush previous direction cleanly first
      flush();
      baseTimeSec = options.getCurrentTime();
      pendingDeltaSec = 0;
    }

    pendingSide = side;
    pendingDeltaSec += deltaSec;
    const targetTimeSec = clampTarget(baseTimeSec + pendingDeltaSec);

    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(flush, coalesceMs);

    return { targetTimeSec, pendingDeltaSec };
  };

  return { tap, flush, cancel };
}

