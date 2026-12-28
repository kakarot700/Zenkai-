// ─────────────────────────────────────────────────────────────
//  Perceptual Safety & Cinema Optics 2.0 Sampler
//
//  Samples a tiny 16×9 frame from the active `<video>` element
//  (single GPU readback) to drive:
//   1. 4-Zone Edge Ambilight (top/bottom/left/right RGB edge averages)
//      on `full` and `balanced` graphics tiers (> 2 GB RAM, no reduced-motion)
//   2. ITU-R BT.1702 Photosensitive Flash Guard (1s ring buffer of
//      relative luminance & saturated-red transitions; smoothly attenuates
//      when > 3 high-contrast flashes/sec are detected and eases back after
//      1.5s of calm frames)
//
//  Guarded against:
//  - Capacitor Android WebView (for ambient glow) / low-RAM 2 GB Android
//  - Cross-origin video streams: stops immediately on the first SecurityError
// ─────────────────────────────────────────────────────────────

import type { GraphicsTier } from "@/lib/graphicsTier";
import type { ZenkaiGpuHub } from "@/lib/zenkaiGpuHub";
import {
  analyzeSubtitleVisionFrame,
  applySubtitleVisionHysteresis,
  createAdaptiveSubtitleVisionConfig,
  createAdaptiveSubtitleVisionResult,
  createSubtitleVisionHysteresisState,
  type AdaptiveSubtitleVisionResult,
} from "@/lib/adaptiveSubtitleVision";
import {
  AMBILIGHT_GRID_BYTE_LENGTH,
  AMBILIGHT_GRID_HEIGHT,
  AMBILIGHT_GRID_WIDTH,
  BT1702_24HZ_INTERVAL_MS,
  ANALYSIS_BUS_HEIGHT,
  ANALYSIS_BUS_WIDTH,
  createVideoAnalysisBus,
  downsampleToEightByFive,
  type VideoAnalysisBus,
  type VideoAnalysisFrame,
} from "@/lib/videoAnalysisBus";

export interface AmbientSamplerGate {
  effectiveAmbient: boolean;
  playing: boolean;
  isFullscreen: boolean;
  isMiniplayer?: boolean;
  nativeAndroid: boolean;
  coarsePointer: boolean;
  tainted?: boolean;
}

export function shouldRunAmbientSampler(gate: AmbientSamplerGate): boolean {
  return (
    gate.effectiveAmbient &&
    gate.playing &&
    !gate.isFullscreen &&
    !gate.isMiniplayer &&
    !gate.nativeAndroid &&
    !gate.coarsePointer &&
    !gate.tainted
  );
}

export interface FlashGuardSamplerGate {
  flashGuard: boolean;
  playing: boolean;
  nativeAndroid: boolean;
  graphicsTier?: GraphicsTier | string;
  tainted?: boolean;
}

/**
 * Gates per-frame FlashGuard canvas readbacks off on native Android WebView and
 * `lite` tier so video playback stays at 60–120fps without GPU-to-CPU texture
 * readback stalls.
 */
export function shouldRunFlashGuardSampler(gate: FlashGuardSamplerGate): boolean {
  if (!gate.flashGuard || !gate.playing || gate.tainted) return false;
  if (gate.nativeAndroid) return false;
  if (gate.graphicsTier === "lite") return false;
  return true;
}

export interface SubVisionSamplerGate {
  enabled: boolean;
  hasSubtitles: boolean;
  playing: boolean;
  nativeAndroid: boolean;
  graphicsTier?: GraphicsTier | string;
  tainted?: boolean;
}

/**
 * Gates per-frame Adaptive Subtitle Vision canvas readbacks on explicit user opt-in,
 * and disables them on native Android WebView and `lite` tier.
 */
export function shouldRunSubVisionSampler(gate: SubVisionSamplerGate): boolean {
  if (!gate.enabled || !gate.hasSubtitles || !gate.playing || gate.tainted) return false;
  if (gate.nativeAndroid) return false;
  if (gate.graphicsTier === "lite") return false;
  return true;
}

export interface FourZoneAmbilightGate {
  tier: GraphicsTier;
  deviceMemoryGb: number;
  reducedMotion: boolean;
  ambientGlow: boolean;
}

/**
 * Enables 4-Zone directional edge ambilight only on `full` and `balanced`
 * tiers with > 2 GB RAM and reduced-motion off so low-RAM Android stays 60fps.
 */
export function shouldEnableFourZoneAmbilight(gate: FourZoneAmbilightGate): boolean {
  if (!gate.ambientGlow) return false;
  if (gate.reducedMotion) return false;
  if (gate.tier === "lite") return false;
  if (Number.isFinite(gate.deviceMemoryGb) && gate.deviceMemoryGb <= 2) return false;
  return gate.tier === "full" || gate.tier === "balanced";
}

export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

export interface FourZoneEdgeColors {
  top: RgbColor;
  bottom: RgbColor;
  left: RgbColor;
  right: RgbColor;
  center: RgbColor;
}

/**
 * Computes top, bottom, left, right, and overall RGB averages from the
 * existing 16×9 RGBA ImageData buffer with zero extra GPU readbacks.
 */
export function computeFourZoneEdgeColors(
  data: ArrayLike<number>,
  width = 16,
  height = 9
): FourZoneEdgeColors {
  const totalPixels = Math.floor(data.length / 4);
  if (totalPixels <= 0) {
    const zero = { r: 0, g: 0, b: 0 };
    return { top: zero, bottom: zero, left: zero, right: zero, center: zero };
  }

  let allR = 0, allG = 0, allB = 0;
  let topR = 0, topG = 0, topB = 0, topN = 0;
  let botR = 0, botG = 0, botB = 0, botN = 0;
  let leftR = 0, leftG = 0, leftB = 0, leftN = 0;
  let rightR = 0, rightG = 0, rightB = 0, rightN = 0;

  const expected = width * height;
  const useGrid = width >= 4 && height >= 4 && totalPixels >= expected;
  const topBand = Math.max(1, Math.floor(height / 3));
  const bottomStart = height - topBand;
  const sideBand = Math.max(1, Math.floor(width / 4));
  const rightStart = width - sideBand;

  for (let p = 0; p < totalPixels; p += 1) {
    const i = p * 4;
    const r = data[i] || 0;
    const g = data[i + 1] || 0;
    const b = data[i + 2] || 0;
    allR += r;
    allG += g;
    allB += b;

    if (useGrid && p < expected) {
      const y = Math.floor(p / width);
      const x = p - y * width;
      if (y < topBand) {
        topR += r;
        topG += g;
        topB += b;
        topN += 1;
      }
      if (y >= bottomStart) {
        botR += r;
        botG += g;
        botB += b;
        botN += 1;
      }
      if (x < sideBand) {
        leftR += r;
        leftG += g;
        leftB += b;
        leftN += 1;
      }
      if (x >= rightStart) {
        rightR += r;
        rightG += g;
        rightB += b;
        rightN += 1;
      }
    }
  }

  const center: RgbColor = {
    r: Math.round(allR / totalPixels),
    g: Math.round(allG / totalPixels),
    b: Math.round(allB / totalPixels),
  };

  if (!useGrid) {
    return { top: center, bottom: center, left: center, right: center, center };
  }

  const avg = (r: number, g: number, b: number, n: number): RgbColor =>
    n > 0 ? { r: Math.round(r / n), g: Math.round(g / n), b: Math.round(b / n) } : center;

  return {
    top: avg(topR, topG, topB, topN),
    bottom: avg(botR, botG, botB, botN),
    left: avg(leftR, leftG, leftB, leftN),
    right: avg(rightR, rightG, rightB, rightN),
    center,
  };
}

function rgbStr(c: RgbColor): string {
  return `rgb(${c.r}, ${c.g}, ${c.b})`;
}

export function buildFourZoneAmbientBackground(zones: FourZoneEdgeColors): string {
  return [
    `radial-gradient(ellipse 85% 55% at 50% 0%, ${rgbStr(zones.top)} 0%, rgba(0,0,0,0) 72%)`,
    `radial-gradient(ellipse 85% 55% at 50% 100%, ${rgbStr(zones.bottom)} 0%, rgba(0,0,0,0) 72%)`,
    `radial-gradient(ellipse 55% 85% at 0% 50%, ${rgbStr(zones.left)} 0%, rgba(0,0,0,0) 72%)`,
    `radial-gradient(ellipse 55% 85% at 100% 50%, ${rgbStr(zones.right)} 0%, rgba(0,0,0,0) 72%)`,
  ].join(", ");
}

/**
 * Computes 4-zone directional edge colors from an `8×5` Ambilight grid
 * (or automatically downsamples a `16×10` bus frame into an `8×5` scratch buffer).
 */
export function computeEightByFiveEdgeColors(
  data: ArrayLike<number>,
  width = AMBILIGHT_GRID_WIDTH,
  height = AMBILIGHT_GRID_HEIGHT,
  scratch8x5?: Uint8Array
): FourZoneEdgeColors {
  if (width === ANALYSIS_BUS_WIDTH && height === ANALYSIS_BUS_HEIGHT) {
    const buf = scratch8x5 ?? new Uint8Array(AMBILIGHT_GRID_BYTE_LENGTH);
    downsampleToEightByFive(data, buf, width, height);
    return computeFourZoneEdgeColors(buf, AMBILIGHT_GRID_WIDTH, AMBILIGHT_GRID_HEIGHT);
  }
  return computeFourZoneEdgeColors(data, width, height);
}

// ── ITU-R BT.1702 Photosensitive Flash Guard ──────────────────

export interface FramePerceptualMetrics {
  /** Relative luminance (0..1) per ITU-R BT.709 / sRGB. */
  luminance: number;
  /** Saturated red metric (0..1): R - max(G, B) when R/(R+G+B) >= 0.8. */
  saturatedRed: number;
}

/**
 * Computes average relative luminance and saturated-red intensity from the
 * existing 16×9 RGBA ImageData buffer (zero extra GPU readbacks).
 */
export function computeFramePerceptualMetrics(data: ArrayLike<number>): FramePerceptualMetrics {
  const pixels = Math.floor(data.length / 4);
  if (pixels <= 0) return { luminance: 0, saturatedRed: 0 };

  let lumSum = 0;
  let redSum = 0;

  for (let i = 0; i < pixels * 4; i += 4) {
    const r = (data[i] || 0) / 255;
    const g = (data[i + 1] || 0) / 255;
    const b = (data[i + 2] || 0) / 255;
    // Fast gamma-2.2 approximation of sRGB relative luminance (BT.709 weights)
    const rLin = r * r;
    const gLin = g * g;
    const bLin = b * b;
    lumSum += 0.2126 * rLin + 0.7152 * gLin + 0.0722 * bLin;

    const sum = r + g + b;
    if (sum > 0.05 && r / sum >= 0.8) {
      redSum += Math.max(0, r - Math.max(g, b));
    }
  }

  return {
    luminance: lumSum / pixels,
    saturatedRed: redSum / pixels,
  };
}

export interface FlashGuardState {
  /** Attenuation intensity 0 (clear) .. 1 (full safe attenuation). */
  attenuation: number;
  /** Quadratic brightness multiplier `1 - k * severity^2` in `[1 - k, 1]`. */
  brightnessGain: number;
  /** Normalized flash severity in `[0, 1]`. */
  severity: number;
  /** Number of high-contrast flashes observed in the trailing 1-second window. */
  flashesPerSecond: number;
  /** True when attenuation is actively engaged. */
  active: boolean;
}

export interface FlashGuardAnalyzer {
  pushFrame: (metrics: FramePerceptualMetrics, nowMs: number) => FlashGuardState;
  reset: () => void;
}

const FLASH_WINDOW_MS = 1000;
const FLASH_CALM_HOLD_MS = 1500;
const FLASH_TRIGGER_COUNT = 3; // > 3 flashes/sec triggers protection
export const FLASH_GUARD_QUADRATIC_K = 0.72;

/**
 * Quadratic luminance attenuation curve:
 *   `brightnessGain = 1 - k * severity^2`
 *   `attenuation    = k * severity^2` (smooth low-end response, strong high-severity protection)
 */
export function computeQuadraticFlashAttenuation(
  severity: number,
  k = FLASH_GUARD_QUADRATIC_K
): { brightnessGain: number; attenuation: number; severity: number } {
  const s = Number.isFinite(severity) ? Math.max(0, Math.min(1, severity)) : 0;
  const clampedK = Number.isFinite(k) ? Math.max(0.1, Math.min(0.95, k)) : FLASH_GUARD_QUADRATIC_K;
  const rawAtten = clampedK * s * s;
  const attenuation = Math.round(rawAtten * 1000) / 1000;
  const brightnessGain = Math.round((1 - rawAtten) * 1000) / 1000;
  return { brightnessGain, attenuation, severity: s };
}

/**
 * ITU-R BT.1702 photosensitive flash analyzer with a 1-second ring buffer
 * and quadratic luminance attenuation (`1 - k * severity^2`).
 * Detects > 3 high-contrast luminance or saturated-red flashes/sec, smoothly
 * ramps severity to 1.0, and smoothly eases back to 0 after 1.5s of calm.
 */
export function createFlashGuardAnalyzer(k = FLASH_GUARD_QUADRATIC_K): FlashGuardAnalyzer {
  let prevMetrics: FramePerceptualMetrics | null = null;
  let prevLumDir = 0;
  let prevRedDir = 0;
  const flashTimestamps: number[] = [];
  let lastFlashAt = -Infinity;
  let severity = 0;

  const pruneWindow = (nowMs: number) => {
    const cutoff = nowMs - FLASH_WINDOW_MS;
    while (flashTimestamps.length > 0 && flashTimestamps[0] < cutoff) {
      flashTimestamps.shift();
    }
  };

  const pushFrame = (metrics: FramePerceptualMetrics, nowMs: number): FlashGuardState => {
    pruneWindow(nowMs);

    if (prevMetrics !== null) {
      const lumDelta = metrics.luminance - prevMetrics.luminance;
      const darkerLum = Math.min(metrics.luminance, prevMetrics.luminance);
      const redDelta = metrics.saturatedRed - prevMetrics.saturatedRed;

      let flashDetected = false;

      // BT.1702 general flash: >= 10% relative luminance change where darker frame < 0.80
      if (Math.abs(lumDelta) >= 0.1 && darkerLum < 0.8) {
        const dir = lumDelta > 0 ? 1 : -1;
        if (prevLumDir !== 0 && dir !== prevLumDir) {
          flashDetected = true;
        }
        prevLumDir = dir;
      }

      // BT.1702 saturated red flash: >= 20% saturated-red transition
      if (Math.abs(redDelta) >= 0.2) {
        const dir = redDelta > 0 ? 1 : -1;
        if (prevRedDir !== 0 && dir !== prevRedDir) {
          flashDetected = true;
        }
        prevRedDir = dir;
      }

      if (flashDetected) {
        flashTimestamps.push(nowMs);
        lastFlashAt = nowMs;
      }
    }

    prevMetrics = metrics;
    const flashesPerSecond = flashTimestamps.length;

    if (flashesPerSecond > FLASH_TRIGGER_COUNT) {
      // Rapidly engage severity on high-frequency flashing
      severity = Math.min(1, severity + 0.55);
    } else if (nowMs - lastFlashAt >= FLASH_CALM_HOLD_MS) {
      // Smoothly ease back after 1.5s of calm frames
      severity = Math.max(0, Math.round((severity - 0.25) * 100) / 100);
    }

    const quad = computeQuadraticFlashAttenuation(severity, k);

    return {
      attenuation: quad.attenuation,
      brightnessGain: quad.brightnessGain,
      severity: quad.severity,
      flashesPerSecond,
      active: quad.attenuation > 0.01,
    };
  };

  const reset = () => {
    prevMetrics = null;
    prevLumDir = 0;
    prevRedDir = 0;
    flashTimestamps.length = 0;
    lastFlashAt = -Infinity;
    severity = 0;
  };

  return { pushFrame, reset };
}

/**
 * Attaches a 24 Hz ITU-R BT.1702 flash-transition detector tap directly to
 * `ZenkaiGpuHub`'s shared analysis stream (zero extra canvas readbacks).
 */
export function attachBt1702HubTap(
  gpuHub: ZenkaiGpuHub,
  onState: (state: FlashGuardState) => void,
  minIntervalMs = BT1702_24HZ_INTERVAL_MS
): () => void {
  const analyzer = createFlashGuardAnalyzer();
  let lastTickMs = -Infinity;
  let lastAtten = -1;

  return gpuHub.subscribeAnalysisTap((frame) => {
    if (frame.timestampMs - lastTickMs < minIntervalMs) {
      return;
    }
    lastTickMs = frame.timestampMs;
    const metrics = computeFramePerceptualMetrics(frame.rgba);
    const state = analyzer.pushFrame(metrics, frame.timestampMs);
    if (Math.abs(state.attenuation - lastAtten) >= 0.005 || state.flashesPerSecond > 0) {
      lastAtten = state.attenuation;
      onState(state);
    }
  });
}

export interface AmbientGlowElementLike {
  style: {
    background: string;
    opacity: string;
  };
}

export interface AmbientVideoLike {
  paused: boolean;
  readyState: number;
  videoWidth: number;
}

export interface AmbientCanvasContextLike {
  drawImage: (video: AmbientVideoLike, dx: number, dy: number, dw: number, dh: number) => void;
  getImageData: (sx: number, sy: number, sw: number, sh: number) => { data: ArrayLike<number> };
  canvas?: { width: number; height: number };
}

export interface AmbientSamplerOptions {
  video: AmbientVideoLike;
  getGlowElement: () => AmbientGlowElementLike | null;
  /** Enable 4-Zone directional edge ambilight from the same 16×9 buffer. */
  fourZone?: boolean;
  /** Enable ITU-R BT.1702 photosensitive flash guard on the same 16×9 buffer. */
  flashGuard?: boolean;
  /** Enable Smart Adaptive Subtitle Vision analysis on the same 16×9 buffer (zero extra GPU readbacks). */
  adaptiveSubtitles?: boolean;
  /** Respect OS reduced-motion preference for OLED micro-shift. */
  reducedMotion?: boolean;
  /** Invoked whenever the flash guard attenuation level changes (0..1). */
  onFlashAttenuation?: (attenuation: number) => void;
  /** Invoked when adaptive subtitle vision metrics update. */
  onSubtitleVision?: (result: AdaptiveSubtitleVisionResult) => void;
  onSample?: () => void;
  onTainted?: () => void;
  intervalMs?: number;
  /** Optional shared ZenkaiGpuHub for single-context video texture reuse and 24 Hz tap. */
  gpuHub?: ZenkaiGpuHub | null;
  /** Enable 24 Hz (42 ms) BT.1702 hub tap without extra canvas readbacks. */
  enable24HzTap?: boolean;
  nowFn?: () => number;
  createContext?: () => AmbientCanvasContextLike | null;
  setIntervalFn?: (cb: () => void, ms: number) => number;
  clearIntervalFn?: (id: number) => void;
}

export function clearAmbientGlowElement(el: AmbientGlowElementLike | null): void {
  if (!el) return;
  el.style.background = "";
  el.style.opacity = "0";
}

export interface UnifiedAnalysisConsumersOptions {
  getGlowElement: () => AmbientGlowElementLike | null;
  fourZone?: boolean;
  flashGuard?: boolean;
  adaptiveSubtitles?: boolean;
  reducedMotion?: boolean;
  onFlashAttenuation?: (attenuation: number) => void;
  onSubtitleVision?: (result: AdaptiveSubtitleVisionResult) => void;
  onSample?: () => void;
  onTainted?: () => void;
  flashIntervalMs?: number;
  subVisionIntervalMs?: number;
  ambilightIntervalMs?: number;
}

/**
 * Attaches ITU-R BT.1702 Flash Guard, Hysteresis Subtitle Vision, and 8×5 Edge Ambilight
 * to a single shared `VideoAnalysisBus` (at most ONE GPU/CPU readback pipeline).
 */
export function attachVideoAnalysisConsumers(
  bus: VideoAnalysisBus,
  options: UnifiedAnalysisConsumersOptions
): () => void {
  const {
    getGlowElement,
    fourZone = false,
    flashGuard = false,
    adaptiveSubtitles = false,
    reducedMotion = false,
    onFlashAttenuation,
    onSubtitleVision,
    onSample,
    onTainted,
    flashIntervalMs = 110,
    subVisionIntervalMs = 320,
    ambilightIntervalMs = 300,
  } = options;

  const unsubs: Array<() => void> = [];
  let taintNotified = false;
  const handleTaint = () => {
    if (taintNotified) return;
    taintNotified = true;
    clearAmbientGlowElement(getGlowElement());
    onTainted?.();
  };

  let analyzer: FlashGuardAnalyzer | null = null;
  let lastAttenuation = 0;

  if (flashGuard) {
    analyzer = createFlashGuardAnalyzer();
    unsubs.push(
      bus.subscribe({
        id: "flash-guard",
        minIntervalMs: flashIntervalMs,
        onFrame: (frame: VideoAnalysisFrame) => {
          if (!analyzer) return;
          const metrics = computeFramePerceptualMetrics(frame.rgba);
          const state = analyzer.pushFrame(metrics, frame.timestampMs);
          if (Math.abs(state.attenuation - lastAttenuation) >= 0.01) {
            lastAttenuation = state.attenuation;
            onFlashAttenuation?.(state.attenuation);
          }
        },
        onTainted: handleTaint,
      })
    );
  }

  if (adaptiveSubtitles && onSubtitleVision) {
    const subVisionConfig = createAdaptiveSubtitleVisionConfig({
      width: bus.width,
      height: bus.height,
      reducedMotion,
    });
    const subVisionResult = createAdaptiveSubtitleVisionResult();
    const hysteresisState = createSubtitleVisionHysteresisState();
    unsubs.push(
      bus.subscribe({
        id: "subtitle-vision",
        minIntervalMs: subVisionIntervalMs,
        onFrame: (frame: VideoAnalysisFrame) => {
          analyzeSubtitleVisionFrame(frame.rgba, frame.timestampMs, subVisionResult, subVisionConfig);
          applySubtitleVisionHysteresis(subVisionResult, hysteresisState, frame.timestampMs);
          onSubtitleVision({ ...subVisionResult });
        },
        onTainted: handleTaint,
      })
    );
  }

  // Only register the 8×5 Edge Ambilight consumer when a glow element can actually be painted
  const scratch8x5 = new Uint8Array(AMBILIGHT_GRID_BYTE_LENGTH);
  if (getGlowElement() !== null) {
    unsubs.push(
      bus.subscribe({
        id: "ambilight-8x5",
        minIntervalMs: ambilightIntervalMs,
        onFrame: (frame: VideoAnalysisFrame) => {
          const glowEl = getGlowElement();
          if (!glowEl) return;
          const zones = computeEightByFiveEdgeColors(
            frame.rgba,
            frame.width,
            frame.height,
            scratch8x5
          );
          if (fourZone) {
            glowEl.style.background = buildFourZoneAmbientBackground(zones);
            glowEl.style.opacity = "0.42";
          } else {
            const rgb = rgbStr(zones.center);
            glowEl.style.background = `radial-gradient(ellipse at center, ${rgb} 0%, rgba(0,0,0,0) 78%)`;
            glowEl.style.opacity = "0.35";
          }
          onSample?.();
        },
        onTainted: handleTaint,
      })
    );
  }

  return () => {
    for (let i = 0; i < unsubs.length; i += 1) {
      unsubs[i]();
    }
    unsubs.length = 0;
    if (analyzer) {
      analyzer.reset();
      if (lastAttenuation > 0) {
        lastAttenuation = 0;
        onFlashAttenuation?.(0);
      }
      analyzer = null;
    }
  };
}

/**
 * Starts the consolidated ambient lighting, BT.1702 flash guard, & hysteresis
 * subtitle vision sampler. Uses the unified Triple-PBO `videoAnalysisBus` by default
 * (with automatic Canvas2D fallback) so there is at most ONE readback pipeline.
 */
export function startAmbientSampler(options: AmbientSamplerOptions): () => void {
  const {
    video,
    getGlowElement,
    fourZone = false,
    flashGuard = false,
    adaptiveSubtitles = false,
    reducedMotion = false,
    onFlashAttenuation,
    onSubtitleVision,
    onSample,
    onTainted,
    intervalMs = flashGuard ? 110 : 340,
    gpuHub = null,
    enable24HzTap = flashGuard,
    nowFn = () => Date.now(),
    createContext,
    setIntervalFn = (cb, ms) => window.setInterval(cb, ms),
    clearIntervalFn = (id) => window.clearInterval(id),
  } = options;

  // Production path (no custom 2D test context injected): run on Unified Triple-PBO Analysis Bus
  if (!createContext) {
    const bus = createVideoAnalysisBus({
      video,
      width: ANALYSIS_BUS_WIDTH,
      height: 9,
      gpuHub,
      enable24HzTap,
      nowFn,
      setIntervalFn,
      clearIntervalFn,
    });
    if (bus.backend === "none") {
      bus.dispose();
      return () => {};
    }
    const detach = attachVideoAnalysisConsumers(bus, {
      getGlowElement,
      fourZone,
      flashGuard,
      adaptiveSubtitles,
      reducedMotion,
      onFlashAttenuation,
      onSubtitleVision,
      onSample,
      onTainted,
      flashIntervalMs: intervalMs,
      ambilightIntervalMs: flashGuard ? 300 : intervalMs,
    });
    return () => {
      detach();
      bus.dispose();
    };
  }

  // Injected Canvas2D test path (preserves deterministic unit tests)
  let ownedCanvas: { width: number; height: number } | null = null;
  let ctx: AmbientCanvasContextLike | null = null;
  ctx = createContext();
  if (!ctx) {
    return () => {};
  }

  const analyzer = flashGuard ? createFlashGuardAnalyzer() : null;
  const subVisionConfig = adaptiveSubtitles
    ? createAdaptiveSubtitleVisionConfig({ reducedMotion })
    : null;
  const subVisionResult = adaptiveSubtitles ? createAdaptiveSubtitleVisionResult() : null;
  const subVisionHysteresis = adaptiveSubtitles ? createSubtitleVisionHysteresisState() : null;
  let lastSubVisionAt = -Infinity;
  let lastAttenuation = 0;
  let lastGlowPaintAt = -Infinity;
  let intervalId: number | null = null;
  let stopped = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (intervalId !== null) {
      clearIntervalFn(intervalId);
      intervalId = null;
    }
    if (analyzer) {
      analyzer.reset();
      if (lastAttenuation > 0) {
        lastAttenuation = 0;
        onFlashAttenuation?.(0);
      }
    }
    const canvas = ownedCanvas ?? ctx.canvas ?? null;
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    ownedCanvas = null;
  };

  const sample = () => {
    if (
      stopped ||
      (typeof document !== "undefined" && document.hidden) ||
      video.paused ||
      video.readyState < 2 ||
      video.videoWidth <= 0
    ) {
      return;
    }
    try {
      ctx.drawImage(video, 0, 0, 16, 9);
      const data = ctx.getImageData(0, 0, 16, 9).data;
      const pixels = data.length / 4;
      if (pixels <= 0) return;

      const nowMs = nowFn();

      if (analyzer) {
        const metrics = computeFramePerceptualMetrics(data);
        const state = analyzer.pushFrame(metrics, nowMs);
        if (Math.abs(state.attenuation - lastAttenuation) >= 0.01) {
          lastAttenuation = state.attenuation;
          onFlashAttenuation?.(state.attenuation);
        }
      }

      if (subVisionConfig && subVisionResult && subVisionHysteresis && onSubtitleVision && nowMs - lastSubVisionAt >= 320) {
        lastSubVisionAt = nowMs;
        analyzeSubtitleVisionFrame(data, nowMs, subVisionResult, subVisionConfig);
        applySubtitleVisionHysteresis(subVisionResult, subVisionHysteresis, nowMs);
        onSubtitleVision({ ...subVisionResult });
      }

      const glowEl = getGlowElement();
      // When flashGuard runs at ~9 Hz, throttle ambient DOM style writes to ~3 Hz
      if (glowEl && (!flashGuard || nowMs - lastGlowPaintAt >= 300)) {
        lastGlowPaintAt = nowMs;
        if (fourZone) {
          const zones = computeFourZoneEdgeColors(data, 16, 9);
          glowEl.style.background = buildFourZoneAmbientBackground(zones);
          glowEl.style.opacity = "0.42";
        } else {
          let r = 0;
          let g = 0;
          let b = 0;
          for (let i = 0; i < data.length; i += 4) {
            r += data[i];
            g += data[i + 1];
            b += data[i + 2];
          }
          const rgb = `rgb(${Math.round(r / pixels)}, ${Math.round(g / pixels)}, ${Math.round(b / pixels)})`;
          glowEl.style.background = `radial-gradient(ellipse at center, ${rgb} 0%, rgba(0,0,0,0) 78%)`;
          glowEl.style.opacity = "0.35";
        }
        onSample?.();
      }
    } catch {
      // Cross-origin video streams throw SecurityError on getImageData;
      // stop the sampler immediately and fall back cleanly without errors.
      stop();
      clearAmbientGlowElement(getGlowElement());
      onTainted?.();
    }
  };

  intervalId = setIntervalFn(sample, intervalMs);
  return stop;
}

