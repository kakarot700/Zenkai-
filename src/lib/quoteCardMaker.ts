// ─────────────────────────────────────────────────────────────
//  1-Tap Subtitle Quote Card & Reaction Loop Maker
//
//  - Generates a stylized PNG Quote Card combining the current
//    video frame + active stylized subtitle + anime/episode
//    Liquid Glass badge (with graceful CORS/tainted-canvas
//    fallback so it ALWAYS exports a crisp card).
//  - Records a 3–6s reaction loop clip via `canvas.captureStream`
//    + `MediaRecorder` with clean fallback when unsupported.
// ─────────────────────────────────────────────────────────────

import { formatClock } from "@/lib/clip";
import { compositePlayerFrame } from "@/lib/playerScreenshot";

export interface QuoteCardInput {
  video: HTMLVideoElement | null;
  anime4kCanvas?: HTMLCanvasElement | null;
  assCanvas?: HTMLCanvasElement | null;
  animeTitle: string;
  episodeLabel: string;
  quoteText: string;
  timestampSec: number;
  width?: number;
  height?: number;
}

export interface QuoteCardRenderResult {
  blob: Blob | null;
  taintedFallback: boolean;
  filename: string;
}

export interface ReactionLoopOptions {
  durationSec: number;
  fps?: number;
  onProgress?: (pct: number) => void;
}

export interface ReactionLoopResult {
  ok: boolean;
  blob: Blob | null;
  mimeType: string;
  filename: string;
  fallbackReason?: string;
}

export function sanitizeQuoteFilename(title: string, timestampSec: number, ext: string): string {
  const slug = (title || "zenkai-quote")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 42);
  const sec = Math.max(0, Math.floor(Number.isFinite(timestampSec) ? timestampSec : 0));
  return `${slug || "zenkai-quote"}-${sec}s.${ext}`;
}

export function wrapCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  const clean = text.replace(/\r?\n/g, " \n ").trim();
  if (!clean) return [];
  const paragraphs = clean.split("\n");
  const lines: string[] = [];

  for (let p = 0; p < paragraphs.length; p += 1) {
    const words = paragraphs[p].trim().split(/\s+/).filter(Boolean);
    if (!words.length) continue;
    let current = words[0];
    for (let i = 1; i < words.length; i += 1) {
      const candidate = `${current} ${words[i]}`;
      if (ctx.measureText(candidate).width <= maxWidth) {
        current = candidate;
      } else {
        lines.push(current);
        current = words[i];
      }
    }
    lines.push(current);
  }

  return lines.slice(0, 4);
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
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

function drawLiquidGlassBackdrop(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  const grad = ctx.createLinearGradient(0, 0, width, height);
  grad.addColorStop(0, "#121a31");
  grad.addColorStop(0.45, "#253156");
  grad.addColorStop(0.85, "#42345e");
  grad.addColorStop(1, "#1a1f36");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  const glow = ctx.createRadialGradient(
    width * 0.22,
    height * 0.18,
    20,
    width * 0.22,
    height * 0.18,
    width * 0.65
  );
  glow.addColorStop(0, "rgba(182, 202, 255, 0.28)");
  glow.addColorStop(1, "rgba(182, 202, 255, 0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, width, height);
}

/**
 * Draws the stylized Quote Card onto `canvas`. Returns `{ taintedFallback }`
 * indicating whether the video frame was blocked by CDN CORS.
 */
export function drawQuoteCardOnCanvas(
  canvas: HTMLCanvasElement,
  input: QuoteCardInput
): { taintedFallback: boolean } {
  const width = input.width ?? 1280;
  const height = input.height ?? 720;
  canvas.width = width;
  canvas.height = height;

  const ctx = canvas.getContext("2d");
  if (!ctx) return { taintedFallback: true };

  let drewVideo = false;
  let taintedFallback = false;

  const hasAnime4k = Boolean(
    input.anime4kCanvas && input.anime4kCanvas.width > 0 && input.anime4kCanvas.height > 0
  );
  const hasVideo = Boolean(input.video && input.video.videoWidth > 0 && input.video.videoHeight > 0);

  if (hasAnime4k || hasVideo) {
    const composite = compositePlayerFrame(canvas, {
      video: input.video,
      anime4kCanvas: input.anime4kCanvas,
      assCanvas: input.assCanvas,
      burnSubtitles: Boolean(input.assCanvas),
      width,
      height,
    });
    drewVideo = composite.ok;
    taintedFallback = composite.taintedFallback || !composite.ok;
  } else {
    taintedFallback = true;
  }

  const cleanCtx = canvas.getContext("2d");
  if (!cleanCtx) return { taintedFallback: true };

  if (!drewVideo) {
    drawLiquidGlassBackdrop(cleanCtx, width, height);
  }

  // Bottom cinema gradient vignette for crisp subtitle legibility
  const vignette = cleanCtx.createLinearGradient(0, height * 0.45, 0, height);
  vignette.addColorStop(0, "rgba(8, 10, 20, 0)");
  vignette.addColorStop(0.55, "rgba(8, 10, 20, 0.56)");
  vignette.addColorStop(1, "rgba(8, 10, 20, 0.88)");
  cleanCtx.fillStyle = vignette;
  cleanCtx.fillRect(0, height * 0.45, width, height * 0.55);

  // Top-left Liquid Glass Anime / Episode Badge Pill
  const badgeText = `${input.animeTitle || "Zenkai"} · ${input.episodeLabel || "Episode"} · ${formatClock(
    input.timestampSec
  )}`;
  cleanCtx.font = "600 22px -apple-system, BlinkMacSystemFont, 'Inter', sans-serif";
  const measured = cleanCtx.measureText(badgeText).width;
  const pillW = Math.min(width - 80, measured + 48);
  const pillH = 48;
  const pillX = 36;
  const pillY = 32;

  drawRoundedRect(cleanCtx, pillX, pillY, pillW, pillH, 24);
  cleanCtx.fillStyle = "rgba(18, 22, 38, 0.68)";
  cleanCtx.fill();
  cleanCtx.lineWidth = 1.5;
  cleanCtx.strokeStyle = "rgba(182, 202, 255, 0.42)";
  cleanCtx.stroke();

  cleanCtx.fillStyle = "#f4f8ff";
  cleanCtx.textBaseline = "middle";
  cleanCtx.textAlign = "left";
  cleanCtx.fillText(badgeText, pillX + 24, pillY + pillH / 2, pillW - 48);

  // Top-right Zenkai brand watermark pill
  const brandLabel = "ZENKAI";
  cleanCtx.font = "700 18px -apple-system, BlinkMacSystemFont, 'Inter', sans-serif";
  const brandW = cleanCtx.measureText(brandLabel).width + 32;
  drawRoundedRect(cleanCtx, width - brandW - 36, 36, brandW, 38, 19);
  cleanCtx.fillStyle = "rgba(127, 142, 249, 0.25)";
  cleanCtx.fill();
  cleanCtx.strokeStyle = "rgba(182, 202, 255, 0.45)";
  cleanCtx.stroke();
  cleanCtx.fillStyle = "#b6caff";
  cleanCtx.textAlign = "center";
  cleanCtx.fillText(brandLabel, width - brandW / 2 - 36, 55);

  // Active Stylized Subtitle Quote
  const quote = input.quoteText.trim() || "“Captured in Zenkai”";
  cleanCtx.font = "700 42px -apple-system, BlinkMacSystemFont, 'Inter', sans-serif";
  cleanCtx.textAlign = "center";
  cleanCtx.textBaseline = "alphabetic";
  const lines = wrapCanvasText(cleanCtx, quote, width - 160);
  const lineHeight = 54;
  const startY = height - 64 - (lines.length - 1) * lineHeight;

  for (let i = 0; i < lines.length; i += 1) {
    const y = startY + i * lineHeight;
    cleanCtx.lineWidth = 6;
    cleanCtx.lineJoin = "round";
    cleanCtx.strokeStyle = "rgba(6, 8, 16, 0.9)";
    cleanCtx.strokeText(lines[i], width / 2, y);
    cleanCtx.fillStyle = "#ffffff";
    cleanCtx.fillText(lines[i], width / 2, y);
  }

  return { taintedFallback };
}

export async function renderQuoteCardPng(input: QuoteCardInput): Promise<QuoteCardRenderResult> {
  const filename = sanitizeQuoteFilename(input.animeTitle, input.timestampSec, "png");
  if (typeof document === "undefined") {
    return { blob: null, taintedFallback: true, filename };
  }
  const canvas = document.createElement("canvas");
  const { taintedFallback } = drawQuoteCardOnCanvas(canvas, input);

  const blob = await new Promise<Blob | null>((resolve) => {
    try {
      canvas.toBlob((b) => resolve(b), "image/png");
    } catch {
      resolve(null);
    }
  });
  canvas.width = 0;
  canvas.height = 0;

  return { blob, taintedFallback, filename };
}

export function detectSupportedReactionLoopMime(): string | null {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return null;
  }
  const candidates = [
    "video/webm;codecs=vp9",
    "video/webm;codecs=vp8",
    "video/webm",
    "video/mp4",
  ];
  for (let i = 0; i < candidates.length; i += 1) {
    try {
      if (MediaRecorder.isTypeSupported(candidates[i])) {
        return candidates[i];
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

/**
 * Captures a 3–6 second reaction loop clip from the active video element using
 * Canvas + MediaRecorder, with a clean fallback when unsupported or CORS-tainted.
 */
export async function captureReactionLoop(
  input: QuoteCardInput,
  options: ReactionLoopOptions
): Promise<ReactionLoopResult> {
  const durationSec = Math.max(3, Math.min(6, Math.round(options.durationSec || 4)));
  const fps = Math.max(12, Math.min(30, Math.round(options.fps ?? 20)));
  const mimeType = detectSupportedReactionLoopMime();

  if (typeof document === "undefined" || !mimeType) {
    return {
      ok: false,
      blob: null,
      mimeType: "",
      filename: sanitizeQuoteFilename(input.animeTitle, input.timestampSec, "webm"),
      fallbackReason: "Reaction loop recording requires MediaRecorder support in this browser.",
    };
  }

  const canvas = document.createElement("canvas");
  if (typeof canvas.captureStream !== "function") {
    return {
      ok: false,
      blob: null,
      mimeType: "",
      filename: sanitizeQuoteFilename(input.animeTitle, input.timestampSec, "webm"),
      fallbackReason: "Canvas stream capture is not supported in this browser.",
    };
  }

  const probe = drawQuoteCardOnCanvas(canvas, { ...input, width: 854, height: 480 });
  if (probe.taintedFallback) {
    canvas.width = 0;
    canvas.height = 0;
    return {
      ok: false,
      blob: null,
      mimeType: "",
      filename: sanitizeQuoteFilename(input.animeTitle, input.timestampSec, "webm"),
      fallbackReason:
        "This video CDN blocks cross-origin frame capture for video loops. Use Save PNG Card instead.",
    };
  }

  const ext = mimeType.includes("mp4") ? "mp4" : "webm";
  const filename = sanitizeQuoteFilename(input.animeTitle, input.timestampSec, ext);

  return await new Promise<ReactionLoopResult>((resolve) => {
    const chunks: BlobPart[] = [];
    let stream: MediaStream | null = null;
    let recorder: MediaRecorder | null = null;
    let rafId = 0;
    let finished = false;
    const startMs = Date.now();
    const targetMs = durationSec * 1000;

    const cleanup = () => {
      if (rafId) cancelAnimationFrame(rafId);
      if (stream) {
        const tracks = stream.getTracks();
        for (let i = 0; i < tracks.length; i += 1) tracks[i].stop();
      }
      canvas.width = 0;
      canvas.height = 0;
    };

    try {
      stream = canvas.captureStream(fps);
      recorder = new MediaRecorder(stream, { mimeType });
    } catch {
      cleanup();
      resolve({
        ok: false,
        blob: null,
        mimeType: "",
        filename,
        fallbackReason: "Could not initialize MediaRecorder for reaction loop.",
      });
      return;
    }

    recorder.ondataavailable = (evt) => {
      if (evt.data && evt.data.size > 0) chunks.push(evt.data);
    };

    recorder.onerror = () => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve({
        ok: false,
        blob: null,
        mimeType,
        filename,
        fallbackReason: "Reaction loop recording interrupted.",
      });
    };

    recorder.onstop = () => {
      if (finished) return;
      finished = true;
      cleanup();
      const blob = chunks.length > 0 ? new Blob(chunks, { type: mimeType }) : null;
      options.onProgress?.(100);
      resolve({
        ok: Boolean(blob && blob.size > 0),
        blob,
        mimeType,
        filename,
        fallbackReason: blob ? undefined : "No video frames were captured.",
      });
    };

    const drawTick = () => {
      if (finished) return;
      const elapsed = Date.now() - startMs;
      options.onProgress?.(Math.min(99, Math.round((elapsed / targetMs) * 100)));
      drawQuoteCardOnCanvas(canvas, {
        ...input,
        timestampSec: input.video ? input.video.currentTime : input.timestampSec,
        width: 854,
        height: 480,
      });
      if (elapsed >= targetMs) {
        if (recorder && recorder.state !== "inactive") {
          recorder.stop();
        }
        return;
      }
      rafId = requestAnimationFrame(drawTick);
    };

    recorder.start(250);
    rafId = requestAnimationFrame(drawTick);
  });
}
