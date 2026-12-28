import { saveBlobAsync } from "@/lib/download";
import { drawSubtitlesOnCanvas, formatScreenshotFilename } from "@/lib/playerControlsHelpers";
import type { SubtitleSettings } from "@/lib/playerSettings";
import { activeCueObjectsAt, type VttCue } from "@/lib/subtitles";

export type FlashBadgeFn = (text: string, side?: "left" | "right" | "center") => void;

export interface CaptureScreenshotOptions {
  burnSubtitles?: boolean;
  cues?: VttCue[];
  subtitlesPrefs?: SubtitleSettings;
  /** Optional active Anime4K upscaled canvas (preferred over raw `<video>` when untainted). */
  anime4kCanvas?: HTMLCanvasElement | null;
  /**
   * Optional synchronous render-and-snapshot callback (`engine.captureFrame()`) that
   * guarantees a non-black upscaled frame even when `preserveDrawingBuffer: false`.
   */
  captureAnime4KFrame?: () => HTMLCanvasElement | null;
  /** Optional active `jassub` / ASS subtitle canvas to composite on top of the video frame. */
  assCanvas?: HTMLCanvasElement | null;
}

export interface CompositePlayerFrameOptions {
  video: HTMLVideoElement | null;
  anime4kCanvas?: HTMLCanvasElement | null;
  captureAnime4KFrame?: () => HTMLCanvasElement | null;
  assCanvas?: HTMLCanvasElement | null;
  burnSubtitles?: boolean;
  cues?: VttCue[];
  subtitlesPrefs?: SubtitleSettings;
  width?: number;
  height?: number;
}

export interface CompositePlayerFrameResult {
  ok: boolean;
  usedAnime4K: boolean;
  usedAssCanvas: boolean;
  usedVttOverlay: boolean;
  taintedFallback: boolean;
}

function isUsableCanvas(canvas: HTMLCanvasElement | null | undefined): canvas is HTMLCanvasElement {
  return Boolean(canvas && canvas.width > 0 && canvas.height > 0);
}

/**
 * Unified Anime4K + ASS + WebVTT Player Frame Compositor.
 *
 * Composites in strict order:
 *   1. Active Anime4K upscaled canvas (if active & untainted), else `<video>`
 *   2. Active `jassub` / ASS subtitle canvas (if active & untainted), else
 *      rendered WebVTT cues (when `burnSubtitles` is enabled)
 *
 * Performs a 1×1 pixel readback probe after each external layer so CORS-tainted
 * streams degrade gracefully without throwing or leaving a broken canvas.
 */
export function compositePlayerFrame(
  targetCanvas: HTMLCanvasElement,
  options: CompositePlayerFrameOptions
): CompositePlayerFrameResult {
  const { video, anime4kCanvas, captureAnime4KFrame, assCanvas, burnSubtitles, cues, subtitlesPrefs } = options;

  // Prefer synchronous engine.captureFrame() snapshot over raw preserveDrawingBuffer:false canvas
  let capturedSnapshot: HTMLCanvasElement | null = null;
  if (typeof captureAnime4KFrame === "function") {
    try {
      capturedSnapshot = captureAnime4KFrame();
    } catch {
      capturedSnapshot = null;
    }
  }
  const effectiveAnime4kCanvas = isUsableCanvas(capturedSnapshot)
    ? capturedSnapshot
    : anime4kCanvas;

  const baseWidth =
    options.width ??
    (isUsableCanvas(effectiveAnime4kCanvas) ? effectiveAnime4kCanvas.width : video?.videoWidth ?? 0);
  const baseHeight =
    options.height ??
    (isUsableCanvas(effectiveAnime4kCanvas) ? effectiveAnime4kCanvas.height : video?.videoHeight ?? 0);

  const releaseSnapshot = () => {
    if (capturedSnapshot) {
      try {
        capturedSnapshot.width = 0;
        capturedSnapshot.height = 0;
      } catch {
        // ignore
      }
      capturedSnapshot = null;
    }
  };

  if (baseWidth <= 0 || baseHeight <= 0) {
    releaseSnapshot();
    return {
      ok: false,
      usedAnime4K: false,
      usedAssCanvas: false,
      usedVttOverlay: false,
      taintedFallback: true,
    };
  }

  targetCanvas.width = baseWidth;
  targetCanvas.height = baseHeight;
  let ctx = targetCanvas.getContext("2d");
  if (!ctx) {
    releaseSnapshot();
    return {
      ok: false,
      usedAnime4K: false,
      usedAssCanvas: false,
      usedVttOverlay: false,
      taintedFallback: true,
    };
  }

  let usedAnime4K = false;
  let drewBase = false;
  let taintedFallback = false;

  // Layer 1A: Prefer active Anime4K upscaled snapshot/canvas if present & untainted
  if (isUsableCanvas(effectiveAnime4kCanvas)) {
    try {
      ctx.drawImage(effectiveAnime4kCanvas, 0, 0, baseWidth, baseHeight);
      if (typeof ctx.getImageData === "function") {
        ctx.getImageData(0, 0, 1, 1);
      }
      usedAnime4K = true;
      drewBase = true;
    } catch {
      // Reset canvas to clear taint before falling back to <video>
      targetCanvas.width = baseWidth;
      targetCanvas.height = baseHeight;
      ctx = targetCanvas.getContext("2d");
      usedAnime4K = false;
    }
  }
  releaseSnapshot();

  // Layer 1B: Fallback to raw <video> element
  if (!drewBase && ctx && video && video.videoWidth > 0 && video.videoHeight > 0) {
    try {
      ctx.drawImage(video, 0, 0, baseWidth, baseHeight);
      if (typeof ctx.getImageData === "function") {
        ctx.getImageData(0, 0, 1, 1);
      }
      drewBase = true;
    } catch {
      taintedFallback = true;
      drewBase = false;
      targetCanvas.width = baseWidth;
      targetCanvas.height = baseHeight;
    }
  } else if (!drewBase) {
    taintedFallback = true;
  }

  if (!drewBase || !ctx) {
    return {
      ok: false,
      usedAnime4K: false,
      usedAssCanvas: false,
      usedVttOverlay: false,
      taintedFallback: true,
    };
  }

  // Layer 2: Active jassub / ASS subtitle canvas (preferred) OR WebVTT cue overlay
  let usedAssCanvas = false;
  let usedVttOverlay = false;

  if (burnSubtitles !== false && isUsableCanvas(assCanvas)) {
    try {
      ctx.drawImage(assCanvas, 0, 0, baseWidth, baseHeight);
      usedAssCanvas = true;
    } catch {
      usedAssCanvas = false;
    }
  }

  if (
    !usedAssCanvas &&
    burnSubtitles &&
    video &&
    cues &&
    cues.length > 0 &&
    subtitlesPrefs
  ) {
    const visibleCues = activeCueObjectsAt(cues, video.currentTime - subtitlesPrefs.offset);
    if (visibleCues.length > 0) {
      drawSubtitlesOnCanvas(ctx, baseWidth, baseHeight, visibleCues, subtitlesPrefs);
      usedVttOverlay = true;
    }
  }

  return {
    ok: true,
    usedAnime4K,
    usedAssCanvas,
    usedVttOverlay,
    taintedFallback,
  };
}

export function captureVideoScreenshot(
  video: HTMLVideoElement,
  title: string,
  flashBadge: FlashBadgeFn,
  isMounted: () => boolean = () => true,
  options?: CaptureScreenshotOptions
): void {
  if (video.videoWidth <= 0 || video.videoHeight <= 0) {
    if (isMounted()) flashBadge("Wait for video frame", "center");
    return;
  }
  let canvas: HTMLCanvasElement | null = null;
  try {
    canvas = document.createElement("canvas");
    const composite = compositePlayerFrame(canvas, {
      video,
      anime4kCanvas: options?.anime4kCanvas,
      captureAnime4KFrame: options?.captureAnime4KFrame,
      assCanvas: options?.assCanvas,
      burnSubtitles: options?.burnSubtitles,
      cues: options?.cues,
      subtitlesPrefs: options?.subtitlesPrefs,
    });
    if (!composite.ok) {
      canvas.width = 0;
      canvas.height = 0;
      if (isMounted()) {
        flashBadge(
          composite.taintedFallback ? "Screenshot blocked by CDN CORS" : "Screenshot failed",
          "center"
        );
      }
      return;
    }

    const filename = formatScreenshotFilename(title, video.currentTime);
    const activeCanvas = canvas;
    activeCanvas.toBlob((blob) => {
      activeCanvas.width = 0;
      activeCanvas.height = 0;
      if (!isMounted()) return;
      if (!blob) {
        flashBadge("Screenshot failed", "center");
        return;
      }

      const tryClipboardCopy = async (): Promise<boolean> => {
        if (
          typeof ClipboardItem === "undefined" ||
          typeof navigator === "undefined" ||
          typeof navigator.clipboard?.write !== "function"
        ) {
          return false;
        }
        try {
          await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
          return true;
        } catch {
          return false;
        }
      };

      void Promise.allSettled([tryClipboardCopy(), saveBlobAsync(blob, filename)]).then(
        ([copyResult, saveResult]) => {
          if (!isMounted()) return;
          const copied = copyResult.status === "fulfilled" && copyResult.value;
          const saved = saveResult.status === "fulfilled";
          if (saved && copied) {
            flashBadge("Screenshot saved & copied", "center");
          } else if (saved) {
            flashBadge("Screenshot saved", "center");
          } else if (copied) {
            flashBadge("Screenshot copied to clipboard", "center");
          } else {
            const err = saveResult.status === "rejected" ? saveResult.reason : null;
            const message =
              err instanceof Error && err.message.trim()
                ? err.message.trim()
                : "Screenshot failed";
            flashBadge(message, "center");
          }
        }
      );
    }, "image/png");
  } catch {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    if (isMounted()) {
      flashBadge("Screenshot blocked by CDN CORS", "center");
    }
  }
}
