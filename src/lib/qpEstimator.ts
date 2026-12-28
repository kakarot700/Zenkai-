// ─────────────────────────────────────────────────────────────
//  Halftone-Immune Strided Mod-8 QP Estimator & Conditioner
//
//  Pure, Chrome 64+ safe module (zero DOM requirement for core math).
//  Detects H.264/HEVC 8×8 macroblock blocking & aperiodic edge-band
//  mosquito ringing while staying immune to periodic manga halftones
//  and screentones.
//
//  Algorithm:
//   1. Strided native-resolution mod-8 phase boundary energy E[0..7]
//      along horizontal and vertical 1D differences.
//   2. Phase differential:
//        E_odd   = (E[1] + E[3] + E[5] + E[7]) / 4
//        E_26    = (E[2] + E[6]) / 2
//        excess8 = max(0, E[0] - max(E_odd, E_26))
//        excess4 = max(0, E[4] - max(E_odd, E_26))
//      Periodic halftones (period 2, 4, diagonal dots) elevate E_odd
//      and/or E_26 at least as much as E[0]/E[4], yielding 0 excess.
//   3. Aperiodic edge-band mosquito/ringing guard: measures fine
//      oscillation adjacent to strong cel edges while suppressing
//      periodic halftone textures via odd/even phase symmetry ratio.
//   4. Temporal EMA (alpha = 0.22) with instant reset on scene cuts
//      (|ΔY| > 0.12) or ABR/quality switches (|ΔQP| > 5.0).
// ─────────────────────────────────────────────────────────────

export const QP_EMA_ALPHA = 0.22;
export const QP_SCENE_CUT_LUMA_THRESH = 0.12;
export const QP_ABR_SWITCH_DELTA_THRESH = 5.0;
export const QP_CLEAN_BD_EARLY_OUT_SEVERITY = 0.08;

export interface QpFrameEstimate {
  /** Per-phase mean absolute gradient energy E[0..7] across mod-8 boundaries. */
  ePhase: Float32Array;
  /** Mean energy on odd phases (1, 3, 5, 7). */
  eOdd: number;
  /** Mean energy on 2/6 phases (2, 6). */
  e26: number;
  /** Mod-8 macroblock boundary excess: max(0, E[0] - max(E_odd, E_26)). */
  excess8: number;
  /** Mod-4 sub-block boundary excess: max(0, E[4] - max(E_odd, E_26)). */
  excess4: number;
  /** Aperiodic edge-band mosquito/ringing energy (suppressed on periodic halftones). */
  mosquitoEnergy: number;
  /** Detected periodic halftone/screentone score in [0, 1]. */
  halftoneScore: number;
  /** Estimated instantaneous H.264 QP (16 = clean BD, ~28 = CRF-28, 42 = heavy compression). */
  rawQp: number;
  /** Instantaneous normalized compression severity in [0, 1]. */
  rawSeverity: number;
  /** Mean frame luma in [0, 1] for scene-cut detection. */
  meanLuma: number;
}

export interface QpConditioningState {
  /** Temporally smoothed QP estimate (16..42). */
  qp: number;
  /** Temporally smoothed compression severity (0..1; < 0.08 = clean BD early-out). */
  severity: number;
  /** WebGPU SRAM-fused 4-tap H.264 deblock strength (0 when severity < 0.08). */
  deblockGain: number;
  /** WebGPU edge-band bilateral dering strength (0 when severity < 0.08). */
  deringGain: number;
  /** WebGL2 uniform-only deband strength boost (additive). */
  debandBoost: number;
  /** WebGL2 uniform-only deband threshold multiplier (1.0..1.65). */
  debandThresholdScale: number;
  /** Edge floor below which sharpening is attenuated to avoid amplifying mosquito noise. */
  sharpEdgeFloor: number;
  /** Multiplier for sharpening strength (1.0 on clean BD, down to 0.72 on high QP). */
  sharpnessScale: number;
  /** True on the frame where |ΔY| > 0.12 triggered an instant EMA reset. */
  sceneCutReset: boolean;
  /** True on the frame where |ΔQP| > 5.0 triggered an instant EMA reset. */
  abrSwitchReset: boolean;
  /** Last raw frame estimate. */
  lastEstimate: QpFrameEstimate | null;
}

export interface WebGL2QpUniformTargets {
  debandStrength: number;
  debandThreshold: number;
  sharpEdgeFloor: number;
  sharpness: number;
}

export interface QpVideoSourceLike {
  readonly videoWidth: number;
  readonly videoHeight: number;
  readonly readyState: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Pure, allocation-minimal native-resolution strided mod-8 QP estimator.
 * Accepts either normalized `[0, 1]` `Float32Array` or `[0, 255]` `Uint8Array` luma planes.
 */
export function estimateFrameQpFromLuma(
  luma: Float32Array | Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  rowStride = 4
): QpFrameEstimate {
  const w = Math.max(0, Math.floor(width));
  const h = Math.max(0, Math.floor(height));
  const ePhase = new Float32Array(8);

  if (w < 16 || h < 16 || luma.length < w * h) {
    return {
      ePhase,
      eOdd: 0,
      e26: 0,
      excess8: 0,
      excess4: 0,
      mosquitoEnergy: 0,
      halftoneScore: 0,
      rawQp: 16,
      rawSeverity: 0,
      meanLuma: 0,
    };
  }

  const isU8 = luma instanceof Uint8Array || (typeof Uint8ClampedArray !== "undefined" && luma instanceof Uint8ClampedArray);
  const invScale = isU8 ? 1 / 255 : 1;
  const strideY = Math.max(1, Math.floor(rowStride));
  const strideX = Math.max(1, Math.floor(rowStride));

  const phaseSum = new Float64Array(8);
  const phaseCount = new Float64Array(8);

  let lumaSum = 0;
  let lumaCount = 0;

  // Periodic halftone signature: high alternating-sign oscillation at stride 1/2
  let altSignCount = 0;
  let oscSampleCount = 0;

  // Aperiodic edge-band mosquito/ringing accumulator
  let mosquitoSum = 0;
  let edgeBandCount = 0;

  // 1. Horizontal strided pass: sample every `strideY` rows across all x to preserve exact mod-8 phase
  for (let y = 1; y < h - 1; y += strideY) {
    const rowOff = y * w;
    for (let x = 1; x < w - 1; x += 1) {
      const yPrev = luma[rowOff + x - 1] * invScale;
      const yCurr = luma[rowOff + x] * invScale;
      const yNext = luma[rowOff + x + 1] * invScale;

      lumaSum += yCurr;
      lumaCount += 1;

      // Boundary between (x-1) and x has phase (x & 7)
      // On 8x8 macroblock boundaries, x % 8 == 0 is the exact inter-block seam!
      const diffL = Math.abs(yCurr - yPrev);
      const phase = x & 7;
      phaseSum[phase] += diffL;
      phaseCount[phase] += 1;

      // Alternating-sign micro-oscillation check (halftone / screentone detector)
      const d0 = yCurr - yPrev;
      const d1 = yNext - yCurr;
      const absD0 = Math.abs(d0);
      const absD1 = Math.abs(d1);
      if (absD0 > 0.035 && absD1 > 0.035) {
        oscSampleCount += 1;
        if (d0 * d1 < 0) {
          altSignCount += 1;
        }
      }

      // Edge-band mosquito/ringing check: look 2px away from a strong cel ink step
      if (x >= 3 && x < w - 3) {
        const yL2 = luma[rowOff + x - 2] * invScale;
        const yR2 = luma[rowOff + x + 2] * invScale;
        const stepNear = Math.max(Math.abs(yPrev - yL2), Math.abs(yR2 - yNext));
        const centerSpan = Math.abs(yCurr - 0.5 * (yPrev + yNext));
        // Strong edge nearby (> 0.22), but current pixel itself is in the flat/ringing band (< 0.10)
        if (stepNear > 0.22 && absD0 < 0.10 && absD1 < 0.10) {
          edgeBandCount += 1;
          if (centerSpan > 0.008 && centerSpan < 0.08) {
            mosquitoSum += centerSpan;
          }
        }
      }
    }
  }

  // 2. Vertical strided pass: sample every `strideX` columns across all y to preserve exact mod-8 phase
  for (let x = 1; x < w - 1; x += strideX) {
    for (let y = 1; y < h - 1; y += 1) {
      const yPrev = luma[(y - 1) * w + x] * invScale;
      const yCurr = luma[y * w + x] * invScale;
      const phase = y & 7;
      phaseSum[phase] += Math.abs(yCurr - yPrev);
      phaseCount[phase] += 1;
    }
  }

  for (let p = 0; p < 8; p += 1) {
    ePhase[p] = phaseCount[p] > 0 ? phaseSum[p] / phaseCount[p] : 0;
  }

  const eOdd = (ePhase[1] + ePhase[3] + ePhase[5] + ePhase[7]) * 0.25;
  const e26 = (ePhase[2] + ePhase[6]) * 0.5;
  const phaseFloor = Math.max(eOdd, e26);

  // Exact mod-8 & mod-4 phase differential
  const excess8 = Math.max(0, ePhase[0] - phaseFloor);
  const excess4 = Math.max(0, ePhase[4] - phaseFloor);

  // Halftone periodicity score: smooth ramp on alternating-sign density + elevated odd/26 floor
  const altDensity = lumaCount > 0 ? altSignCount / lumaCount : 0;
  const altRatio = oscSampleCount > 0 ? altSignCount / oscSampleCount : 0;
  const altDensityRamp = clamp((altDensity - 0.04) / 0.06, 0, 1);
  const altRatioRamp = clamp((altRatio - 0.55) / 0.2, 0, 1);
  const floorRamp = clamp((phaseFloor - 0.03) / 0.03, 0, 1);
  const lowExcessRamp = clamp((0.005 - excess8) / 0.004, 0, 1);
  const halftoneScore = clamp(
    altDensityRamp * altRatioRamp * 0.75 + floorRamp * lowExcessRamp * 0.5,
    0,
    1
  );

  // Aperiodic edge-band mosquito/ringing energy (gated off on periodic halftones)
  const rawMosquito = edgeBandCount > 0 ? mosquitoSum / edgeBandCount : 0;
  const aperiodicGuard = 1.0 - clamp(halftoneScore * 1.4, 0, 1);
  const mosquitoEnergy = rawMosquito * aperiodicGuard;

  // Normalize blockiness relative to local texture floor so high-detail clean BD stays low
  const blockSignal = excess8 * 1.0 + excess4 * 0.45;
  const relativeBlock = blockSignal / (phaseFloor + 0.012);

  // Combine mod-8 blockiness and aperiodic mosquito ringing into [0, 1] severity
  // Clean BD / halftones -> ~0.00..0.05 (< 0.08 early-out)
  // CRF-28 H.264 -> ~0.35..0.75
  const blockSeverity = clamp((blockSignal * 22.0 + relativeBlock * 0.55) * (1.0 - halftoneScore * 0.85), 0, 1);
  const mosquitoSeverity = clamp(mosquitoEnergy * 10.0, 0, 0.45);
  const rawSeverity = clamp(Math.max(blockSeverity, blockSeverity * 0.8 + mosquitoSeverity), 0, 1);
  const rawQp = 16.0 + rawSeverity * 26.0; // 16 (clean BD) .. 42 (heavy compression)
  const meanLuma = lumaCount > 0 ? lumaSum / lumaCount : 0;

  return {
    ePhase,
    eOdd,
    e26,
    excess8,
    excess4,
    mosquitoEnergy,
    halftoneScore,
    rawQp,
    rawSeverity,
    meanLuma,
  };
}

/**
 * Pure WebGL2 uniform-only QP conditioning helper (0 extra fragment texture taps).
 */
export function computeWebGL2QpUniforms(
  base: { sharpness: number; debandStrength: number; debandThreshold: number },
  severity: number
): WebGL2QpUniformTargets {
  const s = clamp(Number.isFinite(severity) ? severity : 0, 0, 1);
  if (s < QP_CLEAN_BD_EARLY_OUT_SEVERITY) {
    return {
      debandStrength: base.debandStrength,
      debandThreshold: base.debandThreshold,
      sharpEdgeFloor: 0.018,
      sharpness: base.sharpness,
    };
  }
  const active = clamp((s - QP_CLEAN_BD_EARLY_OUT_SEVERITY) / (1.0 - QP_CLEAN_BD_EARLY_OUT_SEVERITY), 0, 1);
  return {
    debandStrength: clamp(base.debandStrength + active * 0.24, 0, 0.92),
    debandThreshold: clamp(base.debandThreshold * (1.0 + active * 0.55), 0.004, 0.06),
    sharpEdgeFloor: 0.018 + active * 0.055,
    sharpness: base.sharpness * (1.0 - active * 0.26),
  };
}

export interface QpConditioner {
  updateFromLuma: (
    luma: Float32Array | Uint8Array | Uint8ClampedArray,
    width: number,
    height: number
  ) => QpConditioningState;
  updateFromVideo: (
    video: QpVideoSourceLike,
    options?: { allowSyncReadback?: boolean }
  ) => QpConditioningState;
  reset: () => void;
  getState: () => Readonly<QpConditioningState>;
}

/**
 * Creates a stateful Temporal EMA (`alpha = 0.22`) Halftone-Immune QP Conditioner
 * with instant reset on scene cuts (`|ΔY| > 0.12`) and ABR/quality switches (`|ΔQP| > 5.0`).
 */
export function createQpConditioner(opts?: {
  emaAlpha?: number;
  sceneCutThresh?: number;
  abrDeltaQpThresh?: number;
  sampleIntervalFrames?: number;
}): QpConditioner {
  const alpha = opts?.emaAlpha ?? QP_EMA_ALPHA;
  const sceneCutThresh = opts?.sceneCutThresh ?? QP_SCENE_CUT_LUMA_THRESH;
  const abrDeltaQpThresh = opts?.abrDeltaQpThresh ?? QP_ABR_SWITCH_DELTA_THRESH;
  const sampleInterval = Math.max(1, Math.floor(opts?.sampleIntervalFrames ?? 6));

  let initialized = false;
  let emaQp = 16.0;
  let emaSeverity = 0.0;
  let prevMeanLuma = -1;
  let frameCounter = 0;

  // Lazily allocated small native-pixel crop canvas (128×72 = 16×9 macroblocks) for zero-GPU-stall sampling
  let scratchCanvas: HTMLCanvasElement | null = null;
  let scratchCtx: CanvasRenderingContext2D | null = null;
  let scratchLuma: Uint8Array | null = null;

  const state: QpConditioningState = {
    qp: 16.0,
    severity: 0.0,
    deblockGain: 0.0,
    deringGain: 0.0,
    debandBoost: 0.0,
    debandThresholdScale: 1.0,
    sharpEdgeFloor: 0.018,
    sharpnessScale: 1.0,
    sceneCutReset: false,
    abrSwitchReset: false,
    lastEstimate: null,
  };

  const syncDerivedParams = () => {
    const s = clamp(emaSeverity, 0, 1);
    state.qp = emaQp;
    state.severity = s;
    if (s < QP_CLEAN_BD_EARLY_OUT_SEVERITY) {
      state.deblockGain = 0.0;
      state.deringGain = 0.0;
      state.debandBoost = 0.0;
      state.debandThresholdScale = 1.0;
      state.sharpEdgeFloor = 0.018;
      state.sharpnessScale = 1.0;
    } else {
      const active = clamp(
        (s - QP_CLEAN_BD_EARLY_OUT_SEVERITY) / (1.0 - QP_CLEAN_BD_EARLY_OUT_SEVERITY),
        0,
        1
      );
      // Smooth continuous ramp from 0 at severity === 0.08 (no step cliff)
      state.deblockGain = clamp(active * 0.44, 0, 0.45);
      state.deringGain = clamp(active * 0.44, 0, 0.45);
      state.debandBoost = active * 0.24;
      state.debandThresholdScale = 1.0 + active * 0.55;
      state.sharpEdgeFloor = 0.018 + active * 0.055;
      state.sharpnessScale = 1.0 - active * 0.26;
    }
  };

  const updateFromLuma = (
    luma: Float32Array | Uint8Array | Uint8ClampedArray,
    width: number,
    height: number
  ): QpConditioningState => {
    const est = estimateFrameQpFromLuma(luma, width, height);
    state.lastEstimate = est;

    const lumaDelta = prevMeanLuma >= 0 ? Math.abs(est.meanLuma - prevMeanLuma) : 0;
    const qpDelta = initialized ? Math.abs(est.rawQp - emaQp) : 0;
    const isSceneCut = initialized && lumaDelta > sceneCutThresh;
    const isAbrSwitch = initialized && qpDelta > abrDeltaQpThresh;

    state.sceneCutReset = isSceneCut;
    state.abrSwitchReset = isAbrSwitch;

    if (!initialized || isSceneCut || isAbrSwitch) {
      emaQp = est.rawQp;
      emaSeverity = est.rawSeverity;
      initialized = true;
    } else {
      emaQp = emaQp + alpha * (est.rawQp - emaQp);
      emaSeverity = emaSeverity + alpha * (est.rawSeverity - emaSeverity);
    }

    prevMeanLuma = est.meanLuma;
    syncDerivedParams();
    return { ...state };
  };

  const updateFromVideo = (
    video: QpVideoSourceLike,
    options?: { allowSyncReadback?: boolean }
  ): QpConditioningState => {
    // Guard synchronous Canvas2D readback behind explicit opt-in so hot render loops never stall the GPU
    if (!options?.allowSyncReadback) {
      return state;
    }
    frameCounter += 1;
    if (frameCounter > 1 && (frameCounter - 1) % sampleInterval !== 0) {
      state.sceneCutReset = false;
      state.abrSwitchReset = false;
      return { ...state };
    }
    if (
      video.readyState < 2 ||
      video.videoWidth < 32 ||
      video.videoHeight < 32 ||
      typeof document === "undefined" ||
      typeof document.createElement !== "function"
    ) {
      return { ...state };
    }
    try {
      // Sample a native-resolution 8px-aligned center crop (up to 128×72) so 8×8 macroblock
      // phase alignment (x % 8 == 0, y % 8 == 0) is preserved 1:1 with zero rescaling distortion!
      const cropW = Math.min(128, Math.floor(video.videoWidth / 8) * 8);
      const cropH = Math.min(72, Math.floor(video.videoHeight / 8) * 8);
      if (cropW < 16 || cropH < 16) return { ...state };

      const sx = Math.floor((video.videoWidth - cropW) / 16) * 8;
      const sy = Math.floor((video.videoHeight - cropH) / 16) * 8;

      if (!scratchCanvas) {
        scratchCanvas = document.createElement("canvas");
      }
      if (scratchCanvas.width !== cropW || scratchCanvas.height !== cropH) {
        scratchCanvas.width = cropW;
        scratchCanvas.height = cropH;
        scratchCtx = scratchCanvas.getContext("2d", { willReadFrequently: true });
        scratchLuma = new Uint8Array(cropW * cropH);
      }
      if (!scratchCtx || !scratchLuma) return { ...state };

      scratchCtx.drawImage(
        video as unknown as CanvasImageSource,
        sx,
        sy,
        cropW,
        cropH,
        0,
        0,
        cropW,
        cropH
      );
      const rgba = scratchCtx.getImageData(0, 0, cropW, cropH).data;
      const len = cropW * cropH;
      for (let i = 0; i < len; i += 1) {
        const p = i * 4;
        scratchLuma[i] = Math.round(0.2126 * rgba[p] + 0.7152 * rgba[p + 1] + 0.0722 * rgba[p + 2]);
      }
      return updateFromLuma(scratchLuma, cropW, cropH);
    } catch {
      // Cross-origin tainted video or headless mock: fail silently without breaking playback
      return { ...state };
    }
  };

  const reset = (): void => {
    initialized = false;
    emaQp = 16.0;
    emaSeverity = 0.0;
    prevMeanLuma = -1;
    frameCounter = 0;
    state.sceneCutReset = false;
    state.abrSwitchReset = false;
    state.lastEstimate = null;
    syncDerivedParams();
  };

  const getState = (): Readonly<QpConditioningState> => state;

  return {
    updateFromLuma,
    updateFromVideo,
    reset,
    getState,
  };
}
