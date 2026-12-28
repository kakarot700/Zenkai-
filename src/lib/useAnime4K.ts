// ─────────────────────────────────────────────────────────────
//  Lightweight React Hook for Zankai HyperRes-2× 4-Tier Engine
//
//  Self-contained & lazy-importable so player integration is
//  a single line without touching core entry bundles.
//  Integrates live Android thermal step-down (`hq → balanced → fast → off`),
//  stable `<canvas key>` (never detaching on `noop → webgpu/webgl2`),
//  and in-place `webglcontextlost` / `webglcontextrestored` recovery.
// ─────────────────────────────────────────────────────────────

import { useCallback, useEffect, useRef, useState } from "react";
import {
  DEFAULT_ANIME4K_PRESET,
  clampSplitPosition,
  createAnime4KEngine,
  type Anime4KBackend,
  type Anime4KCanvasLike,
  type Anime4KEngine,
  type Anime4KEngineOptions,
  type Anime4KEngineState,
  type Anime4KFitMode,
  type Anime4KPreset,
  type Anime4KVideoSource,
  type DrsDeviceTier,
  type DrsInput,
  type DrsResult,
  type FastTierShaderProfileId,
  type HyperResLoupeConfig,
} from "@/lib/anime4kEngine";
import {
  createHyperResPidGovernor,
  createThermalLadderController,
  evaluateThermalLadder5Step,
  readAndroidThermalSignal,
  resolveAndroidThermalWithNanTtl,
  type AndroidThermalSignal,
  type ThermalLadderDecision,
} from "@/lib/deviceGovernor";
import type { CalibQualityTier } from "@/lib/hyperResCalib";
import type { ZenkaiGpuHub } from "@/lib/zenkaiGpuHub";

export interface PidDrsStabilizerOptions {
  /** Minimum ms between normal DRS scale changes. Default: 1500 */
  normalCooldownMs?: number;
  /** Minimum ms before an emergency step-down is permitted. Default: 500 */
  emergencyCooldownMs?: number;
  /** Consecutive slow frames required to allow emergency step-down. Default: 6 */
  emergencyConsecutiveSlowFrames?: number;
  /** Frame render duration (ms) above which a frame counts as slow. Default: 13.5 */
  slowFrameThresholdMs?: number;
  /** Minimum scale delta required to trigger a DRS resize. Default: 0.08 */
  deadband?: number;
}

export interface PidDrsStabilizer {
  evaluate: (
    candidateScale: number,
    renderMs: number,
    nowMs: number
  ) => { scale: number; changed: boolean; emergency: boolean };
  getScale: () => number;
  reset: () => void;
}

/**
 * Hysteresis + cooldown stabilizer for PID DRS scaling so minor per-frame
 * fluctuations never thrash React state, `canvas.width`/`height`, or FBOs.
 */
export function createPidDrsScaleStabilizer(
  opts: PidDrsStabilizerOptions = {}
): PidDrsStabilizer {
  const normalCooldownMs = opts.normalCooldownMs ?? 1500;
  const emergencyCooldownMs = opts.emergencyCooldownMs ?? 500;
  const emergencyConsecutiveSlowFrames = opts.emergencyConsecutiveSlowFrames ?? 6;
  const slowFrameThresholdMs = opts.slowFrameThresholdMs ?? 13.5;
  const deadband = opts.deadband ?? 0.08;

  let currentScale = 1.0;
  let lastChangeAtMs: number | null = null;
  let consecutiveSlowFrames = 0;

  return {
    evaluate(candidateScale: number, renderMs: number, nowMs: number) {
      if (lastChangeAtMs === null) {
        lastChangeAtMs = nowMs;
      }
      if (renderMs > slowFrameThresholdMs) {
        consecutiveSlowFrames += 1;
      } else {
        consecutiveSlowFrames = 0;
      }

      const clamped = Math.max(0.5, Math.min(1.0, candidateScale));
      const quantized = Math.round(clamped * 50) / 50;
      if (Math.abs(quantized - currentScale) < deadband) {
        return { scale: currentScale, changed: false, emergency: false };
      }

      const elapsed = nowMs - lastChangeAtMs;
      const isEmergencyStepDown =
        quantized < currentScale &&
        consecutiveSlowFrames >= emergencyConsecutiveSlowFrames &&
        elapsed >= emergencyCooldownMs;

      if (!isEmergencyStepDown && elapsed < normalCooldownMs) {
        return { scale: currentScale, changed: false, emergency: false };
      }

      currentScale = quantized;
      lastChangeAtMs = nowMs;
      if (isEmergencyStepDown) {
        consecutiveSlowFrames = 0;
      }
      return { scale: currentScale, changed: true, emergency: isEmergencyStepDown };
    },
    getScale: () => currentScale,
    reset: () => {
      currentScale = 1.0;
      lastChangeAtMs = null;
      consecutiveSlowFrames = 0;
    },
  };
}

const DRS_RUNG_ORDER: readonly DrsDeviceTier[] = [
  "mobile-ultra-low",
  "mobile-mali-mid",
  "mobile-balanced",
  "flagship-mobile",
  "inline-desktop",
  "theater-igpu",
  "desktop-dgpu",
];

/** Drops a DRS device tier by `rungDrop` rungs for the 5-step DRS-first thermal ladder. */
export function applyThermalDrsRungDrop(
  baseTier: DrsDeviceTier | undefined,
  decision: ThermalLadderDecision,
  isMobile?: boolean
): DrsDeviceTier | undefined {
  if (decision.force544p) return "mobile-ultra-low";
  if (decision.drsRungDrop <= 0) return baseTier;
  const resolvedBase: DrsDeviceTier = baseTier ?? (isMobile ? "mobile-balanced" : "inline-desktop");
  const idx = DRS_RUNG_ORDER.indexOf(resolvedBase);
  if (idx < 0) return resolvedBase;
  return DRS_RUNG_ORDER[Math.max(0, idx - decision.drsRungDrop)];
}

export interface UseAnime4KOptions {
  initialPreset?: Anime4KPreset;
  initialSplitPosition?: number;
  initialFitMode?: Anime4KFitMode;
  initialVideoFilter?: string | null;
  fastTierProfile?: FastTierShaderProfileId;
  preferredBackend?: Anime4KBackend;
  allowCssFallback?: boolean;
  gpuHub?: ZenkaiGpuHub | null;
  onTainted?: (errorMessage: string) => void;
  onContextLost?: (reason: string) => void;
  onContextRecoveryFailed?: (reason: string) => void;
}

export interface UseAnime4KResult {
  state: Readonly<Anime4KEngineState>;
  /** User-requested preset before thermal throttling. */
  requestedPreset: Anime4KPreset;
  /** Effective preset currently active in shader uniforms after thermal step-down. */
  preset: Anime4KPreset;
  /** True when live Android thermal pressure stepped down the preset or DRS ladder. */
  thermalThrottled: boolean;
  /** Live 5-step DRS-first thermal ladder decision (2.5s down / 20s up hysteresis). */
  thermalLadder: ThermalLadderDecision;
  /** Continuous DRS scale factor (0.5..1.0) from the Dual-Loop PID + 5s predictive thermal governor. */
  pidDrsScale: number;
  splitPosition: number;
  /**
   * Stable React `<canvas key>` — NEVER keyed off `state.backend` (`noop` → `webgpu`/`webgl2`),
   * only increments when a genuine canvas remount is required (e.g. context recovery timeout).
   */
  canvasKey: string;
  mount: (video: Anime4KVideoSource, canvas: Anime4KCanvasLike) => Promise<Anime4KBackend>;
  attach: (video: Anime4KVideoSource, canvas: Anime4KCanvasLike) => Promise<Anime4KBackend>;
  rebindVideo: (nextVideo: Anime4KVideoSource) => boolean;
  renderFrame: (videoOverride?: Anime4KVideoSource) => boolean;
  captureFrame: (videoOverride?: Anime4KVideoSource) => HTMLCanvasElement | null;
  setPreset: (preset: Anime4KPreset) => void;
  setSplitPosition: (position: number) => void;
  setFitMode: (fitMode: Anime4KFitMode) => void;
  setLoupe: (loupe: Partial<HyperResLoupeConfig>) => void;
  setFastTierProfile: (profile: FastTierShaderProfileId | undefined) => void;
  setCalibQualityTier: (tier: CalibQualityTier | null | undefined) => void;
  setInteractiveYield: (active: boolean) => void;
  resetTemporalHistory: () => void;
  setVideoFilter: (filterCss: string | null | undefined) => void;
  resize: (width: number, height: number) => void;
  resizeToStage: (stageWidth: number, stageHeight: number, opts?: Partial<DrsInput>) => DrsResult | null;
  dispose: () => void;
}

/**
 * Pure helper computing the stable `<canvas key>` for `useAnime4K`.
 * Intentionally independent of `state.backend` so transitioning from
 * `noop` → `webgpu`/`webgl2` during `mount()` never unmounts the canvas.
 */
export function buildAnime4KCanvasKey(canvasGeneration: number): string {
  return `a4k-gen-${canvasGeneration}`;
}

export function useAnime4K(options: UseAnime4KOptions = {}): UseAnime4KResult {
  const {
    initialPreset = DEFAULT_ANIME4K_PRESET,
    initialSplitPosition = 0,
    initialFitMode = "contain",
    initialVideoFilter = null,
    fastTierProfile: initialFastTierProfile,
    preferredBackend,
    allowCssFallback = true,
    gpuHub = null,
    onTainted,
    onContextLost,
    onContextRecoveryFailed,
  } = options;

  const onTaintedRef = useRef(onTainted);
  const onContextLostRef = useRef(onContextLost);
  const onContextRecoveryFailedRef = useRef(onContextRecoveryFailed);
  onTaintedRef.current = onTainted;
  onContextLostRef.current = onContextLost;
  onContextRecoveryFailedRef.current = onContextRecoveryFailed;

  const [requestedPreset, setRequestedPreset] = useState<Anime4KPreset>(initialPreset);
  const [requestedFastProfile, setRequestedFastProfile] = useState<
    FastTierShaderProfileId | undefined
  >(initialFastTierProfile);
  const [thermalSignal, setThermalSignal] = useState<AndroidThermalSignal>(() =>
    readAndroidThermalSignal()
  );
  const thermalSignalRef = useRef<AndroidThermalSignal>(thermalSignal);
  thermalSignalRef.current = thermalSignal;
  const thermalLadderCtrlRef = useRef(createThermalLadderController());
  const pidGovernorRef = useRef(createHyperResPidGovernor());
  const pidStabilizerRef = useRef(createPidDrsScaleStabilizer());
  const [pidDrsScale, setPidDrsScale] = useState(1.0);
  const pidDrsScaleRef = useRef(pidDrsScale);
  pidDrsScaleRef.current = pidDrsScale;
  const lastStageKeyRef = useRef<string>("");
  const [thermalLadder, setThermalLadder] = useState<ThermalLadderDecision>(() =>
    evaluateThermalLadder5Step(thermalSignal.thermalHeadroom, thermalSignal.thermalStatus)
  );
  const thermalLadderRef = useRef(thermalLadder);
  thermalLadderRef.current = thermalLadder;
  const [canvasGeneration, setCanvasGeneration] = useState(0);

  // Consolidate thermal throttling onto the single debounced 5-step DRS-first thermal ladder;
  // never mutate intent presets ("auto"/"crisp"/"classic-90s"/"cam") into legacy "balanced".
  const effectivePreset: Anime4KPreset = thermalLadder.emergencyOff
    ? "off"
    : requestedPreset;
  const effectiveFastProfile: FastTierShaderProfileId | undefined =
    thermalLadder.step >= 2 && thermalLadder.shaderProfile !== "off"
      ? thermalLadder.shaderProfile
      : requestedFastProfile;

  const [state, setState] = useState<Readonly<Anime4KEngineState>>(() => ({
    backend: "noop",
    preset: effectivePreset,
    splitPosition: clampSplitPosition(initialSplitPosition),
    fitMode: initialFitMode,
    mounted: false,
    active: false,
    firstFrameVerified: false,
    tainted: false,
    contextLost: false,
    drsBypassed: false,
    width: 0,
    height: 0,
    scaleFactor: 1,
    scaleRegime: "bypass-deband",
    weightsLoaded: false,
    computeActive: false,
    framesRendered: 0,
    textureAllocations: 0,
    videoFilter: initialVideoFilter,
    cssFilter: null,
    lastError: null,
  }));

  const engineRef = useRef<Anime4KEngine | null>(null);
  if (!engineRef.current) {
    const engineOptions: Anime4KEngineOptions = {
      initialPreset: effectivePreset,
      initialSplitPosition: clampSplitPosition(initialSplitPosition),
      initialFitMode,
      initialVideoFilter,
      fastTierProfile: effectiveFastProfile,
      preferredBackend,
      allowCssFallback,
      gpuHub,
      onStateChange: (next) => {
        setState(next);
      },
      onFrameTiming: (timing) => {
        // Use real render duration (`gpuTimeMs` for timestamp-query, `cpuTimeMs` for raf-estimate).
        // Never feed rAF idle cadence intervals into the PID controller as over-budget GPU work.
        const renderMs =
          timing.source === "timestamp-query" ? timing.gpuTimeMs : timing.cpuTimeMs;
        if (!Number.isFinite(renderMs) || renderMs < 0 || renderMs >= 200) {
          return;
        }
        const nowMs =
          typeof performance !== "undefined" && typeof performance.now === "function"
            ? performance.now()
            : Date.now();
        const pidOut = pidGovernorRef.current.update({
          gpuFrameMs: renderMs,
          thermalHeadroom5s: thermalSignalRef.current.thermalHeadroom,
          thermalStatus: thermalSignalRef.current.thermalStatus,
          nowMs,
        });
        const stabilized = pidStabilizerRef.current.evaluate(
          pidOut.drsScale,
          renderMs,
          nowMs
        );
        if (stabilized.changed) {
          setPidDrsScale(stabilized.scale);
        }
      },
      onTainted: (msg) => onTaintedRef.current?.(msg),
      // Do NOT increment `canvasGeneration` on `webglcontextlost` — keep the canvas mounted
      // so `webglcontextrestored` can fire and recover GPU resources in place.
      onContextLost: (reason) => {
        onContextLostRef.current?.(reason);
      },
      // Only trigger a clean remount/fallback if context recovery fails or times out.
      onContextRecoveryFailed: (reason) => {
        setCanvasGeneration((g) => g + 1);
        onContextRecoveryFailedRef.current?.(reason);
      },
    };
    engineRef.current = createAnime4KEngine(engineOptions);
  }

  const syncState = useCallback(() => {
    if (engineRef.current) {
      setState(engineRef.current.getState());
    }
  }, []);

  // Listen to live Android thermal updates (`zenkai:android-thermal` from MainActivity.java)
  // and feed them through the 5-step DRS-first thermal ladder controller (2.5s down / 20s up hysteresis).
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
      return;
    }
    const handleThermal = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          thermalStatus?: number;
          thermalHeadroom?: number | null;
          headroomNaN?: boolean;
        }>
      ).detail;
      if (detail && typeof detail === "object") {
        const nowMs = Date.now();
        const next = resolveAndroidThermalWithNanTtl(thermalSignalRef.current, detail, nowMs);
        thermalSignalRef.current = next;
        setThermalSignal(next);
        const nextDecision = thermalLadderCtrlRef.current.update(
          next.thermalHeadroom,
          nowMs,
          next.thermalStatus
        );
        setThermalLadder((cur) =>
          cur.step === nextDecision.step &&
          cur.drsRungDrop === nextDecision.drsRungDrop &&
          cur.shaderProfile === nextDecision.shaderProfile
            ? cur
            : nextDecision
        );
      }
    };
    window.addEventListener("zenkai:android-thermal", handleThermal);
    return () => {
      window.removeEventListener("zenkai:android-thermal", handleThermal);
    };
  }, []);

  // Apply thermal-adjusted effective preset via uniform-only update (~0.001ms, zero flash)
  useEffect(() => {
    if (engineRef.current) {
      engineRef.current.setPreset(effectivePreset);
      syncState();
    }
  }, [effectivePreset, syncState]);

  // Apply Calib-3 or thermal-ladder fast-tier profile dynamically without pipeline teardown
  useEffect(() => {
    if (engineRef.current?.setFastTierProfile) {
      engineRef.current.setFastTierProfile(effectiveFastProfile);
      syncState();
    }
  }, [effectiveFastProfile, syncState]);

  useEffect(() => {
    const engine = engineRef.current;
    return () => {
      engine?.dispose();
    };
  }, []);

  const mount = useCallback(
    async (video: Anime4KVideoSource, canvas: Anime4KCanvasLike): Promise<Anime4KBackend> => {
      if (!engineRef.current) return "noop";
      const backend = await engineRef.current.mount(video, canvas);
      syncState();
      return backend;
    },
    [syncState]
  );

  const rebindVideo = useCallback(
    (nextVideo: Anime4KVideoSource): boolean => {
      if (!engineRef.current) return false;
      pidGovernorRef.current.reset();
      pidStabilizerRef.current.reset();
      pidDrsScaleRef.current = 1.0;
      setPidDrsScale(1.0);
      const ok = engineRef.current.rebindVideo(nextVideo);
      syncState();
      return ok;
    },
    [syncState]
  );

  const renderFrame = useCallback(
    (videoOverride?: Anime4KVideoSource): boolean => {
      if (!engineRef.current) return false;
      const wasVerified = engineRef.current.getState().firstFrameVerified;
      const ok = engineRef.current.renderFrame(videoOverride);
      const nextState = engineRef.current.getState();
      if (
        (!wasVerified && nextState.firstFrameVerified) ||
        nextState.tainted ||
        nextState.contextLost
      ) {
        setState(nextState);
      }
      return ok;
    },
    []
  );

  const captureFrame = useCallback(
    (videoOverride?: Anime4KVideoSource): HTMLCanvasElement | null => {
      if (!engineRef.current) return null;
      return engineRef.current.captureFrame(videoOverride);
    },
    []
  );

  const setPreset = useCallback((nextPreset: Anime4KPreset) => {
    pidGovernorRef.current.reset();
    pidStabilizerRef.current.reset();
    pidDrsScaleRef.current = 1.0;
    setPidDrsScale(1.0);
    setRequestedPreset(nextPreset);
  }, []);

  const setFastTierProfile = useCallback((profile: FastTierShaderProfileId | undefined) => {
    setRequestedFastProfile(profile);
  }, []);

  const setCalibQualityTier = useCallback(
    (tier: CalibQualityTier | null | undefined) => {
      engineRef.current?.setCalibQualityTier?.(tier ?? null);
    },
    []
  );

  const setSplitPosition = useCallback(
    (position: number) => {
      engineRef.current?.setSplitPosition(position);
      syncState();
    },
    [syncState]
  );

  const setFitMode = useCallback(
    (fitMode: Anime4KFitMode) => {
      engineRef.current?.setFitMode(fitMode);
      syncState();
    },
    [syncState]
  );

  const setLoupe = useCallback(
    (loupe: Partial<HyperResLoupeConfig>) => {
      engineRef.current?.setLoupe?.(loupe);
      syncState();
    },
    [syncState]
  );

  const setInteractiveYield = useCallback(
    (active: boolean) => {
      engineRef.current?.setInteractiveYield(active);
      syncState();
    },
    [syncState]
  );

  const resetTemporalHistory = useCallback(() => {
    engineRef.current?.resetTemporalHistory();
  }, []);

  const setVideoFilter = useCallback(
    (filterCss: string | null | undefined) => {
      engineRef.current?.setVideoFilter(filterCss);
      syncState();
    },
    [syncState]
  );

  const resize = useCallback(
    (width: number, height: number) => {
      engineRef.current?.resize(width, height);
      syncState();
    },
    [syncState]
  );

  const resizeToStage = useCallback(
    (stageWidth: number, stageHeight: number, opts?: Partial<DrsInput>): DrsResult | null => {
      if (!engineRef.current) return null;
      const prev = engineRef.current.getState();
      const stageKey = `${Math.round(stageWidth)}x${Math.round(stageHeight)}:${opts?.srcWidth ?? 0}x${opts?.srcHeight ?? 0}`;
      if (lastStageKeyRef.current && lastStageKeyRef.current !== stageKey) {
        pidGovernorRef.current.reset();
        pidStabilizerRef.current.reset();
        pidDrsScaleRef.current = 1.0;
        setPidDrsScale(1.0);
      }
      lastStageKeyRef.current = stageKey;
      const thermalTier = applyThermalDrsRungDrop(opts?.tier, thermalLadderRef.current, opts?.isMobile);
      const currentPidScale = pidDrsScaleRef.current;
      const drsScale = currentPidScale < 0.995 ? currentPidScale : 1.0;
      const res = engineRef.current.resizeToStage(
        stageWidth,
        stageHeight,
        {
          ...opts,
          tier: thermalTier,
          drsScale,
        }
      );
      const next = engineRef.current.getState();
      if (
        next.width !== prev.width ||
        next.height !== prev.height ||
        next.drsBypassed !== prev.drsBypassed
      ) {
        setState(next);
      }
      return res;
    },
    []
  );

  const dispose = useCallback(() => {
    engineRef.current?.dispose();
    syncState();
  }, [syncState]);

  const canvasKey = buildAnime4KCanvasKey(canvasGeneration);

  return {
    state,
    requestedPreset,
    preset: effectivePreset,
    thermalThrottled: thermalLadder.step > 0,
    thermalLadder,
    pidDrsScale,
    splitPosition: state.splitPosition,
    canvasKey,
    mount,
    attach: mount,
    rebindVideo,
    renderFrame,
    captureFrame,
    setPreset,
    setSplitPosition,
    setFitMode,
    setLoupe,
    setFastTierProfile,
    setCalibQualityTier,
    setInteractiveYield,
    resetTemporalHistory,
    setVideoFilter,
    resize,
    resizeToStage,
    dispose,
  };
}
