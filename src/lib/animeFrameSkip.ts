// ─────────────────────────────────────────────────────────────
//  32×18 Keyframe-Anchored Luma + Coherent Signed Edge-Phase
//  On-2s / On-3s Duplicate-Frame Skip Detector
//
//  Pure TypeScript module (zero React dependency, Chrome 64+ safe).
//  Designed for anime cel holds (on-2s / on-3s, H.264 P/B noise)
//  while rejecting:
//   - Localized lip-flaps & eye blinks (top-K localized peak guard)
//   - Slow camera pans (coherent signed edge-phase shift guard)
//   - Gradual fades & lighting ramps (keyframe-anchored luma MAD)
//   - Hard scene cuts (instant anchor & TELA history reset)
//
//  Zero-readback design:
//   Uses a tiny reusable 32×18 offscreen 2D canvas BEFORE WebGL2
//   `texImage2D`/`texSubImage2D` (so skipped frames also skip GPU
//   texture upload with zero `gl.readPixels` stalls).
//
//  Strategies:
//   - Strategy A (`skip-0ms`): 0 ms GPU skip on mobile, WebGL2/1,
//     battery, or when thermally warm (preserving canvas / `dstTex`).
//   - Strategy C (`hybrid-refine`): Desktop/flagship WebGPU when cool
//     & plugged-in runs bounded progressive refinement on cel holds,
//     automatically falling back to Strategy A when warm or on battery.
// ─────────────────────────────────────────────────────────────

export const SKIP_GRID_W = 32;
export const SKIP_GRID_H = 18;
export const SKIP_GRID_CELLS = SKIP_GRID_W * SKIP_GRID_H; // 576

export type FrameSkipStrategy = "skip-0ms" | "hybrid-refine";

export type FrameSkipAction =
  | "render" // New unique frame — full upscaler render & update keyframe anchor
  | "skip" // Strategy A 0ms skip — preserve current canvas / dstTex
  | "refine"; // Strategy C hybrid progressive refinement on held anime cel

export type FrameSkipReason =
  | "anchor-init"
  | "scene-cut"
  | "luma-fade"
  | "local-motion"
  | "edge-pan"
  | "hold-skip"
  | "hold-refine"
  | "config-dirty";

export interface FrameSkipPolicyContext {
  backend: "webgpu" | "webgl2" | "webgl1" | "css" | "noop";
  isMobile?: boolean;
  /** True when device is running on battery (discharging). */
  onBattery?: boolean;
  /** Android / device thermal headroom (0.0 cool .. 1.0+ throttling). */
  thermalHeadroom?: number | null;
  /** Android PowerManager thermal status (0=NONE, 1=LIGHT, 2=MODERATE...). */
  thermalStatus?: number | null;
  /** True when split/loupe/filter/fitMode/preset/size changed since anchor. */
  presentationDirty?: boolean;
  /**
   * Explicit opt-in required to execute synchronous 2D canvas `drawImage(video)` + `getImageData()`
   * inside `evaluateVideo()`. Disabled by default to prevent GPU->CPU pipeline stalls on hot playback loops.
   */
  allowSyncReadback?: boolean;
}

export interface FrameSkipThresholds {
  /** Global keyframe-anchored luma MAD threshold above which frame is unique (rejects gradual fades). */
  lumaMadThreshold: number;
  /** Per-cell diff threshold above H.264 P/B noise floor for localized motion counting. */
  localCellDiffThreshold: number;
  /** Top-4 localized cell mean diff threshold (rejects lip-flaps & eye blinks). */
  topKDiffThreshold: number;
  /** Minimum count of changed cells above `localCellDiffThreshold` to trigger local-motion reject. */
  minChangedCells: number;
  /** Coherent signed edge-phase shift threshold (rejects slow camera pans while ignoring zero-mean H.264 noise). */
  coherentEdgePhaseThreshold: number;
  /** Minimum anchor edge magnitude to participate in signed edge-phase shift calculation. */
  edgeGradientMin: number;
  /** Global luma MAD threshold for hard scene-cut detection. */
  sceneCutMadThreshold: number;
  /** Max single-cell diff threshold combined with elevated MAD for hard scene cuts. */
  sceneCutPeakThreshold: number;
  /** Maximum progressive refinement passes on a held cel in Strategy C before falling back to 0ms skip. */
  maxHybridRefinePasses: number;
}

export const DEFAULT_FRAME_SKIP_THRESHOLDS: FrameSkipThresholds = {
  lumaMadThreshold: 0.012,
  localCellDiffThreshold: 0.045,
  topKDiffThreshold: 0.06,
  minChangedCells: 2,
  coherentEdgePhaseThreshold: 0.008,
  edgeGradientMin: 0.04,
  sceneCutMadThreshold: 0.14,
  sceneCutPeakThreshold: 0.45,
  maxHybridRefinePasses: 2,
};

export interface FrameSkipMetrics {
  lumaMad: number;
  topKDiff: number;
  maxCellDiff: number;
  changedCells: number;
  coherentEdgeShiftX: number;
  coherentEdgeShiftY: number;
  coherentEdgeShift: number;
}

export interface FrameSkipDecision {
  action: FrameSkipAction;
  strategy: FrameSkipStrategy;
  reason: FrameSkipReason;
  sceneCut: boolean;
  holdStreak: number;
  metrics: FrameSkipMetrics;
}

export interface FrameSkipStats {
  evaluatedFrames: number;
  renderedFrames: number;
  skippedFrames: number;
  refinedFrames: number;
  sceneCuts: number;
  anchorResets: number;
}

export interface AnimeFrameSkipDetector {
  /** Evaluates a 32×18 luma frame (`Float32Array` of 576 values in `[0, 1]`). */
  evaluateLuma: (luma576: Float32Array, ctx: FrameSkipPolicyContext) => FrameSkipDecision;
  /**
   * Samples an `HTMLVideoElement` (or `CanvasImageSource`) into the reusable
   * 32×18 2D canvas without `gl.readPixels` and evaluates duplicate-frame skip.
   */
  evaluateVideo: (video: CanvasImageSource, ctx: FrameSkipPolicyContext) => FrameSkipDecision | null;
  /** Immediately resets keyframe anchor (call on seek, resize, rebind, preset/filter/fitMode change). */
  reset: () => void;
  getStats: () => Readonly<FrameSkipStats>;
}

/**
 * Selects Strategy A (`skip-0ms`) vs Strategy C (`hybrid-refine`):
 *  - Strategy C ONLY on desktop/flagship WebGPU when cool (`headroom < 0.70`, `status < 1`) and plugged-in (`!onBattery`).
 *  - Automatically falls back to Strategy A (`skip-0ms`) on mobile, WebGL2/WebGL1, battery, or warm thermals.
 */
export function selectFrameSkipStrategy(ctx: FrameSkipPolicyContext): FrameSkipStrategy {
  if (ctx.backend !== "webgpu") return "skip-0ms";
  if (ctx.isMobile) return "skip-0ms";
  if (ctx.onBattery) return "skip-0ms";
  const headroom =
    typeof ctx.thermalHeadroom === "number" && Number.isFinite(ctx.thermalHeadroom)
      ? ctx.thermalHeadroom
      : 0;
  const status =
    typeof ctx.thermalStatus === "number" && Number.isFinite(ctx.thermalStatus)
      ? ctx.thermalStatus
      : 0;
  if (headroom >= 0.7 || status >= 1) return "skip-0ms";
  return "hybrid-refine";
}

/** Converts an RGBA `Uint8ClampedArray` (32×18×4 bytes) into normalized BT.601 luma `[0..1]`. */
export function rgbaToLuma32x18(rgba: Uint8ClampedArray | Uint8Array, out: Float32Array): Float32Array {
  const n = Math.min(SKIP_GRID_CELLS, Math.floor(rgba.length / 4));
  const inv255 = 1 / 255;
  for (let i = 0; i < n; i += 1) {
    const o = i * 4;
    // Integer-weighted Rec.601 luma normalized to [0..1]
    out[i] = ((rgba[o] * 77 + rgba[o + 1] * 150 + rgba[o + 2] * 29) >> 8) * inv255;
  }
  return out;
}

/** Computes signed horizontal & vertical gradients of a 32×18 luma grid. */
function computeEdgeGradients(luma: Float32Array, gxOut: Float32Array, gyOut: Float32Array): void {
  for (let y = 0; y < SKIP_GRID_H; y += 1) {
    const ym = y > 0 ? y - 1 : 0;
    const yp = y < SKIP_GRID_H - 1 ? y + 1 : SKIP_GRID_H - 1;
    const row = y * SKIP_GRID_W;
    const rowM = ym * SKIP_GRID_W;
    const rowP = yp * SKIP_GRID_W;
    for (let x = 0; x < SKIP_GRID_W; x += 1) {
      const xm = x > 0 ? x - 1 : 0;
      const xp = x < SKIP_GRID_W - 1 ? x + 1 : SKIP_GRID_W - 1;
      gxOut[row + x] = (luma[row + xp] - luma[row + xm]) * 0.5;
      gyOut[row + x] = (luma[rowP + x] - luma[rowM + x]) * 0.5;
    }
  }
}

/**
 * Pure comparison of candidate 32×18 luma against keyframe anchor `(anchorLuma, anchorGx, anchorGy)`.
 */
export function compareLumaToKeyframeAnchor(
  candidate: Float32Array,
  anchorLuma: Float32Array,
  anchorGx: Float32Array,
  anchorGy: Float32Array,
  thresholds: FrameSkipThresholds = DEFAULT_FRAME_SKIP_THRESHOLDS
): FrameSkipMetrics {
  let absSum = 0;
  let maxDiff = 0;
  let changedCells = 0;
  // Track top-4 localized cell differences without allocating/sorting
  let top0 = 0;
  let top1 = 0;
  let top2 = 0;
  let top3 = 0;

  let signedEdgeSumX = 0;
  let edgeCountX = 0;
  let signedEdgeSumY = 0;
  let edgeCountY = 0;

  const edgeMin = thresholds.edgeGradientMin;
  const localThresh = thresholds.localCellDiffThreshold;

  for (let i = 0; i < SKIP_GRID_CELLS; i += 1) {
    const diff = candidate[i] - anchorLuma[i];
    const absD = diff < 0 ? -diff : diff;
    absSum += absD;
    if (absD > maxDiff) maxDiff = absD;
    if (absD > localThresh) changedCells += 1;

    // Maintain top-4 largest cell diffs
    if (absD > top0) {
      top3 = top2;
      top2 = top1;
      top1 = top0;
      top0 = absD;
    } else if (absD > top1) {
      top3 = top2;
      top2 = top1;
      top1 = absD;
    } else if (absD > top2) {
      top3 = top2;
      top2 = absD;
    } else if (absD > top3) {
      top3 = absD;
    }

    // Coherent signed edge-phase projection:
    // Random H.264 P/B noise cancels out (zero-mean); slow directional pans accumulate coherently.
    const gx = anchorGx[i];
    if (gx > edgeMin) {
      signedEdgeSumX += diff;
      edgeCountX += 1;
    } else if (gx < -edgeMin) {
      signedEdgeSumX -= diff;
      edgeCountX += 1;
    }

    const gy = anchorGy[i];
    if (gy > edgeMin) {
      signedEdgeSumY += diff;
      edgeCountY += 1;
    } else if (gy < -edgeMin) {
      signedEdgeSumY -= diff;
      edgeCountY += 1;
    }
  }

  const lumaMad = absSum / SKIP_GRID_CELLS;
  const topKDiff = (top0 + top1 + top2 + top3) * 0.25;
  const coherentEdgeShiftX = edgeCountX >= 6 ? Math.abs(signedEdgeSumX / edgeCountX) : 0;
  const coherentEdgeShiftY = edgeCountY >= 6 ? Math.abs(signedEdgeSumY / edgeCountY) : 0;
  const coherentEdgeShift = Math.max(coherentEdgeShiftX, coherentEdgeShiftY);

  return {
    lumaMad,
    topKDiff,
    maxCellDiff: maxDiff,
    changedCells,
    coherentEdgeShiftX,
    coherentEdgeShiftY,
    coherentEdgeShift,
  };
}

export function createAnimeFrameSkipDetector(
  thresholdOverrides?: Partial<FrameSkipThresholds>
): AnimeFrameSkipDetector {
  const thresholds: FrameSkipThresholds = {
    ...DEFAULT_FRAME_SKIP_THRESHOLDS,
    ...(thresholdOverrides ?? {}),
  };

  let hasAnchor = false;
  let holdStreak = 0;
  const anchorLuma = new Float32Array(SKIP_GRID_CELLS);
  const anchorGx = new Float32Array(SKIP_GRID_CELLS);
  const anchorGy = new Float32Array(SKIP_GRID_CELLS);
  const scratchLuma = new Float32Array(SKIP_GRID_CELLS);

  // Lazy reusable 32×18 2D canvas (zero per-frame allocation, zero gl.readPixels)
  let sampleCanvas: HTMLCanvasElement | null = null;
  let sampleCtx: CanvasRenderingContext2D | null = null;
  let sampleUnavailable = false;

  const stats: FrameSkipStats = {
    evaluatedFrames: 0,
    renderedFrames: 0,
    skippedFrames: 0,
    refinedFrames: 0,
    sceneCuts: 0,
    anchorResets: 0,
  };

  const latchAnchor = (luma: Float32Array) => {
    anchorLuma.set(luma);
    computeEdgeGradients(anchorLuma, anchorGx, anchorGy);
    hasAnchor = true;
    holdStreak = 0;
  };

  const zeroMetrics: FrameSkipMetrics = {
    lumaMad: 0,
    topKDiff: 0,
    maxCellDiff: 0,
    changedCells: 0,
    coherentEdgeShiftX: 0,
    coherentEdgeShiftY: 0,
    coherentEdgeShift: 0,
  };

  const evaluateLuma = (
    luma576: Float32Array,
    ctx: FrameSkipPolicyContext
  ): FrameSkipDecision => {
    stats.evaluatedFrames += 1;
    const strategy = selectFrameSkipStrategy(ctx);

    if (!hasAnchor || ctx.presentationDirty) {
      latchAnchor(luma576);
      stats.renderedFrames += 1;
      return {
        action: "render",
        strategy,
        reason: !hasAnchor ? "anchor-init" : ctx.presentationDirty ? "config-dirty" : "anchor-init",
        sceneCut: false,
        holdStreak: 0,
        metrics: zeroMetrics,
      };
    }

    const metrics = compareLumaToKeyframeAnchor(
      luma576,
      anchorLuma,
      anchorGx,
      anchorGy,
      thresholds
    );

    // 1. Hard scene cut -> immediate anchor & TELA reset
    if (
      metrics.lumaMad >= thresholds.sceneCutMadThreshold ||
      (metrics.maxCellDiff >= thresholds.sceneCutPeakThreshold && metrics.lumaMad >= 0.04)
    ) {
      latchAnchor(luma576);
      stats.sceneCuts += 1;
      stats.renderedFrames += 1;
      return {
        action: "render",
        strategy,
        reason: "scene-cut",
        sceneCut: true,
        holdStreak: 0,
        metrics,
      };
    }

    // 2. Gradual fade / global lighting ramp (keyframe-anchored MAD prevents drift)
    if (metrics.lumaMad >= thresholds.lumaMadThreshold) {
      latchAnchor(luma576);
      stats.renderedFrames += 1;
      return {
        action: "render",
        strategy,
        reason: "luma-fade",
        sceneCut: false,
        holdStreak: 0,
        metrics,
      };
    }

    // 3. Localized lip-flap / eye-blink guard
    if (
      metrics.topKDiff >= thresholds.topKDiffThreshold ||
      (metrics.changedCells >= thresholds.minChangedCells &&
        metrics.maxCellDiff >= thresholds.localCellDiffThreshold * 1.25)
    ) {
      latchAnchor(luma576);
      stats.renderedFrames += 1;
      return {
        action: "render",
        strategy,
        reason: "local-motion",
        sceneCut: false,
        holdStreak: 0,
        metrics,
      };
    }

    // 4. Slow camera pan guard (coherent signed edge-phase shift)
    if (metrics.coherentEdgeShift >= thresholds.coherentEdgePhaseThreshold) {
      latchAnchor(luma576);
      stats.renderedFrames += 1;
      return {
        action: "render",
        strategy,
        reason: "edge-pan",
        sceneCut: false,
        holdStreak: 0,
        metrics,
      };
    }

    // 5. Confirmed duplicate anime cel hold (on-2s / on-3s)
    holdStreak += 1;
    if (strategy === "hybrid-refine" && holdStreak <= thresholds.maxHybridRefinePasses) {
      stats.refinedFrames += 1;
      return {
        action: "refine",
        strategy,
        reason: "hold-refine",
        sceneCut: false,
        holdStreak,
        metrics,
      };
    }

    stats.skippedFrames += 1;
    return {
      action: "skip",
      strategy,
      reason: "hold-skip",
      sceneCut: false,
      holdStreak,
      metrics,
    };
  };

  const evaluateVideo = (
    video: CanvasImageSource,
    ctx: FrameSkipPolicyContext
  ): FrameSkipDecision | null => {
    // Synchronous 2D `drawImage(video)` + `getImageData()` forces a GPU->CPU pipeline stall
    // on hardware-decoded video frames; require explicit opt-in for non-hot-path / offline testing.
    if (!ctx.allowSyncReadback) return null;
    if (sampleUnavailable) return null;
    if (!sampleCtx) {
      if (typeof document === "undefined" || typeof document.createElement !== "function") {
        sampleUnavailable = true;
        return null;
      }
      try {
        sampleCanvas = document.createElement("canvas");
        sampleCanvas.width = SKIP_GRID_W;
        sampleCanvas.height = SKIP_GRID_H;
        sampleCtx = sampleCanvas.getContext("2d", { willReadFrequently: true });
        if (!sampleCtx) {
          sampleUnavailable = true;
          return null;
        }
      } catch {
        sampleUnavailable = true;
        return null;
      }
    }

    try {
      sampleCtx.drawImage(video, 0, 0, SKIP_GRID_W, SKIP_GRID_H);
      const imageData = sampleCtx.getImageData(0, 0, SKIP_GRID_W, SKIP_GRID_H);
      rgbaToLuma32x18(imageData.data, scratchLuma);
      return evaluateLuma(scratchLuma, ctx);
    } catch {
      // Cross-origin tainted video or unsupported source: fall back cleanly to normal render
      return null;
    }
  };

  const reset = (): void => {
    hasAnchor = false;
    holdStreak = 0;
    stats.anchorResets += 1;
  };

  return {
    evaluateLuma,
    evaluateVideo,
    reset,
    getStats: () => ({ ...stats }),
  };
}
