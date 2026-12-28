// ─────────────────────────────────────────────────────────────
//  Smart Adaptive Subtitle Vision
//
//  Operates directly on the existing lightweight 16×9 RGBA frame
//  sample buffer (16 * 9 * 4 = 576 bytes, matching ambientSampler.ts)
//  with ZERO heap allocations per frame.
//
//  Computes:
//   1. Local-luma contrast adaptation (foreground / backdrop /
//      outline / shadow tuning from subtitle-region luminance &
//      contrast variance so subtitles stay legible over snow, sky,
//      explosions, or dark cinema scenes).
//   2. Anti-overlap positioning (measures spatial edge energy &
//      high-contrast density in the lower-third vs upper safe zone
//      to lift or flip subtitles away from hardcoded signs/credits).
//   3. OLED burn-in micro-shift offsets (deterministic, gentle
//      periodic Lissajous drift bounded strictly within safe margins).
//
//  Pure module (zero React / DOM dependency).
// ─────────────────────────────────────────────────────────────

export const SUBTITLE_VISION_SAMPLE_WIDTH = 16;
export const SUBTITLE_VISION_SAMPLE_HEIGHT = 9;
export const SUBTITLE_VISION_BUFFER_LENGTH =
  SUBTITLE_VISION_SAMPLE_WIDTH * SUBTITLE_VISION_SAMPLE_HEIGHT * 4; // 576

export type SubtitleContrastMode =
  | "dark-scene"
  | "standard"
  | "high-contrast"
  | "bright-scene";

export type SubtitleAntiOverlapBand = "bottom" | "bottom-raised" | "top";

export interface AdaptiveSubtitleVisionConfig {
  /** Sample grid width (defaults to 16). */
  width: number;
  /** Sample grid height (defaults to 9). */
  height: number;
  /** Enable anti-overlap positioning analysis (defaults to true). */
  antiOverlap: boolean;
  /** Lower-third busyness score (0..1) above which subtitles lift subtly. */
  raiseThreshold: number;
  /** Lower-third busyness score (0..1) above which subtitles flip to top if top is calm. */
  flipTopThreshold: number;
  /** Minimum busyness advantage (lower - upper) required before flipping to top. */
  flipTopMargin: number;
  /** Enable OLED burn-in micro-shift drift (defaults to true). */
  oledProtection: boolean;
  /** Maximum horizontal OLED micro-shift in CSS pixels (defaults to 3.0). */
  maxOledShiftX: number;
  /** Maximum vertical OLED micro-shift in CSS pixels (defaults to 2.0). */
  maxOledShiftY: number;
  /** When true, freezes OLED micro-shift at (0, 0) to respect OS accessibility. */
  reducedMotion: boolean;
}

export interface AdaptiveSubtitleVisionResult {
  /** Mean relative luminance (0..1) of the active subtitle region. */
  regionLuminance: number;
  /** Relative luminance standard deviation (0..1) of the active subtitle region. */
  regionContrast: number;
  /** Classified lighting condition behind the subtitle region. */
  contrastMode: SubtitleContrastMode;
  /** Recommended foreground text color hex. */
  textColor: string;
  /** Recommended dark scrim backdrop opacity (0..1). */
  backdropOpacity: number;
  /** Recommended text outline thickness in CSS pixels. */
  outlineWidthPx: number;
  /** Recommended drop shadow blur radius in CSS pixels. */
  shadowBlurPx: number;
  /** Recommended drop shadow opacity (0..1). */
  shadowOpacity: number;
  /** Spatial edge-energy / text-busyness score (0..1) of the lower-third subtitle zone. */
  lowerThirdBusyness: number;
  /** Spatial edge-energy / text-busyness score (0..1) of the upper safe zone. */
  upperSafeBusyness: number;
  /** Anti-overlap band recommendation. */
  recommendedBand: SubtitleAntiOverlapBand;
  /** Subtle vertical lift in percent (0..12) when `recommendedBand === "bottom-raised"`. */
  verticalShiftPct: number;
  /** Deterministic OLED burn-in horizontal micro-shift in CSS pixels. */
  oledOffsetX: number;
  /** Deterministic OLED burn-in vertical micro-shift in CSS pixels. */
  oledOffsetY: number;
}

export const DEFAULT_SUBTITLE_VISION_CONFIG: Readonly<AdaptiveSubtitleVisionConfig> = {
  width: SUBTITLE_VISION_SAMPLE_WIDTH,
  height: SUBTITLE_VISION_SAMPLE_HEIGHT,
  antiOverlap: false,
  raiseThreshold: 0.30,
  flipTopThreshold: 0.52,
  flipTopMargin: 0.22,
  oledProtection: false,
  maxOledShiftX: 3.0,
  maxOledShiftY: 2.0,
  reducedMotion: false,
};

export function createAdaptiveSubtitleVisionConfig(
  overrides?: Partial<AdaptiveSubtitleVisionConfig>
): AdaptiveSubtitleVisionConfig {
  if (!overrides) {
    return { ...DEFAULT_SUBTITLE_VISION_CONFIG };
  }
  return {
    width: overrides.width ?? DEFAULT_SUBTITLE_VISION_CONFIG.width,
    height: overrides.height ?? DEFAULT_SUBTITLE_VISION_CONFIG.height,
    antiOverlap: overrides.antiOverlap ?? DEFAULT_SUBTITLE_VISION_CONFIG.antiOverlap,
    raiseThreshold: overrides.raiseThreshold ?? DEFAULT_SUBTITLE_VISION_CONFIG.raiseThreshold,
    flipTopThreshold: overrides.flipTopThreshold ?? DEFAULT_SUBTITLE_VISION_CONFIG.flipTopThreshold,
    flipTopMargin: overrides.flipTopMargin ?? DEFAULT_SUBTITLE_VISION_CONFIG.flipTopMargin,
    oledProtection: overrides.oledProtection ?? DEFAULT_SUBTITLE_VISION_CONFIG.oledProtection,
    maxOledShiftX: overrides.maxOledShiftX ?? DEFAULT_SUBTITLE_VISION_CONFIG.maxOledShiftX,
    maxOledShiftY: overrides.maxOledShiftY ?? DEFAULT_SUBTITLE_VISION_CONFIG.maxOledShiftY,
    reducedMotion: overrides.reducedMotion ?? DEFAULT_SUBTITLE_VISION_CONFIG.reducedMotion,
  };
}

/**
 * Allocates a reusable result struct once so callers can pass it to
 * `analyzeSubtitleVisionFrame` every frame with zero heap allocations.
 */
export function createAdaptiveSubtitleVisionResult(): AdaptiveSubtitleVisionResult {
  return {
    regionLuminance: 0.2,
    regionContrast: 0,
    contrastMode: "standard",
    textColor: "#ffffff",
    backdropOpacity: 0.36,
    outlineWidthPx: 1.8,
    shadowBlurPx: 6,
    shadowOpacity: 0.72,
    lowerThirdBusyness: 0,
    upperSafeBusyness: 0,
    recommendedBand: "bottom",
    verticalShiftPct: 0,
    oledOffsetX: 0,
    oledOffsetY: 0,
  };
}

const OLED_PERIOD_X_MS = 180_000; // 3 minutes full cycle
const OLED_PERIOD_Y_MS = 233_000; // Coprime ~3m53s cycle for smooth Lissajous coverage
const TWO_PI = Math.PI * 2;

function clamp01(value: number): number {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Fast ITU-R BT.709 relative luminance approximation (gamma 2.2) for a single pixel
 * at byte offset `idx` in an RGBA buffer.
 */
function pixelLumaAt(rgba: ArrayLike<number>, idx: number): number {
  const r = (rgba[idx] || 0) * (1 / 255);
  const g = (rgba[idx + 1] || 0) * (1 / 255);
  const b = (rgba[idx + 2] || 0) * (1 / 255);
  return 0.2126 * r * r + 0.7152 * g * g + 0.0722 * b * b;
}

/**
 * Deterministic, bounded OLED burn-in micro-shift offset calculator.
 * Mutates `out.oledOffsetX` and `out.oledOffsetY` in-place (zero allocation).
 */
export function computeOledMicroShift(
  nowMs: number,
  out: Pick<AdaptiveSubtitleVisionResult, "oledOffsetX" | "oledOffsetY">,
  maxShiftX = DEFAULT_SUBTITLE_VISION_CONFIG.maxOledShiftX,
  maxShiftY = DEFAULT_SUBTITLE_VISION_CONFIG.maxOledShiftY
): void {
  const safeMaxX = Number.isFinite(maxShiftX) && maxShiftX > 0 ? maxShiftX : 0;
  const safeMaxY = Number.isFinite(maxShiftY) && maxShiftY > 0 ? maxShiftY : 0;

  if (!Number.isFinite(nowMs) || (safeMaxX === 0 && safeMaxY === 0)) {
    out.oledOffsetX = 0;
    out.oledOffsetY = 0;
    return;
  }

  const phaseX = ((nowMs % OLED_PERIOD_X_MS) / OLED_PERIOD_X_MS) * TWO_PI;
  const phaseY = ((nowMs % OLED_PERIOD_Y_MS) / OLED_PERIOD_Y_MS) * TWO_PI;

  // Gentle 2-harmonic Lissajous curve stays strictly within [-maxShift, +maxShift]
  const rawX = Math.sin(phaseX) * safeMaxX;
  const rawY = Math.cos(phaseY) * safeMaxY;

  out.oledOffsetX = Math.max(-safeMaxX, Math.min(safeMaxX, round2(rawX)));
  out.oledOffsetY = Math.max(-safeMaxY, Math.min(safeMaxY, round2(rawY)));
}

/**
 * Pure, zero-allocation-per-frame Smart Adaptive Subtitle Vision analyzer.
 *
 * Reads the 16×9 RGBA sample buffer (`576` bytes), computes lower-third & upper-safe
 * luminance, contrast variance, and spatial edge busyness in scalar loops, then writes
 * all adaptive contrast, anti-overlap positioning, and OLED burn-in shift fields
 * directly into `out` and returns `out`.
 */
export function analyzeSubtitleVisionFrame(
  rgba: ArrayLike<number>,
  nowMs: number,
  out: AdaptiveSubtitleVisionResult,
  config: Readonly<AdaptiveSubtitleVisionConfig> = DEFAULT_SUBTITLE_VISION_CONFIG
): AdaptiveSubtitleVisionResult {
  const w = config.width > 0 ? Math.floor(config.width) : SUBTITLE_VISION_SAMPLE_WIDTH;
  const h = config.height > 0 ? Math.floor(config.height) : SUBTITLE_VISION_SAMPLE_HEIGHT;
  const requiredLength = w * h * 4;

  // OLED micro-shift runs even if frame buffer is unavailable
  if (config.oledProtection && !config.reducedMotion) {
    computeOledMicroShift(nowMs, out, config.maxOledShiftX, config.maxOledShiftY);
  } else {
    out.oledOffsetX = 0;
    out.oledOffsetY = 0;
  }

  if (!rgba || rgba.length < requiredLength || w < 4 || h < 4) {
    out.regionLuminance = 0.2;
    out.regionContrast = 0;
    out.contrastMode = "standard";
    out.textColor = "#ffffff";
    out.backdropOpacity = 0.36;
    out.outlineWidthPx = 1.8;
    out.shadowBlurPx = 6;
    out.shadowOpacity = 0.72;
    out.lowerThirdBusyness = 0;
    out.upperSafeBusyness = 0;
    out.recommendedBand = "bottom";
    out.verticalShiftPct = 0;
    return out;
  }

  // Horizontal subtitle safe span: ignore outer ~12.5% pillarbox margins
  const colStart = Math.max(0, Math.floor(w * 0.125));
  const colEnd = Math.min(w, Math.ceil(w * 0.875));
  const bandRows = Math.max(1, Math.floor(h / 3));

  const topRowStart = 0;
  const topRowEnd = bandRows;
  const botRowStart = h - bandRows;
  const botRowEnd = h;

  // ── Pass 1: Lower-third region stats (luminance, variance, edge energy) ──
  let botLumSum = 0;
  let botLumSqSum = 0;
  let botCount = 0;
  let botGradSum = 0;
  let botEdgeHits = 0;
  let botPairs = 0;

  for (let y = botRowStart; y < botRowEnd; y += 1) {
    const rowOffset = y * w;
    for (let x = colStart; x < colEnd; x += 1) {
      const idx = (rowOffset + x) * 4;
      const lum = pixelLumaAt(rgba, idx);
      botLumSum += lum;
      botLumSqSum += lum * lum;
      botCount += 1;

      if (x + 1 < colEnd) {
        const rightLum = pixelLumaAt(rgba, idx + 4);
        const dx = Math.abs(lum - rightLum);
        botGradSum += dx;
        if (dx >= 0.16) botEdgeHits += 1;
        botPairs += 1;
      }
      if (y + 1 < botRowEnd) {
        const downLum = pixelLumaAt(rgba, ((y + 1) * w + x) * 4);
        const dy = Math.abs(lum - downLum);
        botGradSum += dy;
        if (dy >= 0.16) botEdgeHits += 1;
        botPairs += 1;
      }
    }
  }

  // ── Pass 2: Upper safe zone stats (edge energy for diagnostics) ──
  let topGradSum = 0;
  let topEdgeHits = 0;
  let topPairs = 0;

  for (let y = topRowStart; y < topRowEnd; y += 1) {
    const rowOffset = y * w;
    for (let x = colStart; x < colEnd; x += 1) {
      const idx = (rowOffset + x) * 4;
      const lum = pixelLumaAt(rgba, idx);

      if (x + 1 < colEnd) {
        const rightLum = pixelLumaAt(rgba, idx + 4);
        const dx = Math.abs(lum - rightLum);
        topGradSum += dx;
        if (dx >= 0.16) topEdgeHits += 1;
        topPairs += 1;
      }
      if (y + 1 < topRowEnd) {
        const downLum = pixelLumaAt(rgba, ((y + 1) * w + x) * 4);
        const dy = Math.abs(lum - downLum);
        topGradSum += dy;
        if (dy >= 0.16) topEdgeHits += 1;
        topPairs += 1;
      }
    }
  }

  const botMean = botCount > 0 ? botLumSum / botCount : 0;
  const botVar = botCount > 0 ? Math.max(0, botLumSqSum / botCount - botMean * botMean) : 0;
  const botStd = Math.sqrt(botVar);

  const botMeanGrad = botPairs > 0 ? botGradSum / botPairs : 0;
  const botEdgeRatio = botPairs > 0 ? botEdgeHits / botPairs : 0;
  const lowerBusyness = clamp01(botMeanGrad * 1.45 + botEdgeRatio * 0.55);

  const topMeanGrad = topPairs > 0 ? topGradSum / topPairs : 0;
  const topEdgeRatio = topPairs > 0 ? topEdgeHits / topPairs : 0;
  const upperBusyness = clamp01(topMeanGrad * 1.45 + topEdgeRatio * 0.55);

  out.lowerThirdBusyness = round2(lowerBusyness);
  out.upperSafeBusyness = round2(upperBusyness);

  // ── Stationary positioning (never teleport bottom dialogue to top or bob vertically) ──
  // Coarse 16×9 luminance busyness cannot reliably distinguish anime art from hardcoded signs,
  // so normal dialogue always stays anchored at "bottom" with 0 vertical shift.
  out.recommendedBand = "bottom";
  out.verticalShiftPct = 0;

  // Adapt contrast metrics to the lower-third band where bottom dialogue renders
  const activeLum = botMean;
  const activeStd = botStd;

  out.regionLuminance = round2(clamp01(activeLum));
  out.regionContrast = round2(clamp01(activeStd));

  // ── Local-luma contrast adaptation ──
  if (activeLum >= 0.60) {
    out.contrastMode = "bright-scene";
  } else if (activeStd >= 0.22) {
    out.contrastMode = "high-contrast";
  } else if (activeLum <= 0.18 && activeStd < 0.14) {
    out.contrastMode = "dark-scene";
  } else {
    out.contrastMode = "standard";
  }

  // White foreground with adaptive dark scrim, outline, and shadow keeps anime subtitles
  // crisp and WCAG-legible across bright snow/sky scenes and dark night scenes alike.
  out.textColor = "#ffffff";

  // Backdrop scrim scales smoothly with region luminance and variance
  const rawBackdrop = 0.20 + activeLum * 0.62 + activeStd * 0.35;
  out.backdropOpacity = round2(Math.max(0.18, Math.min(0.88, rawBackdrop)));

  // Outline width thickens over bright or noisy backgrounds
  const rawOutline = 1.4 + activeLum * 1.4 + activeStd * 1.2;
  out.outlineWidthPx = round2(Math.max(1.4, Math.min(3.4, rawOutline)));

  // Shadow blur & opacity strengthen for bright/high-contrast scenes
  const rawBlur = 4 + activeLum * 6 + activeStd * 4;
  out.shadowBlurPx = round2(Math.max(4, Math.min(12, rawBlur)));

  const rawShadowOpacity = 0.62 + activeLum * 0.30 + activeStd * 0.18;
  out.shadowOpacity = round2(Math.max(0.60, Math.min(0.96, rawShadowOpacity)));

  return out;
}

export interface SubtitleVisionHysteresisOptions {
  /** Consecutive matching frames required before switching band (`bottom`/`bottom-raised`/`top`). Default: 2 */
  bandConfirmFrames?: number;
  /** Minimum ms a band must hold before switching again. Default: 600 */
  bandHoldMs?: number;
  /** Consecutive matching frames required before switching `contrastMode`. Default: 2 */
  contrastConfirmFrames?: number;
  /** Exponential smoothing factor (0..1) for continuous values like `backdropOpacity` & `verticalShiftPct`. Default: 0.35 */
  smoothingAlpha?: number;
}

export interface SubtitleVisionHysteresisState {
  initialized: boolean;
  committedBand: SubtitleAntiOverlapBand;
  pendingBand: SubtitleAntiOverlapBand | null;
  pendingBandCount: number;
  lastBandSwitchMs: number;
  committedContrast: SubtitleContrastMode;
  pendingContrast: SubtitleContrastMode | null;
  pendingContrastCount: number;
  smoothedBackdropOpacity: number;
  smoothedOutlineWidthPx: number;
  smoothedShadowBlurPx: number;
  smoothedShadowOpacity: number;
  smoothedVerticalShiftPct: number;
}

export function createSubtitleVisionHysteresisState(): SubtitleVisionHysteresisState {
  return {
    initialized: false,
    committedBand: "bottom",
    pendingBand: null,
    pendingBandCount: 0,
    lastBandSwitchMs: -Infinity,
    committedContrast: "standard",
    pendingContrast: null,
    pendingContrastCount: 0,
    smoothedBackdropOpacity: 0.36,
    smoothedOutlineWidthPx: 1.8,
    smoothedShadowBlurPx: 6,
    smoothedShadowOpacity: 0.72,
    smoothedVerticalShiftPct: 0,
  };
}

/**
 * Applies temporal hysteresis & EMA smoothing in-place on `result` so subtitles
 * do not jitter frame-to-frame across bright/busy scene boundaries.
 */
export function applySubtitleVisionHysteresis(
  result: AdaptiveSubtitleVisionResult,
  state: SubtitleVisionHysteresisState,
  nowMs: number,
  options: SubtitleVisionHysteresisOptions = {}
): AdaptiveSubtitleVisionResult {
  const bandConfirm = Math.max(1, options.bandConfirmFrames ?? 2);
  const bandHoldMs = Math.max(0, options.bandHoldMs ?? 600);
  const contrastConfirm = Math.max(1, options.contrastConfirmFrames ?? 2);
  const alpha = Math.max(0.05, Math.min(1, options.smoothingAlpha ?? 0.35));

  if (!state.initialized) {
    state.initialized = true;
    state.committedBand = result.recommendedBand;
    state.lastBandSwitchMs = nowMs;
    state.committedContrast = result.contrastMode;
    state.smoothedBackdropOpacity = result.backdropOpacity;
    state.smoothedOutlineWidthPx = result.outlineWidthPx;
    state.smoothedShadowBlurPx = result.shadowBlurPx;
    state.smoothedShadowOpacity = result.shadowOpacity;
    state.smoothedVerticalShiftPct = result.verticalShiftPct;
    return result;
  }

  // 1. Band hysteresis (prevents bottom <-> bottom-raised <-> top flicker)
  if (result.recommendedBand === state.committedBand) {
    state.pendingBand = null;
    state.pendingBandCount = 0;
  } else {
    if (state.pendingBand === result.recommendedBand) {
      state.pendingBandCount += 1;
    } else {
      state.pendingBand = result.recommendedBand;
      state.pendingBandCount = 1;
    }
    if (
      state.pendingBandCount >= bandConfirm &&
      nowMs - state.lastBandSwitchMs >= bandHoldMs
    ) {
      state.committedBand = result.recommendedBand;
      state.lastBandSwitchMs = nowMs;
      state.pendingBand = null;
      state.pendingBandCount = 0;
    }
  }
  result.recommendedBand = state.committedBand;

  // 2. Contrast mode hysteresis
  if (result.contrastMode === state.committedContrast) {
    state.pendingContrast = null;
    state.pendingContrastCount = 0;
  } else {
    if (state.pendingContrast === result.contrastMode) {
      state.pendingContrastCount += 1;
    } else {
      state.pendingContrast = result.contrastMode;
      state.pendingContrastCount = 1;
    }
    if (state.pendingContrastCount >= contrastConfirm) {
      state.committedContrast = result.contrastMode;
      state.pendingContrast = null;
      state.pendingContrastCount = 0;
    }
  }
  result.contrastMode = state.committedContrast;

  // 3. Smooth continuous visual parameters
  state.smoothedBackdropOpacity += (result.backdropOpacity - state.smoothedBackdropOpacity) * alpha;
  state.smoothedOutlineWidthPx += (result.outlineWidthPx - state.smoothedOutlineWidthPx) * alpha;
  state.smoothedShadowBlurPx += (result.shadowBlurPx - state.smoothedShadowBlurPx) * alpha;
  state.smoothedShadowOpacity += (result.shadowOpacity - state.smoothedShadowOpacity) * alpha;
  const targetShift = result.recommendedBand === "bottom-raised" ? result.verticalShiftPct : 0;
  state.smoothedVerticalShiftPct += (targetShift - state.smoothedVerticalShiftPct) * alpha;

  result.backdropOpacity = round2(state.smoothedBackdropOpacity);
  result.outlineWidthPx = round2(state.smoothedOutlineWidthPx);
  result.shadowBlurPx = round2(state.smoothedShadowBlurPx);
  result.shadowOpacity = round2(state.smoothedShadowOpacity);
  result.verticalShiftPct =
    result.recommendedBand === "bottom-raised" ? round2(state.smoothedVerticalShiftPct) : 0;

  return result;
}

export interface AdaptiveSubtitleCssStyle {
  color: string;
  backgroundColor: string;
  textShadow: string;
  transform: string;
}

/**
 * Converts an `AdaptiveSubtitleVisionResult` into ready-to-apply CSS properties
 * for effortless integration with subtitle overlay components.
 */
export function buildAdaptiveSubtitleStyle(
  result: Readonly<AdaptiveSubtitleVisionResult>
): AdaptiveSubtitleCssStyle {
  const o = result.outlineWidthPx;
  const blur = result.shadowBlurPx;
  const sAlpha = result.shadowOpacity;
  const bgAlpha = result.backdropOpacity;

  const textShadow = [
    `0 0 ${blur}px rgba(0, 0, 0, ${sAlpha})`,
    `${o}px ${o}px 0 rgba(0, 0, 0, ${sAlpha})`,
    `-${o}px ${o}px 0 rgba(0, 0, 0, ${sAlpha})`,
    `${o}px -${o}px 0 rgba(0, 0, 0, ${sAlpha})`,
    `-${o}px -${o}px 0 rgba(0, 0, 0, ${sAlpha})`,
  ].join(", ");

  const shiftYPart =
    result.recommendedBand === "bottom-raised" && result.verticalShiftPct > 0
      ? ` translateY(-${result.verticalShiftPct}%)`
      : "";

  return {
    color: result.textColor,
    backgroundColor: `rgba(8, 10, 16, ${bgAlpha})`,
    textShadow,
    transform: `translate3d(${result.oledOffsetX}px, ${result.oledOffsetY}px, 0)${shiftYPart}`,
  };
}

export interface SubtitleVisionStore {
  getSnapshot: () => AdaptiveSubtitleVisionResult | null;
  subscribe: (listener: () => void) => () => void;
  set: (next: AdaptiveSubtitleVisionResult | null) => void;
}

/**
 * Isolated external store for Adaptive Subtitle Vision results.
 * Keeps vision updates outside `NativePlayer` React state and only notifies
 * subscribers when the discrete `contrastMode` (or nullability) actually changes.
 */
export function createSubtitleVisionStore(): SubtitleVisionStore {
  let current: AdaptiveSubtitleVisionResult | null = null;
  const listeners = new Set<() => void>();

  return {
    getSnapshot: () => current,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (next: AdaptiveSubtitleVisionResult | null) => {
      if (current === null && next === null) return;
      if (current !== null && next !== null && current.contrastMode === next.contrastMode) {
        return;
      }
      current = next;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}
