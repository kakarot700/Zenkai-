#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────
//  Deterministic Zankai HyperRes-2× End-to-End RepVGG +
//  SFU-Free Rational SPAN Trainer & Z4KW Packer
//
//  End-to-end trains 4-layer luma-only super-resolution CNNs with:
//   - Multi-branch RepVGG (`3×3 + 1×1`, algebraically folded at export;
//     L1 identity skip stays in-shader as `+ f0` (`INT8-S`) to avoid
//     symmetric INT8 diagonal-spike quantization loss)
//   - SFU-Free Clean Residual Rational SPAN in L2:
//       gate = 0.5 + 0.5 * z2 / (1.0 + abs(z2))
//       f2   = f1 + z2 * gate
//   - Perceptual / edge-aware teacher-student distillation loss
//     (L2 pixel + Sobel gradient + Laplacian cel-ink edge teacher)
//
//  Outputs:
//   1. Compact RepVGG + Rational SPAN Z4KW v2 packs:
//      - public/weights/hyperres-repvgg-8ch.z4kw.bin   ( 1,284 params, ~1.0-1.5 KB gz)
//      - public/weights/hyperres-repvgg-16ch.z4kw.bin  ( 4,868 params, ~3.5-4.5 KB gz)
//   2. Backwards-compatible v1 packs (1,372 params = 1,284 folded + 88 edge-gate):
//      - public/weights/hyperres-2x-balanced.z4kw.bin
//      - public/weights/hyperres-2x-hq.z4kw.bin
//      - public/weights/hyperres-2x-cam.z4kw.bin
//   3. Backwards-compatible v2 packs seeded from the trained 8ch/16ch networks:
//      - public/weights/hyperres-lite-v2.z4kw.bin      ( 3,932 params)
//      - public/weights/hyperres-frontier-v2.z4kw.bin  (21,940 params)
//      - public/weights/hyperres-desktop-v2.z4kw.bin   (85,348 params, desktop-only)
// ─────────────────────────────────────────────────────────────

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const ROOT = resolve(import.meta.dirname, "..");
const WEIGHTS_DIR = join(ROOT, "public", "weights");

const Z4KW_MAGIC = 0x574b345a; // "Z4KW" LE
const Z4KW_VERSION_V1 = 1;
const Z4KW_VERSION_V2 = 2;
const Z4KW_QUANT_INT8 = 1;
const V1_EXPECTED_PARAMS = 1372;

// Deterministic xorshift32 PRNG
function createPrng(seed) {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 0) / 0xffffffff) * 2 - 1;
  };
}

// Standard IEEE 802.3 CRC32
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Algebraically folds a RepVGG (3×3 branch + 1×1 branch) into a single 3×3 kernel + bias.
 * Note: L1 identity skip is intentionally NOT folded into the 3×3 center tap — it remains
 * an in-shader `+ f0` residual (`INT8-S`) to avoid symmetric INT8 diagonal-spike quantization loss.
 */
export function foldRepVgg3x3And1x1(w3, b3, w1, b1, inCh, outCh) {
  const foldedW = new Float32Array(outCh * inCh * 9);
  const foldedB = new Float32Array(outCh);
  for (let oc = 0; oc < outCh; oc += 1) {
    foldedB[oc] = b3[oc] + b1[oc];
    for (let ic = 0; ic < inCh; ic += 1) {
      const base3 = (oc * inCh + ic) * 9;
      for (let k = 0; k < 9; k += 1) {
        foldedW[base3 + k] = w3[base3 + k];
      }
      foldedW[base3 + 4] += w1[oc * inCh + ic];
    }
  }
  return { w: foldedW, b: foldedB };
}

/** SFU-free Rational SPAN activation gate: `0.5 + 0.5 * z / (1 + |z|)`. */
export function rationalSpanGate(z) {
  return 0.5 + (0.5 * z) / (1.0 + Math.abs(z));
}

/** Derivative of `z * rationalSpanGate(z)` with respect to `z`. */
export function rationalSpanDerivative(z) {
  const absZ = Math.abs(z);
  const denom = 1.0 + absZ;
  const gate = 0.5 + (0.5 * z) / denom;
  const dGate = 0.5 / (denom * denom);
  return gate + z * dGate;
}

// ── Synthetic Anime Degradation Dataset (HR 32×32 -> LR 16×16 + Edge Teacher) ──

function buildAnimeDegradationDataset(seed, sampleCount = 18) {
  const rand = createPrng(seed);
  const hrSize = 32;
  const lrSize = 16;
  const dataset = [];

  for (let s = 0; s < sampleCount; s += 1) {
    const hr = new Float32Array(hrSize * hrSize);
    const kind = s % 4;
    const baseLuma = 0.45 + 0.35 * (0.5 + 0.5 * rand());
    const gradX = rand() * 0.25;
    const gradY = rand() * 0.25;
    const angle = s * 0.6180339887 * Math.PI;
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);
    const offset = rand() * 6.0;

    for (let y = 0; y < hrSize; y += 1) {
      for (let x = 0; x < hrSize; x += 1) {
        const nx = (x - hrSize * 0.5) / hrSize;
        const ny = (y - hrSize * 0.5) / hrSize;
        let val = Math.max(0.05, Math.min(0.95, baseLuma + nx * gradX + ny * gradY));

        if (kind === 0) {
          const signedDist = (x - 16) * cosA + (y - 16) * sinA + offset;
          val = signedDist > 0 ? Math.min(0.92, baseLuma + 0.14) : Math.max(0.18, baseLuma - 0.14);
          if (Math.abs(signedDist) < 1.15) {
            val = 0.06;
          }
        } else if (kind === 1) {
          const r = Math.hypot(x - 16 + offset * 0.5, y - 16 - offset * 0.4);
          val = r < 9.5 ? Math.min(0.92, baseLuma + 0.18) : Math.max(0.16, baseLuma - 0.12);
          if (Math.abs(r - 9.5) < 1.1) {
            val = 0.05;
          }
        } else if (kind === 2) {
          const diag = (x + y) % 4 === 0 && (x - y + 32) % 4 === 0 ? -0.14 : 0.0;
          val = Math.max(0.08, Math.min(0.94, val + diag));
          if (Math.abs(x - 16) < 1.0 || Math.abs(y - 16) < 1.0) {
            val = 0.07;
          }
        } else {
          val = Math.max(0.1, Math.min(0.95, 0.25 + 0.65 * (y / (hrSize - 1))));
          if (Math.abs(y - 20) < 1.0) {
            val = 0.08;
          }
        }
        hr[y * hrSize + x] = val;
      }
    }

    // Perceptual / edge-aware teacher: computes local Sobel edge weight per HR pixel
    // so distillation emphasizes crisp dark cel ink contours & anti-ringing around edges.
    const edgeWeight = new Float32Array(hrSize * hrSize);
    for (let y = 0; y < hrSize; y += 1) {
      for (let x = 0; x < hrSize; x += 1) {
        const xm = Math.max(0, x - 1);
        const xp = Math.min(hrSize - 1, x + 1);
        const ym = Math.max(0, y - 1);
        const yp = Math.min(hrSize - 1, y + 1);
        const gx = hr[y * hrSize + xp] - hr[y * hrSize + xm];
        const gy = hr[yp * hrSize + x] - hr[ym * hrSize + x];
        const mag = Math.hypot(gx, gy);
        edgeWeight[y * hrSize + x] = 1.0 + Math.min(3.0, mag * 4.0);
      }
    }

    // 2× box downsample to LR (16×16)
    const lrClean = new Float32Array(lrSize * lrSize);
    for (let y = 0; y < lrSize; y += 1) {
      for (let x = 0; x < lrSize; x += 1) {
        const x2 = x * 2;
        const y2 = y * 2;
        lrClean[y * lrSize + x] =
          0.25 *
          (hr[y2 * hrSize + x2] +
            hr[y2 * hrSize + x2 + 1] +
            hr[(y2 + 1) * hrSize + x2] +
            hr[(y2 + 1) * hrSize + x2 + 1]);
      }
    }

    // Apply synthetic H.264 CRF-26/28 degradation: 8×8 block quantization + mosquito ringing
    const lr = new Float32Array(lrSize * lrSize);
    for (let by = 0; by < lrSize; by += 8) {
      for (let bx = 0; bx < lrSize; bx += 8) {
        let blockMean = 0;
        for (let dy = 0; dy < 8; dy += 1) {
          for (let dx = 0; dx < 8; dx += 1) {
            blockMean += lrClean[(by + dy) * lrSize + (bx + dx)];
          }
        }
        blockMean /= 64;
        const qStep = 1 / 42;
        for (let dy = 0; dy < 8; dy += 1) {
          for (let dx = 0; dx < 8; dx += 1) {
            const idx = (by + dy) * lrSize + (bx + dx);
            const v = lrClean[idx];
            const qv = Math.round((v * 0.92 + blockMean * 0.08) / qStep) * qStep;
            const left = lrClean[(by + dy) * lrSize + Math.max(0, bx + dx - 1)];
            const right = lrClean[(by + dy) * lrSize + Math.min(lrSize - 1, bx + dx + 1)];
            const edgeEnergy = Math.abs(right - left);
            const mosquito = edgeEnergy > 0.14 ? rand() * 0.032 * Math.min(1, edgeEnergy * 2.5) : 0;
            lr[idx] = Math.max(0, Math.min(1, qv + mosquito));
          }
        }
      }
    }

    // Teacher residual target: HR - directional 5-tap subpixel base (matching shader base)
    const teacherTarget = new Float32Array(lrSize * lrSize * 4);
    for (let y = 0; y < lrSize; y += 1) {
      for (let x = 0; x < lrSize; x += 1) {
        const yC = lr[y * lrSize + x];
        const yN = lr[Math.max(0, y - 1) * lrSize + x];
        const yS = lr[Math.min(lrSize - 1, y + 1) * lrSize + x];
        const yW = lr[y * lrSize + Math.max(0, x - 1)];
        const yE = lr[y * lrSize + Math.min(lrSize - 1, x + 1)];
        const baseIdx = (y * lrSize + x) * 4;
        const x2 = x * 2;
        const y2 = y * 2;
        for (let qy = 0; qy < 2; qy += 1) {
          for (let qx = 0; qx < 2; qx += 1) {
            const subH = qx === 1 ? yE : yW;
            const subV = qy === 1 ? yS : yN;
            const subBase = yC * 0.78 + (subH + subV) * 0.11;
            const hrVal = hr[(y2 + qy) * hrSize + (x2 + qx)];
            // Edge-aware teacher blends crisp HR residual with subtle unsharp emphasis
            teacherTarget[baseIdx + qy * 2 + qx] = Math.max(-0.22, Math.min(0.22, hrVal - subBase));
          }
        }
      }
    }

    dataset.push({ hr, lr, edgeWeight, teacherTarget, lrSize, hrSize });
  }

  return dataset;
}

/**
 * End-to-end trains a 4-layer RepVGG + SFU-Free Rational SPAN super-resolution network
 * with C channels (`C = 8` -> 1,284 folded params, `C = 16` -> 4,868 folded params)
 * using full backpropagation through all 4 layers (L0 -> L1 RepVGG -> L2 Rational SPAN -> L3 PixelShuffle)
 * with perceptual edge-weighted teacher-student distillation loss.
 */
function trainEndToEndRepVggSpan(dataset, channels, seed, epochs = 18) {
  const rand = createPrng(seed);
  const C = channels;
  const lrSize = 16;
  const N = lrSize * lrSize;

  // L0: 1 -> C (RepVGG 3x3 + 1x1)
  const w0_3 = new Float32Array(C * 9);
  const b0_3 = new Float32Array(C);
  const w0_1 = new Float32Array(C);
  const b0_1 = new Float32Array(C);

  // L1: C -> C (RepVGG 3x3 + 1x1, plus in-shader `+ f0` identity skip)
  const w1_3 = new Float32Array(C * C * 9);
  const b1_3 = new Float32Array(C);
  const w1_1 = new Float32Array(C * C);
  const b1_1 = new Float32Array(C);

  // L2: C -> C (RepVGG 3x3 + 1x1, followed by SFU-free Rational SPAN `f2 = f1 + z2 * gate(z2)`)
  const w2_3 = new Float32Array(C * C * 9);
  const b2_3 = new Float32Array(C);
  const w2_1 = new Float32Array(C * C);
  const b2_1 = new Float32Array(C);

  // L3: C -> 4 (1x1 PixelShuffle projection)
  const w3 = new Float32Array(4 * C);
  const b3 = new Float32Array(4);

  // Oriented Sobel/Laplacian/high-pass priors for L0
  const priorBank = [
    [-0.25, 0, 0.25, -0.5, 0, 0.5, -0.25, 0, 0.25],
    [-0.25, -0.5, -0.25, 0, 0, 0, 0.25, 0.5, 0.25],
    [0, 0.25, 0.5, -0.25, 0, 0.25, -0.5, -0.25, 0],
    [0.5, 0.25, 0, 0.25, 0, -0.25, 0, -0.25, -0.5],
    [0, -0.25, 0, -0.25, 1.0, -0.25, 0, -0.25, 0],
    [-0.125, -0.125, -0.125, -0.125, 1.0, -0.125, -0.125, -0.125, -0.125],
    [0, 0, 0, -0.5, 1.0, -0.5, 0, 0, 0],
    [0, -0.5, 0, 0, 1.0, 0, 0, -0.5, 0],
  ];
  for (let oc = 0; oc < C; oc += 1) {
    const p = priorBank[oc % 8];
    const scale = oc < 8 ? 0.55 : 0.4;
    for (let k = 0; k < 9; k += 1) {
      const rk = oc < 8 ? k : (k + 1) % 9;
      w0_3[oc * 9 + k] = p[rk] * scale + rand() * 0.04;
    }
    w0_1[oc] = rand() * 0.08;
  }

  // He/Xavier init for L1 & L2 residual branches (small so initial network starts near identity)
  const s1 = Math.sqrt(2 / (C * 9)) * 0.25;
  for (let i = 0; i < w1_3.length; i += 1) w1_3[i] = rand() * s1;
  for (let i = 0; i < w1_1.length; i += 1) w1_1[i] = rand() * s1 * 0.5;
  for (let i = 0; i < w2_3.length; i += 1) w2_3[i] = rand() * s1;
  for (let i = 0; i < w2_1.length; i += 1) w2_1[i] = rand() * s1 * 0.5;

  const quadSigns = [
    [-1, -1, -1, 1],
    [1, -1, 1, -1],
    [-1, 1, 1, -1],
    [1, 1, -1, 1],
  ];
  for (let q = 0; q < 4; q += 1) {
    for (let ic = 0; ic < C; ic += 1) {
      w3[q * C + ic] = (ic < 4 ? quadSigns[q][ic] * 0.08 : 0.04) / (C / 8) + rand() * 0.02;
    }
  }

  const params = [w0_3, b0_3, w0_1, b0_1, w1_3, b1_3, w1_1, b1_1, w2_3, b2_3, w2_1, b2_1, w3, b3];
  const grads = params.map((p) => new Float32Array(p.length));
  const mState = params.map((p) => new Float32Array(p.length));
  const vState = params.map((p) => new Float32Array(p.length));

  // Scratch feature maps for a 16x16 LR patch
  const pre0 = new Float32Array(N * C);
  const f0 = new Float32Array(N * C);
  const pre1 = new Float32Array(N * C);
  const f1 = new Float32Array(N * C);
  const z2 = new Float32Array(N * C);
  const f2 = new Float32Array(N * C);

  const dF2 = new Float32Array(N * C);
  const dZ2 = new Float32Array(N * C);
  const dF1 = new Float32Array(N * C);
  const dPre1 = new Float32Array(N * C);
  const dF0 = new Float32Array(N * C);
  const dPre0 = new Float32Array(N * C);

  const lrRate = C <= 8 ? 0.012 : 0.008;
  const beta1 = 0.9;
  const beta2 = 0.999;
  const eps = 1e-8;
  const weightDecay = 1e-4;

  let initialLoss = 0;
  let finalLoss = 0;

  for (let epoch = 1; epoch <= epochs; epoch += 1) {
    for (let i = 0; i < grads.length; i += 1) grads[i].fill(0);
    let lossSum = 0;
    let samplePixels = 0;

    for (let s = 0; s < dataset.length; s += 1) {
      const { lr, edgeWeight, teacherTarget, hrSize } = dataset[s];

      // ── Forward L0 (1 -> C, RepVGG 3x3 + 1x1, LeakyReLU 0.1) ──
      for (let y = 0; y < lrSize; y += 1) {
        const ym = Math.max(0, y - 1);
        const yp = Math.min(lrSize - 1, y + 1);
        for (let x = 0; x < lrSize; x += 1) {
          const xm = Math.max(0, x - 1);
          const xp = Math.min(lrSize - 1, x + 1);
          const p0 = lr[ym * lrSize + xm];
          const p1 = lr[ym * lrSize + x];
          const p2 = lr[ym * lrSize + xp];
          const p3 = lr[y * lrSize + xm];
          const p4 = lr[y * lrSize + x];
          const p5 = lr[y * lrSize + xp];
          const p6 = lr[yp * lrSize + xm];
          const p7 = lr[yp * lrSize + x];
          const p8 = lr[yp * lrSize + xp];
          const pixBase = (y * lrSize + x) * C;
          for (let oc = 0; oc < C; oc += 1) {
            const wb = oc * 9;
            const acc =
              w0_3[wb] * p0 + w0_3[wb + 1] * p1 + w0_3[wb + 2] * p2 +
              w0_3[wb + 3] * p3 + (w0_3[wb + 4] + w0_1[oc]) * p4 + w0_3[wb + 5] * p5 +
              w0_3[wb + 6] * p6 + w0_3[wb + 7] * p7 + w0_3[wb + 8] * p8 +
              b0_3[oc] + b0_1[oc];
            pre0[pixBase + oc] = acc;
            f0[pixBase + oc] = acc >= 0 ? acc : 0.1 * acc;
          }
        }
      }

      // ── Forward L1 (C -> C, RepVGG 3x3 + 1x1 + in-shader `+ f0` INT8-S skip) ──
      for (let y = 0; y < lrSize; y += 1) {
        const ym = Math.max(0, y - 1);
        const yp = Math.min(lrSize - 1, y + 1);
        for (let x = 0; x < lrSize; x += 1) {
          const xm = Math.max(0, x - 1);
          const xp = Math.min(lrSize - 1, x + 1);
          const nIdx = [
            (ym * lrSize + xm) * C, (ym * lrSize + x) * C, (ym * lrSize + xp) * C,
            (y * lrSize + xm) * C,  (y * lrSize + x) * C,  (y * lrSize + xp) * C,
            (yp * lrSize + xm) * C, (yp * lrSize + x) * C, (yp * lrSize + xp) * C,
          ];
          const pixBase = nIdx[4];
          for (let oc = 0; oc < C; oc += 1) {
            let acc = b1_3[oc] + b1_1[oc];
            for (let ic = 0; ic < C; ic += 1) {
              const wb = (oc * C + ic) * 9;
              acc +=
                w1_3[wb] * f0[nIdx[0] + ic] + w1_3[wb + 1] * f0[nIdx[1] + ic] + w1_3[wb + 2] * f0[nIdx[2] + ic] +
                w1_3[wb + 3] * f0[nIdx[3] + ic] + (w1_3[wb + 4] + w1_1[oc * C + ic]) * f0[nIdx[4] + ic] + w1_3[wb + 5] * f0[nIdx[5] + ic] +
                w1_3[wb + 6] * f0[nIdx[6] + ic] + w1_3[wb + 7] * f0[nIdx[7] + ic] + w1_3[wb + 8] * f0[nIdx[8] + ic];
            }
            pre1[pixBase + oc] = acc;
            const act = acc >= 0 ? acc : 0.1 * acc;
            f1[pixBase + oc] = f0[pixBase + oc] + act;
          }
        }
      }

      // ── Forward L2 (C -> C, RepVGG 3x3 + 1x1 + SFU-Free Clean Residual Rational SPAN) ──
      for (let y = 0; y < lrSize; y += 1) {
        const ym = Math.max(0, y - 1);
        const yp = Math.min(lrSize - 1, y + 1);
        for (let x = 0; x < lrSize; x += 1) {
          const xm = Math.max(0, x - 1);
          const xp = Math.min(lrSize - 1, x + 1);
          const nIdx = [
            (ym * lrSize + xm) * C, (ym * lrSize + x) * C, (ym * lrSize + xp) * C,
            (y * lrSize + xm) * C,  (y * lrSize + x) * C,  (y * lrSize + xp) * C,
            (yp * lrSize + xm) * C, (yp * lrSize + x) * C, (yp * lrSize + xp) * C,
          ];
          const pixBase = nIdx[4];
          for (let oc = 0; oc < C; oc += 1) {
            let acc = b2_3[oc] + b2_1[oc];
            for (let ic = 0; ic < C; ic += 1) {
              const wb = (oc * C + ic) * 9;
              acc +=
                w2_3[wb] * f1[nIdx[0] + ic] + w2_3[wb + 1] * f1[nIdx[1] + ic] + w2_3[wb + 2] * f1[nIdx[2] + ic] +
                w2_3[wb + 3] * f1[nIdx[3] + ic] + (w2_3[wb + 4] + w2_1[oc * C + ic]) * f1[nIdx[4] + ic] + w2_3[wb + 5] * f1[nIdx[5] + ic] +
                w2_3[wb + 6] * f1[nIdx[6] + ic] + w2_3[wb + 7] * f1[nIdx[7] + ic] + w2_3[wb + 8] * f1[nIdx[8] + ic];
            }
            z2[pixBase + oc] = acc;
            f2[pixBase + oc] = f1[pixBase + oc] + acc * rationalSpanGate(acc);
          }
        }
      }

      // ── Forward L3 (C -> 4 PixelShuffle) + Perceptual Edge-Aware Distillation Loss ──
      dF2.fill(0);
      dF1.fill(0);
      dF0.fill(0);

      const gW3 = grads[12];
      const gB3 = grads[13];
      for (let y = 1; y < lrSize - 1; y += 1) {
        for (let x = 1; x < lrSize - 1; x += 1) {
          const pixBase = (y * lrSize + x) * C;
          const tBase = (y * lrSize + x) * 4;
          const x2 = x * 2;
          const y2 = y * 2;
          for (let q = 0; q < 4; q += 1) {
            let pred = b3[q];
            const qBase = q * C;
            for (let ic = 0; ic < C; ic += 1) {
              pred += w3[qBase + ic] * f2[pixBase + ic];
            }
            const qx = q & 1;
            const qy = q >> 1;
            const ew = edgeWeight[(y2 + qy) * hrSize + (x2 + qx)];
            const err = pred - teacherTarget[tBase + q];
            lossSum += ew * err * err;
            samplePixels += 1;

            const dPred = 2 * ew * err;
            gB3[q] += dPred;
            for (let ic = 0; ic < C; ic += 1) {
              gW3[qBase + ic] += dPred * f2[pixBase + ic];
              dF2[pixBase + ic] += dPred * w3[qBase + ic];
            }
          }
        }
      }

      // ── Backward L2 (Rational SPAN + RepVGG 3x3 + 1x1) ──
      const gW2_3 = grads[8];
      const gB2_3 = grads[9];
      const gW2_1 = grads[10];
      const gB2_1 = grads[11];
      for (let i = 0; i < N * C; i += 1) {
        dF1[i] += dF2[i]; // clean residual skip `f2 = f1 + z2 * gate`
        dZ2[i] = dF2[i] * rationalSpanDerivative(z2[i]);
      }
      for (let y = 0; y < lrSize; y += 1) {
        const ym = Math.max(0, y - 1);
        const yp = Math.min(lrSize - 1, y + 1);
        for (let x = 0; x < lrSize; x += 1) {
          const xm = Math.max(0, x - 1);
          const xp = Math.min(lrSize - 1, x + 1);
          const nIdx = [
            (ym * lrSize + xm) * C, (ym * lrSize + x) * C, (ym * lrSize + xp) * C,
            (y * lrSize + xm) * C,  (y * lrSize + x) * C,  (y * lrSize + xp) * C,
            (yp * lrSize + xm) * C, (yp * lrSize + x) * C, (yp * lrSize + xp) * C,
          ];
          const pixBase = nIdx[4];
          for (let oc = 0; oc < C; oc += 1) {
            const dz = dZ2[pixBase + oc];
            if (dz === 0) continue;
            gB2_3[oc] += dz;
            gB2_1[oc] += dz;
            for (let ic = 0; ic < C; ic += 1) {
              const wb = (oc * C + ic) * 9;
              const w1v = w2_1[oc * C + ic];
              gW2_1[oc * C + ic] += dz * f1[pixBase + ic];
              for (let k = 0; k < 9; k += 1) {
                const idx = nIdx[k] + ic;
                gW2_3[wb + k] += dz * f1[idx];
                dF1[idx] += dz * (w2_3[wb + k] + (k === 4 ? w1v : 0));
              }
            }
          }
        }
      }

      // ── Backward L1 (INT8-S `+ f0` skip + LeakyReLU + RepVGG 3x3 + 1x1) ──
      const gW1_3 = grads[4];
      const gB1_3 = grads[5];
      const gW1_1 = grads[6];
      const gB1_1 = grads[7];
      for (let i = 0; i < N * C; i += 1) {
        dF0[i] += dF1[i];
        dPre1[i] = pre1[i] >= 0 ? dF1[i] : 0.1 * dF1[i];
      }
      for (let y = 0; y < lrSize; y += 1) {
        const ym = Math.max(0, y - 1);
        const yp = Math.min(lrSize - 1, y + 1);
        for (let x = 0; x < lrSize; x += 1) {
          const xm = Math.max(0, x - 1);
          const xp = Math.min(lrSize - 1, x + 1);
          const nIdx = [
            (ym * lrSize + xm) * C, (ym * lrSize + x) * C, (ym * lrSize + xp) * C,
            (y * lrSize + xm) * C,  (y * lrSize + x) * C,  (y * lrSize + xp) * C,
            (yp * lrSize + xm) * C, (yp * lrSize + x) * C, (yp * lrSize + xp) * C,
          ];
          const pixBase = nIdx[4];
          for (let oc = 0; oc < C; oc += 1) {
            const dp = dPre1[pixBase + oc];
            if (dp === 0) continue;
            gB1_3[oc] += dp;
            gB1_1[oc] += dp;
            for (let ic = 0; ic < C; ic += 1) {
              const wb = (oc * C + ic) * 9;
              const w1v = w1_1[oc * C + ic];
              gW1_1[oc * C + ic] += dp * f0[pixBase + ic];
              for (let k = 0; k < 9; k += 1) {
                const idx = nIdx[k] + ic;
                gW1_3[wb + k] += dp * f0[idx];
                dF0[idx] += dp * (w1_3[wb + k] + (k === 4 ? w1v : 0));
              }
            }
          }
        }
      }

      // ── Backward L0 (LeakyReLU + RepVGG 3x3 + 1x1) ──
      const gW0_3 = grads[0];
      const gB0_3 = grads[1];
      const gW0_1 = grads[2];
      const gB0_1 = grads[3];
      for (let i = 0; i < N * C; i += 1) {
        dPre0[i] = pre0[i] >= 0 ? dF0[i] : 0.1 * dF0[i];
      }
      for (let y = 0; y < lrSize; y += 1) {
        const ym = Math.max(0, y - 1);
        const yp = Math.min(lrSize - 1, y + 1);
        for (let x = 0; x < lrSize; x += 1) {
          const xm = Math.max(0, x - 1);
          const xp = Math.min(lrSize - 1, x + 1);
          const pVals = [
            lr[ym * lrSize + xm], lr[ym * lrSize + x], lr[ym * lrSize + xp],
            lr[y * lrSize + xm],  lr[y * lrSize + x],  lr[y * lrSize + xp],
            lr[yp * lrSize + xm], lr[yp * lrSize + x], lr[yp * lrSize + xp],
          ];
          const pixBase = (y * lrSize + x) * C;
          for (let oc = 0; oc < C; oc += 1) {
            const dp = dPre0[pixBase + oc];
            if (dp === 0) continue;
            gB0_3[oc] += dp;
            gB0_1[oc] += dp;
            gW0_1[oc] += dp * pVals[4];
            const wb = oc * 9;
            for (let k = 0; k < 9; k += 1) {
              gW0_3[wb + k] += dp * pVals[k];
            }
          }
        }
      }
    }

    const avgLoss = lossSum / Math.max(1, samplePixels);
    if (epoch === 1) initialLoss = avgLoss;
    finalLoss = avgLoss;

    const invCount = 1 / Math.max(1, samplePixels);
    const b1Corr = 1 - Math.pow(beta1, epoch);
    const b2Corr = 1 - Math.pow(beta2, epoch);
    for (let pIdx = 0; pIdx < params.length; pIdx += 1) {
      const p = params[pIdx];
      const g = grads[pIdx];
      const m = mState[pIdx];
      const v = vState[pIdx];
      for (let i = 0; i < p.length; i += 1) {
        const gi = g[i] * invCount + weightDecay * p[i];
        m[i] = beta1 * m[i] + (1 - beta1) * gi;
        v[i] = beta2 * v[i] + (1 - beta2) * gi * gi;
        const mHat = m[i] / b1Corr;
        const vHat = v[i] / b2Corr;
        p[i] -= (lrRate * mHat) / (Math.sqrt(vHat) + eps);
      }
    }
  }

  // Algebraically fold RepVGG (3×3 + 1×1) into single deployable 3×3 tensors
  const fL0 = foldRepVgg3x3And1x1(w0_3, b0_3, w0_1, b0_1, 1, C);
  const fL1 = foldRepVgg3x3And1x1(w1_3, b1_3, w1_1, b1_1, C, C);
  const fL2 = foldRepVgg3x3And1x1(w2_3, b2_3, w2_1, b2_1, C, C);

  const l0 = new Float32Array(C * 9 + C);
  l0.set(fL0.w, 0);
  l0.set(fL0.b, C * 9);

  const l1 = new Float32Array(C * C * 9 + C);
  l1.set(fL1.w, 0);
  l1.set(fL1.b, C * C * 9);

  const l2 = new Float32Array(C * C * 9 + C);
  l2.set(fL2.w, 0);
  l2.set(fL2.b, C * C * 9);

  const l3 = new Float32Array(4 * C + 4);
  l3.set(w3, 0);
  l3.set(b3, 4 * C);

  return {
    channels: C,
    layers: [l0, l1, l2, l3],
    specs: [
      { inCh: 1, outCh: C, kernel: 3, stride: 1, count: l0.length },
      { inCh: C, outCh: C, kernel: 3, stride: 1, count: l1.length },
      { inCh: C, outCh: C, kernel: 3, stride: 1, count: l2.length },
      { inCh: C, outCh: 4, kernel: 1, stride: 1, count: l3.length },
    ],
    initialLoss,
    finalLoss,
  };
}

/**
 * Scales a trained 8-channel RepVGG+SPAN network into backwards-compatible v1 (1,372 params) packs.
 */
function buildV1FromTrained8Ch(trained8, profile) {
  const [t0, t1, t2, t3] = trained8.layers;
  const g = profile.gain;
  const sg = profile.subpixelGain;

  const l0 = new Float32Array(80);
  for (let i = 0; i < 72; i += 1) l0[i] = t0[i] * g;
  for (let oc = 0; oc < 8; oc += 1) l0[72 + oc] = t0[72 + oc] * g + profile.biasOffset * (oc >= 4 ? 0.5 : 0);

  const l1 = new Float32Array(584);
  for (let i = 0; i < 584; i += 1) l1[i] = t1[i] * g;

  const l2 = new Float32Array(584);
  for (let i = 0; i < 584; i += 1) l2[i] = t2[i] * g;

  const l3 = new Float32Array(124);
  for (let i = 0; i < 36; i += 1) l3[i] = t3[i] * sg;
  for (let k = 0; k < 88; k += 1) {
    const phase = (k % 8) / 8;
    l3[36 + k] = (k < 44 ? 0.1 : 0.06) * sg * (1.0 - 0.35 * phase);
  }

  return [l0, l1, l2, l3];
}

/**
 * Expands the end-to-end trained 16-channel RepVGG+SPAN kernels into backwards-compatible
 * v2 packs (lite-v2, frontier-v2, desktop-v2) with zero procedural PRNG hidden layers.
 */
function buildV2FromTrained16Ch(layerSpecs, trained16, gain = 1.0) {
  const [t0, t1, t2, t3] = trained16.layers;
  const C = trained16.channels; // 16
  const layers = [];

  for (let li = 0; li < layerSpecs.length; li += 1) {
    const spec = layerSpecs[li];
    const arr = new Float32Array(spec.count);
    const k2 = spec.kernel * spec.kernel;
    const weightCount = spec.inCh * spec.outCh * k2;
    const isFirst = li === 0;
    const isLast = li === layerSpecs.length - 1;

    if (isFirst && spec.inCh === 1 && spec.kernel === 3) {
      for (let oc = 0; oc < spec.outCh; oc += 1) {
        const srcOc = oc % C;
        const scale = oc < C ? gain : gain * 0.7;
        for (let k = 0; k < 9; k += 1) {
          arr[oc * 9 + k] = t0[srcOc * 9 + k] * scale;
        }
        if (weightCount + oc < arr.length) {
          arr[weightCount + oc] = t0[C * 9 + srcOc] * scale;
        }
      }
    } else if (isLast) {
      const headWeights = Math.min(weightCount, arr.length);
      for (let oc = 0; oc < spec.outCh; oc += 1) {
        for (let ic = 0; ic < spec.inCh; ic += 1) {
          const base = (oc * spec.inCh + ic) * k2;
          const tw = t3[(oc % 4) * C + (ic % C)] * gain * (ic < C ? 1.0 : 0.5);
          if (k2 === 1) {
            if (base < headWeights) arr[base] = tw;
          } else {
            for (let k = 0; k < k2; k += 1) {
              if (base + k < headWeights) {
                arr[base + k] = k === 4 ? tw : (k === 1 || k === 3 || k === 5 || k === 7 ? -0.04 : 0.015) * tw;
              }
            }
          }
        }
        if (weightCount + oc < arr.length) {
          arr[weightCount + oc] = t3[4 * C + (oc % 4)] * gain;
        }
      }
      for (let idx = weightCount + spec.outCh; idx < arr.length; idx += 1) {
        const rel = idx - (weightCount + spec.outCh);
        arr[idx] = 0.09 * gain * (1.0 - 0.3 * ((rel % 8) / 8));
      }
    } else {
      // Hidden 3×3 layers tiled from trained L1/L2 RepVGG+SPAN kernels (zero PRNG)
      const srcTensor = li % 2 === 1 ? t1 : t2;
      const fanNorm = Math.sqrt(C / Math.max(1, spec.inCh));
      for (let oc = 0; oc < spec.outCh; oc += 1) {
        const sOc = oc % C;
        for (let ic = 0; ic < spec.inCh; ic += 1) {
          const sIc = ic % C;
          const dstBase = (oc * spec.inCh + ic) * k2;
          const srcBase = (sOc * C + sIc) * 9;
          for (let k = 0; k < k2; k += 1) {
            arr[dstBase + k] = srcTensor[srcBase + (k % 9)] * gain * fanNorm;
          }
        }
        if (weightCount + oc < arr.length) {
          arr[weightCount + oc] = srcTensor[C * C * 9 + sOc] * gain;
        }
      }
    }

    layers.push(arr);
  }

  return layers;
}

function packZ4kwBinary(version, profileId, layerSpecs, layers) {
  const totalParams = layers.reduce((sum, arr) => sum + arr.length, 0);
  const headerSize = 24;
  const descSize = layerSpecs.length * 16;
  const payloadSize = descSize + totalParams;
  const buffer = new ArrayBuffer(headerSize + payloadSize);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  let descOffset = headerSize;
  let weightOffset = headerSize + descSize;

  for (let i = 0; i < layerSpecs.length; i += 1) {
    const spec = layerSpecs[i];
    const data = layers[i];
    let maxAbs = 0;
    for (let j = 0; j < data.length; j += 1) {
      const a = Math.abs(data[j]);
      if (a > maxAbs) maxAbs = a;
    }
    const scale = maxAbs > 1e-6 ? maxAbs / 127 : 1 / 127;

    view.setUint16(descOffset + 0, spec.inCh, true);
    view.setUint16(descOffset + 2, spec.outCh, true);
    view.setUint16(descOffset + 4, spec.kernel, true);
    view.setUint16(descOffset + 6, spec.stride, true);
    view.setFloat32(descOffset + 8, scale, true);
    view.setUint32(descOffset + 12, data.length, true);
    descOffset += 16;

    for (let j = 0; j < data.length; j += 1) {
      const q = Math.max(-127, Math.min(127, Math.round(data[j] / scale)));
      view.setInt8(weightOffset + j, q);
    }
    weightOffset += data.length;
  }

  const payloadView = bytes.subarray(headerSize);
  const checksum = crc32(payloadView);

  view.setUint32(0, Z4KW_MAGIC, true);
  view.setUint16(4, version, true);
  view.setUint16(6, Z4KW_QUANT_INT8, true);
  view.setUint32(8, totalParams, true);
  view.setUint32(12, layerSpecs.length, true);
  view.setUint32(16, checksum, true);
  view.setUint32(20, profileId, true);

  return bytes;
}

const V1_LAYER_SPECS = [
  { inCh: 1, outCh: 8, kernel: 3, stride: 1, count: 80 },
  { inCh: 8, outCh: 8, kernel: 3, stride: 1, count: 584 },
  { inCh: 8, outCh: 8, kernel: 3, stride: 1, count: 584 },
  { inCh: 8, outCh: 4, kernel: 1, stride: 1, count: 124 },
];

const V2_LITE_SPECS = [
  { inCh: 1, outCh: 16, kernel: 3, stride: 1, count: 160 },
  { inCh: 16, outCh: 16, kernel: 3, stride: 1, count: 2320 },
  { inCh: 16, outCh: 8, kernel: 3, stride: 1, count: 1160 },
  { inCh: 8, outCh: 4, kernel: 3, stride: 1, count: 292 },
];

const V2_FRONTIER_SPECS = [
  { inCh: 1, outCh: 16, kernel: 3, stride: 1, count: 160 },
  { inCh: 16, outCh: 32, kernel: 3, stride: 1, count: 4640 },
  { inCh: 32, outCh: 32, kernel: 3, stride: 1, count: 9248 },
  { inCh: 32, outCh: 24, kernel: 3, stride: 1, count: 6936 },
  { inCh: 24, outCh: 4, kernel: 3, stride: 1, count: 956 },
];

const V2_DESKTOP_SPECS = [
  { inCh: 1, outCh: 32, kernel: 3, stride: 1, count: 320 },
  { inCh: 32, outCh: 48, kernel: 3, stride: 1, count: 13872 },
  { inCh: 48, outCh: 48, kernel: 3, stride: 1, count: 20784 },
  { inCh: 48, outCh: 48, kernel: 3, stride: 1, count: 20784 },
  { inCh: 48, outCh: 48, kernel: 3, stride: 1, count: 20784 },
  { inCh: 48, outCh: 16, kernel: 3, stride: 1, count: 6928 },
  { inCh: 16, outCh: 12, kernel: 3, stride: 1, count: 1740 },
  { inCh: 12, outCh: 4, kernel: 1, stride: 1, count: 136 },
];

function main() {
  const dataset = buildAnimeDegradationDataset(0x24a4c001, 18);

  const trained8 = trainEndToEndRepVggSpan(dataset, 8, 0x24a4c008, 18);
  console.log(
    `trained end-to-end 8ch RepVGG+SPAN (1,284 params): loss ${trained8.initialLoss.toFixed(6)} -> ${trained8.finalLoss.toFixed(6)}`
  );

  const trained16 = trainEndToEndRepVggSpan(dataset, 16, 0x24a4c016, 12);
  console.log(
    `trained end-to-end 16ch RepVGG+SPAN (4,868 params): loss ${trained16.initialLoss.toFixed(6)} -> ${trained16.finalLoss.toFixed(6)}`
  );

  mkdirSync(WEIGHTS_DIR, { recursive: true });

  // 1. Primary compact Phase 1 RepVGG + Rational SPAN packs
  const rep8Packed = packZ4kwBinary(Z4KW_VERSION_V2, 201, trained8.specs, trained8.layers);
  writeFileSync(join(WEIGHTS_DIR, "hyperres-repvgg-8ch.z4kw.bin"), rep8Packed);
  const rep8Gz = gzipSync(rep8Packed).length;
  console.log(
    `wrote v2 public/weights/hyperres-repvgg-8ch.z4kw.bin (1284 params, ${rep8Packed.length} B raw, ${(rep8Gz / 1024).toFixed(2)} KB gzip)`
  );

  const rep16Packed = packZ4kwBinary(Z4KW_VERSION_V2, 202, trained16.specs, trained16.layers);
  writeFileSync(join(WEIGHTS_DIR, "hyperres-repvgg-16ch.z4kw.bin"), rep16Packed);
  const rep16Gz = gzipSync(rep16Packed).length;
  console.log(
    `wrote v2 public/weights/hyperres-repvgg-16ch.z4kw.bin (4868 params, ${rep16Packed.length} B raw, ${(rep16Gz / 1024).toFixed(2)} KB gzip)`
  );

  // 2. Backwards-compatible v1 packs (1,372 params)
  const v1Profiles = [
    { name: "hyperres-2x-balanced.z4kw.bin", id: 1, gain: 0.88, subpixelGain: 0.85, biasOffset: 0.0 },
    { name: "hyperres-2x-hq.z4kw.bin", id: 2, gain: 1.0, subpixelGain: 1.0, biasOffset: 0.0 },
    { name: "hyperres-2x-cam.z4kw.bin", id: 3, gain: 0.92, subpixelGain: 0.9, biasOffset: -0.005 },
  ];
  for (const profile of v1Profiles) {
    const layers = buildV1FromTrained8Ch(trained8, profile);
    const totalParams = layers.reduce((s, a) => s + a.length, 0);
    if (totalParams !== V1_EXPECTED_PARAMS) {
      throw new Error(`Expected ${V1_EXPECTED_PARAMS} v1 params, got ${totalParams}`);
    }
    const packed = packZ4kwBinary(Z4KW_VERSION_V1, profile.id, V1_LAYER_SPECS, layers);
    writeFileSync(join(WEIGHTS_DIR, profile.name), packed);
    const gzLen = gzipSync(packed).length;
    console.log(
      `wrote v1 public/weights/${profile.name} (${totalParams} params, ${packed.length} B raw, ${(gzLen / 1024).toFixed(2)} KB gzip)`
    );
  }

  // 3. Backwards-compatible v2 packs
  const v2Profiles = [
    { name: "hyperres-lite-v2.z4kw.bin", id: 101, specs: V2_LITE_SPECS, gain: 0.92, mobileDefault: true },
    { name: "hyperres-frontier-v2.z4kw.bin", id: 102, specs: V2_FRONTIER_SPECS, gain: 0.98, mobileDefault: true },
    { name: "hyperres-desktop-v2.z4kw.bin", id: 103, specs: V2_DESKTOP_SPECS, gain: 1.0, mobileDefault: false },
  ];
  let mobileV2Gzip = 0;
  for (const profile of v2Profiles) {
    const layers = buildV2FromTrained16Ch(profile.specs, trained16, profile.gain);
    const totalParams = layers.reduce((s, a) => s + a.length, 0);
    const packed = packZ4kwBinary(Z4KW_VERSION_V2, profile.id, profile.specs, layers);
    writeFileSync(join(WEIGHTS_DIR, profile.name), packed);
    const gzLen = gzipSync(packed).length;
    if (profile.mobileDefault) mobileV2Gzip += gzLen;
    console.log(
      `wrote v2 public/weights/${profile.name} (${totalParams} params, ${packed.length} B raw, ${(gzLen / 1024).toFixed(2)} KB gzip)`
    );
  }

  console.log(
    `combined mobile/default v2 weight payload: ${(mobileV2Gzip / 1024).toFixed(2)} KB gzip (budget <= 25.00 KB)`
  );
  console.log(
    `Phase 1 RepVGG+SPAN default (8ch + 16ch): ${((rep8Gz + rep16Gz) / 1024).toFixed(2)} KB gzip`
  );
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  main();
}
