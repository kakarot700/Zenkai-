// ─────────────────────────────────────────────────────────────
//  Pure helpers for NativePlayer shortcuts, frame stepping,
//  Escape dismissal coordination, and screenshot capture.
// ─────────────────────────────────────────────────────────────

import type { SubtitleBgColor, SubtitleFont, SubtitleSettings, SubtitleWeight } from "./playerSettings";
import type { SubtitleSegment, VttCue } from "./subtitles";

/** Anime broadcast standard (24000 / 1001 ≈ 23.976 fps). */
export const DEFAULT_FRAME_STEP_SECONDS = 1 / 23.976;

const MIN_FRAME_STEP_SECONDS = 1 / 120;
const MAX_FRAME_STEP_SECONDS = 1 / 10;

/**
 * Resolve a safe single-frame step duration in seconds.
 * Falls back to `1 / 23.976`s when unmeasured or outside 10–120 fps.
 */
export function resolveFrameStepSeconds(estimatedSeconds: number | null | undefined): number {
  if (
    typeof estimatedSeconds === "number" &&
    Number.isFinite(estimatedSeconds) &&
    estimatedSeconds >= MIN_FRAME_STEP_SECONDS &&
    estimatedSeconds <= MAX_FRAME_STEP_SECONDS
  ) {
    return estimatedSeconds;
  }
  return DEFAULT_FRAME_STEP_SECONDS;
}

/**
 * Update a smoothed frame-duration estimate from consecutive
 * `requestVideoFrameCallback` `mediaTime` samples.
 */
export function updateEstimatedFrameDuration(
  prevSeconds: number | null,
  deltaMediaTime: number,
  frameCount = 1
): number | null {
  if (!Number.isFinite(deltaMediaTime) || deltaMediaTime <= 0) return prevSeconds;
  const frames = Number.isFinite(frameCount) && frameCount >= 1 ? frameCount : 1;
  const sample = deltaMediaTime / frames;
  if (sample < MIN_FRAME_STEP_SECONDS || sample > MAX_FRAME_STEP_SECONDS) {
    return prevSeconds;
  }
  if (prevSeconds === null || !Number.isFinite(prevSeconds)) {
    return sample;
  }
  return prevSeconds * 0.8 + sample * 0.2;
}

/**
 * Build a collision-free PNG screenshot filename with millisecond precision.
 */
export function formatScreenshotFilename(title: string, currentTimeSeconds: number): string {
  const safeTitle = title.replace(/[^\w\s-]+/g, "").trim() || "zenkai-frame";
  const t = Number.isFinite(currentTimeSeconds) && currentTimeSeconds > 0 ? currentTimeSeconds : 0;
  const totalMs = Math.round(t * 1000);
  const secs = Math.floor(totalMs / 1000);
  const ms = String(totalMs % 1000).padStart(3, "0");
  return `${safeTitle}_${secs}s-${ms}ms.png`;
}

export type FrameOrSpeedAction = "frame-prev" | "frame-next" | "speed-down" | "speed-up" | null;

/**
 * Strictly separate unshifted `,` / `.` frame stepping from `<` / `>` playback speed.
 */
export function resolveFrameOrSpeedShortcut(event: {
  key: string;
  shiftKey: boolean;
}): FrameOrSpeedAction {
  if (!event.shiftKey && event.key === ",") return "frame-prev";
  if (!event.shiftKey && event.key === ".") return "frame-next";
  if (event.key === "<") return "speed-down";
  if (event.key === ">") return "speed-up";
  return null;
}

/**
 * Build the desktop keyboard shortcuts cheat-sheet rows bound to live `seekStep`.
 */
export function buildPlayerShortcutRows(seekStep: number): ReadonlyArray<readonly [string, string]> {
  const safeStep = Number.isFinite(seekStep) && seekStep > 0 ? Math.round(seekStep) : 10;
  return [
    ["Space / K", "Play · Pause"],
    ["← / →", `Seek ±${safeStep}s`],
    ["J / L", "Seek ±10s"],
    ["Home / End", "Start / End"],
    ["0–9", "Jump 0–90%"],
    ["Shift+N / P", "Next / Prev ep"],
    ["T / I / F", "Theater / Mini / Full"],
    ["M / ↑ / ↓", "Mute · Volume"],
    ["C / + / −", "Captions · Size"],
    ["[ / ] · G / H", "Sub sync ±50ms"],
    ["\\", "Reset sub sync"],
    ["< / >", "Speed 0.25–2×"],
    [", / .", "Frame step ±1f"],
    ["Shift+S", "Screenshot"],
    ["S / A", "+85s OP · A–B Loop"],
  ];
}

/**
 * Determine whether `WatchAnime` should unwind a page-level mode on `Escape`.
 * Returns `false` if the event was already handled or a player/native overlay is open.
 */
export function shouldWatchAnimeHandleEscape(state: {
  key: string;
  defaultPrevented: boolean;
  hasFullscreen: boolean;
  hasOpenDialog: boolean;
  hasPlayerOverlay: boolean;
}): boolean {
  if (state.key !== "Escape") return false;
  if (state.defaultPrevented) return false;
  if (state.hasFullscreen) return false;
  if (state.hasOpenDialog) return false;
  if (state.hasPlayerOverlay) return false;
  return true;
}

const CANVAS_FONT_FAMILIES: Record<SubtitleFont, string> = {
  cinema: '"Plus Jakarta Sans", "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  sans: '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  clean: 'system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif',
  rounded: '"SF Pro Rounded", "Nunito", "Plus Jakarta Sans", ui-rounded, system-ui, sans-serif',
  serif: 'Georgia, "Iowan Old Style", "Times New Roman", serif',
  mono: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
};

const CANVAS_FONT_WEIGHTS: Record<SubtitleWeight, number> = {
  normal: 500,
  medium: 600,
  bold: 700,
};

function canvasBgFill(bgColor: SubtitleBgColor, bgOpacity: number): string | null {
  const alpha = Math.max(0, Math.min(100, bgOpacity)) / 100;
  if (alpha <= 0.01) return null;
  if (bgColor === "black") return `rgba(6, 8, 12, ${alpha.toFixed(2)})`;
  if (bgColor === "navy") return `rgba(18, 25, 44, ${alpha.toFixed(2)})`;
  return `rgba(28, 38, 66, ${(alpha * 0.82).toFixed(2)})`;
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function segmentFont(
  sub: SubtitleSettings,
  fontSizePx: number,
  italic: boolean
): string {
  const style = italic ? "italic " : "";
  return `${style}${CANVAS_FONT_WEIGHTS[sub.weight]} ${fontSizePx}px ${CANVAS_FONT_FAMILIES[sub.font]}`;
}

function wrapSegments(
  ctx: CanvasRenderingContext2D,
  segments: SubtitleSegment[],
  maxWidth: number,
  sub: SubtitleSettings,
  fontSizePx: number
): SubtitleSegment[][] {
  const wrapped: SubtitleSegment[][] = [];
  let currentLine: SubtitleSegment[] = [];
  let currentWidth = 0;

  const pushLine = () => {
    if (currentLine.length > 0) {
      wrapped.push(currentLine);
      currentLine = [];
      currentWidth = 0;
    }
  };

  for (const seg of segments) {
    const words = seg.text.split(/(\s+)/);
    ctx.font = segmentFont(sub, fontSizePx, Boolean(seg.italic));
    for (const token of words) {
      if (!token) continue;
      const tokenWidth = ctx.measureText(token).width;
      if (currentLine.length > 0 && currentWidth + tokenWidth > maxWidth && token.trim().length > 0) {
        pushLine();
      }
      if (currentLine.length === 0 && !token.trim()) continue;
      const last = currentLine[currentLine.length - 1];
      if (last && Boolean(last.italic) === Boolean(seg.italic)) {
        last.text += token;
      } else {
        currentLine.push(seg.italic ? { text: token, italic: true } : { text: token });
      }
      currentWidth += tokenWidth;
    }
  }
  pushLine();
  return wrapped;
}

/**
 * Composite active WebVTT cues onto a screenshot 2D canvas using `subtitlesPrefs`.
 */
export function drawSubtitlesOnCanvas(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  cues: readonly VttCue[],
  sub: SubtitleSettings
): void {
  if (!cues.length || width <= 0 || height <= 0) return;

  const scale = sub.size / 100;
  const fontSizePx = Math.max(14, Math.round(width * 0.0315 * scale));
  const lineHeight = Math.round(fontSizePx * 1.32);
  const maxWidth = width * 0.84;

  const visualLines: SubtitleSegment[][] = [];
  for (const cue of cues) {
    const rawLines: SubtitleSegment[][] =
      cue.lines && cue.lines.length > 0
        ? cue.lines
        : cue.text.split("\n").map((line) => [{ text: line }]);
    for (const line of rawLines) {
      const wrapped = wrapSegments(ctx, line, maxWidth, sub, fontSizePx);
      for (const wl of wrapped) {
        visualLines.push(wl);
      }
    }
  }
  if (!visualLines.length) return;

  ctx.save();
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";

  const lineWidths = visualLines.map((line) => {
    let w = 0;
    for (const seg of line) {
      ctx.font = segmentFont(sub, fontSizePx, Boolean(seg.italic));
      w += ctx.measureText(seg.text).width;
    }
    return w;
  });

  const maxLineWidth = Math.max(...lineWidths);
  const totalTextHeight = visualLines.length * lineHeight;
  const bgFill = canvasBgFill(sub.bgColor, sub.bgOpacity);
  const padX = bgFill ? Math.round(fontSizePx * 0.58) : Math.round(fontSizePx * 0.2);
  const padY = bgFill ? Math.round(fontSizePx * 0.22) : Math.round(fontSizePx * 0.04);
  const blockHeight = totalTextHeight + padY * 2;
  const marginY = Math.round(height * 0.06);

  let blockTop: number;
  if (sub.position === "high") {
    blockTop = marginY;
  } else if (sub.position === "mid") {
    blockTop = Math.round((height - blockHeight) / 2);
  } else {
    blockTop = Math.max(marginY, height - marginY - blockHeight);
  }

  if (bgFill) {
    const boxW = Math.min(width - marginY, maxLineWidth + padX * 2);
    const boxX = Math.round((width - boxW) / 2);
    ctx.fillStyle = bgFill;
    drawRoundedRectPath(ctx, boxX, blockTop, boxW, blockHeight, Math.round(fontSizePx * 0.35));
    ctx.fill();
    if (sub.bgColor === "glass") {
      ctx.strokeStyle = "rgba(255, 255, 255, 0.16)";
      ctx.lineWidth = Math.max(1, Math.round(fontSizePx * 0.04));
      ctx.stroke();
    }
  }

  for (let i = 0; i < visualLines.length; i += 1) {
    const line = visualLines[i];
    const lw = lineWidths[i];
    let cursorX = Math.round((width - lw) / 2);
    const baselineY = blockTop + padY + lineHeight * (i + 0.5);

    for (const seg of line) {
      ctx.font = segmentFont(sub, fontSizePx, Boolean(seg.italic));

      if (sub.edge === "cinema" || sub.edge === "outline") {
        ctx.lineJoin = "round";
        ctx.miterLimit = 2;
        ctx.strokeStyle = "rgba(5, 8, 14, 0.94)";
        ctx.lineWidth = Math.max(2, Math.round(fontSizePx * (sub.edge === "cinema" ? 0.16 : 0.12)));
        ctx.shadowColor = "rgba(0, 0, 0, 0.85)";
        ctx.shadowBlur = Math.round(fontSizePx * 0.25);
        ctx.shadowOffsetX = 0;
        ctx.shadowOffsetY = Math.max(1, Math.round(fontSizePx * 0.06));
        ctx.strokeText(seg.text, cursorX, baselineY);
      } else if (sub.edge === "shadow" || sub.edge === "raised") {
        ctx.shadowColor = "rgba(0, 0, 0, 0.92)";
        ctx.shadowBlur = sub.edge === "raised" ? Math.round(fontSizePx * 0.15) : Math.round(fontSizePx * 0.22);
        ctx.shadowOffsetX = 0;
        ctx.shadowOffsetY = Math.max(2, Math.round(fontSizePx * 0.08));
      } else {
        ctx.shadowColor = "transparent";
        ctx.shadowBlur = 0;
        ctx.shadowOffsetX = 0;
        ctx.shadowOffsetY = 0;
      }

      ctx.fillStyle = sub.color;
      ctx.fillText(seg.text, cursorX, baselineY);
      cursorX += ctx.measureText(seg.text).width;
    }
  }

  ctx.restore();
}
