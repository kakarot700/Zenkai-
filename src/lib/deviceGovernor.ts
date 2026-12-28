// ─────────────────────────────────────────────────────────────
//  Adaptive Battery, Thermal & Data-Cap Governor
//
//  Pure TypeScript module (zero React dependency, Chrome 64+ &
//  iOS Safari safe). Inspects battery status, Network Information
//  API, and rolling video dropped-frame ratio to recommend smooth,
//  hysteresis-stabilized ABR caps, Liquid Glass tiers, and
//  FPS/effects throttling.
// ─────────────────────────────────────────────────────────────

import type { GraphicsTier } from "./graphicsTier.js";

export type GovernorLevel = "unrestricted" | "conserve" | "strict" | "critical";
export type AbrMaxHeight = 1080 | 720 | 480 | 360;
export type TargetFps = 60 | 30;
export type EffectiveConnectionType =
  | "slow-2g"
  | "2g"
  | "3g"
  | "4g"
  | "unknown";

export type GovernorReason =
  | "low-battery"
  | "critical-battery"
  | "data-saver"
  | "cellular-network"
  | "slow-network"
  | "frame-drops"
  | "thermal-throttle"
  | "manual-override";

export interface BatterySignal {
  available: boolean;
  charging: boolean;
  /** 0.0 .. 1.0 */
  level: number;
}

export interface NetworkSignal {
  available: boolean;
  saveData: boolean;
  effectiveType: EffectiveConnectionType;
  downlinkMbps: number | null;
  connectionType: string | null;
}

export interface FrameQualitySample {
  timestampMs: number;
  totalVideoFrames: number;
  droppedVideoFrames: number;
}

export interface PlaybackThermalSignal {
  available: boolean;
  /** Dropped-frame ratio over the rolling window (0.0 .. 1.0). */
  droppedFrameRatio: number;
  /** Total frames observed across the rolling window delta. */
  windowFrames: number;
  /** Dropped frames observed across the rolling window delta. */
  windowDroppedFrames: number;
  /** True when the GPU upscaler canvas is actively presenting (decouples <video> drops from ABR). */
  gpuPresenting?: boolean;
}

export interface AndroidThermalSignal {
  available: boolean;
  /** Android API 29+ PowerManager thermal status (0=NONE, 1=LIGHT, 2=MODERATE, 3=SEVERE, 4=CRITICAL+). */
  thermalStatus: number | null;
  /** Android API 30+ PowerManager.getThermalHeadroom(10) (0.0 cool .. 1.0+ severe throttling threshold). */
  thermalHeadroom: number | null;
  /** True when the latest API 30+ `getThermalHeadroom(10)` sample returned `NaN`. */
  headroomNaN?: boolean;
  /** Timestamp (ms) when `thermalHeadroom` was last observed as a valid finite number. */
  lastValidHeadroomAtMs?: number;
}

/** 45s TTL for latched thermal headroom when Android `getThermalHeadroom(10)` returns `NaN`. */
export const THERMAL_HEADROOM_NAN_TTL_MS = 45_000;

/** 5-Step DRS-first thermal ladder hysteresis (2.5s downshift / 20s upshift). */
export const THERMAL_LADDER_DOWN_MS = 2_500;
export const THERMAL_LADDER_UP_MS = 20_000;

export type ThermalLadderStep = 0 | 1 | 2 | 3 | 4 | 5;
export type ThermalLadderShaderProfile =
  | "hyperres-2x-lite-v2"
  | "hyperres-2x-fast"
  | "hyperres-2x-nano"
  | "off";

export interface ThermalLadderDecision {
  step: ThermalLadderStep;
  /** Number of DRS resolution rungs to drop (0..3). Always dropped FIRST at >= 0.75. */
  drsRungDrop: number;
  /** Recommended low-end shader profile at this thermal step. */
  shaderProfile: ThermalLadderShaderProfile;
  /** Forces 544p mobile-ultra-low DRS cap at step 4 (>= 0.95). */
  force544p: boolean;
  /** Emergency upscaler disable at step 5 (>= 0.98). */
  emergencyOff: boolean;
}

/**
 * Pure 5-step DRS-first thermal ladder for Android `getThermalHeadroom(10)`:
 *  - Step 0 (`< 0.75`): normal
 *  - Step 1 (`>= 0.75`): drop DRS 1 rung (`Lite v2`)
 *  - Step 2 (`>= 0.85`): `Lite → Fast` (12-tap zero-FBO)
 *  - Step 3 (`>= 0.90`): `Fast → Nano` (6-tap floor)
 *  - Step 4 (`>= 0.95`): `Nano @ 544p`
 *  - Step 5 (`>= 0.98`): emergency `off`
 */
export function evaluateThermalLadder5Step(
  headroom: number | null | undefined,
  thermalStatus?: number | null
): ThermalLadderDecision {
  const h = typeof headroom === "number" && Number.isFinite(headroom) ? headroom : -1;
  const s = typeof thermalStatus === "number" && Number.isFinite(thermalStatus) ? thermalStatus : 0;

  if (h >= 0.98 || s >= 5) {
    return { step: 5, drsRungDrop: 3, shaderProfile: "off", force544p: true, emergencyOff: true };
  }
  if (h >= 0.95 || s >= 4) {
    return { step: 4, drsRungDrop: 3, shaderProfile: "hyperres-2x-nano", force544p: true, emergencyOff: false };
  }
  if (h >= 0.90 || s >= 3) {
    return { step: 3, drsRungDrop: 2, shaderProfile: "hyperres-2x-nano", force544p: false, emergencyOff: false };
  }
  if (h >= 0.85 || s >= 2) {
    return { step: 2, drsRungDrop: 1, shaderProfile: "hyperres-2x-fast", force544p: false, emergencyOff: false };
  }
  if (h >= 0.75 || s >= 1) {
    return { step: 1, drsRungDrop: 1, shaderProfile: "hyperres-2x-lite-v2", force544p: false, emergencyOff: false };
  }
  return { step: 0, drsRungDrop: 0, shaderProfile: "hyperres-2x-lite-v2", force544p: false, emergencyOff: false };
}

export interface ThermalLadderController {
  update: (headroom: number | null | undefined, nowMs: number, thermalStatus?: number | null) => ThermalLadderDecision;
  getCurrent: () => ThermalLadderDecision;
  reset: () => void;
}

/**
 * Stateful 5-step DRS-first thermal ladder controller with `2.5s` down / `20s` up hysteresis.
 */
export function createThermalLadderController(
  downMs = THERMAL_LADDER_DOWN_MS,
  upMs = THERMAL_LADDER_UP_MS
): ThermalLadderController {
  let current: ThermalLadderDecision = evaluateThermalLadder5Step(null);
  let pendingDirection: "worsening" | "improving" | null = null;
  let pendingSinceMs = 0;

  const decisionForStep = (step: ThermalLadderStep): ThermalLadderDecision => {
    if (step === 5) return { step: 5, drsRungDrop: 3, shaderProfile: "off", force544p: true, emergencyOff: true };
    if (step === 4) return { step: 4, drsRungDrop: 3, shaderProfile: "hyperres-2x-nano", force544p: true, emergencyOff: false };
    if (step === 3) return { step: 3, drsRungDrop: 2, shaderProfile: "hyperres-2x-nano", force544p: false, emergencyOff: false };
    if (step === 2) return { step: 2, drsRungDrop: 1, shaderProfile: "hyperres-2x-fast", force544p: false, emergencyOff: false };
    if (step === 1) return { step: 1, drsRungDrop: 1, shaderProfile: "hyperres-2x-lite-v2", force544p: false, emergencyOff: false };
    return { step: 0, drsRungDrop: 0, shaderProfile: "hyperres-2x-lite-v2", force544p: false, emergencyOff: false };
  };

  return {
    update(headroom, nowMs, thermalStatus) {
      const target = evaluateThermalLadder5Step(headroom, thermalStatus);
      if (target.step === current.step) {
        pendingDirection = null;
        return current;
      }
      // Emergency step 5 transitions immediately without hysteresis delay
      if (target.step === 5) {
        current = decisionForStep(5);
        pendingDirection = null;
        return current;
      }
      const direction: "worsening" | "improving" = target.step > current.step ? "worsening" : "improving";
      const requiredMs = direction === "worsening" ? downMs : upMs;
      if (pendingDirection !== direction) {
        pendingDirection = direction;
        pendingSinceMs = nowMs;
        return current;
      }
      if (nowMs - pendingSinceMs >= requiredMs) {
        current = decisionForStep(target.step);
        pendingDirection = null;
      }
      return current;
    },
    getCurrent: () => current,
    reset: () => {
      current = evaluateThermalLadder5Step(null);
      pendingDirection = null;
      pendingSinceMs = 0;
    },
  };
}

export type PerceptualThermalSheddingStage = "none" | "upscaler" | "backdrop" | "abr";

export interface PerceptualThermalSheddingPlan {
  stage: PerceptualThermalSheddingStage;
  /** Steps to reduce upscaler shader tier (0..3). Always shed FIRST. */
  upscalerStepDown: number;
  /** True when Ambilight / backdrop blur should be disabled or throttled (shed SECOND). */
  disableBackdropAmbilight: boolean;
  /** True when HLS ABR cap should be reduced due to severe thermal pressure (shed LAST). */
  capHlsAbr: boolean;
  /** Recommended HLS ABR cap height when `capHlsAbr` is true, or null when untouched. */
  recommendedAbrMaxHeight: AbrMaxHeight | null;
}

export interface DeviceTelemetrySnapshot {
  battery: BatterySignal;
  network: NetworkSignal;
  playback: PlaybackThermalSignal;
  androidThermal?: AndroidThermalSignal;
  timestampMs: number;
}

export interface GovernorPolicy {
  level: GovernorLevel;
  abrMaxHeight: AbrMaxHeight;
  abrMaxBitrateKbps: number;
  glassTier: GraphicsTier;
  targetFps: TargetFps;
  ambilightEnabled: boolean;
  effectsThrottled: boolean;
  reasons: GovernorReason[];
  manualOverrideActive: boolean;
}

export interface GovernorThresholds {
  /** Battery level (0..1) when discharging to enter conserve mode. Default: 0.25 */
  lowBatteryLevel: number;
  /** Battery level (0..1) when discharging to enter critical mode. Default: 0.12 */
  criticalBatteryLevel: number;
  /** Downlink Mbps below which network is considered slow (conserve). Default: 3.0 */
  slowDownlinkMbps: number;
  /** Downlink Mbps below which network is considered very slow (strict). Default: 1.2 */
  verySlowDownlinkMbps: number;
  /** Dropped-frame ratio (0..1) indicating moderate frame drops. Default: 0.05 (5%) */
  moderateDropRatio: number;
  /** Dropped-frame ratio (0..1) indicating severe thermal/GPU throttling. Default: 0.14 (14%) */
  severeDropRatio: number;
  /** Minimum decoded frames in rolling window before drop ratio triggers policy. Default: 30 */
  minWindowFrames: number;
}

export interface HysteresisOptions {
  /** Minimum ms a worsened state must persist before downshifting (except critical). Default: 2500 */
  downshiftDebounceMs: number;
  /** Minimum ms a healthier state must persist before upshifting back. Default: 15000 */
  upshiftCooldownMs: number;
  /** Minimum consecutive healthy evaluations required to upshift. Default: 2 */
  upshiftRequiredReadings: number;
}

export interface HysteresisState {
  pendingLevel: GovernorLevel | null;
  pendingSinceMs: number | null;
  pendingReadings: number;
  lastTransitionMs: number;
}

export interface GovernorEvaluation {
  policy: GovernorPolicy;
  severity: number;
}

export interface GovernorManualOverride {
  level?: GovernorLevel;
  abrMaxHeight?: AbrMaxHeight;
  abrMaxBitrateKbps?: number;
  glassTier?: GraphicsTier;
  targetFps?: TargetFps;
  ambilightEnabled?: boolean;
  effectsThrottled?: boolean;
}

// ── Safe browser-like interfaces for feature detection & testing ──

export interface BatteryManagerLike {
  charging: boolean;
  level: number;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

export interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
  downlink?: number;
  type?: string;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

export interface VideoPlaybackQualityLike {
  totalVideoFrames: number;
  droppedVideoFrames: number;
}

export interface VideoElementLike {
  getVideoPlaybackQuality?: () => VideoPlaybackQualityLike;
  webkitDecodedFrameCount?: number;
  webkitDroppedFrameCount?: number;
}

export interface NavigatorGovernorLike {
  getBattery?: () => Promise<BatteryManagerLike>;
  connection?: NetworkInformationLike;
  mozConnection?: NetworkInformationLike;
  webkitConnection?: NetworkInformationLike;
}

export interface DeviceGovernorOptions {
  navigatorLike?: NavigatorGovernorLike | null;
  thresholds?: Partial<GovernorThresholds>;
  hysteresis?: Partial<HysteresisOptions>;
  /** Rolling window duration in ms for video frame-drop sampling. Default: 10000 */
  frameWindowMs?: number;
  /** Video quality polling interval in ms when a video is attached. Default: 2000 */
  pollIntervalMs?: number;
  /** Custom clock for deterministic tests. Default: Date.now */
  now?: () => number;
  setIntervalFn?: (fn: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
}

export interface DeviceGovernorController {
  getPolicy(): GovernorPolicy;
  getSnapshot(): DeviceTelemetrySnapshot;
  subscribe(listener: (policy: GovernorPolicy, snapshot: DeviceTelemetrySnapshot) => void): () => void;
  attachVideo(video: VideoElementLike | null): void;
  detachVideo(): void;
  setGpuPresenting?(active: boolean): void;
  recordVideoQualitySample(sample: FrameQualitySample): GovernorPolicy;
  setManualOverride(override: GovernorManualOverride | null): GovernorPolicy;
  evaluateNow(): GovernorPolicy;
  destroy(): void;
}

// ── Defaults & Policy Presets ─────────────────────────────────

export const DEFAULT_GOVERNOR_THRESHOLDS: GovernorThresholds = {
  lowBatteryLevel: 0.25,
  criticalBatteryLevel: 0.12,
  slowDownlinkMbps: 3.0,
  verySlowDownlinkMbps: 1.2,
  moderateDropRatio: 0.05,
  severeDropRatio: 0.14,
  minWindowFrames: 30,
};

export const DEFAULT_HYSTERESIS_OPTIONS: HysteresisOptions = {
  downshiftDebounceMs: 2500,
  upshiftCooldownMs: 15000,
  upshiftRequiredReadings: 2,
};

const LEVEL_SEVERITY: Record<GovernorLevel, number> = {
  unrestricted: 0,
  conserve: 1,
  strict: 2,
  critical: 3,
};

const SEVERITY_LEVEL: GovernorLevel[] = [
  "unrestricted",
  "conserve",
  "strict",
  "critical",
];

const POLICY_BY_LEVEL: Record<
  GovernorLevel,
  Omit<GovernorPolicy, "reasons" | "manualOverrideActive">
> = {
  unrestricted: {
    level: "unrestricted",
    abrMaxHeight: 1080,
    abrMaxBitrateKbps: 6000,
    glassTier: "full",
    targetFps: 60,
    ambilightEnabled: true,
    effectsThrottled: false,
  },
  conserve: {
    level: "conserve",
    abrMaxHeight: 720,
    abrMaxBitrateKbps: 3000,
    glassTier: "balanced",
    targetFps: 60,
    ambilightEnabled: true,
    effectsThrottled: false,
  },
  strict: {
    level: "strict",
    abrMaxHeight: 480,
    abrMaxBitrateKbps: 1500,
    glassTier: "lite",
    targetFps: 30,
    ambilightEnabled: false,
    effectsThrottled: true,
  },
  critical: {
    level: "critical",
    abrMaxHeight: 360,
    abrMaxBitrateKbps: 800,
    glassTier: "lite",
    targetFps: 30,
    ambilightEnabled: false,
    effectsThrottled: true,
  },
};

export function policyForLevel(
  level: GovernorLevel,
  reasons: GovernorReason[] = [],
  manualOverrideActive = false
): GovernorPolicy {
  const base = POLICY_BY_LEVEL[level];
  return {
    level: base.level,
    abrMaxHeight: base.abrMaxHeight,
    abrMaxBitrateKbps: base.abrMaxBitrateKbps,
    glassTier: base.glassTier,
    targetFps: base.targetFps,
    ambilightEnabled: base.ambilightEnabled,
    effectsThrottled: base.effectsThrottled,
    reasons: reasons.slice(),
    manualOverrideActive,
  };
}

export function createInitialHysteresisState(nowMs = 0): HysteresisState {
  return {
    pendingLevel: null,
    pendingSinceMs: null,
    pendingReadings: 0,
    lastTransitionMs: nowMs,
  };
}

// ── Pure Signal Helpers ───────────────────────────────────────

function normalizeEffectiveType(raw: unknown): EffectiveConnectionType {
  if (raw === "slow-2g" || raw === "2g" || raw === "3g" || raw === "4g") {
    return raw;
  }
  return "unknown";
}

/** Safely reads navigator.connection (including vendor-prefixed variants). */
export function readNetworkSignal(
  nav: NavigatorGovernorLike | null | undefined = typeof navigator !== "undefined"
    ? (navigator as unknown as NavigatorGovernorLike)
    : undefined
): NetworkSignal {
  if (!nav) {
    return {
      available: false,
      saveData: false,
      effectiveType: "unknown",
      downlinkMbps: null,
      connectionType: null,
    };
  }
  const conn = nav.connection || nav.mozConnection || nav.webkitConnection;
  if (!conn || typeof conn !== "object") {
    return {
      available: false,
      saveData: false,
      effectiveType: "unknown",
      downlinkMbps: null,
      connectionType: null,
    };
  }
  const rawDownlink =
    typeof conn.downlink === "number" && Number.isFinite(conn.downlink) && conn.downlink >= 0
      ? conn.downlink
      : null;
  const rawType = typeof conn.type === "string" && conn.type.trim() ? conn.type.trim() : null;
  return {
    available: true,
    saveData: Boolean(conn.saveData),
    effectiveType: normalizeEffectiveType(conn.effectiveType),
    downlinkMbps: rawDownlink,
    connectionType: rawType,
  };
}

/** Safely reads live Android thermal telemetry from window.__ZENKAI_ANDROID_TELEMETRY__. */
export function readAndroidThermalSignal(
  win: { __ZENKAI_ANDROID_TELEMETRY__?: { thermalStatus?: unknown; thermalHeadroom?: unknown; headroomNaN?: unknown } } | null | undefined =
    typeof window !== "undefined"
      ? (window as unknown as {
          __ZENKAI_ANDROID_TELEMETRY__?: { thermalStatus?: unknown; thermalHeadroom?: unknown; headroomNaN?: unknown };
        })
      : undefined,
  nowMs: number = Date.now()
): AndroidThermalSignal {
  const raw = win?.__ZENKAI_ANDROID_TELEMETRY__;
  if (!raw || typeof raw !== "object") {
    return { available: false, thermalStatus: null, thermalHeadroom: null };
  }
  const thermalStatus =
    typeof raw.thermalStatus === "number" && Number.isFinite(raw.thermalStatus) && raw.thermalStatus >= 0
      ? raw.thermalStatus
      : null;
  const thermalHeadroom =
    typeof raw.thermalHeadroom === "number" && Number.isFinite(raw.thermalHeadroom) && raw.thermalHeadroom >= 0
      ? raw.thermalHeadroom
      : null;
  const headroomNaN =
    Boolean(raw.headroomNaN) ||
    (typeof raw.thermalHeadroom === "number" && Number.isNaN(raw.thermalHeadroom));
  return {
    available: thermalStatus !== null || thermalHeadroom !== null,
    thermalStatus,
    thermalHeadroom,
    ...(headroomNaN ? { headroomNaN: true } : {}),
    ...(thermalHeadroom !== null ? { lastValidHeadroomAtMs: nowMs } : {}),
  };
}

export type Anime4KThermalPreset =
  | "off"
  | "auto"
  | "crisp"
  | "classic-90s"
  | "cam"
  | "fast"
  | "balanced"
  | "hq"
  | "cam-restore"
  | "ultra";

/**
 * Resolves an `AndroidThermalSignal` with a 45s `NaN` TTL so if Android's
 * `getThermalHeadroom(10)` starts returning `NaN`, any previously latched
 * headroom expires cleanly after 45 seconds instead of permanently locking
 * the user in throttled mode.
 */
export function resolveAndroidThermalWithNanTtl(
  prev: AndroidThermalSignal,
  incoming: { thermalStatus?: unknown; thermalHeadroom?: unknown; headroomNaN?: unknown },
  nowMs: number,
  nanTtlMs = THERMAL_HEADROOM_NAN_TTL_MS
): AndroidThermalSignal {
  const nextStatus =
    typeof incoming.thermalStatus === "number" &&
    Number.isFinite(incoming.thermalStatus) &&
    incoming.thermalStatus >= 0
      ? incoming.thermalStatus
      : prev.thermalStatus;

  const isExplicitFiniteHeadroom =
    typeof incoming.thermalHeadroom === "number" &&
    Number.isFinite(incoming.thermalHeadroom) &&
    incoming.thermalHeadroom >= 0;

  if (isExplicitFiniteHeadroom) {
    return {
      available: true,
      thermalStatus: nextStatus,
      thermalHeadroom: incoming.thermalHeadroom as number,
      headroomNaN: false,
      lastValidHeadroomAtMs: nowMs,
    };
  }

  const isNaNSample =
    Boolean(incoming.headroomNaN) ||
    (typeof incoming.thermalHeadroom === "number" && Number.isNaN(incoming.thermalHeadroom)) ||
    incoming.thermalHeadroom === null;

  if (isNaNSample) {
    const lastValidAt = prev.lastValidHeadroomAtMs ?? 0;
    const withinTtl =
      prev.thermalHeadroom !== null &&
      lastValidAt > 0 &&
      nowMs - lastValidAt < nanTtlMs;
    const retainedHeadroom = withinTtl ? prev.thermalHeadroom : null;
    return {
      available: nextStatus !== null || retainedHeadroom !== null,
      thermalStatus: nextStatus,
      thermalHeadroom: retainedHeadroom,
      headroomNaN: true,
      lastValidHeadroomAtMs: withinTtl ? lastValidAt : undefined,
    };
  }

  // No headroom field in update: preserve previous headroom unless expired
  const retainedHeadroom = prev.thermalHeadroom;
  return {
    available: nextStatus !== null || retainedHeadroom !== null,
    thermalStatus: nextStatus,
    thermalHeadroom: retainedHeadroom,
    headroomNaN: prev.headroomNaN,
    lastValidHeadroomAtMs: prev.lastValidHeadroomAtMs,
  };
}

/**
 * Perceptual-first thermal shedding order:
 *   1. Step down upscaler shader tier FIRST (`stage: "upscaler"`)
 *   2. Disable / throttle Ambilight & backdrop blur SECOND (`stage: "backdrop"`)
 *   3. Touch HLS ABR resolution cap LAST (`stage: "abr"`)
 */
export function computePerceptualThermalShedding(
  thermal: Pick<AndroidThermalSignal, "thermalStatus" | "thermalHeadroom"> | null | undefined
): PerceptualThermalSheddingPlan {
  if (!thermal) {
    return {
      stage: "none",
      upscalerStepDown: 0,
      disableBackdropAmbilight: false,
      capHlsAbr: false,
      recommendedAbrMaxHeight: null,
    };
  }

  const status = thermal.thermalStatus ?? 0;
  const headroom = thermal.thermalHeadroom ?? -1;

  // Stage 3 (Severe/Critical): shed upscaler + backdrop/Ambilight + touch HLS ABR LAST
  if (status >= 4 || headroom >= 1.0) {
    return {
      stage: "abr",
      upscalerStepDown: 3,
      disableBackdropAmbilight: true,
      capHlsAbr: true,
      recommendedAbrMaxHeight: 480,
    };
  }
  if (status >= 3 || headroom >= 0.92) {
    return {
      stage: "abr",
      upscalerStepDown: 2,
      disableBackdropAmbilight: true,
      capHlsAbr: true,
      recommendedAbrMaxHeight: 720,
    };
  }

  // Stage 2 (Moderate): shed upscaler + Ambilight/backdrop SECOND (ABR untouched!)
  if (status >= 2 || headroom >= 0.80) {
    return {
      stage: "backdrop",
      upscalerStepDown: 1,
      disableBackdropAmbilight: true,
      capHlsAbr: false,
      recommendedAbrMaxHeight: null,
    };
  }

  // Stage 1 (Light): shed upscaler shader tier FIRST (Ambilight & ABR untouched!)
  if (status >= 1 || headroom >= 0.68) {
    return {
      stage: "upscaler",
      upscalerStepDown: 1,
      disableBackdropAmbilight: false,
      capHlsAbr: false,
      recommendedAbrMaxHeight: null,
    };
  }

  return {
    stage: "none",
    upscalerStepDown: 0,
    disableBackdropAmbilight: false,
    capHlsAbr: false,
    recommendedAbrMaxHeight: null,
  };
}

/**
 * Gracefully steps down an Anime4K preset under Android thermal pressure
 * (`THERMAL_STATUS_MODERATE` = 2, `THERMAL_STATUS_SEVERE` = 3, `CRITICAL` = 4+,
 * or API 30+ `getThermalHeadroom(10)` approaching 1.0).
 *
 * Step-down ladder: `hq`/`ultra`/`cam-restore` → `balanced` → `fast` → `off`.
 */
export function stepDownAnime4KPresetForThermal(
  preset: Anime4KThermalPreset,
  thermal: Pick<AndroidThermalSignal, "thermalStatus" | "thermalHeadroom"> | null | undefined
): { preset: Anime4KThermalPreset; throttled: boolean; stepsDown: number } {
  if (preset === "off" || !thermal) {
    return { preset, throttled: false, stepsDown: 0 };
  }

  const status = thermal.thermalStatus ?? 0;
  const headroom = thermal.thermalHeadroom ?? -1;

  // Determine severity steps: 0 = cool, 1 = moderate, 2 = severe, 3 = critical/emergency
  let steps = 0;
  if (status >= 4 || headroom >= 1.0) {
    steps = 3;
  } else if (status >= 3 || headroom >= 0.92) {
    steps = 2;
  } else if (status >= 2 || headroom >= 0.80) {
    steps = 1;
  }

  if (steps === 0) {
    return { preset, throttled: false, stepsDown: 0 };
  }

  // Normalize ladder: hq/ultra/cam-restore (3) -> balanced (2) -> fast (1) -> off (0)
  const ladder: readonly Anime4KThermalPreset[] = ["off", "fast", "balanced", "hq"];
  const currentIdx =
    preset === "fast" ? 1 : preset === "balanced" ? 2 : 3;
  const targetIdx = Math.max(0, currentIdx - steps);
  const nextPreset = ladder[targetIdx];
  return {
    preset: nextPreset,
    throttled: nextPreset !== preset,
    stepsDown: currentIdx - targetIdx,
  };
}

/** Safely reads playback quality from an HTMLVideoElement (Chrome 64+ / Safari fallback). */
export function readVideoPlaybackSample(
  video: VideoElementLike | null | undefined,
  timestampMs: number
): FrameQualitySample | null {
  if (!video) return null;
  try {
    if (typeof video.getVideoPlaybackQuality === "function") {
      const q = video.getVideoPlaybackQuality();
      if (
        q &&
        typeof q.totalVideoFrames === "number" &&
        typeof q.droppedVideoFrames === "number" &&
        Number.isFinite(q.totalVideoFrames) &&
        Number.isFinite(q.droppedVideoFrames)
      ) {
        return {
          timestampMs,
          totalVideoFrames: Math.max(0, q.totalVideoFrames),
          droppedVideoFrames: Math.max(0, q.droppedVideoFrames),
        };
      }
    }
    if (
      typeof video.webkitDecodedFrameCount === "number" &&
      typeof video.webkitDroppedFrameCount === "number" &&
      Number.isFinite(video.webkitDecodedFrameCount) &&
      Number.isFinite(video.webkitDroppedFrameCount)
    ) {
      return {
        timestampMs,
        totalVideoFrames: Math.max(0, video.webkitDecodedFrameCount),
        droppedVideoFrames: Math.max(0, video.webkitDroppedFrameCount),
      };
    }
  } catch {
    // Ignore DOM/media element errors on detached or unsupported elements
  }
  return null;
}

/**
 * Computes dropped-frame ratio across a chronologically ordered rolling window
 * of cumulative video quality samples. Handles counter resets (e.g., episode
 * switch or seek) gracefully by summing positive deltas between adjacent samples.
 */
export function computeDroppedFrameWindow(
  samples: readonly FrameQualitySample[],
  minFrames = DEFAULT_GOVERNOR_THRESHOLDS.minWindowFrames
): PlaybackThermalSignal {
  if (!samples || samples.length < 2) {
    return {
      available: samples.length > 0,
      droppedFrameRatio: 0,
      windowFrames: 0,
      windowDroppedFrames: 0,
    };
  }

  let deltaTotal = 0;
  let deltaDropped = 0;

  for (let i = 1; i < samples.length; i += 1) {
    const prev = samples[i - 1];
    const curr = samples[i];
    if (curr.totalVideoFrames >= prev.totalVideoFrames && curr.droppedVideoFrames >= prev.droppedVideoFrames) {
      deltaTotal += curr.totalVideoFrames - prev.totalVideoFrames;
      deltaDropped += curr.droppedVideoFrames - prev.droppedVideoFrames;
    }
  }

  if (deltaTotal < minFrames || deltaTotal <= 0) {
    return {
      available: true,
      droppedFrameRatio: 0,
      windowFrames: deltaTotal,
      windowDroppedFrames: deltaDropped,
    };
  }

  const ratio = Math.min(1, Math.max(0, deltaDropped / deltaTotal));
  return {
    available: true,
    droppedFrameRatio: ratio,
    windowFrames: deltaTotal,
    windowDroppedFrames: deltaDropped,
  };
}

/**
 * Pure deterministic policy evaluator. Maps battery, network, and playback
 * thermal signals into a target GovernorPolicy without mutating state.
 */
export function evaluateDeviceSignals(
  snapshot: DeviceTelemetrySnapshot,
  thresholdOverrides?: Partial<GovernorThresholds>
): GovernorEvaluation {
  const t: GovernorThresholds = {
    lowBatteryLevel:
      thresholdOverrides && thresholdOverrides.lowBatteryLevel !== undefined
        ? thresholdOverrides.lowBatteryLevel
        : DEFAULT_GOVERNOR_THRESHOLDS.lowBatteryLevel,
    criticalBatteryLevel:
      thresholdOverrides && thresholdOverrides.criticalBatteryLevel !== undefined
        ? thresholdOverrides.criticalBatteryLevel
        : DEFAULT_GOVERNOR_THRESHOLDS.criticalBatteryLevel,
    slowDownlinkMbps:
      thresholdOverrides && thresholdOverrides.slowDownlinkMbps !== undefined
        ? thresholdOverrides.slowDownlinkMbps
        : DEFAULT_GOVERNOR_THRESHOLDS.slowDownlinkMbps,
    verySlowDownlinkMbps:
      thresholdOverrides && thresholdOverrides.verySlowDownlinkMbps !== undefined
        ? thresholdOverrides.verySlowDownlinkMbps
        : DEFAULT_GOVERNOR_THRESHOLDS.verySlowDownlinkMbps,
    moderateDropRatio:
      thresholdOverrides && thresholdOverrides.moderateDropRatio !== undefined
        ? thresholdOverrides.moderateDropRatio
        : DEFAULT_GOVERNOR_THRESHOLDS.moderateDropRatio,
    severeDropRatio:
      thresholdOverrides && thresholdOverrides.severeDropRatio !== undefined
        ? thresholdOverrides.severeDropRatio
        : DEFAULT_GOVERNOR_THRESHOLDS.severeDropRatio,
    minWindowFrames:
      thresholdOverrides && thresholdOverrides.minWindowFrames !== undefined
        ? thresholdOverrides.minWindowFrames
        : DEFAULT_GOVERNOR_THRESHOLDS.minWindowFrames,
  };

  let severity = 0;
  const reasons: GovernorReason[] = [];

  // 1. Battery signals (only throttle when discharging)
  if (snapshot.battery.available && !snapshot.battery.charging) {
    if (snapshot.battery.level <= t.criticalBatteryLevel) {
      severity = Math.max(severity, 3);
      reasons.push("critical-battery");
    } else if (snapshot.battery.level <= t.lowBatteryLevel) {
      severity = Math.max(severity, 2);
      reasons.push("low-battery");
    }
  }

  // 2. Network / data-cap signals
  if (snapshot.network.available) {
    if (snapshot.network.saveData) {
      severity = Math.max(severity, 2);
      reasons.push("data-saver");
    }
    if (snapshot.network.connectionType === "cellular") {
      severity = Math.max(severity, 1);
      reasons.push("cellular-network");
    }
    const eff = snapshot.network.effectiveType;
    const dl = snapshot.network.downlinkMbps;
    if (eff === "slow-2g" || eff === "2g") {
      severity = Math.max(severity, 3);
      reasons.push("slow-network");
    } else if (eff === "3g" || (dl !== null && dl > 0 && dl < t.verySlowDownlinkMbps)) {
      severity = Math.max(severity, 2);
      reasons.push("slow-network");
    } else if (dl !== null && dl > 0 && dl < t.slowDownlinkMbps) {
      severity = Math.max(severity, 1);
      reasons.push("slow-network");
    }
  }

  // 3. Playback frame-drop / thermal signals
  // Decouple <video> droppedVideoFrames from ABR downshift while GPU upscaler canvas is presenting
  // (when GPU canvas occludes <video>, browsers may report synthetic drops; shed upscaler DRS instead).
  if (
    snapshot.playback.available &&
    !snapshot.playback.gpuPresenting &&
    snapshot.playback.windowFrames >= t.minWindowFrames
  ) {
    if (snapshot.playback.droppedFrameRatio >= t.severeDropRatio) {
      severity = Math.max(severity, 3);
      reasons.push("thermal-throttle");
    } else if (snapshot.playback.droppedFrameRatio >= t.moderateDropRatio) {
      severity = Math.max(severity, 1);
      reasons.push("frame-drops");
    }
  }

  // 4. Live Android API 29+ thermalStatus & API 30+ thermalHeadroom signals
  // Perceptual-first shedding order: upscaler (>=0.68) -> Ambilight/backdrop (>=0.80) -> HLS ABR LAST (>=0.92, never 360p).
  const thermalShedding =
    snapshot.androidThermal && snapshot.androidThermal.available
      ? computePerceptualThermalShedding(snapshot.androidThermal)
      : null;

  if (thermalShedding && thermalShedding.stage !== "none") {
    if (thermalShedding.capHlsAbr) {
      // Stage 3: touch HLS ABR LAST — 720p (conserve) or 480p (strict), NEVER 360p (critical)
      const abrSev = thermalShedding.recommendedAbrMaxHeight === 480 ? 2 : 1;
      severity = Math.max(severity, abrSev);
      if (reasons.indexOf("thermal-throttle") === -1) {
        reasons.push("thermal-throttle");
      }
    } else if (thermalShedding.disableBackdropAmbilight) {
      // Stage 2: shed Ambilight/backdrop SECOND, leave HLS ABR untouched
      if (reasons.indexOf("thermal-throttle") === -1) {
        reasons.push("thermal-throttle");
      }
    }
    // Stage 1 ("upscaler"): upscaler sheds first; leave Ambilight & HLS ABR untouched
  }

  const level = SEVERITY_LEVEL[Math.min(3, Math.max(0, severity))];
  const policy = policyForLevel(level, reasons, false);

  if (thermalShedding) {
    if (thermalShedding.disableBackdropAmbilight) {
      policy.ambilightEnabled = false;
      policy.effectsThrottled = true;
    }
    if (thermalShedding.capHlsAbr && thermalShedding.recommendedAbrMaxHeight !== null) {
      policy.abrMaxHeight = Math.min(
        policy.abrMaxHeight,
        thermalShedding.recommendedAbrMaxHeight
      ) as AbrMaxHeight;
      policy.targetFps = 30;
    }
  }

  // If frame drops occurred at conserve level, also disable ambilight / throttle effects
  if (level === "conserve" && reasons.indexOf("frame-drops") !== -1) {
    policy.ambilightEnabled = false;
    policy.effectsThrottled = true;
    policy.targetFps = 30;
  }

  return { policy, severity };
}

/**
 * Applies asymmetric hysteresis & cooldown to avoid rapid quality oscillation:
 * - Immediate downshift on `critical` severity or `data-saver`.
 * - Short debounce (`downshiftDebounceMs`) for moderate downshifts.
 * - Longer cooldown (`upshiftCooldownMs` + consecutive readings) before upshifting.
 */
export function applyPolicyHysteresis(
  current: GovernorPolicy,
  candidate: GovernorEvaluation,
  state: HysteresisState,
  nowMs: number,
  options?: Partial<HysteresisOptions>
): { policy: GovernorPolicy; state: HysteresisState; changed: boolean } {
  const downshiftDebounceMs =
    options && options.downshiftDebounceMs !== undefined
      ? options.downshiftDebounceMs
      : DEFAULT_HYSTERESIS_OPTIONS.downshiftDebounceMs;
  const upshiftCooldownMs =
    options && options.upshiftCooldownMs !== undefined
      ? options.upshiftCooldownMs
      : DEFAULT_HYSTERESIS_OPTIONS.upshiftCooldownMs;
  const upshiftRequiredReadings =
    options && options.upshiftRequiredReadings !== undefined
      ? options.upshiftRequiredReadings
      : DEFAULT_HYSTERESIS_OPTIONS.upshiftRequiredReadings;

  const currentSev = LEVEL_SEVERITY[current.level];
  const targetSev = LEVEL_SEVERITY[candidate.policy.level];

  if (targetSev === currentSev) {
    // Keep same tier, clear any pending transition, refresh reasons/flags
    const nextState: HysteresisState = {
      pendingLevel: null,
      pendingSinceMs: null,
      pendingReadings: 0,
      lastTransitionMs: state.lastTransitionMs,
    };
    const sameFlags =
      current.abrMaxHeight === candidate.policy.abrMaxHeight &&
      current.ambilightEnabled === candidate.policy.ambilightEnabled &&
      current.effectsThrottled === candidate.policy.effectsThrottled &&
      current.targetFps === candidate.policy.targetFps &&
      current.reasons.join(",") === candidate.policy.reasons.join(",");
    return {
      policy: candidate.policy,
      state: nextState,
      changed: !sameFlags,
    };
  }

  const isDownshift = targetSev > currentSev;
  const isImmediateDownshift =
    isDownshift &&
    (candidate.policy.level === "critical" ||
      candidate.policy.reasons.indexOf("data-saver") !== -1 ||
      downshiftDebounceMs <= 0);

  if (isImmediateDownshift) {
    return {
      policy: candidate.policy,
      state: {
        pendingLevel: null,
        pendingSinceMs: null,
        pendingReadings: 0,
        lastTransitionMs: nowMs,
      },
      changed: true,
    };
  }

  const samePending = state.pendingLevel === candidate.policy.level;
  const pendingSince = samePending && state.pendingSinceMs !== null ? state.pendingSinceMs : nowMs;
  const pendingReadings = samePending ? state.pendingReadings + 1 : 1;
  const elapsedPending = nowMs - pendingSince;
  const elapsedSinceTransition = nowMs - state.lastTransitionMs;

  if (isDownshift) {
    if (elapsedPending >= downshiftDebounceMs) {
      return {
        policy: candidate.policy,
        state: {
          pendingLevel: null,
          pendingSinceMs: null,
          pendingReadings: 0,
          lastTransitionMs: nowMs,
        },
        changed: true,
      };
    }
    return {
      policy: current,
      state: {
        pendingLevel: candidate.policy.level,
        pendingSinceMs: pendingSince,
        pendingReadings,
        lastTransitionMs: state.lastTransitionMs,
      },
      changed: false,
    };
  }

  // Upshift path: require both cooldown elapsed AND consecutive healthy readings
  if (
    elapsedSinceTransition >= upshiftCooldownMs &&
    elapsedPending >= upshiftCooldownMs &&
    pendingReadings >= Math.max(1, upshiftRequiredReadings)
  ) {
    return {
      policy: candidate.policy,
      state: {
        pendingLevel: null,
        pendingSinceMs: null,
        pendingReadings: 0,
        lastTransitionMs: nowMs,
      },
      changed: true,
    };
  }

  return {
    policy: current,
    state: {
      pendingLevel: candidate.policy.level,
      pendingSinceMs: pendingSince,
      pendingReadings,
      lastTransitionMs: state.lastTransitionMs,
    },
    changed: false,
  };
}

/** Applies an explicit manual override on top of a computed policy. */
export function applyManualOverride(
  base: GovernorPolicy,
  override: GovernorManualOverride | null
): GovernorPolicy {
  if (!override) return base;
  const level = override.level !== undefined ? override.level : base.level;
  const preset = POLICY_BY_LEVEL[level];
  const reasons: GovernorReason[] = base.reasons.slice();
  if (reasons.indexOf("manual-override") === -1) {
    reasons.push("manual-override");
  }
  return {
    level,
    abrMaxHeight:
      override.abrMaxHeight !== undefined ? override.abrMaxHeight : preset.abrMaxHeight,
    abrMaxBitrateKbps:
      override.abrMaxBitrateKbps !== undefined
        ? override.abrMaxBitrateKbps
        : preset.abrMaxBitrateKbps,
    glassTier: override.glassTier !== undefined ? override.glassTier : preset.glassTier,
    targetFps: override.targetFps !== undefined ? override.targetFps : preset.targetFps,
    ambilightEnabled:
      override.ambilightEnabled !== undefined
        ? override.ambilightEnabled
        : preset.ambilightEnabled,
    effectsThrottled:
      override.effectsThrottled !== undefined
        ? override.effectsThrottled
        : preset.effectsThrottled,
    reasons,
    manualOverrideActive: true,
  };
}

// ── Stateful Governor Controller ──────────────────────────────

export function createDeviceGovernor(
  options: DeviceGovernorOptions = {}
): DeviceGovernorController {
  const nav: NavigatorGovernorLike | null =
    options.navigatorLike !== undefined
      ? options.navigatorLike
      : typeof navigator !== "undefined"
        ? (navigator as unknown as NavigatorGovernorLike)
        : null;
  const now = options.now || (() => Date.now());
  const frameWindowMs = options.frameWindowMs !== undefined ? options.frameWindowMs : 10000;
  const pollIntervalMs = options.pollIntervalMs !== undefined ? options.pollIntervalMs : 2000;
  const setIntervalFn =
    options.setIntervalFn ||
    ((fn: () => void, ms: number) => globalThis.setInterval(fn, ms));
  const clearIntervalFn =
    options.clearIntervalFn ||
    ((handle: unknown) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>));

  let destroyed = false;
  let batterySignal: BatterySignal = {
    available: false,
    charging: true,
    level: 1,
  };
  let batteryManager: BatteryManagerLike | null = null;
  let attachedVideo: VideoElementLike | null = null;
  let gpuPresenting = false;
  let pollHandle: unknown = null;
  let manualOverride: GovernorManualOverride | null = null;
  const frameSamples: FrameQualitySample[] = [];
  const listeners = new Set<
    (policy: GovernorPolicy, snapshot: DeviceTelemetrySnapshot) => void
  >();

  let androidThermalSignal: AndroidThermalSignal = readAndroidThermalSignal(undefined, now());

  function buildSnapshot(): DeviceTelemetrySnapshot {
    const ts = now();
    const minFrames =
      options.thresholds && options.thresholds.minWindowFrames !== undefined
        ? options.thresholds.minWindowFrames
        : DEFAULT_GOVERNOR_THRESHOLDS.minWindowFrames;
    const liveThermal = readAndroidThermalSignal(undefined, ts);
    if (liveThermal.available || liveThermal.headroomNaN) {
      androidThermalSignal = resolveAndroidThermalWithNanTtl(
        androidThermalSignal,
        liveThermal,
        ts
      );
    }
    const playback = computeDroppedFrameWindow(frameSamples, minFrames);
    playback.gpuPresenting = gpuPresenting;
    return {
      battery: {
        available: batterySignal.available,
        charging: batterySignal.charging,
        level: batterySignal.level,
      },
      network: readNetworkSignal(nav),
      playback,
      androidThermal: {
        available: androidThermalSignal.available,
        thermalStatus: androidThermalSignal.thermalStatus,
        thermalHeadroom: androidThermalSignal.thermalHeadroom,
        ...(androidThermalSignal.headroomNaN ? { headroomNaN: true } : {}),
        ...(androidThermalSignal.lastValidHeadroomAtMs !== undefined
          ? { lastValidHeadroomAtMs: androidThermalSignal.lastValidHeadroomAtMs }
          : {}),
      },
      timestampMs: ts,
    };
  }

  let currentSnapshot = buildSnapshot();
  const initialEval = evaluateDeviceSignals(currentSnapshot, options.thresholds);
  let currentPolicy: GovernorPolicy = initialEval.policy;
  let hysteresisState: HysteresisState = createInitialHysteresisState(currentSnapshot.timestampMs);

  function notify(policy: GovernorPolicy, snapshot: DeviceTelemetrySnapshot): void {
    listeners.forEach((fn) => {
      try {
        fn(policy, snapshot);
      } catch {
        // Isolate subscriber errors
      }
    });
  }

  function evaluateInternal(forceNotify = false): GovernorPolicy {
    if (destroyed) return getEffectivePolicy();
    currentSnapshot = buildSnapshot();
    const candidate = evaluateDeviceSignals(currentSnapshot, options.thresholds);
    const res = applyPolicyHysteresis(
      currentPolicy,
      candidate,
      hysteresisState,
      currentSnapshot.timestampMs,
      options.hysteresis
    );
    currentPolicy = res.policy;
    hysteresisState = res.state;

    const effective = getEffectivePolicy();
    if (res.changed || forceNotify) {
      notify(effective, currentSnapshot);
    }
    return effective;
  }

  function getEffectivePolicy(): GovernorPolicy {
    return applyManualOverride(currentPolicy, manualOverride);
  }

  function trimFrameSamples(nowMs: number): void {
    const cutoff = nowMs - Math.max(1000, frameWindowMs);
    while (frameSamples.length > 0 && frameSamples[0].timestampMs < cutoff) {
      frameSamples.shift();
    }
  }

  function recordSampleInternal(sample: FrameQualitySample): GovernorPolicy {
    frameSamples.push(sample);
    trimFrameSamples(sample.timestampMs);
    return evaluateInternal(false);
  }

  // Subscribe to live Android thermal CustomEvent (`zenkai:android-thermal`) with 45s NaN TTL
  const onAndroidThermal = (event: Event) => {
    const detail = (
      event as CustomEvent<{
        thermalStatus?: number;
        thermalHeadroom?: number | null;
        headroomNaN?: boolean;
      }>
    ).detail;
    if (detail && typeof detail === "object") {
      androidThermalSignal = resolveAndroidThermalWithNanTtl(
        androidThermalSignal,
        detail,
        now()
      );
      evaluateInternal(false);
    }
  };
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    try {
      window.addEventListener("zenkai:android-thermal", onAndroidThermal);
    } catch {
      // Ignore
    }
  }

  // Subscribe to navigator.connection changes safely
  const connectionObj = nav ? nav.connection || nav.mozConnection || nav.webkitConnection : null;
  const onConnectionChange = () => {
    evaluateInternal(false);
  };
  if (connectionObj && typeof connectionObj.addEventListener === "function") {
    try {
      connectionObj.addEventListener("change", onConnectionChange);
    } catch {
      // Ignore unsupported EventTarget implementations
    }
  }

  // Subscribe to navigator.getBattery() safely
  const onBatteryChange = () => {
    if (!batteryManager) return;
    batterySignal = {
      available: true,
      charging: Boolean(batteryManager.charging),
      level:
        typeof batteryManager.level === "number" && Number.isFinite(batteryManager.level)
          ? Math.min(1, Math.max(0, batteryManager.level))
          : 1,
    };
    evaluateInternal(false);
  };

  if (nav && typeof nav.getBattery === "function") {
    try {
      const maybePromise = nav.getBattery();
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise
          .then((mgr) => {
            if (destroyed || !mgr) return;
            batteryManager = mgr;
            onBatteryChange();
            if (typeof mgr.addEventListener === "function") {
              try {
                mgr.addEventListener("chargingchange", onBatteryChange);
                mgr.addEventListener("levelchange", onBatteryChange);
              } catch {
                // Ignore
              }
            }
          })
          .catch(() => {
            // Battery API rejected or blocked by permissions policy
          });
      }
    } catch {
      // Ignore synchronous throw in restricted contexts
    }
  }

  function stopPolling(): void {
    if (pollHandle !== null) {
      clearIntervalFn(pollHandle);
      pollHandle = null;
    }
  }

  function startPolling(): void {
    stopPolling();
    if (!attachedVideo || destroyed) return;
    const initial = readVideoPlaybackSample(attachedVideo, now());
    if (initial) {
      frameSamples.push(initial);
    }
    pollHandle = setIntervalFn(() => {
      if (destroyed || !attachedVideo) return;
      const sample = readVideoPlaybackSample(attachedVideo, now());
      if (sample) {
        recordSampleInternal(sample);
      }
    }, Math.max(250, pollIntervalMs));
  }

  return {
    getPolicy(): GovernorPolicy {
      return getEffectivePolicy();
    },

    getSnapshot(): DeviceTelemetrySnapshot {
      return buildSnapshot();
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    attachVideo(video: VideoElementLike | null) {
      attachedVideo = video;
      frameSamples.length = 0;
      if (video) {
        startPolling();
      } else {
        stopPolling();
      }
    },

    detachVideo() {
      attachedVideo = null;
      frameSamples.length = 0;
      stopPolling();
    },

    setGpuPresenting(active: boolean) {
      if (gpuPresenting === active) return;
      gpuPresenting = active;
      evaluateInternal(false);
    },

    recordVideoQualitySample(sample: FrameQualitySample): GovernorPolicy {
      return recordSampleInternal(sample);
    },

    setManualOverride(override: GovernorManualOverride | null): GovernorPolicy {
      manualOverride = override ? { ...override } : null;
      const effective = getEffectivePolicy();
      notify(effective, buildSnapshot());
      return effective;
    },

    evaluateNow(): GovernorPolicy {
      return evaluateInternal(false);
    },

    destroy() {
      if (destroyed) return;
      destroyed = true;
      stopPolling();
      attachedVideo = null;
      frameSamples.length = 0;
      listeners.clear();
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        try {
          window.removeEventListener("zenkai:android-thermal", onAndroidThermal);
        } catch {
          // Ignore
        }
      }
      if (connectionObj && typeof connectionObj.removeEventListener === "function") {
        try {
          connectionObj.removeEventListener("change", onConnectionChange);
        } catch {
          // Ignore
        }
      }
      if (batteryManager && typeof batteryManager.removeEventListener === "function") {
        try {
          batteryManager.removeEventListener("chargingchange", onBatteryChange);
          batteryManager.removeEventListener("levelchange", onBatteryChange);
        } catch {
          // Ignore
        }
      }
      batteryManager = null;
    },
  };
}

// ── Dual-Loop Closed-Loop PID + 5s Predictive Thermal Feedforward Governor ──

export interface HyperResPidConfig {
  /** Target GPU frame budget in ms (default 11.5ms to leave headroom for 60Hz/120Hz UI VSync). */
  targetFrameMs: number;
  /** Deadband around `targetFrameMs` (ms) where PID holds steady without oscillating. Default: 1.0 */
  deadbandMs: number;
  /** Deadbeat `<1`-frame reflex trigger multiplier over `targetFrameMs`. Default: 1.45 */
  deadbeatSpikeRatio: number;
  /** Proportional gain (DRS scale delta per ms of normalized error). Default: 0.018 */
  kp: number;
  /** Integral gain. Default: 0.004 */
  ki: number;
  /** Derivative gain (damps overshoot/oscillation). Default: 0.012 */
  kd: number;
  /** Minimum continuous DRS scale factor. Default: 0.55 */
  minDrsScale: number;
  /** Maximum continuous DRS scale factor. Default: 1.0 */
  maxDrsScale: number;
  /** Maximum per-frame upward recovery step (asymmetric to prevent pumping/oscillation). Default: 0.015 */
  maxRecoveryStep: number;
  /** Thermal feedforward slope gain (preemptive DRS reduction per unit/sec of 5s headroom rise). Default: 0.45 */
  thermalFeedforwardGain: number;
}

export const DEFAULT_HYPERRES_PID_CONFIG: HyperResPidConfig = {
  targetFrameMs: 11.5,
  deadbandMs: 1.0,
  deadbeatSpikeRatio: 1.45,
  kp: 0.018,
  ki: 0.004,
  kd: 0.012,
  minDrsScale: 0.55,
  maxDrsScale: 1.0,
  maxRecoveryStep: 0.015,
  thermalFeedforwardGain: 0.45,
};

export interface HyperResPidSample {
  /** Real GPU execution time (from WebGPU `timestamp-query` or WebGL2/rAF feedback) in ms. */
  gpuFrameMs: number;
  /** Monotonic timestamp in ms. */
  nowMs: number;
  /** Optional Android 5s predictive thermal headroom (`0.0 .. 1.0+`). */
  thermalHeadroom5s?: number | null;
  /** Optional Android PowerManager thermal status (`0 .. 5`). */
  thermalStatus?: number | null;
}

export interface HyperResPidOutput {
  /** Smoothly regulated DRS scale factor (`0.55 .. 1.0`). */
  drsScale: number;
  /** True when the `<1`-frame deadbeat reflex fired on a sudden sakuga/GPU spike. */
  deadbeatTriggered: boolean;
  /** Preemptive thermal feedforward cap applied by the outer 5s predictive loop (`0.55 .. 1.0`). */
  thermalDrsCap: number;
  /** Smoothed GPU frame time EMA in ms. */
  smoothedGpuMs: number;
  /** Current 5-step DRS-first thermal ladder decision from the outer loop. */
  thermalLadder: ThermalLadderDecision;
}

export interface HyperResPidGovernor {
  update: (sample: HyperResPidSample) => HyperResPidOutput;
  getOutput: () => HyperResPidOutput;
  reset: () => void;
}

/**
 * Dual-Loop Closed-Loop PID + 5s Predictive Thermal Feedforward + `<1`-Frame Deadbeat Reflex Controller:
 *  - **Inner Loop (fast, per-frame):** Smooth PID regulates `drsScale` (`0.55..1.0`) against real GPU
 *    frame time with deadband + anti-windup + asymmetric recovery so DRS never oscillates.
 *    If a single frame spikes above `targetFrameMs * deadbeatSpikeRatio` (sakuga burst), the
 *    `<1`-frame deadbeat reflex immediately drops `drsScale` by `sqrt(target / gpuMs)` in 1 step.
 *  - **Outer Loop (5s predictive thermal feedforward):** Uses Android `getThermalHeadroom(5)` and
 *    its rate of change (`dHeadroom/dt`) to preemptively lower the `drsScale` ceiling BEFORE
 *    throttling occurs, while preserving the 5-step DRS-first thermal ladder.
 */
export function createHyperResPidGovernor(
  overrides?: Partial<HyperResPidConfig>
): HyperResPidGovernor {
  const cfg: HyperResPidConfig = {
    ...DEFAULT_HYPERRES_PID_CONFIG,
    ...(overrides ?? {}),
  };

  const ladderCtrl = createThermalLadderController();
  let drsScale = cfg.maxDrsScale;
  let integral = 0;
  let prevError = 0;
  let smoothedGpuMs = 0;
  let lastFrameMs = 0;
  let lastThermalHeadroom: number | null = null;
  let lastThermalAtMs = 0;
  let thermalRatePerSec = 0;
  let lastOutput: HyperResPidOutput = {
    drsScale: cfg.maxDrsScale,
    deadbeatTriggered: false,
    thermalDrsCap: cfg.maxDrsScale,
    smoothedGpuMs: 0,
    thermalLadder: ladderCtrl.getCurrent(),
  };

  const clampScale = (v: number): number =>
    Math.max(cfg.minDrsScale, Math.min(cfg.maxDrsScale, v));

  return {
    update(sample: HyperResPidSample): HyperResPidOutput {
      const gpuMs =
        typeof sample.gpuFrameMs === "number" && Number.isFinite(sample.gpuFrameMs) && sample.gpuFrameMs >= 0
          ? sample.gpuFrameMs
          : 0;
      const nowMs =
        typeof sample.nowMs === "number" && Number.isFinite(sample.nowMs) ? sample.nowMs : lastFrameMs + 42;

      // ── Outer Loop: 5s Predictive Thermal Feedforward + DRS-First Ladder ──
      const h5 =
        typeof sample.thermalHeadroom5s === "number" && Number.isFinite(sample.thermalHeadroom5s)
          ? sample.thermalHeadroom5s
          : null;
      const ladder = ladderCtrl.update(h5, nowMs, sample.thermalStatus);

      if (h5 !== null) {
        if (lastThermalHeadroom === null) {
          lastThermalHeadroom = h5;
          lastThermalAtMs = nowMs;
        } else if (Math.abs(h5 - lastThermalHeadroom) > 1e-6 && nowMs > lastThermalAtMs) {
          // Only update ramp rate when a new thermal sample arrives (not every 24-60Hz frame)
          const dtSec = Math.max(0.5, (nowMs - lastThermalAtMs) / 1000);
          const instantRate = (h5 - lastThermalHeadroom) / dtSec;
          thermalRatePerSec = thermalRatePerSec * 0.6 + instantRate * 0.4;
          lastThermalHeadroom = h5;
          lastThermalAtMs = nowMs;
        } else if (nowMs - lastThermalAtMs >= 5000) {
          // Flat thermal reading over 5s: decay ramp rate toward zero
          thermalRatePerSec *= 0.5;
          lastThermalAtMs = nowMs;
        }
      }

      // Compute preemptive 5s thermal feedforward ceiling (DRS drops FIRST before shader tier!)
      let thermalDrsCap = cfg.maxDrsScale;
      if (h5 !== null) {
        // Predictive headroom = current 5s forecast + positive ramp feedforward
        const predictiveHeadroom = h5 + Math.max(0, thermalRatePerSec) * 3.0 * cfg.thermalFeedforwardGain;
        if (predictiveHeadroom >= 0.72) {
          const excess = Math.min(1, (predictiveHeadroom - 0.72) / 0.26);
          thermalDrsCap = clampScale(cfg.maxDrsScale - excess * (cfg.maxDrsScale - cfg.minDrsScale));
        }
      }
      if (ladder.drsRungDrop > 0) {
        const ladderCap = clampScale(cfg.maxDrsScale - ladder.drsRungDrop * 0.14);
        if (ladderCap < thermalDrsCap) thermalDrsCap = ladderCap;
      }

      // ── Inner Loop: Fast GPU Frame-Time PID + <1-Frame Deadbeat Reflex ──
      smoothedGpuMs = smoothedGpuMs <= 0 ? gpuMs : smoothedGpuMs * 0.65 + gpuMs * 0.35;
      const dtMs = lastFrameMs > 0 ? Math.max(8, Math.min(250, nowMs - lastFrameMs)) : 41.67;
      lastFrameMs = nowMs;

      let deadbeatTriggered = false;
      const spikeThreshold = cfg.targetFrameMs * cfg.deadbeatSpikeRatio;

      if (gpuMs > spikeThreshold && gpuMs > 0) {
        // <1-frame deadbeat reflex: immediately shed pixel load proportionally to sqrt(budget / gpuMs)
        const ratio = Math.sqrt(cfg.targetFrameMs / gpuMs);
        drsScale = clampScale(Math.min(drsScale * ratio, thermalDrsCap));
        integral = Math.min(0, integral * 0.5);
        prevError = cfg.targetFrameMs - gpuMs;
        deadbeatTriggered = true;
      } else {
        // Error > 0 means we have spare headroom; error < 0 means over budget
        const rawError = cfg.targetFrameMs - smoothedGpuMs;
        const error = Math.abs(rawError) <= cfg.deadbandMs ? 0 : rawError;
        const dtSec = dtMs / 1000;

        // Conditional-integration anti-windup: do not integrate further into saturation
        const upperLimit = Math.min(cfg.maxDrsScale, thermalDrsCap);
        const saturatedHigh = drsScale >= upperLimit - 1e-4 && error > 0;
        const saturatedLow = drsScale <= cfg.minDrsScale + 1e-4 && error < 0;
        if (error !== 0 && !saturatedHigh && !saturatedLow) {
          integral = Math.max(-15, Math.min(15, integral + error * dtSec));
        } else if (error === 0) {
          integral *= 0.92;
        }
        const derivative = (error - prevError) / Math.max(0.016, dtSec);
        prevError = error;

        let delta = cfg.kp * error + cfg.ki * integral + cfg.kd * derivative * 0.05;
        // Asymmetric slew rate: recover slowly to prevent oscillation, shed quickly to avoid jank
        if (delta > cfg.maxRecoveryStep) delta = cfg.maxRecoveryStep;
        if (delta < -0.08) delta = -0.08;

        drsScale = clampScale(Math.min(drsScale + delta, thermalDrsCap));
      }

      lastOutput = {
        drsScale: Math.round(drsScale * 1000) / 1000,
        deadbeatTriggered,
        thermalDrsCap: Math.round(thermalDrsCap * 1000) / 1000,
        smoothedGpuMs: Math.round(smoothedGpuMs * 100) / 100,
        thermalLadder: ladder,
      };
      return lastOutput;
    },

    getOutput: () => lastOutput,

    reset() {
      ladderCtrl.reset();
      drsScale = cfg.maxDrsScale;
      integral = 0;
      prevError = 0;
      smoothedGpuMs = 0;
      lastFrameMs = 0;
      lastThermalHeadroom = null;
      lastThermalAtMs = 0;
      thermalRatePerSec = 0;
      lastOutput = {
        drsScale: cfg.maxDrsScale,
        deadbeatTriggered: false,
        thermalDrsCap: cfg.maxDrsScale,
        smoothedGpuMs: 0,
        thermalLadder: ladderCtrl.getCurrent(),
      };
    },
  };
}
