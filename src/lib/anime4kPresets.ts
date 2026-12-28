// ─────────────────────────────────────────────────────────────
//  Lightweight Zankai HyperRes-2× Presets, Math & Contracts
//
//  Zero WebGPU/WebGL/DOM/React dependencies. Imported by UI controls
//  (`Anime4KControls.tsx`, `PlayerMenus.tsx`, `NativePlayer.tsx`) so
//  opening player menus never pulls `anime4kEngine.ts` or shaders
//  into the initial or menu chunk.
//
//  Extensible for Part 2 (5 intent presets, ZenkaiGpuHub, loupe/split).
// ─────────────────────────────────────────────────────────────

/** 5 User-facing intent presets (decoupled from internal GPU/thermal scaling). */
export type HyperResIntentPreset = "auto" | "crisp" | "classic-90s" | "cam" | "off";

/** Legacy GPU-tier preset identifiers kept for backwards-compatible storage & tests. */
export type LegacyAnime4KPreset = "fast" | "balanced" | "hq" | "cam-restore" | "ultra";

export type Anime4KPreset = HyperResIntentPreset | LegacyAnime4KPreset;
export type Anime4KBackend = "webgpu" | "webgl2" | "webgl1" | "css" | "noop";
export type Anime4KFitMode = "contain" | "cover" | "fill";

export {
  FAST_TIER_SHADER_PROFILES,
  selectFastTierShaderProfile,
  type FastTierShaderProfile,
  type FastTierShaderProfileId,
} from "./mobileGpuClassifier.js";

/** 4-Regime Scale Router regimes. */
export type HyperResScaleRegime =
  | "bypass-deband"
  | "easu"
  | "hyperres-2x"
  | "hyperres-2x-easu";

/** Device-tier output pixel budgets for 16px-aligned DRS. */
export type DrsDeviceTier =
  | "mobile-ultra-low"
  | "mobile-mali-mid"
  | "mobile-balanced"
  | "flagship-mobile"
  | "inline-desktop"
  | "theater-igpu"
  | "desktop-dgpu";

export const DRS_TIER_MAX_PIXELS: Readonly<Record<DrsDeviceTier, number>> = {
  "mobile-ultra-low": 522_240,  // <= 0.52 Mpx (PowerVR GE8320: 960x544)
  "mobile-mali-mid": 921_600,   // <= 0.92 Mpx (Mali-G52 MC2 / G57 MP1: 1280x720)
  "mobile-balanced": 1_380_000, // <= 1.38 Mpx (Adreno 610: 1568x880 / 1600x900)
  "flagship-mobile": 2_088_960, // <= 2.09 Mpx (1920x1088: full 1080p without bypass)
  "inline-desktop": 2_088_960,  // <= 2.09 Mpx (1920x1088: full 1080p without bypass)
  "theater-igpu": 3_690_000,    // <= 3.69 Mpx (Theater / iGPU)
  "desktop-dgpu": 8_290_000,    // <= 8.29 Mpx (Desktop dGPU / 4K)
};

/** Auto-bypass GPU upscaling when output stage is smaller than 0.12 Mpx (e.g. mini-player). */
export const DRS_MIN_BYPASS_PIXELS = 120_000;
export const DRS_ALIGNMENT_PX = 16;

export interface Anime4KShaderParams {
  /** Contrast-Adaptive Sharpening / UASE-AR strength (0..1.25). */
  sharpness: number;
  /** Hessian-Valley dark-line precision & cel-edge restoration strength (0..1.0). */
  restoreStrength: number;
  /** Golden-Angle adaptive debanding strength (0..1.0). */
  debandStrength: number;
  /** Luma edge threshold below which debanding smooths 8-bit banding (0..0.15). */
  debandThreshold: number;
  /** Sampling radius in texels (1.0..2.0). */
  radius: number;
  /** CAM/TS restoration strength: de-haze, black-level & luma contrast + edge restore (0..1.0). */
  camRestoreStrength: number;
  /** Neural Micro-CNN weight profile key (null when neural pass is disabled). */
  weightProfile: "balanced" | "hq" | "cam" | null;
}

export interface Anime4KPresetMeta {
  id: Anime4KPreset;
  label: string;
  description: string;
  params: Anime4KShaderParams;
}

export interface Anime4KVideoFilterUniforms {
  brightness: number;
  contrast: number;
  saturate: number;
  sepia: number;
}

export const DEFAULT_VIDEO_FILTER_UNIFORMS: Readonly<Anime4KVideoFilterUniforms> = {
  brightness: 1,
  contrast: 1,
  saturate: 1,
  sepia: 0,
};

/** Default HyperRes-2× / Anime4K preset for fresh users with no saved preference. */
export const DEFAULT_ANIME4K_PRESET: HyperResIntentPreset = "off";

/** 5 User-facing intent presets rendered in the UI. */
export const HYPERRES_INTENT_PRESETS: readonly HyperResIntentPreset[] = [
  "auto",
  "crisp",
  "classic-90s",
  "cam",
  "off",
] as const;

/** Legacy preset list kept exported for backwards compatibility with existing callers. */
export const ANIME4K_PRESETS: readonly Anime4KPreset[] = [
  "off",
  "fast",
  "balanced",
  "hq",
  "cam-restore",
] as const;

const VALID_INTENT_PRESETS = new Set<string>(HYPERRES_INTENT_PRESETS);
const VALID_PRESETS = new Set<string>([
  ...HYPERRES_INTENT_PRESETS,
  "fast",
  "balanced",
  "hq",
  "cam-restore",
  "ultra",
]);

const HQ_PARAMS: Anime4KShaderParams = {
  sharpness: 0.92,
  restoreStrength: 0.78,
  debandStrength: 0.62,
  debandThreshold: 0.058,
  radius: 1.5,
  camRestoreStrength: 0,
  weightProfile: "hq",
};

const BALANCED_PARAMS: Anime4KShaderParams = {
  sharpness: 0.65,
  restoreStrength: 0.52,
  debandStrength: 0.42,
  debandThreshold: 0.045,
  radius: 1.25,
  camRestoreStrength: 0,
  weightProfile: "balanced",
};

const CLASSIC_90S_PARAMS: Anime4KShaderParams = {
  sharpness: 0.54,
  restoreStrength: 0.48,
  debandStrength: 0.32,
  debandThreshold: 0.035,
  radius: 1.35,
  camRestoreStrength: 0,
  weightProfile: "balanced",
};

const CAM_PARAMS: Anime4KShaderParams = {
  sharpness: 0.84,
  restoreStrength: 0.72,
  debandStrength: 0.58,
  debandThreshold: 0.068,
  radius: 1.5,
  camRestoreStrength: 0.85,
  weightProfile: "cam",
};

export const ANIME4K_PRESET_CONFIGS: Readonly<Record<Anime4KPreset, Anime4KPresetMeta>> = {
  auto: {
    id: "auto",
    label: "Auto AI",
    description: "Hardware-tuned HyperRes-2× that adapts automatically to your GPU.",
    params: BALANCED_PARAMS,
  },
  crisp: {
    id: "crisp",
    label: "Crisp Modern",
    description: "Razor-sharp HyperRes-2× cel-line clarity, SSim back-projection, and wide debanding.",
    params: HQ_PARAMS,
  },
  "classic-90s": {
    id: "classic-90s",
    label: "Classic 90s Cel",
    description: "Telecine comb guard, organic ink-line preservation, and gentle grain-safe debanding.",
    params: CLASSIC_90S_PARAMS,
  },
  cam: {
    id: "cam",
    label: "CAM Restore",
    description: "De-haze, black-level contrast lift, anti-flicker smoothing & cel-edge recovery for CAM/TS.",
    params: CAM_PARAMS,
  },
  off: {
    id: "off",
    label: "Off",
    description: "Native video frame without GPU post-processing.",
    params: {
      sharpness: 0,
      restoreStrength: 0,
      debandStrength: 0,
      debandThreshold: 0,
      radius: 1.0,
      camRestoreStrength: 0,
      weightProfile: null,
    },
  },
  fast: {
    id: "fast",
    label: "Fast",
    description: "Lightweight EASU/RCAS line sharpening and mild Golden-Angle debanding for mobile GPUs.",
    params: {
      sharpness: 0.38,
      restoreStrength: 0.25,
      debandStrength: 0.22,
      debandThreshold: 0.032,
      radius: 1.0,
      camRestoreStrength: 0,
      weightProfile: null,
    },
  },
  balanced: {
    id: "balanced",
    label: "Balanced",
    description: "HyperRes-2× Micro-CNN, Hessian-Valley dark-line precision, and Golden-Angle debanding.",
    params: BALANCED_PARAMS,
  },
  hq: {
    id: "hq",
    label: "HQ",
    description: "Maximum HyperRes-2× cel-line clarity, SSim back-projection, and wide-radius debanding.",
    params: HQ_PARAMS,
  },
  "cam-restore": {
    id: "cam-restore",
    label: "CAM Restore",
    description: "De-haze, black-level contrast lift, anti-flicker smoothing & cel-edge recovery for CAM/TS.",
    params: CAM_PARAMS,
  },
  ultra: {
    id: "ultra",
    label: "HQ",
    description: "Maximum HyperRes-2× cel-line clarity, SSim back-projection, and wide-radius debanding.",
    params: HQ_PARAMS,
  },
};

export function isHyperResIntentPreset(value: unknown): value is HyperResIntentPreset {
  return typeof value === "string" && VALID_INTENT_PRESETS.has(value);
}

/**
 * Migrates any legacy stored GPU-tier preset (`fast`, `balanced`, `hq`, `cam-restore`, `ultra`)
 * to its corresponding 5-intent preset (`auto`, `crisp`, `classic-90s`, `cam`, `off`).
 */
export function migrateLegacyPreset(
  value: unknown,
  fallback: HyperResIntentPreset = DEFAULT_ANIME4K_PRESET
): HyperResIntentPreset {
  if (isHyperResIntentPreset(value)) return value;
  if (value === "fast" || value === "balanced") return "auto";
  if (value === "hq" || value === "ultra") return "crisp";
  if (value === "cam-restore") return "cam";
  return fallback;
}

export type LayeredPresetSource = "per-anime" | "global" | "default";

/**
 * 3-Layer Persistence Resolver:
 *   Per-Anime override > Global preference > `Off` (`"off"`) default.
 */
export function resolveLayeredHyperResPreset(input: {
  animeId?: string | null;
  perAnimeOverrides?: Readonly<Record<string, Anime4KPreset>> | null;
  globalPreset?: Anime4KPreset | null;
}): { preset: HyperResIntentPreset; source: LayeredPresetSource } {
  const animeKey = input.animeId ? input.animeId.trim() : "";
  if (animeKey && input.perAnimeOverrides && Object.prototype.hasOwnProperty.call(input.perAnimeOverrides, animeKey)) {
    const raw = input.perAnimeOverrides[animeKey];
    if (isAnime4KPreset(raw)) {
      return { preset: migrateLegacyPreset(raw), source: "per-anime" };
    }
  }
  if (input.globalPreset && isAnime4KPreset(input.globalPreset)) {
    return { preset: migrateLegacyPreset(input.globalPreset), source: "global" };
  }
  return { preset: DEFAULT_ANIME4K_PRESET, source: "default" };
}

/**
 * Decouples the user's saved intent preset from thermal pressure:
 * Thermal scaling adjusts internal shader intensity / tier without ever mutating
 * the user's chosen intent preset (`auto`, `crisp`, `classic-90s`, `cam`).
 */
export function resolveDecoupledShaderParams(
  intentPreset: Anime4KPreset,
  options?: {
    thermalStepsDown?: number;
    calibQualityTier?: "hyperres-2x" | "easu" | "fast" | null;
  }
): {
  params: Anime4KShaderParams;
  effectiveTier: "off" | "fast" | "easu" | "hyperres-2x";
  thermalThrottled: boolean;
} {
  if (intentPreset === "off") {
    return {
      params: ANIME4K_PRESET_CONFIGS.off.params,
      effectiveTier: "off",
      thermalThrottled: false,
    };
  }
  const base = getAnime4KShaderParams(intentPreset);
  const steps = Math.max(0, Math.min(3, Math.round(options?.thermalStepsDown ?? 0)));
  if (steps >= 3) {
    return {
      params: ANIME4K_PRESET_CONFIGS.off.params,
      effectiveTier: "off",
      thermalThrottled: true,
    };
  }
  if (steps === 2 || (intentPreset === "auto" && options?.calibQualityTier === "fast")) {
    return {
      params: {
        ...base,
        sharpness: Math.round(base.sharpness * 0.65 * 100) / 100,
        restoreStrength: Math.round(base.restoreStrength * 0.55 * 100) / 100,
        debandStrength: Math.round(base.debandStrength * 0.6 * 100) / 100,
        weightProfile: null,
      },
      effectiveTier: "fast",
      thermalThrottled: steps > 0,
    };
  }
  if (steps === 1 || (intentPreset === "auto" && options?.calibQualityTier === "easu")) {
    return {
      params: {
        ...base,
        sharpness: Math.round(base.sharpness * 0.85 * 100) / 100,
        restoreStrength: Math.round(base.restoreStrength * 0.8 * 100) / 100,
        weightProfile: steps > 0 ? null : base.weightProfile,
      },
      effectiveTier: "easu",
      thermalThrottled: steps > 0,
    };
  }
  return {
    params: base,
    effectiveTier: base.weightProfile ? "hyperres-2x" : "fast",
    thermalThrottled: false,
  };
}

export function isAnime4KPreset(value: unknown): value is Anime4KPreset {
  return typeof value === "string" && VALID_PRESETS.has(value);
}

/**
 * Clamps live split-screen divider position strictly to `[0, 1]`.
 * `NaN` defaults safely to `0` (full enhanced).
 */
export function clampSplitPosition(value: number): number {
  if (typeof value !== "number" || Number.isNaN(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

export function getAnime4KShaderParams(preset: Anime4KPreset): Anime4KShaderParams {
  return (ANIME4K_PRESET_CONFIGS[preset] ?? ANIME4K_PRESET_CONFIGS.off).params;
}

/**
 * Parses a CSS `filter` string (such as `buildVideoFilter` output from Flash Guard /
 * Cinema color profiles) into numeric shader uniforms so Flash Guard & color grading
 * remain 100% active when HyperRes-2× is rendering on `<canvas>`.
 */
export function parseVideoFilterCss(filterCss?: string | null): Anime4KVideoFilterUniforms {
  if (!filterCss || typeof filterCss !== "string") {
    return { ...DEFAULT_VIDEO_FILTER_UNIFORMS };
  }
  let brightness = 1;
  let contrast = 1;
  let saturate = 1;
  let sepia = 0;

  const fnRe = /(brightness|contrast|saturate|sepia)\(\s*([0-9]*\.?[0-9]+)(%?)\s*\)/gi;
  let match: RegExpExecArray | null;
  while ((match = fnRe.exec(filterCss)) !== null) {
    const fnName = match[1].toLowerCase();
    const rawVal = Number(match[2]);
    if (!Number.isFinite(rawVal)) continue;
    const val = match[3] === "%" ? rawVal / 100 : rawVal;
    if (fnName === "brightness") {
      brightness *= Math.max(0.05, Math.min(3, val));
    } else if (fnName === "contrast") {
      contrast *= Math.max(0.05, Math.min(3, val));
    } else if (fnName === "saturate") {
      saturate *= Math.max(0, Math.min(3, val));
    } else if (fnName === "sepia") {
      sepia = Math.max(0, Math.min(1, sepia + val));
    }
  }

  return { brightness, contrast, saturate, sepia };
}

/**
 * Pure CSS color/contrast fallback (Tier 3 / CORS / WebGL-unavailable).
 * Deliberately omits SVG `<feConvolveMatrix>` to avoid 18–45 ms CPU Skia stalls
 * and Safari WebKit video blanking.
 */
export function buildCssUnsharpFilter(
  preset: Anime4KPreset,
  videoFilter?: string | null
): string | undefined {
  const parts: string[] = [];
  if (preset !== "off") {
    if (preset === "cam-restore" || preset === "cam") {
      parts.push("contrast(1.14) saturate(1.12) brightness(1.03)");
    } else if (preset === "hq" || preset === "ultra" || preset === "crisp") {
      parts.push("contrast(1.07) saturate(1.05)");
    } else if (preset === "balanced" || preset === "auto" || preset === "classic-90s") {
      parts.push("contrast(1.04) saturate(1.02)");
    } else if (preset === "fast") {
      parts.push("contrast(1.02)");
    }
  }
  if (videoFilter && videoFilter.trim()) {
    parts.push(videoFilter.trim());
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}

export const buildCssColorFallbackFilter = buildCssUnsharpFilter;

// ── W3C Filter Effects Level 1 3×4 Affine Color Matrix ──

function mul3x4(a: Float32Array, b: Float32Array): Float32Array {
  // Compose affine transforms: out(v) = A * (B * v + b_off) + a_off
  const out = new Float32Array(12);
  for (let r = 0; r < 3; r += 1) {
    const a0 = a[r * 4 + 0];
    const a1 = a[r * 4 + 1];
    const a2 = a[r * 4 + 2];
    const a3 = a[r * 4 + 3];
    out[r * 4 + 0] = a0 * b[0] + a1 * b[4] + a2 * b[8];
    out[r * 4 + 1] = a0 * b[1] + a1 * b[5] + a2 * b[9];
    out[r * 4 + 2] = a0 * b[2] + a1 * b[6] + a2 * b[10];
    out[r * 4 + 3] = a0 * b[3] + a1 * b[7] + a2 * b[11] + a3;
  }
  return out;
}

function buildFilterTokenMatrix(fnName: string, val: number): Float32Array {
  if (fnName === "brightness") {
    const b = Math.max(0.05, Math.min(3, val));
    return new Float32Array([
      b, 0, 0, 0,
      0, b, 0, 0,
      0, 0, b, 0,
    ]);
  }
  if (fnName === "contrast") {
    const c = Math.max(0.05, Math.min(3, val));
    const cOff = 0.5 * (1 - c);
    return new Float32Array([
      c, 0, 0, cOff,
      0, c, 0, cOff,
      0, 0, c, cOff,
    ]);
  }
  if (fnName === "saturate") {
    const s = Math.max(0, Math.min(3, val));
    return new Float32Array([
      0.213 + 0.787 * s, 0.715 - 0.715 * s, 0.072 - 0.072 * s, 0,
      0.213 - 0.213 * s, 0.715 + 0.285 * s, 0.072 - 0.072 * s, 0,
      0.213 - 0.213 * s, 0.715 - 0.715 * s, 0.072 + 0.928 * s, 0,
    ]);
  }
  // sepia
  const sep = Math.max(0, Math.min(1, val));
  const invSep = 1 - sep;
  return new Float32Array([
    0.393 + 0.607 * invSep, 0.769 - 0.769 * invSep, 0.189 - 0.189 * invSep, 0,
    0.349 - 0.349 * invSep, 0.686 + 0.314 * invSep, 0.168 - 0.168 * invSep, 0,
    0.272 - 0.272 * invSep, 0.534 - 0.534 * invSep, 0.131 + 0.869 * invSep, 0,
  ]);
}

/**
 * Computes an exact W3C Filter Effects Level 1 3×4 affine color matrix
 * (row-major: 3 rows of `[r, g, b, offset]`, 12 floats = 48 bytes) matching
 * CSS filter functions in exact left-to-right order (`brightness -> contrast -> saturate -> sepia`
 * when no raw CSS string is provided).
 */
export function computeW3cColorMatrix3x4(
  uniforms: Readonly<Anime4KVideoFilterUniforms>,
  out?: Float32Array,
  filterCss?: string | null
): Float32Array {
  let composed: Float32Array;

  if (filterCss && typeof filterCss === "string") {
    composed = new Float32Array([
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
    ]);
    const fnRe = /(brightness|contrast|saturate|sepia)\(\s*([0-9]*\.?[0-9]+)(%?)\s*\)/gi;
    let match: RegExpExecArray | null;
    while ((match = fnRe.exec(filterCss)) !== null) {
      const fnName = match[1].toLowerCase();
      const rawVal = Number(match[2]);
      if (!Number.isFinite(rawVal)) continue;
      const val = match[3] === "%" ? rawVal / 100 : rawVal;
      composed = mul3x4(buildFilterTokenMatrix(fnName, val), composed);
    }
  } else {
    const b = Number.isFinite(uniforms.brightness) ? uniforms.brightness : 1;
    const c = Number.isFinite(uniforms.contrast) ? uniforms.contrast : 1;
    const s = Number.isFinite(uniforms.saturate) ? uniforms.saturate : 1;
    const sep = Number.isFinite(uniforms.sepia)
      ? Math.max(0, Math.min(1, uniforms.sepia))
      : 0;

    const mBright = buildFilterTokenMatrix("brightness", b);
    const mContrast = buildFilterTokenMatrix("contrast", c);
    const mSat = buildFilterTokenMatrix("saturate", s);
    const mSepia = buildFilterTokenMatrix("sepia", sep);

    // Exact left-to-right CSS filter order: brightness -> contrast -> saturate -> sepia
    composed = mul3x4(mSepia, mul3x4(mSat, mul3x4(mContrast, mBright)));
  }

  if (out && out.length >= 12) {
    out.set(composed, 0);
    return out;
  }
  return composed;
}

/**
 * Applies a 3×4 affine color matrix to an RGB triplet (clamped to `[0, 1]`).
 */
export function applyW3cColorMatrix3x4(
  matrix: Float32Array,
  r: number,
  g: number,
  b: number
): [number, number, number] {
  const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const or = matrix[0] * r + matrix[1] * g + matrix[2] * b + matrix[3];
  const og = matrix[4] * r + matrix[5] * g + matrix[6] * b + matrix[7];
  const ob = matrix[8] * r + matrix[9] * g + matrix[10] * b + matrix[11];
  return [clamp01(or), clamp01(og), clamp01(ob)];
}

// ── 4-Regime Scale Router ──

export interface ScaleRoutingDecision {
  scale: number;
  regime: HyperResScaleRegime;
  regimeCode: 0 | 1 | 2 | 3;
  needsMicroCnn: boolean;
  needsEasuRefinement: boolean;
}

/**
 * 4-Regime Scale Router:
 *  - `< 1.02x`: `bypass-deband` (bypass upscaling, lightweight deband + color matrix only)
 *  - `1.02x – 1.40x`: `easu` (EASU + anti-ringing + deband + color)
 *  - `1.40x – 2.05x`: `hyperres-2x` (HyperRes-2× Micro-CNN + SSim BP + Hessian-Valley + UASE-AR + ASJBU + deband + color)
 *  - `> 2.05x`: `hyperres-2x-easu` (HyperRes-2× followed by EASU refinement pass)
 */
export function selectScaleRegime(
  srcWidth: number,
  srcHeight: number,
  outWidth: number,
  outHeight: number,
  fitMode?: Anime4KFitMode
): ScaleRoutingDecision {
  const safeSrcW = Math.max(1, srcWidth || 1);
  const safeSrcH = Math.max(1, srcHeight || 1);
  const safeOutW = Math.max(1, outWidth || safeSrcW);
  const safeOutH = Math.max(1, outHeight || safeSrcH);
  const scale =
    fitMode === "contain"
      ? Math.min(safeOutW / safeSrcW, safeOutH / safeSrcH)
      : Math.max(safeOutW / safeSrcW, safeOutH / safeSrcH);

  if (scale < 1.02) {
    return {
      scale,
      regime: "bypass-deband",
      regimeCode: 0,
      needsMicroCnn: false,
      needsEasuRefinement: false,
    };
  }
  if (scale <= 1.4) {
    return {
      scale,
      regime: "easu",
      regimeCode: 1,
      needsMicroCnn: false,
      needsEasuRefinement: false,
    };
  }
  if (scale <= 2.05) {
    return {
      scale,
      regime: "hyperres-2x",
      regimeCode: 2,
      needsMicroCnn: true,
      needsEasuRefinement: false,
    };
  }
  return {
    scale,
    regime: "hyperres-2x-easu",
    regimeCode: 3,
    needsMicroCnn: true,
    needsEasuRefinement: true,
  };
}

// ── Dynamic Resolution Scaling (DRS) ──

export interface DrsInput {
  stageWidth: number;
  stageHeight: number;
  dpr?: number;
  tier?: DrsDeviceTier;
  isMobile?: boolean;
  isTheaterOrFullscreen?: boolean;
  hasDiscreteGpu?: boolean;
  /** Optional native video source dimensions; HyperRes-2× will NEVER downscale below srcWidth × srcHeight. */
  srcWidth?: number;
  srcHeight?: number;
  /** Optional continuous PID DRS scale factor (`0.5 .. 1.0`) applied to pixel budget without collapsing below upscale floor. */
  drsScale?: number;
}

export interface DrsResult {
  width: number;
  height: number;
  pixels: number;
  maxPixels: number;
  tier: DrsDeviceTier;
  bypassed: boolean;
}

export function alignTo16(dim: number): number {
  if (!Number.isFinite(dim) || dim <= 0) return DRS_ALIGNMENT_PX;
  return Math.max(DRS_ALIGNMENT_PX, Math.round(dim / DRS_ALIGNMENT_PX) * DRS_ALIGNMENT_PX);
}

export function resolveDrsTier(input: {
  tier?: DrsDeviceTier;
  dpr?: number;
  isMobile?: boolean;
  isTheaterOrFullscreen?: boolean;
  hasDiscreteGpu?: boolean;
}): DrsDeviceTier {
  if (input.tier) return input.tier;
  const dpr = typeof input.dpr === "number" && Number.isFinite(input.dpr) && input.dpr > 0 ? input.dpr : 1;
  if (input.isMobile) {
    return dpr <= 1.5 ? "mobile-balanced" : "flagship-mobile";
  }
  if (input.hasDiscreteGpu) {
    return "desktop-dgpu";
  }
  if (input.isTheaterOrFullscreen) {
    return "theater-igpu";
  }
  if (dpr <= 1.5) {
    return "inline-desktop";
  }
  return "theater-igpu";
}

/**
 * Computes 16px-aligned DRS backing resolution capped by device tier pixel budget,
 * and flags `bypassed: true` when physical stage pixels `< 0.12 Mpx`.
 */
export function computeDrsTargetDimensions(input: DrsInput): DrsResult {
  const dpr =
    typeof input.dpr === "number" && Number.isFinite(input.dpr) && input.dpr > 0
      ? Math.min(4, input.dpr)
      : 1;
  const tier = resolveDrsTier(input);
  const maxPixels = DRS_TIER_MAX_PIXELS[tier];

  const rawW = Math.max(0, input.stageWidth) * dpr;
  const rawH = Math.max(0, input.stageHeight) * dpr;
  const rawPixels = rawW * rawH;

  if (!Number.isFinite(rawPixels) || rawPixels < DRS_MIN_BYPASS_PIXELS) {
    const w = alignTo16(rawW);
    const h = alignTo16(rawH);
    return {
      width: w,
      height: h,
      pixels: w * h,
      maxPixels,
      tier,
      bypassed: true,
    };
  }

  const srcW =
    typeof input.srcWidth === "number" && Number.isFinite(input.srcWidth) && input.srcWidth > 0
      ? Math.round(input.srcWidth)
      : 0;
  const srcH =
    typeof input.srcHeight === "number" && Number.isFinite(input.srcHeight) && input.srcHeight > 0
      ? Math.round(input.srcHeight)
      : 0;

  let scaledW = rawW;
  let scaledH = rawH;

  // When upscaling sub-1080p sources (e.g. 360p/480p/720p), ensure target aims at least
  // toward 2× (capped at 1920×1080) instead of staying trapped at a small CSS/portrait stage.
  if (srcW > 0 && srcH > 0 && srcH < 1080) {
    const targetUpW = Math.min(srcW * 2, 1920);
    const targetUpH = Math.min(srcH * 2, 1080);
    const minW = Math.max(rawW, targetUpW);
    const minH = Math.max(rawH, targetUpH);
    if (minW > scaledW || minH > scaledH) {
      const upRatio = Math.max(minW / Math.max(1, scaledW), minH / Math.max(1, scaledH));
      scaledW *= upRatio;
      scaledH *= upRatio;
    }
  }

  // Apply optional continuous PID DRS scale factor to the target/budget without collapsing sub-1080p upscaling
  const drsScale =
    typeof input.drsScale === "number" && Number.isFinite(input.drsScale) && input.drsScale > 0
      ? Math.max(0.5, Math.min(1.0, input.drsScale))
      : 1.0;

  let effectiveMaxPixels = maxPixels;
  if (drsScale < 0.999) {
    scaledW *= drsScale;
    scaledH *= drsScale;
    effectiveMaxPixels = Math.round(maxPixels * drsScale * drsScale);
    if (srcW > 0 && srcH > 0 && srcH < 1080) {
      const floorH = Math.min(1080, Math.ceil(srcH * 1.15));
      const floorW = Math.min(1920, Math.ceil(srcW * 1.15));
      if (scaledH < floorH || scaledW < floorW) {
        const floorRatio = Math.max(floorW / Math.max(1, scaledW), floorH / Math.max(1, scaledH));
        scaledW *= floorRatio;
        scaledH *= floorRatio;
      }
      effectiveMaxPixels = Math.min(maxPixels, Math.max(effectiveMaxPixels, floorW * floorH));
    }
  }

  const targetPixels = scaledW * scaledH;
  if (targetPixels > effectiveMaxPixels) {
    const ratio = Math.sqrt(effectiveMaxPixels / targetPixels);
    scaledW *= ratio;
    scaledH *= ratio;
  }

  let width = alignTo16(scaledW);
  let height = alignTo16(scaledH);

  // If rounding up to 16px nudged pixels slightly past budget, step down by 16px on the longer axis
  while (width * height > maxPixels && (width > DRS_ALIGNMENT_PX || height > DRS_ALIGNMENT_PX)) {
    if (width >= height && width > DRS_ALIGNMENT_PX) {
      width -= DRS_ALIGNMENT_PX;
    } else if (height > DRS_ALIGNMENT_PX) {
      height -= DRS_ALIGNMENT_PX;
    } else {
      break;
    }
  }

  // Never downscale a source (e.g., 1080p) below its native resolution on phones or
  // pixel-budget-constrained tiers. If the stage/DRS target would shrink the video:
  //  - If native resolution fits within the tier pixel budget, run 1:1 native detail/deband.
  //  - If native resolution exceeds the tier pixel budget, bypass GPU upscaling cleanly so
  //    the native <video> presents crisp full-resolution frames with zero downscaling.
  if (srcW > 0 && srcH > 0 && (width < srcW || height < srcH)) {
    const nativePixels = srcW * srcH;
    const exceedsBudget = nativePixels > maxPixels;
    return {
      width: srcW,
      height: srcH,
      pixels: nativePixels,
      maxPixels,
      tier,
      bypassed: exceedsBudget,
    };
  }

  return {
    width,
    height,
    pixels: width * height,
    maxPixels,
    tier,
    bypassed: false,
  };
}

// ── fitMode UV Crop & Viewport Math ──

export interface FitModeUvTransform {
  /** UV scale applied to canvas `[0,1]` coordinate: `videoUv = canvasUv * uvScale + uvOffset`. */
  uvScaleX: number;
  uvScaleY: number;
  uvOffsetX: number;
  uvOffsetY: number;
  /** Letterbox/pillarbox mask bounds in canvas UV space (used in `contain` mode). */
  visibleMinX: number;
  visibleMaxX: number;
  visibleMinY: number;
  visibleMaxY: number;
}

/**
 * Computes exact UV transform for `contain`, `cover`, and `fill` modes so the
 * full-stage GPU canvas matches `<video class="object-contain|object-cover|object-fill">`
 * pixel-for-pixel with zero double-image bleed.
 */
export function computeFitModeUvTransform(
  fitMode: Anime4KFitMode,
  srcWidth: number,
  srcHeight: number,
  stageWidth: number,
  stageHeight: number
): FitModeUvTransform {
  const safeSrcW = Math.max(1, srcWidth || 1);
  const safeSrcH = Math.max(1, srcHeight || 1);
  const safeStageW = Math.max(1, stageWidth || safeSrcW);
  const safeStageH = Math.max(1, stageHeight || safeSrcH);

  if (fitMode === "fill") {
    return {
      uvScaleX: 1,
      uvScaleY: 1,
      uvOffsetX: 0,
      uvOffsetY: 0,
      visibleMinX: 0,
      visibleMaxX: 1,
      visibleMinY: 0,
      visibleMaxY: 1,
    };
  }

  const srcAspect = safeSrcW / safeSrcH;
  const stageAspect = safeStageW / safeStageH;

  if (Math.abs(srcAspect - stageAspect) < 1e-4) {
    return {
      uvScaleX: 1,
      uvScaleY: 1,
      uvOffsetX: 0,
      uvOffsetY: 0,
      visibleMinX: 0,
      visibleMaxX: 1,
      visibleMinY: 0,
      visibleMaxY: 1,
    };
  }

  if (fitMode === "cover") {
    if (srcAspect > stageAspect) {
      // Source is wider than stage: crop left/right
      const scaleX = stageAspect / srcAspect;
      return {
        uvScaleX: scaleX,
        uvScaleY: 1,
        uvOffsetX: (1 - scaleX) * 0.5,
        uvOffsetY: 0,
        visibleMinX: 0,
        visibleMaxX: 1,
        visibleMinY: 0,
        visibleMaxY: 1,
      };
    }
    // Source is taller than stage: crop top/bottom
    const scaleY = srcAspect / stageAspect;
    return {
      uvScaleX: 1,
      uvScaleY: scaleY,
      uvOffsetX: 0,
      uvOffsetY: (1 - scaleY) * 0.5,
      visibleMinX: 0,
      visibleMaxX: 1,
      visibleMinY: 0,
      visibleMaxY: 1,
    };
  }

  // `contain`: letterbox (top/bottom bars) or pillarbox (left/right bars)
  if (srcAspect > stageAspect) {
    // Letterbox: video fills width, centered vertically
    const visH = stageAspect / srcAspect;
    const minY = (1 - visH) * 0.5;
    const maxY = minY + visH;
    return {
      uvScaleX: 1,
      uvScaleY: 1 / visH,
      uvOffsetX: 0,
      uvOffsetY: -minY / visH,
      visibleMinX: 0,
      visibleMaxX: 1,
      visibleMinY: minY,
      visibleMaxY: maxY,
    };
  }

  // Pillarbox: video fills height, centered horizontally
  const visW = srcAspect / stageAspect;
  const minX = (1 - visW) * 0.5;
  const maxX = minX + visW;
  return {
    uvScaleX: 1 / visW,
    uvScaleY: 1,
    uvOffsetX: -minX / visW,
    uvOffsetY: 0,
    visibleMinX: minX,
    visibleMaxX: maxX,
    visibleMinY: 0,
    visibleMaxY: 1,
  };
}

// ── 24fps Bresenham / Fractional-Accumulator Cadence Scheduler ──

export interface BresenhamCadence {
  /**
   * Advances scheduler to `nowMs`. Returns `true` when a frame should be rendered.
   * Produces exact 3:2 cadence (24 fps) on 60 Hz displays instead of naive 20.0 fps aliasing.
   */
  shouldRender: (nowMs: number, mediaTimeSec?: number) => boolean;
  reset: () => void;
}

export function createBresenhamCadence(targetFps = 24): BresenhamCadence {
  const fps = Math.max(1, Math.min(120, targetFps));
  const framePeriodMs = 1000 / fps;
  let lastNowMs = -1;
  let accumulatorMs = framePeriodMs; // render first tick immediately
  let lastMediaTime = -1;

  return {
    shouldRender(nowMs: number, mediaTimeSec?: number): boolean {
      if (typeof mediaTimeSec === "number" && Number.isFinite(mediaTimeSec)) {
        if (lastMediaTime >= 0) {
          const mediaDelta = mediaTimeSec - lastMediaTime;
          // Only short-circuit on seek/discontinuity (backwards jump or >250ms jump),
          // NOT on normal advancing playback where mediaTime ticks every rAF!
          if (mediaDelta < -1e-4 || mediaDelta > 0.25) {
            lastMediaTime = mediaTimeSec;
            lastNowMs = nowMs;
            accumulatorMs = 0;
            return true;
          }
        }
        lastMediaTime = mediaTimeSec;
      }

      if (lastNowMs < 0) {
        lastNowMs = nowMs;
        accumulatorMs = 0;
        return true;
      }

      const dt = Math.max(0, Math.min(250, nowMs - lastNowMs));
      lastNowMs = nowMs;
      accumulatorMs += dt;

      if (accumulatorMs + 1e-3 >= framePeriodMs) {
        accumulatorMs -= framePeriodMs;
        if (accumulatorMs > framePeriodMs) {
          accumulatorMs = accumulatorMs % framePeriodMs;
        }
        return true;
      }
      return false;
    },
    reset(): void {
      lastNowMs = -1;
      accumulatorMs = framePeriodMs;
      lastMediaTime = -1;
    },
  };
}

// ── 4× In-Shader Magnifier Loupe & Honest Telemetry HUD ──

export interface HyperResLoupeConfig {
  enabled: boolean;
  /** Normalized horizontal center in `[0.05, 0.95]`. */
  x: number;
  /** Normalized vertical center in `[0.05, 0.95]`. */
  y: number;
  /** Normalized radius relative to min(width, height) in `[0.08, 0.35]`. */
  radius: number;
  /** Zoom magnification factor (default 4.0×). */
  zoom: number;
}

export const DEFAULT_HYPERRES_LOUPE: Readonly<HyperResLoupeConfig> = {
  enabled: false,
  x: 0.5,
  y: 0.5,
  radius: 0.18,
  zoom: 4.0,
};

export function clampLoupeConfig(input: Partial<HyperResLoupeConfig>): HyperResLoupeConfig {
  const clamp = (v: unknown, min: number, max: number, fb: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fb;
  return {
    enabled: Boolean(input.enabled),
    x: clamp(input.x, 0.05, 0.95, DEFAULT_HYPERRES_LOUPE.x),
    y: clamp(input.y, 0.05, 0.95, DEFAULT_HYPERRES_LOUPE.y),
    radius: clamp(input.radius, 0.08, 0.35, DEFAULT_HYPERRES_LOUPE.radius),
    zoom: clamp(input.zoom, 2.0, 8.0, DEFAULT_HYPERRES_LOUPE.zoom),
  };
}

export interface HyperResTelemetryInput {
  preset: Anime4KPreset;
  backend: Anime4KBackend;
  srcHeight: number;
  outHeight: number;
  frameTimeMs?: number | null;
  drsBypassed?: boolean;
  drsScaled?: boolean;
  scaleRegime?: HyperResScaleRegime;
  tainted?: boolean;
  contextLost?: boolean;
}

/**
 * Formats an honest telemetry HUD line reflecting real resolution transition and GPU frame time:
 *  - `720p -> 1440p • 1.8 ms`
 *  - `720p -> 1080p (DRS) • 2.4 ms`
 *  - `720p -> 720p (Bypass)`
 *  - `CSS Fallback` / `Off`
 */
export function formatHyperResTelemetryHud(input: HyperResTelemetryInput): string {
  if (input.preset === "off") return "Off";
  if (input.tainted || input.backend === "css") return "CSS Fallback";
  if (input.contextLost) return "GPU Recovering…";
  if (input.backend === "noop") return "Native";

  const srcP = input.srcHeight > 0 ? Math.round(input.srcHeight) : 0;
  const rawOutP = input.outHeight > 0 ? Math.round(input.outHeight) : srcP;
  const outP = srcP > 0 ? Math.max(srcP, rawOutP) : rawOutP;

  if (
    input.drsBypassed ||
    input.scaleRegime === "bypass-deband" ||
    (srcP > 0 && rawOutP > 0 && rawOutP < srcP)
  ) {
    return srcP > 0 ? `${srcP}p -> ${srcP}p (Bypass)` : "Bypass";
  }

  const resPart = srcP > 0 && outP > 0 ? `${srcP}p -> ${outP}p` : "HyperRes-2×";
  const drsSuffix = input.drsScaled ? " (DRS)" : "";
  const timePart =
    typeof input.frameTimeMs === "number" && Number.isFinite(input.frameTimeMs) && input.frameTimeMs > 0
      ? ` • ${input.frameTimeMs.toFixed(1)} ms`
      : "";
  return `${resPart}${drsSuffix}${timePart}`;
}

/**
 * Formats a clear, user-facing HyperRes-2× status readout for the Player Settings card.
 * Never displays a downscaled output height (e.g. `720p -> 576p` or `1080p -> 960p`):
 *  - True upscale: `720p → 1440p (1.8 ms)`
 *  - Active 1:1 / constrained viewport: `720p → 2× Enhanced (3.1 ms)`
 *  - Bypassed: `720p Native (Bypass)`
 *  - Fallback / Off: `CSS Fallback`, `GPU Recovering…`, `Native`, `Off`
 */
export function formatHyperResControlsStatus(input: HyperResTelemetryInput): string {
  if (input.preset === "off") return "Off";
  if (input.tainted || input.backend === "css") return "CSS Fallback";
  if (input.contextLost) return "GPU Recovering…";
  if (input.backend === "noop") return "Native";

  const srcP = input.srcHeight > 0 ? Math.round(input.srcHeight) : 0;
  const rawOutP = input.outHeight > 0 ? Math.round(input.outHeight) : 0;
  const timePart =
    typeof input.frameTimeMs === "number" && Number.isFinite(input.frameTimeMs) && input.frameTimeMs > 0
      ? ` (${input.frameTimeMs.toFixed(1)} ms)`
      : "";

  if (input.drsBypassed) {
    return srcP > 0 ? `${srcP}p Native (Bypass)` : "Native (Bypass)";
  }

  if (srcP > 0 && rawOutP > srcP) {
    const drsSuffix = input.drsScaled ? " DRS" : "";
    return `${srcP}p → ${rawOutP}p${drsSuffix}${timePart}`;
  }

  if (srcP > 0) {
    return `${srcP}p → 2× Enhanced${timePart}`;
  }

  return `HyperRes-2× Active${timePart}`;
}
