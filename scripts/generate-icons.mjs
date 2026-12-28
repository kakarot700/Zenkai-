// ─────────────────────────────────────────────────────────────
//  Builds Zenkai's 3D Sculpted Z app icons (all 6 wallpaper
//  editions), PWA / Apple Touch icons, Android adaptive mipmaps,
//  and 1200×630 Open Graph card from our studio master renders.
//  Run with `node scripts/generate-icons.mjs`.
// ─────────────────────────────────────────────────────────────

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const IMG_DIR = resolve(ROOT, "src/assets/images");
const OUT = resolve(ROOT, "public");
const LOGOS_OUT = resolve(OUT, "logos");
const ARTIFACTS_OUT = resolve(ROOT, ".aistudio/artifacts/computer_use");
const ANDROID_RES = resolve(ROOT, "android/app/src/main/res");

const EDITIONS = [
  { id: "obsidian", label: "Obsidian · Liquid Chrome", src: resolve(IMG_DIR, "zenkai_logo_obsidian_1797161398315.webp") },
  { id: "harmony", label: "Harmony · Frosted Pearl", src: resolve(IMG_DIR, "zenkai_logo_harmony_1797161394650.jpg") },
  { id: "prism", label: "Prism · Dichroic Crystal", src: resolve(IMG_DIR, "zenkai_logo_prism_1797161398147.jpg") },
  { id: "tide", label: "Tide · Abyssal Sea-Glass", src: resolve(IMG_DIR, "zenkai_logo_tide_1797161396469.jpg") },
  { id: "dusk", label: "Dusk · Amethyst Metal", src: resolve(IMG_DIR, "zenkai_logo_dusk_1797161405179.jpg") },
  { id: "sakura", label: "Sakura · Rose Quartz", src: resolve(IMG_DIR, "zenkai_logo_sakura_1797161399373.jpg") },
];

const FLAGSHIP = EDITIONS[0].src; // Obsidian Liquid Chrome

function makeSquircleMaskPng(size, radiusRatio, outPath) {
  const r = (size * radiusRatio).toFixed(2);
  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  <rect width="${size}" height="${size}" rx="${r}" ry="${r}" fill="#ffffff"/>
</svg>`;
  const tmpSvg = `/tmp/zenkai-mask-${size}-${process.pid}.svg`;
  writeFileSync(tmpSvg, svg, "utf8");
  try {
    execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-i", tmpSvg, "-frames:v", "1", outPath]);
  } finally {
    rmSync(tmpSvg, { force: true });
  }
}

function renderRoundedIcon(srcPath, outPath, size, { radiusRatio = 0.24, fullBleed = false, zoom = 1.04 } = {}) {
  const scaled = Math.round(size * zoom);
  if (fullBleed) {
    execFileSync("ffmpeg", [
      "-loglevel", "error", "-y",
      "-i", srcPath,
      "-vf", `scale=${scaled}:${scaled}:flags=lanczos,crop=${size}:${size},format=rgb24`,
      "-frames:v", "1",
      outPath,
    ]);
    return;
  }
  const maskPng = `/tmp/zenkai-mask-${size}-${Math.round(radiusRatio * 100)}-${process.pid}.png`;
  makeSquircleMaskPng(size, radiusRatio, maskPng);
  try {
    execFileSync("ffmpeg", [
      "-loglevel", "error", "-y",
      "-i", srcPath,
      "-i", maskPng,
      "-filter_complex",
      `[0:v]scale=${scaled}:${scaled}:flags=lanczos,crop=${size}:${size},format=rgba[img];[1:v]format=gray[m];[img][m]alphamerge[out]`,
      "-map", "[out]",
      "-frames:v", "1",
      outPath,
    ]);
  } finally {
    rmSync(maskPng, { force: true });
  }
}

function renderOgCard(outPath) {
  // Composite the 3D Obsidian Liquid-Chrome Z onto a pitch-black studio 1200x630 canvas with subtle ambient cobalt/amber glow
  const iconTmp = `/tmp/zenkai-og-emblem-${process.pid}.png`;
  const overlaySvg = `/tmp/zenkai-og-text-${process.pid}.svg`;
  const overlayPng = `/tmp/zenkai-og-text-${process.pid}.png`;
  renderRoundedIcon(FLAGSHIP, iconTmp, 300, { radiusRatio: 0.24, zoom: 1.06 });

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <radialGradient id="blueGlow" cx="38%" cy="36%" r="42%">
      <stop offset="0%" stop-color="#2563eb" stop-opacity="0.28"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="amberGlow" cx="64%" cy="56%" r="40%">
      <stop offset="0%" stop-color="#ff6b14" stop-opacity="0.22"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="rim" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#93c5fd" stop-opacity="0.65"/>
      <stop offset="50%" stop-color="#ffffff" stop-opacity="0.22"/>
      <stop offset="100%" stop-color="#ff8a3d" stop-opacity="0.6"/>
    </linearGradient>
  </defs>
  <rect width="1200" height="630" fill="#030408"/>
  <rect width="1200" height="630" fill="url(#blueGlow)"/>
  <rect width="1200" height="630" fill="url(#amberGlow)"/>
  <rect x="449" y="85" width="302" height="302" rx="73" fill="none" stroke="url(#rim)" stroke-width="2"/>
  <text x="600" y="486" text-anchor="middle" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="78" font-weight="700" fill="#ffffff" letter-spacing="-2">zenkai<tspan fill="#7aaeff">.</tspan></text>
  <text x="600" y="534" text-anchor="middle" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="20" font-weight="600" fill="#9fb0cf" letter-spacing="7">FULL THROTTLE ANIME CINEMA</text>
</svg>`;
  writeFileSync(overlaySvg, svg, "utf8");
  try {
    execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-i", overlaySvg, "-frames:v", "1", overlayPng]);
    execFileSync("ffmpeg", [
      "-loglevel", "error", "-y",
      "-i", overlayPng,
      "-i", iconTmp,
      "-filter_complex", "[0:v][1:v]overlay=450:86",
      "-frames:v", "1",
      outPath,
    ]);
  } finally {
    rmSync(iconTmp, { force: true });
    rmSync(overlaySvg, { force: true });
    rmSync(overlayPng, { force: true });
  }
}

function renderEditionShowcaseGrid(outPath) {
  // 3x2 high-resolution studio showcase of all 6 Zenkai wallpaper logo editions
  const tmps = [];
  try {
    for (const ed of EDITIONS) {
      const p = `/tmp/zenkai-grid-${ed.id}-${process.pid}.png`;
      renderRoundedIcon(ed.src, p, 360, { radiusRatio: 0.22, zoom: 1.04 });
      tmps.push(p);
    }
    const bgSvg = `/tmp/zenkai-grid-bg-${process.pid}.svg`;
    const bgPng = `/tmp/zenkai-grid-bg-${process.pid}.png`;
    const labels = EDITIONS.map((ed, i) => {
      const col = i % 3;
      const row = Math.floor(i / 3);
      const cx = 250 + col * 430;
      const ty = 508 + row * 455;
      return `<text x="${cx}" y="${ty}" text-anchor="middle" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="20" font-weight="600" fill="#dce6f8" letter-spacing="0.4">${ed.label}</text>`;
    }).join("\n  ");

    writeFileSync(
      bgSvg,
      `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1360" height="1010" viewBox="0 0 1360 1010">
  <rect width="1360" height="1010" fill="#06080f"/>
  <text x="680" y="64" text-anchor="middle" font-family="DejaVu Sans, Liberation Sans, sans-serif" font-size="30" font-weight="700" fill="#ffffff" letter-spacing="-0.5">zenkai. — Six Adaptive Logo Editions</text>
  ${labels}
</svg>`,
      "utf8"
    );
    execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-i", bgSvg, "-frames:v", "1", bgPng]);
    execFileSync("ffmpeg", [
      "-loglevel", "error", "-y",
      "-i", bgPng,
      ...tmps.flatMap((p) => ["-i", p]),
      "-filter_complex",
      "[0:v][1:v]overlay=70:110[a];[a][2:v]overlay=500:110[b];[b][3:v]overlay=930:110[c];[c][4:v]overlay=70:565[d];[d][5:v]overlay=500:565[e];[e][6:v]overlay=930:565",
      "-frames:v", "1",
      outPath,
    ]);
    rmSync(bgSvg, { force: true });
    rmSync(bgPng, { force: true });
  } finally {
    for (const p of tmps) rmSync(p, { force: true });
  }
}

mkdirSync(OUT, { recursive: true });
mkdirSync(LOGOS_OUT, { recursive: true });
mkdirSync(ARTIFACTS_OUT, { recursive: true });

// 1. All 6 wallpaper-adaptive favicon / badge icons
for (const ed of EDITIONS) {
  renderRoundedIcon(ed.src, resolve(LOGOS_OUT, `icon-${ed.id}.png`), 192, { radiusRatio: 0.24 });
}

// 2. Flagship PWA, Apple Touch, and OG Card
renderRoundedIcon(FLAGSHIP, resolve(OUT, "icon-192.png"), 192, { radiusRatio: 0.24 });
renderRoundedIcon(FLAGSHIP, resolve(OUT, "icon-512.png"), 512, { radiusRatio: 0.24 });
renderRoundedIcon(FLAGSHIP, resolve(OUT, "icon-maskable-512.png"), 512, { fullBleed: true, zoom: 1.0 });
renderRoundedIcon(FLAGSHIP, resolve(OUT, "apple-touch-icon.png"), 180, { radiusRatio: 0.24 });
renderOgCard(resolve(OUT, "og.png"));

// 3. Copy flagship showcase PNGs into artifacts
renderRoundedIcon(FLAGSHIP, resolve(ARTIFACTS_OUT, "zenkai-logo-512.png"), 512, { radiusRatio: 0.24 });
renderOgCard(resolve(ARTIFACTS_OUT, "zenkai-og-card.png"));
renderEditionShowcaseGrid(resolve(ARTIFACTS_OUT, "zenkai-6-logo-editions.png"));

// 4. Android adaptive & launcher mipmap icons
if (existsSync(ANDROID_RES)) {
  const buckets = [
    { dir: "mipmap-mdpi", launcher: 48, foreground: 108 },
    { dir: "mipmap-hdpi", launcher: 72, foreground: 162 },
    { dir: "mipmap-xhdpi", launcher: 96, foreground: 216 },
    { dir: "mipmap-xxhdpi", launcher: 144, foreground: 324 },
    { dir: "mipmap-xxxhdpi", launcher: 192, foreground: 432 },
  ];
  for (const { dir, launcher, foreground } of buckets) {
    const target = resolve(ANDROID_RES, dir);
    mkdirSync(target, { recursive: true });
    renderRoundedIcon(FLAGSHIP, resolve(target, "ic_launcher.png"), launcher, { radiusRatio: 0.24 });
    renderRoundedIcon(FLAGSHIP, resolve(target, "ic_launcher_round.png"), launcher, { radiusRatio: 0.5 });
    renderRoundedIcon(FLAGSHIP, resolve(target, "ic_launcher_foreground.png"), foreground, {
      fullBleed: true,
      zoom: 1.0,
    });
  }
}

console.log(`Generated all 6 adaptive icons, PWA/Android icons, OG card, and 6-edition showcase in ${dirname(resolve(OUT, "x"))}`);
