// ─────────────────────────────────────────────────────────────
//  Zenkai Cinema Studio Renderer
//
//  Starts a local render bridge (127.0.0.1:4299) driven by real
//  headless Chromium (launched via `playwright-cli`), rendering:
//    1. zenkai-logo-animation.mp4  (1080×1080 @ 60fps, 6s seamless loop)
//    2. zenkai-launch-film.mp4     (1920×1080 @ 30fps, 18s Full HD film)
//
//  Pairs deterministic Chromium Skia/Canvas2D compositing (real
//  Plus Jakarta Sans typography, real Cinema4D 3D Zenkai logos,
//  real Gaussian frosted glass, luminance-masked chromatic
//  caustics, and 35mm grain) with custom 48kHz stereo cinema
//  audio (lush Major 9th pads, Schroeder stereo reverb, sub-bass
//  swells, air whooshes, and tactile UI glass foley).
// ─────────────────────────────────────────────────────────────

import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const IMG_DIR = resolve(ROOT, "src/assets/images");
const MEDIA_OUT = resolve(ROOT, "public/media");
const ARTIFACTS_OUT = resolve(ROOT, ".aistudio/artifacts/computer_use");
const TMP_BASE = `/tmp/zenkai-cinema-${process.pid}`;
const PORT = 4299;

mkdirSync(MEDIA_OUT, { recursive: true });
mkdirSync(ARTIFACTS_OUT, { recursive: true });
mkdirSync(resolve(TMP_BASE, "logo"), { recursive: true });
mkdirSync(resolve(TMP_BASE, "launch"), { recursive: true });

const LOGO_FILES = {
  obsidian: resolve(IMG_DIR, "zenkai_logo_obsidian_1797161398315.webp"),
  harmony: resolve(IMG_DIR, "zenkai_logo_harmony_1797161394650.jpg"),
  prism: resolve(IMG_DIR, "zenkai_logo_prism_1797161398147.jpg"),
  tide: resolve(IMG_DIR, "zenkai_logo_tide_1797161396469.jpg"),
  dusk: resolve(IMG_DIR, "zenkai_logo_dusk_1797161405179.jpg"),
  sakura: resolve(IMG_DIR, "zenkai_logo_sakura_1797161399373.jpg"),
};

// ─────────────────────────────────────────────────────────────
//  Broadcast 48kHz Stereo WAV Cinema Audio Synthesizer
// ─────────────────────────────────────────────────────────────
function writeStereoWav(filePath, sampleRate, left, right) {
  const n = left.length;
  const dataBytes = n * 4;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16); // PCM
  buf.writeUInt16LE(1, 20); // Linear PCM
  buf.writeUInt16LE(2, 22); // Stereo
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataBytes, 40);

  let off = 44;
  for (let i = 0; i < n; i++) {
    // Soft analog tape saturation limiter
    const l = Math.tanh(left[i] * 0.92);
    const r = Math.tanh(right[i] * 0.92);
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(l * 31500))), off);
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(r * 31500))), off + 2);
    off += 4;
  }
  writeFileSync(filePath, buf);
}

function applyStereoReverb(left, right, sampleRate, wet = 0.28) {
  const n = left.length;
  const outL = new Float32Array(n);
  const outR = new Float32Array(n);
  const delaysL = [1557, 1617, 1491, 1422].map((d) => Math.round((d * sampleRate) / 44100));
  const delaysR = [1580, 1640, 1514, 1445].map((d) => Math.round((d * sampleRate) / 44100));
  const gains = [0.78, 0.75, 0.72, 0.69];

  const runCombs = (input, delays) => {
    const acc = new Float32Array(n);
    for (let c = 0; c < delays.length; c++) {
      const d = delays[c];
      const g = gains[c];
      const ring = new Float32Array(d);
      let idx = 0;
      let lp = 0;
      for (let i = 0; i < n; i++) {
        const y = ring[idx];
        lp = lp * 0.35 + y * 0.65; // warm damped tail
        ring[idx] = input[i] + lp * g;
        acc[i] += y * 0.25;
        idx = (idx + 1) % d;
      }
    }
    return acc;
  };

  const wetL = runCombs(left, delaysL);
  const wetR = runCombs(right, delaysR);
  for (let i = 0; i < n; i++) {
    outL[i] = left[i] * (1 - wet * 0.45) + wetL[i] * wet + wetR[i] * (wet * 0.22);
    outR[i] = right[i] * (1 - wet * 0.45) + wetR[i] * wet + wetL[i] * (wet * 0.22);
  }
  return [outL, outR];
}

function addGlassClick(left, right, sr, timeSec, freq = 1650, amp = 0.22, pan = 0) {
  const start = Math.floor(timeSec * sr);
  const dur = Math.floor(0.095 * sr);
  const gL = amp * Math.cos(((pan + 1) * Math.PI) / 4);
  const gR = amp * Math.sin(((pan + 1) * Math.PI) / 4);
  for (let i = 0; i < dur; i++) {
    const idx = start + i;
    if (idx < 0 || idx >= left.length) continue;
    const t = i / sr;
    const env = Math.exp(-t * 58) * Math.min(1, t / 0.002);
    const sig =
      (Math.sin(2 * Math.PI * freq * t) * 0.65 +
        Math.sin(2 * Math.PI * freq * 2.01 * t) * 0.28 +
        Math.sin(2 * Math.PI * freq * 3.12 * t) * 0.07) *
      env;
    left[idx] += sig * gL;
    right[idx] += sig * gR;
  }
}

function addWhoosh(left, right, sr, centerSec, spanSec = 0.9, amp = 0.14) {
  const start = Math.floor((centerSec - spanSec * 0.5) * sr);
  const dur = Math.floor(spanSec * sr);
  let lpL = 0;
  let lpR = 0;
  let seed = Math.floor(centerSec * 10000) + 1337;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff - 0.5;
  };
  for (let i = 0; i < dur; i++) {
    const idx = start + i;
    if (idx < 0 || idx >= left.length) continue;
    const u = i / dur;
    const env = Math.sin(Math.PI * u) ** 2;
    const cut = 0.02 + 0.14 * Math.sin(Math.PI * u);
    lpL += (rand() - lpL) * cut;
    lpR += (rand() - lpR) * cut;
    const pan = (u - 0.5) * 0.7;
    left[idx] += lpL * env * amp * (1 - pan * 0.35);
    right[idx] += lpR * env * amp * (1 + pan * 0.35);
  }
}

function synthLogoAudio(wavPath) {
  const sr = 48000;
  const dur = 6.0;
  const n = Math.floor(sr * dur);
  const L = new Float32Array(n);
  const R = new Float32Array(n);

  // Seamless 6s dark obsidian cinema chord: D2 + A2 + F#3 + C#4 + E4 (Dmaj9)
  const notes = [
    { f: 73.42, amp: 0.24, detune: 0.22 },
    { f: 146.83, amp: 0.14, detune: 0.35 },
    { f: 220.0, amp: 0.1, detune: 0.45 },
    { f: 277.18, amp: 0.085, detune: 0.55 },
    { f: 329.63, amp: 0.075, detune: 0.65 },
    { f: 554.37, amp: 0.032, detune: 0.9 },
  ];

  for (let i = 0; i < n; i++) {
    const t = i / sr;
    // Seamless swell envelope peaking at mid-loop and gently cross-wrapping
    const loopPhase = (2 * Math.PI * t) / dur;
    const breathe = 0.65 + 0.35 * (0.5 - 0.5 * Math.cos(loopPhase));
    const edgeFade = Math.min(1, t / 0.12, (dur - t) / 0.12);
    let sL = 0;
    let sR = 0;
    for (const note of notes) {
      const fL = note.f - note.detune;
      const fR = note.f + note.detune;
      // Warm soft analog harmonic blend
      const wL = Math.sin(2 * Math.PI * fL * t) * 0.8 + Math.sin(4 * Math.PI * fL * t) * 0.2;
      const wR = Math.sin(2 * Math.PI * fR * t) * 0.8 + Math.sin(4 * Math.PI * fR * t) * 0.2;
      sL += wL * note.amp;
      sR += wR * note.amp;
    }
    // Deep sub-pulse synchronized with caustic pass
    const sub = Math.sin(2 * Math.PI * 55 * t) * 0.16 * (0.55 + 0.45 * Math.sin(loopPhase - 0.6));
    L[i] = (sL * breathe + sub) * edgeFade;
    R[i] = (sR * breathe + sub) * edgeFade;
  }

  addWhoosh(L, R, sr, 2.2, 1.8, 0.18);
  addGlassClick(L, R, sr, 1.9, 1318.5, 0.09, -0.25);
  addGlassClick(L, R, sr, 3.8, 1760.0, 0.07, 0.25);

  const [revL, revR] = applyStereoReverb(L, R, sr, 0.34);
  writeStereoWav(wavPath, sr, revL, revR);
}

function synthLaunchAudio(wavPath) {
  const sr = 48000;
  const dur = 18.0;
  const n = Math.floor(sr * dur);
  const L = new Float32Array(n);
  const R = new Float32Array(n);

  // Uplifting Apple / Wix-Harmony progression:
  // 0.0–3.4: Cmaj9 | 3.4–8.2: Fmaj9 → G6sus4 | 8.2–12.4: Am9 | 12.4–15.2: Fmaj9 | 15.2–18.0: Deep Obsidian C1/G2 resolve
  const sections = [
    { t0: 0.0, t1: 3.4, freqs: [130.81, 196.0, 246.94, 293.66, 329.63], sub: 65.41, bright: 0.25 },
    { t0: 3.4, t1: 6.0, freqs: [174.61, 220.0, 261.63, 329.63, 392.0], sub: 87.31, bright: 0.36 },
    { t0: 6.0, t1: 8.2, freqs: [196.0, 246.94, 293.66, 329.63, 440.0], sub: 98.0, bright: 0.42 },
    { t0: 8.2, t1: 12.4, freqs: [110.0, 164.81, 196.0, 246.94, 329.63], sub: 55.0, bright: 0.32 },
    { t0: 12.4, t1: 15.2, freqs: [174.61, 220.0, 261.63, 329.63, 392.0], sub: 87.31, bright: 0.45 },
    { t0: 15.2, t1: 18.0, freqs: [65.41, 130.81, 196.0, 293.66, 392.0], sub: 49.0, bright: 0.2 },
  ];

  // Smoothly crossfaded stereo chord pads
  for (const sec of sections) {
    const i0 = Math.max(0, Math.floor((sec.t0 - 0.35) * sr));
    const i1 = Math.min(n, Math.floor((sec.t1 + 0.45) * sr));
    for (let i = i0; i < i1; i++) {
      const t = i / sr;
      const fadeIn = Math.max(0, Math.min(1, (t - (sec.t0 - 0.35)) / 0.55));
      const fadeOut = Math.max(0, Math.min(1, (sec.t1 + 0.45 - t) / 0.65));
      const env = fadeIn * fadeIn * fadeOut * fadeOut;
      // Gentle modern electronic pulse (116 BPM subtle pump during active middle acts)
      const pulse =
        t > 3.2 && t < 15.0 ? 0.84 + 0.16 * (0.5 + 0.5 * Math.sin(2 * Math.PI * 1.933 * t)) : 1.0;

      let sL = Math.sin(2 * Math.PI * sec.sub * t) * 0.18;
      let sR = sL;
      for (let k = 0; k < sec.freqs.length; k++) {
        const f = sec.freqs[k];
        const det = 0.25 + k * 0.18;
        const wL =
          Math.sin(2 * Math.PI * (f - det) * t) * 0.78 +
          Math.sin(4 * Math.PI * (f - det) * t) * (0.16 * sec.bright);
        const wR =
          Math.sin(2 * Math.PI * (f + det) * t) * 0.78 +
          Math.sin(4 * Math.PI * (f + det) * t) * (0.16 * sec.bright);
        const gain = 0.085 / (1 + k * 0.14);
        sL += wL * gain;
        sR += wR * gain;
      }
      L[i] += sL * env * pulse;
      R[i] += sR * env * pulse;
    }
  }

  // Gentle crystalline arpeggio notes in Acts 1–4
  const arpNotes = [
    [0.6, 523.25], [1.1, 659.25], [1.6, 783.99], [2.15, 987.77],
    [3.8, 659.25], [4.55, 783.99], [5.3, 880.0], [6.05, 987.77], [6.8, 1046.5], [7.55, 1174.66],
    [8.9, 659.25], [9.5, 783.99], [10.4, 987.77],
    [12.7, 783.99], [13.2, 987.77], [13.7, 1174.66],
    [15.4, 523.25], [15.9, 783.99],
  ];
  for (const [at, freq] of arpNotes) {
    addGlassClick(L, R, sr, at, freq, 0.095, Math.sin(at * 2) * 0.45);
  }

  // Exact scene transition whooshes & UI click foley
  addWhoosh(L, R, sr, 2.0, 0.9, 0.13);
  addWhoosh(L, R, sr, 3.4, 1.0, 0.16);
  addWhoosh(L, R, sr, 8.2, 0.95, 0.16);
  addGlassClick(L, R, sr, 9.75, 2240, 0.17, 0.18); // Search button click
  addWhoosh(L, R, sr, 9.9, 0.85, 0.18); // Player expand
  addWhoosh(L, R, sr, 12.4, 1.0, 0.18);
  addWhoosh(L, R, sr, 15.2, 1.35, 0.24); // Obsidian finale impact

  // Master fade-in & smooth cinema fade-out
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const master = Math.min(1, t / 0.25, (dur - t) / 0.75);
    L[i] *= master;
    R[i] *= master;
  }

  const [revL, revR] = applyStereoReverb(L, R, sr, 0.32);
  writeStereoWav(wavPath, sr, revL, revR);
}

// ─────────────────────────────────────────────────────────────
//  Chromium Deterministic Motion Graphics Studio HTML
// ─────────────────────────────────────────────────────────────
const STUDIO_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Zenkai Cinema Studio</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@300;400;500;600;700;800&display=swap" rel="stylesheet">
<style>
  html, body { margin: 0; padding: 0; background: #000; overflow: hidden; font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, sans-serif; }
  canvas { display: block; }
  #status { position: fixed; top: 12px; left: 12px; color: #7aaeff; font: 600 13px/1.4 monospace; z-index: 99; }
</style>
</head>
<body>
<div id="status">Initializing Cinema Studio...</div>
<canvas id="stage"></canvas>
<script>
const FONT = "'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;
const invLerp = (a, b, v) => clamp((v - a) / (b - a));
const easeOutExpo = (t) => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * clamp(t)));
const easeOutCubic = (t) => 1 - Math.pow(1 - clamp(t), 3);
const easeInOutCubic = (t) => {
  t = clamp(t);
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
};
const easeSpring = (t) => {
  t = clamp(t);
  if (t === 0 || t === 1) return t;
  return 1 - Math.exp(-7.2 * t) * Math.cos(9.5 * t);
};

function mixRgb(c1, c2, t) {
  return [
    Math.round(lerp(c1[0], c2[0], t)),
    Math.round(lerp(c1[1], c2[1], t)),
    Math.round(lerp(c1[2], c2[2], t)),
  ];
}
const rgbStr = (c, a = 1) => "rgba(" + c[0] + "," + c[1] + "," + c[2] + "," + a + ")";

function loadImage(url) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => res(img);
    img.onerror = () => rej(new Error("Failed to load " + url));
    img.src = url;
  });
}

// Create a pre-baked 35mm fine film grain tile to eliminate H.264 dark-gradient banding
function makeGrainPattern(ctx) {
  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 256;
  const g = c.getContext("2d");
  const img = g.createImageData(256, 256);
  let s = 42191;
  for (let i = 0; i < img.data.length; i += 4) {
    s = (s * 1664525 + 1013904223) >>> 0;
    const v = (s >>> 24) & 255;
    img.data[i] = v;
    img.data[i + 1] = v;
    img.data[i + 2] = v;
    img.data[i + 3] = 14;
  }
  g.putImageData(img, 0, 0);
  return ctx.createPattern(c, "repeat");
}

// Build an alpha-masked version of the Obsidian 3D Z so optical light caustics ONLY hit metallic bevels!
function buildObsidianMask(img) {
  const c = document.createElement("canvas");
  c.width = 512;
  c.height = 512;
  const g = c.getContext("2d");
  g.drawImage(img, 0, 0, 512, 512);
  const data = g.getImageData(0, 0, 512, 512);
  const d = data.data;
  for (let i = 0; i < d.length; i += 4) {
    const lum = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    // Pure black background (lum < 14) becomes alpha 0; bright bevels catch full caustics!
    const alpha = clamp((lum - 12) / 95) * 255;
    d[i] = 255;
    d[i + 1] = 255;
    d[i + 2] = 255;
    d[i + 3] = Math.round(alpha);
  }
  g.putImageData(data, 0, 0);
  return c;
}

// Rounded squircle helper
function drawSquircleImage(ctx, img, cx, cy, size, radiusRatio = 0.24, zoom = 1.04) {
  const x = cx - size * 0.5;
  const y = cy - size * 0.5;
  const r = size * radiusRatio;
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(x, y, size, size, r);
  ctx.clip();
  const dw = size * zoom;
  ctx.drawImage(img, cx - dw * 0.5, cy - dw * 0.5, dw, dw);
  ctx.restore();
}

// ═════════════════════════════════════════════════════════════
//  VIDEO 1: LIQUID-CHROME Z LOOP (1080×1080 @ 60fps, 6.0s)
// ═════════════════════════════════════════════════════════════
function renderLogoFrame(ctx, W, H, t, dur, assets, grain, obsMask, causticBuf) {
  const phase = (t / dur) * Math.PI * 2; // Seamless 0 → 2π loop!
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, W, H);

  const cx = W * 0.5;
  const cy = H * 0.5;

  // 1. Subtle orbiting dark-studio volumetric cobalt & amber back-glow
  const gx1 = cx + Math.cos(phase - 0.5) * 190;
  const gy1 = cy + Math.sin(phase - 0.5) * 130;
  const bgCobalt = ctx.createRadialGradient(gx1, gy1, 10, gx1, gy1, 460);
  bgCobalt.addColorStop(0, "rgba(37, 99, 235, 0.24)");
  bgCobalt.addColorStop(0.55, "rgba(56, 189, 248, 0.06)");
  bgCobalt.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = bgCobalt;
  ctx.fillRect(0, 0, W, H);

  const gx2 = cx - Math.cos(phase - 0.5) * 180;
  const gy2 = cy - Math.sin(phase - 0.5) * 120;
  const bgAmber = ctx.createRadialGradient(gx2, gy2, 10, gx2, gy2, 420);
  bgAmber.addColorStop(0, "rgba(255, 108, 22, 0.2)");
  bgAmber.addColorStop(0.55, "rgba(255, 68, 0, 0.05)");
  bgAmber.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = bgAmber;
  ctx.fillRect(0, 0, W, H);

  // 2. Sculpted 3D Liquid-Chrome Z Emblem with gentle floating camera breathe
  const breathe = 1.0 + 0.022 * Math.sin(phase);
  const tilt = Math.sin(phase) * 0.018;
  const imgSize = 860 * breathe;

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(tilt);

  // Draw real Cinema4D Obsidian Z seamlessly over volumetric cobalt/amber glow (zero square edge!)
  ctx.save();
  ctx.globalCompositeOperation = "lighten";
  ctx.drawImage(assets.obsidian, -imgSize * 0.5, -imgSize * 0.5, imgSize, imgSize);
  ctx.restore();

  // 3. Luminance-masked sweeping chromatic dispersion caustics (hits ONLY the 3D Z bevels!)
  const cg = causticBuf.getContext("2d");
  cg.clearRect(0, 0, 512, 512);
  cg.globalCompositeOperation = "source-over";

  // Primary diagonal dispersion wave looping smoothly across the Z
  const sweep = ((t / dur) * 2.0) % 1.0; // Two crisp sweeps per 6s loop
  const sx = -180 + sweep * 880;
  cg.save();
  cg.translate(sx, 256);
  cg.rotate(0.46 + 0.08 * Math.sin(phase));
  const grad1 = cg.createLinearGradient(-150, 0, 150, 0);
  grad1.addColorStop(0.0, "rgba(0,0,0,0)");
  grad1.addColorStop(0.22, "rgba(37, 99, 235, 0.85)");
  grad1.addColorStop(0.38, "rgba(125, 211, 252, 0.95)");
  grad1.addColorStop(0.50, "rgba(255, 255, 255, 1.0)");
  grad1.addColorStop(0.62, "rgba(255, 168, 56, 0.95)");
  grad1.addColorStop(0.78, "rgba(255, 66, 8, 0.82)");
  grad1.addColorStop(1.0, "rgba(0,0,0,0)");
  cg.fillStyle = grad1;
  cg.fillRect(-160, -420, 320, 840);
  cg.restore();

  // Secondary counter-caustic shimmer
  const sweep2 = ((t / dur) * 1.0 + 0.45) % 1.0;
  const sx2 = 660 - sweep2 * 820;
  cg.save();
  cg.translate(sx2, 256);
  cg.rotate(-0.55);
  const grad2 = cg.createLinearGradient(-110, 0, 110, 0);
  grad2.addColorStop(0, "rgba(0,0,0,0)");
  grad2.addColorStop(0.35, "rgba(255, 118, 28, 0.65)");
  grad2.addColorStop(0.5, "rgba(255, 255, 255, 0.85)");
  grad2.addColorStop(0.65, "rgba(96, 165, 250, 0.7)");
  grad2.addColorStop(1, "rgba(0,0,0,0)");
  cg.globalCompositeOperation = "lighter";
  cg.fillStyle = grad2;
  cg.fillRect(-120, -400, 240, 800);
  cg.restore();

  // Clip caustics strictly to the 3D metallic Z bevel mask!
  cg.globalCompositeOperation = "destination-in";
  cg.drawImage(obsMask, 0, 0);

  // Composite masked caustics onto the 3D Z using screen + subtle additive glow
  ctx.save();
  ctx.globalCompositeOperation = "screen";
  ctx.globalAlpha = 0.82;
  ctx.drawImage(causticBuf, -imgSize * 0.5, -imgSize * 0.5, imgSize, imgSize);
  ctx.restore();

  // 4. Precision diamond optical specular star-glints at bevel vertices
  const drawGlint = (gx, gy, intensity, radius) => {
    if (intensity <= 0.02) return;
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    ctx.globalAlpha = intensity;
    const rad = ctx.createRadialGradient(gx, gy, 0, gx, gy, radius);
    rad.addColorStop(0, "rgba(255,255,255,1)");
    rad.addColorStop(0.22, "rgba(186,230,253,0.65)");
    rad.addColorStop(0.55, "rgba(255,146,56,0.2)");
    rad.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = rad;
    ctx.beginPath();
    ctx.arc(gx, gy, radius, 0, Math.PI * 2);
    ctx.fill();
    // Fine anamorphic horizontal optical streak
    const streak = ctx.createLinearGradient(gx - radius * 2.1, gy, gx + radius * 2.1, gy);
    streak.addColorStop(0, "rgba(255,255,255,0)");
    streak.addColorStop(0.5, "rgba(255,255,255,0.85)");
    streak.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = streak;
    ctx.fillRect(gx - radius * 2.1, gy - 1.5, radius * 4.2, 3);
    ctx.restore();
  };

  const g1 = Math.pow(Math.max(0, Math.sin(phase * 2 - 0.6)), 6);
  const g2 = Math.pow(Math.max(0, Math.sin(phase * 2 + 1.5)), 6);
  drawGlint(238 * breathe, -264 * breathe, g1 * 0.9, 54);
  drawGlint(-236 * breathe, 266 * breathe, g2 * 0.85, 48);

  ctx.restore();

  // 5. Fine 35mm cinema grain pass (subtle texture + zero banding)
  ctx.save();
  ctx.globalCompositeOperation = "overlay";
  ctx.globalAlpha = 0.22;
  ctx.fillStyle = grain;
  ctx.fillRect(0, 0, W, H);
  ctx.restore();
}

// ═════════════════════════════════════════════════════════════
//  VIDEO 2: ZENKAI LAUNCH FILM (1920×1080 Full HD @ 30fps, 18s)
// ═════════════════════════════════════════════════════════════
const THEMES = [
  {
    id: "harmony",
    name: "Harmony",
    edition: "Frosted Pearl",
    light: true,
    base: [232, 241, 255],
    blobs: [
      { c: [148, 198, 255], a: 0.72, x: 0.22, y: 0.24, r: 0.56 },
      { c: [164, 244, 224], a: 0.64, x: 0.8, y: 0.78, r: 0.54 },
      { c: [196, 188, 255], a: 0.6, x: 0.78, y: 0.22, r: 0.5 },
      { c: [152, 234, 255], a: 0.52, x: 0.24, y: 0.82, r: 0.48 },
    ],
    dot: "#2563eb",
  },
  {
    id: "prism",
    name: "Prism",
    edition: "Dichroic Crystal",
    light: false,
    base: [10, 15, 42],
    blobs: [
      { c: [56, 189, 248], a: 0.45, x: 0.22, y: 0.28, r: 0.52 },
      { c: [168, 85, 247], a: 0.44, x: 0.78, y: 0.24, r: 0.52 },
      { c: [45, 212, 191], a: 0.34, x: 0.58, y: 0.82, r: 0.48 },
    ],
    dot: "#38bdf8",
  },
  {
    id: "obsidian",
    name: "Obsidian",
    edition: "Liquid Chrome",
    light: false,
    base: [4, 5, 10],
    blobs: [
      { c: [37, 99, 235], a: 0.36, x: 0.26, y: 0.32, r: 0.48 },
      { c: [255, 106, 20], a: 0.3, x: 0.74, y: 0.7, r: 0.46 },
    ],
    dot: "#7aaeff",
  },
  {
    id: "tide",
    name: "Tide",
    edition: "Abyssal Sea-Glass",
    light: false,
    base: [9, 26, 40],
    blobs: [
      { c: [32, 118, 146], a: 0.46, x: 0.25, y: 0.3, r: 0.54 },
      { c: [217, 167, 140], a: 0.32, x: 0.78, y: 0.74, r: 0.46 },
    ],
    dot: "#7ad7e4",
  },
  {
    id: "dusk",
    name: "Dusk",
    edition: "Amethyst Metal",
    light: false,
    base: [16, 22, 46],
    blobs: [
      { c: [112, 92, 168], a: 0.44, x: 0.3, y: 0.26, r: 0.52 },
      { c: [204, 134, 138], a: 0.34, x: 0.74, y: 0.74, r: 0.48 },
    ],
    dot: "#c4b5fd",
  },
  {
    id: "sakura",
    name: "Sakura",
    edition: "Rose Quartz",
    light: false,
    base: [30, 18, 50],
    blobs: [
      { c: [168, 120, 240], a: 0.5, x: 0.25, y: 0.25, r: 0.52 },
      { c: [248, 166, 136], a: 0.46, x: 0.78, y: 0.78, r: 0.5 },
    ],
    dot: "#f9b4cb",
  },
];

function paintFluidMesh(ctx, W, H, t, themeA, themeB, blend) {
  const base = mixRgb(themeA.base, themeB.base, blend);
  ctx.fillStyle = rgbStr(base, 1);
  ctx.fillRect(0, 0, W, H);

  const paintThemeBlobs = (th, weight) => {
    if (weight <= 0.005) return;
    for (let i = 0; i < th.blobs.length; i++) {
      const b = th.blobs[i];
      const dx = Math.sin(t * 0.65 + i * 2.1) * 0.065;
      const dy = Math.cos(t * 0.52 + i * 1.7) * 0.055;
      const gx = (b.x + dx) * W;
      const gy = (b.y + dy) * H;
      const rad = b.r * Math.max(W, H);
      const grad = ctx.createRadialGradient(gx, gy, 0, gx, gy, rad);
      grad.addColorStop(0, rgbStr(b.c, b.a * weight));
      grad.addColorStop(0.55, rgbStr(b.c, b.a * weight * 0.32));
      grad.addColorStop(1, rgbStr(b.c, 0));
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, W, H);
    }
  };
  paintThemeBlobs(themeA, 1 - blend);
  paintThemeBlobs(themeB, blend);
}

function drawCursor(ctx, x, y, press = 0) {
  ctx.save();
  ctx.translate(x, y);
  const s = 1 - press * 0.14;
  ctx.scale(s, s);
  ctx.shadowColor = "rgba(0,0,0,0.34)";
  ctx.shadowBlur = 16;
  ctx.shadowOffsetY = 6;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(0, 32);
  ctx.lineTo(8.5, 24.5);
  ctx.lineTo(15.5, 37);
  ctx.lineTo(20.5, 34.5);
  ctx.lineTo(13.5, 21.8);
  ctx.lineTo(24, 21.2);
  ctx.closePath();
  ctx.fillStyle = "#0b1120";
  ctx.fill();
  ctx.lineWidth = 2.4;
  ctx.strokeStyle = "#ffffff";
  ctx.stroke();
  ctx.restore();
}

function renderLaunchFrame(ctx, W, H, t, assets, grain, obsMask, causticBuf) {
  ctx.clearRect(0, 0, W, H);

  // ── ACT I (0.0 → 3.4s): Editorial Harmony Opening ──────────
  if (t < 3.4) {
    paintFluidMesh(ctx, W, H, t, THEMES[0], THEMES[0], 0);

    // Phase 1A (0.0 → 1.85s): Kinetic editorial headline
    const p1In = easeOutExpo(invLerp(0.08, 0.95, t));
    const p1Out = easeInOutCubic(invLerp(1.55, 2.05, t));
    const a1 = p1In * (1 - p1Out);

    if (a1 > 0.005) {
      ctx.save();
      ctx.globalAlpha = a1;
      const blurPx = (1 - p1In) * 14 + p1Out * 10;
      if (blurPx > 0.4) ctx.filter = "blur(" + blurPx.toFixed(1) + "px)";
      const yShift = (1 - p1In) * 34 - p1Out * 28;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";

      ctx.font = "400 44px " + FONT;
      ctx.fillStyle = "rgba(15, 23, 42, 0.68)";
      ctx.fillText("Meet the next generation of anime cinema", W * 0.5, H * 0.45 + yShift);

      const subIn = easeOutExpo(invLerp(0.45, 1.25, t));
      ctx.globalAlpha = a1 * subIn;
      ctx.font = "700 84px " + FONT;
      ctx.fillStyle = "#0b1224";
      ctx.fillText("Pure speed. Pure craft.", W * 0.5, H * 0.555 + yShift + (1 - subIn) * 20);
      ctx.restore();
    }

    // Phase 1B (1.85 → 3.4s): Frosted Pearl Liquid Glass Pill + Harmony 3D Z + zenkai.
    const p2In = easeOutExpo(invLerp(1.85, 2.65, t));
    const p2Out = easeInOutCubic(invLerp(3.0, 3.4, t));
    const a2 = p2In * (1 - p2Out);

    if (a2 > 0.005) {
      ctx.save();
      ctx.globalAlpha = a2;
      const sc = lerp(0.88, 1.0, p2In) * lerp(1.0, 1.06, p2Out);
      ctx.translate(W * 0.5, H * 0.5);
      ctx.scale(sc, sc);

      // Luminous frosted Liquid Glass capsule
      ctx.shadowColor = "rgba(38, 72, 148, 0.16)";
      ctx.shadowBlur = 70;
      ctx.shadowOffsetY = 24;
      ctx.fillStyle = "rgba(255, 255, 255, 0.66)";
      ctx.beginPath();
      ctx.roundRect(-295, -92, 590, 184, 92);
      ctx.fill();

      ctx.shadowColor = "transparent";
      const rim = ctx.createLinearGradient(-295, -92, 295, 92);
      rim.addColorStop(0, "rgba(255,255,255,0.95)");
      rim.addColorStop(0.5, "rgba(255,255,255,0.4)");
      rim.addColorStop(1, "rgba(180,220,255,0.85)");
      ctx.lineWidth = 2.2;
      ctx.strokeStyle = rim;
      ctx.stroke();

      // Bespoke Harmony Frosted Pearl 3D Z emblem
      ctx.save();
      ctx.shadowColor = "rgba(37, 99, 235, 0.22)";
      ctx.shadowBlur = 24;
      ctx.shadowOffsetY = 8;
      drawSquircleImage(ctx, assets.harmony, -172, 0, 118, 0.26, 1.06);
      ctx.restore();
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = "rgba(255,255,255,0.85)";
      ctx.beginPath();
      ctx.roundRect(-231, -59, 118, 118, 30);
      ctx.stroke();

      // Clean geometric wordmark
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.font = "800 84px " + FONT;
      ctx.fillStyle = "#0b1224";
      ctx.fillText("zenkai", -86, 4);
      const w = ctx.measureText("zenkai").width;
      ctx.fillStyle = "#2563eb";
      ctx.fillText(".", -86 + w + 2, 4);

      ctx.restore();
    }
  }

  // ── ACT II (3.4 → 8.2s): Adaptive Identity — 6 Wallpapers, 6 Bespoke 3D Logos ──
  else if (t < 8.2) {
    const local = t - 3.4; // 0 → 4.8s
    const dur = 4.8;
    // Smoothly sweep active index across all 6 editions (0 → 5)
    const rawPos = clamp((local - 0.15) / (dur - 0.55), 0, 1) * 5;
    // Gentle detent dwell near each edition center for readable luxury pacing
    const idxFloor = Math.min(4, Math.floor(rawPos));
    const frac = easeInOutCubic(rawPos - idxFloor);
    const activePos = idxFloor + frac;

    const themeA = THEMES[idxFloor];
    const themeB = THEMES[Math.min(5, idxFloor + 1)];
    paintFluidMesh(ctx, W, H, t, themeA, themeB, frac);

    const enter = easeOutExpo(invLerp(0.0, 0.55, local));
    const exit = easeInOutCubic(invLerp(4.35, 4.8, local));
    const alpha = enter * (1 - exit);

    // Light vs Dark text contrast seamlessly interpolated
    const lightAmt = lerp(themeA.light ? 1 : 0, themeB.light ? 1 : 0, frac);
    const inkPrimary = mixRgb([248, 250, 252], [11, 18, 36], lightAmt);
    const inkMuted = mixRgb([178, 194, 224], [51, 65, 95], lightAmt);

    ctx.save();
    ctx.globalAlpha = alpha;

    // Top editorial headline
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = "600 22px " + FONT;
    ctx.fillStyle = rgbStr(inkMuted, 0.85);
    ctx.fillText("ADAPTIVE IDENTITY", W * 0.5, 138);

    ctx.font = "700 62px " + FONT;
    ctx.fillStyle = rgbStr(inkPrimary, 1);
    ctx.fillText("Six worlds. Six bespoke marks.", W * 0.5, 206);

    // Carousel of all 6 real 3D Zenkai Logos sliding smoothly
    const spacing = 420;
    const centerY = 550;
    // Render outer items first, centered hero item last (true depth z-order!)
    const order = THEMES.map((th, i) => ({ th, i, dist: Math.abs(i - activePos) })).sort(
      (a, b) => b.dist - a.dist
    );

    for (const { th, i, dist } of order) {
      const offset = (i - activePos) * spacing;
      const cx = W * 0.5 + offset;
      if (cx < -320 || cx > W + 320) continue;

      const focus = clamp(1 - dist * 0.65);
      const cardSize = lerp(240, 368, easeOutCubic(focus));
      const yLift = lerp(26, 0, focus);
      const itemAlpha = lerp(0.32, 1.0, easeOutCubic(focus));

      ctx.save();
      ctx.globalAlpha = alpha * itemAlpha;

      // Ambient shadow & glow behind centered emblem
      ctx.shadowColor = th.light ? "rgba(30, 58, 138, 0.24)" : "rgba(0, 0, 0, 0.68)";
      ctx.shadowBlur = lerp(30, 72, focus);
      ctx.shadowOffsetY = lerp(12, 28, focus);

      // Draw crisp rounded squircle 3D logo
      drawSquircleImage(ctx, assets[th.id], cx, centerY + yLift, cardSize, 0.24, 1.04);

      // Specular glass border
      ctx.shadowColor = "transparent";
      ctx.beginPath();
      ctx.roundRect(
        cx - cardSize * 0.5,
        centerY + yLift - cardSize * 0.5,
        cardSize,
        cardSize,
        cardSize * 0.24
      );
      ctx.lineWidth = focus > 0.7 ? 2.6 : 1.5;
      ctx.strokeStyle =
        focus > 0.7 ? "rgba(255,255,255,0.78)" : "rgba(255,255,255,0.25)";
      ctx.stroke();

      // Subtle diagonal specular reflection on the focused 3D emblem
      if (focus > 0.55) {
        ctx.save();
        ctx.clip();
        ctx.globalCompositeOperation = "screen";
        const glintX = cx + ((i - activePos) * 280);
        const sg = ctx.createLinearGradient(glintX - 140, centerY - 200, glintX + 140, centerY + 200);
        sg.addColorStop(0, "rgba(255,255,255,0)");
        sg.addColorStop(0.5, "rgba(255,255,255,0.22)");
        sg.addColorStop(1, "rgba(255,255,255,0)");
        ctx.fillStyle = sg;
        ctx.fillRect(cx - cardSize, centerY - cardSize, cardSize * 2, cardSize * 2);
        ctx.restore();
      }
      ctx.restore();
    }

    // Active edition editorial caption + quiet dot pagination
    const nearest = THEMES[Math.round(activePos)];
    ctx.font = "700 34px " + FONT;
    ctx.fillStyle = rgbStr(inkPrimary, 1);
    ctx.fillText(nearest.name + "  ·  " + nearest.edition, W * 0.5, 838);

    // 6-edition minimal progress indicator dots
    for (let i = 0; i < 6; i++) {
      const dx = W * 0.5 + (i - 2.5) * 32;
      const isAct = Math.abs(i - activePos) < 0.5;
      ctx.fillStyle = isAct ? rgbStr(inkPrimary, 0.95) : rgbStr(inkMuted, 0.34);
      ctx.beginPath();
      ctx.roundRect(dx - (isAct ? 14 : 4), 894, isAct ? 28 : 8, 8, 4);
      ctx.fill();
    }
    ctx.restore();
  }

  // ── ACT III (8.2 → 12.4s): Instant Search → Continuous Morph into Ad-Free Cinema Player ──
  else if (t < 12.4) {
    const local = t - 8.2; // 0 → 4.2s
    const morph = easeInOutCubic(invLerp(1.65, 2.35, local));

    // Backdrop glides from airy Harmony into dark ambient cinema theater as player expands
    paintFluidMesh(ctx, W, H, t, THEMES[0], THEMES[2], morph);

    // Search UI phase (visible before morph finishes)
    const searchAlpha = easeOutExpo(invLerp(0.0, 0.45, local)) * (1 - clamp(morph * 1.45));
    if (searchAlpha > 0.01) {
      ctx.save();
      ctx.globalAlpha = searchAlpha;
      const lift = (1 - easeOutExpo(invLerp(0.0, 0.5, local))) * 30 - morph * 60;

      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.font = "700 66px " + FONT;
      ctx.fillStyle = "#0b1224";
      ctx.fillText("Instant search. Instant stream.", W * 0.5, 345 + lift);

      // Frosted Liquid Glass Search Bar
      const bx = W * 0.5 - 480;
      const by = 468 + lift;
      const bw = 960;
      const bh = 114;

      ctx.shadowColor = "rgba(30, 58, 138, 0.16)";
      ctx.shadowBlur = 64;
      ctx.shadowOffsetY = 22;
      ctx.fillStyle = "rgba(255, 255, 255, 0.84)";
      ctx.beginPath();
      ctx.roundRect(bx, by, bw, bh, 57);
      ctx.fill();
      ctx.shadowColor = "transparent";
      ctx.lineWidth = 2;
      ctx.strokeStyle = "rgba(255,255,255,0.95)";
      ctx.stroke();

      // Search magnifier icon
      ctx.strokeStyle = "#475569";
      ctx.lineWidth = 3.2;
      ctx.beginPath();
      ctx.arc(bx + 54, by + 55, 13, 0, Math.PI * 2);
      ctx.moveTo(bx + 64, by + 65);
      ctx.lineTo(bx + 74, by + 75);
      ctx.stroke();

      // Natural typing text
      const query = "Sousou no Frieren — Ep 01";
      const chars = Math.floor(easeOutCubic(invLerp(0.18, 1.12, local)) * query.length);
      const typed = query.slice(0, chars);
      ctx.textAlign = "left";
      ctx.font = "500 32px " + FONT;
      ctx.fillStyle = "#0f172a";
      ctx.fillText(typed, bx + 98, by + 59);

      // Blinking cursor caret
      if (chars < query.length || Math.floor(local * 4) % 2 === 0) {
        const tw = ctx.measureText(typed).width;
        ctx.fillStyle = "#2563eb";
        ctx.fillRect(bx + 102 + tw, by + 37, 3, 42);
      }

      // Watch CTA pill inside bar
      const press = Math.sin(invLerp(1.42, 1.66, local) * Math.PI);
      const btnScale = 1 - press * 0.05;
      ctx.save();
      ctx.translate(bx + bw - 122, by + 57);
      ctx.scale(btnScale, btnScale);
      ctx.fillStyle = press > 0.2 ? "#1d4ed8" : "#0f172a";
      ctx.beginPath();
      ctx.roundRect(-102, -38, 204, 76, 38);
      ctx.fill();
      ctx.textAlign = "center";
      ctx.font = "600 26px " + FONT;
      ctx.fillStyle = "#ffffff";
      ctx.fillText("Watch", 0, 2);
      ctx.restore();

      // Animated pointer gliding naturally to click Watch
      const curT = easeOutExpo(invLerp(0.75, 1.44, local));
      const curX = lerp(W * 0.64, bx + bw - 115, curT);
      const curY = lerp(740, by + 60, curT);
      if (local > 0.72) drawCursor(ctx, curX, curY, press);
      ctx.restore();
    }

    // Expanding Own Player Cinema Theater (1.65s → 4.2s)
    if (morph > 0.01) {
      const exitP = easeInOutCubic(invLerp(3.75, 4.2, local));
      ctx.save();
      ctx.globalAlpha = clamp(morph * 1.35) * (1 - exitP);

      const pw = lerp(960, 1480, morph);
      const ph = lerp(114, 832, morph);
      const px = (W - pw) * 0.5;
      const py = (H - ph) * 0.5 + lerp(40, 0, morph);
      const rad = lerp(57, 34, morph);

      // Soft ambient cinema glow around player
      const amb = ctx.createRadialGradient(W * 0.5, H * 0.5, 120, W * 0.5, H * 0.5, 920);
      amb.addColorStop(0, "rgba(59, 130, 246, 0.34)");
      amb.addColorStop(0.55, "rgba(139, 92, 246, 0.14)");
      amb.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = amb;
      ctx.fillRect(0, 0, W, H);

      ctx.shadowColor = "rgba(0,0,0,0.72)";
      ctx.shadowBlur = 90;
      ctx.shadowOffsetY = 30;
      ctx.beginPath();
      ctx.roundRect(px, py, pw, ph, rad);
      ctx.fillStyle = "#070b16";
      ctx.fill();
      ctx.shadowColor = "transparent";

      ctx.save();
      ctx.clip();

      // Atmospheric painted twilight anime cinema scene inside player
      const sky = ctx.createLinearGradient(px, py, px + pw, py + ph);
      sky.addColorStop(0, "#0b1530");
      sky.addColorStop(0.45, "#192d5c");
      sky.addColorStop(0.78, "#293566");
      sky.addColorStop(1, "#0d1020");
      ctx.fillStyle = sky;
      ctx.fillRect(px, py, pw, ph);

      // Luminous starlight aurora arc across the player frame
      const arcG = ctx.createRadialGradient(
        px + pw * 0.62,
        py + ph * 0.34,
        10,
        px + pw * 0.62,
        py + ph * 0.34,
        pw * 0.55
      );
      arcG.addColorStop(0, "rgba(147, 197, 253, 0.42)");
      arcG.addColorStop(0.45, "rgba(167, 139, 250, 0.18)");
      arcG.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = arcG;
      ctx.fillRect(px, py, pw, ph);

      // Distant glowing shooting star streaks (subtle anime cinema motion)
      const starT = local - 1.65;
      for (let s = 0; s < 5; s++) {
        const sx = px + ((0.18 + s * 0.19 + starT * 0.08) % 1.0) * pw;
        const sy = py + (0.16 + (s % 3) * 0.14 + starT * 0.03) * ph;
        const sg = ctx.createLinearGradient(sx - 90, sy - 24, sx, sy);
        sg.addColorStop(0, "rgba(255,255,255,0)");
        sg.addColorStop(1, "rgba(224,242,254,0.65)");
        ctx.strokeStyle = sg;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(sx - 90, sy - 24);
        ctx.lineTo(sx, sy);
        ctx.stroke();
      }

      // Bottom measured contrast scrim for controls
      const scrim = ctx.createLinearGradient(px, py + ph - 260, px, py + ph);
      scrim.addColorStop(0, "rgba(4,6,14,0)");
      scrim.addColorStop(1, "rgba(4,6,14,0.88)");
      ctx.fillStyle = scrim;
      ctx.fillRect(px, py + ph - 260, pw, 260);

      // Inside player HUD elements (appear once expanded)
      const hudA = easeOutCubic(invLerp(0.55, 1.0, morph));
      ctx.globalAlpha = alphaSafe(hudA * (1 - exitP));

      // Top quiet metadata (no clunky badges — clean typography!)
      drawSquircleImage(ctx, assets.obsidian, px + 56, py + 52, 42, 0.26, 1.04);
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.font = "600 22px " + FONT;
      ctx.fillStyle = "#ffffff";
      ctx.fillText("Sousou no Frieren", px + 92, py + 44);
      ctx.font = "500 16px " + FONT;
      ctx.fillStyle = "rgba(203, 213, 225, 0.72)";
      ctx.fillText("Episode 01  ·  1080p Direct HLS  ·  Zero Ads", px + 92, py + 68);

      // Center Cinema Vector-Stroked Subtitle (matching Zenkai Subtitle Studio default!)
      ctx.textAlign = "center";
      ctx.font = "700 42px " + FONT;
      ctx.lineWidth = 7;
      ctx.lineJoin = "round";
      ctx.strokeStyle = "rgba(0, 0, 0, 0.9)";
      const subLine = "“The journey itself was the magic all along.”";
      ctx.strokeText(subLine, px + pw * 0.5, py + ph - 178);
      ctx.fillStyle = "#ffffff";
      ctx.fillText(subLine, px + pw * 0.5, py + ph - 178);

      // Clean timeline scrubber
      const trackX = px + 54;
      const trackW = pw - 108;
      const trackY = py + ph - 88;
      const prog = lerp(0.22, 0.48, clamp((local - 1.8) / 2.2));
      ctx.fillStyle = "rgba(255,255,255,0.22)";
      ctx.beginPath();
      ctx.roundRect(trackX, trackY, trackW, 6, 3);
      ctx.fill();

      const fillG = ctx.createLinearGradient(trackX, trackY, trackX + trackW * prog, trackY);
      fillG.addColorStop(0, "#60a5fa");
      fillG.addColorStop(1, "#e0f2fe");
      ctx.fillStyle = fillG;
      ctx.beginPath();
      ctx.roundRect(trackX, trackY, trackW * prog, 6, 3);
      ctx.fill();

      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(trackX + trackW * prog, trackY + 3, 9, 0, Math.PI * 2);
      ctx.fill();

      ctx.textAlign = "left";
      ctx.font = "600 17px " + FONT;
      ctx.fillStyle = "rgba(226, 232, 240, 0.85)";
      ctx.fillText("06:14  /  24:10", trackX, trackY + 38);

      // Right quiet interactive Skip Intro glass button
      ctx.fillStyle = "rgba(255, 255, 255, 0.14)";
      ctx.beginPath();
      ctx.roundRect(px + pw - 216, py + ph - 66, 162, 42, 21);
      ctx.fill();
      ctx.strokeStyle = "rgba(255,255,255,0.28)";
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.textAlign = "center";
      ctx.font = "600 16px " + FONT;
      ctx.fillStyle = "#ffffff";
      ctx.fillText("Skip Intro  →", px + pw - 135, py + ph - 44);

      ctx.restore(); // end player clip

      // Crisp 1px optical player frame rim
      ctx.beginPath();
      ctx.roundRect(px, py, pw, ph, rad);
      ctx.lineWidth = 2;
      ctx.strokeStyle = "rgba(255, 255, 255, 0.22)";
      ctx.stroke();

      ctx.restore();
    }
  }

  // ── ACT IV (12.4 → 15.2s): Engineered for Speed (Clean 3-Tile Obsidian Bento) ──
  else if (t < 15.2) {
    const local = t - 12.4; // 0 → 2.8s
    paintFluidMesh(ctx, W, H, t, THEMES[2], THEMES[2], 0);
    const enter = easeOutExpo(invLerp(0.0, 0.45, local));
    const exit = easeInOutCubic(invLerp(2.35, 2.8, local));
    const alpha = enter * (1 - exit);

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = "600 20px " + FONT;
    ctx.fillStyle = "rgba(148, 163, 184, 0.88)";
    ctx.fillText("ENGINEERED FOR ZERO FRICTION", W * 0.5, 168);

    ctx.font = "700 64px " + FONT;
    ctx.fillStyle = "#ffffff";
    ctx.fillText("Built for pure speed.", W * 0.5, 240);

    const tiles = [
      { title: "16× Turbo MP4", sub: "Parallel segment muxing · Direct MP4 save", delay: 0.05 },
      { title: "Complete OSTs", sub: "Full-length Openings & Endings · Instant save", delay: 0.22 },
      { title: "Zero-Ad Shield", sub: "Multi-server parallel race · Own Player", delay: 0.39 },
    ];

    const cardW = 472;
    const cardH = 490;
    const gap = 36;
    const startX = (W - (cardW * 3 + gap * 2)) * 0.5;
    const cardY = 356;

    for (let i = 0; i < 3; i++) {
      const tile = tiles[i];
      const p = easeOutExpo(invLerp(tile.delay, tile.delay + 0.65, local));
      const x = startX + i * (cardW + gap);
      const y = cardY + (1 - p) * 44;

      ctx.save();
      ctx.globalAlpha = alpha * p;
      ctx.fillStyle = "rgba(15, 20, 34, 0.78)";
      ctx.beginPath();
      ctx.roundRect(x, y, cardW, cardH, 30);
      ctx.fill();

      const brd = ctx.createLinearGradient(x, y, x, y + cardH);
      brd.addColorStop(0, "rgba(255,255,255,0.26)");
      brd.addColorStop(1, "rgba(255,255,255,0.05)");
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = brd;
      ctx.stroke();

      // Custom crisp visual per tile
      if (i === 0) {
        // Turbo MP4 animated progress ring & readout
        const pct = easeOutCubic(invLerp(0.25, 2.0, local));
        const rcx = x + cardW * 0.5;
        const rcy = y + 186;
        ctx.strokeStyle = "rgba(255,255,255,0.1)";
        ctx.lineWidth = 14;
        ctx.beginPath();
        ctx.arc(rcx, rcy, 84, 0, Math.PI * 2);
        ctx.stroke();

        const ag = ctx.createLinearGradient(rcx - 84, rcy - 84, rcx + 84, rcy + 84);
        ag.addColorStop(0, "#38bdf8");
        ag.addColorStop(1, "#818cf8");
        ctx.strokeStyle = ag;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.arc(rcx, rcy, 84, -Math.PI * 0.5, -Math.PI * 0.5 + Math.PI * 2 * pct);
        ctx.stroke();

        ctx.textAlign = "center";
        ctx.font = "700 44px " + FONT;
        ctx.fillStyle = "#ffffff";
        ctx.fillText(Math.round(pct * 100) + "%", rcx, rcy - 4);
        ctx.font = "500 15px " + FONT;
        ctx.fillStyle = "#7dd3fc";
        ctx.fillText("PURE MP4", rcx, rcy + 34);
      } else if (i === 1) {
        // Minimalist 21-bar stereo soundtrack visualizer
        const bars = 21;
        const bw = 9;
        const bgap = 8;
        const totalW = bars * bw + (bars - 1) * bgap;
        const bx0 = x + (cardW - totalW) * 0.5;
        const byMid = y + 188;
        for (let b = 0; b < bars; b++) {
          const distCenter = 1 - Math.abs(b - 10) / 11;
          const h = 24 + (110 * distCenter) * (0.45 + 0.55 * Math.abs(Math.sin(local * 4.5 + b * 0.55)));
          const bg = ctx.createLinearGradient(0, byMid - h * 0.5, 0, byMid + h * 0.5);
          bg.addColorStop(0, "#fb923c");
          bg.addColorStop(1, "#60a5fa");
          ctx.fillStyle = bg;
          ctx.beginPath();
          ctx.roundRect(bx0 + b * (bw + bgap), byMid - h * 0.5, bw, h, 4.5);
          ctx.fill();
        }
      } else {
        // Calm concentric optical zero-ad speed pulse
        const rcx = x + cardW * 0.5;
        const rcy = y + 186;
        for (let k = 0; k < 3; k++) {
          const rp = ((local * 0.65 + k * 0.33) % 1);
          ctx.strokeStyle = "rgba(96, 165, 250, " + ((1 - rp) * 0.55).toFixed(3) + ")";
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(rcx, rcy, 34 + rp * 82, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.fillStyle = "rgba(37, 99, 235, 0.25)";
        ctx.beginPath();
        ctx.arc(rcx, rcy, 44, 0, Math.PI * 2);
        ctx.fill();
        ctx.textAlign = "center";
        ctx.font = "700 28px " + FONT;
        ctx.fillStyle = "#ffffff";
        ctx.fillText("0 Ads", rcx, rcy + 2);
      }

      // Tile typography
      ctx.textAlign = "center";
      ctx.font = "700 32px " + FONT;
      ctx.fillStyle = "#ffffff";
      ctx.fillText(tile.title, x + cardW * 0.5, y + 368);
      ctx.font = "400 19px " + FONT;
      ctx.fillStyle = "rgba(186, 200, 224, 0.78)";
      ctx.fillText(tile.sub, x + cardW * 0.5, y + 414);
      ctx.restore();
    }
    ctx.restore();
  }

  // ── ACT V (15.2 → 18.0s): Iconic Pitch-Black Liquid-Chrome Obsidian Finale ──
  else {
    const local = t - 15.2; // 0 → 2.8s
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, W, H);

    const enter = easeOutExpo(invLerp(0.0, 0.75, local));
    const cx = W * 0.5;
    const cy = H * 0.41;

    // Subtle atmospheric cobalt & amber glow behind the 3D Obsidian Z
    const b1 = ctx.createRadialGradient(cx - 120, cy - 40, 10, cx - 120, cy - 40, 420);
    b1.addColorStop(0, "rgba(37, 99, 235, " + (0.24 * enter).toFixed(3) + ")");
    b1.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = b1;
    ctx.fillRect(0, 0, W, H);

    const b2 = ctx.createRadialGradient(cx + 130, cy + 50, 10, cx + 130, cy + 50, 380);
    b2.addColorStop(0, "rgba(255, 108, 22, " + (0.2 * enter).toFixed(3) + ")");
    b2.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = b2;
    ctx.fillRect(0, 0, W, H);

    const size = lerp(380, 470, enter);
    ctx.save();
    ctx.globalAlpha = enter;
    ctx.save();
    ctx.globalCompositeOperation = "lighten";
    ctx.drawImage(assets.obsidian, cx - size * 0.5, cy - size * 0.5, size, size);
    ctx.restore();

    // Sweeping chromatic dispersion caustic across the finale emblem
    const cg = causticBuf.getContext("2d");
    cg.clearRect(0, 0, 512, 512);
    cg.globalCompositeOperation = "source-over";
    const sx = lerp(-160, 680, easeInOutCubic(invLerp(0.15, 2.3, local)));
    cg.save();
    cg.translate(sx, 256);
    cg.rotate(0.45);
    const g = cg.createLinearGradient(-140, 0, 140, 0);
    g.addColorStop(0, "rgba(0,0,0,0)");
    g.addColorStop(0.25, "rgba(37,99,235,0.85)");
    g.addColorStop(0.5, "rgba(255,255,255,1)");
    g.addColorStop(0.75, "rgba(255,100,18,0.85)");
    g.addColorStop(1, "rgba(0,0,0,0)");
    cg.fillStyle = g;
    cg.fillRect(-150, -400, 300, 800);
    cg.restore();
    cg.globalCompositeOperation = "destination-in";
    cg.drawImage(obsMask, 0, 0);

    ctx.globalCompositeOperation = "screen";
    ctx.globalAlpha = enter * 0.85;
    ctx.drawImage(causticBuf, cx - size * 0.5, cy - size * 0.5, size, size);
    ctx.restore();

    // Wordmark reveal
    const wm = easeOutExpo(invLerp(0.45, 1.25, local));
    ctx.save();
    ctx.globalAlpha = wm;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = "800 94px " + FONT;
    ctx.fillStyle = "#ffffff";
    const textW = ctx.measureText("zenkai.").width;
    const baseW = ctx.measureText("zenkai").width;
    const leftX = W * 0.5 - textW * 0.5;
    ctx.textAlign = "left";
    ctx.fillText("zenkai", leftX, 742 + (1 - wm) * 20);
    ctx.fillStyle = "#7aaeff";
    ctx.fillText(".", leftX + baseW, 742 + (1 - wm) * 20);

    ctx.textAlign = "center";
    ctx.font = "600 22px " + FONT;
    ctx.fillStyle = "rgba(165, 182, 214, 0.78)";
    ctx.fillText("FULL THROTTLE ANIME  ·  WEB & ANDROID", W * 0.5, 818 + (1 - wm) * 16);
    ctx.restore();
  }

  // Subtle 35mm grain over entire 1080p frame to eliminate compression banding
  ctx.save();
  ctx.globalCompositeOperation = "overlay";
  ctx.globalAlpha = 0.16;
  ctx.fillStyle = grain;
  ctx.fillRect(0, 0, W, H);
  ctx.restore();
}

function alphaSafe(v) {
  return clamp(Number.isFinite(v) ? v : 0, 0, 1);
}

function makeUploader(maxInFlight = 6) {
  const inflight = new Set();
  return {
    async push(job, idx, canvas) {
      const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.92));
      const p = fetch("/frame/" + job + "/" + String(idx).padStart(4, "0"), {
        method: "POST",
        body: blob,
      }).then((resp) => {
        if (!resp.ok) throw new Error("Frame upload failed: " + resp.status);
      });
      inflight.add(p);
      p.finally(() => inflight.delete(p));
      if (inflight.size >= maxInFlight) {
        await Promise.race(inflight);
      }
    },
    async flush() {
      await Promise.all(inflight);
    },
  };
}

async function runAll() {
  const status = document.getElementById("status");
  try {
    status.textContent = "Loading Plus Jakarta Sans & 6 Cinema4D 3D logos...";
    await document.fonts.ready;
    const [obsidian, harmony, prism, tide, dusk, sakura] = await Promise.all([
      loadImage("/assets/obsidian.jpg"),
      loadImage("/assets/harmony.jpg"),
      loadImage("/assets/prism.jpg"),
      loadImage("/assets/tide.jpg"),
      loadImage("/assets/dusk.jpg"),
      loadImage("/assets/sakura.jpg"),
    ]);
    const assets = { obsidian, harmony, prism, tide, dusk, sakura };
    const obsMask = buildObsidianMask(obsidian);
    const causticBuf = document.createElement("canvas");
    causticBuf.width = 512;
    causticBuf.height = 512;

    const canvas = document.getElementById("stage");
    const ctx = canvas.getContext("2d", { alpha: false });
    const grain = makeGrainPattern(ctx);
    const uploader = makeUploader(6);

    const jobMode = new URLSearchParams(location.search).get("job") || "all";

    // 1. Render Logo Loop (1080x1080 @ 60fps, 6s = 360 frames)
    if (jobMode === "all" || jobMode === "logo") {
      canvas.width = 1080;
      canvas.height = 1080;
      for (let i = 0; i < 360; i++) {
        renderLogoFrame(ctx, 1080, 1080, i / 60, 6.0, assets, grain, obsMask, causticBuf);
        await uploader.push("logo", i, canvas);
        if (i % 30 === 0) status.textContent = "Logo Loop: " + i + "/360";
      }
      await uploader.flush();
    }

    // 2. Render Launch Film (1920x1080 @ 30fps, 18s = 540 frames)
    if (jobMode === "all" || jobMode === "launch") {
      canvas.width = 1920;
      canvas.height = 1080;
      for (let i = 0; i < 540; i++) {
        renderLaunchFrame(ctx, 1920, 1080, i / 30, assets, grain, obsMask, causticBuf);
        await uploader.push("launch", i, canvas);
        if (i % 30 === 0) status.textContent = "Launch Film: " + i + "/540";
      }
      await uploader.flush();
    }

    status.textContent = "Encoding MP4s...";
    await fetch("/done", { method: "POST" });
    status.textContent = "ALL DONE!";
    document.title = "ZENKAI_STUDIO_DONE";
  } catch (err) {
    status.textContent = "ERROR: " + err.message;
    await fetch("/error", { method: "POST", body: String(err.stack || err.message) });
  }
}

runAll();
</script>
</body>
</html>`;

const jobArg = process.argv.find((a) => a.startsWith("--job="));
const JOB_MODE = jobArg ? jobArg.slice("--job=".length) : "all";

// Pre-synthesize requested 48kHz stereo soundtracks before Chromium connects
const logoWav = resolve(TMP_BASE, "logo-audio.wav");
const launchWav = resolve(TMP_BASE, "launch-audio.wav");
console.log(`Synthesizing 48kHz stereo cinema soundtrack (${JOB_MODE})...`);
if (JOB_MODE === "all" || JOB_MODE === "logo") synthLogoAudio(logoWav);
if (JOB_MODE === "all" || JOB_MODE === "launch") synthLaunchAudio(launchWav);

function encodeMp4(framePattern, fps, wavPath, outMediaPath, outArtifactPath) {
  execFileSync("ffmpeg", [
    "-loglevel", "error",
    "-y",
    "-framerate", String(fps),
    "-i", framePattern,
    "-i", wavPath,
    "-c:v", "libx264",
    "-profile:v", "high",
    "-pix_fmt", "yuv420p",
    "-crf", "17",
    "-preset", "fast",
    "-c:a", "aac",
    "-b:a", "256k",
    "-ar", "48000",
    "-shortest",
    "-movflags", "+faststart",
    outMediaPath,
  ]);
  writeFileSync(outArtifactPath, readFileSync(outMediaPath));
}

const server = createServer((req, res) => {
  const url = (req.url || "/").split("?")[0];
  if (url === "/studio.html" || url === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(STUDIO_HTML);
    return;
  }
  const assetMatch = url.match(/^\/assets\/(obsidian|harmony|prism|tide|dusk|sakura)\.jpg$/);
  if (assetMatch) {
    const file = LOGO_FILES[assetMatch[1]];
    const contentType = file.endsWith(".webp")
      ? "image/webp"
      : file.endsWith(".png")
        ? "image/png"
        : "image/jpeg";
    res.writeHead(200, { "Content-Type": contentType });
    res.end(readFileSync(file));
    return;
  }
  const frameMatch = url.match(/^\/frame\/(logo|launch)\/(\d{4})$/);
  if (frameMatch && req.method === "POST") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const target = resolve(TMP_BASE, frameMatch[1], `frame_${frameMatch[2]}.jpg`);
      writeFileSync(target, Buffer.concat(chunks));
      res.writeHead(200);
      res.end("ok");
    });
    return;
  }
  if (url === "/done" && req.method === "POST") {
    console.log(`Chromium cinema frames received (${JOB_MODE})! Encoding High-Profile MP4...`);
    try {
      if (JOB_MODE === "all" || JOB_MODE === "logo") {
        encodeMp4(
          resolve(TMP_BASE, "logo/frame_%04d.jpg"),
          60,
          logoWav,
          resolve(MEDIA_OUT, "zenkai-logo-animation.mp4"),
          resolve(ARTIFACTS_OUT, "zenkai-logo-animation.mp4")
        );
      }
      if (JOB_MODE === "all" || JOB_MODE === "launch") {
        encodeMp4(
          resolve(TMP_BASE, "launch/frame_%04d.jpg"),
          30,
          launchWav,
          resolve(MEDIA_OUT, "zenkai-launch-film.mp4"),
          resolve(ARTIFACTS_OUT, "zenkai-launch-film.mp4")
        );
      }
      res.writeHead(200);
      res.end("encoded");
      console.log(`DONE (${JOB_MODE}): Cinema MP4 saved to public/media/ and .aistudio/artifacts/computer_use/`);
    } catch (e) {
      console.error("Encode error:", e);
      res.writeHead(500);
      res.end(String(e));
      process.exitCode = 1;
    } finally {
      rmSync(TMP_BASE, { recursive: true, force: true });
      server.close();
    }
    return;
  }
  if (url === "/error" && req.method === "POST") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      console.error("Chromium studio error:", Buffer.concat(chunks).toString());
      res.writeHead(200);
      res.end("ack");
      rmSync(TMP_BASE, { recursive: true, force: true });
      process.exitCode = 1;
      server.close();
    });
    return;
  }
  res.writeHead(404);
  res.end("not found");
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`STUDIO_READY http://127.0.0.1:${PORT}/studio.html`);
});
