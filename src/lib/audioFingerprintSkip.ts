// ─────────────────────────────────────────────────────────────
//  Zero-Server Client-Side Audio-Fingerprint OP/ED Detector
//
//  Detects Opening (OP) and Ending (ED) windows completely on the
//  client when AniSkip has no timestamps yet (e.g. newly aired
//  simulcasts). Combines:
//    1. Pure TypedArray Web Audio DSP (8-band log spectral energy,
//       spectral flux, RMS energy envelope, 32-bit sub-band delta
//       fingerprints in Float32Array / Uint8Array / Uint32Array).
//    2. Single-episode heuristic detection using silence boundaries,
//       energy-envelope shifts, optional video scene-cut hints, and
//       standard ~85–95s anime OP/ED duration & position priors.
//    3. Cross-episode fingerprint similarity matching (Hamming
//       distance + energy correlation) with bounded local storage
//       so Episode 2+ recognizes recurring OP/ED themes instantly.
//
//  Chrome 64+ / Safari 13+ safe:
//    - Uses getAudioContextConstructor() from src/lib/browserCompat.ts
//    - Gracefully no-ops when Web Audio is unavailable or CORS-tainted.
// ─────────────────────────────────────────────────────────────

import { getAudioContextConstructor } from "@/lib/browserCompat";
import { audioPipelineManager } from "@/lib/audioPipelineManager";
import { skipMarkerDefaultLabel, type SkipMarker } from "@/lib/nativeSource";

export const FINGERPRINT_NUM_BANDS = 8;
export const DEFAULT_FRAME_RATE_HZ = 2; // 0.5s per frame (~2880 frames per 24-min ep)
export const DEFAULT_FFT_SIZE = 1024;
export const DEFAULT_OP_ED_TARGET_SEC = 90;
export const DEFAULT_OP_ED_MIN_SEC = 75;
export const DEFAULT_OP_ED_MAX_SEC = 105;

const DEFAULT_STORE_STORAGE_KEY = "zenkai-audio-fp-store-v1";
const DEFAULT_STORE_MAX_SERIES = 12;
const DEFAULT_MAX_COLLECTOR_FRAMES = 7200; // 1 hour at 2 Hz
const CORS_SILENCE_FRAME_LIMIT = 12;

export type DetectedWindowType = "op" | "ed";
export type DetectionMethod = "cross-episode" | "heuristic" | "hybrid";

export interface AudioFingerprint {
  /** Frame sampling rate in Hz (e.g. 2 = 0.5s per frame). */
  frameRateHz: number;
  /** Total analyzed duration in seconds. */
  durationSec: number;
  /** RMS energy envelope (0..1) per frame. */
  energies: Float32Array;
  /** Positive spectral flux (onset/transition strength) per frame. */
  flux: Float32Array;
  /** Compact 32-bit spectral-delta fingerprint hashes per frame. */
  hashes: Uint32Array;
}

export interface SerializedAudioFingerprint {
  v: 1;
  frameRateHz: number;
  durationSec: number;
  energies: string;
  flux: string;
  hashes: string;
}

export interface AudioBoundary {
  timeSec: number;
  frameIndex: number;
  kind: "silence" | "transition" | "scene-cut";
  strength: number;
}

export interface DetectedSkipWindow {
  type: DetectedWindowType;
  start: number;
  end: number;
  confidence: number;
  method: DetectionMethod;
  label: string;
}

export interface ExtractPcmOptions {
  /** Frames per second to sample. Default `2` (0.5s hop). */
  frameRateHz?: number;
  /** Power-of-2 FFT window size. Default `1024`. */
  fftSize?: number;
}

export interface HeuristicDetectOptions {
  /** Minimum OP/ED duration in seconds. Default `75`. */
  minWindowSec?: number;
  /** Maximum OP/ED duration in seconds. Default `105`. */
  maxWindowSec?: number;
  /** Target OP/ED duration in seconds. Default `90`. */
  targetWindowSec?: number;
  /** Latest timestamp (seconds) where an OP can start. Default `360`. */
  maxOpStartSec?: number;
  /** Earliest offset from episode end (seconds) where an ED can start. Default `300`. */
  maxEdFromEndSec?: number;
  /** Minimum confidence (0..1) required to emit a detected window. Default `0.45`. */
  minConfidence?: number;
  /** Optional external video scene-cut timestamps in seconds to boost boundary accuracy. */
  sceneCutsSec?: readonly number[];
  /** Energy threshold below which a frame is considered silent/quiet. Default `0.06`. */
  silenceThreshold?: number;
}

export interface CrossEpisodeMatchOptions {
  /** Window type being searched (`"op"` or `"ed"`). */
  type: DetectedWindowType;
  /** Search start bound in seconds within `currentFp`. */
  searchStartSec?: number;
  /** Search end bound in seconds within `currentFp`. */
  searchEndSec?: number;
  /** Minimum combined similarity (0..1) to accept a match. Default `0.68`. */
  minSimilarity?: number;
  /** Step size in frames when sliding the reference window. Default `1`. */
  stepFrames?: number;
  /** Optional scene-cut hints for snapping matched boundaries. */
  sceneCutsSec?: readonly number[];
}

export interface StoredSeriesReference {
  seriesKey: string;
  updatedAt: number;
  op?: SerializedAudioFingerprint;
  ed?: SerializedAudioFingerprint;
}

// ── Pure TypedArray DSP Primitives ──

/** Computes normalized RMS energy (0..1) of a PCM audio frame. */
export function computeRmsEnergy(samples: Float32Array): number {
  const len = samples.length;
  if (len === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < len; i += 1) {
    const s = samples[i];
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / len);
  return Number.isFinite(rms) ? Math.min(1, rms) : 0;
}

/**
 * Computes single-sided FFT magnitudes from a time-domain PCM frame using an
 * in-place radix-2 Cooley-Tukey FFT with a Hann window. Pure TypedArray, zero deps.
 */
export function computeRadix2Magnitudes(samples: Float32Array, fftSize = DEFAULT_FFT_SIZE): Float32Array {
  let n = 1;
  const target = Math.max(32, Math.floor(fftSize));
  while (n < target) n <<= 1;

  const real = new Float32Array(n);
  const imag = new Float32Array(n);
  const copyLen = Math.min(n, samples.length);
  const denom = copyLen > 1 ? copyLen - 1 : 1;

  // Apply Hann window
  for (let i = 0; i < copyLen; i += 1) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / denom));
    real[i] = samples[i] * w;
  }

  // Bit-reversal permutation
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    while (j & bit) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      const tr = real[i];
      real[i] = real[j];
      real[j] = tr;
    }
  }

  // Iterative Cooley-Tukey butterfly stages
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const angleStep = (-2 * Math.PI) / size;
    const wRealStep = Math.cos(angleStep);
    const wImagStep = Math.sin(angleStep);

    for (let start = 0; start < n; start += size) {
      let wReal = 1;
      let wImag = 0;
      for (let k = 0; k < half; k += 1) {
        const evenIdx = start + k;
        const oddIdx = evenIdx + half;
        const tReal = wReal * real[oddIdx] - wImag * imag[oddIdx];
        const tImag = wReal * imag[oddIdx] + wImag * real[oddIdx];

        real[oddIdx] = real[evenIdx] - tReal;
        imag[oddIdx] = imag[evenIdx] - tImag;
        real[evenIdx] += tReal;
        imag[evenIdx] += tImag;

        const nextWReal = wReal * wRealStep - wImag * wImagStep;
        wImag = wReal * wImagStep + wImag * wRealStep;
        wReal = nextWReal;
      }
    }
  }

  const bins = n >> 1;
  const magnitudes = new Float32Array(bins);
  const scale = 2 / n;
  for (let i = 0; i < bins; i += 1) {
    magnitudes[i] = Math.sqrt(real[i] * real[i] + imag[i] * imag[i]) * scale;
  }
  return magnitudes;
}

/**
 * Aggregates an FFT magnitude spectrum (`Uint8Array` from AnalyserNode or
 * `Float32Array` from `computeRadix2Magnitudes`) into `numBands` (default 8)
 * logarithmically spaced sub-band energies covering ~60 Hz – ~8 kHz.
 */
export function computeBandEnergies(
  spectrum: Uint8Array | Float32Array,
  sampleRate = 44_100,
  numBands = FINGERPRINT_NUM_BANDS
): Float32Array {
  const bands = new Float32Array(numBands);
  const binCount = spectrum.length;
  if (binCount === 0 || numBands <= 0) return bands;

  const isUint8 = spectrum instanceof Uint8Array;
  const nyquist = sampleRate > 0 ? sampleRate / 2 : 22_050;
  const minFreq = 60;
  const maxFreq = Math.min(8000, nyquist * 0.9);
  const logMin = Math.log(minFreq);
  const logSpan = Math.log(Math.max(minFreq + 1, maxFreq)) - logMin;

  for (let b = 0; b < numBands; b += 1) {
    const fLow = Math.exp(logMin + (logSpan * b) / numBands);
    const fHigh = Math.exp(logMin + (logSpan * (b + 1)) / numBands);
    const binStart = Math.max(0, Math.min(binCount - 1, Math.floor((fLow / nyquist) * binCount)));
    const binEnd = Math.max(
      binStart + 1,
      Math.min(binCount, Math.ceil((fHigh / nyquist) * binCount))
    );

    let sum = 0;
    for (let i = binStart; i < binEnd; i += 1) {
      const val = isUint8 ? spectrum[i] / 255 : spectrum[i];
      sum += val;
    }
    bands[b] = sum / (binEnd - binStart);
  }

  return bands;
}

/** Computes positive half-wave rectified spectral flux between consecutive frames. */
export function computeSpectralFlux(
  currentBands: Float32Array,
  previousBands: Float32Array | null
): number {
  if (!previousBands || previousBands.length !== currentBands.length) return 0;
  let flux = 0;
  for (let i = 0; i < currentBands.length; i += 1) {
    const diff = currentBands[i] - previousBands[i];
    if (diff > 0) flux += diff;
  }
  return flux / Math.max(1, currentBands.length);
}

/**
 * Computes a compact 32-bit unsigned spectral-delta fingerprint hash from
 * 8-band spectral energies (inspired by Haitsma-Kalker sub-band sign bits):
 *  - Bits 0..6:   sign of intra-frame adjacent band differences `E(t, b) > E(t, b+1)`
 *  - Bits 7..14:  sign of inter-frame temporal deltas `E(t, b) > E(t-1, b)`
 *  - Bits 15..21: sign of 2D energy-delta `(E(t,b)-E(t,b+1)) > (E(t-1,b)-E(t-1,b+1))`
 *  - Bits 22..29: band above frame mean `E(t, b) > mean(E(t))`
 *  - Bits 30..31: coarse dominant band quadrant (2 bits)
 */
export function computeSpectralHash(
  currentBands: Float32Array,
  previousBands: Float32Array | null
): number {
  const len = Math.min(8, currentBands.length);
  if (len === 0) return 0;

  let hash = 0;
  let mean = 0;
  let peakIdx = 0;
  let peakVal = -1;

  for (let b = 0; b < len; b += 1) {
    const v = currentBands[b];
    mean += v;
    if (v > peakVal) {
      peakVal = v;
      peakIdx = b;
    }
  }
  mean /= len;

  // Bits 0..6: intra-frame adjacent band comparison
  for (let b = 0; b < len - 1; b += 1) {
    if (currentBands[b] > currentBands[b + 1]) {
      hash |= 1 << b;
    }
  }

  // Bits 7..14: inter-frame temporal delta
  if (previousBands && previousBands.length >= len) {
    for (let b = 0; b < len; b += 1) {
      if (currentBands[b] > previousBands[b]) {
        hash |= 1 << (7 + b);
      }
    }

    // Bits 15..21: 2D spectro-temporal difference
    for (let b = 0; b < len - 1; b += 1) {
      const curDiff = currentBands[b] - currentBands[b + 1];
      const prevDiff = previousBands[b] - previousBands[b + 1];
      if (curDiff > prevDiff) {
        hash |= 1 << (15 + b);
      }
    }
  }

  // Bits 22..29: band above frame mean
  for (let b = 0; b < len; b += 1) {
    if (currentBands[b] > mean) {
      hash |= 1 << (22 + b);
    }
  }

  // Bits 30..31: dominant spectral quadrant (0..3)
  const quadrant = Math.min(3, Math.floor((peakIdx * 4) / len));
  hash |= (quadrant & 0x3) << 30;

  return hash >>> 0;
}

/** Fast 32-bit Hamming distance (bitwise SWAR popcount). */
export function hammingDistance32(a: number, b: number): number {
  let x = (a ^ b) >>> 0;
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/**
 * Extracts an `AudioFingerprint` directly from a mono PCM `Float32Array`.
 * Useful for offline buffer decoding (`AudioContext.decodeAudioData`) and
 * deterministic unit testing.
 */
export function extractFingerprintFromPcm(
  pcm: Float32Array,
  sampleRate: number,
  options: ExtractPcmOptions = {}
): AudioFingerprint {
  const frameRateHz = Math.max(0.5, options.frameRateHz ?? DEFAULT_FRAME_RATE_HZ);
  const fftSize = Math.max(64, options.fftSize ?? DEFAULT_FFT_SIZE);

  if (pcm.length === 0 || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    return {
      frameRateHz,
      durationSec: 0,
      energies: new Float32Array(0),
      flux: new Float32Array(0),
      hashes: new Uint32Array(0),
    };
  }

  const hopSamples = Math.max(1, Math.round(sampleRate / frameRateHz));
  const frameCount = Math.max(1, Math.floor(pcm.length / hopSamples));
  const energies = new Float32Array(frameCount);
  const flux = new Float32Array(frameCount);
  const hashes = new Uint32Array(frameCount);

  let prevBands: Float32Array | null = null;
  const windowBuf = new Float32Array(fftSize);

  for (let f = 0; f < frameCount; f += 1) {
    const start = f * hopSamples;
    const available = Math.min(fftSize, pcm.length - start);
    windowBuf.fill(0);
    for (let i = 0; i < available; i += 1) {
      windowBuf[i] = pcm[start + i];
    }

    energies[f] = computeRmsEnergy(windowBuf.subarray(0, available));
    const spectrum = computeRadix2Magnitudes(windowBuf, fftSize);
    const bands = computeBandEnergies(spectrum, sampleRate, FINGERPRINT_NUM_BANDS);
    flux[f] = computeSpectralFlux(bands, prevBands);
    hashes[f] = computeSpectralHash(bands, prevBands);
    prevBands = bands;
  }

  return {
    frameRateHz,
    durationSec: pcm.length / sampleRate,
    energies,
    flux,
    hashes,
  };
}

/** Extracts a sliced sub-fingerprint covering `[startSec, endSec]` (e.g. an OP/ED clip). */
export function sliceFingerprint(
  fp: AudioFingerprint,
  startSec: number,
  endSec: number
): AudioFingerprint {
  const startIdx = Math.max(0, Math.floor(startSec * fp.frameRateHz));
  const endIdx = Math.min(fp.hashes.length, Math.ceil(endSec * fp.frameRateHz));
  if (endIdx <= startIdx) {
    return {
      frameRateHz: fp.frameRateHz,
      durationSec: 0,
      energies: new Float32Array(0),
      flux: new Float32Array(0),
      hashes: new Uint32Array(0),
    };
  }
  return {
    frameRateHz: fp.frameRateHz,
    durationSec: (endIdx - startIdx) / fp.frameRateHz,
    energies: fp.energies.slice(startIdx, endIdx),
    flux: fp.flux.slice(startIdx, endIdx),
    hashes: fp.hashes.slice(startIdx, endIdx),
  };
}

// ── Serialization (Compact Hex/Quantized Encoding for localStorage) ──

function uint8ToHex(bytes: Uint8Array): string {
  const chars = new Array<string>(bytes.length);
  for (let i = 0; i < bytes.length; i += 1) {
    const h = bytes[i].toString(16);
    chars[i] = h.length === 1 ? `0${h}` : h;
  }
  return chars.join("");
}

function hexToUint8(hex: string): Uint8Array {
  const len = Math.floor(hex.length / 2);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  return out;
}

export function serializeFingerprint(fp: AudioFingerprint): SerializedAudioFingerprint {
  const n = fp.hashes.length;
  const qEnergies = new Uint8Array(n);
  const qFlux = new Uint8Array(n);
  const hashBytes = new Uint8Array(n * 4);

  for (let i = 0; i < n; i += 1) {
    qEnergies[i] = Math.max(0, Math.min(255, Math.round(fp.energies[i] * 255)));
    qFlux[i] = Math.max(0, Math.min(255, Math.round(fp.flux[i] * 255)));
    const h = fp.hashes[i] >>> 0;
    const off = i * 4;
    hashBytes[off] = (h >>> 24) & 0xff;
    hashBytes[off + 1] = (h >>> 16) & 0xff;
    hashBytes[off + 2] = (h >>> 8) & 0xff;
    hashBytes[off + 3] = h & 0xff;
  }

  return {
    v: 1,
    frameRateHz: fp.frameRateHz,
    durationSec: fp.durationSec,
    energies: uint8ToHex(qEnergies),
    flux: uint8ToHex(qFlux),
    hashes: uint8ToHex(hashBytes),
  };
}

export function deserializeFingerprint(raw: unknown): AudioFingerprint | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Partial<SerializedAudioFingerprint>;
  if (
    data.v !== 1 ||
    typeof data.frameRateHz !== "number" ||
    !Number.isFinite(data.frameRateHz) ||
    data.frameRateHz <= 0 ||
    typeof data.durationSec !== "number" ||
    typeof data.energies !== "string" ||
    typeof data.flux !== "string" ||
    typeof data.hashes !== "string"
  ) {
    return null;
  }

  const qEnergies = hexToUint8(data.energies);
  const qFlux = hexToUint8(data.flux);
  const hashBytes = hexToUint8(data.hashes);
  const n = Math.min(qEnergies.length, qFlux.length, Math.floor(hashBytes.length / 4));

  const energies = new Float32Array(n);
  const flux = new Float32Array(n);
  const hashes = new Uint32Array(n);

  for (let i = 0; i < n; i += 1) {
    energies[i] = qEnergies[i] / 255;
    flux[i] = qFlux[i] / 255;
    const off = i * 4;
    hashes[i] =
      ((hashBytes[off] << 24) |
        (hashBytes[off + 1] << 16) |
        (hashBytes[off + 2] << 8) |
        hashBytes[off + 3]) >>>
      0;
  }

  return {
    frameRateHz: data.frameRateHz,
    durationSec: data.durationSec,
    energies,
    flux,
    hashes,
  };
}

// ── Similarity & Cross-Episode Matching ──

/**
 * Computes normalized similarity (0..1) between two fingerprint slices of length
 * `length` frames. Combines 32-bit Hamming similarity with RMS energy cosine
 * correlation, and rejects all-silent regions to prevent false positives.
 */
export function computeFingerprintSimilarity(
  a: AudioFingerprint,
  aStart: number,
  b: AudioFingerprint,
  bStart: number,
  length: number,
  silenceThreshold = 0.03
): number {
  const n = Math.min(length, a.hashes.length - aStart, b.hashes.length - bStart);
  if (n <= 0) return 0;

  let totalHamming = 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  let activeFrames = 0;

  for (let i = 0; i < n; i += 1) {
    const ai = aStart + i;
    const bi = bStart + i;
    const ea = a.energies[ai];
    const eb = b.energies[bi];
    if (ea > silenceThreshold && eb > silenceThreshold) {
      activeFrames += 1;
    }
    totalHamming += hammingDistance32(a.hashes[ai], b.hashes[bi]);
    dot += ea * eb;
    normA += ea * ea;
    normB += eb * eb;
  }

  // Reject regions that are mostly silent (identical all-zero hashes)
  if (activeFrames < n * 0.25) return 0;

  const hashSim = 1 - totalHamming / (n * 32);
  const denom = Math.sqrt(normA * normB);
  const energySim = denom > 1e-6 ? Math.max(0, Math.min(1, dot / denom)) : 0;

  return Math.max(0, Math.min(1, hashSim * 0.75 + energySim * 0.25));
}

/**
 * Slides a known reference OP or ED fingerprint from a previous episode across
 * the current episode's search region to locate a recurring OP/ED window.
 */
export function matchCrossEpisodeWindow(
  currentFp: AudioFingerprint,
  referenceClip: AudioFingerprint,
  options: CrossEpisodeMatchOptions
): DetectedSkipWindow | null {
  const refLen = referenceClip.hashes.length;
  const curLen = currentFp.hashes.length;
  if (refLen < 10 || curLen < refLen) return null;

  const rate = currentFp.frameRateHz;
  const minSimilarity = options.minSimilarity ?? 0.68;
  const step = Math.max(1, Math.floor(options.stepFrames ?? 1));

  const defaultStart =
    options.type === "op" ? 0 : Math.max(0, currentFp.durationSec - 360);
  const defaultEnd =
    options.type === "op"
      ? Math.min(currentFp.durationSec, 480)
      : currentFp.durationSec;

  const searchStartFrame = Math.max(
    0,
    Math.floor((options.searchStartSec ?? defaultStart) * rate)
  );
  const searchEndFrame = Math.min(
    curLen - refLen,
    Math.ceil((options.searchEndSec ?? defaultEnd) * rate) - refLen
  );

  if (searchEndFrame < searchStartFrame) return null;

  let bestScore = 0;
  let bestFrame = -1;

  for (let start = searchStartFrame; start <= searchEndFrame; start += step) {
    const score = computeFingerprintSimilarity(currentFp, start, referenceClip, 0, refLen);
    if (score > bestScore) {
      bestScore = score;
      bestFrame = start;
    }
  }

  if (bestFrame < 0 || bestScore < minSimilarity) return null;

  let startSec = bestFrame / rate;
  let endSec = (bestFrame + refLen) / rate;

  // Optionally snap to nearby scene cuts within ±2.5s
  if (options.sceneCutsSec && options.sceneCutsSec.length > 0) {
    startSec = snapToNearest(startSec, options.sceneCutsSec, 2.5);
    endSec = snapToNearest(endSec, options.sceneCutsSec, 2.5);
  }

  return {
    type: options.type,
    start: Math.max(0, roundTenth(startSec)),
    end: Math.min(currentFp.durationSec, roundTenth(endSec)),
    confidence: roundHundredth(bestScore),
    method: "cross-episode",
    label: skipMarkerDefaultLabel(options.type),
  };
}

// ── Single-Episode Heuristic Detection (Silence + Energy Envelope + Scene Cuts) ──

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

function roundHundredth(value: number): number {
  return Math.round(value * 100) / 100;
}

function snapToNearest(target: number, candidates: readonly number[], maxDelta: number): number {
  let best = target;
  let bestDist = maxDelta;
  for (let i = 0; i < candidates.length; i += 1) {
    const c = candidates[i];
    if (!Number.isFinite(c)) continue;
    const d = Math.abs(c - target);
    if (d < bestDist) {
      bestDist = d;
      best = c;
    }
  }
  return best;
}

/**
 * Identifies candidate structural boundaries (silence dips, sudden energy/flux
 * jumps, and optional video scene cuts) in an episode's audio fingerprint.
 */
export function detectSilenceBoundaries(
  fp: AudioFingerprint,
  options: { silenceThreshold?: number; sceneCutsSec?: readonly number[] } = {}
): AudioBoundary[] {
  const n = fp.energies.length;
  if (n < 4) return [];

  const silenceThreshold = options.silenceThreshold ?? 0.06;
  const boundaries: AudioBoundary[] = [];
  const rate = fp.frameRateHz;

  // Compute episode mean energy & flux for adaptive transition detection
  let energySum = 0;
  let fluxSum = 0;
  for (let i = 0; i < n; i += 1) {
    energySum += fp.energies[i];
    fluxSum += fp.flux[i];
  }
  const meanEnergy = energySum / n;
  const meanFlux = fluxSum / n;

  // 1. Silence dips (local quiet trough adjacent to louder audio)
  for (let i = 1; i < n - 1; i += 1) {
    const e = fp.energies[i];
    const prev = fp.energies[i - 1];
    const next = fp.energies[i + 1];
    if (e <= silenceThreshold && (prev > silenceThreshold * 1.6 || next > silenceThreshold * 1.6)) {
      const strength = Math.min(1, Math.max(prev, next) / Math.max(0.05, meanEnergy));
      boundaries.push({
        timeSec: i / rate,
        frameIndex: i,
        kind: "silence",
        strength,
      });
    }
  }

  // 2. Sharp energy/flux transitions (musical theme entry or exit)
  const windowFrames = Math.max(2, Math.round(rate * 2));
  for (let i = windowFrames; i < n - windowFrames; i += 1) {
    let before = 0;
    let after = 0;
    for (let k = 1; k <= windowFrames; k += 1) {
      before += fp.energies[i - k];
      after += fp.energies[i + k - 1];
    }
    before /= windowFrames;
    after /= windowFrames;

    const stepDelta = Math.abs(after - before);
    const fluxPeak = fp.flux[i];
    if (stepDelta > Math.max(0.08, meanEnergy * 0.45) || fluxPeak > Math.max(0.08, meanFlux * 2.5)) {
      const strength = Math.min(
        1,
        (stepDelta / Math.max(0.1, meanEnergy)) * 0.65 +
          (fluxPeak / Math.max(0.05, meanFlux * 3)) * 0.35
      );
      boundaries.push({
        timeSec: i / rate,
        frameIndex: i,
        kind: "transition",
        strength,
      });
    }
  }

  // 3. External video scene-cut hints
  if (options.sceneCutsSec) {
    for (let i = 0; i < options.sceneCutsSec.length; i += 1) {
      const t = options.sceneCutsSec[i];
      if (!Number.isFinite(t) || t < 0 || t > fp.durationSec) continue;
      boundaries.push({
        timeSec: t,
        frameIndex: Math.min(n - 1, Math.round(t * rate)),
        kind: "scene-cut",
        strength: 0.9,
      });
    }
  }

  // Always include t = 0 as a valid OP start boundary (no cold open)
  boundaries.push({
    timeSec: 0,
    frameIndex: 0,
    kind: "silence",
    strength: 0.7,
  });

  // Sort and deduplicate boundaries within 1.5s keeping the strongest
  boundaries.sort((a, b) => a.timeSec - b.timeSec);
  const merged: AudioBoundary[] = [];
  for (let i = 0; i < boundaries.length; i += 1) {
    const cur = boundaries[i];
    const prev = merged.length > 0 ? merged[merged.length - 1] : null;
    if (prev && cur.timeSec - prev.timeSec < 1.5) {
      if (cur.strength > prev.strength) {
        merged[merged.length - 1] = cur;
      }
    } else {
      merged.push(cur);
    }
  }

  return merged;
}

function windowEnergyStats(
  energies: Float32Array,
  startFrame: number,
  endFrame: number
): { mean: number; activeRatio: number } {
  const s = Math.max(0, startFrame);
  const e = Math.min(energies.length, endFrame);
  if (e <= s) return { mean: 0, activeRatio: 0 };

  let sum = 0;
  let active = 0;
  const len = e - s;
  for (let i = s; i < e; i += 1) {
    const v = energies[i];
    sum += v;
    if (v > 0.08) active += 1;
  }
  return { mean: sum / len, activeRatio: active / len };
}

/**
 * Detects likely OP and ED windows on a single episode without any server or
 * prior episode data by combining energy-envelope contrast, silence/transition
 * boundaries, optional scene cuts, and standard ~85–95s anime structure priors.
 */
export function detectOpEdHeuristic(
  fp: AudioFingerprint,
  options: HeuristicDetectOptions = {}
): DetectedSkipWindow[] {
  if (fp.energies.length < 20 || fp.durationSec < 180) {
    return [];
  }

  const minWindowSec = options.minWindowSec ?? DEFAULT_OP_ED_MIN_SEC;
  const maxWindowSec = options.maxWindowSec ?? DEFAULT_OP_ED_MAX_SEC;
  const targetWindowSec = options.targetWindowSec ?? DEFAULT_OP_ED_TARGET_SEC;
  const maxOpStartSec = options.maxOpStartSec ?? 360;
  const maxEdFromEndSec = options.maxEdFromEndSec ?? 300;
  const minConfidence = options.minConfidence ?? 0.45;

  const boundaries = detectSilenceBoundaries(fp, {
    silenceThreshold: options.silenceThreshold,
    sceneCutsSec: options.sceneCutsSec,
  });

  // Compute global baseline energy
  const globalStats = windowEnergyStats(fp.energies, 0, fp.energies.length);
  const baselineEnergy = Math.max(0.05, globalStats.mean);
  const rate = fp.frameRateHz;

  const findBestInZone = (
    type: DetectedWindowType,
    zoneStartSec: number,
    zoneEndSec: number
  ): DetectedSkipWindow | null => {
    let bestScore = 0;
    let bestStart = 0;
    let bestEnd = 0;

    for (let i = 0; i < boundaries.length; i += 1) {
      const bStart = boundaries[i];
      if (bStart.timeSec < zoneStartSec || bStart.timeSec > zoneEndSec) continue;

      for (let j = i + 1; j < boundaries.length; j += 1) {
        const bEnd = boundaries[j];
        const span = bEnd.timeSec - bStart.timeSec;
        if (span < minWindowSec) continue;
        if (span > maxWindowSec) break;
        if (bEnd.timeSec > fp.durationSec) break;

        // 1. Duration closeness to ~90s (peaks strongly at 85–95s)
        const durationDelta = Math.abs(span - targetWindowSec);
        const durationScore = Math.max(0, 1 - durationDelta / 20);

        // 2. Sustained musical energy vs episode baseline
        const inside = windowEnergyStats(
          fp.energies,
          Math.round(bStart.timeSec * rate),
          Math.round(bEnd.timeSec * rate)
        );
        const energyRatio = Math.min(1.5, inside.mean / baselineEnergy) / 1.5;
        const sustainedScore = Math.min(1, inside.activeRatio * 1.1) * 0.5 + energyRatio * 0.5;

        // 3. Surrounding contrast (dialogue before/after tends to be quieter or less sustained)
        const preStats = windowEnergyStats(
          fp.energies,
          Math.max(0, Math.round((bStart.timeSec - 15) * rate)),
          Math.round(bStart.timeSec * rate)
        );
        const postStats = windowEnergyStats(
          fp.energies,
          Math.round(bEnd.timeSec * rate),
          Math.min(fp.energies.length, Math.round((bEnd.timeSec + 15) * rate))
        );
        const surroundMean =
          bStart.timeSec > 5 && bEnd.timeSec < fp.durationSec - 5
            ? (preStats.mean + postStats.mean) / 2
            : bStart.timeSec <= 5
              ? postStats.mean
              : preStats.mean;
        const contrastScore =
          inside.mean > surroundMean
            ? Math.min(1, (inside.mean - surroundMean) / Math.max(0.06, baselineEnergy))
            : 0;

        // 4. Boundary strength (silence dip / flux jump / scene cut)
        const boundaryScore = Math.min(1, (bStart.strength + bEnd.strength) / 2);

        const totalScore =
          durationScore * 0.30 +
          sustainedScore * 0.30 +
          contrastScore * 0.25 +
          boundaryScore * 0.15;

        if (totalScore > bestScore) {
          bestScore = totalScore;
          bestStart = bStart.timeSec;
          bestEnd = bEnd.timeSec;
        }
      }
    }

    if (bestScore < minConfidence || bestEnd <= bestStart) return null;

    return {
      type,
      start: roundTenth(bestStart),
      end: roundTenth(bestEnd),
      confidence: roundHundredth(Math.min(0.95, bestScore)),
      method: "heuristic",
      label: skipMarkerDefaultLabel(type),
    };
  };

  const results: DetectedSkipWindow[] = [];

  const op = findBestInZone("op", 0, Math.min(maxOpStartSec, fp.durationSec * 0.45));
  if (op) results.push(op);

  const edZoneStart = Math.max(
    op ? op.end + 60 : fp.durationSec * 0.55,
    fp.durationSec - maxEdFromEndSec
  );
  const ed = findBestInZone("ed", edZoneStart, fp.durationSec - minWindowSec);
  if (ed) results.push(ed);

  results.sort((a, b) => a.start - b.start);
  return results;
}

/**
 * Combined OP/ED detector: attempts cross-episode fingerprint matching first
 * when reference OP/ED clips are available, falling back to single-episode
 * heuristic detection for any missing window.
 */
export function detectOpEdWindows(
  currentFp: AudioFingerprint,
  references?: { op?: AudioFingerprint | null; ed?: AudioFingerprint | null },
  options: HeuristicDetectOptions & { minSimilarity?: number } = {}
): DetectedSkipWindow[] {
  const detected: DetectedSkipWindow[] = [];
  let hasOp = false;
  let hasEd = false;

  if (references && references.op) {
    const opMatch = matchCrossEpisodeWindow(currentFp, references.op, {
      type: "op",
      minSimilarity: options.minSimilarity,
      sceneCutsSec: options.sceneCutsSec,
    });
    if (opMatch) {
      detected.push(opMatch);
      hasOp = true;
    }
  }

  if (references && references.ed) {
    const edMatch = matchCrossEpisodeWindow(currentFp, references.ed, {
      type: "ed",
      minSimilarity: options.minSimilarity,
      sceneCutsSec: options.sceneCutsSec,
    });
    if (edMatch) {
      detected.push(edMatch);
      hasEd = true;
    }
  }

  if (!hasOp || !hasEd) {
    const heuristic = detectOpEdHeuristic(currentFp, options);
    for (let i = 0; i < heuristic.length; i += 1) {
      const win = heuristic[i];
      if (win.type === "op" && !hasOp) {
        detected.push(win);
        hasOp = true;
      } else if (win.type === "ed" && !hasEd) {
        detected.push(win);
        hasEd = true;
      }
    }
  }

  detected.sort((a, b) => a.start - b.start);
  return detected;
}

/**
 * Converts detected windows into `SkipMarker`-compatible objects (`source: "aniskip"`
 * or custom metadata) for seamless integration with the player's skip UI.
 */
export function toSkipMarkers(windows: readonly DetectedSkipWindow[]): SkipMarker[] {
  return windows.map((w) => ({
    type: w.type,
    start: w.start,
    end: w.end,
    label: w.label,
    source: "provider",
  }));
}

// ── Local Series Fingerprint Store (Bounded LRU) ──

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface SeriesFingerprintStoreOptions {
  storageKey?: string;
  maxSeries?: number;
  storage?: StorageLike | null;
  now?: () => number;
}

export class SeriesFingerprintStore {
  private readonly storageKey: string;
  private readonly maxSeries: number;
  private readonly storage: StorageLike | null;
  private readonly now: () => number;
  private readonly memory = new Map<string, StoredSeriesReference>();

  constructor(options: SeriesFingerprintStoreOptions = {}) {
    this.storageKey = options.storageKey ?? DEFAULT_STORE_STORAGE_KEY;
    this.maxSeries = Math.max(1, Math.floor(options.maxSeries ?? DEFAULT_STORE_MAX_SERIES));
    this.now = options.now ?? (() => Date.now());
    this.storage =
      options.storage !== undefined ? options.storage : this.detectLocalStorage();
    this.load();
  }

  private detectLocalStorage(): StorageLike | null {
    if (typeof window === "undefined") return null;
    try {
      return window.localStorage ?? null;
    } catch {
      return null;
    }
  }

  private load(): void {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(this.storageKey);
      if (!raw) return;
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      for (let i = 0; i < parsed.length; i += 1) {
        const entry = parsed[i] as StoredSeriesReference;
        if (entry && typeof entry.seriesKey === "string") {
          this.memory.set(entry.seriesKey, entry);
        }
      }
    } catch {
      // Corrupted or blocked storage; start fresh.
    }
  }

  private persist(): void {
    if (!this.storage) return;
    try {
      const list = Array.from(this.memory.values());
      this.storage.setItem(this.storageKey, JSON.stringify(list));
    } catch {
      // Quota exceeded or private browsing; keep in-memory cache intact.
    }
  }

  saveReference(
    seriesKey: string,
    type: DetectedWindowType,
    clipFingerprint: AudioFingerprint
  ): void {
    if (!seriesKey || clipFingerprint.hashes.length === 0) return;
    const existing = this.memory.get(seriesKey) ?? {
      seriesKey,
      updatedAt: this.now(),
    };
    const serialized = serializeFingerprint(clipFingerprint);
    if (type === "op") existing.op = serialized;
    else existing.ed = serialized;
    existing.updatedAt = this.now();

    // Touch for LRU order
    this.memory.delete(seriesKey);
    this.memory.set(seriesKey, existing);

    while (this.memory.size > this.maxSeries) {
      const oldest = this.memory.keys().next().value;
      if (oldest === undefined) break;
      this.memory.delete(oldest);
    }

    this.persist();
  }

  getReferences(seriesKey: string): { op: AudioFingerprint | null; ed: AudioFingerprint | null } {
    const entry = this.memory.get(seriesKey);
    if (!entry) return { op: null, ed: null };
    return {
      op: entry.op ? deserializeFingerprint(entry.op) : null,
      ed: entry.ed ? deserializeFingerprint(entry.ed) : null,
    };
  }

  deleteSeries(seriesKey: string): void {
    this.memory.delete(seriesKey);
    this.persist();
  }

  clear(): void {
    this.memory.clear();
    if (this.storage) {
      try {
        this.storage.removeItem(this.storageKey);
      } catch {
        /* ignore */
      }
    }
  }

  get size(): number {
    return this.memory.size;
  }
}

/**
 * Extracts and persists OP/ED reference fingerprints into `SeriesFingerprintStore`
 * from known skip markers (AniSkip, provider spans, or user-confirmed skips) when
 * the live/decoded `AudioFingerprint` covers the segment and contains non-silent audio.
 *
 * Returns the list of window types (`"op"` / `"ed"`) that were saved.
 */
export function saveMarkerFingerprintReferences(
  store: Pick<SeriesFingerprintStore, "saveReference" | "getReferences">,
  seriesKey: string,
  fingerprint: AudioFingerprint,
  markers: readonly Pick<SkipMarker, "type" | "start" | "end">[],
  options: { overwrite?: boolean; minActiveRatio?: number; silenceThreshold?: number } = {}
): DetectedWindowType[] {
  if (!seriesKey || !markers.length || fingerprint.hashes.length < 10) return [];

  const overwrite = options.overwrite ?? false;
  const minActiveRatio = options.minActiveRatio ?? 0.25;
  const silenceThreshold = options.silenceThreshold ?? 0.03;
  const existing = overwrite ? { op: null, ed: null } : store.getReferences(seriesKey);
  const capturedSec = fingerprint.hashes.length / Math.max(0.5, fingerprint.frameRateHz);
  const saved: DetectedWindowType[] = [];

  for (let i = 0; i < markers.length; i += 1) {
    const marker = markers[i];
    if (!marker || !Number.isFinite(marker.start) || !Number.isFinite(marker.end)) continue;
    if (marker.end <= marker.start + 15) continue;

    const kind: DetectedWindowType | null =
      marker.type === "op" || marker.type === "mixed-op"
        ? "op"
        : marker.type === "ed" || marker.type === "mixed-ed"
          ? "ed"
          : null;
    if (!kind) continue;
    if (!overwrite && existing[kind]) continue;
    if (capturedSec < marker.end - 0.5) continue;

    const clip = sliceFingerprint(fingerprint, marker.start, marker.end);
    if (clip.hashes.length < 10) continue;

    let activeFrames = 0;
    for (let f = 0; f < clip.energies.length; f += 1) {
      if (clip.energies[f] > silenceThreshold) activeFrames += 1;
    }
    if (activeFrames < clip.energies.length * minActiveRatio) continue;

    store.saveReference(seriesKey, kind, clip);
    if (!saved.includes(kind)) {
      saved.push(kind);
    }
  }

  return saved;
}

// ── Live Web Audio Collector (Chrome 64+ / CORS-Safe) ──

export interface LiveCollectorVideoLike {
  readonly paused: boolean;
  readonly muted: boolean;
  readonly currentTime: number;
  readonly duration: number;
}

export interface AudioFingerprintCollectorOptions {
  /** Frame sampling rate in Hz. Default `2`. */
  frameRateHz?: number;
  /** AnalyserNode FFT size (power of 2). Default `1024`. */
  fftSize?: number;
  /** Maximum buffered frames (bounds RAM on 2 GB devices). Default `7200`. */
  maxFrames?: number;
  /** Optional existing AudioContext (otherwise created via `getAudioContextConstructor()`). */
  audioContext?: AudioContext | null;
  /** Optional existing AudioNode to tap instead of calling `createMediaElementSource`. */
  sourceNode?: AudioNode | null;
  /** Optional `<video>` element to monitor (for playback state & CORS-taint detection). */
  video?: LiveCollectorVideoLike | null;
}

export interface AudioFingerprintCollector {
  readonly supported: boolean;
  readonly corsTainted: boolean;
  readonly frameCount: number;
  start(): boolean;
  stop(): void;
  sampleOnce(): boolean;
  getFingerprint(): AudioFingerprint;
  detect(
    references?: { op?: AudioFingerprint | null; ed?: AudioFingerprint | null },
    options?: HeuristicDetectOptions & { minSimilarity?: number }
  ): DetectedSkipWindow[];
  reset(): void;
  dispose(): void;
}

/**
 * Creates a live Web Audio fingerprint collector that taps an `AnalyserNode`
 * into a `<video>` element or existing audio graph.
 *
 * Chrome 64+ & CORS safe:
 *  - Uses `getAudioContextConstructor()` from `@/lib/browserCompat`.
 *  - Never throws if Web Audio is unavailable or `createMediaElementSource` fails.
 *  - Automatically detects CORS-tainted zeroed spectra and degrades to no-op.
 */
export function createAudioFingerprintCollector(
  options: AudioFingerprintCollectorOptions = {}
): AudioFingerprintCollector {
  const frameRateHz = Math.max(0.5, options.frameRateHz ?? DEFAULT_FRAME_RATE_HZ);
  const fftSize = Math.max(64, options.fftSize ?? DEFAULT_FFT_SIZE);
  const maxFrames = Math.max(32, Math.floor(options.maxFrames ?? DEFAULT_MAX_COLLECTOR_FRAMES));

  let ctx: AudioContext | null = options.audioContext ?? null;
  let ownedContext = false;
  let analyser: AnalyserNode | null = null;
  let mediaSource: AudioNode | null = options.sourceNode ?? null;
  let ownedMediaSource = false;
  let managedConsumerId: string | null = null;
  let supported = false;
  let corsTainted = false;
  let consecutiveZeroFrames = 0;

  let freqData: Uint8Array<ArrayBuffer> = new Uint8Array(0);
  let timeData: Float32Array<ArrayBuffer> = new Float32Array(0);
  const energiesBuf = new Float32Array(maxFrames);
  const fluxBuf = new Float32Array(maxFrames);
  const hashesBuf = new Uint32Array(maxFrames);
  let frameCount = 0;
  let prevBands: Float32Array | null = null;
  let timerId: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  // Initialize Web Audio graph safely via Singleton AudioPipelineManager when a <video>
  // element is passed without an explicit injected AudioContext/sourceNode.
  try {
    if (!ctx && !mediaSource && options.video) {
      const videoEl = options.video as unknown as HTMLMediaElement;
      const managed = audioPipelineManager.acquire(videoEl);
      if (managed && typeof managed.ctx.createAnalyser === "function") {
        ctx = managed.ctx;
        analyser = ctx.createAnalyser();
        analyser.fftSize = fftSize;
        analyser.smoothingTimeConstant = 0.25;
        managedConsumerId = `fp-skip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        if (audioPipelineManager.attachTap(videoEl, managedConsumerId, analyser)) {
          mediaSource = managed.source;
          freqData = new Uint8Array(analyser.frequencyBinCount);
          timeData = new Float32Array(analyser.fftSize);
          supported = true;
        } else {
          managedConsumerId = null;
          analyser = null;
        }
      }
    }

    if (!supported) {
      if (!ctx) {
        const Ctor = getAudioContextConstructor();
        if (Ctor) {
          ctx = new Ctor();
          ownedContext = true;
        }
      }

      if (ctx && typeof ctx.createAnalyser === "function") {
        analyser = ctx.createAnalyser();
        analyser.fftSize = fftSize;
        analyser.smoothingTimeConstant = 0.25;

        if (mediaSource) {
          mediaSource.connect(analyser);
        } else if (
          options.video &&
          typeof ctx.createMediaElementSource === "function"
        ) {
          const src = ctx.createMediaElementSource(
            options.video as unknown as HTMLMediaElement
          );
          src.connect(analyser);
          if (ctx.destination) {
            src.connect(ctx.destination);
          }
          mediaSource = src;
          ownedMediaSource = true;
        }

        if (mediaSource) {
          freqData = new Uint8Array(analyser.frequencyBinCount);
          timeData = new Float32Array(analyser.fftSize);
          supported = true;
        }
      }
    }
  } catch {
    supported = false;
  }

  const sampleOnce = (): boolean => {
    if (disposed || !supported || corsTainted || !analyser || !ctx) return false;
    if (frameCount >= maxFrames) return false;

    const video = options.video;
    if (video && video.paused) return false;

    try {
      analyser.getByteFrequencyData(freqData);
      if (typeof analyser.getFloatTimeDomainData === "function") {
        analyser.getFloatTimeDomainData(timeData);
      }
    } catch {
      return false;
    }

    // Check for CORS-tainted zeroed output during active unmuted playback
    let maxByte = 0;
    for (let i = 0; i < freqData.length; i += 1) {
      if (freqData[i] > maxByte) maxByte = freqData[i];
    }

    if (maxByte === 0 && video && !video.paused && !video.muted) {
      consecutiveZeroFrames += 1;
      if (consecutiveZeroFrames >= CORS_SILENCE_FRAME_LIMIT) {
        corsTainted = true;
        stop();
        return false;
      }
    } else if (maxByte > 0) {
      consecutiveZeroFrames = 0;
    }

    const rms =
      typeof analyser.getFloatTimeDomainData === "function"
        ? computeRmsEnergy(timeData)
        : maxByte / 255;
    const bands = computeBandEnergies(freqData, ctx.sampleRate || 44_100, FINGERPRINT_NUM_BANDS);
    const fluxVal = computeSpectralFlux(bands, prevBands);
    const hashVal = computeSpectralHash(bands, prevBands);

    energiesBuf[frameCount] = rms;
    fluxBuf[frameCount] = fluxVal;
    hashesBuf[frameCount] = hashVal;
    frameCount += 1;
    prevBands = bands;
    return true;
  };

  const start = (): boolean => {
    if (disposed || !supported || corsTainted) return false;
    if (timerId !== null) return true;
    const intervalMs = Math.max(50, Math.round(1000 / frameRateHz));
    timerId = setInterval(() => {
      sampleOnce();
    }, intervalMs);
    return true;
  };

  const stop = (): void => {
    if (timerId !== null) {
      clearInterval(timerId);
      timerId = null;
    }
  };

  const getFingerprint = (): AudioFingerprint => {
    const durationSec =
      options.video && Number.isFinite(options.video.duration) && options.video.duration > 0
        ? Math.max(options.video.duration, frameCount / frameRateHz)
        : frameCount / frameRateHz;
    return {
      frameRateHz,
      durationSec,
      energies: energiesBuf.slice(0, frameCount),
      flux: fluxBuf.slice(0, frameCount),
      hashes: hashesBuf.slice(0, frameCount),
    };
  };

  const detect = (
    references?: { op?: AudioFingerprint | null; ed?: AudioFingerprint | null },
    detectOptions?: HeuristicDetectOptions & { minSimilarity?: number }
  ): DetectedSkipWindow[] => {
    if (corsTainted || frameCount < 10) return [];
    return detectOpEdWindows(getFingerprint(), references, detectOptions);
  };

  const reset = (): void => {
    frameCount = 0;
    prevBands = null;
    consecutiveZeroFrames = 0;
  };

  const dispose = (): void => {
    disposed = true;
    stop();
    if (managedConsumerId && options.video) {
      // Detach ONLY this passive AnalyserNode tap; NEVER close the shared AudioContext
      // or disconnect the main <video> audio output path.
      audioPipelineManager.detachTap(options.video as unknown as HTMLMediaElement, managedConsumerId);
      managedConsumerId = null;
      analyser = null;
      return;
    }
    try {
      if (analyser) analyser.disconnect();
    } catch {
      /* ignore */
    }
    if (ownedMediaSource && mediaSource) {
      try {
        mediaSource.disconnect();
      } catch {
        /* ignore */
      }
    }
    if (ownedContext && ctx && typeof ctx.close === "function") {
      try {
        void ctx.close();
      } catch {
        /* ignore */
      }
    }
  };

  return {
    get supported() {
      return supported;
    },
    get corsTainted() {
      return corsTainted;
    },
    get frameCount() {
      return frameCount;
    },
    start,
    stop,
    sampleOnce,
    getFingerprint,
    detect,
    reset,
    dispose,
  };
}

// ─────────────────────────────────────────────────────────────
//  Phase 4 — Instant Hybrid OP/ED Skip:
//    1. 4Hz Chroma (12-bin pitch class) + Energy Ring Buffer
//    2. 200-Series IndexedDB Vault (with deviceJSONStorage fallback)
//    3. AniSkip & Manual Skip Boundary Learning
//    4. 5-Second Auto-Skip Undo State Helper
// ─────────────────────────────────────────────────────────────

export const CHROMA_RING_HZ = 4;
export const CHROMA_BINS = 12;
export const OPED_VAULT_MAX_SERIES = 200;
export const AUTO_SKIP_UNDO_MS = 5_000;

const OPED_VAULT_DB_NAME = "zenkai-oped-vault-v1";
const OPED_VAULT_STORE_NAME = "series";
const OPED_VAULT_FALLBACK_KEY = "zenkai-oped-vault-fallback-v1";

export interface ChromaEnergyFrame {
  timeSec: number;
  energy: number;
  chroma: Float32Array; // length 12, L2-normalized
}

export interface LearnedOpEdTemplate {
  type: DetectedWindowType;
  startSec: number;
  endSec: number;
  durationSec: number;
  frameRateHz: number;
  /** Flattened [chroma0..11, energy] per frame (13 floats per frame). */
  vectors: number[];
  source: "aniskip" | "manual-skip" | "fingerprint";
  learnedAt: number;
}

export interface SeriesOpEdVaultEntry {
  seriesKey: string;
  updatedAt: number;
  op?: LearnedOpEdTemplate;
  ed?: LearnedOpEdTemplate;
}

export interface ChromaTemplateMatch {
  matched: boolean;
  similarity: number;
  estimatedStartSec: number;
  estimatedEndSec: number;
  type: DetectedWindowType;
}

export interface AutoSkipUndoState {
  id: string;
  label: string;
  previousTime: number;
  skippedTo: number;
  expiresAt: number;
}

export function createAutoSkipUndoState(
  id: string,
  label: string,
  previousTime: number,
  skippedTo: number,
  now = Date.now(),
  durationMs = AUTO_SKIP_UNDO_MS
): AutoSkipUndoState {
  return {
    id,
    label,
    previousTime: Math.max(0, previousTime),
    skippedTo: Math.max(0, skippedTo),
    expiresAt: now + Math.max(1_000, durationMs),
  };
}

/**
 * Extracts a 12-bin L2-normalized pitch-class chroma vector from FFT magnitudes.
 */
export function extractChroma12(
  magnitudes: Float32Array,
  sampleRate = 48_000,
  fftSize = DEFAULT_FFT_SIZE
): Float32Array {
  const chroma = new Float32Array(CHROMA_BINS);
  const binHz = sampleRate / Math.max(32, fftSize);
  const maxBin = Math.min(magnitudes.length, Math.floor(4200 / binHz));
  const minBin = Math.max(1, Math.floor(65 / binHz));

  for (let bin = minBin; bin < maxBin; bin += 1) {
    const mag = magnitudes[bin];
    if (!Number.isFinite(mag) || mag <= 0) continue;
    const freq = bin * binHz;
    // MIDI pitch class: A4 (440 Hz) = 69 -> pitch class 9
    const midi = 69 + 12 * Math.log2(freq / 440);
    const pc = ((Math.round(midi) % CHROMA_BINS) + CHROMA_BINS) % CHROMA_BINS;
    chroma[pc] += mag * mag;
  }

  let normSq = 0;
  for (let i = 0; i < CHROMA_BINS; i += 1) {
    normSq += chroma[i] * chroma[i];
  }
  const norm = Math.sqrt(normSq);
  if (norm > 1e-9) {
    for (let i = 0; i < CHROMA_BINS; i += 1) {
      chroma[i] /= norm;
    }
  }
  return chroma;
}

/**
 * Fixed-capacity 4Hz Chroma + Energy ring buffer (default 600 frames = 150s rolling window).
 */
export class ChromaEnergyRingBuffer {
  readonly capacity: number;
  readonly frameRateHz: number;
  private readonly times: Float64Array;
  private readonly energies: Float32Array;
  private readonly chromas: Float32Array;
  private writePos = 0;
  private count = 0;

  constructor(capacity = 600, frameRateHz = CHROMA_RING_HZ) {
    this.capacity = Math.max(16, Math.floor(capacity));
    this.frameRateHz = frameRateHz;
    this.times = new Float64Array(this.capacity);
    this.energies = new Float32Array(this.capacity);
    this.chromas = new Float32Array(this.capacity * CHROMA_BINS);
  }

  get size(): number {
    return this.count;
  }

  push(timeSec: number, chroma: Float32Array, energy: number): void {
    const idx = this.writePos;
    this.times[idx] = timeSec;
    this.energies[idx] = Math.max(0, Math.min(1, Number.isFinite(energy) ? energy : 0));
    const offset = idx * CHROMA_BINS;
    for (let i = 0; i < CHROMA_BINS; i += 1) {
      this.chromas[offset + i] = i < chroma.length ? chroma[i] : 0;
    }
    this.writePos = (this.writePos + 1) % this.capacity;
    if (this.count < this.capacity) this.count += 1;
  }

  pushPcm(timeSec: number, samples: Float32Array, sampleRate = 48_000, fftSize = DEFAULT_FFT_SIZE): void {
    const energy = computeRmsEnergy(samples);
    const mags = computeRadix2Magnitudes(samples, fftSize);
    const chroma = extractChroma12(mags, sampleRate, fftSize);
    this.push(timeSec, chroma, energy);
  }

  /** Returns frames in chronological order (oldest -> newest). */
  getOrderedFrames(): ChromaEnergyFrame[] {
    const out: ChromaEnergyFrame[] = [];
    const start = this.count < this.capacity ? 0 : this.writePos;
    for (let i = 0; i < this.count; i += 1) {
      const idx = (start + i) % this.capacity;
      const offset = idx * CHROMA_BINS;
      const chroma = new Float32Array(CHROMA_BINS);
      for (let b = 0; b < CHROMA_BINS; b += 1) {
        chroma[b] = this.chromas[offset + b];
      }
      out.push({
        timeSec: this.times[idx],
        energy: this.energies[idx],
        chroma,
      });
    }
    return out;
  }

  /** Extracts compact flattened template vectors ([12 chroma + 1 energy] per frame) for `[startSec, endSec]`. */
  extractTemplateVectors(startSec: number, endSec: number, maxFrames = 64): number[] {
    const frames = this.getOrderedFrames().filter(
      (f) => f.timeSec >= startSec && f.timeSec <= endSec
    );
    const slice = frames.slice(0, maxFrames);
    const vectors: number[] = [];
    for (let i = 0; i < slice.length; i += 1) {
      const f = slice[i];
      for (let b = 0; b < CHROMA_BINS; b += 1) {
        vectors.push(Math.round(f.chroma[b] * 1000) / 1000);
      }
      vectors.push(Math.round(f.energy * 1000) / 1000);
    }
    return vectors;
  }

  clear(): void {
    this.writePos = 0;
    this.count = 0;
  }
}

/**
 * Matches recent frames in a 4Hz Chroma + Energy ring buffer against a learned OP/ED template.
 */
export function matchChromaEnergyTemplate(
  ring: ChromaEnergyRingBuffer,
  template: LearnedOpEdTemplate,
  minSimilarity = 0.82
): ChromaTemplateMatch {
  const stride = CHROMA_BINS + 1;
  const tplFrames = Math.floor(template.vectors.length / stride);
  const frames = ring.getOrderedFrames();
  if (tplFrames < 4 || frames.length < tplFrames) {
    return {
      matched: false,
      similarity: 0,
      estimatedStartSec: template.startSec,
      estimatedEndSec: template.endSec,
      type: template.type,
    };
  }

  const compareCount = Math.min(tplFrames, 32);
  let bestSim = 0;
  let bestStartSec = template.startSec;

  for (let startIdx = 0; startIdx <= frames.length - compareCount; startIdx += 1) {
    let simSum = 0;
    for (let f = 0; f < compareCount; f += 1) {
      const ringFrame = frames[startIdx + f];
      const tplBase = f * stride;
      let dot = 0;
      let normA = 0;
      let normB = 0;
      for (let b = 0; b < CHROMA_BINS; b += 1) {
        const a = ringFrame.chroma[b];
        const c = template.vectors[tplBase + b];
        dot += a * c;
        normA += a * a;
        normB += c * c;
      }
      const chromaSim =
        normA > 1e-9 && normB > 1e-9 ? dot / Math.sqrt(normA * normB) : 0;
      const energyDiff = Math.abs(ringFrame.energy - template.vectors[tplBase + CHROMA_BINS]);
      const energySim = Math.max(0, 1 - energyDiff * 2);
      simSum += chromaSim * 0.78 + energySim * 0.22;
    }
    const avgSim = simSum / compareCount;
    if (avgSim > bestSim) {
      bestSim = avgSim;
      bestStartSec = frames[startIdx].timeSec;
    }
  }

  const spanSec = Math.max(15, template.endSec - template.startSec);
  return {
    matched: bestSim >= minSimilarity,
    similarity: bestSim,
    estimatedStartSec: bestStartSec,
    estimatedEndSec: bestStartSec + spanSec,
    type: template.type,
  };
}

function readFallbackVaultMap(storage?: Storage | null): Record<string, SeriesOpEdVaultEntry> {
  try {
    const store = storage ?? (typeof globalThis !== "undefined" ? globalThis.localStorage : null);
    if (!store) return {};
    const raw = store.getItem(OPED_VAULT_FALLBACK_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, SeriesOpEdVaultEntry>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeFallbackVaultMap(
  map: Record<string, SeriesOpEdVaultEntry>,
  storage?: Storage | null
): void {
  try {
    const store = storage ?? (typeof globalThis !== "undefined" ? globalThis.localStorage : null);
    if (!store) return;
    const entries = Object.values(map).sort((a, b) => b.updatedAt - a.updatedAt);
    const trimmed: Record<string, SeriesOpEdVaultEntry> = {};
    for (let i = 0; i < Math.min(entries.length, OPED_VAULT_MAX_SERIES); i += 1) {
      trimmed[entries[i].seriesKey] = entries[i];
    }
    store.setItem(OPED_VAULT_FALLBACK_KEY, JSON.stringify(trimmed));
  } catch {
    /* ignore quota / SecurityError */
  }
}

export interface SeriesOpEdVault {
  get: (seriesKey: string) => Promise<SeriesOpEdVaultEntry | null>;
  put: (entry: SeriesOpEdVaultEntry) => Promise<void>;
  count: () => Promise<number>;
  clear: () => Promise<void>;
  learnFromAniSkip: (
    seriesKey: string,
    markers: readonly SkipMarker[],
    ring?: ChromaEnergyRingBuffer | null,
    durationSec?: number
  ) => Promise<SeriesOpEdVaultEntry | null>;
  learnFromManualSkip: (
    seriesKey: string,
    fromSec: number,
    toSec: number,
    durationSec: number,
    ring?: ChromaEnergyRingBuffer | null
  ) => Promise<SeriesOpEdVaultEntry | null>;
}

/**
 * 200-series OP/ED vault backed by IndexedDB when available, with automatic
 * `deviceJSONStorage()` / in-memory fallback for restricted WebViews and tests.
 */
export function createSeriesOpEdVault(options?: {
  maxSeries?: number;
  useIndexedDb?: boolean;
  storage?: Storage | null;
}): SeriesOpEdVault {
  const maxSeries = Math.max(1, options?.maxSeries ?? OPED_VAULT_MAX_SERIES);
  const useIdb = options?.useIndexedDb !== false && typeof indexedDB !== "undefined";
  const memoryMap = new Map<string, SeriesOpEdVaultEntry>();

  // Hydrate memory map from fallback storage if available
  const initialFallback = readFallbackVaultMap(options?.storage);
  for (const [k, v] of Object.entries(initialFallback)) {
    memoryMap.set(k, v);
  }

  let dbPromise: Promise<IDBDatabase | null> | null = null;
  const openDb = (): Promise<IDBDatabase | null> => {
    if (!useIdb) return Promise.resolve(null);
    if (dbPromise) return dbPromise;
    dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const req = indexedDB.open(OPED_VAULT_DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(OPED_VAULT_STORE_NAME)) {
            db.createObjectStore(OPED_VAULT_STORE_NAME, { keyPath: "seriesKey" });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return dbPromise;
  };

  const enforceCapMemory = () => {
    if (memoryMap.size <= maxSeries) return;
    const sorted = Array.from(memoryMap.values()).sort((a, b) => a.updatedAt - b.updatedAt);
    const excess = memoryMap.size - maxSeries;
    for (let i = 0; i < excess; i += 1) {
      memoryMap.delete(sorted[i].seriesKey);
    }
  };

  const get = async (seriesKey: string): Promise<SeriesOpEdVaultEntry | null> => {
    if (!seriesKey) return null;
    const cached = memoryMap.get(seriesKey);
    if (cached) return cached;
    const db = await openDb();
    if (!db) return null;
    return new Promise<SeriesOpEdVaultEntry | null>((resolve) => {
      try {
        const tx = db.transaction(OPED_VAULT_STORE_NAME, "readonly");
        const req = tx.objectStore(OPED_VAULT_STORE_NAME).get(seriesKey);
        req.onsuccess = () => {
          const val = (req.result as SeriesOpEdVaultEntry | undefined) ?? null;
          if (val) memoryMap.set(seriesKey, val);
          resolve(val);
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  };

  const put = async (entry: SeriesOpEdVaultEntry): Promise<void> => {
    if (!entry.seriesKey) return;
    memoryMap.set(entry.seriesKey, entry);
    enforceCapMemory();

    const fallbackObj: Record<string, SeriesOpEdVaultEntry> = {};
    for (const [k, v] of memoryMap.entries()) {
      fallbackObj[k] = v;
    }
    writeFallbackVaultMap(fallbackObj, options?.storage);

    const db = await openDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(OPED_VAULT_STORE_NAME, "readwrite");
        const store = tx.objectStore(OPED_VAULT_STORE_NAME);
        store.put(entry);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  };

  const count = async (): Promise<number> => {
    return memoryMap.size;
  };

  const clear = async (): Promise<void> => {
    memoryMap.clear();
    writeFallbackVaultMap({}, options?.storage);
    const db = await openDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(OPED_VAULT_STORE_NAME, "readwrite");
        tx.objectStore(OPED_VAULT_STORE_NAME).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  };

  const learnFromAniSkip = async (
    seriesKey: string,
    markers: readonly SkipMarker[],
    ring?: ChromaEnergyRingBuffer | null,
    durationSec = 1440
  ): Promise<SeriesOpEdVaultEntry | null> => {
    if (!seriesKey || !markers.length) return null;
    const existing = (await get(seriesKey)) ?? { seriesKey, updatedAt: Date.now() };
    let changed = false;

    for (let i = 0; i < markers.length; i += 1) {
      const m = markers[i];
      if (m.end <= m.start + 15) continue;
      const kind: DetectedWindowType | null =
        m.type === "op" || m.type === "mixed-op"
          ? "op"
          : m.type === "ed" || m.type === "mixed-ed"
            ? "ed"
            : null;
      if (!kind) continue;
      const tpl: LearnedOpEdTemplate = {
        type: kind,
        startSec: m.start,
        endSec: m.end,
        durationSec,
        frameRateHz: ring?.frameRateHz ?? CHROMA_RING_HZ,
        vectors: ring ? ring.extractTemplateVectors(m.start, m.end) : [],
        source: "aniskip",
        learnedAt: Date.now(),
      };
      existing[kind] = tpl;
      changed = true;
    }

    if (!changed) return null;
    existing.updatedAt = Date.now();
    await put(existing);
    return existing;
  };

  const learnFromManualSkip = async (
    seriesKey: string,
    fromSec: number,
    toSec: number,
    durationSec: number,
    ring?: ChromaEnergyRingBuffer | null
  ): Promise<SeriesOpEdVaultEntry | null> => {
    if (!seriesKey || toSec <= fromSec + 30) return null;
    const span = toSec - fromSec;
    if (span < 45 || span > 130) return null;
    const isEd = durationSec > 300 && fromSec >= durationSec - 320;
    const kind: DetectedWindowType = isEd ? "ed" : "op";
    const existing = (await get(seriesKey)) ?? { seriesKey, updatedAt: Date.now() };
    existing[kind] = {
      type: kind,
      startSec: fromSec,
      endSec: toSec,
      durationSec,
      frameRateHz: ring?.frameRateHz ?? CHROMA_RING_HZ,
      vectors: ring ? ring.extractTemplateVectors(fromSec, toSec) : [],
      source: "manual-skip",
      learnedAt: Date.now(),
    };
    existing.updatedAt = Date.now();
    await put(existing);
    return existing;
  };

  return {
    get,
    put,
    count,
    clear,
    learnFromAniSkip,
    learnFromManualSkip,
  };
}

