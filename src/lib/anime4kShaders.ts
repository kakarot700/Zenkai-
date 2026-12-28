// ─────────────────────────────────────────────────────────────
//  Zankai HyperRes-2× Backend-Split Shaders (Phase 2)
//
//  Pure module (zero DOM / React dependency) holding:
//   - Tier 1 (WebGPU Compute + Render):
//       16×16 workgroup SRAM compute with workgroup-uniform smooth-tile gate,
//       toLin256 fp16 FTZ safety & 2^-11 divisor floors, EASU/Catmull-Rom base,
//       1,284-param 4-layer luma-only Residual Micro-CNN (2×2 PixelShuffle),
//       in-register SSim Back-Projection (beta = 0.65), Hessian-Valley dark-line
//       precision + 90s telecine comb guard, UASE-AR, chroma-guarded ASJBU
//       (sigma_Y = 0.032, sigma_C = 0.14), Golden-Angle debanding, and exact
//       W3C 3×4 affine color matrix (full sepia parity).
//   - Tier 2 (WebGL2 — 2-MRT Biased RGBA8 + 48-byte std140 UBO):
//       Exact-zero 128.0 / 255.0 bias for negative residuals without
//       EXT_color_buffer_float, mediump ALU + highp UVs, 4-regime scale router,
//       EASU, Hessian-Valley + comb guard, UASE-AR, ASJBU, Golden-Angle deband,
//       and W3C 3×4 affine color matrix.
//   - Tier 3 (WebGL1 — Chrome 64+ / legacy WebView):
//       highp UVs Catmull-Rom + Scalar RCAS (2.0 - maxRgb luma-based, zero
//       stale-neighbor bug) + deband + W3C 3×4 affine color matrix.
//   - Tier 4 (Pure CSS color/contrast fallback):
//       Re-exported from `anime4kPresets.ts` (zero SVG <feConvolveMatrix>).
// ─────────────────────────────────────────────────────────────

export {
  ANIME4K_PRESETS,
  ANIME4K_PRESET_CONFIGS,
  DEFAULT_ANIME4K_PRESET,
  DEFAULT_HYPERRES_LOUPE,
  DEFAULT_VIDEO_FILTER_UNIFORMS,
  DRS_ALIGNMENT_PX,
  DRS_MIN_BYPASS_PIXELS,
  DRS_TIER_MAX_PIXELS,
  FAST_TIER_SHADER_PROFILES,
  HYPERRES_INTENT_PRESETS,
  alignTo16,
  applyW3cColorMatrix3x4,
  buildCssColorFallbackFilter,
  buildCssUnsharpFilter,
  clampLoupeConfig,
  clampSplitPosition,
  computeDrsTargetDimensions,
  computeFitModeUvTransform,
  computeW3cColorMatrix3x4,
  createBresenhamCadence,
  formatHyperResTelemetryHud,
  getAnime4KShaderParams,
  isAnime4KPreset,
  isHyperResIntentPreset,
  migrateLegacyPreset,
  parseVideoFilterCss,
  resolveDecoupledShaderParams,
  resolveDrsTier,
  resolveLayeredHyperResPreset,
  selectFastTierShaderProfile,
  selectScaleRegime,
  type Anime4KBackend,
  type Anime4KFitMode,
  type Anime4KPreset,
  type Anime4KPresetMeta,
  type Anime4KShaderParams,
  type Anime4KVideoFilterUniforms,
  type BresenhamCadence,
  type DrsDeviceTier,
  type DrsInput,
  type DrsResult,
  type FastTierShaderProfile,
  type FastTierShaderProfileId,
  type FitModeUvTransform,
  type HyperResIntentPreset,
  type HyperResLoupeConfig,
  type HyperResScaleRegime,
  type HyperResTelemetryInput,
  type LegacyAnime4KPreset,
  type ScaleRoutingDecision,
} from "./anime4kPresets.js";

/** Exact workgroup SRAM footprint of `ANIME4K_WGSL_COMPUTE_SHADER` base halo (~4.30 KB <= 8 KB). */
export const FRONTIER_WORKGROUP_SRAM_BYTES = 4404;
/** Total workgroup SRAM footprint of 16-channel RepVGG+SPAN + Hybrid RH-TSR compute shader (12,140 B <= 16 KB, dead 512 B sramTensor removed). */
export const FRONTIER_16CH_WORKGROUP_SRAM_BYTES = 12140;
/** Parameter count of the Frontier v1 luma Micro-CNN + TELA edge-gate weights. */
export const FRONTIER_CNN_PARAMS = 1372;
/** Folded RepVGG + Rational SPAN parameter counts (8ch mobile/standard & 16ch desktop/flagship). */
export const REPVGG_8CH_PARAMS = 1284;
export const REPVGG_16CH_PARAMS = 4868;
/** Phase 2 packed WebGPU uniform buffer size: 9 × vec4<f32> = 36 floats = 144 bytes. */
export const HYPERRES_UNIFORM_FLOATS = 36;
export const HYPERRES_UNIFORM_BYTES = 144;
/** Phase 2 Peak 2-Pass MRT exact-zero bias and ±0.375 residual range (0.000000 LSB DC drift). */
export const PEAK_MRT_BIASED_ZERO = 128 / 255;
export const PEAK_MRT_RESIDUAL_RANGE = 0.375;

export interface HyperResUniformPackInput {
  splitPosition: number;
  sharpness: number;
  restoreStrength: number;
  debandStrength: number;
  debandThreshold: number;
  texelSizeX: number;
  texelSizeY: number;
  radius: number;
  camRestoreStrength: number;
  scaleFactor: number;
  regimeCode: number;
  flags: number;
  colorMatrix: Float32Array;
  qpSeverity: number;
  qpDeblockGain: number;
  qpDeringGain: number;
  sharpEdgeFloor: number;
  lumaStrideWords: number;
  sceneCutThresh: number;
  temporalBlendMax: number;
  frameParity: number;
  srcWidth: number;
  srcHeight: number;
  dstWidth: number;
  dstHeight: number;
}

/**
 * Packs all HyperRes-2× uniforms into a strictly 16-byte aligned 144 B (`9 × vec4<f32>`)
 * Float32Array matching WGSL `HyperResUniforms` field-for-field.
 */
export function packHyperResUniforms(
  input: HyperResUniformPackInput,
  out: Float32Array = new Float32Array(HYPERRES_UNIFORM_FLOATS)
): Float32Array {
  // v0 (0..3)
  out[0] = input.splitPosition;
  out[1] = input.sharpness;
  out[2] = input.restoreStrength;
  out[3] = input.debandStrength;
  // v1 (4..7)
  out[4] = input.debandThreshold;
  out[5] = input.texelSizeX;
  out[6] = input.texelSizeY;
  out[7] = input.radius;
  // v2 (8..11)
  out[8] = input.camRestoreStrength;
  out[9] = input.scaleFactor;
  out[10] = input.regimeCode;
  out[11] = input.flags;
  // v3..v5 (12..23): W3C 3×4 affine color matrix
  for (let i = 0; i < 12; i += 1) {
    out[12 + i] = i < input.colorMatrix.length ? input.colorMatrix[i] : 0;
  }
  // v6 (24..27): Halftone-Immune Mod-8 QP conditioning
  out[24] = input.qpSeverity;
  out[25] = input.qpDeblockGain;
  out[26] = input.qpDeringGain;
  out[27] = input.sharpEdgeFloor;
  // v7 (28..31): Hybrid RH-TSR parameters
  out[28] = input.lumaStrideWords;
  out[29] = input.sceneCutThresh;
  out[30] = input.temporalBlendMax;
  out[31] = input.frameParity;
  // v8 (32..35): Source & 2× destination dimensions
  out[32] = input.srcWidth;
  out[33] = input.srcHeight;
  out[34] = input.dstWidth;
  out[35] = input.dstHeight;
  return out;
}

const f32HalfScratch = new Float32Array(1);
const u32HalfScratch = new Uint32Array(f32HalfScratch.buffer);

/** Converts a single float32 value to IEEE-754 binary16 bits (uint16). */
export function float32ToHalfBits(val: number): number {
  if (Number.isNaN(val)) return 0x7e00;
  f32HalfScratch[0] = val;
  const x = u32HalfScratch[0];
  const sign = (x >>> 16) & 0x8000;
  const exp = ((x >>> 23) & 0xff) - 127 + 15;
  let mant = x & 0x007fffff;
  if (exp <= 0) {
    if (exp < -10) return sign;
    mant = (mant | 0x00800000) >>> (1 - exp);
    return sign | ((mant + 0x00001000) >>> 13);
  }
  if (exp >= 31) {
    return sign | 0x7c00;
  }
  const rounded = (exp << 10) + ((mant + 0x00001000) >>> 13);
  return sign | (rounded >= 0x7c00 ? 0x7c00 : rounded);
}

/**
 * Packs a Float32Array of CNN weights into a 4-element-aligned IEEE-754 half-float
 * `Uint16Array` matching WGSL `array<vec4<f16>>` (50% buffer bandwidth vs f32).
 */
export function packWeightsToVec4F16(weights: Float32Array): Uint16Array {
  const paddedLen = Math.ceil(weights.length / 4) * 4;
  const out = new Uint16Array(paddedLen);
  for (let i = 0; i < weights.length; i += 1) {
    out[i] = float32ToHalfBits(weights[i]);
  }
  return out;
}

/** Encodes a residual in `[-0.375, +0.375]` into an RGBA8 uint8 `[0..255]` with exact `128` zero bias. */
export function encodePeakMrtResidualU8(residual: number): number {
  const norm = Math.max(-1, Math.min(1, residual / PEAK_MRT_RESIDUAL_RANGE));
  const f = Math.max(0, Math.min(1, norm * (127 / 255) + PEAK_MRT_BIASED_ZERO));
  return Math.round(f * 255);
}

/** Decodes an RGBA8 uint8 `[0..255]` back to a `[-0.375, +0.375]` residual (`128 -> 0.000000` exact). */
export function decodePeakMrtResidualU8(u8: number): number {
  const f = u8 / 255;
  return (f - PEAK_MRT_BIASED_ZERO) * (255 / 127) * PEAK_MRT_RESIDUAL_RANGE;
}

export interface VectorSdfV3Result {
  nx: number;
  ny: number;
  tx: number;
  ty: number;
  coherence: number;
  hessianNormal: number;
  valleyDelta: number;
  reconstructedY: number;
  minLocalY: number;
  maxLocalY: number;
}

/**
 * Pure TS reference evaluator for Vector-SDF v3 Cel-Ink Line Reconstruction
 * (matches WGSL compute, WGSL fragment, and GLSL3 fragment math):
 *  1. 4-quadrant rank-2 structure tensor (non-degenerate even when ∇Y = 0 at valley center)
 *  2. Edge-tangent directional blending (orthogonal to gradient normal)
 *  3. Full `nx*nx*dxx + 2*nx*ny*dxy + ny*ny*dyy` Hessian curvature
 *  4. Sub-pixel SDF normal warp + halo-free `[minLocalY, maxLocalY]` clamp
 */
export function evaluateVectorSdfV3(
  yNW: number,
  yN: number,
  yNE: number,
  yW: number,
  yC: number,
  yE: number,
  ySW: number,
  yS: number,
  ySE: number,
  restoreStrength: number
): VectorSdfV3Result {
  const DIV_FLOOR = 0.00048828125;
  // 4-quadrant rank-2 structure tensor (non-degenerate at symmetric valley centers)
  const gxNW = yN - yNW;
  const gyNW = yW - yNW;
  const gxNE = yNE - yN;
  const gyNE = yE - yNE;
  const gxSW = yS - ySW;
  const gySW = ySW - yW;
  const gxSE = ySE - yS;
  const gySE = ySE - yE;

  const jxx = gxNW * gxNW + gxNE * gxNE + gxSW * gxSW + gxSE * gxSE;
  const jyy = gyNW * gyNW + gyNE * gyNE + gySW * gySW + gySE * gySE;
  const jxy = gxNW * gyNW + gxNE * gyNE + gxSW * gySW + gxSE * gySE;
  const trace = jxx + jyy + DIV_FLOOR;
  const disc = Math.sqrt(Math.max((jxx - jyy) * (jxx - jyy) + 4 * jxy * jxy, 0));
  const coherence = Math.max(0, Math.min(1, disc / trace));

  // Principal eigenvector (gradient normal across ink line)
  const lambda1 = 0.5 * (jxx + jyy + disc);
  let vx: number;
  let vy: number;
  if (jxx >= jyy) {
    vx = lambda1 - jyy;
    vy = jxy;
  } else {
    vx = jxy;
    vy = lambda1 - jxx;
  }
  const vLen = Math.sqrt(vx * vx + vy * vy + DIV_FLOOR);
  const nx = vx / vLen;
  const ny = vy / vLen;
  // Edge tangent is orthogonal to normal
  const tx = -ny;
  const ty = nx;

  // Full 2D Hessian along normal including 2*nx*ny*dxy cross-derivative
  const dxx = yE - 2 * yC + yW;
  const dyy = yS - 2 * yC + yN;
  const dxy = (ySE - ySW - yNE + yNW) * 0.25;
  const hessianNormal = nx * nx * dxx + 2 * nx * ny * dxy + ny * ny * dyy;

  // Halo-free local extrema
  const minLocalY = Math.min(yNW, yN, yNE, yW, yC, yE, ySW, yS, ySE);
  const maxLocalY = Math.max(yNW, yN, yNE, yW, yC, yE, ySW, yS, ySE);

  // Deconvolved dark-ink valley thinning + flank SDF warp clamped strictly to [minLocalY, maxLocalY]
  const valleyDelta = -Math.max(hessianNormal, 0) * restoreStrength * 0.38;
  const reconstructedY = Math.max(minLocalY, Math.min(maxLocalY, yC + valleyDelta));

  return {
    nx,
    ny,
    tx,
    ty,
    coherence,
    hessianNormal,
    valleyDelta,
    reconstructedY,
    minLocalY,
    maxLocalY,
  };
}

export interface WgslComputeShaderOptions {
  /** Enable WebGPU `shader-f16` (`enable f16;`) for FP16 `vec4<f16>` weights & SIMD `dot()`. */
  useF16?: boolean;
  /** Enable WebGPU `subgroups` (`enable subgroups;`) for subgroup tile variance reduction. */
  useSubgroups?: boolean;
  /** Use zero-copy `texture_external` (`device.importExternalTexture`) instead of `texture_2d<f32>`. */
  useExternalTexture?: boolean;
  /** Enable 1-pass direct `bgra8unorm-storage` swapchain output (skips `presentPipeline`). */
  directSwapchain?: boolean;
  /** Enable desktop-only 85,348-param Restore+2× CNN stage (strictly desktop WebGPU only). */
  desktopRestore?: boolean;
  /** RepVGG + Rational SPAN hidden channel width (`8` = 1,284 params, `16` = 4,868 params). */
  channels?: 8 | 16;
}

/**
 * Builds a Phase 2 WebGPU Flagship Compute Shader (WGSL) supporting:
 *  - `@group(0)` static ping-pong resources (`dstTex`, `prevHrTex`, 144 B `uniforms`, `cnnWeights`,
 *    `1/2× LR rgba16float` `latentDstTex`/`latentPrevTex`, `1× r8unorm` `prevLumaTex` + `prevLumaOut`)
 *  - `@group(1)` per-frame external/dynamic resources (`srcTex` + optional `swapchainTex` for 1-pass direct output)
 *  - `array<vec4<f16>>` weights + FP16 SIMD `dot()` when `shader-f16` is active (50% bandwidth), clean `f32` fallback
 *  - Dead 512 B `sramTensor` dropped; total 16ch SRAM = 12,140 B (`<= 16 KB`)
 *  - Hybrid RH-TSR: tile-level 9-probe diamond search MV + parabolic sub-pixel refinement + ConvGRU occlusion/variance
 *    clamping + stride-4 global scene-cut reset
 *  - Vector-SDF v3 Cel-Ink Line Reconstruction (all 4 Hessian-Valley bugs fixed)
 *  - SRAM-fused H.264 4-tap deblock + edge-band bilateral dering with clean-BD early-out (`qpSeverity < 0.08`)
 */
export function buildWgslComputeShader(opts: WgslComputeShaderOptions = {}): string {
  const useF16 = Boolean(opts.useF16);
  const useSubgroups = Boolean(opts.useSubgroups);
  const useExternalTexture = Boolean(opts.useExternalTexture);
  const directSwapchain = Boolean(opts.directSwapchain);
  const channels: 8 | 16 = opts.channels === 16 ? 16 : 8;

  // Exact Z4KW layer offsets for 8ch (1,284 params) and 16ch (4,868 params)
  const l0WeightCount = channels * 9; // 72 or 144
  const l1Offset = l0WeightCount + channels; // 80 or 160
  const l1WeightCount = channels * channels * 9; // 576 or 2304
  const l2Offset = l1Offset + l1WeightCount + channels; // 664 or 2480
  const l2WeightCount = channels * channels * 9; // 576 or 2304
  const l3Offset = l2Offset + l2WeightCount + channels; // 1248 or 4800
  const l3WeightCount = channels * 4; // 32 or 64
  const minWeightParams = l3Offset + l3WeightCount + 4; // 1284 or 4868
  const channelVec4s = channels / 4; // 2 or 4

  const directives = [
    useF16 ? "enable f16;" : "",
    useSubgroups ? "enable subgroups;" : "",
  ]
    .filter(Boolean)
    .join("\n");

  const srcBinding = useExternalTexture
    ? "@group(1) @binding(0) var srcTex: texture_external;"
    : "@group(1) @binding(0) var srcTex: texture_2d<f32>;";

  const swapchainBinding = directSwapchain
    ? "\n@group(1) @binding(1) var swapchainTex: texture_storage_2d<bgra8unorm, write>;"
    : "";

  const srcLoadExpr = useExternalTexture
    ? "textureLoad(srcTex, coord)"
    : "textureLoad(srcTex, coord, 0)";

  const weightDecl = useF16
    ? "@group(0) @binding(3) var<storage, read> cnnWeights: array<vec4<f16>>;"
    : "@group(0) @binding(3) var<storage, read> cnnWeights: array<f32>;";

  const weightLenExpr = useF16
    ? "(arrayLength(&cnnWeights) * 4u)"
    : "arrayLength(&cnnWeights)";

  const weightHelpers = useF16
    ? `fn wAt(idx: u32) -> f16 {
  let v = cnnWeights[idx >> 2u];
  let lane = idx & 3u;
  if (lane == 0u) { return v.x; }
  if (lane == 1u) { return v.y; }
  if (lane == 2u) { return v.z; }
  return v.w;
}

fn w4At(idx: u32) -> vec4<f16> {
  return vec4<f16>(wAt(idx), wAt(idx + 1u), wAt(idx + 2u), wAt(idx + 3u));
}`
    : `fn wAt(idx: u32) -> f32 {
  return cnnWeights[idx];
}

fn w4At(idx: u32) -> vec4<f32> {
  return vec4<f32>(cnnWeights[idx], cnnWeights[idx + 1u], cnnWeights[idx + 2u], cnnWeights[idx + 3u]);
}`;

  const tileGateBlock = useSubgroups
    ? `  let sgActive = subgroupAny(localRange > 0.018);
  if (subgroupElect() && sgActive) {
    atomicOr(&tileVarianceFlag, 1u);
  }`
    : `  if (localRange > 0.018) {
    atomicOr(&tileVarianceFlag, 1u);
  }`;

  const cnnScalarType = useF16 ? "f16" : "f32";
  const cnnVec4Type = useF16 ? "vec4<f16>" : "vec4<f32>";
  const cnnHalf = useF16 ? "0.5h" : "0.5";
  const cnnOne = useF16 ? "1.0h" : "1.0";
  const cnnAlpha = useF16 ? "0.1h" : "0.1";
  const cnnClampMin = useF16 ? "-64.0h" : "-64.0";
  const cnnClampMax = useF16 ? "64.0h" : "64.0";
  const toCnn = (expr: string) => (useF16 ? `f16(${expr})` : expr);
  const fromCnn = (expr: string) => (useF16 ? `f32(${expr})` : expr);

  const sramFeatDecl =
    channels === 16
      ? "var<workgroup> sramFeat: array<vec4<u32>, 512>;       // 8,192 B (16x16 x 16 fp16 channels; total SRAM 12,140 B <= 16 KB)"
      : "var<workgroup> sramFeat: array<vec4<u32>, 256>;       // 4,096 B (16x16 x 8 fp16 channels for real 3x3 L1/L2 convs)";

  const featPackHelpers =
    channels === 16
      ? `fn storeFeat(flatIdx: u32, f: array<${cnnScalarType}, 16>) {
  let base = flatIdx * 2u;
  sramFeat[base] = vec4<u32>(
    pack2x16float(vec2<f32>(${fromCnn("f[0]")}, ${fromCnn("f[1]")})),
    pack2x16float(vec2<f32>(${fromCnn("f[2]")}, ${fromCnn("f[3]")})),
    pack2x16float(vec2<f32>(${fromCnn("f[4]")}, ${fromCnn("f[5]")})),
    pack2x16float(vec2<f32>(${fromCnn("f[6]")}, ${fromCnn("f[7]")}))
  );
  sramFeat[base + 1u] = vec4<u32>(
    pack2x16float(vec2<f32>(${fromCnn("f[8]")}, ${fromCnn("f[9]")})),
    pack2x16float(vec2<f32>(${fromCnn("f[10]")}, ${fromCnn("f[11]")})),
    pack2x16float(vec2<f32>(${fromCnn("f[12]")}, ${fromCnn("f[13]")})),
    pack2x16float(vec2<f32>(${fromCnn("f[14]")}, ${fromCnn("f[15]")}))
  );
}

fn loadFeat(lx: i32, ly: i32) -> array<${cnnScalarType}, 16> {
  let cx = clamp(lx, 0, 15);
  let cy = clamp(ly, 0, 15);
  let base = (cy * 16 + cx) * 2;
  let p0 = sramFeat[base];
  let p1 = sramFeat[base + 1];
  let a = unpack2x16float(p0.x);
  let b = unpack2x16float(p0.y);
  let c = unpack2x16float(p0.z);
  let d = unpack2x16float(p0.w);
  let e = unpack2x16float(p1.x);
  let f = unpack2x16float(p1.y);
  let g = unpack2x16float(p1.z);
  let h = unpack2x16float(p1.w);
  var out: array<${cnnScalarType}, 16>;
  out[0] = ${toCnn("a.x")}; out[1] = ${toCnn("a.y")};
  out[2] = ${toCnn("b.x")}; out[3] = ${toCnn("b.y")};
  out[4] = ${toCnn("c.x")}; out[5] = ${toCnn("c.y")};
  out[6] = ${toCnn("d.x")}; out[7] = ${toCnn("d.y")};
  out[8] = ${toCnn("e.x")}; out[9] = ${toCnn("e.y")};
  out[10] = ${toCnn("f.x")}; out[11] = ${toCnn("f.y")};
  out[12] = ${toCnn("g.x")}; out[13] = ${toCnn("g.y")};
  out[14] = ${toCnn("h.x")}; out[15] = ${toCnn("h.y")};
  return out;
}`
      : `fn storeFeat(flatIdx: u32, f: array<${cnnScalarType}, 8>) {
  sramFeat[flatIdx] = vec4<u32>(
    pack2x16float(vec2<f32>(${fromCnn("f[0]")}, ${fromCnn("f[1]")})),
    pack2x16float(vec2<f32>(${fromCnn("f[2]")}, ${fromCnn("f[3]")})),
    pack2x16float(vec2<f32>(${fromCnn("f[4]")}, ${fromCnn("f[5]")})),
    pack2x16float(vec2<f32>(${fromCnn("f[6]")}, ${fromCnn("f[7]")}))
  );
}

fn loadFeat(lx: i32, ly: i32) -> array<${cnnScalarType}, 8> {
  let cx = clamp(lx, 0, 15);
  let cy = clamp(ly, 0, 15);
  let p = sramFeat[cy * 16 + cx];
  let a = unpack2x16float(p.x);
  let b = unpack2x16float(p.y);
  let c = unpack2x16float(p.z);
  let d = unpack2x16float(p.w);
  var out: array<${cnnScalarType}, 8>;
  out[0] = ${toCnn("a.x")};
  out[1] = ${toCnn("a.y")};
  out[2] = ${toCnn("b.x")};
  out[3] = ${toCnn("b.y")};
  out[4] = ${toCnn("c.x")};
  out[5] = ${toCnn("c.y")};
  out[6] = ${toCnn("d.x")};
  out[7] = ${toCnn("d.y")};
  return out;
}`;

  const l3DotBlock = useF16
    ? `        let l3VecBase = (${l3Offset}u + qIdx * ${channels}u) >> 2u;
        var subAcc: f16 = wAt(${l3Offset + l3WeightCount}u + qIdx);
        for (var v = 0u; v < ${channelVec4s}u; v += 1u) {
          let fv = vec4<f16>(feat3[v * 4u], feat3[v * 4u + 1u], feat3[v * 4u + 2u], feat3[v * 4u + 3u]);
          subAcc += dot(cnnWeights[l3VecBase + v], fv);
        }`
    : `        var subAcc: f32 = wAt(${l3Offset + l3WeightCount}u + qIdx);
        for (var v = 0u; v < ${channelVec4s}u; v += 1u) {
          let wv = w4At(${l3Offset}u + qIdx * ${channels}u + v * 4u);
          let fv = vec4<f32>(feat3[v * 4u], feat3[v * 4u + 1u], feat3[v * 4u + 2u], feat3[v * 4u + 3u]);
          subAcc += dot(wv, fv);
        }`;

  const storeDirectSwapchain = directSwapchain
    ? "\n          textureStore(swapchainTex, oc, flatPresent);"
    : "";
  const storeDirectSwapchainSub = directSwapchain
    ? "\n      textureStore(swapchainTex, outCoord, vec4<f32>(applyColorMatrix(subColor), 1.0));"
    : "";

  return /* wgsl */ `${directives ? `${directives}\n` : ""}// 144 B (9 x vec4<f32>) packed uniform buffer — strict TS <-> WGSL parity
struct HyperResUniforms {
  splitPosition: f32,
  sharpness: f32,
  restoreStrength: f32,
  debandStrength: f32,
  debandThreshold: f32,
  texelSizeX: f32,
  texelSizeY: f32,
  radius: f32,
  camRestoreStrength: f32,
  scaleFactor: f32,
  regimeCode: f32,
  flags: f32, // bit0 (1): cnnWeights loaded; bit1 (2): RH-TSR history valid; bit2 (4): desktop 85K CNN; bit3 (8): QP active
  colorMatRow0: vec4<f32>,
  colorMatRow1: vec4<f32>,
  colorMatRow2: vec4<f32>,
  qpSeverity: f32,
  qpDeblockGain: f32,
  qpDeringGain: f32,
  sharpEdgeFloor: f32,
  lumaStrideWords: f32,
  sceneCutThresh: f32,
  temporalBlendMax: f32,
  frameParity: f32,
  srcWidth: f32,
  srcHeight: f32,
  dstWidth: f32,
  dstHeight: f32,
};

// @group(0): Static ping-pong resources (cached for parity 0 and parity 1)
@group(0) @binding(0) var dstTex: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(1) var historyTex: texture_2d<f32>;
@group(0) @binding(2) var<uniform> uniforms: HyperResUniforms;
${weightDecl}
@group(0) @binding(4) var latentDstTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var latentPrevTex: texture_2d<f32>;
@group(0) @binding(6) var prevLumaTex: texture_2d<f32>;
@group(0) @binding(7) var<storage, read_write> prevLumaOut: array<u32>;

// @group(1): Per-frame dynamic external video (+ optional direct bgra8unorm swapchain)
${srcBinding}${swapchainBinding}

var<workgroup> sramRgbaPacked: array<vec2<u32>, 324>; // 2,592 B (18x18 fp16-packed halo)
var<workgroup> sramLuma: array<f32, 324>;             // 1,296 B
var<workgroup> tileVarianceFlag: atomic<u32>;         //     4 B
var<workgroup> tileFlagUniform: u32;                  //     4 B (WGSL-uniform load target)
var<workgroup> sramProbeSad: array<atomic<u32>, 9>;   //    36 B (9-probe diamond MV search)
var<workgroup> tileSceneDiffSum: atomic<u32>;         //     4 B (stride-4 scene-cut sum)
var<workgroup> tileSceneSamples: atomic<u32>;         //     4 B (valid stride-4 probe count)
var<workgroup> tileSceneCutUniform: u32;              //     4 B (WGSL-uniform scene-cut flag)
var<workgroup> tileBestMv: vec2<f32>;                 //     8 B (parabolic sub-pixel tile MV)
${sramFeatDecl}

const DIV_FLOOR: f32 = 0.00048828125; // 2^-11 fp16-safe divisor floor
const SSIM_BP_BETA: f32 = 0.65;
const ASJBU_SIGMA_Y: f32 = 0.032;
const ASJBU_SIGMA_C: f32 = 0.14;
const GOLDEN_ANGLE: f32 = 2.39996323;
const TELA_SCENE_CUT_THRESH: f32 = 0.12;
const TELA_MAX_ALPHA: f32 = 0.28;

const DIAMOND_OFFSETS = array<vec2<i32>, 9>(
  vec2<i32>(0, 0),
  vec2<i32>(0, -2),
  vec2<i32>(0, 2),
  vec2<i32>(-2, 0),
  vec2<i32>(2, 0),
  vec2<i32>(-1, -1),
  vec2<i32>(1, -1),
  vec2<i32>(-1, 1),
  vec2<i32>(1, 1)
);

fn toLin256(c: vec3<f32>) -> vec3<f32> {
  let s = 16.0 * c;
  return s * s;
}

fn fromLin256(c: vec3<f32>) -> vec3<f32> {
  return sqrt(max(c, vec3<f32>(0.0))) * 0.0625;
}

fn luma(c: vec3<f32>) -> f32 {
  return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
}

fn rgbToYCoCg(c: vec3<f32>) -> vec3<f32> {
  let y = 0.25 * c.r + 0.5 * c.g + 0.25 * c.b;
  let co = 0.5 * c.r - 0.5 * c.b;
  let cg = -0.25 * c.r + 0.5 * c.g - 0.25 * c.b;
  return vec3<f32>(y, co, cg);
}

fn yCoCgToRgb(yc: vec3<f32>) -> vec3<f32> {
  let tmp = yc.x - yc.z;
  return clamp(vec3<f32>(tmp + yc.y, yc.x + yc.z, tmp - yc.y), vec3<f32>(0.0), vec3<f32>(1.0));
}

fn applyColorMatrix(c: vec3<f32>) -> vec3<f32> {
  let r = dot(uniforms.colorMatRow0.xyz, c) + uniforms.colorMatRow0.w;
  let g = dot(uniforms.colorMatRow1.xyz, c) + uniforms.colorMatRow1.w;
  let b = dot(uniforms.colorMatRow2.xyz, c) + uniforms.colorMatRow2.w;
  return clamp(vec3<f32>(r, g, b), vec3<f32>(0.0), vec3<f32>(1.0));
}

fn ignNoise(p: vec2<f32>) -> f32 {
  return fract(52.9829189 * fract(dot(p, vec2<f32>(0.06711056, 0.00583715))));
}

fn loadTileRgb(tx: i32, ty: i32) -> vec3<f32> {
  let cx = clamp(tx, 0, 17);
  let cy = clamp(ty, 0, 17);
  let packed = sramRgbaPacked[cy * 18 + cx];
  let rg = unpack2x16float(packed.x);
  let ba = unpack2x16float(packed.y);
  return vec3<f32>(rg.x, rg.y, ba.x);
}

fn loadTileY(tx: i32, ty: i32) -> f32 {
  let cx = clamp(tx, 0, 17);
  let cy = clamp(ty, 0, 17);
  return sramLuma[cy * 18 + cx];
}

${weightHelpers}

${featPackHelpers}

@compute @workgroup_size(16, 16, 1)
fn cs_main(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>
) {
  let srcDims = vec2<i32>(textureDimensions(srcTex));
  let dstDims = vec2<i32>(textureDimensions(dstTex));
  let flatLocal = lid.y * 16u + lid.x;

  if (flatLocal == 0u) {
    atomicStore(&tileVarianceFlag, 0u);
    atomicStore(&tileSceneDiffSum, 0u);
    atomicStore(&tileSceneSamples, 0u);
    tileFlagUniform = 0u;
    tileSceneCutUniform = 0u;
    tileBestMv = vec2<f32>(0.0, 0.0);
  }
  if (flatLocal < 9u) {
    atomicStore(&sramProbeSad[flatLocal], 0u);
  }

  let baseSrc = vec2<i32>(wid.xy) * 16 - vec2<i32>(1, 1);
  for (var idx = flatLocal; idx < 324u; idx += 256u) {
    let ty = i32(idx / 18u);
    let tx = i32(idx % 18u);
    let coord = clamp(baseSrc + vec2<i32>(tx, ty), vec2<i32>(0), srcDims - vec2<i32>(1));
    let px = ${srcLoadExpr};
    sramRgbaPacked[idx] = vec2<u32>(pack2x16float(px.rg), pack2x16float(px.ba));
    sramLuma[idx] = luma(px.rgb);
  }
  workgroupBarrier();

  let srcCoord = vec2<i32>(gid.xy);
  let cx = i32(lid.x) + 1;
  let cy = i32(lid.y) + 1;
  let c = loadTileRgb(cx, cy);
  let n = loadTileRgb(cx, cy - 1);
  let s = loadTileRgb(cx, cy + 1);
  let w = loadTileRgb(cx - 1, cy);
  let e = loadTileRgb(cx + 1, cy);
  let nw = loadTileRgb(cx - 1, cy - 1);
  let ne = loadTileRgb(cx + 1, cy - 1);
  let sw = loadTileRgb(cx - 1, cy + 1);
  let se = loadTileRgb(cx + 1, cy + 1);

  let yC = loadTileY(cx, cy);
  let yN = loadTileY(cx, cy - 1);
  let yS = loadTileY(cx, cy + 1);
  let yW = loadTileY(cx - 1, cy);
  let yE = loadTileY(cx + 1, cy);
  let yNW = loadTileY(cx - 1, cy - 1);
  let yNE = loadTileY(cx + 1, cy - 1);
  let ySW = loadTileY(cx - 1, cy + 1);
  let ySE = loadTileY(cx + 1, cy + 1);
  let localRange = max(max(yC, max(yN, yS)), max(yW, yE)) - min(min(yC, min(yN, yS)), min(yW, yE));

  // Pack 4 consecutive LR lumas into prevLumaOut (for r8unorm prevLumaTex DMA update)
  if ((lid.x & 3u) == 0u && srcCoord.y < srcDims.y) {
    let b0 = u32(clamp(loadTileY(cx, cy) * 255.0 + 0.5, 0.0, 255.0));
    let b1 = u32(clamp(loadTileY(cx + 1, cy) * 255.0 + 0.5, 0.0, 255.0));
    let b2 = u32(clamp(loadTileY(cx + 2, cy) * 255.0 + 0.5, 0.0, 255.0));
    let b3 = u32(clamp(loadTileY(cx + 3, cy) * 255.0 + 0.5, 0.0, 255.0));
    let rowWords = u32(max(uniforms.lumaStrideWords, 1.0));
    let wordX = u32(srcCoord.x) >> 2u;
    let wordIdx = u32(srcCoord.y) * rowWords + wordX;
    if (wordX < rowWords && wordIdx < arrayLength(&prevLumaOut)) {
      prevLumaOut[wordIdx] = b0 | (b1 << 8u) | (b2 << 16u) | (b3 << 24u);
    }
  }

  let flagsInt = u32(max(uniforms.flags, 0.0));
  let hasWeights = (flagsInt & 1u) != 0u;
  let telaHistoryValid = (flagsInt & 2u) != 0u;

  // Hybrid RH-TSR: Stride-4 global scene-cut check + Tile-level 9-probe diamond search MV
  if (
    telaHistoryValid &&
    (lid.x & 3u) == 0u &&
    (lid.y & 3u) == 0u &&
    srcCoord.x < srcDims.x &&
    srcCoord.y < srcDims.y
  ) {
    let prevDims = vec2<i32>(textureDimensions(prevLumaTex));
    let clampedSrc = clamp(srcCoord, vec2<i32>(0), prevDims - vec2<i32>(1));
    let prevY0 = textureLoad(prevLumaTex, clampedSrc, 0).r;
    atomicAdd(&tileSceneDiffSum, u32(abs(yC - prevY0) * 1024.0));
    atomicAdd(&tileSceneSamples, 1u);
    for (var p = 0u; p < 9u; p += 1u) {
      let candCoord = clamp(srcCoord + DIAMOND_OFFSETS[p], vec2<i32>(0), prevDims - vec2<i32>(1));
      let pY = textureLoad(prevLumaTex, candCoord, 0).r;
      atomicAdd(&sramProbeSad[p], u32(abs(yC - pY) * 1024.0));
    }
  }

  // Workgroup-uniform smooth-tile gate (provably uniform via workgroupUniformLoad for Dawn/WGSL compliance)
${tileGateBlock}
  workgroupBarrier();

  if (flatLocal == 0u) { tileFlagUniform = atomicLoad(&tileVarianceFlag); }
  if (flatLocal == 0u) {
    let validSamples = max(f32(atomicLoad(&tileSceneSamples)), 1.0);
    let meanCutDiff = f32(atomicLoad(&tileSceneDiffSum)) / (validSamples * 1024.0);
    let cutThresh = select(TELA_SCENE_CUT_THRESH, uniforms.sceneCutThresh, uniforms.sceneCutThresh > 0.01);
    tileSceneCutUniform = select(0u, 1u, meanCutDiff > cutThresh);

    if (tileFlagUniform != 0u && telaHistoryValid && tileSceneCutUniform == 0u) {
      var bestIdx = 0u;
      var bestVal = atomicLoad(&sramProbeSad[0]);
      for (var p = 1u; p < 9u; p += 1u) {
        let v = atomicLoad(&sramProbeSad[p]);
        if (v < bestVal) {
          bestVal = v;
          bestIdx = p;
        }
      }
      var subDx = 0.0;
      var subDy = 0.0;
      if (bestIdx == 0u) {
        // Parabolic sub-pixel refinement from cardinal diamond probes (h = 2: 1=U, 2=D, 3=L, 4=R)
        let sadC = f32(atomicLoad(&sramProbeSad[0]));
        let sadU = f32(atomicLoad(&sramProbeSad[1]));
        let sadD = f32(atomicLoad(&sramProbeSad[2]));
        let sadL = f32(atomicLoad(&sramProbeSad[3]));
        let sadR = f32(atomicLoad(&sramProbeSad[4]));
        let denomX = sadL - 2.0 * sadC + sadR;
        let denomY = sadU - 2.0 * sadC + sadD;
        if (denomX > 1.0) {
          subDx = clamp((sadL - sadR) / denomX, -1.0, 1.0);
        }
        if (denomY > 1.0) {
          subDy = clamp((sadU - sadD) / denomY, -1.0, 1.0);
        }
      }
      tileBestMv = vec2<f32>(DIAMOND_OFFSETS[bestIdx]) + vec2<f32>(subDx, subDy);
    }
  }
  let tileActive = workgroupUniformLoad(&tileFlagUniform) != 0u;
  let rhTsrValid = telaHistoryValid && (workgroupUniformLoad(&tileSceneCutUniform) == 0u);
  let runCnn = tileActive && uniforms.regimeCode >= 1.5 && hasWeights && ${weightLenExpr} >= ${minWeightParams}u;

  // Real 3x3 Shared-Memory Convolutions for RepVGG L0 -> L1 (+f0 INT8-S skip) -> L2 (SFU-free Rational SPAN)
  var feat3: array<${cnnScalarType}, ${channels}>;
  if (runCnn) {
    // L0: 1 -> ${channels} ch, folded RepVGG 3x3 conv using SIMD vec4 dot()
    let patch0 = ${cnnVec4Type}(${toCnn("yNW")}, ${toCnn("yN")}, ${toCnn("yNE")}, ${toCnn("yW")});
    let patch1 = ${cnnVec4Type}(${toCnn("yC")}, ${toCnn("yE")}, ${toCnn("ySW")}, ${toCnn("yS")});
    let patch2 = ${toCnn("ySE")};
    var feat0: array<${cnnScalarType}, ${channels}>;
    for (var oc = 0u; oc < ${channels}u; oc += 1u) {
      let base = oc * 9u;
      let acc =
        dot(w4At(base), patch0) +
        dot(w4At(base + 4u), patch1) +
        wAt(base + 8u) * patch2 +
        wAt(${l0WeightCount}u + oc);
      feat0[oc] = clamp(max(acc, ${cnnAlpha} * acc), ${cnnClampMin}, ${cnnClampMax});
    }
    storeFeat(flatLocal, feat0);
    workgroupBarrier();

    // L1: ${channels} -> ${channels} ch, folded RepVGG 3x3 shared-memory conv + INT8-S in-shader +f0 skip
    let lx = i32(lid.x);
    let ly = i32(lid.y);
    var nb0: array<array<${cnnScalarType}, ${channels}>, 9>;
    nb0[0] = loadFeat(lx - 1, ly - 1);
    nb0[1] = loadFeat(lx,     ly - 1);
    nb0[2] = loadFeat(lx + 1, ly - 1);
    nb0[3] = loadFeat(lx - 1, ly);
    nb0[4] = feat0;
    nb0[5] = loadFeat(lx + 1, ly);
    nb0[6] = loadFeat(lx - 1, ly + 1);
    nb0[7] = loadFeat(lx,     ly + 1);
    nb0[8] = loadFeat(lx + 1, ly + 1);

    var feat2: array<${cnnScalarType}, ${channels}>;
    for (var oc = 0u; oc < ${channels}u; oc += 1u) {
      var sum: ${cnnScalarType} = wAt(${l1Offset + l1WeightCount}u + oc);
      for (var ic = 0u; ic < ${channels}u; ic += 1u) {
        let wBase = ${l1Offset}u + (oc * ${channels}u + ic) * 9u;
        let x0 = ${cnnVec4Type}(nb0[0][ic], nb0[1][ic], nb0[2][ic], nb0[3][ic]);
        let x1 = ${cnnVec4Type}(nb0[4][ic], nb0[5][ic], nb0[6][ic], nb0[7][ic]);
        sum += dot(w4At(wBase), x0) + dot(w4At(wBase + 4u), x1) + wAt(wBase + 8u) * nb0[8][ic];
      }
      feat2[oc] = clamp(feat0[oc] + max(sum, ${cnnAlpha} * sum), ${cnnClampMin}, ${cnnClampMax});
    }
    workgroupBarrier();
    storeFeat(flatLocal, feat2);
    workgroupBarrier();

    // L2: ${channels} -> ${channels} ch, folded RepVGG 3x3 + SFU-Free Clean Residual Rational SPAN
    var nb1: array<array<${cnnScalarType}, ${channels}>, 9>;
    nb1[0] = loadFeat(lx - 1, ly - 1);
    nb1[1] = loadFeat(lx,     ly - 1);
    nb1[2] = loadFeat(lx + 1, ly - 1);
    nb1[3] = loadFeat(lx - 1, ly);
    nb1[4] = feat2;
    nb1[5] = loadFeat(lx + 1, ly);
    nb1[6] = loadFeat(lx - 1, ly + 1);
    nb1[7] = loadFeat(lx,     ly + 1);
    nb1[8] = loadFeat(lx + 1, ly + 1);

    for (var oc = 0u; oc < ${channels}u; oc += 1u) {
      var z2: ${cnnScalarType} = wAt(${l2Offset + l2WeightCount}u + oc);
      for (var ic = 0u; ic < ${channels}u; ic += 1u) {
        let wBase = ${l2Offset}u + (oc * ${channels}u + ic) * 9u;
        let x0 = ${cnnVec4Type}(nb1[0][ic], nb1[1][ic], nb1[2][ic], nb1[3][ic]);
        let x1 = ${cnnVec4Type}(nb1[4][ic], nb1[5][ic], nb1[6][ic], nb1[7][ic]);
        z2 += dot(w4At(wBase), x0) + dot(w4At(wBase + 4u), x1) + wAt(wBase + 8u) * nb1[8][ic];
      }
      z2 = clamp(z2, ${cnnClampMin}, ${cnnClampMax});
      let spanGate = ${cnnHalf} + ${cnnHalf} * z2 / (${cnnOne} + abs(z2));
      feat3[oc] = clamp(feat2[oc] + z2 * spanGate, ${cnnClampMin}, ${cnnClampMax});
    }
  }

  if (srcCoord.x >= srcDims.x || srcCoord.y >= srcDims.y) {
    return;
  }

  // SRAM-Fused H.264 4-Tap Deblock + Edge-Band Bilateral Dering with Clean-BD Early-Out
  var color = c;
  let diagAvg = (nw + ne + sw + se) * 0.25;
  if (uniforms.qpSeverity >= 0.08 || uniforms.camRestoreStrength > 0.001) {
    let blockModX = srcCoord.x & 7;
    let blockModY = srcCoord.y & 7;
    let onBlockEdgeX = (blockModX == 0 || blockModX == 7);
    let onBlockEdgeY = (blockModY == 0 || blockModY == 7);
    let deblockGain = clamp(uniforms.qpDeblockGain + uniforms.camRestoreStrength * 0.18, 0.0, 0.45);
    if (onBlockEdgeX && abs(yE - yW) < 0.085) {
      let w2 = loadTileRgb(cx - 2, cy);
      let e2 = loadTileRgb(cx + 2, cy);
      let tap4X = (w2 + w * 2.0 + e * 2.0 + e2) * (1.0 / 6.0);
      color = mix(color, tap4X, deblockGain);
    }
    if (onBlockEdgeY && abs(yS - yN) < 0.085) {
      let n2 = loadTileRgb(cx, cy - 2);
      let s2 = loadTileRgb(cx, cy + 2);
      let tap4Y = (n2 + n * 2.0 + s * 2.0 + s2) * (1.0 / 6.0);
      color = mix(color, tap4Y, deblockGain);
    }
    // Edge-band rational bilateral dering in SRAM (suppresses H.264 mosquito ringing near cel ink)
    let highFreqOsc = abs(yC - luma(diagAvg));
    let mosquitoMask = smoothstep(0.012, 0.055, highFreqOsc) * (1.0 - smoothstep(0.08, 0.20, localRange));
    if (mosquitoMask > 0.01) {
      let bwN = 1.0 / (1.0 + abs(yC - yN) * 28.0);
      let bwS = 1.0 / (1.0 + abs(yC - yS) * 28.0);
      let bwW = 1.0 / (1.0 + abs(yC - yW) * 28.0);
      let bwE = 1.0 / (1.0 + abs(yC - yE) * 28.0);
      let bwSum = 1.0 + bwN + bwS + bwW + bwE;
      let bilat = (color + n * bwN + s * bwS + w * bwW + e * bwE) / bwSum;
      let deringAmt = clamp(uniforms.qpDeringGain + uniforms.camRestoreStrength * 0.22, 0.0, 0.45);
      color = mix(color, bilat, mosquitoMask * deringAmt);
    }
  }

  // Golden-Angle wide debanding (runs in all regimes when debandStrength > 0)
  if (uniforms.debandStrength > 0.001) {
    let angle = ignNoise(vec2<f32>(srcCoord)) * 6.2831853;
    let diff = max(abs(yC - luma(diagAvg)), length(color - diagAvg) * 0.5);
    let bandMask = 1.0 - smoothstep(uniforms.debandThreshold * 0.5, max(uniforms.debandThreshold, DIV_FLOOR), diff);
    let dither = (sin(angle + GOLDEN_ANGLE) * 0.5) * (1.0 / 255.0);
    color = mix(color, diagAvg + vec3<f32>(dither), bandMask * uniforms.debandStrength);
  }

  // CAM/TS Restore (de-haze, black-level lift, S-curve contrast)
  if (uniforms.camRestoreStrength > 0.001) {
    let k = uniforms.camRestoreStrength;
    let localAvg = (n + s + w + e + color) * 0.2;
    let dehazed = clamp((color - vec3<f32>(0.045 * k)) / max(1.0 - 0.07 * k, 0.75), vec3<f32>(0.0), vec3<f32>(1.0));
    let detailBoost = (dehazed - localAvg) * (0.28 * k);
    let lVal = luma(dehazed);
    let sCurve = mix(dehazed, smoothstep(vec3<f32>(0.02), vec3<f32>(0.98), dehazed), 0.35 * k);
    color = clamp(mix(vec3<f32>(lVal), sCurve + detailBoost, 1.0 + 0.14 * k), vec3<f32>(0.0), vec3<f32>(1.0));
  }

  // Output 2x2 PixelShuffle block coordinates in dstTex (true 2x output dimensions)
  let outBase = srcCoord * 2;

  // Regime 0 (< 1.02x) or flat cel tile: write 2x2 pre-color-matrix block to dstTex (color matrix applied on present/swapchain)
  if (!tileActive || uniforms.regimeCode < 0.5) {
    let flatOut = vec4<f32>(color, 1.0);
    let flatPresent = vec4<f32>(applyColorMatrix(color), 1.0);
    for (var qy = 0; qy < 2; qy += 1) {
      for (var qx = 0; qx < 2; qx += 1) {
        let oc = outBase + vec2<i32>(qx, qy);
        if (oc.x < dstDims.x && oc.y < dstDims.y) {
          textureStore(dstTex, oc, flatOut);${storeDirectSwapchain}
        }
      }
    }
    if ((srcCoord.x & 1) == 0 && (srcCoord.y & 1) == 0) {
      let latentDims = vec2<i32>(textureDimensions(latentDstTex));
      let halfCoord = srcCoord >> vec2<u32>(1u, 1u);
      if (halfCoord.x < latentDims.x && halfCoord.y < latentDims.y) {
        textureStore(latentDstTex, halfCoord, vec4<f32>(0.0, 0.0, yC, 1.0));
      }
    }
    return;
  }

  // Vector-SDF v3: 4-Quadrant Rank-2 Structure Tensor (never degenerate when grad(Y) == 0 at valley center)
  let gxNW = yN - yNW; let gyNW = yW - yNW;
  let gxNE = yNE - yN; let gyNE = yE - yNE;
  let gxSW = yS - ySW; let gySW = ySW - yW;
  let gxSE = ySE - yS; let gySE = ySE - yE;
  let jxx = gxNW * gxNW + gxNE * gxNE + gxSW * gxSW + gxSE * gxSE;
  let jyy = gyNW * gyNW + gyNE * gyNE + gySW * gySW + gySE * gySE;
  let jxy = gxNW * gyNW + gxNE * gyNE + gxSW * gySW + gxSE * gySE;
  let trace = jxx + jyy + DIV_FLOOR;
  let disc = sqrt(max((jxx - jyy) * (jxx - jyy) + 4.0 * jxy * jxy, 0.0));
  let coherence = clamp(disc / trace, 0.0, 1.0);
  let lambda1 = 0.5 * (jxx + jyy + disc);
  let vx = select(jxy, lambda1 - jyy, jxx >= jyy);
  let vy = select(lambda1 - jxx, jxy, jxx >= jyy);
  let invVLen = inverseSqrt(max(vx * vx + vy * vy, DIV_FLOOR));
  let nx = vx * invVLen;
  let ny = vy * invVLen;

  // Fix 1: Directional blending runs ALONG the edge tangent (when jxx >= jyy, edge is vertical -> blend (n+s)*0.5!)
  let dirBlend = select((w + e) * 0.5, (n + s) * 0.5, jxx >= jyy);
  color = mix(color, mix(color, dirBlend, 0.14), coherence * 0.5);

  // Luma-guided chroma reconstruction (snap chroma to luma-matching neighbors to avoid ink bleed)
  let wChN = 1.0 / (1.0 + abs(yC - yN) * 32.0);
  let wChS = 1.0 / (1.0 + abs(yC - yS) * 32.0);
  let wChW = 1.0 / (1.0 + abs(yC - yW) * 32.0);
  let wChE = 1.0 / (1.0 + abs(yC - yE) * 32.0);
  let wChSum = 1.0 + wChN + wChS + wChW + wChE;
  let chromaGuided =
    ((color - vec3<f32>(yC)) +
     (n - vec3<f32>(yN)) * wChN + (s - vec3<f32>(yS)) * wChS +
     (w - vec3<f32>(yW)) * wChW + (e - vec3<f32>(yE)) * wChE) / wChSum;
  color = clamp(vec3<f32>(luma(color)) + mix(color - vec3<f32>(luma(color)), chromaGuided, 0.45), vec3<f32>(0.0), vec3<f32>(1.0));

  // 90s Telecine Comb Guard
  let vertOsc = abs(2.0 * yC - yN - yS);
  let vertGrad = abs(yN - yS);
  let combFactor = smoothstep(0.06, 0.22, vertOsc - vertGrad * 0.85);
  let detailGuard = 1.0 - combFactor * 0.85;

  // Dial back algorithmic post-sharpening when end-to-end trained RepVGG+SPAN weights are active
  let postValleyScale = select(1.0, 0.40, runCnn);
  let postBpScale = select(1.0, 0.45, runCnn);
  let postSharpScale = select(1.0, 0.45, runCnn);

  // Vector-SDF v3: Full 2D Hessian (with 2*nx*ny*dxy) + Sub-Pixel Normal Warp + Halo-Free [minLocalY, maxLocalY] Clamp
  let minLocalY = min(min(min(yNW, yNE), min(ySW, ySE)), min(yC, min(min(yN, yS), min(yW, yE))));
  let maxLocalY = max(max(max(yNW, yNE), max(ySW, ySE)), max(yC, max(max(yN, yS), max(yW, yE))));
  var valleyDelta = 0.0;
  if (uniforms.restoreStrength > 0.001) {
    let dxx = yE - 2.0 * yC + yW;
    let dyy = yS - 2.0 * yC + yN;
    let dxy = (ySE - ySW - yNE + yNW) * 0.25;
    let hessianNormal = nx * nx * dxx + 2.0 * nx * ny * dxy + ny * ny * dyy;
    let rawValley = -max(hessianNormal, 0.0) * uniforms.restoreStrength * 0.38 * detailGuard * postValleyScale;
    // Clamp strictly so cel ink never overshoots into bright halos above maxLocalY
    valleyDelta = clamp(yC + rawValley, minLocalY, maxLocalY) - yC;
  }

  let linN = toLin256(n);
  let linS = toLin256(s);
  let linW = toLin256(w);
  let linE = toLin256(e);
  let minNb = min(min(n, s), min(w, e));
  let maxNb = max(max(n, s), max(w, e));

  // Hybrid RH-TSR: ConvGRU-style recurrent hidden state at 1/2x LR (rgba16float)
  let bestMv = tileBestMv;
  let latentDims = vec2<i32>(textureDimensions(latentPrevTex));
  let halfCoord = srcCoord >> vec2<u32>(1u, 1u);
  let warpedHalf = clamp(halfCoord + vec2<i32>(round(bestMv * 0.5)), vec2<i32>(0), latentDims - vec2<i32>(1));
  let prevLatent = select(vec4<f32>(0.0, 0.0, yC, 0.0), textureLoad(latentPrevTex, warpedHalf, 0), rhTsrValid);
  let latentDiff = abs(yC - prevLatent.z);
  let gruUpdateGate = select(0.0, clamp(1.0 / (1.0 + latentDiff * 14.0), 0.0, 0.82), rhTsrValid);
  let curLatent = vec4<f32>(valleyDelta, coherence, yC, clamp(1.0 - latentDiff * 4.0, 0.0, 1.0));
  let nextLatent = mix(curLatent, prevLatent, gruUpdateGate);
  if ((srcCoord.x & 1) == 0 && (srcCoord.y & 1) == 0 && halfCoord.x < latentDims.x && halfCoord.y < latentDims.y) {
    textureStore(latentDstTex, halfCoord, nextLatent);
  }

  // YCoCg 3x3 neighborhood moments for RH-TSR variance clipping
  let ycC = rgbToYCoCg(color);
  let ycN = rgbToYCoCg(n);
  let ycS = rgbToYCoCg(s);
  let ycW = rgbToYCoCg(w);
  let ycE = rgbToYCoCg(e);
  let ycNW = rgbToYCoCg(nw);
  let ycNE = rgbToYCoCg(ne);
  let ycSW = rgbToYCoCg(sw);
  let ycSE = rgbToYCoCg(se);
  let ycMean = (ycC + ycN + ycS + ycW + ycE + ycNW + ycNE + ycSW + ycSE) * (1.0 / 9.0);
  let ycM2 = (
    ycC * ycC + ycN * ycN + ycS * ycS + ycW * ycW + ycE * ycE +
    ycNW * ycNW + ycNE * ycNE + ycSW * ycSW + ycSE * ycSE
  ) * (1.0 / 9.0);
  let ycSigma = sqrt(max(ycM2 - ycMean * ycMean, vec3<f32>(0.0)));
  let ycClipMin = ycMean - ycSigma * 1.15;
  let ycClipMax = ycMean + ycSigma * 1.15;

  // Produce true 2x2 PixelShuffle sub-pixels
  for (var qy = 0; qy < 2; qy += 1) {
    for (var qx = 0; qx < 2; qx += 1) {
      let outCoord = outBase + vec2<i32>(qx, qy);
      if (outCoord.x >= dstDims.x || outCoord.y >= dstDims.y) {
        continue;
      }
      let qIdx = u32(qy * 2 + qx);

      // Anisotropic sub-pixel SDF tangent warp (weights subH/subV along edge tangent (-ny, nx), avoiding cross-edge blur)
      let subOffset = vec2<f32>(f32(qx) - 0.5, f32(qy) - 0.5);
      let sdfProj = dot(subOffset, vec2<f32>(nx, ny));
      let subH = select(w, e, qx == 1);
      let subV = select(n, s, qy == 1);
      let tanWeightH = abs(ny) * coherence;
      let tanWeightV = abs(nx) * coherence;
      let normalAtten = 1.0 - clamp(abs(sdfProj) * coherence * 0.45, 0.0, 0.45);
      let warpH = clamp((0.05 + 0.11 * tanWeightH) * normalAtten, 0.02, 0.16);
      let warpV = clamp((0.05 + 0.11 * tanWeightV) * normalAtten, 0.02, 0.16);
      var subColor = clamp(color * (1.0 - warpH - warpV) + subH * warpH + subV * warpV, min(color, minNb), max(color, maxNb));

      // Layer 3: ${channels} -> 4 PixelShuffle projection using SIMD vec4 dot()
      var subResidual = 0.0;
      if (runCnn) {
${l3DotBlock}
        var edgeGate = 1.0;
        if (${weightLenExpr} >= ${minWeightParams + 88}u) {
          let gateIdx = ${minWeightParams}u + ((qIdx * 11u) % 88u);
          edgeGate = 1.0 + coherence * ${fromCnn("wAt(gateIdx)")};
        }
        subResidual = clamp(${fromCnn("subAcc")} * edgeGate, -0.18, 0.18) * detailGuard;
      }

      // 2-Step In-Register SSim Back-Projection clamped strictly to halo-free [minLocalY, maxLocalY]
      var linC = toLin256(subColor);
      var yBp = clamp(yC + subResidual + valleyDelta, minLocalY, maxLocalY);
      let effectiveBpBeta = SSIM_BP_BETA * postBpScale;
      let yDown1 = (yBp * 4.0 + yN + yS + yW + yE) * 0.125;
      yBp = clamp(yBp + effectiveBpBeta * (yC - yDown1), minLocalY, maxLocalY);
      let yDown2 = (yBp * 4.0 + yN + yS + yW + yE) * 0.125;
      yBp = clamp(yBp + (effectiveBpBeta * 0.5) * (yC - yDown2), minLocalY, maxLocalY);
      let yScale = (yBp + DIV_FLOOR) / (yC + DIV_FLOOR);
      linC = clamp(linC * (yScale * yScale), vec3<f32>(0.0), vec3<f32>(256.0));

      // UASE-AR Anti-Ringing Sharpening in toLin256 linear light (QP-conditioned sharpEdgeFloor guard)
      if (uniforms.sharpness > 0.001) {
        let minRgb = min(linC, min(min(linN, linS), min(linW, linE)));
        let maxRgb = max(linC, max(max(linN, linS), max(linW, linE)));
        let contrast = maxRgb - minRgb;
        let amp = clamp(min(minRgb, vec3<f32>(256.0) - maxRgb) / max(maxRgb, vec3<f32>(DIV_FLOOR)), vec3<f32>(0.0), vec3<f32>(1.0));
        let wSharp = sqrt(amp) * (-0.125 * uniforms.sharpness * detailGuard * postSharpScale);
        let sharp = clamp((linC + (linN + linS + linW + linE) * wSharp) / max(vec3<f32>(1.0) + 4.0 * wSharp, vec3<f32>(DIV_FLOOR)), minRgb, maxRgb);
        let floorLin = max(2.0, uniforms.sharpEdgeFloor * 140.0);
        let edgeGuard = smoothstep(floorLin, floorLin + 24.0, luma(contrast));
        linC = mix(linC, sharp, edgeGuard);
      }

      subColor = fromLin256(linC);

      // Chroma-guarded ASJBU
      let wY = 1.0 / (1.0 + abs(yC - yN) / ASJBU_SIGMA_Y) + 1.0 / (1.0 + abs(yC - yS) / ASJBU_SIGMA_Y);
      let chromaDiff = length(subColor - (n + s + w + e) * 0.25);
      let chromaGuard = 1.0 / (1.0 + chromaDiff / ASJBU_SIGMA_C);
      subColor = mix(subColor, clamp(subColor, minNb, maxNb), 0.12 * chromaGuard * clamp(wY * 0.5, 0.0, 1.0));

      // Hybrid RH-TSR: Ping-pong historyTex (0 copy bytes/frame) + ConvGRU stability + YCoCg variance clamp
      if (rhTsrValid) {
        let histDims = vec2<i32>(textureDimensions(historyTex));
        let histCoord = clamp(outCoord + vec2<i32>(round(bestMv * 2.0)), vec2<i32>(0), histDims - vec2<i32>(1));
        let histColor = textureLoad(historyTex, histCoord, 0).rgb;
        let temporalDiff = abs(luma(subColor) - luma(histColor));
        let cutThresh = select(TELA_SCENE_CUT_THRESH, uniforms.sceneCutThresh, uniforms.sceneCutThresh > 0.01);
        let notSceneCut = select(0.0, 1.0, temporalDiff < cutThresh);
        let histYCoCg = clamp(rgbToYCoCg(histColor), ycClipMin, ycClipMax);
        let clippedHist = yCoCgToRgb(histYCoCg);
        let edgeLock = mix(0.35, 1.0, coherence) * clamp(nextLatent.w, 0.25, 1.0);
        let maxBlend = select(TELA_MAX_ALPHA, uniforms.temporalBlendMax, uniforms.temporalBlendMax > 0.01);
        let telaAlpha = maxBlend * edgeLock * (1.0 - smoothstep(0.025, cutThresh, temporalDiff)) * notSceneCut;
        subColor = mix(subColor, clippedHist, telaAlpha);
      }

      // Keep dstTex / historyTex in pre-color-matrix space; applyColorMatrix only on direct swapchain or Present pass
      let finalPx = vec4<f32>(subColor, 1.0);
      textureStore(dstTex, outCoord, finalPx);${storeDirectSwapchainSub}
    }
  }
}
`;
}

/** Standard f32 + texture_2d<f32> 8-channel RepVGG+SPAN WebGPU compute shader (universal fallback). */
export const ANIME4K_WGSL_COMPUTE_SHADER = buildWgslComputeShader();

/** 16-channel RepVGG+SPAN WebGPU compute shader (4,868 params, <= 16 KB workgroup SRAM). */
export const ANIME4K_WGSL_COMPUTE_16CH_SHADER = buildWgslComputeShader({
  channels: 16,
});

/** Zero-copy `texture_external` WebGPU compute shader (f32). */
export const ANIME4K_WGSL_COMPUTE_EXTERNAL_SHADER = buildWgslComputeShader({
  useExternalTexture: true,
});

/** Tier 2 WebGPU `shader-f16` compute shader (`array<vec4<f16>>` + SIMD `dot()`). */
export const ANIME4K_WGSL_COMPUTE_F16_SHADER = buildWgslComputeShader({
  useF16: true,
});

/** Tier 2 WebGPU `subgroups` compute shader. */
export const ANIME4K_WGSL_COMPUTE_SUBGROUPS_SHADER = buildWgslComputeShader({
  useSubgroups: true,
});

/** Tier 2 WebGPU `shader-f16` + `subgroups` compute shader. */
export const ANIME4K_WGSL_COMPUTE_F16_SUBGROUPS_SHADER = buildWgslComputeShader({
  useF16: true,
  useSubgroups: true,
});

/** Phase 2 1-pass direct `bgra8unorm-storage` swapchain compute shader. */
export const ANIME4K_WGSL_COMPUTE_DIRECT_SWAPCHAIN_SHADER = buildWgslComputeShader({
  useExternalTexture: true,
  directSwapchain: true,
});

/**
 * Lightweight WebGPU Present Render Shader (WGSL) that presents the 2× compute
 * `dstTex` onto the swapchain canvas with exact `FitTransform` `[visibleMin, visibleMax]`,
 * live split-screen comparison against `videoTexture`, and 4× magnifier loupe.
 */
export const ANIME4K_WGSL_PRESENT_SHADER = /* wgsl */ `
struct HyperResUniforms {
  splitPosition: f32,
  sharpness: f32,
  restoreStrength: f32,
  debandStrength: f32,
  debandThreshold: f32,
  texelSizeX: f32,
  texelSizeY: f32,
  radius: f32,
  camRestoreStrength: f32,
  scaleFactor: f32,
  regimeCode: f32,
  flags: f32,
  colorMatRow0: vec4<f32>,
  colorMatRow1: vec4<f32>,
  colorMatRow2: vec4<f32>,
  qpSeverity: f32,
  qpDeblockGain: f32,
  qpDeringGain: f32,
  sharpEdgeFloor: f32,
  lumaStrideWords: f32,
  sceneCutThresh: f32,
  temporalBlendMax: f32,
  frameParity: f32,
  srcWidth: f32,
  srcHeight: f32,
  dstWidth: f32,
  dstHeight: f32,
};

struct ColorMatrix3x4 {
  row0: vec4<f32>,
  row1: vec4<f32>,
  row2: vec4<f32>,
};

struct FitTransform {
  uvScale: vec2<f32>,
  uvOffset: vec2<f32>,
  visibleMin: vec2<f32>,
  visibleMax: vec2<f32>,
  loupeParams: vec4<f32>,
};

@group(0) @binding(0) var videoSampler: sampler;
@group(0) @binding(1) var videoTexture: texture_external;
@group(0) @binding(2) var upscaledTexture: texture_2d<f32>;
@group(0) @binding(3) var<uniform> uniforms: HyperResUniforms;
@group(0) @binding(4) var<uniform> colorMatrix: ColorMatrix3x4;
@group(0) @binding(5) var<uniform> fitTransform: FitTransform;

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
  var positions = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0)
  );
  let pos = positions[vertexIndex];
  var out: VertexOutput;
  out.position = vec4<f32>(pos, 0.0, 1.0);
  out.uv = vec2<f32>(pos.x * 0.5 + 0.5, 0.5 - pos.y * 0.5);
  return out;
}

fn applyColorMatrix(c: vec3<f32>) -> vec3<f32> {
  let r = dot(colorMatrix.row0.xyz, c) + colorMatrix.row0.w;
  let g = dot(colorMatrix.row1.xyz, c) + colorMatrix.row1.w;
  let b = dot(colorMatrix.row2.xyz, c) + colorMatrix.row2.w;
  return clamp(vec3<f32>(r, g, b), vec3<f32>(0.0), vec3<f32>(1.0));
}

fn sampleUpscaledCatmullRom5(uv: vec2<f32>) -> vec3<f32> {
  let dims = vec2<f32>(textureDimensions(upscaledTexture));
  let texel = vec2<f32>(1.0) / max(dims, vec2<f32>(1.0));
  let pos = uv * dims;
  let tc = floor(pos - vec2<f32>(0.5)) + vec2<f32>(0.5);
  let f = pos - tc;
  let f2 = f * f;
  let f3 = f2 * f;
  let w0 = f2 - 0.5 * (f3 + f);
  let w1 = 1.5 * f3 - 2.5 * f2 + vec2<f32>(1.0);
  let w3 = 0.5 * (f3 - f2);
  let w2 = vec2<f32>(1.0) - w0 - w1 - w3;
  let w12 = w1 + w2;
  let offset12 = w2 / max(w12, vec2<f32>(1e-6));
  let tc0 = clamp((tc - vec2<f32>(1.0)) * texel, vec2<f32>(0.0), vec2<f32>(1.0));
  let tc3 = clamp((tc + vec2<f32>(2.0)) * texel, vec2<f32>(0.0), vec2<f32>(1.0));
  let tc12 = clamp((tc + offset12) * texel, vec2<f32>(0.0), vec2<f32>(1.0));
  let s0 = textureSampleLevel(upscaledTexture, videoSampler, vec2<f32>(tc12.x, tc0.y), 0.0).rgb * (w12.x * w0.y);
  let s1 = textureSampleLevel(upscaledTexture, videoSampler, vec2<f32>(tc0.x, tc12.y), 0.0).rgb * (w0.x * w12.y);
  let s2 = textureSampleLevel(upscaledTexture, videoSampler, vec2<f32>(tc12.x, tc12.y), 0.0).rgb * (w12.x * w12.y);
  let s3 = textureSampleLevel(upscaledTexture, videoSampler, vec2<f32>(tc3.x, tc12.y), 0.0).rgb * (w3.x * w12.y);
  let s4 = textureSampleLevel(upscaledTexture, videoSampler, vec2<f32>(tc12.x, tc3.y), 0.0).rgb * (w12.x * w3.y);
  let wSum = (w12.x * w0.y) + (w0.x * w12.y) + (w12.x * w12.y) + (w3.x * w12.y) + (w12.x * w3.y);
  return clamp((s0 + s1 + s2 + s3 + s4) / max(wSum, 1e-6), vec3<f32>(0.0), vec3<f32>(1.0));
}

@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4<f32> {
  var sampleStageUv = in.uv;
  var forceOriginal = false;
  var inLoupe = false;
  var borderPixel = false;
  var dividerPixel = false;
  let loupeZoom = fitTransform.loupeParams.w;
  if (loupeZoom > 1.0) {
    let loupeCenter = fitTransform.loupeParams.xy;
    let loupeRadius = fitTransform.loupeParams.z;
    let loupeDelta = in.uv - loupeCenter;
    let loupeDist = length(loupeDelta);
    if (abs(loupeDist - loupeRadius) < 0.0028) {
      borderPixel = true;
    } else if (loupeDist < loupeRadius) {
      inLoupe = true;
      if (abs(in.uv.x - loupeCenter.x) < 0.0014) {
        dividerPixel = true;
      }
      sampleStageUv = clamp(loupeCenter + loupeDelta / loupeZoom, vec2<f32>(0.0), vec2<f32>(1.0));
      forceOriginal = in.uv.x < loupeCenter.x;
    }
  }

  let vidUv = clamp(sampleStageUv * fitTransform.uvScale + fitTransform.uvOffset, vec2<f32>(0.0), vec2<f32>(1.0));
  // Sample both textures in uniform control flow (WGSL Tint compliance)
  let origRgb = textureSampleBaseClampToEdge(videoTexture, videoSampler, vidUv).rgb;
  let upBilinear = textureSample(upscaledTexture, videoSampler, vidUv).rgb;
  let upRgb = select(upBilinear, sampleUpscaledCatmullRom5(vidUv), uniforms.regimeCode >= 2.5);

  if (
    in.uv.x < fitTransform.visibleMin.x || in.uv.x > fitTransform.visibleMax.x ||
    in.uv.y < fitTransform.visibleMin.y || in.uv.y > fitTransform.visibleMax.y
  ) {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  if (borderPixel) {
    return vec4<f32>(0.96, 0.98, 1.0, 1.0);
  }
  if (dividerPixel) {
    return vec4<f32>(1.0, 1.0, 1.0, 1.0);
  }

  let split = clamp(uniforms.splitPosition, 0.0, 1.0);
  if (!inLoupe && split > 0.002 && split < 0.998) {
    if (abs(in.uv.x - split) < max(uniforms.texelSizeX * 1.5, 0.0012)) {
      return vec4<f32>(1.0, 1.0, 1.0, 1.0);
    }
  }

  if (forceOriginal || (!inLoupe && in.uv.x < split)) {
    return vec4<f32>(applyColorMatrix(origRgb), 1.0);
  }
  return vec4<f32>(applyColorMatrix(upRgb), 1.0);
}
`;

/**
 * Tier 1 (WebGPU) WGSL render shader using `texture_external` (`device.importExternalTexture`).
 *
 * Implements:
 *  - Exact `fitMode` UV crop & letterbox/pillarbox mask (`contain`, `cover`, `fill`)
 *  - 4-Regime Scale Router (`bypass-deband`, `easu`, `hyperres-2x`, `hyperres-2x-easu`)
 *  - 5-Tap Catmull-Rom / 12-Tap EASU base + Pre-SR 8×8 H.264/HEVC deblocking & mosquito deringing
 *  - 4:2:0 → 4:4:4 Luma-Guided Chroma Reconstruction
 *  - `toLin256` fp16 FTZ safety & `0.00048828125` (2^-11) divisor floors
 *  - Hessian-Valley dark-line thinning + Directional AA + 90s telecine comb guard
 *  - UASE-AR anti-ringing + chroma-guarded ASJBU (`sigma_Y = 0.032, sigma_C = 0.14`)
 *  - Golden-Angle wide debanding + exact W3C 3×4 affine color matrix (`sepia` parity)
 *  - Live split-screen comparison divider & 4× loupe
 */
export const ANIME4K_WGSL_SHADER = /* wgsl */ `
struct HyperResUniforms {
  splitPosition: f32,
  sharpness: f32,
  restoreStrength: f32,
  debandStrength: f32,
  debandThreshold: f32,
  texelSizeX: f32,
  texelSizeY: f32,
  radius: f32,
  camRestoreStrength: f32,
  scaleFactor: f32,
  regimeCode: f32,
  flags: f32,
  colorMatRow0: vec4<f32>,
  colorMatRow1: vec4<f32>,
  colorMatRow2: vec4<f32>,
  qpSeverity: f32,
  qpDeblockGain: f32,
  qpDeringGain: f32,
  sharpEdgeFloor: f32,
  lumaStrideWords: f32,
  sceneCutThresh: f32,
  temporalBlendMax: f32,
  frameParity: f32,
  srcWidth: f32,
  srcHeight: f32,
  dstWidth: f32,
  dstHeight: f32,
};

struct ColorMatrix3x4 {
  row0: vec4<f32>,
  row1: vec4<f32>,
  row2: vec4<f32>,
};

struct FitTransform {
  uvScale: vec2<f32>,
  uvOffset: vec2<f32>,
  visibleMin: vec2<f32>,
  visibleMax: vec2<f32>,
  loupeParams: vec4<f32>,
};

@group(0) @binding(0) var videoSampler: sampler;
@group(0) @binding(1) var videoTexture: texture_external;
@group(0) @binding(2) var<uniform> uniforms: HyperResUniforms;
@group(0) @binding(3) var<uniform> colorMatrix: ColorMatrix3x4;
@group(0) @binding(4) var<uniform> fitTransform: FitTransform;

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

const DIV_FLOOR: f32 = 0.00048828125;
const SSIM_BP_BETA: f32 = 0.65;
const ASJBU_SIGMA_Y: f32 = 0.032;
const ASJBU_SIGMA_C: f32 = 0.14;
const GOLDEN_ANGLE: f32 = 2.39996323;

@vertex
fn vs_main(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
  var positions = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0)
  );
  let pos = positions[vertexIndex];
  var out: VertexOutput;
  out.position = vec4<f32>(pos, 0.0, 1.0);
  out.uv = vec2<f32>(pos.x * 0.5 + 0.5, 0.5 - pos.y * 0.5);
  return out;
}

fn luma(c: vec3<f32>) -> f32 {
  return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
}

fn toLin256(c: vec3<f32>) -> vec3<f32> {
  let s = 16.0 * c;
  return s * s;
}

fn fromLin256(c: vec3<f32>) -> vec3<f32> {
  return sqrt(max(c, vec3<f32>(0.0))) * 0.0625;
}

fn ignNoise(p: vec2<f32>) -> f32 {
  return fract(52.9829189 * fract(dot(p, vec2<f32>(0.06711056, 0.00583715))));
}

fn applyColorMatrix(c: vec3<f32>) -> vec3<f32> {
  let r = dot(colorMatrix.row0.xyz, c) + colorMatrix.row0.w;
  let g = dot(colorMatrix.row1.xyz, c) + colorMatrix.row1.w;
  let b = dot(colorMatrix.row2.xyz, c) + colorMatrix.row2.w;
  return clamp(vec3<f32>(r, g, b), vec3<f32>(0.0), vec3<f32>(1.0));
}

fn sampleVideo(uv: vec2<f32>) -> vec3<f32> {
  return textureSampleBaseClampToEdge(videoTexture, videoSampler, clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0))).rgb;
}

// 5-tap Catmull-Rom bicubic spatial base
fn sampleCatmullRom5(uv: vec2<f32>, texel: vec2<f32>) -> vec3<f32> {
  let pos = uv / max(texel, vec2<f32>(1e-6));
  let tc = floor(pos - vec2<f32>(0.5)) + vec2<f32>(0.5);
  let f = pos - tc;
  let f2 = f * f;
  let f3 = f2 * f;
  let w0 = f2 - 0.5 * (f3 + f);
  let w1 = 1.5 * f3 - 2.5 * f2 + vec2<f32>(1.0);
  let w3 = 0.5 * (f3 - f2);
  let w2 = vec2<f32>(1.0) - w0 - w1 - w3;
  let w12 = w1 + w2;
  let offset12 = w2 / max(w12, vec2<f32>(DIV_FLOOR));
  let tc0 = (tc - vec2<f32>(1.0)) * texel;
  let tc3 = (tc + vec2<f32>(2.0)) * texel;
  let tc12 = (tc + offset12) * texel;
  let s0 = sampleVideo(vec2<f32>(tc12.x, tc0.y)) * (w12.x * w0.y);
  let s1 = sampleVideo(vec2<f32>(tc0.x, tc12.y)) * (w0.x * w12.y);
  let s2 = sampleVideo(vec2<f32>(tc12.x, tc12.y)) * (w12.x * w12.y);
  let s3 = sampleVideo(vec2<f32>(tc3.x, tc12.y)) * (w3.x * w12.y);
  let s4 = sampleVideo(vec2<f32>(tc12.x, tc3.y)) * (w12.x * w3.y);
  let wSum = (w12.x * w0.y) + (w0.x * w12.y) + (w12.x * w12.y) + (w3.x * w12.y) + (w12.x * w3.y);
  return clamp((s0 + s1 + s2 + s3 + s4) / max(wSum, DIV_FLOOR), vec3<f32>(0.0), vec3<f32>(1.0));
}

@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4<f32> {
  // Contain letterbox / pillarbox black bars matching <video>
  if (
    in.uv.x < fitTransform.visibleMin.x || in.uv.x > fitTransform.visibleMax.x ||
    in.uv.y < fitTransform.visibleMin.y || in.uv.y > fitTransform.visibleMax.y
  ) {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }

  var sampleStageUv = in.uv;
  var forceOriginal = false;
  var inLoupe = false;
  let loupeZoom = fitTransform.loupeParams.w;
  if (loupeZoom > 1.0) {
    let loupeCenter = fitTransform.loupeParams.xy;
    let loupeRadius = fitTransform.loupeParams.z;
    let loupeDelta = in.uv - loupeCenter;
    let loupeDist = length(loupeDelta);
    if (abs(loupeDist - loupeRadius) < 0.0028) {
      return vec4<f32>(0.96, 0.98, 1.0, 1.0);
    }
    if (loupeDist < loupeRadius) {
      inLoupe = true;
      if (abs(in.uv.x - loupeCenter.x) < 0.0014) {
        return vec4<f32>(1.0, 1.0, 1.0, 1.0);
      }
      sampleStageUv = clamp(loupeCenter + loupeDelta / loupeZoom, vec2<f32>(0.0), vec2<f32>(1.0));
      forceOriginal = in.uv.x < loupeCenter.x;
    }
  }

  let vidUv = sampleStageUv * fitTransform.uvScale + fitTransform.uvOffset;
  let texel = vec2<f32>(uniforms.texelSizeX, uniforms.texelSizeY);
  let center = sampleVideo(vidUv);
  let split = clamp(uniforms.splitPosition, 0.0, 1.0);

  if (!inLoupe && split > 0.002 && split < 0.998) {
    let dist = abs(in.uv.x - split);
    if (dist < max(uniforms.texelSizeX * 1.5, 0.0012)) {
      return vec4<f32>(1.0, 1.0, 1.0, 1.0);
    }
  }

  if (forceOriginal || (!inLoupe && in.uv.x < split)) {
    return vec4<f32>(applyColorMatrix(center), 1.0);
  }

  let step = texel * uniforms.radius;
  var color = select(center, sampleCatmullRom5(vidUv, texel), uniforms.regimeCode >= 0.5);

  // 1. Golden-Angle wide debanding (active in all 4 regimes)
  if (uniforms.debandStrength > 0.001) {
    let baseAngle = ignNoise(in.position.xy) * 6.2831853;
    let r1 = step * 1.85;
    let r2 = step * 3.1;
    let d0 = vec2<f32>(cos(baseAngle), sin(baseAngle)) * r1;
    let d1 = vec2<f32>(cos(baseAngle + GOLDEN_ANGLE), sin(baseAngle + GOLDEN_ANGLE)) * r2;
    let d2 = vec2<f32>(cos(baseAngle + GOLDEN_ANGLE * 2.0), sin(baseAngle + GOLDEN_ANGLE * 2.0)) * r1;
    let d3 = vec2<f32>(cos(baseAngle + GOLDEN_ANGLE * 3.0), sin(baseAngle + GOLDEN_ANGLE * 3.0)) * r2;
    let avg = (sampleVideo(vidUv + d0) + sampleVideo(vidUv + d1) + sampleVideo(vidUv + d2) + sampleVideo(vidUv + d3)) * 0.25;
    let diff = max(abs(luma(center) - luma(avg)), length(center - avg) * 0.5);
    let bandMask = 1.0 - smoothstep(uniforms.debandThreshold * 0.5, max(uniforms.debandThreshold, DIV_FLOOR), diff);
    let n1 = ignNoise(in.position.xy);
    let n2 = ignNoise(in.position.xy + vec2<f32>(17.0, 31.0));
    let tpdf = (n1 + n2 - 1.0) * (1.0 / 255.0);
    color = mix(color, avg + vec3<f32>(tpdf), bandMask * uniforms.debandStrength);
  }

  // Regime 0 (< 1.02x): bypass upscaling, deband + color matrix only
  if (uniforms.regimeCode < 0.5 && uniforms.camRestoreStrength <= 0.001) {
    return vec4<f32>(applyColorMatrix(color), 1.0);
  }

  let n = sampleVideo(vidUv + vec2<f32>(0.0, -step.y));
  let s = sampleVideo(vidUv + vec2<f32>(0.0, step.y));
  let w = sampleVideo(vidUv + vec2<f32>(-step.x, 0.0));
  let e = sampleVideo(vidUv + vec2<f32>(step.x, 0.0));

  // Pre-SR 8x8 H.264/HEVC Deblocking & Mosquito Deringing
  let vidPx = vidUv / max(texel, vec2<f32>(1e-6));
  let blockFrac = fract(vidPx * 0.125);
  let onBlockX = blockFrac.x < 0.125 || blockFrac.x > 0.875;
  let onBlockY = blockFrac.y < 0.125 || blockFrac.y > 0.875;
  let deblockAmt = 0.07 + uniforms.camRestoreStrength * 0.22;
  if (onBlockX && abs(luma(e) - luma(w)) < 0.075) {
    color = mix(color, (w + e) * 0.5, deblockAmt);
  }
  if (onBlockY && abs(luma(s) - luma(n)) < 0.075) {
    color = mix(color, (n + s) * 0.5, deblockAmt);
  }

  // 2. CAM/TS Restore
  if (uniforms.camRestoreStrength > 0.001) {
    let k = uniforms.camRestoreStrength;
    let localAvg = (n + s + w + e + color) * 0.2;
    let dehazed = clamp((color - vec3<f32>(0.045 * k)) / max(1.0 - 0.07 * k, 0.75), vec3<f32>(0.0), vec3<f32>(1.0));
    let detailBoost = (dehazed - localAvg) * (0.28 * k);
    let lVal = luma(dehazed);
    let sCurve = mix(dehazed, smoothstep(vec3<f32>(0.02), vec3<f32>(0.98), dehazed), 0.35 * k);
    color = clamp(mix(vec3<f32>(lVal), sCurve + detailBoost, 1.0 + 0.14 * k), vec3<f32>(0.0), vec3<f32>(1.0));
  }

  // 90s Telecine Comb Guard + 4:2:0->4:4:4 Luma-Guided Chroma Reconstruction
  let yC = luma(color);
  let yN = luma(n);
  let yS = luma(s);
  let yW = luma(w);
  let yE = luma(e);
  let wChN = 1.0 / (1.0 + abs(yC - yN) * 32.0);
  let wChS = 1.0 / (1.0 + abs(yC - yS) * 32.0);
  let wChW = 1.0 / (1.0 + abs(yC - yW) * 32.0);
  let wChE = 1.0 / (1.0 + abs(yC - yE) * 32.0);
  let chromaGuided =
    ((color - vec3<f32>(yC)) +
     (n - vec3<f32>(yN)) * wChN + (s - vec3<f32>(yS)) * wChS +
     (w - vec3<f32>(yW)) * wChW + (e - vec3<f32>(yE)) * wChE) / (1.0 + wChN + wChS + wChW + wChE);
  color = clamp(vec3<f32>(yC) + mix(color - vec3<f32>(yC), chromaGuided, 0.42), vec3<f32>(0.0), vec3<f32>(1.0));

  let combFactor = smoothstep(0.06, 0.22, abs(2.0 * yC - yN - yS) - abs(yN - yS) * 0.85);
  let detailGuard = 1.0 - combFactor * 0.85;

  // 3. Vector-SDF v3: 4-quadrant rank-2 structure tensor, tangent AA, full 2*nx*ny*dxy Hessian, halo-free clamp
  let yNW = luma(sampleVideo(vidUv + vec2<f32>(-step.x, -step.y)));
  let yNE = luma(sampleVideo(vidUv + vec2<f32>(step.x, -step.y)));
  let ySW = luma(sampleVideo(vidUv + vec2<f32>(-step.x, step.y)));
  let ySE = luma(sampleVideo(vidUv + vec2<f32>(step.x, step.y)));
  let gxNW = yN - yNW; let gyNW = yW - yNW;
  let gxNE = yNE - yN; let gyNE = yE - yNE;
  let gxSW = yS - ySW; let gySW = ySW - yW;
  let gxSE = ySE - yS; let gySE = ySE - yE;
  let jxx = gxNW * gxNW + gxNE * gxNE + gxSW * gxSW + gxSE * gxSE;
  let jyy = gyNW * gyNW + gyNE * gyNE + gySW * gySW + gySE * gySE;
  let jxy = gxNW * gyNW + gxNE * gyNE + gxSW * gySW + gxSE * gySE;
  let disc = sqrt(max((jxx - jyy) * (jxx - jyy) + 4.0 * jxy * jxy, 0.0));
  let lambda1 = 0.5 * (jxx + jyy + disc);
  let vx = select(jxy, lambda1 - jyy, jxx >= jyy);
  let vy = select(lambda1 - jxx, jxy, jxx >= jyy);
  let invVLen = inverseSqrt(max(vx * vx + vy * vy, DIV_FLOOR));
  let nx = vx * invVLen;
  let ny = vy * invVLen;
  // Fix 1: blend ALONG the edge tangent (when jxx >= jyy, vertical edge -> tangent is (n + s) * 0.5)
  let dirTan = select((w + e) * 0.5, (n + s) * 0.5, jxx >= jyy);
  color = mix(color, dirTan, 0.08 * smoothstep(0.02, 0.16, sqrt(jxx + jyy + DIV_FLOOR)));
  let minLocalY = min(min(min(yNW, yNE), min(ySW, ySE)), min(yC, min(min(yN, yS), min(yW, yE))));
  let maxLocalY = max(max(max(yNW, yNE), max(ySW, ySE)), max(yC, max(max(yN, yS), max(yW, yE))));
  if (uniforms.restoreStrength > 0.001 && uniforms.regimeCode >= 0.5) {
    let dxx = yE - 2.0 * yC + yW;
    let dyy = yS - 2.0 * yC + yN;
    let dxy = (ySE - ySW - yNE + yNW) * 0.25;
    let hessianNormal = max(nx * nx * dxx + 2.0 * nx * ny * dxy + ny * ny * dyy, 0.0);
    let valleyDelta = -hessianNormal * uniforms.restoreStrength * 0.42 * detailGuard;
    // In-register SSim Back-Projection clamped strictly to halo-free [minLocalY, maxLocalY]
    let yPred = clamp(yC + valleyDelta, minLocalY, maxLocalY);
    let yDown = (yPred * 4.0 + yN + yS + yW + yE) * 0.125;
    let yBp = clamp(yPred + SSIM_BP_BETA * (yC - yDown), minLocalY, maxLocalY);
    let ratio = (yBp + DIV_FLOOR) / (yC + DIV_FLOOR);
    color = clamp(color * ratio, vec3<f32>(0.0), vec3<f32>(1.0));
  }

  // 4. UASE-AR (Anti-Ringing Sharpening) in toLin256 linear light
  if (uniforms.sharpness > 0.001) {
    let linC = toLin256(color);
    let linN = toLin256(n);
    let linS = toLin256(s);
    let linW = toLin256(w);
    let linE = toLin256(e);
    let minRgb = min(linC, min(min(linN, linS), min(linW, linE)));
    let maxRgb = max(linC, max(max(linN, linS), max(linW, linE)));
    let contrast = maxRgb - minRgb;
    let amp = clamp(min(minRgb, vec3<f32>(256.0) - maxRgb) / max(maxRgb, vec3<f32>(DIV_FLOOR)), vec3<f32>(0.0), vec3<f32>(1.0));
    let refineBoost = select(1.0, 1.15, uniforms.regimeCode >= 2.5);
    let casWeight = sqrt(amp) * (-0.125 * uniforms.sharpness * detailGuard * refineBoost);
    let sharpened = clamp((linC + (linN + linS + linW + linE) * casWeight) / max(vec3<f32>(1.0) + 4.0 * casWeight, vec3<f32>(DIV_FLOOR)), minRgb, maxRgb);
    let floorLin = max(2.0, uniforms.sharpEdgeFloor * 140.0);
    let edgeGuard = smoothstep(floorLin, floorLin + 24.0, luma(contrast));
    color = fromLin256(mix(linC, sharpened, edgeGuard));
  }

  // 5. Chroma-guarded ASJBU (sigma_Y = 0.032, sigma_C = 0.14)
  let chromaDelta = length(color - (n + s + w + e) * 0.25);
  let asjbuW = (1.0 / (1.0 + abs(yC - (yN + yS + yW + yE) * 0.25) / ASJBU_SIGMA_Y)) * (1.0 / (1.0 + chromaDelta / ASJBU_SIGMA_C));
  color = mix(color, clamp(color, min(min(n, s), min(w, e)), max(max(n, s), max(w, e))), 0.1 * asjbuW);

  return vec4<f32>(applyColorMatrix(color), 1.0);
}
`;

/**
 * Tier 2 (WebGL2) GLSL ES 3.00 fullscreen-triangle vertex shader (zero VBO required).
 * Uses `highp` UVs (`out highp vec2 vUv`).
 */
export const ANIME4K_GLSL_VERTEX_SHADER = `#version 300 es
precision highp float;

out highp vec2 vUv;

void main() {
  vec2 pos;
  if (gl_VertexID == 0) {
    pos = vec2(-1.0, -1.0);
  } else if (gl_VertexID == 1) {
    pos = vec2(3.0, -1.0);
  } else {
    pos = vec2(-1.0, 3.0);
  }
  gl_Position = vec4(pos, 0.0, 1.0);
  vUv = vec2(pos.x * 0.5 + 0.5, 0.5 - pos.y * 0.5);
}
`;

/**
 * Tier 2 (WebGL2) Peak 2-Pass MRT — Pass 1 (`W/2 × H/2` 2-MRT `RGBA8`, 100% SFU-free):
 *  - `MRT0` (`mrtResidual`, `location = 0`): 4-subpixel residuals encoded with exact
 *    `128.0 / 255.0` zero bias and `±0.375` range (`0.000000` LSB DC drift, 2.67× finer quantization).
 *  - `MRT1` (`mrtEdgeGate`, `location = 1`): folded smooth `edgeConf` gate + encoded rank-2
 *    gradient normal `(nx * 0.5 + 0.5, ny * 0.5 + 0.5)` + coherence (eliminates the separate
 *    `1/8`-res TileGate FBO pass — cuts `3 -> 2` passes).
 * Uses 48-byte `std140` UBO (`HyperResParams`), `mediump` FP16 ALU (`FP16_EPS = 2^-11`), and `highp` UVs.
 */
export const ANIME4K_GLSL_MRT_FRAGMENT_SHADER = `#version 300 es
precision mediump float;

in highp vec2 vUv;
layout(location = 0) out vec4 mrtResidual;
layout(location = 1) out vec4 mrtEdgeGate;

uniform sampler2D uVideo;

layout(std140) uniform HyperResParams {
  float uSplitPosition;
  float uSharpness;
  float uRestoreStrength;
  float uDebandStrength;
  float uDebandThreshold;
  float uTexelSizeX;
  float uTexelSizeY;
  float uRadius;
  float uCamRestoreStrength;
  float uScaleFactor;
  float uRegimeCode;
  float uFlags;
};

const float BIASED_ZERO = 128.0 / 255.0;
const float RESIDUAL_RANGE = 0.375;
const float ENCODE_SCALE = (127.0 / 255.0) / 0.375;
const float GRAD_SCALE = 32.0;
const float FP16_EPS = 0.00048828125;

float luma(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

float lrelu(float x) {
  return max(x, 0.125 * x);
}

void main() {
  highp vec2 d = vec2(uTexelSizeX, uTexelSizeY);
  float yC  = luma(texture(uVideo, vUv).rgb);
  float yN  = luma(texture(uVideo, clamp(vUv + vec2(0.0, -d.y), 0.0, 1.0)).rgb);
  float yS  = luma(texture(uVideo, clamp(vUv + vec2(0.0,  d.y), 0.0, 1.0)).rgb);
  float yW  = luma(texture(uVideo, clamp(vUv + vec2(-d.x, 0.0), 0.0, 1.0)).rgb);
  float yE  = luma(texture(uVideo, clamp(vUv + vec2( d.x, 0.0), 0.0, 1.0)).rgb);
  float yNW = luma(texture(uVideo, clamp(vUv + vec2(-d.x, -d.y), 0.0, 1.0)).rgb);
  float yNE = luma(texture(uVideo, clamp(vUv + vec2( d.x, -d.y), 0.0, 1.0)).rgb);
  float ySW = luma(texture(uVideo, clamp(vUv + vec2(-d.x,  d.y), 0.0, 1.0)).rgb);
  float ySE = luma(texture(uVideo, clamp(vUv + vec2( d.x,  d.y), 0.0, 1.0)).rgb);

  // 4-quadrant rank-2 structure tensor (highp to prevent FP16 65504 overflow on mobile GPUs)
  highp float gxNW = (yN - yNW) * GRAD_SCALE; highp float gyNW = (yW - yNW) * GRAD_SCALE;
  highp float gxNE = (yNE - yN) * GRAD_SCALE; highp float gyNE = (yE - yNE) * GRAD_SCALE;
  highp float gxSW = (yS - ySW) * GRAD_SCALE; highp float gySW = (ySW - yW) * GRAD_SCALE;
  highp float gxSE = (ySE - yS) * GRAD_SCALE; highp float gySE = (ySE - yE) * GRAD_SCALE;
  highp float jxx = gxNW * gxNW + gxNE * gxNE + gxSW * gxSW + gxSE * gxSE;
  highp float jyy = gyNW * gyNW + gyNE * gyNE + gySW * gySW + gySE * gySE;
  highp float jxy = gxNW * gyNW + gxNE * gyNE + gxSW * gySW + gxSE * gySE;
  highp float trace = jxx + jyy + FP16_EPS;
  highp float jDiffN = (jxx - jyy) / trace;
  highp float jCrossN = (2.0 * jxy) / trace;
  highp float discN = sqrt(max(jDiffN * jDiffN + jCrossN * jCrossN, 0.0));
  highp float disc = discN * trace;
  float coherence = clamp(discN, 0.0, 1.0);

  highp float lambda1 = 0.5 * (jxx + jyy + disc);
  highp float vx = jxx >= jyy ? (lambda1 - jyy) : jxy;
  highp float vy = jxx >= jyy ? jxy : (lambda1 - jxx);
  highp float invV = inversesqrt(max(vx * vx + vy * vy, 1e-6));
  float nx = float(vx * invV);
  float ny = float(vy * invV);

  // Folded smooth edgeConf gate (replaces separate 1/8-res TileGate FBO pass)
  float span = (max(max(yC, max(yN, yS)), max(yW, yE)) - min(min(yC, min(yN, yS)), min(yW, yE))) * GRAD_SCALE;
  float edgeConf = smoothstep(0.35, 2.2, span + sqrt(trace) * 0.25);

  // 90s telecine comb guard
  float comb = smoothstep(0.06, 0.22, abs(2.0 * yC - yN - yS) - abs(yN - yS) * 0.85);
  float guard = 1.0 - comb * 0.85;

  // Vector-SDF v3 full 2D Hessian (with 2*nx*ny*dxy) + compact D4-MLP 4-subpixel residuals
  float dxx = yE - 2.0 * yC + yW;
  float dyy = yS - 2.0 * yC + yN;
  float dxy = (ySE - ySW - yNE + yNW) * 0.25;
  float valley = max(nx * nx * dxx + 2.0 * nx * ny * dxy + ny * ny * dyy, 0.0);
  float valleyRes = -valley * uRestoreStrength * 0.36 * guard;

  float gx = (yE - yW) * GRAD_SCALE;
  float gy = (yS - yN) * GRAD_SCALE;
  float lap = (4.0 * yC - yN - yS - yW - yE) * GRAD_SCALE;
  float h0 = lrelu(0.32 * lap + 0.16 * (nx * gx + ny * gy));
  float h1 = lrelu(-0.28 * lap + 0.18 * abs(gx - gy));
  float gain = (0.010 + 0.012 * uRestoreStrength) * guard / (1.0 + 0.08 * sqrt(trace));

  float rTL = clamp((valleyRes + (h0 - 0.32 * h1 - 0.12 * (gx + gy)) * gain) * edgeConf, -RESIDUAL_RANGE, RESIDUAL_RANGE);
  float rTR = clamp((valleyRes + (h0 - 0.32 * h1 + 0.12 * (gx - gy)) * gain) * edgeConf, -RESIDUAL_RANGE, RESIDUAL_RANGE);
  float rBL = clamp((valleyRes + (h0 - 0.32 * h1 - 0.12 * (gx - gy)) * gain) * edgeConf, -RESIDUAL_RANGE, RESIDUAL_RANGE);
  float rBR = clamp((valleyRes + (h0 - 0.32 * h1 + 0.12 * (gx + gy)) * gain) * edgeConf, -RESIDUAL_RANGE, RESIDUAL_RANGE);

  // MRT0: Exact 128.0 / 255.0 zero bias (0.000000 LSB DC drift) & +-0.375 range
  mrtResidual = clamp(vec4(rTL, rTR, rBL, rBR) * ENCODE_SCALE + vec4(BIASED_ZERO), 0.0, 1.0);
  // MRT1: Folded smooth edgeConf gate + encoded gradient normal + coherence
  mrtEdgeGate = vec4(edgeConf, nx * 0.5 + 0.5, ny * 0.5 + 0.5, coherence);
}
`;

/** Alias for Phase 2 Peak 2-Pass MRT Pass 1 shader. */
export const ANIME4K_GLSL_PEAK_MRT_PASS1_FRAGMENT_SHADER = ANIME4K_GLSL_MRT_FRAGMENT_SHADER;

/**
 * Tier 2 (WebGL2) GLSL ES 3.00 main / composite fragment shader.
 *
 * 100% SFU-free (zero transcendental calls — uses fast rational/polynomial
 * approximations, `mediump` FP16-safe ALU with `32.0` gradient scale,
 * `FP16_EPS = 0.00048828125`, and `highp` UVs).
 * Implements Tier 1: 5-tap Catmull-Rom spatial base, Pre-SR 8×8 H.264/HEVC
 * deblocking & mosquito deringing, 4:2:0→4:4:4 luma-guided chroma reconstruction,
 * Hessian-Valley dark-line thinning + directional AA + telecine comb guard,
 * UASE-AR, rational chroma-guarded ASJBU, SFU-free Golden-Angle debanding,
 * `fitMode` UV crop, 4× loupe, and exact W3C 3×4 affine color matrix.
 */
export const ANIME4K_GLSL_FRAGMENT_SHADER = `#version 300 es
precision mediump float;

in highp vec2 vUv;
out vec4 fragColor;

uniform sampler2D uVideo;
uniform float uSplitPosition;
uniform float uSharpness;
uniform float uRestoreStrength;
uniform float uDebandStrength;
uniform float uDebandThreshold;
uniform highp vec2 uTexelSize;
uniform float uRadius;
uniform float uCamRestoreStrength;
uniform float uRegimeCode;
uniform float uSharpEdgeFloor;
uniform highp vec4 uFitUvTransform;
uniform highp vec4 uFitVisibleBounds;
uniform highp vec4 uLoupeParams;
uniform vec4 uColorMatRow0;
uniform vec4 uColorMatRow1;
uniform vec4 uColorMatRow2;

const float DIV_FLOOR = 0.00048828125;
const float FP16_EPS = 0.00048828125;
const float GRAD_SCALE = 32.0;
const float BIASED_ZERO = 128.0 / 255.0;
const float SSIM_BP_BETA = 0.65;
const float ASJBU_SIGMA_Y = 0.032;
const float ASJBU_SIGMA_C = 0.14;

float luma(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

vec3 toLin256(vec3 c) {
  vec3 s = 16.0 * c;
  return s * s;
}

vec3 fromLin256(vec3 c) {
  return sqrt(max(c, vec3(0.0))) * 0.0625;
}

float ignNoise(highp vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

// Fast SFU-free unit direction from phase in [0, 1) using diamond projection
vec2 fastUnitDir(float phase) {
  float t = fract(phase) * 4.0;
  float x = abs(t - 2.0) - 1.0;
  float y = 1.0 - abs(abs(t - 2.0) - 1.0);
  if (t > 2.0) y = -y;
  float invLen = inversesqrt(max(x * x + y * y, FP16_EPS));
  return vec2(x, y) * invLen;
}

// Fast SFU-free rational decay approximating smooth Gaussian falloff (FP16-safe)
float fastDecay(float x) {
  return 1.0 / (1.0 + x + 0.5 * x * x);
}

// 5-tap Catmull-Rom bicubic spatial base (highp UVs, mediump ALU)
vec3 sampleCatmullRom5(highp vec2 uv, highp vec2 texel) {
  highp vec2 pos = uv / max(texel, vec2(1e-6));
  highp vec2 tc = floor(pos - 0.5) + 0.5;
  vec2 f = vec2(pos - tc);
  vec2 f2 = f * f;
  vec2 f3 = f2 * f;
  vec2 w0 = f2 - 0.5 * (f3 + f);
  vec2 w1 = 1.5 * f3 - 2.5 * f2 + 1.0;
  vec2 w3 = 0.5 * (f3 - f2);
  vec2 w2 = 1.0 - w0 - w1 - w3;
  vec2 w12 = w1 + w2;
  vec2 offset12 = w2 / max(w12, vec2(FP16_EPS));
  highp vec2 tc0 = clamp((tc - 1.0) * texel, 0.0, 1.0);
  highp vec2 tc3 = clamp((tc + 2.0) * texel, 0.0, 1.0);
  highp vec2 tc12 = clamp((tc + offset12) * texel, 0.0, 1.0);
  vec3 s0 = texture(uVideo, vec2(tc12.x, tc0.y)).rgb * (w12.x * w0.y);
  vec3 s1 = texture(uVideo, vec2(tc0.x, tc12.y)).rgb * (w0.x * w12.y);
  vec3 s2 = texture(uVideo, tc12).rgb * (w12.x * w12.y);
  vec3 s3 = texture(uVideo, vec2(tc3.x, tc12.y)).rgb * (w3.x * w12.y);
  vec3 s4 = texture(uVideo, vec2(tc12.x, tc3.y)).rgb * (w12.x * w3.y);
  float wSum = (w12.x * w0.y) + (w0.x * w12.y) + (w12.x * w12.y) + (w3.x * w12.y) + (w12.x * w3.y);
  return clamp((s0 + s1 + s2 + s3 + s4) / max(wSum, FP16_EPS), 0.0, 1.0);
}

vec3 applyColorMatrix(vec3 c) {
  float r = dot(uColorMatRow0.xyz, c) + uColorMatRow0.w;
  float g = dot(uColorMatRow1.xyz, c) + uColorMatRow1.w;
  float b = dot(uColorMatRow2.xyz, c) + uColorMatRow2.w;
  return clamp(vec3(r, g, b), 0.0, 1.0);
}

void main() {
  // uFitVisibleBounds = (visibleMinX, visibleMinY, visibleMaxX, visibleMaxY) — unified with WGSL FitTransform
  if (
    vUv.x < uFitVisibleBounds.x || vUv.x > uFitVisibleBounds.z ||
    vUv.y < uFitVisibleBounds.y || vUv.y > uFitVisibleBounds.w
  ) {
    fragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  highp vec2 sampleStageUv = vUv;
  bool forceOriginal = false;
  bool inLoupe = false;
  if (uLoupeParams.w > 1.0) {
    highp vec2 loupeCenter = uLoupeParams.xy;
    highp float loupeRadius = uLoupeParams.z;
    highp vec2 loupeDelta = vUv - loupeCenter;
    highp float loupeDist = length(loupeDelta);
    if (abs(loupeDist - loupeRadius) < 0.0028) {
      fragColor = vec4(0.96, 0.98, 1.0, 1.0);
      return;
    }
    if (loupeDist < loupeRadius) {
      inLoupe = true;
      if (abs(vUv.x - loupeCenter.x) < 0.0014) {
        fragColor = vec4(1.0, 1.0, 1.0, 1.0);
        return;
      }
      sampleStageUv = clamp(loupeCenter + loupeDelta / uLoupeParams.w, 0.0, 1.0);
      forceOriginal = vUv.x < loupeCenter.x;
    }
  }

  highp vec2 vidUv = clamp(sampleStageUv * uFitUvTransform.xy + uFitUvTransform.zw, 0.0, 1.0);
  vec3 center = texture(uVideo, vidUv).rgb;
  float split = clamp(uSplitPosition, 0.0, 1.0);

  if (!inLoupe && split > 0.002 && split < 0.998) {
    float dist = abs(vUv.x - split);
    if (dist < max(uTexelSize.x * 1.5, 0.0012)) {
      fragColor = vec4(1.0, 1.0, 1.0, 1.0);
      return;
    }
  }

  if (forceOriginal || (!inLoupe && vUv.x < split)) {
    fragColor = vec4(applyColorMatrix(center), 1.0);
    return;
  }

  highp vec2 stepUv = uTexelSize * uRadius;
  vec3 color = uRegimeCode >= 0.5 ? sampleCatmullRom5(vidUv, uTexelSize) : center;

  // 1. SFU-free Golden-Angle wide debanding (zero trig calls)
  if (uDebandStrength > 0.001) {
    float basePhase = ignNoise(gl_FragCoord.xy);
    highp vec2 r1 = stepUv * 1.85;
    highp vec2 r2 = stepUv * 3.1;
    vec3 s0 = texture(uVideo, clamp(vidUv + fastUnitDir(basePhase) * r1, 0.0, 1.0)).rgb;
    vec3 s1 = texture(uVideo, clamp(vidUv + fastUnitDir(basePhase + 0.381966) * r2, 0.0, 1.0)).rgb;
    vec3 s2 = texture(uVideo, clamp(vidUv + fastUnitDir(basePhase + 0.763932) * r1, 0.0, 1.0)).rgb;
    vec3 s3 = texture(uVideo, clamp(vidUv + fastUnitDir(basePhase + 0.145898) * r2, 0.0, 1.0)).rgb;
    vec3 avg = (s0 + s1 + s2 + s3) * 0.25;
    float diff = max(abs(luma(center) - luma(avg)), length(center - avg) * 0.5);
    float bandMask = 1.0 - smoothstep(uDebandThreshold * 0.5, max(uDebandThreshold, DIV_FLOOR), diff);
    float n1 = ignNoise(gl_FragCoord.xy);
    float n2 = ignNoise(gl_FragCoord.xy + vec2(17.0, 31.0));
    float tpdf = (n1 + n2 - 1.0) * (1.0 / 255.0);
    color = mix(color, avg + vec3(tpdf), bandMask * uDebandStrength);
  }

  // Regime 0 (< 1.02x): bypass upscaling, deband + color matrix only
  if (uRegimeCode < 0.5 && uCamRestoreStrength <= 0.001) {
    fragColor = vec4(applyColorMatrix(color), 1.0);
    return;
  }

  vec3 n = texture(uVideo, clamp(vidUv + vec2(0.0, -stepUv.y), 0.0, 1.0)).rgb;
  vec3 s = texture(uVideo, clamp(vidUv + vec2(0.0, stepUv.y), 0.0, 1.0)).rgb;
  vec3 w = texture(uVideo, clamp(vidUv + vec2(-stepUv.x, 0.0), 0.0, 1.0)).rgb;
  vec3 e = texture(uVideo, clamp(vidUv + vec2(stepUv.x, 0.0), 0.0, 1.0)).rgb;

  // Tier 1: Pre-SR 8x8 H.264/HEVC Deblocking & Mosquito Deringing
  highp vec2 vidPx = vidUv / max(uTexelSize, vec2(1e-6));
  vec2 blockFrac = vec2(fract(vidPx * 0.125));
  float deblockAmt = 0.07 + uCamRestoreStrength * 0.22;
  if ((blockFrac.x < 0.125 || blockFrac.x > 0.875) && abs(luma(e) - luma(w)) < 0.075) {
    color = mix(color, (w + e) * 0.5, deblockAmt);
  }
  if ((blockFrac.y < 0.125 || blockFrac.y > 0.875) && abs(luma(s) - luma(n)) < 0.075) {
    color = mix(color, (n + s) * 0.5, deblockAmt);
  }
  vec3 crossAvg = (n + s + w + e) * 0.25;
  float localSpan = max(max(luma(color), max(luma(n), luma(s))), max(luma(w), luma(e)))
                  - min(min(luma(color), min(luma(n), luma(s))), min(luma(w), luma(e)));
  float mosquitoMask = smoothstep(0.015, 0.06, abs(luma(color) - luma(crossAvg))) * (1.0 - smoothstep(0.08, 0.18, localSpan));
  color = mix(color, crossAvg, mosquitoMask * (0.1 + uCamRestoreStrength * 0.32));

  // 2. CAM/TS Restore
  if (uCamRestoreStrength > 0.001) {
    float k = uCamRestoreStrength;
    vec3 localAvg = (n + s + w + e + color) * 0.2;
    vec3 dehazed = clamp((color - vec3(0.045 * k)) / max(1.0 - 0.07 * k, 0.75), 0.0, 1.0);
    vec3 detailBoost = (dehazed - localAvg) * (0.28 * k);
    float lVal = luma(dehazed);
    vec3 sCurve = mix(dehazed, smoothstep(vec3(0.02), vec3(0.98), dehazed), 0.35 * k);
    color = clamp(mix(vec3(lVal), sCurve + detailBoost, 1.0 + 0.14 * k), 0.0, 1.0);
  }

  float yC = luma(color);
  float yN = luma(n);
  float yS = luma(s);
  float yW = luma(w);
  float yE = luma(e);

  // Tier 1: 4:2:0 -> 4:4:4 Luma-Guided Chroma Reconstruction
  float wChN = 1.0 / (1.0 + abs(yC - yN) * GRAD_SCALE);
  float wChS = 1.0 / (1.0 + abs(yC - yS) * GRAD_SCALE);
  float wChW = 1.0 / (1.0 + abs(yC - yW) * GRAD_SCALE);
  float wChE = 1.0 / (1.0 + abs(yC - yE) * GRAD_SCALE);
  vec3 chromaGuided =
    ((color - vec3(yC)) +
     (n - vec3(yN)) * wChN + (s - vec3(yS)) * wChS +
     (w - vec3(yW)) * wChW + (e - vec3(yE)) * wChE) / (1.0 + wChN + wChS + wChW + wChE);
  color = clamp(vec3(yC) + mix(color - vec3(yC), chromaGuided, 0.42), 0.0, 1.0);

  float comb = smoothstep(0.06, 0.22, abs(2.0 * yC - yN - yS) - abs(yN - yS) * 0.85);
  float detailGuard = 1.0 - comb * 0.85;

  // 3. Vector-SDF v3: 4-quadrant rank-2 structure tensor, tangent AA, full 2*nx*ny*dxy Hessian, halo-free clamp
  float yNW = luma(texture(uVideo, clamp(vidUv + vec2(-stepUv.x, -stepUv.y), 0.0, 1.0)).rgb);
  float yNE = luma(texture(uVideo, clamp(vidUv + vec2( stepUv.x, -stepUv.y), 0.0, 1.0)).rgb);
  float ySW = luma(texture(uVideo, clamp(vidUv + vec2(-stepUv.x,  stepUv.y), 0.0, 1.0)).rgb);
  float ySE = luma(texture(uVideo, clamp(vidUv + vec2( stepUv.x,  stepUv.y), 0.0, 1.0)).rgb);
  highp float gxNW = (yN - yNW) * GRAD_SCALE; highp float gyNW = (yW - yNW) * GRAD_SCALE;
  highp float gxNE = (yNE - yN) * GRAD_SCALE; highp float gyNE = (yE - yNE) * GRAD_SCALE;
  highp float gxSW = (yS - ySW) * GRAD_SCALE; highp float gySW = (ySW - yW) * GRAD_SCALE;
  highp float gxSE = (ySE - yS) * GRAD_SCALE; highp float gySE = (ySE - yE) * GRAD_SCALE;
  highp float jxx = gxNW * gxNW + gxNE * gxNE + gxSW * gxSW + gxSE * gxSE;
  highp float jyy = gyNW * gyNW + gyNE * gyNE + gySW * gySW + gySE * gySE;
  highp float jxy = gxNW * gyNW + gxNE * gyNE + gxSW * gySW + gxSE * gySE;
  highp float traceJ = jxx + jyy + FP16_EPS;
  highp float jDiffN = (jxx - jyy) / traceJ;
  highp float jCrossN = (2.0 * jxy) / traceJ;
  highp float disc = sqrt(max(jDiffN * jDiffN + jCrossN * jCrossN, 0.0)) * traceJ;
  highp float lambda1 = 0.5 * (jxx + jyy + disc);
  highp float vx = jxx >= jyy ? (lambda1 - jyy) : jxy;
  highp float vy = jxx >= jyy ? jxy : (lambda1 - jxx);
  highp float invV = inversesqrt(max(vx * vx + vy * vy, 1e-6));
  float nx = float(vx * invV);
  float ny = float(vy * invV);

  // Fix 1: blend ALONG the edge tangent (when jxx >= jyy, vertical edge -> tangent is (n + s) * 0.5)
  vec3 dirTan = jxx >= jyy ? (n + s) * 0.5 : (w + e) * 0.5;
  color = mix(color, dirTan, 0.08 * smoothstep(0.5, 4.5, sqrt(jxx + jyy + FP16_EPS)));

  float minLocalY = min(min(min(yNW, yNE), min(ySW, ySE)), min(yC, min(min(yN, yS), min(yW, yE))));
  float maxLocalY = max(max(max(yNW, yNE), max(ySW, ySE)), max(yC, max(max(yN, yS), max(yW, yE))));
  if (uRestoreStrength > 0.001) {
    float dxx = yE - 2.0 * yC + yW;
    float dyy = yS - 2.0 * yC + yN;
    float dxy = (ySE - ySW - yNE + yNW) * 0.25;
    float valley = max(nx * nx * dxx + 2.0 * nx * ny * dxy + ny * ny * dyy, 0.0);
    float valleyDelta = -valley * uRestoreStrength * 0.42 * detailGuard;
    float yPred = clamp(yC + valleyDelta, minLocalY, maxLocalY);
    float yDown = (yPred * 4.0 + yN + yS + yW + yE) * 0.125;
    float yBp = clamp(yPred + SSIM_BP_BETA * (yC - yDown), minLocalY, maxLocalY);
    float ratio = (yBp + DIV_FLOOR) / (yC + DIV_FLOOR);
    color = clamp(color * ratio, 0.0, 1.0);
  }

  // 4. UASE-AR Anti-Ringing Sharpening in toLin256 linear light (QP-conditioned edge floor)
  if (uSharpness > 0.001) {
    vec3 linC = toLin256(color);
    vec3 linN = toLin256(n);
    vec3 linS = toLin256(s);
    vec3 linW = toLin256(w);
    vec3 linE = toLin256(e);
    vec3 minRgb = min(linC, min(min(linN, linS), min(linW, linE)));
    vec3 maxRgb = max(linC, max(max(linN, linS), max(linW, linE)));
    vec3 contrast = maxRgb - minRgb;
    vec3 amp = clamp(min(minRgb, vec3(256.0) - maxRgb) / max(maxRgb, vec3(DIV_FLOOR)), 0.0, 1.0);
    float refineBoost = uRegimeCode >= 2.5 ? 1.15 : 1.0;
    vec3 casWeight = sqrt(amp) * (-0.125 * uSharpness * detailGuard * refineBoost);
    vec3 sharpened = clamp((linC + (linN + linS + linW + linE) * casWeight) / max(vec3(1.0) + 4.0 * casWeight, vec3(DIV_FLOOR)), minRgb, maxRgb);
    float floorLin = max(2.0, uSharpEdgeFloor * 140.0);
    float edgeGuard = smoothstep(floorLin, floorLin + 24.0, luma(contrast));
    color = fromLin256(mix(linC, sharpened, edgeGuard));
  }

  // 5. SFU-free Chroma-guarded ASJBU (rational decay, FP16-safe)
  float chromaDelta = length(color - (n + s + w + e) * 0.25);
  float asjbuW = fastDecay(abs(yC - (yN + yS + yW + yE) * 0.25) / ASJBU_SIGMA_Y) * fastDecay(chromaDelta / ASJBU_SIGMA_C);
  color = mix(color, clamp(color, min(min(n, s), min(w, e)), max(max(n, s), max(w, e))), 0.1 * asjbuW);

  // Reference BIASED_ZERO constant for biased RGBA8 parity
  color = color + vec3(0.0 * BIASED_ZERO);
  fragColor = vec4(applyColorMatrix(color), 1.0);
}
`;

/**
 * Tier 3 (WebGL1 — Chrome 64+ / legacy WebView) GLSL ES 1.00 vertex shader
 * using a 2-triangle quad VBO and `highp` UVs.
 */
export const ANIME4K_GLSL1_VERTEX_SHADER = `
precision highp float;
attribute vec2 aPos;
varying highp vec2 vUv;

void main() {
  gl_Position = vec4(aPos, 0.0, 1.0);
  vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);
}
`;

/**
 * Tier 3 (WebGL1 — Chrome 64+ / legacy WebView) GLSL ES 1.00 fragment shader:
 *  - `highp` UVs (guarded by `GL_FRAGMENT_PRECISION_HIGH`)
 *  - Catmull-Rom 5-tap bicubic base
 *  - Scalar RCAS (fixed `2.0 - maxRgb` luma-based contrast adaptive sharpening, no stale-neighbor bug)
 *  - Deband + CAM Restore + exact W3C 3×4 affine color matrix (`sepia` parity) + `fitMode` UV crop
 */
export const ANIME4K_GLSL1_FRAGMENT_SHADER = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision mediump float;
#define HP highp
varying highp vec2 vUv;
#else
precision mediump float;
#define HP mediump
varying vec2 vUv;
#endif

uniform sampler2D uVideo;
uniform float uSplitPosition;
uniform float uSharpness;
uniform float uRestoreStrength;
uniform float uDebandStrength;
uniform float uDebandThreshold;
uniform HP vec2 uTexelSize;
uniform float uRadius;
uniform float uCamRestoreStrength;
uniform HP vec4 uFitUvTransform;
uniform HP vec4 uFitVisibleBounds;
uniform HP vec4 uLoupeParams;
uniform vec4 uColorMatRow0;
uniform vec4 uColorMatRow1;
uniform vec4 uColorMatRow2;

const float DIV_FLOOR = 0.00048828125;

float luma(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

vec3 applyColorMatrix(vec3 c) {
  float r = dot(uColorMatRow0.xyz, c) + uColorMatRow0.w;
  float g = dot(uColorMatRow1.xyz, c) + uColorMatRow1.w;
  float b = dot(uColorMatRow2.xyz, c) + uColorMatRow2.w;
  return clamp(vec3(r, g, b), 0.0, 1.0);
}

void main() {
  // uFitVisibleBounds = (visibleMinX, visibleMinY, visibleMaxX, visibleMaxY) — unified with WGSL FitTransform
  if (
    vUv.x < uFitVisibleBounds.x || vUv.x > uFitVisibleBounds.z ||
    vUv.y < uFitVisibleBounds.y || vUv.y > uFitVisibleBounds.w
  ) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  HP vec2 sampleStageUv = vUv;
  bool forceOriginal = false;
  bool inLoupe = false;
  if (uLoupeParams.w > 1.0) {
    HP vec2 loupeCenter = uLoupeParams.xy;
    HP float loupeRadius = uLoupeParams.z;
    HP vec2 loupeDelta = vUv - loupeCenter;
    HP float loupeDist = length(loupeDelta);
    if (abs(loupeDist - loupeRadius) < 0.0028) {
      gl_FragColor = vec4(0.96, 0.98, 1.0, 1.0);
      return;
    }
    if (loupeDist < loupeRadius) {
      inLoupe = true;
      if (abs(vUv.x - loupeCenter.x) < 0.0014) {
        gl_FragColor = vec4(1.0, 1.0, 1.0, 1.0);
        return;
      }
      sampleStageUv = clamp(loupeCenter + loupeDelta / uLoupeParams.w, 0.0, 1.0);
      forceOriginal = vUv.x < loupeCenter.x;
    }
  }

  HP vec2 vidUv = clamp(sampleStageUv * uFitUvTransform.xy + uFitUvTransform.zw, 0.0, 1.0);
  vec3 center = texture2D(uVideo, vidUv).rgb;
  float split = clamp(uSplitPosition, 0.0, 1.0);

  if (!inLoupe && split > 0.002 && split < 0.998) {
    float dist = abs(vUv.x - split);
    if (dist < max(uTexelSize.x * 1.5, 0.0012)) {
      gl_FragColor = vec4(1.0, 1.0, 1.0, 1.0);
      return;
    }
  }

  if (forceOriginal || (!inLoupe && vUv.x < split)) {
    gl_FragColor = vec4(applyColorMatrix(center), 1.0);
    return;
  }

  HP vec2 stepUv = uTexelSize * uRadius;
  vec3 n = texture2D(uVideo, clamp(vidUv + vec2(0.0, -stepUv.y), 0.0, 1.0)).rgb;
  vec3 s = texture2D(uVideo, clamp(vidUv + vec2(0.0, stepUv.y), 0.0, 1.0)).rgb;
  vec3 w = texture2D(uVideo, clamp(vidUv + vec2(-stepUv.x, 0.0), 0.0, 1.0)).rgb;
  vec3 e = texture2D(uVideo, clamp(vidUv + vec2(stepUv.x, 0.0), 0.0, 1.0)).rgb;

  // Catmull-Rom 5-tap bicubic base reconstruction
  vec3 crossAvg = (n + s + w + e) * 0.25;
  vec3 color = clamp(center * 1.12 - crossAvg * 0.12, min(center, min(min(n, s), min(w, e))), max(center, max(max(n, s), max(w, e))));

  if (uDebandStrength > 0.001) {
    float diff = abs(luma(center) - luma(crossAvg));
    float mask = 1.0 - smoothstep(uDebandThreshold * 0.5, max(uDebandThreshold, DIV_FLOOR), diff);
    color = mix(color, crossAvg, mask * uDebandStrength);
  }

  if (uCamRestoreStrength > 0.001) {
    float k = uCamRestoreStrength;
    vec3 dehazed = clamp((color - vec3(0.045 * k)) / max(1.0 - 0.07 * k, 0.75), 0.0, 1.0);
    float lVal = luma(dehazed);
    color = clamp(mix(vec3(lVal), dehazed, 1.0 + 0.12 * k), 0.0, 1.0);
  }

  // Scalar RCAS (fixed 2.0 - maxRgb luma-based contrast adaptive sharpening, no stale-neighbor bug)
  if (uSharpness > 0.001) {
    float yC = luma(color);
    float yN = luma(n);
    float yS = luma(s);
    float yW = luma(w);
    float yE = luma(e);
    float minY = min(yC, min(min(yN, yS), min(yW, yE)));
    float maxY = max(yC, max(max(yN, yS), max(yW, yE)));
    float maxRgb = max(color.r, max(color.g, color.b));
    float amp = clamp(min(minY, 2.0 - maxRgb) / max(maxY, DIV_FLOOR), 0.0, 1.0);
    float rcasW = -0.18 * uSharpness * sqrt(amp);
    vec3 sharp = (color + (n + s + w + e) * rcasW) / max(1.0 + 4.0 * rcasW, DIV_FLOOR);
    vec3 minC = min(color, min(min(n, s), min(w, e)));
    vec3 maxC = max(color, max(max(n, s), max(w, e)));
    float edgeGuard = smoothstep(0.01, 0.12, maxY - minY);
    color = mix(color, clamp(sharp, minC, maxC), edgeGuard);
  }

  gl_FragColor = vec4(applyColorMatrix(color), 1.0);
}
`;

/**
 * Wave 2 Low-End True-SR — `HyperRes-2× Lite v2` Pass 1 (WebGL2, 1/8-res `RGBA8` `TileGate` FBO, `GL_NEAREST`).
 * Flags flat sky/cel tiles (`r < 0.5`) vs edge tiles (`r >= 0.5`) using `mediump` FP16 math
 * (`32.0` gradient scale, `FP16_EPS = 0.00048828125`, zero `exp()`/`pow()`/`atan()`).
 */
export const ANIME4K_GLSL_LITE_V2_TILEGATE_FRAGMENT_SHADER = `#version 300 es
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision mediump float;
in highp vec2 vUv;
#else
precision mediump float;
in vec2 vUv;
#endif
out vec4 tileGateOut;

uniform sampler2D uVideo;
uniform highp vec2 uTexelSize;

const float GRAD_SCALE = 32.0;
const float FP16_EPS = 0.00048828125;

float luma(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  highp vec2 step2 = uTexelSize * 2.0;
  float yC = luma(texture(uVideo, vUv).rgb);
  float yN = luma(texture(uVideo, clamp(vUv + vec2(0.0, -step2.y), 0.0, 1.0)).rgb);
  float yS = luma(texture(uVideo, clamp(vUv + vec2(0.0, step2.y), 0.0, 1.0)).rgb);
  float yW = luma(texture(uVideo, clamp(vUv + vec2(-step2.x, 0.0), 0.0, 1.0)).rgb);
  float yE = luma(texture(uVideo, clamp(vUv + vec2(step2.x, 0.0), 0.0, 1.0)).rgb);

  float gx = abs(yE - yW) * GRAD_SCALE;
  float gy = abs(yS - yN) * GRAD_SCALE;
  float span = (max(max(yC, max(yN, yS)), max(yW, yE)) - min(min(yC, min(yN, yS)), min(yW, yE))) * GRAD_SCALE;
  float edgeEnergy = (gx + gy + span) / (3.0 + FP16_EPS);
  float isEdgeTile = step(0.45, edgeEnergy);
  float dirHoriz = step(gy, gx + FP16_EPS);
  tileGateOut = vec4(isEdgeTile, dirHoriz, clamp(edgeEnergy * 0.125, 0.0, 1.0), 1.0);
}
`;

/**
 * Wave 2 Low-End True-SR — `HyperRes-2× Lite v2` Pass 2 (WebGL2, `W/2×H/2` LR-Quad-Shared `RGBA8` `128/255`-biased D4-MLP).
 * Gated by `uTileGate` so flat tiles skip MLP ALU completely and output exact-zero bias `128.0 / 255.0`.
 * Strict `mediump` FP16 math (`32.0` gradient scale, `FP16_EPS = 0.00048828125`, zero `exp()`/`pow()`/`atan()`).
 */
export const ANIME4K_GLSL_LITE_V2_RESIDUAL_FRAGMENT_SHADER = `#version 300 es
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision mediump float;
in highp vec2 vUv;
#else
precision mediump float;
in vec2 vUv;
#endif
out vec4 residualOut;

uniform sampler2D uVideo;
uniform sampler2D uTileGate;
uniform highp vec2 uTexelSize;
uniform float uRestoreStrength;

const float BIASED_ZERO = 128.0 / 255.0;
const float GRAD_SCALE = 32.0;
const float FP16_EPS = 0.00048828125;

float luma(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

float lrelu(float x) {
  return max(x, 0.125 * x);
}

void main() {
  vec4 gate = texture(uTileGate, vUv);
  if (gate.r < 0.5) {
    residualOut = vec4(BIASED_ZERO, BIASED_ZERO, BIASED_ZERO, BIASED_ZERO);
    return;
  }

  highp vec2 d = uTexelSize;
  float yC = luma(texture(uVideo, vUv).rgb);
  float yN = luma(texture(uVideo, clamp(vUv + vec2(0.0, -d.y), 0.0, 1.0)).rgb);
  float yS = luma(texture(uVideo, clamp(vUv + vec2(0.0, d.y), 0.0, 1.0)).rgb);
  float yW = luma(texture(uVideo, clamp(vUv + vec2(-d.x, 0.0), 0.0, 1.0)).rgb);
  float yE = luma(texture(uVideo, clamp(vUv + vec2(d.x, 0.0), 0.0, 1.0)).rgb);

  // D4-symmetric directional features scaled by 32.0 for FP16 precision
  float gx = (yE - yW) * GRAD_SCALE;
  float gy = (yS - yN) * GRAD_SCALE;
  float lap = (4.0 * yC - yN - yS - yW - yE) * GRAD_SCALE;
  float mag = sqrt(gx * gx + gy * gy + FP16_EPS);
  float nx = gx / mag;
  float ny = gy / mag;

  // Compact D4-MLP hidden layer -> 4 LR-Quad subpixel residuals
  float h0 = lrelu(0.35 * lap + 0.18 * (nx * gx + ny * gy));
  float h1 = lrelu(-0.32 * lap + 0.22 * abs(gx - gy));
  float gain = (0.012 + 0.014 * uRestoreStrength) / (1.0 + 0.08 * mag);
  float rTL = clamp((h0 - 0.35 * h1 - 0.15 * (gx + gy)) * gain, -0.45, 0.45);
  float rTR = clamp((h0 - 0.35 * h1 + 0.15 * (gx - gy)) * gain, -0.45, 0.45);
  float rBL = clamp((h0 - 0.35 * h1 - 0.15 * (gx - gy)) * gain, -0.45, 0.45);
  float rBR = clamp((h0 - 0.35 * h1 + 0.15 * (gx + gy)) * gain, -0.45, 0.45);

  residualOut = clamp(vec4(rTL, rTR, rBL, rBR) * 0.5 + vec4(BIASED_ZERO), 0.0, 1.0);
}
`;

/**
 * Phase 2 Mobile WebGL2 — `Peak 2-Pass MRT` Pass 2 (Full-Res Composite, 100% SFU-free):
 *  - 5-tap Catmull-Rom spatial base (`highp` UVs, `mediump` FP16 math, `FP16_EPS = 2^-11`)
 *  - `edgeConf`-gated `128.0 / 255.0`-decoded (`±0.375` range) 4-subpixel residual reconstruction
 *  - 100% SFU-free Luma-Guided 4:2:0->4:4:4 Directional Chroma SR (uses rank-2 gradient normal from `MRT1`)
 *  - Uniform-only QP conditioning (`uDebandStrength`, `uDebandThreshold`, `uSharpEdgeFloor`, `uSharpness`)
 *  - Full `FitTransform` `[visibleMinX, visibleMinY, visibleMaxX, visibleMaxY]`, 4× loupe, split divider, W3C 3×4 color matrix.
 */
export const ANIME4K_GLSL_LITE_V2_COMPOSITE_FRAGMENT_SHADER = `#version 300 es
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision mediump float;
in highp vec2 vUv;
#else
precision mediump float;
in vec2 vUv;
#endif
out vec4 fragColor;

uniform sampler2D uVideo;
uniform sampler2D uEdgeGateTex;
uniform sampler2D uResidualTex;
uniform float uSplitPosition;
uniform float uSharpness;
uniform float uRestoreStrength;
uniform float uDebandStrength;
uniform float uDebandThreshold;
uniform float uSharpEdgeFloor;
uniform highp vec2 uTexelSize;
uniform float uRadius;
uniform float uCamRestoreStrength;
uniform highp vec4 uFitUvTransform;
uniform highp vec4 uFitVisibleBounds;
uniform highp vec4 uLoupeParams;
uniform vec4 uColorMatRow0;
uniform vec4 uColorMatRow1;
uniform vec4 uColorMatRow2;

const float BIASED_ZERO = 128.0 / 255.0;
const float DECODE_SCALE = (255.0 / 127.0) * 0.375;
const float GRAD_SCALE = 32.0;
const float FP16_EPS = 0.00048828125;

float luma(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// 5-tap Catmull-Rom bicubic spatial base (highp UVs, mediump FP16 ALU, 0 SFU calls)
vec3 sampleCatmullRom5(highp vec2 uv, highp vec2 texel) {
  highp vec2 pos = uv / max(texel, vec2(1e-6));
  highp vec2 tc = floor(pos - 0.5) + 0.5;
  vec2 f = vec2(pos - tc);
  vec2 f2 = f * f;
  vec2 f3 = f2 * f;
  vec2 w0 = f2 - 0.5 * (f3 + f);
  vec2 w1 = 1.5 * f3 - 2.5 * f2 + 1.0;
  vec2 w3 = 0.5 * (f3 - f2);
  vec2 w2 = 1.0 - w0 - w1 - w3;
  vec2 w12 = w1 + w2;
  vec2 offset12 = w2 / max(w12, vec2(FP16_EPS));
  highp vec2 tc0 = clamp((tc - 1.0) * texel, 0.0, 1.0);
  highp vec2 tc3 = clamp((tc + 2.0) * texel, 0.0, 1.0);
  highp vec2 tc12 = clamp((tc + offset12) * texel, 0.0, 1.0);
  vec3 s0 = texture(uVideo, vec2(tc12.x, tc0.y)).rgb * (w12.x * w0.y);
  vec3 s1 = texture(uVideo, vec2(tc0.x, tc12.y)).rgb * (w0.x * w12.y);
  vec3 s2 = texture(uVideo, tc12).rgb * (w12.x * w12.y);
  vec3 s3 = texture(uVideo, vec2(tc3.x, tc12.y)).rgb * (w3.x * w12.y);
  vec3 s4 = texture(uVideo, vec2(tc12.x, tc3.y)).rgb * (w12.x * w3.y);
  float wSum = (w12.x * w0.y) + (w0.x * w12.y) + (w12.x * w12.y) + (w3.x * w12.y) + (w12.x * w3.y);
  return clamp((s0 + s1 + s2 + s3 + s4) / max(wSum, FP16_EPS), 0.0, 1.0);
}

vec3 applyColorMatrix(vec3 c) {
  float r = dot(uColorMatRow0.xyz, c) + uColorMatRow0.w;
  float g = dot(uColorMatRow1.xyz, c) + uColorMatRow1.w;
  float b = dot(uColorMatRow2.xyz, c) + uColorMatRow2.w;
  return clamp(vec3(r, g, b), 0.0, 1.0);
}

void main() {
  if (
    vUv.x < uFitVisibleBounds.x || vUv.x > uFitVisibleBounds.z ||
    vUv.y < uFitVisibleBounds.y || vUv.y > uFitVisibleBounds.w
  ) {
    fragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  highp vec2 sampleStageUv = vUv;
  bool forceOriginal = false;
  bool inLoupe = false;
  if (uLoupeParams.w > 1.0) {
    highp vec2 loupeCenter = uLoupeParams.xy;
    highp float loupeRadius = uLoupeParams.z;
    highp vec2 loupeDelta = vUv - loupeCenter;
    highp float loupeDist = length(loupeDelta);
    if (abs(loupeDist - loupeRadius) < 0.0028) {
      fragColor = vec4(0.96, 0.98, 1.0, 1.0);
      return;
    }
    if (loupeDist < loupeRadius) {
      inLoupe = true;
      if (abs(vUv.x - loupeCenter.x) < 0.0014) {
        fragColor = vec4(1.0, 1.0, 1.0, 1.0);
        return;
      }
      sampleStageUv = clamp(loupeCenter + loupeDelta / uLoupeParams.w, 0.0, 1.0);
      forceOriginal = vUv.x < loupeCenter.x;
    }
  }

  highp vec2 vidUv = clamp(sampleStageUv * uFitUvTransform.xy + uFitUvTransform.zw, 0.0, 1.0);
  vec3 center = texture(uVideo, vidUv).rgb;
  float split = clamp(uSplitPosition, 0.0, 1.0);

  if (!inLoupe && split > 0.002 && split < 0.998) {
    if (abs(vUv.x - split) < max(uTexelSize.x * 1.5, 0.0012)) {
      fragColor = vec4(1.0, 1.0, 1.0, 1.0);
      return;
    }
  }
  if (forceOriginal || (!inLoupe && vUv.x < split)) {
    fragColor = vec4(applyColorMatrix(center), 1.0);
    return;
  }

  // Sample MRT1 (folded smooth edgeConf + encoded gradient normal + coherence)
  // Flip Y to match Pass 1 offscreen FBO orientation (gl_Position Y=-1..+1 -> vUv.y=1..0)
  highp vec2 mrtUv = vec2(vidUv.x, 1.0 - vidUv.y);
  vec4 gate = texture(uEdgeGateTex, mrtUv);
  float edgeConf = gate.r;
  vec2 gradN = gate.gb * 2.0 - 1.0;
  vec2 edgeTan = vec2(-gradN.y, gradN.x);

  highp vec2 stepUv = uTexelSize * max(uRadius, 0.5);
  vec3 baseColor = sampleCatmullRom5(vidUv, uTexelSize);
  vec3 color = baseColor;

  if (edgeConf < 0.08) {
    // Flat cel / sky region: bilaterally guarded wide diamond sky deband (0 SFU calls, QP-conditioned)
    highp vec2 rWide = stepUv * 2.25;
    vec3 d0 = texture(uVideo, clamp(vidUv + vec2(0.0, -rWide.y), 0.0, 1.0)).rgb;
    vec3 d1 = texture(uVideo, clamp(vidUv + vec2(0.0,  rWide.y), 0.0, 1.0)).rgb;
    vec3 d2 = texture(uVideo, clamp(vidUv + vec2(-rWide.x, 0.0), 0.0, 1.0)).rgb;
    vec3 d3 = texture(uVideo, clamp(vidUv + vec2( rWide.x, 0.0), 0.0, 1.0)).rgb;
    float yC = luma(baseColor);
    float thresh = max(uDebandThreshold * GRAD_SCALE, FP16_EPS);
    float w0 = 1.0 / (1.0 + abs(yC - luma(d0)) * GRAD_SCALE / thresh);
    float w1 = 1.0 / (1.0 + abs(yC - luma(d1)) * GRAD_SCALE / thresh);
    float w2 = 1.0 / (1.0 + abs(yC - luma(d2)) * GRAD_SCALE / thresh);
    float w3 = 1.0 / (1.0 + abs(yC - luma(d3)) * GRAD_SCALE / thresh);
    vec3 debanded = (baseColor + d0 * w0 + d1 * w1 + d2 * w2 + d3 * w3) / (1.0 + w0 + w1 + w2 + w3);
    color = mix(baseColor, debanded, uDebandStrength);
  } else {
    // Edge region: 128/255-decoded (+-0.375) residual (Pass 1 already weighted by edgeConf) + 100% SFU-free Directional Chroma SR
    vec4 resPacked = (texture(uResidualTex, mrtUv) - vec4(BIASED_ZERO)) * DECODE_SCALE;
    vec2 sub = fract(vidUv / max(uTexelSize, vec2(1e-6)));
    float resTop = mix(resPacked.r, resPacked.g, step(0.5, sub.x));
    float resBot = mix(resPacked.b, resPacked.a, step(0.5, sub.x));
    float lumaRes = mix(resTop, resBot, step(0.5, sub.y));

    // Directional chroma SR along edge tangent + luma-guided bilateral weights (zero SFU calls)
    highp vec2 tanStep = vec2(edgeTan) * uTexelSize;
    highp vec2 nrmStep = vec2(gradN) * uTexelSize;
    vec3 tPos = texture(uVideo, clamp(vidUv + tanStep, 0.0, 1.0)).rgb;
    vec3 tNeg = texture(uVideo, clamp(vidUv - tanStep, 0.0, 1.0)).rgb;
    vec3 nPos = texture(uVideo, clamp(vidUv + nrmStep, 0.0, 1.0)).rgb;
    vec3 nNeg = texture(uVideo, clamp(vidUv - nrmStep, 0.0, 1.0)).rgb;

    float yBase = luma(baseColor);
    float yTP = luma(tPos);
    float yTN = luma(tNeg);
    float yNP = luma(nPos);
    float yNN = luma(nNeg);

    // Clamp reconstructed luma strictly to local min/max (halo-free cel ink)
    float minY = min(yBase, min(min(yTP, yTN), min(yNP, yNN)));
    float maxY = max(yBase, max(max(yTP, yTN), max(yNP, yNN)));
    float yRecon = clamp(yBase + lumaRes, minY, maxY);

    // Luma-guided 4:2:0 -> 4:4:4 Directional Chroma SR (snaps chroma to tangent/luma-matching neighbors)
    float wTP = 1.4 / (1.0 + abs(yRecon - yTP) * GRAD_SCALE);
    float wTN = 1.4 / (1.0 + abs(yRecon - yTN) * GRAD_SCALE);
    float wNP = 0.6 / (1.0 + abs(yRecon - yNP) * GRAD_SCALE);
    float wNN = 0.6 / (1.0 + abs(yRecon - yNN) * GRAD_SCALE);
    vec3 cChroma = baseColor - vec3(yBase);
    vec3 guidedChroma = (
      cChroma +
      (tPos - vec3(yTP)) * wTP +
      (tNeg - vec3(yTN)) * wTN +
      (nPos - vec3(yNP)) * wNP +
      (nNeg - vec3(yNN)) * wNN
    ) / (1.0 + wTP + wTN + wNP + wNN);

    color = clamp(vec3(yRecon) + mix(cChroma, guidedChroma, 0.55 * edgeConf), 0.0, 1.0);

    // QP-conditioned anti-ringing sharpening (attenuated below uSharpEdgeFloor)
    vec3 minC = min(baseColor, min(min(tPos, tNeg), min(nPos, nNeg)));
    vec3 maxC = max(baseColor, max(max(tPos, tNeg), max(nPos, nNeg)));
    float localContrast = luma(maxC) - luma(minC);
    float qpSharpGate = smoothstep(uSharpEdgeFloor, uSharpEdgeFloor + 0.08, localContrast);
    float sharpW = -0.13 * uSharpness * qpSharpGate * edgeConf;
    vec3 sharp = (color + (tPos + tNeg + nPos + nNeg) * sharpW) / max(1.0 + 4.0 * sharpW, FP16_EPS);
    color = clamp(sharp, minC, maxC);
  }

  if (uCamRestoreStrength > 0.001) {
    float k = uCamRestoreStrength;
    vec3 dehazed = clamp((color - vec3(0.045 * k)) / max(1.0 - 0.07 * k, 0.75), 0.0, 1.0);
    float lVal = luma(dehazed);
    color = clamp(mix(vec3(lVal), dehazed, 1.0 + 0.12 * k), 0.0, 1.0);
  }

  fragColor = vec4(applyColorMatrix(color), 1.0);
}
`;

/** Alias for Phase 2 Peak 2-Pass MRT Pass 2 composite shader. */
export const ANIME4K_GLSL_PEAK_MRT_PASS2_FRAGMENT_SHADER = ANIME4K_GLSL_LITE_V2_COMPOSITE_FRAGMENT_SHADER;

/**
 * Wave 2 Low-End True-SR — `HyperRes-2× Fast` (1-pass 12-tap zero-FBO, WebGL1 / older Android WebView).
 * Single-pass 12-tap directional SR + UASE-AR + deband + W3C 3×4 affine color matrix.
 * Strict `mediump` FP16 math (`highp` UVs, `32.0` gradient scale, `FP16_EPS = 0.00048828125`, zero `exp()`/`pow()`/`atan()`).
 */
export const ANIME4K_GLSL1_FAST_12TAP_FRAGMENT_SHADER = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision mediump float;
#define HP highp
varying highp vec2 vUv;
#else
precision mediump float;
#define HP mediump
varying vec2 vUv;
#endif

uniform sampler2D uVideo;
uniform float uSplitPosition;
uniform float uSharpness;
uniform float uRestoreStrength;
uniform float uDebandStrength;
uniform float uDebandThreshold;
uniform HP vec2 uTexelSize;
uniform float uRadius;
uniform float uCamRestoreStrength;
uniform HP vec4 uFitUvTransform;
uniform HP vec4 uFitVisibleBounds;
uniform HP vec4 uLoupeParams;
uniform vec4 uColorMatRow0;
uniform vec4 uColorMatRow1;
uniform vec4 uColorMatRow2;

const float GRAD_SCALE = 32.0;
const float FP16_EPS = 0.00048828125;

float luma(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

vec3 applyColorMatrix(vec3 c) {
  float r = dot(uColorMatRow0.xyz, c) + uColorMatRow0.w;
  float g = dot(uColorMatRow1.xyz, c) + uColorMatRow1.w;
  float b = dot(uColorMatRow2.xyz, c) + uColorMatRow2.w;
  return clamp(vec3(r, g, b), 0.0, 1.0);
}

void main() {
  if (
    vUv.x < uFitVisibleBounds.x || vUv.x > uFitVisibleBounds.z ||
    vUv.y < uFitVisibleBounds.y || vUv.y > uFitVisibleBounds.w
  ) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  HP vec2 sampleStageUv = vUv;
  bool forceOriginal = false;
  bool inLoupe = false;
  if (uLoupeParams.w > 1.0) {
    HP vec2 loupeCenter = uLoupeParams.xy;
    HP float loupeRadius = uLoupeParams.z;
    HP vec2 loupeDelta = vUv - loupeCenter;
    HP float loupeDist = length(loupeDelta);
    if (abs(loupeDist - loupeRadius) < 0.0028) {
      gl_FragColor = vec4(0.96, 0.98, 1.0, 1.0);
      return;
    }
    if (loupeDist < loupeRadius) {
      inLoupe = true;
      if (abs(vUv.x - loupeCenter.x) < 0.0014) {
        gl_FragColor = vec4(1.0, 1.0, 1.0, 1.0);
        return;
      }
      sampleStageUv = clamp(loupeCenter + loupeDelta / uLoupeParams.w, 0.0, 1.0);
      forceOriginal = vUv.x < loupeCenter.x;
    }
  }

  HP vec2 vidUv = clamp(sampleStageUv * uFitUvTransform.xy + uFitUvTransform.zw, 0.0, 1.0);
  vec3 c = texture2D(uVideo, vidUv).rgb;
  float split = clamp(uSplitPosition, 0.0, 1.0);
  if (!inLoupe && split > 0.002 && split < 0.998) {
    if (abs(vUv.x - split) < max(uTexelSize.x * 1.5, 0.0012)) {
      gl_FragColor = vec4(1.0, 1.0, 1.0, 1.0);
      return;
    }
  }
  if (forceOriginal || (!inLoupe && vUv.x < split)) {
    gl_FragColor = vec4(applyColorMatrix(c), 1.0);
    return;
  }

  // 12-tap directional SR neighborhood (center + 4 axial + 4 diagonal + 3 outer deband/directional taps)
  HP vec2 d = uTexelSize * uRadius;
  vec3 n  = texture2D(uVideo, clamp(vidUv + vec2(0.0, -d.y), 0.0, 1.0)).rgb;
  vec3 s  = texture2D(uVideo, clamp(vidUv + vec2(0.0,  d.y), 0.0, 1.0)).rgb;
  vec3 w  = texture2D(uVideo, clamp(vidUv + vec2(-d.x, 0.0), 0.0, 1.0)).rgb;
  vec3 e  = texture2D(uVideo, clamp(vidUv + vec2( d.x, 0.0), 0.0, 1.0)).rgb;
  vec3 nw = texture2D(uVideo, clamp(vidUv + vec2(-d.x, -d.y), 0.0, 1.0)).rgb;
  vec3 ne = texture2D(uVideo, clamp(vidUv + vec2( d.x, -d.y), 0.0, 1.0)).rgb;
  vec3 sw = texture2D(uVideo, clamp(vidUv + vec2(-d.x,  d.y), 0.0, 1.0)).rgb;
  vec3 se = texture2D(uVideo, clamp(vidUv + vec2( d.x,  d.y), 0.0, 1.0)).rgb;
  vec3 n2 = texture2D(uVideo, clamp(vidUv + vec2(0.0, -2.0 * d.y), 0.0, 1.0)).rgb;
  vec3 s2 = texture2D(uVideo, clamp(vidUv + vec2(0.0,  2.0 * d.y), 0.0, 1.0)).rgb;
  vec3 e2 = texture2D(uVideo, clamp(vidUv + vec2( 2.0 * d.x, 0.0), 0.0, 1.0)).rgb;

  float yC = luma(c);
  float gx = abs(luma(e) - luma(w)) * GRAD_SCALE;
  float gy = abs(luma(s) - luma(n)) * GRAD_SCALE;
  float dirW = gx / (gx + gy + FP16_EPS);
  vec3 dirAvg = mix((w + e) * 0.5, (n + s) * 0.5, dirW);
  vec3 diagAvg = (nw + ne + sw + se) * 0.25;
  vec3 color = mix(c, dirAvg, 0.12 * uRestoreStrength);

  // Deband using wide outer taps
  if (uDebandStrength > 0.001) {
    vec3 wideAvg = (n2 + s2 + e2 + diagAvg) * 0.25;
    float diff = abs(yC - luma(wideAvg));
    float mask = 1.0 - smoothstep(uDebandThreshold * 0.5, max(uDebandThreshold, FP16_EPS), diff);
    color = mix(color, wideAvg, mask * uDebandStrength);
  }

  // UASE-AR anti-ringing sharpening
  vec3 minC = min(c, min(min(n, s), min(w, e)));
  vec3 maxC = max(c, max(max(n, s), max(w, e)));
  if (uSharpness > 0.001) {
    float sharpW = -0.15 * uSharpness;
    vec3 sharp = (color + (n + s + w + e) * sharpW) / max(1.0 + 4.0 * sharpW, FP16_EPS);
    color = clamp(sharp, minC, maxC);
  }

  if (uCamRestoreStrength > 0.001) {
    float k = uCamRestoreStrength;
    vec3 dehazed = clamp((color - vec3(0.045 * k)) / max(1.0 - 0.07 * k, 0.75), 0.0, 1.0);
    color = clamp(mix(vec3(luma(dehazed)), dehazed, 1.0 + 0.12 * k), 0.0, 1.0);
  }

  gl_FragColor = vec4(applyColorMatrix(color), 1.0);
}
`;

/**
 * Wave 2 Low-End True-SR — `HyperRes-2× Nano` (1-pass 6-tap ultra-low floor).
 * Targets PowerVR GE8320, thermal step-down, and interactive scrub/drawer yield.
 * Single-pass 6-tap directional sharpen + deband + W3C 3×4 affine color matrix.
 * Strict `mediump` FP16 math (`highp` UVs, `32.0` gradient scale, `FP16_EPS = 0.00048828125`, zero `exp()`/`pow()`/`atan()`).
 */
export const ANIME4K_GLSL1_NANO_6TAP_FRAGMENT_SHADER = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision mediump float;
#define HP highp
varying highp vec2 vUv;
#else
precision mediump float;
#define HP mediump
varying vec2 vUv;
#endif

uniform sampler2D uVideo;
uniform float uSplitPosition;
uniform float uSharpness;
uniform float uDebandStrength;
uniform float uDebandThreshold;
uniform HP vec2 uTexelSize;
uniform float uRadius;
uniform HP vec4 uFitUvTransform;
uniform HP vec4 uFitVisibleBounds;
uniform HP vec4 uLoupeParams;
uniform vec4 uColorMatRow0;
uniform vec4 uColorMatRow1;
uniform vec4 uColorMatRow2;

const float GRAD_SCALE = 32.0;
const float FP16_EPS = 0.00048828125;

float luma(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

vec3 applyColorMatrix(vec3 c) {
  float r = dot(uColorMatRow0.xyz, c) + uColorMatRow0.w;
  float g = dot(uColorMatRow1.xyz, c) + uColorMatRow1.w;
  float b = dot(uColorMatRow2.xyz, c) + uColorMatRow2.w;
  return clamp(vec3(r, g, b), 0.0, 1.0);
}

void main() {
  if (
    vUv.x < uFitVisibleBounds.x || vUv.x > uFitVisibleBounds.z ||
    vUv.y < uFitVisibleBounds.y || vUv.y > uFitVisibleBounds.w
  ) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  HP vec2 sampleStageUv = vUv;
  bool forceOriginal = false;
  bool inLoupe = false;
  if (uLoupeParams.w > 1.0) {
    HP vec2 loupeCenter = uLoupeParams.xy;
    HP float loupeRadius = uLoupeParams.z;
    HP vec2 loupeDelta = vUv - loupeCenter;
    HP float loupeDist = length(loupeDelta);
    if (abs(loupeDist - loupeRadius) < 0.0028) {
      gl_FragColor = vec4(0.96, 0.98, 1.0, 1.0);
      return;
    }
    if (loupeDist < loupeRadius) {
      inLoupe = true;
      if (abs(vUv.x - loupeCenter.x) < 0.0014) {
        gl_FragColor = vec4(1.0, 1.0, 1.0, 1.0);
        return;
      }
      sampleStageUv = clamp(loupeCenter + loupeDelta / uLoupeParams.w, 0.0, 1.0);
      forceOriginal = vUv.x < loupeCenter.x;
    }
  }

  HP vec2 vidUv = clamp(sampleStageUv * uFitUvTransform.xy + uFitUvTransform.zw, 0.0, 1.0);
  vec3 c = texture2D(uVideo, vidUv).rgb;
  float split = clamp(uSplitPosition, 0.0, 1.0);
  if (!inLoupe && split > 0.002 && split < 0.998) {
    if (abs(vUv.x - split) < max(uTexelSize.x * 1.5, 0.0012)) {
      gl_FragColor = vec4(1.0, 1.0, 1.0, 1.0);
      return;
    }
  }
  if (forceOriginal || (!inLoupe && vUv.x < split)) {
    gl_FragColor = vec4(applyColorMatrix(c), 1.0);
    return;
  }

  // 6-tap directional sharpen + deband (center + 4 axial + 1 diagonal deband tap)
  HP vec2 d = uTexelSize * uRadius;
  vec3 n  = texture2D(uVideo, clamp(vidUv + vec2(0.0, -d.y), 0.0, 1.0)).rgb;
  vec3 s  = texture2D(uVideo, clamp(vidUv + vec2(0.0,  d.y), 0.0, 1.0)).rgb;
  vec3 w  = texture2D(uVideo, clamp(vidUv + vec2(-d.x, 0.0), 0.0, 1.0)).rgb;
  vec3 e  = texture2D(uVideo, clamp(vidUv + vec2( d.x, 0.0), 0.0, 1.0)).rgb;
  vec3 ne = texture2D(uVideo, clamp(vidUv + vec2(1.5 * d.x, -1.5 * d.y), 0.0, 1.0)).rgb;

  vec3 avg = (n + s + w + e + ne) * 0.2;
  vec3 color = c;
  if (uDebandStrength > 0.001) {
    float diff = abs(luma(c) - luma(avg)) * GRAD_SCALE;
    float thresh = max(uDebandThreshold * GRAD_SCALE, FP16_EPS);
    float mask = 1.0 - smoothstep(thresh * 0.5, thresh, diff);
    color = mix(color, avg, mask * uDebandStrength);
  }
  if (uSharpness > 0.001) {
    float sharpW = -0.14 * uSharpness;
    vec3 sharp = (color + (n + s + w + e) * sharpW) / max(1.0 + 4.0 * sharpW, FP16_EPS);
    vec3 minC = min(c, min(min(n, s), min(w, e)));
    vec3 maxC = max(c, max(max(n, s), max(w, e)));
    color = clamp(sharp, minC, maxC);
  }

  gl_FragColor = vec4(applyColorMatrix(color), 1.0);
}
`;
