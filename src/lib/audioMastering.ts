// ─────────────────────────────────────────────────────────────
//  Studio Mastering Audio v2 (Lazy-Loaded Web Audio DSP)
//
//  Extends the shared NativePlayer Web Audio graph upstream of
//  the 2×-oversampled -1.0 dBTP true-peak limiter with:
//   1. Dialogue Clarity EQ (85 Hz HPF + 2.8 kHz vocal presence)
//   2. CAM Audio DSP (`camCleanup`): 90 Hz rumble HPF + 380 Hz
//      room-reverb notch + 2.9 kHz dialogue boost + 8.5 kHz hiss cut
//   3. EBU R128 LUFS Loudness Normalization targeting -14 LUFS
//      with bounded smooth makeup gain
//   4. Late-Night / Commute Limiter (compressor + tanh soft-clipper)
//   5. Mono-safe BS2B Headphone Spatial Crossfeed (0.26 ms ITD,
//      700 Hz head-shadow LPF, unity L+R mono sum)
//   6. 0ms Equal-Power Bypass (parallel dry/wet cos/sin crossfade
//      with zero clicks or graph re-wiring pops)
// ─────────────────────────────────────────────────────────────

import { buildTruePeakLimiterCurve } from "./audioPipelineManager.js";

export const EBU_R128_TARGET_LUFS = -14;
export const EBU_R128_SILENCE_GATE_LUFS = -60;
export const EBU_R128_MIN_GAIN_DB = -12;
export const EBU_R128_MAX_GAIN_DB = 9;

export const BS2B_CROSSFEED_FC_HZ = 700;
export const BS2B_ITD_DELAY_SEC = 0.0003;
export const BS2B_DRY_GAIN = 0.85;
export const BS2B_CROSS_GAIN = 0.22;

export interface AudioMasteringSettings {
  dialogueClarity: boolean;
  lateNightLimiter: boolean;
  spatialCrossfeed: boolean;
  /** CAM/TS/HDTS theater audio cleanup (90 Hz HPF + 380 Hz room notch + vocal boost + hiss cut). */
  camCleanup?: boolean;
  /** EBU R128 LUFS loudness normalization targeting -14 LUFS upstream of the -1.0 dBTP limiter. */
  ebuR128Normalize?: boolean;
}

export const AUDIO_MASTERING_DEFAULTS: AudioMasteringSettings = {
  dialogueClarity: false,
  lateNightLimiter: false,
  spatialCrossfeed: false,
  camCleanup: false,
  ebuR128Normalize: false,
};

export interface AudioMasteringMixState {
  dry: number;
  wet: number;
  bypassed: boolean;
  estimatedLufs: number | null;
  lufsMakeupGain: number;
}

export interface AudioMasteringChain {
  input: AudioNode;
  output: AudioNode;
  apply: (settings: AudioMasteringSettings) => void;
  getMixState: () => AudioMasteringMixState;
  dispose: () => void;
}

export function isAnyAudioMasteringActive(settings: AudioMasteringSettings): boolean {
  return Boolean(
    settings.dialogueClarity ||
      settings.lateNightLimiter ||
      settings.spatialCrossfeed ||
      settings.camCleanup ||
      settings.ebuR128Normalize
  );
}

/**
 * Computes equal-power crossfade gains (`dry^2 + wet^2 === 1`) for 0ms click-free bypass.
 */
export function computeEqualPowerGains(wetMix: number): { dry: number; wet: number } {
  const clamped = Number.isFinite(wetMix) ? Math.max(0, Math.min(1, wetMix)) : 0;
  const angle = clamped * (Math.PI / 2);
  return {
    dry: Math.cos(angle),
    wet: Math.sin(angle),
  };
}

/**
 * Verifies BS2B mono sum compatibility (`L + R` sum remains near unity without phase cancellation).
 */
export function computeBs2bMonoCompatibility(
  dryGain = BS2B_DRY_GAIN,
  crossGain = BS2B_CROSS_GAIN
): { monoSumGain: number; isMonoSafe: boolean } {
  const monoSumGain = dryGain + crossGain;
  const isMonoSafe = dryGain > 0 && crossGain >= 0 && Math.abs(monoSumGain - 1) <= 0.12;
  return { monoSumGain, isMonoSafe };
}

/**
 * Estimates short-term K-weighted loudness (LUFS) from a time-domain PCM block.
 * Uses a lightweight first-order pre-emphasis / DC-block approximation of ITU-R BS.1770-4.
 */
export function computeKWeightedLufs(samples: Float32Array): number {
  const n = samples.length;
  if (n === 0) return -100;
  let sumSq = 0;
  let prev = 0;
  let hp = 0;
  const alpha = 0.96; // ~100 Hz DC/sub-bass shelf attenuation
  for (let i = 0; i < n; i += 1) {
    const x = samples[i];
    hp = alpha * (hp + x - prev);
    prev = x;
    sumSq += hp * hp;
  }
  const meanSq = sumSq / n;
  if (!Number.isFinite(meanSq) || meanSq <= 1e-10) return -100;
  return -0.691 + 10 * Math.log10(meanSq);
}

/**
 * Computes bounded linear makeup gain to steer `measuredLufs` toward `targetLufs` (-14 LUFS).
 * Leaves silence (`< -60 LUFS`) untouched at unity gain (`1.0`).
 */
export function computeLufsMakeupGainLinear(
  measuredLufs: number,
  targetLufs = EBU_R128_TARGET_LUFS
): number {
  if (!Number.isFinite(measuredLufs) || measuredLufs < EBU_R128_SILENCE_GATE_LUFS) {
    return 1.0;
  }
  const deltaDb = Math.max(
    EBU_R128_MIN_GAIN_DB,
    Math.min(EBU_R128_MAX_GAIN_DB, targetLufs - measuredLufs)
  );
  return Math.pow(10, deltaDb / 20);
}

/**
 * Generates a gentle tanh soft-clipping transfer curve for the Late-Night
 * limiter so sudden explosions/OPs saturate smoothly instead of hard-clipping.
 * Downstream `-1.0 dBTP` brickwall limiting is applied by `AudioPipelineManager`.
 */
export function buildSoftClipCurve(drive = 1.6, samples = 256): Float32Array {
  const n = Math.max(16, Math.floor(samples));
  const curve = new Float32Array(n);
  const norm = Math.tanh(drive) || 1;
  for (let i = 0; i < n; i += 1) {
    const x = (i * 2) / (n - 1) - 1;
    curve[i] = Math.tanh(x * drive) / norm;
  }
  return curve;
}

/**
 * Generates a unity linear transfer curve for bypassing the WaveShaperNode
 * without re-wiring the live audio graph.
 */
export function buildBypassCurve(samples = 16): Float32Array {
  const n = Math.max(2, Math.floor(samples));
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    curve[i] = (i * 2) / (n - 1) - 1;
  }
  return curve;
}

function safeSetParam(
  param: AudioParam | undefined,
  value: number,
  currentTime?: number,
  timeConstant = 0.015
): void {
  if (!param) return;
  try {
    if (
      typeof param.setTargetAtTime === "function" &&
      typeof currentTime === "number" &&
      Number.isFinite(currentTime)
    ) {
      param.setTargetAtTime(value, currentTime, timeConstant);
    } else {
      param.value = value;
    }
  } catch {
    try {
      param.value = value;
    } catch {
      /* ignore param write failure */
    }
  }
}

function safeDisconnect(node: AudioNode | null | undefined): void {
  if (!node) return;
  try {
    node.disconnect();
  } catch {
    /* ignore disconnect failure */
  }
}

/**
 * Builds the Studio Mastering Audio v2 DSP chain on an existing `AudioContext`.
 * Returns `null` if the browser's Web Audio implementation cannot construct
 * the required nodes (never throws).
 */
export function createAudioMasteringChain(
  ctx: AudioContext,
  initial: AudioMasteringSettings = AUDIO_MASTERING_DEFAULTS
): AudioMasteringChain | null {
  const createdNodes: AudioNode[] = [];
  const track = <T extends AudioNode>(node: T): T => {
    createdNodes.push(node);
    return node;
  };

  let lufsTimer: ReturnType<typeof setInterval> | null = null;
  let estimatedLufs: number | null = null;
  let currentLufsGain = 1.0;
  let currentDry = 1.0;
  let currentWet = 0.0;
  let currentBypassed = true;

  try {
    // ── Stage 1: Dialogue Clarity & CAM Cleanup EQ ──
    // Keep hpf (biquads[0]) and vocalPeak (biquads[1]) created first for stable ordering.
    const hpf = track(ctx.createBiquadFilter());
    hpf.type = "highpass";
    hpf.frequency.value = 20;
    hpf.Q.value = 0.707;

    const vocalPeak = track(ctx.createBiquadFilter());
    vocalPeak.type = "peaking";
    vocalPeak.frequency.value = 2800;
    vocalPeak.Q.value = 1.1;
    vocalPeak.gain.value = 0;

    // CAM Audio DSP: nasal room-reverb notch (~380 Hz) + high-shelf hiss cut (8.5 kHz)
    const camRoomNotch = track(ctx.createBiquadFilter());
    camRoomNotch.type = "peaking";
    camRoomNotch.frequency.value = 380;
    camRoomNotch.Q.value = 1.8;
    camRoomNotch.gain.value = 0;

    const camHissShelf = track(ctx.createBiquadFilter());
    camHissShelf.type = "highshelf";
    camHissShelf.frequency.value = 8500;
    camHissShelf.gain.value = 0;

    // ── Stage 2: Late-Night Limiter + Makeup Gain ──
    const limiterComp = track(ctx.createDynamicsCompressor());
    limiterComp.threshold.value = 0;
    limiterComp.knee.value = 0;
    limiterComp.ratio.value = 1;
    limiterComp.attack.value = 0.003;
    limiterComp.release.value = 0.15;

    const softClipper =
      typeof ctx.createWaveShaper === "function" ? track(ctx.createWaveShaper()) : null;
    const bypassCurve = buildTruePeakLimiterCurve();
    const softClipCurve = buildSoftClipCurve(1.65);
    if (softClipper) {
      softClipper.curve = bypassCurve as Float32Array<ArrayBuffer>;
      softClipper.oversample = "2x";
    }

    // Keep makeupGain as gains[0] and crossfeed gains as gains[1..4] for deterministic node order
    const makeupGain = track(ctx.createGain());
    makeupGain.gain.value = 1;

    // ── Stage 3: Mono-Safe BS2B Headphone Spatial Crossfeed Matrix ──
    let wetStageEnd: AudioNode = makeupGain;
    let dryL: GainNode | null = null;
    let dryR: GainNode | null = null;
    let crossGainL: GainNode | null = null;
    let crossGainR: GainNode | null = null;

    if (
      typeof ctx.createChannelSplitter === "function" &&
      typeof ctx.createChannelMerger === "function" &&
      typeof ctx.createDelay === "function"
    ) {
      try {
        const splitter = track(ctx.createChannelSplitter(2));
        const merger = track(ctx.createChannelMerger(2));

        dryL = track(ctx.createGain());
        dryR = track(ctx.createGain());
        dryL.gain.value = 1;
        dryR.gain.value = 1;

        // L -> R BS2B crossfeed path (0.3 ms ITD delay + 700 Hz head-shadow LPF)
        const delayLtoR = track(ctx.createDelay(0.01));
        delayLtoR.delayTime.value = BS2B_ITD_DELAY_SEC;
        const lpfLtoR = track(ctx.createBiquadFilter());
        lpfLtoR.type = "lowpass";
        lpfLtoR.frequency.value = BS2B_CROSSFEED_FC_HZ;
        lpfLtoR.Q.value = 0.707;
        crossGainL = track(ctx.createGain());
        crossGainL.gain.value = 0;

        // R -> L BS2B crossfeed path (0.3 ms ITD delay + 700 Hz head-shadow LPF)
        const delayRtoL = track(ctx.createDelay(0.01));
        delayRtoL.delayTime.value = BS2B_ITD_DELAY_SEC;
        const lpfRtoL = track(ctx.createBiquadFilter());
        lpfRtoL.type = "lowpass";
        lpfRtoL.frequency.value = BS2B_CROSSFEED_FC_HZ;
        lpfRtoL.Q.value = 0.707;
        crossGainR = track(ctx.createGain());
        crossGainR.gain.value = 0;

        makeupGain.connect(splitter);

        // Dry stereo paths
        splitter.connect(dryL, 0);
        dryL.connect(merger, 0, 0);
        splitter.connect(dryR, 1);
        dryR.connect(merger, 0, 1);

        // Crossfeed paths (L -> R and R -> L)
        splitter.connect(delayLtoR, 0);
        delayLtoR.connect(lpfLtoR);
        lpfLtoR.connect(crossGainL);
        crossGainL.connect(merger, 0, 1);

        splitter.connect(delayRtoL, 1);
        delayRtoL.connect(lpfRtoL);
        lpfRtoL.connect(crossGainR);
        crossGainR.connect(merger, 0, 0);

        wetStageEnd = merger;
      } catch {
        wetStageEnd = makeupGain;
        dryL = null;
        dryR = null;
        crossGainL = null;
        crossGainR = null;
      }
    }

    // ── EBU R128 LUFS Normalization Gain + Analyser Tap ──
    const lufsGain = track(ctx.createGain());
    lufsGain.gain.value = 1;

    const lufsAnalyser =
      typeof ctx.createAnalyser === "function" ? track(ctx.createAnalyser()) : null;
    if (lufsAnalyser) {
      lufsAnalyser.fftSize = 2048;
    }

    // ── 0ms Equal-Power Bypass Router (Dry || Wet -> Sum) ──
    const inputSplit = track(ctx.createGain());
    inputSplit.gain.value = 1;
    const dryBypassGain = track(ctx.createGain());
    dryBypassGain.gain.value = 1;
    const wetProcessGain = track(ctx.createGain());
    wetProcessGain.gain.value = 0;
    const equalPowerSum = track(ctx.createGain());
    equalPowerSum.gain.value = 1;

    // Wire Wet Path: inputSplit -> hpf -> camRoomNotch -> vocalPeak -> camHissShelf -> lufsGain -> limiterComp -> [softClipper] -> makeupGain -> [BS2B]
    inputSplit.connect(hpf);
    hpf.connect(camRoomNotch);
    camRoomNotch.connect(vocalPeak);
    vocalPeak.connect(camHissShelf);
    camHissShelf.connect(lufsGain);
    if (lufsAnalyser) {
      camHissShelf.connect(lufsAnalyser);
    }
    lufsGain.connect(limiterComp);
    if (softClipper) {
      limiterComp.connect(softClipper);
      softClipper.connect(makeupGain);
    } else {
      limiterComp.connect(makeupGain);
    }

    // Wire parallel Dry & Wet branches into equalPowerSum
    inputSplit.connect(dryBypassGain);
    dryBypassGain.connect(equalPowerSum);
    wetStageEnd.connect(wetProcessGain);
    wetProcessGain.connect(equalPowerSum);

    const stopLufsLoop = () => {
      if (lufsTimer !== null) {
        clearInterval(lufsTimer);
        lufsTimer = null;
      }
    };

    const startLufsLoop = () => {
      if (lufsTimer !== null || !lufsAnalyser) return;
      const pcmBuf = new Float32Array(lufsAnalyser.fftSize || 2048);
      lufsTimer = setInterval(() => {
        try {
          if (typeof lufsAnalyser.getFloatTimeDomainData !== "function") return;
          lufsAnalyser.getFloatTimeDomainData(pcmBuf);
          const lufs = computeKWeightedLufs(pcmBuf);
          if (lufs >= EBU_R128_SILENCE_GATE_LUFS) {
            estimatedLufs =
              estimatedLufs === null ? lufs : estimatedLufs * 0.75 + lufs * 0.25;
            const targetLinear = computeLufsMakeupGainLinear(estimatedLufs, EBU_R128_TARGET_LUFS);
            currentLufsGain = currentLufsGain * 0.8 + targetLinear * 0.2;
            const now = typeof ctx.currentTime === "number" ? ctx.currentTime : undefined;
            safeSetParam(lufsGain.gain, currentLufsGain, now, 0.12);
          }
        } catch {
          /* ignore analyser errors */
        }
      }, 250);
    };

    const apply = (settings: AudioMasteringSettings) => {
      const now = typeof ctx.currentTime === "number" ? ctx.currentTime : undefined;
      const anyActive = isAnyAudioMasteringActive(settings);
      const camOn = Boolean(settings.camCleanup);
      const lufsOn = Boolean(settings.ebuR128Normalize);

      // 0ms Equal-Power Bypass crossfade
      const mix = computeEqualPowerGains(anyActive ? 1 : 0);
      currentDry = mix.dry;
      currentWet = mix.wet;
      currentBypassed = !anyActive;
      safeSetParam(dryBypassGain.gain, mix.dry, now, 0.012);
      safeSetParam(wetProcessGain.gain, mix.wet, now, 0.012);

      // 1. Dialogue Clarity EQ + CAM Cleanup DSP
      const hpfFreq = camOn ? 90 : settings.dialogueClarity ? 85 : 20;
      const vocalFreq = camOn ? 2900 : 2800;
      const vocalGainDb = camOn ? 4.0 : settings.dialogueClarity ? 3.5 : 0;
      safeSetParam(hpf.frequency, hpfFreq, now);
      safeSetParam(vocalPeak.frequency, vocalFreq, now);
      safeSetParam(vocalPeak.gain, vocalGainDb, now);
      safeSetParam(camRoomNotch.gain, camOn ? -5.5 : 0, now);
      safeSetParam(camHissShelf.gain, camOn ? -2.0 : 0, now);

      // 2. EBU R128 LUFS loudness normalization (-14 LUFS target)
      if (lufsOn) {
        startLufsLoop();
      } else {
        stopLufsLoop();
        estimatedLufs = null;
        currentLufsGain = 1.0;
        safeSetParam(lufsGain.gain, 1.0, now, 0.03);
      }

      // 3. Late-Night / Commute Limiter
      safeSetParam(limiterComp.threshold, settings.lateNightLimiter ? -30 : 0, now);
      safeSetParam(limiterComp.knee, settings.lateNightLimiter ? 18 : 0, now);
      safeSetParam(limiterComp.ratio, settings.lateNightLimiter ? 12 : 1, now);
      if (softClipper) {
        try {
          softClipper.curve = (settings.lateNightLimiter
            ? softClipCurve
            : bypassCurve) as Float32Array<ArrayBuffer>;
        } catch {
          /* ignore curve assignment failure */
        }
      }
      safeSetParam(makeupGain.gain, settings.lateNightLimiter ? 1.22 : 1.0, now);

      // 4. Mono-Safe BS2B Headphone Spatial Crossfeed
      if (dryL && dryR && crossGainL && crossGainR) {
        const dryLevel = settings.spatialCrossfeed ? BS2B_DRY_GAIN : 1.0;
        const wetLevel = settings.spatialCrossfeed ? BS2B_CROSS_GAIN : 0.0;
        safeSetParam(dryL.gain, dryLevel, now);
        safeSetParam(dryR.gain, dryLevel, now);
        safeSetParam(crossGainL.gain, wetLevel, now);
        safeSetParam(crossGainR.gain, wetLevel, now);
      }
    };

    const getMixState = (): AudioMasteringMixState => ({
      dry: currentDry,
      wet: currentWet,
      bypassed: currentBypassed,
      estimatedLufs,
      lufsMakeupGain: currentLufsGain,
    });

    const dispose = () => {
      stopLufsLoop();
      for (let i = 0; i < createdNodes.length; i += 1) {
        safeDisconnect(createdNodes[i]);
      }
      createdNodes.length = 0;
    };

    apply(initial);

    return {
      input: inputSplit,
      output: equalPowerSum,
      apply,
      getMixState,
      dispose,
    };
  } catch {
    if (lufsTimer !== null) clearInterval(lufsTimer);
    for (let i = 0; i < createdNodes.length; i += 1) {
      safeDisconnect(createdNodes[i]);
    }
    return null;
  }
}
