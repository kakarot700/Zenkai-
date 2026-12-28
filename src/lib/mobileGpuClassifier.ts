// ─────────────────────────────────────────────────────────────
//  Lazy-Only Mobile GPU Classifier & Wave 2 Fast-Tier Profiles
//
//  Kept separate from entry-chunk modules (`graphicsTier.ts` and
//  `anime4kPresets.ts`) so Vite/Rollup never pulls mobile GPU
//  regex tables or Wave 2 shader profile metadata into the
//  first-paint `index.js` bundle.
// ─────────────────────────────────────────────────────────────

import type { Anime4KBackend } from "./anime4kPresets.js";

export type MobileGpuClass =
  | "flagship-mobile"
  | "adreno-610"
  | "mali-g52-mc2"
  | "mali-g57-mp1"
  | "mali-g57-mc2"
  | "powervr-ge8320"
  | "legacy-low"
  | "software"
  | "unknown";

export interface MobileGpuClassification {
  gpuClass: MobileGpuClass;
  recommendedProfile: "hyperres-2x-lite-v2" | "hyperres-2x-fast" | "hyperres-2x-nano" | "frontier";
  /** 16px-aligned mobile DRS cap in pixels (e.g. 1568x880=1.38Mpx, 1280x720=0.92Mpx, 960x544=0.52Mpx). */
  maxDrsPixels: number;
  drsTier: "flagship-mobile" | "mobile-balanced" | "mobile-mali-mid" | "mobile-ultra-low";
  /** True for ambiguous Mali-G57 strings without explicit MP1 vs MC2/MC3 core count; resolved by Calib-3 TMU micro-probe. */
  needsTmuProbe: boolean;
}

/**
 * Classifies a WebGL `UNMASKED_RENDERER_WEBGL` string into a mobile GPU profile
 * with 16px-aligned DRS pixel budgets and recommended Low-End True-SR shader tier:
 *  - Adreno 610: `<= 1568×880` (`1.38 Mpx`) / `1600×900` -> `hyperres-2x-lite-v2`
 *  - Mali-G52 MC2 / Mali-G57 MP1: `<= 1280×720` (`0.92 Mpx`) -> `hyperres-2x-lite-v2`
 *  - PowerVR GE8320: `<= 960×544` (`0.52 Mpx`)–`720p` -> `hyperres-2x-nano`
 */
export function classifyMobileGpuRenderer(renderer = ""): MobileGpuClassification {
  const r = renderer.trim();
  if (!r) {
    return {
      gpuClass: "unknown",
      recommendedProfile: "hyperres-2x-lite-v2",
      maxDrsPixels: 1_380_000,
      drsTier: "mobile-balanced",
      needsTmuProbe: false,
    };
  }
  if (/swiftshader|llvmpipe|softpipe|software|basic render|mesa offscreen|warp/i.test(r)) {
    return {
      gpuClass: "software",
      recommendedProfile: "hyperres-2x-nano",
      maxDrsPixels: 522_240,
      drsTier: "mobile-ultra-low",
      needsTmuProbe: false,
    };
  }
  if (/powervr.*ge8\d{3}|rogue\s+ge8\d{3}|powervr.*gm9\d{3}|mali-4\d0|adreno\s*(?:\(tm\)\s*)?[34]\d\d/i.test(r)) {
    return {
      gpuClass: "powervr-ge8320",
      recommendedProfile: "hyperres-2x-nano",
      maxDrsPixels: 522_240, // 960x544 (0.52 Mpx)
      drsTier: "mobile-ultra-low",
      needsTmuProbe: false,
    };
  }
  if (/mali-g57\s*(?:mc|mp)\s*[2-9]/i.test(r)) {
    return {
      gpuClass: "mali-g57-mc2",
      recommendedProfile: "hyperres-2x-lite-v2",
      maxDrsPixels: 1_380_000, // <= 1568x880 (1.38 Mpx)
      drsTier: "mobile-balanced",
      needsTmuProbe: false,
    };
  }
  if (/mali-g57\s*(?:mp1|mc1)\b/i.test(r)) {
    return {
      gpuClass: "mali-g57-mp1",
      recommendedProfile: "hyperres-2x-lite-v2",
      maxDrsPixels: 921_600, // <= 1280x720 (0.92 Mpx)
      drsTier: "mobile-mali-mid",
      needsTmuProbe: false,
    };
  }
  if (/mali-g57\b/i.test(r)) {
    return {
      gpuClass: "mali-g57-mp1",
      recommendedProfile: "hyperres-2x-lite-v2",
      maxDrsPixels: 921_600,
      drsTier: "mobile-mali-mid",
      needsTmuProbe: true,
    };
  }
  if (/mali-g52\b|mali-g51\b|mali-g31\b|mali-t8\d0/i.test(r)) {
    return {
      gpuClass: "mali-g52-mc2",
      recommendedProfile: "hyperres-2x-lite-v2",
      maxDrsPixels: 921_600, // <= 1280x720 (0.92 Mpx)
      drsTier: "mobile-mali-mid",
      needsTmuProbe: false,
    };
  }
  if (/adreno\s*(?:\(tm\)\s*)?61[025689]\b|adreno\s*(?:\(tm\)\s*)?5\d\d\b/i.test(r)) {
    return {
      gpuClass: "adreno-610",
      recommendedProfile: "hyperres-2x-lite-v2",
      maxDrsPixels: 1_380_000, // <= 1568x880 (1.38 Mpx) / 1600x900
      drsTier: "mobile-balanced",
      needsTmuProbe: false,
    };
  }
  if (/adreno\s*(?:\(tm\)\s*)?[789]\d\d|immortalis|mali-g7[789]\b|mali-g7[12]\d|xclipse|apple\s+(?:gpu|a1[4-9]|m[1-9])/i.test(r)) {
    return {
      gpuClass: "flagship-mobile",
      recommendedProfile: "frontier",
      maxDrsPixels: 2_070_000,
      drsTier: "flagship-mobile",
      needsTmuProbe: false,
    };
  }
  return {
    gpuClass: "unknown",
    recommendedProfile: "hyperres-2x-lite-v2",
    maxDrsPixels: 1_380_000,
    drsTier: "mobile-balanced",
    needsTmuProbe: false,
  };
}

/** Modular fast/low-end shader profile ID (Wave 2 Low-End True-SR profiles + legacy slots). */
export type FastTierShaderProfileId =
  | "standard-fast"
  | "low-end-true-sr"
  | "hyperres-2x-lite-v2"
  | "hyperres-2x-fast"
  | "hyperres-2x-nano";

export interface FastTierShaderProfile {
  id: FastTierShaderProfileId;
  label: string;
  useCatmullRom: boolean;
  rcasStrengthScale: number;
  debandStrengthScale: number;
  supportsWebGL1: boolean;
  supportsWebGL2: boolean;
  passCount: number;
  tapCount: number;
  shaderVariant: "lite-v2" | "fast-12tap" | "nano-6tap" | "standard";
}

export const FAST_TIER_SHADER_PROFILES: Readonly<Record<FastTierShaderProfileId, FastTierShaderProfile>> = {
  "standard-fast": {
    id: "standard-fast",
    label: "Standard Fast (Catmull-Rom + RCAS)",
    useCatmullRom: true,
    rcasStrengthScale: 1.0,
    debandStrengthScale: 1.0,
    supportsWebGL1: true,
    supportsWebGL2: true,
    passCount: 1,
    tapCount: 5,
    shaderVariant: "standard",
  },
  "low-end-true-sr": {
    id: "low-end-true-sr",
    label: "HyperRes-2× Lite v2 (Low-End True-SR)",
    useCatmullRom: true,
    rcasStrengthScale: 1.15,
    debandStrengthScale: 0.9,
    supportsWebGL1: true,
    supportsWebGL2: true,
    passCount: 3,
    tapCount: 6,
    shaderVariant: "lite-v2",
  },
  "hyperres-2x-lite-v2": {
    id: "hyperres-2x-lite-v2",
    label: "HyperRes-2× Lite v2 (TileGate + D4-MLP + 6-Tap)",
    useCatmullRom: true,
    rcasStrengthScale: 1.15,
    debandStrengthScale: 0.95,
    supportsWebGL1: false,
    supportsWebGL2: true,
    passCount: 3,
    tapCount: 6,
    shaderVariant: "lite-v2",
  },
  "hyperres-2x-fast": {
    id: "hyperres-2x-fast",
    label: "HyperRes-2× Fast (1-Pass 12-Tap Zero-FBO)",
    useCatmullRom: true,
    rcasStrengthScale: 1.05,
    debandStrengthScale: 0.9,
    supportsWebGL1: true,
    supportsWebGL2: true,
    passCount: 1,
    tapCount: 12,
    shaderVariant: "fast-12tap",
  },
  "hyperres-2x-nano": {
    id: "hyperres-2x-nano",
    label: "HyperRes-2× Nano (1-Pass 6-Tap Ultra-Low Floor)",
    useCatmullRom: false,
    rcasStrengthScale: 0.82,
    debandStrengthScale: 0.75,
    supportsWebGL1: true,
    supportsWebGL2: true,
    passCount: 1,
    tapCount: 6,
    shaderVariant: "nano-6tap",
  },
};

export function selectFastTierShaderProfile(
  backend: Anime4KBackend,
  requestedProfile: FastTierShaderProfileId = "standard-fast"
): FastTierShaderProfile {
  const candidate = FAST_TIER_SHADER_PROFILES[requestedProfile] ?? FAST_TIER_SHADER_PROFILES["standard-fast"];
  if (backend === "webgl1" && !candidate.supportsWebGL1) {
    return FAST_TIER_SHADER_PROFILES["hyperres-2x-fast"];
  }
  if (backend === "webgl2" && !candidate.supportsWebGL2) {
    return FAST_TIER_SHADER_PROFILES["hyperres-2x-lite-v2"];
  }
  return candidate;
}
