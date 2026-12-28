// ─────────────────────────────────────────────────────────────
//  Zankai HyperRes-2× 4-Tier Real-Time Super-Resolution Engine
//
//  Tier 1 (WebGPU):  `importExternalTexture` + 16×16 workgroup SRAM compute
//                    (smooth-tile gate, 1,284-param 4-layer Micro-CNN, SSim BP,
//                    Hessian-Valley + comb guard, UASE-AR, ASJBU, Golden-Angle
//                    deband, W3C 3×4 affine color matrix) with validation error
//                    scopes and async compute pipeline compilation.
//  Tier 2 (WebGL2):  Zero-realloc `texStorage2D`/`texSubImage2D` + 2-MRT Biased
//                    `RGBA8` (128/255 bias) + 48-byte `std140` UBO +
//                    `KHR_parallel_shader_compile` + `invalidateFramebuffer`.
//  Tier 3 (WebGL1):  Chrome 64+ `highp` UVs Catmull-Rom + Scalar RCAS + deband
//                    + W3C 3×4 affine color matrix.
//  Tier 4 (CSS):     Pure CSS color/contrast fallback (zero SVG <feConvolveMatrix>).
//
//  Pure module (zero React dependency, zero import of graphicsTier.ts).
//  Extensible for Part 2 (`ZenkaiGpuHub` shared device injection).
// ─────────────────────────────────────────────────────────────

import {
  ANIME4K_GLSL1_FAST_12TAP_FRAGMENT_SHADER,
  ANIME4K_GLSL1_FRAGMENT_SHADER,
  ANIME4K_GLSL1_NANO_6TAP_FRAGMENT_SHADER,
  ANIME4K_GLSL1_VERTEX_SHADER,
  ANIME4K_GLSL_FRAGMENT_SHADER,
  ANIME4K_GLSL_PEAK_MRT_PASS1_FRAGMENT_SHADER,
  ANIME4K_GLSL_PEAK_MRT_PASS2_FRAGMENT_SHADER,
  ANIME4K_GLSL_VERTEX_SHADER,
  ANIME4K_WGSL_PRESENT_SHADER,
  ANIME4K_WGSL_SHADER,
  HYPERRES_UNIFORM_BYTES,
  HYPERRES_UNIFORM_FLOATS,
  buildCssColorFallbackFilter,
  buildWgslComputeShader,
  clampLoupeConfig,
  clampSplitPosition,
  computeDrsTargetDimensions,
  computeFitModeUvTransform,
  computeW3cColorMatrix3x4,
  DEFAULT_ANIME4K_PRESET,
  DEFAULT_HYPERRES_LOUPE,
  getAnime4KShaderParams,
  isAnime4KPreset,
  packHyperResUniforms,
  packWeightsToVec4F16,
  parseVideoFilterCss,
  selectFastTierShaderProfile,
  selectScaleRegime,
  type Anime4KBackend,
  type Anime4KFitMode,
  type Anime4KPreset,
  type Anime4KVideoFilterUniforms,
  type DrsInput,
  type DrsResult,
  type FastTierShaderProfileId,
  type HyperResLoupeConfig,
  type HyperResScaleRegime,
} from "./anime4kShaders.js";
import {
  QP_SCENE_CUT_LUMA_THRESH,
  computeWebGL2QpUniforms,
  createQpConditioner,
} from "./qpEstimator.js";
import {
  Z4KW_REPVGG_16CH_PARAMS,
  Z4KW_REPVGG_8CH_PARAMS,
  canLoadDesktopWeights,
  getCachedHyperResWeights,
  loadHyperResWeights,
  type DesktopWeightGateEnv,
  type HyperResWeightProfile,
} from "./hyperResWeights.js";
import type {
  ZenkaiGpuHub,
  ZenkaiGpuVideoLike,
  ZenkaiSharedGlLike,
} from "./zenkaiGpuHub.js";

export type {
  Anime4KBackend,
  Anime4KFitMode,
  Anime4KPreset,
  Anime4KShaderParams,
  Anime4KPresetMeta,
  Anime4KVideoFilterUniforms,
  BresenhamCadence,
  DrsDeviceTier,
  DrsInput,
  DrsResult,
  FastTierShaderProfile,
  FastTierShaderProfileId,
  FitModeUvTransform,
  HyperResIntentPreset,
  HyperResLoupeConfig,
  HyperResScaleRegime,
  HyperResTelemetryInput,
  LegacyAnime4KPreset,
  ScaleRoutingDecision,
} from "./anime4kShaders.js";
export {
  ANIME4K_PRESETS,
  ANIME4K_PRESET_CONFIGS,
  ANIME4K_WGSL_SHADER,
  ANIME4K_WGSL_PRESENT_SHADER,
  ANIME4K_WGSL_COMPUTE_SHADER,
  ANIME4K_WGSL_COMPUTE_16CH_SHADER,
  ANIME4K_WGSL_COMPUTE_EXTERNAL_SHADER,
  ANIME4K_WGSL_COMPUTE_F16_SHADER,
  ANIME4K_WGSL_COMPUTE_SUBGROUPS_SHADER,
  ANIME4K_WGSL_COMPUTE_F16_SUBGROUPS_SHADER,
  ANIME4K_WGSL_COMPUTE_DIRECT_SWAPCHAIN_SHADER,
  buildWgslComputeShader,
  ANIME4K_GLSL_VERTEX_SHADER,
  ANIME4K_GLSL_MRT_FRAGMENT_SHADER,
  ANIME4K_GLSL_PEAK_MRT_PASS1_FRAGMENT_SHADER,
  ANIME4K_GLSL_PEAK_MRT_PASS2_FRAGMENT_SHADER,
  ANIME4K_GLSL_FRAGMENT_SHADER,
  ANIME4K_GLSL_LITE_V2_TILEGATE_FRAGMENT_SHADER,
  ANIME4K_GLSL_LITE_V2_RESIDUAL_FRAGMENT_SHADER,
  ANIME4K_GLSL_LITE_V2_COMPOSITE_FRAGMENT_SHADER,
  ANIME4K_GLSL1_VERTEX_SHADER,
  ANIME4K_GLSL1_FRAGMENT_SHADER,
  ANIME4K_GLSL1_FAST_12TAP_FRAGMENT_SHADER,
  ANIME4K_GLSL1_NANO_6TAP_FRAGMENT_SHADER,
  FRONTIER_CNN_PARAMS,
  FRONTIER_WORKGROUP_SRAM_BYTES,
  FRONTIER_16CH_WORKGROUP_SRAM_BYTES,
  REPVGG_8CH_PARAMS,
  REPVGG_16CH_PARAMS,
  HYPERRES_UNIFORM_BYTES,
  HYPERRES_UNIFORM_FLOATS,
  PEAK_MRT_BIASED_ZERO,
  PEAK_MRT_RESIDUAL_RANGE,
  packHyperResUniforms,
  packWeightsToVec4F16,
  float32ToHalfBits,
  encodePeakMrtResidualU8,
  decodePeakMrtResidualU8,
  evaluateVectorSdfV3,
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
} from "./anime4kShaders.js";

/** Plain typed graphics tier hint — decouples from graphicsTier.ts. */
export type Anime4KGraphicsTierHint = "full" | "balanced" | "lite";

export interface Anime4KGpuInfo {
  tier?: Anime4KGraphicsTierHint;
  hasWebGPU?: boolean;
  hasWebGL2?: boolean;
  hasWebGL1?: boolean;
  isMobile?: boolean;
  isAndroidWebView?: boolean;
  deviceMemoryGb?: number;
  cores?: number;
  reducedMotion?: boolean;
  adapterName?: string;
  isSoftwareRenderer?: boolean;
}

export interface Anime4KCapabilities {
  webgpu: boolean;
  webgl2: boolean;
  webgl1: boolean;
  preferredBackend: Anime4KBackend;
  recommendedPreset: Anime4KPreset;
  isSoftwareRenderer: boolean;
  rendererName: string;
  reason: string;
}

export interface Anime4KEngineState {
  backend: Anime4KBackend;
  preset: Anime4KPreset;
  /** Clamped live split-screen divider position (0 = full enhanced, 1 = full original). */
  splitPosition: number;
  fitMode: Anime4KFitMode;
  mounted: boolean;
  active: boolean;
  /** True only after at least one GPU frame has rendered cleanly (prevents black-frame CORS flash). */
  firstFrameVerified: boolean;
  tainted: boolean;
  contextLost: boolean;
  /** True when DRS auto-bypassed GPU upscaling because stage is `< 0.12 Mpx`. */
  drsBypassed: boolean;
  width: number;
  height: number;
  srcWidth?: number;
  srcHeight?: number;
  lastFrameTimeMs?: number;
  /** Real async GPU execution time in ms (from WebGPU `timestamp-query` when available). */
  lastGpuTimeMs?: number;
  /** Active RepVGG+SPAN hidden channel width (`8` or `16`) on WebGPU compute. */
  cnnChannels?: 8 | 16;
  loupe?: HyperResLoupeConfig;
  scaleFactor: number;
  scaleRegime: HyperResScaleRegime;
  weightsLoaded: boolean;
  computeActive: boolean;
  /** Number of actual WebGPU `beginComputePass()` dispatches executed. */
  computeDispatches?: number;
  /** Detected/active WebGPU Tier 2 features (`shader-f16`, `subgroups`, zero-copy external compute). */
  webgpuFeatures?: {
    f16: boolean;
    subgroups: boolean;
    externalTextureCompute: boolean;
  };
  /** True when WebGPU device supports `bgra8unorm-storage` for 1-pass direct swapchain output. */
  bgra8unormStorageSupported?: boolean;
  /** True when the last WebGPU frame used 1-pass direct swapchain output (skipping `presentPipeline`). */
  directSwapchainActive?: boolean;
  /** Count of 1-pass direct swapchain compute dispatches. */
  directSwapchainDispatches?: number;
  /** Count of ping-pong `dstTexA/B` swaps executed (0 copy bytes/frame). */
  pingPongSwaps?: number;
  /** Latest Halftone-Immune Mod-8 QP estimator severity in [0, 1]. */
  qpSeverity?: number;
  /** Latest estimated H.264 QP (16..42). */
  qpEstimate?: number;
  /** True ONLY when the desktop-only 85K Restore+2× CNN is active on desktop WebGPU. */
  desktopCnnActive?: boolean;
  /** Number of 2-pass WebGL2 Peak MRT (`Lite v2`) frames dispatched. */
  liteV2PassesDispatched?: number;
  /** Number of 6-tap `Nano` interactive-yield frames dispatched. */
  nanoYieldDraws?: number;
  /** Active Wave 2 fast/low-end shader profile ID when running a low-end or yielded path. */
  activeFastProfile?: FastTierShaderProfileId;
  /** Active Calib-3 quality tier (`"hyperres-2x" | "easu" | "fast"`) when Auto AI is active. */
  calibQualityTier?: "hyperres-2x" | "easu" | "fast" | null;
  /** True when interactive scrub/drawer yield temporarily stepped down to Nano 6-tap. */
  interactiveYield?: boolean;
  /** True when WebGPU TELA temporal history is valid; false immediately after seek/rebind/resize/scene-cut. */
  telaHistoryValid?: boolean;
  /** Monotonic count of TELA temporal history hard resets (seek/rebind/resize/preset). */
  telaResetCount?: number;
  framesRendered: number;
  /** Count of immutable texture allocations (`texStorage2D` / initial `texImage2D`). */
  textureAllocations: number;
  /** Forwarded CSS filter string (Flash Guard / Cinema profile) applied in shader or CSS tier. */
  videoFilter: string | null;
  /** Effective Tier 4 pure CSS color/contrast filter string when `backend === "css"` (or CORS fallback). */
  cssFilter: string | null;
  lastError: string | null;
}

export interface Anime4KVideoSource {
  readonly videoWidth: number;
  readonly videoHeight: number;
  readonly readyState: number;
  readonly paused?: boolean;
  readonly currentTime?: number;
}

// ── Minimal structural WebGPU / WebGL2 / WebGL1 interfaces (no @types/webgpu required) ──

export interface Anime4KWebGPUBufferLike {
  mapAsync?: (mode: number) => Promise<void>;
  getMappedRange?: () => ArrayBuffer;
  unmap?: () => void;
  destroy?: () => void;
}

export interface Anime4KWebGPUQuerySetLike {
  destroy?: () => void;
}

export interface Anime4KWebGPUTextureLike {
  createView: () => unknown;
  destroy?: () => void;
}

export interface Anime4KWebGPUQueueLike {
  writeBuffer: (buffer: Anime4KWebGPUBufferLike, bufferOffset: number, data: ArrayBufferView) => void;
  copyExternalImageToTexture?: (
    source: { source: Anime4KVideoSource },
    destination: { texture: Anime4KWebGPUTextureLike },
    copySize: readonly [number, number] | { width: number; height: number }
  ) => void;
  submit: (commandBuffers: readonly unknown[]) => void;
}

export interface Anime4KWebGPURenderPassLike {
  setPipeline: (pipeline: unknown) => void;
  setBindGroup: (index: number, bindGroup: unknown) => void;
  draw: (vertexCount: number, instanceCount?: number, firstVertex?: number, firstInstance?: number) => void;
  end: () => void;
}

export interface Anime4KWebGPUComputePassLike {
  setPipeline: (pipeline: unknown) => void;
  setBindGroup: (index: number, bindGroup: unknown) => void;
  dispatchWorkgroups: (x: number, y?: number, z?: number) => void;
  end: () => void;
}

export interface Anime4KWebGPUCommandEncoderLike {
  beginRenderPass: (descriptor: unknown) => Anime4KWebGPURenderPassLike;
  beginComputePass?: (descriptor?: unknown) => Anime4KWebGPUComputePassLike;
  copyTextureToTexture?: (
    source: { texture: Anime4KWebGPUTextureLike },
    destination: { texture: Anime4KWebGPUTextureLike },
    copySize: readonly [number, number] | readonly [number, number, number] | { width: number; height: number }
  ) => void;
  resolveQuerySet?: (
    querySet: Anime4KWebGPUQuerySetLike,
    firstQuery: number,
    queryCount: number,
    destination: Anime4KWebGPUBufferLike,
    destinationOffset: number
  ) => void;
  copyBufferToBuffer?: (
    source: Anime4KWebGPUBufferLike,
    sourceOffset: number,
    destination: Anime4KWebGPUBufferLike,
    destinationOffset: number,
    size: number
  ) => void;
  copyBufferToTexture?: (
    source: { buffer: Anime4KWebGPUBufferLike; bytesPerRow: number; rowsPerImage?: number },
    destination: { texture: Anime4KWebGPUTextureLike },
    copySize: readonly [number, number] | readonly [number, number, number] | { width: number; height: number }
  ) => void;
  finish: () => unknown;
}

export interface Anime4KWebGPUPipelineLike {
  getBindGroupLayout: (index: number) => unknown;
}

export interface Anime4KWebGPUDeviceLike {
  queue: Anime4KWebGPUQueueLike;
  features?: { has: (feature: string) => boolean };
  limits?: { maxTextureDimension2D?: number };
  createShaderModule: (descriptor: { code: string }) => unknown;
  createRenderPipeline: (descriptor: unknown) => Anime4KWebGPUPipelineLike;
  createComputePipelineAsync?: (descriptor: unknown) => Promise<Anime4KWebGPUPipelineLike>;
  createBuffer: (descriptor: { size: number; usage: number }) => Anime4KWebGPUBufferLike;
  createQuerySet?: (descriptor: { type: "timestamp" | "occlusion"; count: number }) => Anime4KWebGPUQuerySetLike;
  createTexture?: (descriptor: {
    size: readonly [number, number] | readonly [number, number, number] | { width: number; height: number };
    format: string;
    usage: number;
  }) => Anime4KWebGPUTextureLike;
  createSampler: (descriptor?: unknown) => unknown;
  createBindGroup: (descriptor: unknown) => unknown;
  createCommandEncoder: () => Anime4KWebGPUCommandEncoderLike;
  importExternalTexture: (descriptor: { source: Anime4KVideoSource }) => unknown;
  pushErrorScope?: (filter: "validation" | "out-of-memory" | "internal") => void;
  popErrorScope?: () => Promise<{ message?: string } | null>;
  destroy?: () => void;
  lost?: Promise<{ reason?: string; message?: string }>;
}

export interface Anime4KWebGPUAdapterLike {
  features?: { has: (feature: string) => boolean };
  info?: { description?: string; vendor?: string; architecture?: string; device?: string };
  isFallbackAdapter?: boolean;
  requestDevice: (descriptor?: { requiredFeatures?: string[] }) => Promise<Anime4KWebGPUDeviceLike | null>;
}

export interface Anime4KWebGPUNavigatorGpuLike {
  requestAdapter: (options?: { powerPreference?: "high-performance" | "low-power" }) => Promise<Anime4KWebGPUAdapterLike | null>;
  getPreferredCanvasFormat?: () => string;
}

export interface Anime4KWebGPUCanvasContextLike {
  configure: (config: { device: Anime4KWebGPUDeviceLike; format: string; alphaMode?: string; usage?: number }) => void;
  getCurrentTexture: () => { createView: () => unknown };
  unconfigure?: () => void;
}

export interface Anime4KWebGL2ContextLike {
  readonly VERTEX_SHADER: number;
  readonly FRAGMENT_SHADER: number;
  readonly COMPILE_STATUS: number;
  readonly LINK_STATUS: number;
  readonly TEXTURE_2D: number;
  readonly TEXTURE0: number;
  readonly TEXTURE_MIN_FILTER: number;
  readonly TEXTURE_MAG_FILTER: number;
  readonly TEXTURE_WRAP_S: number;
  readonly TEXTURE_WRAP_T: number;
  readonly LINEAR: number;
  readonly NEAREST?: number;
  readonly CLAMP_TO_EDGE: number;
  readonly TEXTURE1?: number;
  readonly TEXTURE2?: number;
  readonly RGBA: number;
  readonly RGBA8?: number;
  readonly UNSIGNED_BYTE: number;
  readonly TRIANGLES: number;
  readonly TRIANGLE_STRIP?: number;
  readonly ARRAY_BUFFER?: number;
  readonly UNIFORM_BUFFER?: number;
  readonly STATIC_DRAW?: number;
  readonly DYNAMIC_DRAW?: number;
  readonly FLOAT?: number;
  readonly FRAMEBUFFER?: number;
  readonly FRAMEBUFFER_COMPLETE?: number;
  readonly COLOR_ATTACHMENT0?: number;
  readonly COLOR_ATTACHMENT1?: number;
  readonly UNPACK_FLIP_Y_WEBGL?: number;
  readonly NO_ERROR?: number;
  createShader: (type: number) => unknown;
  shaderSource: (shader: unknown, source: string) => void;
  compileShader: (shader: unknown) => void;
  getShaderParameter: (shader: unknown, pname: number) => unknown;
  getShaderInfoLog?: (shader: unknown) => string | null;
  deleteShader: (shader: unknown) => void;
  createProgram: () => unknown;
  attachShader: (program: unknown, shader: unknown) => void;
  linkProgram: (program: unknown) => void;
  getProgramParameter: (program: unknown, pname: number) => unknown;
  getProgramInfoLog?: (program: unknown) => string | null;
  deleteProgram: (program: unknown) => void;
  useProgram: (program: unknown) => void;
  getUniformLocation: (program: unknown, name: string) => unknown;
  getUniformBlockIndex?: (program: unknown, name: string) => number;
  uniformBlockBinding?: (program: unknown, index: number, bindingPoint: number) => void;
  bindBufferBase?: (target: number, index: number, buffer: unknown) => void;
  bufferSubData?: (target: number, offset: number, data: ArrayBufferView) => void;
  getAttribLocation?: (program: unknown, name: string) => number;
  enableVertexAttribArray?: (index: number) => void;
  vertexAttribPointer?: (
    index: number,
    size: number,
    type: number,
    normalized: boolean,
    stride: number,
    offset: number
  ) => void;
  createBuffer?: () => unknown;
  bindBuffer?: (target: number, buffer: unknown) => void;
  bufferData?: (target: number, data: ArrayBufferView | number, usage: number) => void;
  deleteBuffer?: (buffer: unknown) => void;
  uniform1i: (location: unknown, x: number) => void;
  uniform1f: (location: unknown, x: number) => void;
  uniform2f: (location: unknown, x: number, y: number) => void;
  uniform4f?: (location: unknown, x: number, y: number, z: number, w: number) => void;
  createTexture: () => unknown;
  activeTexture: (texture: number) => void;
  bindTexture: (target: number, texture: unknown) => void;
  texParameteri: (target: number, pname: number, param: number) => void;
  texStorage2D?: (
    target: number,
    levels: number,
    internalformat: number,
    width: number,
    height: number
  ) => void;
  texSubImage2D?: (
    target: number,
    level: number,
    xoffset: number,
    yoffset: number,
    format: number,
    type: number,
    source: Anime4KVideoSource
  ) => void;
  texImage2D: (
    target: number,
    level: number,
    internalformat: number,
    format: number,
    type: number,
    source: Anime4KVideoSource
  ) => void;
  deleteTexture: (texture: unknown) => void;
  pixelStorei?: (pname: number, param: number) => void;
  getError?: () => number;
  createFramebuffer?: () => unknown;
  bindFramebuffer?: (target: number, framebuffer: unknown | null) => void;
  checkFramebufferStatus?: (target: number) => number;
  framebufferTexture2D?: (
    target: number,
    attachment: number,
    textarget: number,
    texture: unknown,
    level: number
  ) => void;
  drawBuffers?: (buffers: number[]) => void;
  invalidateFramebuffer?: (target: number, attachments: number[]) => void;
  deleteFramebuffer?: (framebuffer: unknown) => void;
  viewport: (x: number, y: number, width: number, height: number) => void;
  drawArrays: (mode: number, first: number, count: number) => void;
  isContextLost?: () => boolean;
  getExtension?: (name: string) => unknown;
  getParameter?: (pname: number) => unknown;
}

export interface Anime4KCanvasLike {
  width: number;
  height: number;
  getContext: (contextId: string, options?: Record<string, unknown>) => unknown;
  addEventListener?: (type: string, listener: (event: Event) => void) => void;
  removeEventListener?: (type: string, listener: (event: Event) => void) => void;
}

export interface Anime4KEngineOptions {
  initialPreset?: Anime4KPreset;
  initialSplitPosition?: number;
  initialFitMode?: Anime4KFitMode;
  initialVideoFilter?: string | null;
  /** Optional explicit backend preference (primarily for testing or user override). */
  preferredBackend?: Anime4KBackend;
  /** Enable Tier 4 pure CSS color/contrast fallback when GPU is unavailable or CORS-tainted. */
  allowCssFallback?: boolean;
  /** Optional injected `navigator.gpu` for deterministic tests or shared `ZenkaiGpuHub`. */
  gpu?: Anime4KWebGPUNavigatorGpuLike | null;
  /** Optional shared `ZenkaiGpuHub` for single-context & video texture upload deduplication. */
  gpuHub?: ZenkaiGpuHub | null;
  /** Optional modular fast/low-end shader profile ID (e.g. `"hyperres-2x-lite-v2"` or `"hyperres-2x-nano"`). */
  fastTierProfile?: FastTierShaderProfileId;
  /** Optional Calib-3 quality tier (`"hyperres-2x" | "easu" | "fast"`) for Auto AI gating. */
  calibQualityTier?: "hyperres-2x" | "easu" | "fast" | null;
  /** Optional desktop-only 85K CNN gate override (strictly desktop WebGPU only). */
  desktopGate?: Partial<DesktopWeightGateEnv>;
  /** Timeout (ms) to wait for `webglcontextrestored` before escalating to fallback. Default: 5000. */
  contextRecoveryTimeoutMs?: number;
  /** Optional fetch override for lazy `.z4kw.bin` Micro-CNN weights. */
  weightsFetch?: typeof fetch;
  /** Optional real GPU/rAF frame timing callback feeding the Dual-Loop PID governor. */
  onFrameTiming?: (timing: {
    gpuTimeMs: number;
    cpuTimeMs: number;
    source: "timestamp-query" | "raf-estimate";
  }) => void;
  onStateChange?: (state: Readonly<Anime4KEngineState>) => void;
  onTainted?: (errorMessage: string) => void;
  onContextLost?: (reason: string) => void;
  /** Fired only if `webglcontextrestored` fails or times out and requires fallback/remount. */
  onContextRecoveryFailed?: (reason: string) => void;
}

export interface Anime4KEngine {
  mount: (video: Anime4KVideoSource, canvas: Anime4KCanvasLike) => Promise<Anime4KBackend>;
  attach: (video: Anime4KVideoSource, canvas: Anime4KCanvasLike) => Promise<Anime4KBackend>;
  /** Gapless binge swap: rebinds video source without tearing down GPU context or pipelines. */
  rebindVideo: (nextVideo: Anime4KVideoSource) => boolean;
  renderFrame: (videoOverride?: Anime4KVideoSource) => boolean;
  /**
   * Synchronously renders the current frame and snapshots it into a 2D canvas so
   * screenshots are never solid black despite `preserveDrawingBuffer: false`.
   */
  captureFrame: (videoOverride?: Anime4KVideoSource) => HTMLCanvasElement | null;
  setPreset: (preset: Anime4KPreset) => void;
  setSplitPosition: (position: number) => void;
  setFitMode: (fitMode: Anime4KFitMode) => void;
  setLoupe?: (loupe: Partial<HyperResLoupeConfig>) => void;
  /** Dynamically updates the active fast/low-end shader profile (e.g. from Calib-3 or 5-step thermal ladder). */
  setFastTierProfile: (profile: FastTierShaderProfileId | undefined) => void;
  /** Dynamically updates the Calib-3 quality tier (`"hyperres-2x" | "easu" | "fast"`) for Auto AI. */
  setCalibQualityTier?: (tier: "hyperres-2x" | "easu" | "fast" | null | undefined) => void;
  /** Temporarily yields to `hyperres-2x-nano` during timeline scrub or drawer interaction. */
  setInteractiveYield: (active: boolean) => void;
  /** Hard-resets WebGPU TELA temporal history (`0.000` scene-cut / seek / rebind / resize ghosting). */
  resetTemporalHistory: () => void;
  setVideoFilter: (filterCss: string | null | undefined) => void;
  resize: (width: number, height: number) => void;
  /** Applies 16px-aligned DRS with tier pixel cap and `< 0.12 Mpx` auto-bypass. */
  resizeToStage: (stageWidth: number, stageHeight: number, opts?: Partial<DrsInput>) => DrsResult;
  getState: () => Readonly<Anime4KEngineState>;
  dispose: () => void;
}

const MAX_DIMENSION = 4096;
const SOFTWARE_RENDERER_RE = /swiftshader|llvmpipe|softpipe|software|basic render driver|warp/i;

// WebGPU GPUBufferUsage & GPUTextureUsage constants (spec values; Chrome 64 safe)
const GPU_BUFFER_USAGE_MAP_READ = 0x0001;
const GPU_BUFFER_USAGE_COPY_SRC = 0x0004;
const GPU_BUFFER_USAGE_COPY_DST = 0x0008;
const GPU_BUFFER_USAGE_UNIFORM = 0x0040;
const GPU_BUFFER_USAGE_STORAGE = 0x0080;
const GPU_BUFFER_USAGE_QUERY_RESOLVE = 0x0200;
const GPU_MAP_MODE_READ = 0x0001;
const GPU_TEX_USAGE_COPY_DST = 0x02;
const GPU_TEX_USAGE_TEXTURE_BINDING = 0x04;
const GPU_TEX_USAGE_STORAGE_BINDING = 0x08;
const GPU_TEX_USAGE_RENDER_ATTACHMENT = 0x10;
// WebGL2 constants
const GL_RGBA8 = 0x8058;
const GL_UNIFORM_BUFFER = 0x8a11;
const GL_DYNAMIC_DRAW = 0x88e8;
const GL_FRAMEBUFFER = 0x8d40;
const GL_INVALID_INDEX = 0xffffffff;

function clampDimension(value: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.max(1, Math.min(MAX_DIMENSION, Math.round(value)));
}

function isSecurityOrTaintError(error: unknown): boolean {
  if (!error) return false;
  const errObj = error as { name?: unknown; code?: unknown; message?: unknown };
  if (errObj.name === "SecurityError" || errObj.code === 18) return true;
  const msg = typeof errObj.message === "string" ? errObj.message : String(error);
  return /securityerror|tainted|cross-origin|origin-clean/i.test(msg);
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error ?? "Unknown GPU error");
}

/**
 * Capability-aware preset recommendation helper.
 * Accepts plain typed GPU/tier hints so callers can pass device info
 * without coupling this engine to `graphicsTier.ts`.
 */
export function recommendAnime4KPreset(info: Anime4KGpuInfo): Anime4KPreset {
  const hasWebGPU = Boolean(info.hasWebGPU);
  const hasWebGL2 = Boolean(info.hasWebGL2);
  const hasWebGL1 = Boolean(info.hasWebGL1);

  if (!hasWebGPU && !hasWebGL2 && !hasWebGL1) return "off";
  if (info.isSoftwareRenderer) return "off";
  if (info.adapterName && SOFTWARE_RENDERER_RE.test(info.adapterName)) return "off";
  if (info.tier === "lite") return "off";
  if (typeof info.deviceMemoryGb === "number" && Number.isFinite(info.deviceMemoryGb) && info.deviceMemoryGb <= 2) {
    return "off";
  }
  if (typeof info.cores === "number" && Number.isFinite(info.cores) && info.cores <= 2) {
    return "off";
  }

  const isConstrainedMobile =
    Boolean(info.isMobile || info.isAndroidWebView) || info.tier === "balanced";

  if (isConstrainedMobile) {
    if (hasWebGPU) {
      if (typeof info.deviceMemoryGb === "number" && info.deviceMemoryGb <= 4) {
        return "fast";
      }
      return "balanced";
    }
    return "fast";
  }

  if (hasWebGPU) {
    if (typeof info.deviceMemoryGb === "number" && info.deviceMemoryGb < 8) {
      return "balanced";
    }
    return "hq";
  }

  if (hasWebGL2) return "balanced";
  return "fast";
}

export interface DetectCapabilitiesEnv {
  gpu?: Anime4KWebGPUNavigatorGpuLike | null;
  createProbeCanvas?: () => Anime4KCanvasLike | null;
  tierHint?: Anime4KGpuInfo;
}

/**
 * Strict Chrome 64+ WebView-safe feature detection for WebGPU, WebGL2, and WebGL1.
 * Never throws, even in SSR/Node or restricted Android WebView sandboxes.
 */
export function detectAnime4KCapabilities(env?: DetectCapabilitiesEnv): Anime4KCapabilities {
  let hasWebGPU = false;
  let hasWebGL2 = false;
  let hasWebGL1 = false;
  let isSoftwareRenderer = false;
  let rendererName = "";

  try {
    const navGpu =
      env && env.gpu !== undefined
        ? env.gpu
        : typeof navigator !== "undefined"
          ? ((navigator as unknown as { gpu?: Anime4KWebGPUNavigatorGpuLike }).gpu ?? null)
          : null;
    hasWebGPU = Boolean(navGpu && typeof navGpu.requestAdapter === "function");
  } catch {
    hasWebGPU = false;
  }

  const probeGl = (contextId: "webgl2" | "webgl"): boolean => {
    try {
      let canvas: Anime4KCanvasLike | null = null;
      if (env && typeof env.createProbeCanvas === "function") {
        canvas = env.createProbeCanvas();
      } else if (typeof document !== "undefined" && typeof document.createElement === "function") {
        canvas = document.createElement("canvas") as unknown as Anime4KCanvasLike;
      }
      if (!canvas || typeof canvas.getContext !== "function") return false;

      const gl = canvas.getContext(contextId, {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
      }) as Anime4KWebGL2ContextLike | null;

      let ok = false;
      if (gl && typeof gl.createProgram === "function") {
        ok = true;
        if (!rendererName) {
          try {
            const debugExt =
              typeof gl.getExtension === "function"
                ? (gl.getExtension("WEBGL_debug_renderer_info") as {
                    UNMASKED_RENDERER_WEBGL?: number;
                  } | null)
                : null;
            if (debugExt && typeof debugExt.UNMASKED_RENDERER_WEBGL === "number" && typeof gl.getParameter === "function") {
              const raw = gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL);
              if (typeof raw === "string") {
                rendererName = raw;
                isSoftwareRenderer = SOFTWARE_RENDERER_RE.test(raw);
              }
            }
          } catch {
            // Ignore debug renderer query errors on privacy-hardened browsers.
          }
        }
        try {
          const loseExt =
            typeof gl.getExtension === "function"
              ? (gl.getExtension("WEBGL_lose_context") as { loseContext?: () => void } | null)
              : null;
          loseExt?.loseContext?.();
        } catch {
          // Ignore context loss helper errors on probe canvases.
        }
      }
      canvas.width = 0;
      canvas.height = 0;
      return ok;
    } catch {
      return false;
    }
  };

  hasWebGL2 = probeGl("webgl2");
  if (!hasWebGL2) {
    hasWebGL1 = probeGl("webgl");
  } else {
    hasWebGL1 = true;
  }

  const preferredBackend: Anime4KBackend = hasWebGPU
    ? "webgpu"
    : hasWebGL2
      ? "webgl2"
      : hasWebGL1
        ? "webgl1"
        : "noop";

  const recommendedPreset = recommendAnime4KPreset({
    ...(env?.tierHint ?? {}),
    hasWebGPU,
    hasWebGL2,
    hasWebGL1,
    isSoftwareRenderer: Boolean(env?.tierHint?.isSoftwareRenderer || isSoftwareRenderer),
    adapterName: env?.tierHint?.adapterName || rendererName,
  });

  let reason = "Tier 1 WebGPU HyperRes-2× compute + external texture super-resolution available";
  if (preferredBackend === "webgl2") {
    reason = "Tier 2 WebGL2 2-MRT Biased RGBA8 + UBO HyperRes-2× available";
  } else if (preferredBackend === "webgl1") {
    reason = "Tier 3 WebGL1 Chrome 64+ Catmull-Rom + Scalar RCAS available";
  } else if (preferredBackend === "noop") {
    reason = "WebGPU and WebGL unavailable; pure CSS color/contrast or native fallback active";
  }
  if (isSoftwareRenderer) {
    reason = "Software renderer detected; super-resolution defaults to off";
  }

  return {
    webgpu: hasWebGPU,
    webgl2: hasWebGL2,
    webgl1: hasWebGL1,
    preferredBackend,
    recommendedPreset,
    isSoftwareRenderer,
    rendererName,
    reason,
  };
}

function getNavigatorGpu(override?: Anime4KWebGPUNavigatorGpuLike | null): Anime4KWebGPUNavigatorGpuLike | null {
  if (override !== undefined) return override;
  if (typeof navigator === "undefined") return null;
  const nav = navigator as unknown as { gpu?: Anime4KWebGPUNavigatorGpuLike };
  return nav.gpu && typeof nav.gpu.requestAdapter === "function" ? nav.gpu : null;
}

interface WebGPUResources {
  device: Anime4KWebGPUDeviceLike;
  context: Anime4KWebGPUCanvasContextLike;
  pipeline: Anime4KWebGPUPipelineLike;
  computePipeline: Anime4KWebGPUPipelineLike | null;
  computeBindGroupLayout0: unknown | null;
  computeBindGroupLayout1: unknown | null;
  directComputePipeline: Anime4KWebGPUPipelineLike | null;
  directBindGroupLayout0: unknown | null;
  directBindGroupLayout1: unknown | null;
  presentPipeline: Anime4KWebGPUPipelineLike | null;
  presentBindGroupLayout: unknown | null;
  computeUsesExternalTexture: boolean;
  bgra8unormStorage: boolean;
  format: string;
  directSwapchainVerified: boolean;
  // Ping-pong 2× HR textures (dstTexA/B) — 0 copy bytes/frame
  dstTexA: Anime4KWebGPUTextureLike | null;
  dstTexB: Anime4KWebGPUTextureLike | null;
  dstTexAView: unknown | null;
  dstTexBView: unknown | null;
  // Hybrid RH-TSR: 1/2× LR rgba16float ping-pong latentA/B
  latentA: Anime4KWebGPUTextureLike | null;
  latentB: Anime4KWebGPUTextureLike | null;
  // Hybrid RH-TSR: 1× LR r8unorm prevLumaTex + packed u32 DMA staging buffer
  prevLumaTex: Anime4KWebGPUTextureLike | null;
  prevLumaOutBuffer: Anime4KWebGPUBufferLike | null;
  lumaStrideBytes: number;
  srcTex: Anime4KWebGPUTextureLike | null;
  srcTexView: unknown | null;
  // Cached @group(0) static bind groups for parity 0 and parity 1 (rebuilt only on resize/weight reload)
  staticBindGroups: [unknown | null, unknown | null];
  directStaticBindGroups: [unknown | null, unknown | null];
  pingPongParity: 0 | 1;
  computeSrcW: number;
  computeSrcH: number;
  hasPresentedComputeFrame: boolean;
  lastPresentedVideoTime: number;
  lastPresentedParity: 0 | 1;
  channelSwitchToken: number;
  webgpuFeatures: {
    f16: boolean;
    subgroups: boolean;
    externalTextureCompute: boolean;
  };
  cnnChannels: 8 | 16;
  desktopRestoreEligible: boolean;
  uniformBuffer: Anime4KWebGPUBufferLike;
  colorMatrixBuffer: Anime4KWebGPUBufferLike;
  fitTransformBuffer: Anime4KWebGPUBufferLike;
  weightBuffer: Anime4KWebGPUBufferLike | null;
  // Optional non-blocking WebGPU timestamp-query ring (2 staging buffers)
  timestampQuerySet: Anime4KWebGPUQuerySetLike | null;
  timestampResolveBuffer: Anime4KWebGPUBufferLike | null;
  timestampReadBuffers: Array<{ buffer: Anime4KWebGPUBufferLike; pending: boolean }>;
  timestampSlot: number;
  sampler: unknown;
  bindGroupLayout: unknown;
}

interface WebGLUniformSet {
  uVideo: unknown;
  uEdgeGateTex?: unknown;
  uResidualTex?: unknown;
  uSplitPosition?: unknown;
  uSharpness?: unknown;
  uRestoreStrength?: unknown;
  uDebandStrength?: unknown;
  uDebandThreshold?: unknown;
  uSharpEdgeFloor?: unknown;
  uTexelSize?: unknown;
  uRadius?: unknown;
  uCamRestoreStrength?: unknown;
  uFitUvTransform?: unknown;
  uFitVisibleBounds?: unknown;
  uLoupeParams?: unknown;
  uColorMatRow0?: unknown;
  uColorMatRow1?: unknown;
  uColorMatRow2?: unknown;
}

interface WebGLResources {
  gl: Anime4KWebGL2ContextLike;
  isWebGL2: boolean;
  program: unknown;
  uboBuffer: unknown | null;
  hasParallelCompile: boolean;
  texture: unknown;
  quadBuffer: unknown | null;
  posAttrLoc: number;
  allocatedWidth: number;
  allocatedHeight: number;
  uVideo: unknown;
  uSplitPosition: unknown;
  uSharpness: unknown;
  uRestoreStrength: unknown;
  uDebandStrength: unknown;
  uDebandThreshold: unknown;
  uSharpEdgeFloor: unknown;
  uTexelSize: unknown;
  uRadius: unknown;
  uCamRestoreStrength: unknown;
  uRegimeCode: unknown;
  uFitUvTransform: unknown;
  uFitVisibleBounds: unknown;
  uLoupeParams: unknown;
  uColorMatRow0: unknown;
  uColorMatRow1: unknown;
  uColorMatRow2: unknown;
  uFilterBrightness: unknown;
  uFilterContrast: unknown;
  uFilterSaturate: unknown;
  // Interactive Yield / Ultra-low floor 6-tap Nano program (ANIME4K_GLSL1_NANO_6TAP_FRAGMENT_SHADER)
  nanoProgram?: unknown | null;
  nanoPosAttrLoc?: number;
  nanoUniforms?: WebGLUniformSet | null;
  // Phase 2 Mobile WebGL2 Peak 2-Pass MRT (W/2xH/2 2-MRT RGBA8 + Full-Res Composite)
  peakMrtPass1Program?: unknown | null;
  peakMrtPass2Program?: unknown | null;
  peakMrtPass1Uniforms?: WebGLUniformSet | null;
  peakMrtPass2Uniforms?: WebGLUniformSet | null;
  peakMrtFbo?: unknown | null;
  peakMrtResidualTex?: unknown | null;
  peakMrtEdgeGateTex?: unknown | null;
  peakMrtW?: number;
  peakMrtH?: number;
}

function queryProgramUniforms(gl: Anime4KWebGL2ContextLike, program: unknown): WebGLUniformSet {
  return {
    uVideo: gl.getUniformLocation(program, "uVideo"),
    uEdgeGateTex: gl.getUniformLocation(program, "uEdgeGateTex"),
    uResidualTex: gl.getUniformLocation(program, "uResidualTex"),
    uSplitPosition: gl.getUniformLocation(program, "uSplitPosition"),
    uSharpness: gl.getUniformLocation(program, "uSharpness"),
    uRestoreStrength: gl.getUniformLocation(program, "uRestoreStrength"),
    uDebandStrength: gl.getUniformLocation(program, "uDebandStrength"),
    uDebandThreshold: gl.getUniformLocation(program, "uDebandThreshold"),
    uSharpEdgeFloor: gl.getUniformLocation(program, "uSharpEdgeFloor"),
    uTexelSize: gl.getUniformLocation(program, "uTexelSize"),
    uRadius: gl.getUniformLocation(program, "uRadius"),
    uCamRestoreStrength: gl.getUniformLocation(program, "uCamRestoreStrength"),
    uFitUvTransform: gl.getUniformLocation(program, "uFitUvTransform"),
    uFitVisibleBounds: gl.getUniformLocation(program, "uFitVisibleBounds"),
    uLoupeParams: gl.getUniformLocation(program, "uLoupeParams"),
    uColorMatRow0: gl.getUniformLocation(program, "uColorMatRow0"),
    uColorMatRow1: gl.getUniformLocation(program, "uColorMatRow1"),
    uColorMatRow2: gl.getUniformLocation(program, "uColorMatRow2"),
  };
}

function ensurePeakMrtResources(res: WebGLResources): boolean {
  if (
    res.peakMrtPass1Program &&
    res.peakMrtPass2Program &&
    res.peakMrtFbo &&
    res.peakMrtResidualTex &&
    res.peakMrtEdgeGateTex
  ) {
    return true;
  }
  const { gl } = res;
  if (
    !res.isWebGL2 ||
    !res.uboBuffer ||
    typeof gl.createFramebuffer !== "function" ||
    typeof gl.bindFramebuffer !== "function" ||
    typeof gl.framebufferTexture2D !== "function" ||
    typeof gl.drawBuffers !== "function"
  ) {
    return false;
  }
  let pass1Prog: unknown | null = null;
  let pass2Prog: unknown | null = null;
  let fbo: unknown | null = null;
  let resTex: unknown | null = null;
  let gateTex: unknown | null = null;
  try {
    pass1Prog = linkWebGLProgram(
      gl,
      ANIME4K_GLSL_VERTEX_SHADER,
      ANIME4K_GLSL_PEAK_MRT_PASS1_FRAGMENT_SHADER
    );
    pass2Prog = linkWebGLProgram(
      gl,
      ANIME4K_GLSL_VERTEX_SHADER,
      ANIME4K_GLSL_PEAK_MRT_PASS2_FRAGMENT_SHADER
    );
    if (!pass1Prog || !pass2Prog) {
      if (pass1Prog) gl.deleteProgram(pass1Prog);
      if (pass2Prog) gl.deleteProgram(pass2Prog);
      return false;
    }

    if (
      typeof gl.getUniformBlockIndex === "function" &&
      typeof gl.uniformBlockBinding === "function" &&
      res.uboBuffer
    ) {
      const blockIdx = gl.getUniformBlockIndex(pass1Prog, "HyperResParams");
      if (blockIdx !== GL_INVALID_INDEX && blockIdx >= 0) {
        gl.uniformBlockBinding(pass1Prog, blockIdx, 0);
      }
    }

    fbo = gl.createFramebuffer();
    resTex = gl.createTexture();
    gateTex = gl.createTexture();
    if (!fbo || !resTex || !gateTex) {
      throw new Error("Failed to create Peak MRT framebuffer or textures");
    }
    const nearestFilter = gl.NEAREST ?? 0x2600;
    gl.bindTexture(gl.TEXTURE_2D, resTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, nearestFilter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, nearestFilter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.bindTexture(gl.TEXTURE_2D, gateTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, res.texture);

    res.peakMrtPass1Program = pass1Prog;
    res.peakMrtPass2Program = pass2Prog;
    res.peakMrtPass1Uniforms = queryProgramUniforms(gl, pass1Prog);
    res.peakMrtPass2Uniforms = queryProgramUniforms(gl, pass2Prog);
    res.peakMrtFbo = fbo;
    res.peakMrtResidualTex = resTex;
    res.peakMrtEdgeGateTex = gateTex;
    res.peakMrtW = 0;
    res.peakMrtH = 0;
    return true;
  } catch {
    try {
      if (pass1Prog) gl.deleteProgram(pass1Prog);
      if (pass2Prog) gl.deleteProgram(pass2Prog);
      if (resTex) gl.deleteTexture(resTex);
      if (gateTex) gl.deleteTexture(gateTex);
      if (fbo && typeof gl.deleteFramebuffer === "function") gl.deleteFramebuffer(fbo);
    } catch {
      // Ignore partial cleanup errors
    }
    return false;
  }
}

function compileWebGLShader(gl: Anime4KWebGL2ContextLike, type: number, source: string): unknown {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function linkWebGLProgram(
  gl: Anime4KWebGL2ContextLike,
  vertSrc: string,
  fragSrc: string
): unknown | null {
  const vert = compileWebGLShader(gl, gl.VERTEX_SHADER, vertSrc);
  const frag = compileWebGLShader(gl, gl.FRAGMENT_SHADER, fragSrc);
  if (!vert || !frag) {
    if (vert) gl.deleteShader(vert);
    if (frag) gl.deleteShader(frag);
    return null;
  }

  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vert);
    gl.deleteShader(frag);
    return null;
  }

  gl.attachShader(program, vert);
  gl.attachShader(program, frag);
  gl.linkProgram(program);
  gl.deleteShader(vert);
  gl.deleteShader(frag);

  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  return program;
}

function initWebGLResources(
  canvas: Anime4KCanvasLike,
  isWebGL2: boolean,
  fastTierProfile?: FastTierShaderProfileId
): WebGLResources | null {
  if (typeof canvas.getContext !== "function") return null;
  const contextId = isWebGL2 ? "webgl2" : "webgl";
  const gl = canvas.getContext(contextId, {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference: "high-performance",
    preserveDrawingBuffer: false,
  }) as Anime4KWebGL2ContextLike | null;

  if (!gl || typeof gl.createProgram !== "function") return null;

  // Enable async shader linking via KHR_parallel_shader_compile when available
  let hasParallelCompile = false;
  try {
    if (typeof gl.getExtension === "function") {
      hasParallelCompile = Boolean(gl.getExtension("KHR_parallel_shader_compile"));
    }
  } catch {
    hasParallelCompile = false;
  }

  const vertSrc = isWebGL2 ? ANIME4K_GLSL_VERTEX_SHADER : ANIME4K_GLSL1_VERTEX_SHADER;
  const fragSrc = isWebGL2
    ? ANIME4K_GLSL_FRAGMENT_SHADER
    : fastTierProfile === "hyperres-2x-nano"
      ? ANIME4K_GLSL1_NANO_6TAP_FRAGMENT_SHADER
      : fastTierProfile === "hyperres-2x-fast"
        ? ANIME4K_GLSL1_FAST_12TAP_FRAGMENT_SHADER
        : ANIME4K_GLSL1_FRAGMENT_SHADER;
  const program = linkWebGLProgram(gl, vertSrc, fragSrc);
  if (!program) return null;

  const texture = gl.createTexture();
  if (!texture) {
    gl.deleteProgram(program);
    return null;
  }

  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  // Optional WebGL2 48-byte std140 UBO for Peak 2-Pass MRT Pass 1
  let uboBuffer: unknown | null = null;
  if (
    isWebGL2 &&
    typeof gl.createBuffer === "function" &&
    typeof gl.bindBuffer === "function" &&
    typeof gl.bufferData === "function" &&
    typeof gl.bindBufferBase === "function"
  ) {
    try {
      uboBuffer = gl.createBuffer();
      gl.bindBuffer(gl.UNIFORM_BUFFER ?? GL_UNIFORM_BUFFER, uboBuffer);
      gl.bufferData(
        gl.UNIFORM_BUFFER ?? GL_UNIFORM_BUFFER,
        48,
        gl.DYNAMIC_DRAW ?? GL_DYNAMIC_DRAW
      );
      gl.bindBufferBase(gl.UNIFORM_BUFFER ?? GL_UNIFORM_BUFFER, 0, uboBuffer);
    } catch {
      uboBuffer = null;
    }
  }

  let quadBuffer: unknown | null = null;
  let posAttrLoc = -1;
  if (
    typeof gl.createBuffer === "function" &&
    typeof gl.bindBuffer === "function" &&
    typeof gl.bufferData === "function" &&
    typeof gl.getAttribLocation === "function"
  ) {
    quadBuffer = gl.createBuffer();
    const arrayBuf = gl.ARRAY_BUFFER ?? 0x8892;
    const staticDraw = gl.STATIC_DRAW ?? 0x88e4;
    gl.bindBuffer(arrayBuf, quadBuffer);
    gl.bufferData(arrayBuf, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), staticDraw);
    if (!isWebGL2) {
      posAttrLoc = gl.getAttribLocation(program, "aPos");
    }
  }

  // Compile 6-tap Nano program (`ANIME4K_GLSL1_NANO_6TAP_FRAGMENT_SHADER`) for instant
  // interactive yield switching during timeline scrubbing / Liquid Glass drawer transitions
  let nanoProgram: unknown | null = null;
  let nanoPosAttrLoc = -1;
  let nanoUniforms: WebGLUniformSet | null = null;
  if (!isWebGL2 && fastTierProfile === "hyperres-2x-nano") {
    nanoProgram = program;
    nanoPosAttrLoc = posAttrLoc;
    nanoUniforms = queryProgramUniforms(gl, program);
  } else {
    try {
      const candidateNano = linkWebGLProgram(
        gl,
        ANIME4K_GLSL1_VERTEX_SHADER,
        ANIME4K_GLSL1_NANO_6TAP_FRAGMENT_SHADER
      );
      if (candidateNano) {
        nanoProgram = candidateNano;
        nanoPosAttrLoc =
          typeof gl.getAttribLocation === "function"
            ? gl.getAttribLocation(candidateNano, "aPos")
            : -1;
        nanoUniforms = queryProgramUniforms(gl, candidateNano);
      }
    } catch {
      nanoProgram = null;
    }
  }

  const resources: WebGLResources = {
    gl,
    isWebGL2,
    program,
    uboBuffer,
    hasParallelCompile,
    texture,
    quadBuffer,
    posAttrLoc,
    allocatedWidth: 0,
    allocatedHeight: 0,
    uVideo: gl.getUniformLocation(program, "uVideo"),
    uSplitPosition: gl.getUniformLocation(program, "uSplitPosition"),
    uSharpness: gl.getUniformLocation(program, "uSharpness"),
    uRestoreStrength: gl.getUniformLocation(program, "uRestoreStrength"),
    uDebandStrength: gl.getUniformLocation(program, "uDebandStrength"),
    uDebandThreshold: gl.getUniformLocation(program, "uDebandThreshold"),
    uSharpEdgeFloor: gl.getUniformLocation(program, "uSharpEdgeFloor"),
    uTexelSize: gl.getUniformLocation(program, "uTexelSize"),
    uRadius: gl.getUniformLocation(program, "uRadius"),
    uCamRestoreStrength: gl.getUniformLocation(program, "uCamRestoreStrength"),
    uRegimeCode: gl.getUniformLocation(program, "uRegimeCode"),
    uFitUvTransform: gl.getUniformLocation(program, "uFitUvTransform"),
    uFitVisibleBounds: gl.getUniformLocation(program, "uFitVisibleBounds"),
    uLoupeParams: gl.getUniformLocation(program, "uLoupeParams"),
    uColorMatRow0: gl.getUniformLocation(program, "uColorMatRow0"),
    uColorMatRow1: gl.getUniformLocation(program, "uColorMatRow1"),
    uColorMatRow2: gl.getUniformLocation(program, "uColorMatRow2"),
    uFilterBrightness: gl.getUniformLocation(program, "uFilterBrightness"),
    uFilterContrast: gl.getUniformLocation(program, "uFilterContrast"),
    uFilterSaturate: gl.getUniformLocation(program, "uFilterSaturate"),
    nanoProgram,
    nanoPosAttrLoc,
    nanoUniforms,
    peakMrtPass1Program: null,
    peakMrtPass2Program: null,
    peakMrtPass1Uniforms: null,
    peakMrtPass2Uniforms: null,
    peakMrtFbo: null,
    peakMrtResidualTex: null,
    peakMrtEdgeGateTex: null,
    peakMrtW: 0,
    peakMrtH: 0,
  };

  if (
    isWebGL2 &&
    (fastTierProfile === "hyperres-2x-lite-v2" || fastTierProfile === "low-end-true-sr")
  ) {
    ensurePeakMrtResources(resources);
  }

  return resources;
}

/**
 * Creates a self-contained Zankai HyperRes-2× 4-tier super-resolution engine.
 *
 * Lifecycle:
 *   `await engine.mount(video, canvas)` -> `engine.renderFrame()` (per rVFC) -> `engine.dispose()`
 *   Gapless binge swap: `engine.rebindVideo(nextVideo)` (zero context teardown).
 */
export function createAnime4KEngine(options: Anime4KEngineOptions = {}): Anime4KEngine {
  const initialPreset: Anime4KPreset = isAnime4KPreset(options.initialPreset)
    ? options.initialPreset
    : DEFAULT_ANIME4K_PRESET;
  const allowCssFallback = Boolean(options.allowCssFallback);
  const initialVideoFilter = options.initialVideoFilter ?? null;
  const contextRecoveryTimeoutMs =
    typeof options.contextRecoveryTimeoutMs === "number" && options.contextRecoveryTimeoutMs > 0
      ? options.contextRecoveryTimeoutMs
      : 5000;

  let parsedFilter: Anime4KVideoFilterUniforms = parseVideoFilterCss(initialVideoFilter);
  const colorMatrixData = computeW3cColorMatrix3x4(parsedFilter, undefined, initialVideoFilter);

  const state: Anime4KEngineState = {
    backend: "noop",
    preset: initialPreset,
    splitPosition: clampSplitPosition(options.initialSplitPosition ?? 0),
    fitMode: options.initialFitMode ?? "contain",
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
    computeDispatches: 0,
    webgpuFeatures: { f16: false, subgroups: false, externalTextureCompute: false },
    bgra8unormStorageSupported: false,
    directSwapchainActive: false,
    directSwapchainDispatches: 0,
    pingPongSwaps: 0,
    qpSeverity: 0,
    qpEstimate: 16,
    desktopCnnActive: false,
    liteV2PassesDispatched: 0,
    nanoYieldDraws: 0,
    activeFastProfile: options.fastTierProfile,
    calibQualityTier: options.calibQualityTier ?? null,
    interactiveYield: false,
    telaHistoryValid: false,
    telaResetCount: 0,
    framesRendered: 0,
    textureAllocations: 0,
    videoFilter: initialVideoFilter,
    cssFilter: null,
    lastError: null,
  };

  // Pre-allocated 144-byte (9 x vec4<f32> = 36 f32) uniform scratch buffer (zero per-frame allocation)
  const uniformData = new Float32Array(HYPERRES_UNIFORM_FLOATS);
  // Pre-allocated 48-byte (12 x f32) fitMode UV transform + 4x loupe buffer
  const fitTransformData = new Float32Array(12);
  const qpConditioner = createQpConditioner();
  let loupeConfig: HyperResLoupeConfig = { ...DEFAULT_HYPERRES_LOUPE };
  const gpuHub = options.gpuHub ?? null;
  let unsubHubConsumer: (() => void) | null = null;

  let videoRef: Anime4KVideoSource | null = null;
  let canvasRef: Anime4KCanvasLike | null = null;
  let webgpuRes: WebGPUResources | null = null;
  let webglRes: WebGLResources | null = null;
  let mountToken = 0;
  let activeWeightProfile: HyperResWeightProfile | null = null;
  let weightFetchRetryAfterMs = 0;
  let stageCssWidth = 0;
  let stageCssHeight = 0;
  let currentFastTierProfile: FastTierShaderProfileId | undefined = options.fastTierProfile;
  let currentCalibQualityTier: "hyperres-2x" | "easu" | "fast" | null =
    options.calibQualityTier ?? null;
  let interactiveYieldActive = false;
  let telaHistoryValid = false;
  let lastVideoTime = -1;

  const resetTemporalHistory = (): void => {
    telaHistoryValid = false;
    lastVideoTime = -1;
    if (webgpuRes) {
      webgpuRes.hasPresentedComputeFrame = false;
    }
    qpConditioner.reset();
    state.telaHistoryValid = false;
    state.telaResetCount = (state.telaResetCount ?? 0) + 1;
  };

  let handleContextLost: ((event: Event) => void) | null = null;
  let handleContextRestored: ((event: Event) => void) | null = null;
  let contextRecoveryTimer: ReturnType<typeof setTimeout> | null = null;

  const clearContextRecoveryTimer = () => {
    if (contextRecoveryTimer !== null) {
      clearTimeout(contextRecoveryTimer);
      contextRecoveryTimer = null;
    }
  };

  const emitState = () => {
    options.onStateChange?.({ ...state });
  };

  const syncCssFilter = () => {
    if (state.backend === "css" || (allowCssFallback && (state.tainted || state.contextLost))) {
      state.cssFilter = buildCssColorFallbackFilter(state.preset, state.videoFilter) ?? null;
    } else {
      state.cssFilter = null;
    }
  };

  const syncActiveFlag = () => {
    syncCssFilter();
    if (state.backend === "css") {
      state.active = state.mounted && state.preset !== "off";
      return;
    }
    state.active =
      state.mounted &&
      state.backend !== "noop" &&
      state.preset !== "off" &&
      !state.tainted &&
      !state.contextLost &&
      !state.drsBypassed;
  };

  const maybeLoadWeightsForRegime = (profile: HyperResWeightProfile | null, regimeNeedsCnn: boolean) => {
    if (!profile || !regimeNeedsCnn) return;
    // Only fetch/upload .z4kw.bin Micro-CNN weights when WebGPU compute pipeline + weightBuffer are active
    if (state.backend !== "webgpu" || !webgpuRes?.computePipeline || !webgpuRes?.weightBuffer) {
      return;
    }

    // On WebGPU, select end-to-end trained RepVGG + Rational SPAN weights matching active channels:
    //  - 16-channel flagship/desktop (`repvgg-16ch`, 4,868 params) when 16ch compute pipeline is active
    //  - 8-channel mobile/standard (`repvgg-8ch`, 1,284 params) when 8ch compute pipeline is active
    const targetProfile: HyperResWeightProfile =
      webgpuRes.cnnChannels === 16 ? "repvgg-16ch" : "repvgg-8ch";
    if (activeWeightProfile === targetProfile) return;

    const uploadWeights = (float32: Float32Array, isDesktop: boolean) => {
      state.weightsLoaded = true;
      state.desktopCnnActive = isDesktop;
      if (webgpuRes && webgpuRes.weightBuffer) {
        try {
          if (webgpuRes.webgpuFeatures.f16) {
            const packedF16 = packWeightsToVec4F16(float32);
            webgpuRes.device.queue.writeBuffer(webgpuRes.weightBuffer, 0, packedF16);
          } else {
            webgpuRes.device.queue.writeBuffer(webgpuRes.weightBuffer, 0, float32);
          }
        } catch {
          // Ignore upload errors if device is tearing down
        }
      }
    };

    const cached = getCachedHyperResWeights(targetProfile);
    if (cached) {
      activeWeightProfile = targetProfile;
      weightFetchRetryAfterMs = 0;
      uploadWeights(cached.float32, targetProfile === "repvgg-16ch");
      return;
    }

    const nowMs = Date.now();
    if (weightFetchRetryAfterMs > nowMs) return;

    activeWeightProfile = targetProfile;
    const token = mountToken;
    const gateEnv: DesktopWeightGateEnv = {
      hasWebGPU: state.backend === "webgpu",
      ...options.desktopGate,
    };
    void loadHyperResWeights(targetProfile, {
      fetchFn: options.weightsFetch,
      desktopGate: gateEnv,
    }).then((loaded) => {
      if (token !== mountToken || !state.mounted) return;
      if (!loaded) {
        if (activeWeightProfile === targetProfile) {
          activeWeightProfile = null;
        }
        weightFetchRetryAfterMs = Date.now() + 5000;
        return;
      }
      weightFetchRetryAfterMs = 0;
      uploadWeights(loaded.float32, targetProfile === "repvgg-16ch");
      emitState();
    });
  };

  const detachCanvasListeners = () => {
    clearContextRecoveryTimer();
    if (canvasRef && typeof canvasRef.removeEventListener === "function") {
      if (handleContextLost) {
        canvasRef.removeEventListener("webglcontextlost", handleContextLost);
      }
      if (handleContextRestored) {
        canvasRef.removeEventListener("webglcontextrestored", handleContextRestored);
      }
    }
    handleContextLost = null;
    handleContextRestored = null;
  };

  const releaseBackendResources = () => {
    detachCanvasListeners();
    if (unsubHubConsumer) {
      unsubHubConsumer();
      unsubHubConsumer = null;
    }

    if (webgpuRes) {
      for (const tex of [
        webgpuRes.dstTexA,
        webgpuRes.dstTexB,
        webgpuRes.latentA,
        webgpuRes.latentB,
        webgpuRes.prevLumaTex,
        webgpuRes.srcTex,
      ]) {
        try {
          tex?.destroy?.();
        } catch {
          // Ignore teardown errors
        }
      }
      try {
        webgpuRes.prevLumaOutBuffer?.destroy?.();
      } catch {
        // Ignore teardown errors
      }
      try {
        webgpuRes.uniformBuffer.destroy?.();
      } catch {
        // Ignore teardown errors
      }
      try {
        webgpuRes.colorMatrixBuffer.destroy?.();
      } catch {
        // Ignore teardown errors
      }
      try {
        webgpuRes.fitTransformBuffer.destroy?.();
      } catch {
        // Ignore teardown errors
      }
      try {
        webgpuRes.weightBuffer?.destroy?.();
      } catch {
        // Ignore teardown errors
      }
      try {
        webgpuRes.timestampQuerySet?.destroy?.();
      } catch {
        // Ignore teardown errors
      }
      try {
        webgpuRes.timestampResolveBuffer?.destroy?.();
      } catch {
        // Ignore teardown errors
      }
      for (const slot of webgpuRes.timestampReadBuffers) {
        try {
          slot.buffer.destroy?.();
        } catch {
          // Ignore teardown errors
        }
      }
      try {
        webgpuRes.context.unconfigure?.();
      } catch {
        // Ignore teardown errors
      }
      try {
        webgpuRes.device.destroy?.();
      } catch {
        // Ignore teardown errors
      }
      webgpuRes = null;
    }

    if (webglRes) {
      const { gl } = webglRes;
      try {
        (gpuHub as { detachSharedContext?: (ctx: ZenkaiSharedGlLike) => void } | null)?.detachSharedContext?.(
          gl as unknown as ZenkaiSharedGlLike
        );
      } catch {
        // Ignore hub detach errors
      }
      try {
        gl.deleteTexture(webglRes.texture);
      } catch {
        // Ignore teardown errors
      }
      if (webglRes.uboBuffer && typeof gl.deleteBuffer === "function") {
        try {
          gl.deleteBuffer(webglRes.uboBuffer);
        } catch {
          // Ignore
        }
      }
      if (webglRes.quadBuffer && typeof gl.deleteBuffer === "function") {
        try {
          gl.deleteBuffer(webglRes.quadBuffer);
        } catch {
          // Ignore teardown errors
        }
      }
      if (webglRes.nanoProgram && webglRes.nanoProgram !== webglRes.program) {
        try {
          gl.deleteProgram(webglRes.nanoProgram);
        } catch {
          // Ignore
        }
      }
      for (const tex of [webglRes.peakMrtResidualTex, webglRes.peakMrtEdgeGateTex]) {
        if (tex) {
          try {
            gl.deleteTexture(tex);
          } catch {
            // Ignore
          }
        }
      }
      if (webglRes.peakMrtFbo && typeof gl.deleteFramebuffer === "function") {
        try {
          gl.deleteFramebuffer(webglRes.peakMrtFbo);
        } catch {
          // Ignore
        }
      }
      for (const prog of [webglRes.peakMrtPass1Program, webglRes.peakMrtPass2Program]) {
        if (prog) {
          try {
            gl.deleteProgram(prog);
          } catch {
            // Ignore
          }
        }
      }
      try {
        gl.deleteProgram(webglRes.program);
      } catch {
        // Ignore teardown errors
      }
      webglRes = null;
    }
    state.computeActive = false;
    state.desktopCnnActive = false;
  };

  const tryInitWebGPU = async (
    canvas: Anime4KCanvasLike,
    token: number
  ): Promise<WebGPUResources | null> => {
    const navGpu = getNavigatorGpu(options.gpu);
    if (!navGpu || typeof navGpu.requestAdapter !== "function") return null;

    let device: Anime4KWebGPUDeviceLike | null = null;
    try {
      const adapter = await navGpu.requestAdapter({ powerPreference: "high-performance" });
      if (!adapter || token !== mountToken) return null;

      const adapterDesc = [
        adapter.info?.description,
        adapter.info?.vendor,
        adapter.info?.device,
        adapter.info?.architecture,
      ]
        .filter(Boolean)
        .join(" ");
      const isFallbackOrSoftwareAdapter =
        Boolean(adapter.isFallbackAdapter) ||
        SOFTWARE_RENDERER_RE.test(adapterDesc) ||
        Boolean(options.desktopGate?.isSoftwareRenderer);

      // Tier 2: Detect adapter `shader-f16`, `subgroups`, `bgra8unorm-storage`, and optional `timestamp-query`
      // Skip `bgra8unorm-storage` direct-to-swapchain writes on software/SwiftShader/fallback adapters.
      const hasAdapterF16 = Boolean(adapter.features && typeof adapter.features.has === "function" && adapter.features.has("shader-f16"));
      const hasAdapterSubgroups = Boolean(adapter.features && typeof adapter.features.has === "function" && adapter.features.has("subgroups"));
      const hasAdapterBgraStorage =
        !isFallbackOrSoftwareAdapter &&
        Boolean(adapter.features && typeof adapter.features.has === "function" && adapter.features.has("bgra8unorm-storage"));
      const hasAdapterTimestamp = Boolean(adapter.features && typeof adapter.features.has === "function" && adapter.features.has("timestamp-query"));
      const requiredFeatures: string[] = [];
      if (hasAdapterF16) requiredFeatures.push("shader-f16");
      if (hasAdapterSubgroups) requiredFeatures.push("subgroups");
      if (hasAdapterBgraStorage) requiredFeatures.push("bgra8unorm-storage");
      if (hasAdapterTimestamp) requiredFeatures.push("timestamp-query");

      if (requiredFeatures.length > 0) {
        try {
          device = await adapter.requestDevice({ requiredFeatures });
        } catch {
          // Graceful fallback: retry without optional features
          device = await adapter.requestDevice();
        }
      } else {
        device = await adapter.requestDevice();
      }
      if (!device) return null;
      if (token !== mountToken) {
        device.destroy?.();
        return null;
      }

      const deviceHasF16 = Boolean(
        device.features && typeof device.features.has === "function"
          ? device.features.has("shader-f16")
          : hasAdapterF16
      );
      const deviceHasSubgroups = Boolean(
        device.features && typeof device.features.has === "function"
          ? device.features.has("subgroups")
          : hasAdapterSubgroups
      );
      const deviceHasBgraStorage =
        !isFallbackOrSoftwareAdapter &&
        Boolean(
          device.features && typeof device.features.has === "function"
            ? device.features.has("bgra8unorm-storage")
            : hasAdapterBgraStorage
        );
      const deviceHasTimestamp = Boolean(
        device.features && typeof device.features.has === "function"
          ? device.features.has("timestamp-query")
          : hasAdapterTimestamp
      );

      // Tier 3: Strict desktop-only 85K Restore+2× CNN gate (NEVER enabled on mobile/Android/software)
      const desktopRestoreEligible = canLoadDesktopWeights({
        hasWebGPU: true,
        rendererName: options.desktopGate?.rendererName ?? adapterDesc,
        isMobile: options.desktopGate?.isMobile,
        isAndroidWebView: options.desktopGate?.isAndroidWebView,
        isSoftwareRenderer: isFallbackOrSoftwareAdapter,
      });

      if (typeof device.importExternalTexture !== "function") {
        device.destroy?.();
        return null;
      }

      if (typeof canvas.getContext !== "function") {
        device.destroy?.();
        return null;
      }

      const format =
        typeof navGpu.getPreferredCanvasFormat === "function"
          ? navGpu.getPreferredCanvasFormat()
          : "bgra8unorm";

      const hasErrorScopes =
        typeof device.pushErrorScope === "function" && typeof device.popErrorScope === "function";
      if (hasErrorScopes) {
        device.pushErrorScope!("validation");
      }

      const shaderModule = device.createShaderModule({ code: ANIME4K_WGSL_SHADER });
      const pipeline = device.createRenderPipeline({
        layout: "auto",
        vertex: {
          module: shaderModule,
          entryPoint: "vs_main",
        },
        fragment: {
          module: shaderModule,
          entryPoint: "fs_main",
          targets: [{ format }],
        },
        primitive: {
          topology: "triangle-list",
        },
      });

      const uniformBuffer = device.createBuffer({
        size: HYPERRES_UNIFORM_BYTES,
        usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
      });
      const colorMatrixBuffer = device.createBuffer({
        size: 48,
        usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
      });
      const fitTransformBuffer = device.createBuffer({
        size: 48,
        usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
      });

      const sampler = device.createSampler({
        magFilter: "linear",
        minFilter: "linear",
        addressModeU: "clamp-to-edge",
        addressModeV: "clamp-to-edge",
      });

      const bindGroupLayout = pipeline.getBindGroupLayout(0);

      // Pop render pipeline's validation scope BEFORE acquiring canvas WebGPU context so a
      // shader/pipeline validation failure leaves the canvas free for WebGL2 fallback.
      if (hasErrorScopes) {
        const validationErr = await device.popErrorScope!();
        if (validationErr) {
          uniformBuffer.destroy?.();
          colorMatrixBuffer.destroy?.();
          fitTransformBuffer.destroy?.();
          device.destroy?.();
          return null;
        }
      }

      if (token !== mountToken) {
        uniformBuffer.destroy?.();
        colorMatrixBuffer.destroy?.();
        fitTransformBuffer.destroy?.();
        device.destroy?.();
        return null;
      }

      const context = canvas.getContext("webgpu") as Anime4KWebGPUCanvasContextLike | null;
      if (!context || typeof context.configure !== "function") {
        uniformBuffer.destroy?.();
        colorMatrixBuffer.destroy?.();
        fitTransformBuffer.destroy?.();
        device.destroy?.();
        return null;
      }

      let swapchainStorageConfigured = false;
      if (deviceHasBgraStorage && format === "bgra8unorm") {
        if (hasErrorScopes) {
          device.pushErrorScope!("validation");
        }
        let configureThrew = false;
        try {
          context.configure({
            device,
            format,
            alphaMode: "opaque",
            usage: GPU_TEX_USAGE_RENDER_ATTACHMENT | GPU_TEX_USAGE_STORAGE_BINDING,
          });
          swapchainStorageConfigured = true;
        } catch {
          configureThrew = true;
          swapchainStorageConfigured = false;
        }
        if (hasErrorScopes) {
          try {
            const cfgErr = await device.popErrorScope!();
            if (cfgErr) {
              swapchainStorageConfigured = false;
            }
          } catch {
            swapchainStorageConfigured = false;
          }
        }
        if (configureThrew || !swapchainStorageConfigured) {
          context.configure({
            device,
            format,
            alphaMode: "opaque",
          });
        }
      } else {
        context.configure({
          device,
          format,
          alphaMode: "opaque",
        });
      }

      // Async WebGPU compute + optional 1-pass direct swapchain + present pipeline compilation.
      let computePipeline: Anime4KWebGPUPipelineLike | null = null;
      let computeBindGroupLayout0: unknown | null = null;
      let computeBindGroupLayout1: unknown | null = null;
      let directComputePipeline: Anime4KWebGPUPipelineLike | null = null;
      let directBindGroupLayout0: unknown | null = null;
      let directBindGroupLayout1: unknown | null = null;
      let presentPipeline: Anime4KWebGPUPipelineLike | null = null;
      let presentBindGroupLayout: unknown | null = null;
      let weightBuffer: Anime4KWebGPUBufferLike | null = null;
      let activeF16 = false;
      let activeSubgroups = false;
      let computeUsesExternalTexture = false;
      // Keep Auto AI (`auto` / `balanced`) on the fast 8ch RepVGG+SPAN CNN by default;
      // reserve 16ch for explicit `hq` / `crisp` / `ultra` on desktop-eligible GPUs.
      const presetRequests16ch =
        state.preset === "hq" || state.preset === "crisp" || state.preset === "ultra";
      const targetCnnChannels: 8 | 16 = desktopRestoreEligible && presetRequests16ch ? 16 : 8;
      let activeCnnChannels: 8 | 16 = 8;

      if (typeof device.createComputePipelineAsync === "function") {
        const compileComputeAttempt = async (attempt: {
          useF16: boolean;
          useSubgroups: boolean;
          useExternalTexture: boolean;
          directSwapchain?: boolean;
          desktopRestore: boolean;
          channels: 8 | 16;
        }): Promise<Anime4KWebGPUPipelineLike | null> => {
          if (hasErrorScopes) {
            device!.pushErrorScope!("validation");
          }
          let candidate: Anime4KWebGPUPipelineLike | null = null;
          try {
            const code = buildWgslComputeShader(attempt);
            const computeModule = device!.createShaderModule({ code });
            candidate = await device!.createComputePipelineAsync!({
              layout: "auto",
              compute: {
                module: computeModule,
                entryPoint: "cs_main",
              },
            });
          } catch {
            candidate = null;
          }
          if (hasErrorScopes) {
            try {
              const err = await device!.popErrorScope!();
              if (err) candidate = null;
            } catch {
              candidate = null;
            }
          }
          return candidate;
        };

        // Attempt 1: Zero-copy `texture_external` + detected f16/subgroups + 8ch Auto AI / 16ch HQ desktop
        const attempts = [
          {
            useF16: deviceHasF16,
            useSubgroups: deviceHasSubgroups,
            useExternalTexture: true,
            desktopRestore: targetCnnChannels === 16,
            channels: targetCnnChannels,
          },
          // Attempt 2: `texture_2d<f32>` fallback with detected f16/subgroups
          {
            useF16: deviceHasF16,
            useSubgroups: deviceHasSubgroups,
            useExternalTexture: false,
            desktopRestore: targetCnnChannels === 16,
            channels: targetCnnChannels,
          },
          // Attempt 3: Guaranteed standard f32 + `texture_2d<f32>` + 8ch universal fallback
          ...(deviceHasF16 || deviceHasSubgroups || targetCnnChannels === 16
            ? [
                {
                  useF16: false,
                  useSubgroups: false,
                  useExternalTexture: false,
                  desktopRestore: false,
                  channels: 8 as const,
                },
              ]
            : []),
        ];

        for (const attempt of attempts) {
          const compiled = await compileComputeAttempt(attempt);
          if (compiled) {
            computePipeline = compiled;
            computeBindGroupLayout0 = compiled.getBindGroupLayout(0);
            computeBindGroupLayout1 = compiled.getBindGroupLayout(1);
            activeF16 = attempt.useF16;
            activeSubgroups = attempt.useSubgroups;
            computeUsesExternalTexture = attempt.useExternalTexture;
            activeCnnChannels = attempt.channels;
            break;
          }
        }

        // Compile 1-pass direct `bgra8unorm-storage` swapchain compute pipeline when supported
        if (computePipeline && swapchainStorageConfigured) {
          const compiledDirect = await compileComputeAttempt({
            useF16: activeF16,
            useSubgroups: activeSubgroups,
            useExternalTexture: computeUsesExternalTexture,
            directSwapchain: true,
            desktopRestore: desktopRestoreEligible && activeCnnChannels === 16,
            channels: activeCnnChannels,
          });
          if (compiledDirect) {
            directComputePipeline = compiledDirect;
            directBindGroupLayout0 = compiledDirect.getBindGroupLayout(0);
            directBindGroupLayout1 = compiledDirect.getBindGroupLayout(1);
          }
        }

        if (computePipeline) {
          // Compile present pipeline (renders 2× compute dstTex with FitTransform/split/loupe) in isolated scope
          if (hasErrorScopes) {
            device.pushErrorScope!("validation");
          }
          try {
            const presentMod = device.createShaderModule({ code: ANIME4K_WGSL_PRESENT_SHADER });
            presentPipeline = device.createRenderPipeline({
              layout: "auto",
              vertex: { module: presentMod, entryPoint: "vs_main" },
              fragment: { module: presentMod, entryPoint: "fs_main", targets: [{ format }] },
              primitive: { topology: "triangle-list" },
            });
            presentBindGroupLayout = presentPipeline.getBindGroupLayout(0);
            const weightParams =
              activeCnnChannels === 16 ? Z4KW_REPVGG_16CH_PARAMS : Z4KW_REPVGG_8CH_PARAMS;
            // 50% bandwidth when shader-f16 is active (`array<vec4<f16>>` = 2 bytes/weight, 8-byte aligned)
            const weightBufferBytes = activeF16
              ? Math.ceil(weightParams / 4) * 8
              : weightParams * 4;
            weightBuffer = device.createBuffer({
              size: weightBufferBytes,
              usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST,
            });
          } catch {
            computePipeline = null;
            computeBindGroupLayout0 = null;
            computeBindGroupLayout1 = null;
            directComputePipeline = null;
            directBindGroupLayout0 = null;
            directBindGroupLayout1 = null;
            presentPipeline = null;
            presentBindGroupLayout = null;
            weightBuffer?.destroy?.();
            weightBuffer = null;
          }
          if (hasErrorScopes) {
            try {
              const presentErr = await device.popErrorScope!();
              if (presentErr) {
                computePipeline = null;
                computeBindGroupLayout0 = null;
                computeBindGroupLayout1 = null;
                directComputePipeline = null;
                directBindGroupLayout0 = null;
                directBindGroupLayout1 = null;
                presentPipeline = null;
                presentBindGroupLayout = null;
                weightBuffer?.destroy?.();
                weightBuffer = null;
              }
            } catch {
              computePipeline = null;
              computeBindGroupLayout0 = null;
              computeBindGroupLayout1 = null;
              directComputePipeline = null;
              directBindGroupLayout0 = null;
              directBindGroupLayout1 = null;
              presentPipeline = null;
              presentBindGroupLayout = null;
              weightBuffer?.destroy?.();
              weightBuffer = null;
            }
          }
        }
      }

      if (token !== mountToken) {
        uniformBuffer.destroy?.();
        colorMatrixBuffer.destroy?.();
        fitTransformBuffer.destroy?.();
        weightBuffer?.destroy?.();
        context.unconfigure?.();
        device.destroy?.();
        return null;
      }

      if (device.lost && typeof device.lost.then === "function") {
        device.lost.then(
          (info) => {
            if (token !== mountToken || !state.mounted) return;
            const reason = info?.message || info?.reason || "WebGPU device lost";
            releaseBackendResources();
            state.contextLost = true;
            state.firstFrameVerified = false;
            state.backend = allowCssFallback ? "css" : "noop";
            state.lastError = reason;
            syncActiveFlag();
            emitState();
            options.onContextLost?.(reason);
            options.onContextRecoveryFailed?.(reason);
          },
          () => {
            // Never allow unhandled rejection on device.lost
          }
        );
      }

      // Optional non-blocking WebGPU `timestamp-query` ring (2 staging buffers, never blocks renderFrame)
      let timestampQuerySet: Anime4KWebGPUQuerySetLike | null = null;
      let timestampResolveBuffer: Anime4KWebGPUBufferLike | null = null;
      const timestampReadBuffers: Array<{ buffer: Anime4KWebGPUBufferLike; pending: boolean }> = [];
      if (deviceHasTimestamp && typeof device.createQuerySet === "function") {
        try {
          timestampQuerySet = device.createQuerySet({ type: "timestamp", count: 2 });
          timestampResolveBuffer = device.createBuffer({
            size: 16,
            usage: GPU_BUFFER_USAGE_QUERY_RESOLVE | GPU_BUFFER_USAGE_COPY_SRC,
          });
          for (let i = 0; i < 2; i += 1) {
            timestampReadBuffers.push({
              buffer: device.createBuffer({
                size: 16,
                usage: GPU_BUFFER_USAGE_COPY_DST | GPU_BUFFER_USAGE_MAP_READ,
              }),
              pending: false,
            });
          }
        } catch {
          timestampQuerySet?.destroy?.();
          timestampResolveBuffer?.destroy?.();
          for (const slot of timestampReadBuffers) {
            try {
              slot.buffer.destroy?.();
            } catch {
              // Ignore
            }
          }
          timestampQuerySet = null;
          timestampResolveBuffer = null;
          timestampReadBuffers.length = 0;
        }
      }

      const webgpuFeatures = {
        f16: activeF16,
        subgroups: activeSubgroups,
        externalTextureCompute: computeUsesExternalTexture,
      };
      state.computeActive = Boolean(computePipeline);
      state.cnnChannels = computePipeline ? activeCnnChannels : undefined;
      state.webgpuFeatures = webgpuFeatures;
      state.bgra8unormStorageSupported = swapchainStorageConfigured && Boolean(directComputePipeline);

      return {
        device,
        context,
        pipeline,
        computePipeline,
        computeBindGroupLayout0,
        computeBindGroupLayout1,
        directComputePipeline,
        directBindGroupLayout0,
        directBindGroupLayout1,
        presentPipeline,
        presentBindGroupLayout,
        computeUsesExternalTexture,
        bgra8unormStorage: swapchainStorageConfigured && Boolean(directComputePipeline),
        format,
        directSwapchainVerified: false,
        dstTexA: null,
        dstTexB: null,
        dstTexAView: null,
        dstTexBView: null,
        latentA: null,
        latentB: null,
        prevLumaTex: null,
        prevLumaOutBuffer: null,
        lumaStrideBytes: 256,
        srcTex: null,
        srcTexView: null,
        staticBindGroups: [null, null],
        directStaticBindGroups: [null, null],
        pingPongParity: 0,
        computeSrcW: 0,
        computeSrcH: 0,
        hasPresentedComputeFrame: false,
        lastPresentedVideoTime: -1,
        lastPresentedParity: 0,
        channelSwitchToken: 0,
        webgpuFeatures,
        cnnChannels: activeCnnChannels,
        desktopRestoreEligible,
        uniformBuffer,
        colorMatrixBuffer,
        fitTransformBuffer,
        weightBuffer,
        timestampQuerySet,
        timestampResolveBuffer,
        timestampReadBuffers,
        timestampSlot: 0,
        sampler,
        bindGroupLayout,
      };
    } catch {
      try {
        device?.destroy?.();
      } catch {
        // Ignore
      }
      return null;
    }
  };

  const attachWebGLContextListeners = (canvas: Anime4KCanvasLike, isWebGL2: boolean) => {
    if (typeof canvas.addEventListener !== "function") return;
    const label = isWebGL2 ? "WebGL2" : "WebGL1";

    handleContextLost = (event: Event) => {
      // Prevent default so the browser fires `webglcontextrestored` on this canvas
      if (typeof event?.preventDefault === "function") {
        event.preventDefault();
      }
      state.contextLost = true;
      state.firstFrameVerified = false;
      state.lastError = `${label} context lost`;
      gpuHub?.notifyContextLost?.();
      syncActiveFlag();
      emitState();
      options.onContextLost?.(`${label} context lost`);

      // Wait for `webglcontextrestored`; only escalate if recovery times out
      clearContextRecoveryTimer();
      contextRecoveryTimer = setTimeout(() => {
        contextRecoveryTimer = null;
        if (!state.mounted || !state.contextLost) return;
        const timeoutReason = `${label} context recovery timed out`;
        state.lastError = timeoutReason;
        state.backend = allowCssFallback ? "css" : "noop";
        syncActiveFlag();
        emitState();
        options.onContextRecoveryFailed?.(timeoutReason);
      }, contextRecoveryTimeoutMs);
    };

    handleContextRestored = () => {
      clearContextRecoveryTimer();
      if (!canvasRef || !state.mounted) return;
      const restored = initWebGLResources(canvasRef, isWebGL2, currentFastTierProfile);
      if (restored) {
        webglRes = restored;
        state.backend = isWebGL2 ? "webgl2" : "webgl1";
        state.contextLost = false;
        state.lastError = null;
        restored.gl.viewport(0, 0, state.width, state.height);
        if (isWebGL2 && gpuHub) {
          gpuHub.attachSharedContext(
            restored.gl as unknown as ZenkaiSharedGlLike,
            canvasRef as unknown as HTMLCanvasElement
          );
          gpuHub.notifyContextRestored();
        }
        syncActiveFlag();
        emitState();
        if (videoRef && videoRef.readyState >= 2 && videoRef.paused) {
          renderFrame(videoRef);
        }
      } else {
        const failReason = `${label} context restoration failed`;
        state.lastError = failReason;
        state.backend = allowCssFallback ? "css" : "noop";
        syncActiveFlag();
        emitState();
        options.onContextRecoveryFailed?.(failReason);
      }
    };

    canvas.addEventListener("webglcontextlost", handleContextLost);
    canvas.addEventListener("webglcontextrestored", handleContextRestored);
  };

  const mount = async (
    video: Anime4KVideoSource,
    canvas: Anime4KCanvasLike
  ): Promise<Anime4KBackend> => {
    releaseBackendResources();
    mountToken += 1;
    const token = mountToken;

    videoRef = video;
    canvasRef = canvas;
    state.mounted = true;
    state.tainted = false;
    state.contextLost = false;
    state.drsBypassed = false;
    state.firstFrameVerified = false;
    state.lastError = null;
    state.framesRendered = 0;
    state.textureAllocations = 0;
    activeWeightProfile = null;
    weightFetchRetryAfterMs = 0;
    stageCssWidth = 0;
    stageCssHeight = 0;

    const initialW = clampDimension(canvas.width || video.videoWidth, 1280);
    const initialH = clampDimension(canvas.height || video.videoHeight, 720);
    canvas.width = initialW;
    canvas.height = initialH;
    state.width = initialW;
    state.height = initialH;

    const routing = selectScaleRegime(
      video.videoWidth || initialW,
      video.videoHeight || initialH,
      initialW,
      initialH,
      state.fitMode
    );
    state.scaleFactor = routing.scale;
    state.scaleRegime = routing.regime;

    const pref = options.preferredBackend;

    // Tier 1: WebGPU
    if (pref !== "webgl2" && pref !== "webgl1" && pref !== "css" && pref !== "noop") {
      const gpuResources = await tryInitWebGPU(canvas, token);
      if (token !== mountToken) {
        gpuResources?.uniformBuffer.destroy?.();
        gpuResources?.colorMatrixBuffer.destroy?.();
        gpuResources?.fitTransformBuffer.destroy?.();
        gpuResources?.weightBuffer?.destroy?.();
        gpuResources?.timestampQuerySet?.destroy?.();
        gpuResources?.timestampResolveBuffer?.destroy?.();
        if (gpuResources) {
          for (const slot of gpuResources.timestampReadBuffers) {
            slot.buffer.destroy?.();
          }
        }
        gpuResources?.context.unconfigure?.();
        gpuResources?.device.destroy?.();
        return state.backend;
      }
      if (gpuResources) {
        webgpuRes = gpuResources;
        state.backend = "webgpu";
        syncActiveFlag();
        emitState();
        return "webgpu";
      }
    }

    // Tier 2: WebGL2
    if (pref !== "webgl1" && pref !== "css" && pref !== "noop") {
      try {
        const gl2Resources = initWebGLResources(canvas, true, currentFastTierProfile);
        if (gl2Resources) {
          webglRes = gl2Resources;
          state.backend = "webgl2";
          gl2Resources.gl.viewport(0, 0, state.width, state.height);
          attachWebGLContextListeners(canvas, true);
          if (gpuHub) {
            gpuHub.attachSharedContext(
              gl2Resources.gl as unknown as ZenkaiSharedGlLike,
              canvas as unknown as HTMLCanvasElement
            );
            unsubHubConsumer?.();
            unsubHubConsumer = gpuHub.registerConsumer({
              id: "anime4k-engine",
              role: "upscaler",
            });
          }
          syncActiveFlag();
          emitState();
          return "webgl2";
        }
      } catch {
        // Fall through to Tier 3 WebGL1
      }
    }

    // Tier 3: WebGL1 (Chrome 64+)
    if (pref !== "css" && pref !== "noop") {
      try {
        const gl1Resources = initWebGLResources(canvas, false, currentFastTierProfile);
        if (gl1Resources) {
          webglRes = gl1Resources;
          state.backend = "webgl1";
          gl1Resources.gl.viewport(0, 0, state.width, state.height);
          attachWebGLContextListeners(canvas, false);
          syncActiveFlag();
          emitState();
          return "webgl1";
        }
      } catch {
        // Fall through to Tier 4 CSS or noop
      }
    }

    // Tier 4: Pure CSS color/contrast fallback (when enabled or explicitly requested)
    if (pref === "css" || allowCssFallback) {
      state.backend = "css";
      syncActiveFlag();
      emitState();
      return "css";
    }

    state.backend = "noop";
    syncActiveFlag();
    emitState();
    return "noop";
  };

  /**
   * Gapless binge swap: rebinds the active `<video>` element without destroying
   * or recreating the WebGPU/WebGL context, shaders, or pipelines.
   */
  const rebindVideo = (nextVideo: Anime4KVideoSource): boolean => {
    if (!state.mounted) return false;
    videoRef = nextVideo;
    state.tainted = false;
    state.firstFrameVerified = false;
    resetTemporalHistory();
    syncActiveFlag();
    if (nextVideo.videoWidth > 0 && nextVideo.videoHeight > 0 && state.width > 0 && state.height > 0) {
      const routing = selectScaleRegime(
        nextVideo.videoWidth,
        nextVideo.videoHeight,
        state.width,
        state.height,
        state.fitMode
      );
      state.scaleFactor = routing.scale;
      state.scaleRegime = routing.regime;
    }
    emitState();
    return true;
  };

  const renderFrame = (videoOverride?: Anime4KVideoSource): boolean => {
    const source = videoOverride ?? videoRef;
    if (
      !state.mounted ||
      !source ||
      state.preset === "off" ||
      state.backend === "noop" ||
      state.backend === "css" ||
      state.tainted ||
      state.contextLost ||
      state.drsBypassed ||
      source.readyState < 2 ||
      source.videoWidth <= 0 ||
      source.videoHeight <= 0
    ) {
      return false;
    }

    const renderStartMs =
      typeof performance !== "undefined" && typeof performance.now === "function"
        ? performance.now()
        : Date.now();
    state.srcWidth = source.videoWidth;
    state.srcHeight = source.videoHeight;

    // Detect seek / scene-cut time discontinuity and hard-reset TELA history (0.000 ghosting)
    if (typeof source.currentTime === "number" && Number.isFinite(source.currentTime)) {
      if (lastVideoTime >= 0 && Math.abs(source.currentTime - lastVideoTime) > 0.5) {
        resetTemporalHistory();
      }
      lastVideoTime = source.currentTime;
    }

    const rawParams = getAnime4KShaderParams(state.preset);
    const calibForcesFast = state.preset === "auto" && currentCalibQualityTier === "fast";
    const calibBlocksCnn =
      state.preset === "auto" &&
      (currentCalibQualityTier === "fast" || currentCalibQualityTier === "easu");
    const requestedFastProfile: FastTierShaderProfileId | undefined = interactiveYieldActive
      ? "hyperres-2x-nano"
      : currentFastTierProfile ?? (calibForcesFast ? "hyperres-2x-fast" : undefined);
    const fastProfile =
      interactiveYieldActive ||
      state.backend === "webgl1" ||
      state.preset === "fast" ||
      calibForcesFast ||
      Boolean(currentFastTierProfile)
        ? selectFastTierShaderProfile(state.backend, requestedFastProfile)
        : null;
    state.activeFastProfile = fastProfile?.id;
    const params = fastProfile
      ? {
          ...rawParams,
          sharpness: Math.min(1.0, rawParams.sharpness * fastProfile.rcasStrengthScale),
          debandStrength: rawParams.debandStrength * fastProfile.debandStrengthScale,
          weightProfile: calibBlocksCnn ? null : rawParams.weightProfile,
        }
      : calibBlocksCnn
        ? {
            ...rawParams,
            weightProfile: null,
          }
        : rawParams;
    const outW = state.width || source.videoWidth;
    const outH = state.height || source.videoHeight;
    const routing = selectScaleRegime(source.videoWidth, source.videoHeight, outW, outH, state.fitMode);
    state.scaleFactor = routing.scale;
    state.scaleRegime = routing.regime;

    const effectiveNeedsMicroCnn =
      routing.needsMicroCnn &&
      params.weightProfile !== null &&
      !calibBlocksCnn &&
      !interactiveYieldActive;
    maybeLoadWeightsForRegime(params.weightProfile, effectiveNeedsMicroCnn);

    const fitStageW = stageCssWidth > 0 ? stageCssWidth : outW;
    const fitStageH = stageCssHeight > 0 ? stageCssHeight : outH;
    const fitUv = computeFitModeUvTransform(
      state.fitMode,
      source.videoWidth,
      source.videoHeight,
      fitStageW,
      fitStageH
    );

    const texelX = 1 / Math.max(1, source.videoWidth);
    const texelY = 1 / Math.max(1, source.videoHeight);

    // Zero-readback QP conditioning on hot renderFrame() path (never calls synchronous drawImage/getImageData)
    const qpState = qpConditioner.getState();
    state.qpSeverity = qpState.severity;
    state.qpEstimate = qpState.qp;

    const srcW = Math.max(1, source.videoWidth);
    const srcH = Math.max(1, source.videoHeight);
    const dstW = srcW * 2;
    const dstH = srcH * 2;
    const lumaStrideBytes = Math.ceil(srcW / 256) * 256;
    const lumaStrideWords = lumaStrideBytes >> 2;
    const currentParity = webgpuRes ? webgpuRes.pingPongParity : 0;

    // Pack 144 B (9 x vec4<f32>) aligned uniform buffer with strict TS <-> WGSL parity
    const computeFlags =
      (state.weightsLoaded ? 1 : 0) |
      (telaHistoryValid ? 2 : 0) |
      (state.desktopCnnActive ? 4 : 0) |
      (qpState.severity >= 0.08 ? 8 : 0);

    packHyperResUniforms(
      {
        splitPosition: state.splitPosition,
        sharpness: params.sharpness,
        restoreStrength: params.restoreStrength,
        debandStrength: params.debandStrength,
        debandThreshold: params.debandThreshold,
        texelSizeX: texelX,
        texelSizeY: texelY,
        radius: params.radius,
        camRestoreStrength: params.camRestoreStrength,
        scaleFactor: routing.scale,
        regimeCode: routing.regimeCode,
        flags: computeFlags,
        colorMatrix: colorMatrixData,
        qpSeverity: qpState.severity,
        qpDeblockGain: qpState.deblockGain,
        qpDeringGain: qpState.deringGain,
        sharpEdgeFloor: qpState.sharpEdgeFloor,
        lumaStrideWords,
        sceneCutThresh: QP_SCENE_CUT_LUMA_THRESH,
        temporalBlendMax: 0.28,
        frameParity: currentParity,
        srcWidth: srcW,
        srcHeight: srcH,
        dstWidth: dstW,
        dstHeight: dstH,
      },
      uniformData
    );

    // Matches WGSL FitTransform { uvScale: vec2, uvOffset: vec2, visibleMin: vec2(minX, minY), visibleMax: vec2(maxX, maxY), loupeParams: vec4 }
    fitTransformData[0] = fitUv.uvScaleX;
    fitTransformData[1] = fitUv.uvScaleY;
    fitTransformData[2] = fitUv.uvOffsetX;
    fitTransformData[3] = fitUv.uvOffsetY;
    fitTransformData[4] = fitUv.visibleMinX;
    fitTransformData[5] = fitUv.visibleMinY;
    fitTransformData[6] = fitUv.visibleMaxX;
    fitTransformData[7] = fitUv.visibleMaxY;
    fitTransformData[8] = loupeConfig.x;
    fitTransformData[9] = loupeConfig.y;
    fitTransformData[10] = loupeConfig.radius;
    fitTransformData[11] = loupeConfig.enabled ? loupeConfig.zoom : 0;

    if (state.backend === "webgpu" && webgpuRes) {
      const verifyFirstWebgpuFrame =
        !state.firstFrameVerified &&
        typeof webgpuRes.device.pushErrorScope === "function" &&
        typeof webgpuRes.device.popErrorScope === "function";
      if (verifyFirstWebgpuFrame) {
        webgpuRes.device.pushErrorScope!("validation");
      }
      try {
        // Upload auxiliary buffers first, then primary 144-byte uniformData last
        webgpuRes.device.queue.writeBuffer(webgpuRes.colorMatrixBuffer, 0, colorMatrixData);
        webgpuRes.device.queue.writeBuffer(webgpuRes.fitTransformBuffer, 0, fitTransformData);
        webgpuRes.device.queue.writeBuffer(webgpuRes.uniformBuffer, 0, uniformData);

        let encoder = webgpuRes.device.createCommandEncoder();
        const maxTexDim = webgpuRes.device.limits?.maxTextureDimension2D ?? 8192;
        // Gate heavy 2× Micro-CNN compute pass strictly on `routing.needsMicroCnn` (>= 1.40×)
        // and an active neural preset/tier so 1:1 / EASU / Fast playback uses the lightweight 1-pass fragment pipeline.
        const canRunComputePass =
          effectiveNeedsMicroCnn &&
          dstW <= maxTexDim &&
          dstH <= maxTexDim &&
          Boolean(webgpuRes.computePipeline) &&
          Boolean(webgpuRes.computeBindGroupLayout0) &&
          Boolean(webgpuRes.computeBindGroupLayout1) &&
          Boolean(webgpuRes.presentPipeline) &&
          Boolean(webgpuRes.presentBindGroupLayout) &&
          Boolean(webgpuRes.weightBuffer) &&
          typeof webgpuRes.device.createTexture === "function" &&
          typeof encoder.beginComputePass === "function" &&
          (webgpuRes.computeUsesExternalTexture ||
            typeof webgpuRes.device.queue.copyExternalImageToTexture === "function");

        let activeTsSlot: { buffer: Anime4KWebGPUBufferLike; pending: boolean } | null = null;
        let usedDirectSwapchainThisFrame = false;

        if (canRunComputePass) {
          if (
            !webgpuRes.dstTexA ||
            !webgpuRes.dstTexB ||
            !webgpuRes.latentA ||
            !webgpuRes.latentB ||
            !webgpuRes.prevLumaTex ||
            !webgpuRes.prevLumaOutBuffer ||
            (!webgpuRes.computeUsesExternalTexture && !webgpuRes.srcTex) ||
            webgpuRes.computeSrcW !== srcW ||
            webgpuRes.computeSrcH !== srcH
          ) {
            webgpuRes.dstTexA?.destroy?.();
            webgpuRes.dstTexB?.destroy?.();
            webgpuRes.latentA?.destroy?.();
            webgpuRes.latentB?.destroy?.();
            webgpuRes.prevLumaTex?.destroy?.();
            webgpuRes.prevLumaOutBuffer?.destroy?.();
            webgpuRes.srcTex?.destroy?.();
            // Null refs before reallocation so a partial failure never leaves dangling destroyed handles
            webgpuRes.dstTexA = null;
            webgpuRes.dstTexB = null;
            webgpuRes.dstTexAView = null;
            webgpuRes.dstTexBView = null;
            webgpuRes.latentA = null;
            webgpuRes.latentB = null;
            webgpuRes.prevLumaTex = null;
            webgpuRes.prevLumaOutBuffer = null;
            webgpuRes.srcTex = null;
            webgpuRes.srcTexView = null;
            webgpuRes.staticBindGroups = [null, null];
            webgpuRes.directStaticBindGroups = [null, null];
            webgpuRes.hasPresentedComputeFrame = false;

            const halfW = Math.max(1, Math.ceil(srcW / 2));
            const halfH = Math.max(1, Math.ceil(srcH / 2));
            const dstUsage = GPU_TEX_USAGE_STORAGE_BINDING | GPU_TEX_USAGE_TEXTURE_BINDING;
            webgpuRes.dstTexA = webgpuRes.device.createTexture!({
              size: [dstW, dstH, 1],
              format: "rgba8unorm",
              usage: dstUsage,
            });
            webgpuRes.dstTexB = webgpuRes.device.createTexture!({
              size: [dstW, dstH, 1],
              format: "rgba8unorm",
              usage: dstUsage,
            });
            webgpuRes.dstTexAView = webgpuRes.dstTexA.createView();
            webgpuRes.dstTexBView = webgpuRes.dstTexB.createView();
            webgpuRes.latentA = webgpuRes.device.createTexture!({
              size: [halfW, halfH, 1],
              format: "rgba16float",
              usage: dstUsage,
            });
            webgpuRes.latentB = webgpuRes.device.createTexture!({
              size: [halfW, halfH, 1],
              format: "rgba16float",
              usage: dstUsage,
            });
            webgpuRes.prevLumaTex = webgpuRes.device.createTexture!({
              size: [srcW, srcH, 1],
              format: "r8unorm",
              usage: GPU_TEX_USAGE_TEXTURE_BINDING | GPU_TEX_USAGE_COPY_DST,
            });
            webgpuRes.lumaStrideBytes = lumaStrideBytes;
            webgpuRes.prevLumaOutBuffer = webgpuRes.device.createBuffer({
              size: Math.max(256, lumaStrideBytes * srcH),
              usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_SRC,
            });
            webgpuRes.srcTex = webgpuRes.computeUsesExternalTexture
              ? null
              : webgpuRes.device.createTexture!({
                  size: [srcW, srcH, 1],
                  format: "rgba8unorm",
                  usage:
                    GPU_TEX_USAGE_TEXTURE_BINDING |
                    GPU_TEX_USAGE_COPY_DST |
                    GPU_TEX_USAGE_RENDER_ATTACHMENT,
                });
            webgpuRes.srcTexView = webgpuRes.srcTex ? webgpuRes.srcTex.createView() : null;
            webgpuRes.computeSrcW = srcW;
            webgpuRes.computeSrcH = srcH;
            webgpuRes.pingPongParity = 0;

            // Build & cache @group(0) static ping-pong bind groups for parity 0 and parity 1
            const buildStaticGroup = (layout0: unknown, parity: 0 | 1) => {
              const dstCurView = parity === 0 ? webgpuRes!.dstTexAView! : webgpuRes!.dstTexBView!;
              const dstPrevView = parity === 0 ? webgpuRes!.dstTexBView! : webgpuRes!.dstTexAView!;
              const latCur = parity === 0 ? webgpuRes!.latentA! : webgpuRes!.latentB!;
              const latPrev = parity === 0 ? webgpuRes!.latentB! : webgpuRes!.latentA!;
              return webgpuRes!.device.createBindGroup({
                layout: layout0,
                entries: [
                  { binding: 0, resource: dstCurView },
                  { binding: 1, resource: dstPrevView },
                  { binding: 2, resource: { buffer: webgpuRes!.uniformBuffer } },
                  { binding: 3, resource: { buffer: webgpuRes!.weightBuffer! } },
                  { binding: 4, resource: latCur.createView() },
                  { binding: 5, resource: latPrev.createView() },
                  { binding: 6, resource: webgpuRes!.prevLumaTex!.createView() },
                  { binding: 7, resource: { buffer: webgpuRes!.prevLumaOutBuffer! } },
                ],
              });
            };
            webgpuRes.staticBindGroups = [
              buildStaticGroup(webgpuRes.computeBindGroupLayout0!, 0),
              buildStaticGroup(webgpuRes.computeBindGroupLayout0!, 1),
            ];
            webgpuRes.directStaticBindGroups =
              webgpuRes.directComputePipeline && webgpuRes.directBindGroupLayout0
                ? [
                    buildStaticGroup(webgpuRes.directBindGroupLayout0, 0),
                    buildStaticGroup(webgpuRes.directBindGroupLayout0, 1),
                  ]
                : [null, null];

            resetTemporalHistory();
            uniformData[11] =
              (state.weightsLoaded ? 1 : 0) |
              (telaHistoryValid ? 2 : 0) |
              (state.desktopCnnActive ? 4 : 0) |
              (qpState.severity >= 0.08 ? 8 : 0);
            webgpuRes.device.queue.writeBuffer(webgpuRes.uniformBuffer, 0, uniformData);
          }

          // Paused-frame present-only fast path: dragging split/loupe while paused re-presents
          // the cached 2× compute texture without re-dispatching compute or corrupting TELA ping-pong history.
          const currentTimeSec =
            typeof source.currentTime === "number" && Number.isFinite(source.currentTime)
              ? source.currentTime
              : -1;
          const canPresentCachedPausedFrame =
            Boolean(source.paused) &&
            telaHistoryValid &&
            webgpuRes.hasPresentedComputeFrame &&
            currentTimeSec >= 0 &&
            Math.abs(currentTimeSec - webgpuRes.lastPresentedVideoTime) < 1e-4 &&
            webgpuRes.computeSrcW === srcW &&
            webgpuRes.computeSrcH === srcH &&
            Boolean(webgpuRes.dstTexAView) &&
            Boolean(webgpuRes.dstTexBView);

          if (canPresentCachedPausedFrame) {
            state.directSwapchainActive = false;
            const cachedDstView =
              webgpuRes.lastPresentedParity === 0 ? webgpuRes.dstTexAView! : webgpuRes.dstTexBView!;
            const presentVideoTex = webgpuRes.device.importExternalTexture({ source });
            const presentBindGroup = webgpuRes.device.createBindGroup({
              layout: webgpuRes.presentBindGroupLayout!,
              entries: [
                { binding: 0, resource: webgpuRes.sampler },
                { binding: 1, resource: presentVideoTex },
                { binding: 2, resource: cachedDstView },
                { binding: 3, resource: { buffer: webgpuRes.uniformBuffer } },
                { binding: 4, resource: { buffer: webgpuRes.colorMatrixBuffer } },
                { binding: 5, resource: { buffer: webgpuRes.fitTransformBuffer } },
              ],
            });
            const pass = encoder.beginRenderPass({
              colorAttachments: [
                {
                  view: webgpuRes.context.getCurrentTexture().createView(),
                  loadOp: "clear",
                  storeOp: "store",
                  clearValue: { r: 0, g: 0, b: 0, a: 1 },
                },
              ],
            });
            pass.setPipeline(webgpuRes.presentPipeline!);
            pass.setBindGroup(0, presentBindGroup);
            pass.draw(3, 1, 0, 0);
            pass.end();
            webgpuRes.device.queue.submit([encoder.finish()]);
          } else {
          let computeSrcResource: unknown;
          if (webgpuRes.computeUsesExternalTexture) {
            computeSrcResource = webgpuRes.device.importExternalTexture({ source });
          } else {
            webgpuRes.device.queue.copyExternalImageToTexture!(
              { source },
              { texture: webgpuRes.srcTex! },
              [srcW, srcH]
            );
            computeSrcResource = webgpuRes.srcTexView ?? webgpuRes.srcTex!.createView();
          }

          const parity = webgpuRes.pingPongParity;
          const activeDstView = parity === 0 ? webgpuRes.dstTexAView! : webgpuRes.dstTexBView!;

          // 1-pass direct bgra8unorm-storage swapchain eligibility:
          // active ONLY when split-screen, 4x loupe, and letterbox/fit-crop are inactive & canvas matches 2x output
          const isSplitActive = state.splitPosition > 0.002;
          const isLoupeActive = Boolean(loupeConfig.enabled && loupeConfig.zoom > 1.0);
          const isFitCropActive =
            Math.abs(fitUv.uvScaleX - 1) > 1e-4 ||
            Math.abs(fitUv.uvScaleY - 1) > 1e-4 ||
            Math.abs(fitUv.uvOffsetX) > 1e-4 ||
            Math.abs(fitUv.uvOffsetY) > 1e-4 ||
            fitUv.visibleMinX > 1e-4 ||
            fitUv.visibleMinY > 1e-4 ||
            fitUv.visibleMaxX < 1 - 1e-4 ||
            fitUv.visibleMaxY < 1 - 1e-4;
          const canvasMatches2x = outW === dstW && outH === dstH;
          const useDirectSwapchain = Boolean(
            webgpuRes.bgra8unormStorage &&
              webgpuRes.directComputePipeline &&
              webgpuRes.directBindGroupLayout1 &&
              webgpuRes.directStaticBindGroups[parity] &&
              !isSplitActive &&
              !isLoupeActive &&
              !isFitCropActive &&
              canvasMatches2x
          );
          state.directSwapchainActive = useDirectSwapchain;

          // Optional non-blocking timestamp-query slot for real GPU execution time
          if (
            webgpuRes.timestampQuerySet &&
            webgpuRes.timestampResolveBuffer &&
            webgpuRes.timestampReadBuffers.length > 0 &&
            typeof encoder.resolveQuerySet === "function" &&
            typeof encoder.copyBufferToBuffer === "function"
          ) {
            const candidate = webgpuRes.timestampReadBuffers[webgpuRes.timestampSlot % webgpuRes.timestampReadBuffers.length];
            if (candidate && !candidate.pending) {
              activeTsSlot = candidate;
              webgpuRes.timestampSlot = (webgpuRes.timestampSlot + 1) % webgpuRes.timestampReadBuffers.length;
            }
          }

          const computePassDesc = activeTsSlot && webgpuRes.timestampQuerySet
            ? {
                timestampWrites: {
                  querySet: webgpuRes.timestampQuerySet,
                  beginningOfPassWriteIndex: 0,
                  endOfPassWriteIndex: 1,
                },
              }
            : undefined;

          const disableDirectSwapchainAndReconfigure = () => {
            if (!webgpuRes) return;
            webgpuRes.bgra8unormStorage = false;
            webgpuRes.directSwapchainVerified = true;
            state.bgra8unormStorageSupported = false;
            state.directSwapchainActive = false;
            try {
              webgpuRes.context.configure({
                device: webgpuRes.device,
                format: webgpuRes.format,
                alphaMode: "opaque",
              });
            } catch {
              // Ignore reconfigure errors if canvas/device is tearing down
            }
          };

          let didDirectSwapchain = false;
          if (useDirectSwapchain) {
            const verifyFirstDirectFrame =
              !webgpuRes.directSwapchainVerified &&
              typeof webgpuRes.device.pushErrorScope === "function" &&
              typeof webgpuRes.device.popErrorScope === "function";
            if (verifyFirstDirectFrame) {
              webgpuRes.device.pushErrorScope!("validation");
            }
            try {
              // 1-Pass Direct Swapchain Output (skips presentPipeline completely!)
              const swapchainView = webgpuRes.context.getCurrentTexture().createView();
              const frameBindGroup = webgpuRes.device.createBindGroup({
                layout: webgpuRes.directBindGroupLayout1!,
                entries: [
                  { binding: 0, resource: computeSrcResource },
                  { binding: 1, resource: swapchainView },
                ],
              });
              const computePass = computePassDesc
                ? encoder.beginComputePass!(computePassDesc)
                : encoder.beginComputePass!();
              computePass.setPipeline(webgpuRes.directComputePipeline!);
              computePass.setBindGroup(0, webgpuRes.directStaticBindGroups[parity]!);
              computePass.setBindGroup(1, frameBindGroup);
              computePass.dispatchWorkgroups(Math.ceil(srcW / 16), Math.ceil(srcH / 16), 1);
              computePass.end();

              // Update 1x LR r8unorm prevLumaTex from packed u32 staging buffer for next frame's RH-TSR
              encoder.copyBufferToTexture?.(
                { buffer: webgpuRes.prevLumaOutBuffer!, bytesPerRow: webgpuRes.lumaStrideBytes, rowsPerImage: srcH },
                { texture: webgpuRes.prevLumaTex! },
                [srcW, srcH, 1]
              );

              if (activeTsSlot && webgpuRes.timestampQuerySet && webgpuRes.timestampResolveBuffer) {
                encoder.resolveQuerySet!(webgpuRes.timestampQuerySet, 0, 2, webgpuRes.timestampResolveBuffer, 0);
                encoder.copyBufferToBuffer!(webgpuRes.timestampResolveBuffer, 0, activeTsSlot.buffer, 0, 16);
              }

              webgpuRes.device.queue.submit([encoder.finish()]);
              didDirectSwapchain = true;
              usedDirectSwapchainThisFrame = true;
              webgpuRes.directSwapchainVerified = true;
              state.directSwapchainDispatches = (state.directSwapchainDispatches ?? 0) + 1;

              if (verifyFirstDirectFrame) {
                const token = mountToken;
                void webgpuRes.device.popErrorScope!().then(
                  (err) => {
                    if (err && token === mountToken && webgpuRes) {
                      disableDirectSwapchainAndReconfigure();
                    }
                  },
                  () => {
                    // Ignore scope rejection
                  }
                );
              }
            } catch {
              if (verifyFirstDirectFrame) {
                void webgpuRes.device.popErrorScope!().catch(() => {});
              }
              // Driver rejected swapchain STORAGE_BINDING at runtime: disable direct swapchain
              // and fall back cleanly to 2-pass compute -> present on this very frame without dropping WebGPU!
              disableDirectSwapchainAndReconfigure();
              encoder = webgpuRes.device.createCommandEncoder();
            }
          }

          if (!didDirectSwapchain) {
            // 2-Pass Compute + Present fallback (split-screen, 4x loupe, fitMode crop, or no bgra8unorm-storage)
            const computePass = computePassDesc
              ? encoder.beginComputePass!(computePassDesc)
              : encoder.beginComputePass!();
            const frameBindGroup = webgpuRes.device.createBindGroup({
              layout: webgpuRes.computeBindGroupLayout1!,
              entries: [{ binding: 0, resource: computeSrcResource }],
            });
            computePass.setPipeline(webgpuRes.computePipeline!);
            computePass.setBindGroup(0, webgpuRes.staticBindGroups[parity]!);
            computePass.setBindGroup(1, frameBindGroup);
            computePass.dispatchWorkgroups(Math.ceil(srcW / 16), Math.ceil(srcH / 16), 1);
            computePass.end();

            // Update 1x LR r8unorm prevLumaTex from packed u32 staging buffer for next frame's RH-TSR
            encoder.copyBufferToTexture?.(
              { buffer: webgpuRes.prevLumaOutBuffer!, bytesPerRow: webgpuRes.lumaStrideBytes, rowsPerImage: srcH },
              { texture: webgpuRes.prevLumaTex! },
              [srcW, srcH, 1]
            );

            if (activeTsSlot && webgpuRes.timestampQuerySet && webgpuRes.timestampResolveBuffer) {
              encoder.resolveQuerySet!(webgpuRes.timestampQuerySet, 0, 2, webgpuRes.timestampResolveBuffer, 0);
              encoder.copyBufferToBuffer!(webgpuRes.timestampResolveBuffer, 0, activeTsSlot.buffer, 0, 16);
            }

            // Exact 6-entry alignment with ANIME4K_WGSL_PRESENT_SHADER (@binding(0..5))
            const presentVideoTex = webgpuRes.computeUsesExternalTexture
              ? computeSrcResource
              : webgpuRes.device.importExternalTexture({ source });
            const presentBindGroup = webgpuRes.device.createBindGroup({
              layout: webgpuRes.presentBindGroupLayout!,
              entries: [
                { binding: 0, resource: webgpuRes.sampler },
                { binding: 1, resource: presentVideoTex },
                { binding: 2, resource: activeDstView },
                { binding: 3, resource: { buffer: webgpuRes.uniformBuffer } },
                { binding: 4, resource: { buffer: webgpuRes.colorMatrixBuffer } },
                { binding: 5, resource: { buffer: webgpuRes.fitTransformBuffer } },
              ],
            });

            const pass = encoder.beginRenderPass({
              colorAttachments: [
                {
                  view: webgpuRes.context.getCurrentTexture().createView(),
                  loadOp: "clear",
                  storeOp: "store",
                  clearValue: { r: 0, g: 0, b: 0, a: 1 },
                },
              ],
            });
            pass.setPipeline(webgpuRes.presentPipeline!);
            pass.setBindGroup(0, presentBindGroup);
            pass.draw(3, 1, 0, 0);
            pass.end();

            webgpuRes.device.queue.submit([encoder.finish()]);
          }
          // Ping-pong dstTexA <-> dstTexB and latentA <-> latentB (0 copy bytes/frame!)
          webgpuRes.lastPresentedParity = parity;
          webgpuRes.lastPresentedVideoTime = currentTimeSec;
          webgpuRes.hasPresentedComputeFrame = true;
          webgpuRes.pingPongParity = parity === 0 ? 1 : 0;
          state.pingPongSwaps = (state.pingPongSwaps ?? 0) + 1;
          state.computeDispatches = (state.computeDispatches ?? 0) + 1;

          // Schedule non-blocking async timestamp readback (borrow-safe 64-bit ns diff; unmap only on mapAsync success)
          if (
            activeTsSlot &&
            typeof activeTsSlot.buffer.mapAsync === "function" &&
            typeof activeTsSlot.buffer.getMappedRange === "function"
          ) {
            const slot = activeTsSlot;
            const token = mountToken;
            slot.pending = true;
            void slot.buffer
              .mapAsync!(GPU_MAP_MODE_READ)
              .then(() => {
                try {
                  if (token !== mountToken || !state.mounted) return;
                  const ab = slot.buffer.getMappedRange!();
                  if (ab && ab.byteLength >= 16) {
                    const dv = new DataView(ab);
                    const startLo = dv.getUint32(0, true);
                    const startHi = dv.getUint32(4, true);
                    const endLo = dv.getUint32(8, true);
                    const endHi = dv.getUint32(12, true);
                    if (endHi > startHi || (endHi === startHi && endLo >= startLo)) {
                      const borrow = endLo < startLo ? 1 : 0;
                      const loDiff = (endLo - startLo) >>> 0;
                      const hiDiff = endHi - startHi - borrow;
                      const diffNs = hiDiff * 4294967296 + loDiff;
                      const gpuMs = diffNs / 1_000_000;
                      if (Number.isFinite(gpuMs) && gpuMs >= 0 && gpuMs < 500) {
                        state.lastGpuTimeMs = gpuMs;
                        options.onFrameTiming?.({
                          gpuTimeMs: gpuMs,
                          cpuTimeMs: state.lastFrameTimeMs ?? 0,
                          source: "timestamp-query",
                        });
                      }
                    }
                  }
                } finally {
                  if (token === mountToken && state.mounted) {
                    try {
                      slot.buffer.unmap?.();
                    } catch {
                      // Ignore unmap errors on destroyed buffer
                    }
                  }
                }
              })
              .catch(() => {
                // Ignore device-lost / unmapped buffer errors; never call unmap() on rejected mapAsync
              })
              .finally(() => {
                slot.pending = false;
              });
          }
          }
          telaHistoryValid = true;
          state.telaHistoryValid = true;
        } else {
          state.directSwapchainActive = false;
          telaHistoryValid = false;
          state.telaHistoryValid = false;
          webgpuRes.hasPresentedComputeFrame = false;
          const externalTexture = webgpuRes.device.importExternalTexture({ source });
          const bindGroup = webgpuRes.device.createBindGroup({
            layout: webgpuRes.bindGroupLayout,
            entries: [
              { binding: 0, resource: webgpuRes.sampler },
              { binding: 1, resource: externalTexture },
              { binding: 2, resource: { buffer: webgpuRes.uniformBuffer } },
              { binding: 3, resource: { buffer: webgpuRes.colorMatrixBuffer } },
              { binding: 4, resource: { buffer: webgpuRes.fitTransformBuffer } },
            ],
          });

          const pass = encoder.beginRenderPass({
            colorAttachments: [
              {
                view: webgpuRes.context.getCurrentTexture().createView(),
                loadOp: "clear",
                storeOp: "store",
                clearValue: { r: 0, g: 0, b: 0, a: 1 },
              },
            ],
          });
          pass.setPipeline(webgpuRes.pipeline);
          pass.setBindGroup(0, bindGroup);
          pass.draw(3, 1, 0, 0);
          pass.end();
          webgpuRes.device.queue.submit([encoder.finish()]);
        }

        state.framesRendered += 1;
        const renderEndMs =
          typeof performance !== "undefined" && typeof performance.now === "function"
            ? performance.now()
            : Date.now();
        state.lastFrameTimeMs = Math.max(0, renderEndMs - renderStartMs);
        if (!activeTsSlot) {
          options.onFrameTiming?.({
            gpuTimeMs: state.lastFrameTimeMs,
            cpuTimeMs: state.lastFrameTimeMs,
            source: "raf-estimate",
          });
        }
        if (verifyFirstWebgpuFrame) {
          const token = mountToken;
          void webgpuRes.device.popErrorScope!().then(
            (err) => {
              if (token !== mountToken || !state.mounted) return;
              if (err) {
                state.lastError = err.message || "WebGPU first-frame validation error";
                if (usedDirectSwapchainThisFrame && webgpuRes) {
                  webgpuRes.bgra8unormStorage = false;
                  webgpuRes.directSwapchainVerified = true;
                  state.bgra8unormStorageSupported = false;
                  state.directSwapchainActive = false;
                }
                emitState();
              } else if (!state.firstFrameVerified) {
                state.firstFrameVerified = true;
                emitState();
              }
            },
            () => {
              // Ignore scope rejection on teardown
            }
          );
        } else if (!state.firstFrameVerified) {
          state.firstFrameVerified = true;
          emitState();
        }
        return true;
      } catch (error) {
        if (verifyFirstWebgpuFrame) {
          void webgpuRes?.device.popErrorScope?.().catch(() => {});
        }
        const msg = errorMessageOf(error);
        state.lastError = msg;
        if (isSecurityOrTaintError(error)) {
          state.tainted = true;
          state.firstFrameVerified = false;
          if (allowCssFallback) {
            state.backend = "css";
          }
          syncActiveFlag();
          emitState();
          options.onTainted?.(msg);
        } else {
          releaseBackendResources();
          state.contextLost = true;
          state.firstFrameVerified = false;
          state.backend = allowCssFallback ? "css" : "noop";
          syncActiveFlag();
          emitState();
          options.onContextLost?.(msg);
          options.onContextRecoveryFailed?.(msg);
        }
        return false;
      }
    }

    if ((state.backend === "webgl2" || state.backend === "webgl1") && webglRes) {
      const { gl } = webglRes;
      if (typeof gl.isContextLost === "function" && gl.isContextLost()) {
        state.contextLost = true;
        state.firstFrameVerified = false;
        state.lastError = webglRes.isWebGL2 ? "WebGL2 context lost" : "WebGL1 context lost";
        syncActiveFlag();
        emitState();
        return false;
      }

      try {
        // Drain any stale GL error before first-frame verification so we only check our upload + draw
        const checkFirstFrameGlError =
          !state.firstFrameVerified && typeof gl.getError === "function";
        const glNoError = gl.NO_ERROR ?? 0;
        if (checkFirstFrameGlError) {
          let drainGuard = 0;
          while (gl.getError!() !== glNoError && drainGuard < 8) {
            drainGuard += 1;
          }
        }

        gl.useProgram(webglRes.program);
        gl.activeTexture(gl.TEXTURE0);
        const sharedHubTex =
          gpuHub && gpuHub.getSharedContext() === (gl as unknown as ZenkaiSharedGlLike)
            ? gpuHub.ensureVideoTexture(source as ZenkaiGpuVideoLike)
            : null;
        if (sharedHubTex) {
          gl.bindTexture(gl.TEXTURE_2D, sharedHubTex.texture);
          if (sharedHubTex.uploaded && webglRes.allocatedWidth !== source.videoWidth) {
            webglRes.allocatedWidth = source.videoWidth;
            webglRes.allocatedHeight = source.videoHeight;
            state.textureAllocations += 1;
          }
        } else {
          gl.bindTexture(gl.TEXTURE_2D, webglRes.texture);
          if (typeof gl.pixelStorei === "function") {
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL ?? 0x9240, 0);
          }

          const canZeroRealloc =
            webglRes.isWebGL2 &&
            typeof gl.texStorage2D === "function" &&
            typeof gl.texSubImage2D === "function";

          if (canZeroRealloc) {
            if (
              webglRes.allocatedWidth !== source.videoWidth ||
              webglRes.allocatedHeight !== source.videoHeight
            ) {
              if (webglRes.allocatedWidth > 0) {
                gl.deleteTexture(webglRes.texture);
                const nextTex = gl.createTexture();
                if (!nextTex) {
                  throw new Error("Failed to allocate WebGL2 video texture");
                }
                webglRes.texture = nextTex;
                gl.bindTexture(gl.TEXTURE_2D, nextTex);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
              }
              gl.texStorage2D!(
                gl.TEXTURE_2D,
                1,
                gl.RGBA8 ?? GL_RGBA8,
                source.videoWidth,
                source.videoHeight
              );
              webglRes.allocatedWidth = source.videoWidth;
              webglRes.allocatedHeight = source.videoHeight;
              state.textureAllocations += 1;
            }
            gl.texSubImage2D!(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source);
          } else {
            if (
              webglRes.allocatedWidth !== source.videoWidth ||
              webglRes.allocatedHeight !== source.videoHeight ||
              typeof gl.texSubImage2D !== "function"
            ) {
              webglRes.allocatedWidth = source.videoWidth;
              webglRes.allocatedHeight = source.videoHeight;
              state.textureAllocations += 1;
              gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
            } else {
              gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source);
            }
          }
        }

        // Track the active video texture handle (either shared ZenkaiGpuHub texture or engine-owned texture)
        const boundVideoTexture = sharedHubTex ? sharedHubTex.texture : webglRes.texture;

        // Uniform-only QP conditioning on WebGL2 (zero extra fragment texture taps)
        const gl2Qp = computeWebGL2QpUniforms(params, qpState.severity);

        const fbTarget = gl.FRAMEBUFFER ?? GL_FRAMEBUFFER;
        const colorAtt0 = gl.COLOR_ATTACHMENT0 ?? 0x8ce0;
        const colorAtt1 = gl.COLOR_ATTACHMENT1 ?? 0x8ce1;
        const useNanoShader =
          (interactiveYieldActive || fastProfile?.shaderVariant === "nano-6tap") &&
          Boolean(webglRes.nanoProgram);

        let peakMrtReady = false;
        if (
          !useNanoShader &&
          webglRes.isWebGL2 &&
          routing.regime !== "bypass-deband" &&
          fastProfile?.shaderVariant === "lite-v2" &&
          ensurePeakMrtResources(webglRes) &&
          webglRes.peakMrtPass1Program &&
          webglRes.peakMrtPass2Program &&
          webglRes.peakMrtFbo &&
          webglRes.peakMrtResidualTex &&
          webglRes.peakMrtEdgeGateTex &&
          typeof gl.bindFramebuffer === "function" &&
          typeof gl.drawBuffers === "function"
        ) {
          const mrtW = Math.max(1, Math.ceil(outW / 2));
          const mrtH = Math.max(1, Math.ceil(outH / 2));
          const rawTexImage2D = gl.texImage2D as unknown as (
            target: number,
            level: number,
            internalformat: number,
            width: number,
            height: number,
            border: number,
            format: number,
            type: number,
            pixels: null
          ) => void;

          if (webglRes.peakMrtW !== mrtW || webglRes.peakMrtH !== mrtH) {
            gl.activeTexture(gl.TEXTURE1 ?? 0x84c1);
            gl.bindTexture(gl.TEXTURE_2D, webglRes.peakMrtResidualTex);
            rawTexImage2D.call(gl, gl.TEXTURE_2D, 0, gl.RGBA8 ?? GL_RGBA8, mrtW, mrtH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
            gl.activeTexture(gl.TEXTURE2 ?? 0x84c2);
            gl.bindTexture(gl.TEXTURE_2D, webglRes.peakMrtEdgeGateTex);
            rawTexImage2D.call(gl, gl.TEXTURE_2D, 0, gl.RGBA8 ?? GL_RGBA8, mrtW, mrtH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
            gl.bindFramebuffer(fbTarget, webglRes.peakMrtFbo);
            gl.framebufferTexture2D?.(fbTarget, colorAtt0, gl.TEXTURE_2D, webglRes.peakMrtResidualTex, 0);
            gl.framebufferTexture2D?.(fbTarget, colorAtt1, gl.TEXTURE_2D, webglRes.peakMrtEdgeGateTex, 0);
            const fbComplete = gl.FRAMEBUFFER_COMPLETE ?? 0x8cd5;
            const fbStatus =
              typeof gl.checkFramebufferStatus === "function"
                ? gl.checkFramebufferStatus(fbTarget)
                : fbComplete;
            if (fbStatus !== fbComplete) {
              gl.bindFramebuffer(fbTarget, null);
              gl.activeTexture(gl.TEXTURE0);
              webglRes.peakMrtFbo = null;
              webglRes.peakMrtW = 0;
              webglRes.peakMrtH = 0;
            } else {
              webglRes.peakMrtW = mrtW;
              webglRes.peakMrtH = mrtH;
              peakMrtReady = true;
            }
          } else {
            peakMrtReady = true;
          }
        }

        if (useNanoShader && webglRes.nanoProgram && webglRes.nanoUniforms) {
          // Interactive yield or Nano 6-tap floor: bind default FBO and draw 6-tap Nano shader
          if (typeof gl.bindFramebuffer === "function") {
            gl.bindFramebuffer(fbTarget, null);
          }
          gl.useProgram(webglRes.nanoProgram);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, boundVideoTexture);

          const nu = webglRes.nanoUniforms;
          if (nu.uVideo != null) gl.uniform1i(nu.uVideo, 0);
          if (nu.uSplitPosition != null) gl.uniform1f(nu.uSplitPosition, state.splitPosition);
          if (nu.uSharpness != null) gl.uniform1f(nu.uSharpness, params.sharpness);
          if (nu.uDebandStrength != null) gl.uniform1f(nu.uDebandStrength, params.debandStrength);
          if (nu.uDebandThreshold != null) gl.uniform1f(nu.uDebandThreshold, params.debandThreshold);
          if (nu.uRadius != null) gl.uniform1f(nu.uRadius, params.radius);
          if (nu.uTexelSize != null) gl.uniform2f(nu.uTexelSize, texelX, texelY);
          if (typeof gl.uniform4f === "function") {
            if (nu.uFitUvTransform != null) {
              gl.uniform4f(
                nu.uFitUvTransform,
                fitUv.uvScaleX,
                fitUv.uvScaleY,
                fitUv.uvOffsetX,
                fitUv.uvOffsetY
              );
            }
            if (nu.uFitVisibleBounds != null) {
              gl.uniform4f(
                nu.uFitVisibleBounds,
                fitUv.visibleMinX,
                fitUv.visibleMinY,
                fitUv.visibleMaxX,
                fitUv.visibleMaxY
              );
            }
            if (nu.uLoupeParams != null) {
              gl.uniform4f(
                nu.uLoupeParams,
                loupeConfig.x,
                loupeConfig.y,
                loupeConfig.radius,
                loupeConfig.enabled ? loupeConfig.zoom : 0
              );
            }
            if (nu.uColorMatRow0 != null) {
              gl.uniform4f(
                nu.uColorMatRow0,
                colorMatrixData[0],
                colorMatrixData[1],
                colorMatrixData[2],
                colorMatrixData[3]
              );
            }
            if (nu.uColorMatRow1 != null) {
              gl.uniform4f(
                nu.uColorMatRow1,
                colorMatrixData[4],
                colorMatrixData[5],
                colorMatrixData[6],
                colorMatrixData[7]
              );
            }
            if (nu.uColorMatRow2 != null) {
              gl.uniform4f(
                nu.uColorMatRow2,
                colorMatrixData[8],
                colorMatrixData[9],
                colorMatrixData[10],
                colorMatrixData[11]
              );
            }
          }

          gl.viewport(0, 0, outW, outH);
          const nanoLoc = webglRes.nanoPosAttrLoc ?? -1;
          if (
            webglRes.quadBuffer &&
            nanoLoc >= 0 &&
            typeof gl.bindBuffer === "function" &&
            typeof gl.enableVertexAttribArray === "function" &&
            typeof gl.vertexAttribPointer === "function"
          ) {
            gl.bindBuffer(gl.ARRAY_BUFFER ?? 0x8892, webglRes.quadBuffer);
            gl.enableVertexAttribArray(nanoLoc);
            gl.vertexAttribPointer(nanoLoc, 2, gl.FLOAT ?? 0x1406, false, 0, 0);
          }
          gl.drawArrays(gl.TRIANGLE_STRIP ?? 5, 0, 4);
          state.nanoYieldDraws = (state.nanoYieldDraws ?? 0) + 1;
        } else if (peakMrtReady && webglRes.peakMrtPass1Program && webglRes.peakMrtPass2Program && webglRes.peakMrtFbo) {
          // Phase 2 Mobile WebGL2 Peak 2-Pass MRT pipeline (cuts 3 -> 2 passes):
          //   Pass 1 (W/2 x H/2 2-MRT RGBA8):
          //     MRT0: 4-subpixel residuals (exact 128/255 bias, +-0.375 range)
          //     MRT1: folded smooth edgeConf gate + encoded gradient normal
          //   Pass 2 (Full-Res Composite):
          //     5-tap Catmull-Rom + edgeConf-gated residual + 0-SFU Luma-Guided 4:2:0->4:4:4 Chroma SR
          const mrtW = webglRes.peakMrtW!;
          const mrtH = webglRes.peakMrtH!;

          // Update 48-byte std140 UBO strictly for Peak MRT Pass 1
          if (
            webglRes.uboBuffer &&
            typeof gl.bindBuffer === "function" &&
            typeof gl.bufferSubData === "function"
          ) {
            gl.bindBuffer(gl.UNIFORM_BUFFER ?? GL_UNIFORM_BUFFER, webglRes.uboBuffer);
            gl.bufferSubData(gl.UNIFORM_BUFFER ?? GL_UNIFORM_BUFFER, 0, uniformData.subarray(0, 12));
          }

          // Pass 1: W/2 x H/2 2-MRT RGBA8
          gl.bindFramebuffer!(fbTarget, webglRes.peakMrtFbo);
          gl.drawBuffers!([colorAtt0, colorAtt1]);
          gl.viewport(0, 0, mrtW, mrtH);
          gl.useProgram(webglRes.peakMrtPass1Program);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, boundVideoTexture);
          const p1U = webglRes.peakMrtPass1Uniforms;
          if (p1U?.uVideo != null) gl.uniform1i(p1U.uVideo, 0);
          gl.drawArrays(gl.TRIANGLES, 0, 3);

          // Pass 2: Full-Res Composite directly to default FBO (null) with uniform-only QP conditioning
          gl.bindFramebuffer!(fbTarget, null);
          gl.viewport(0, 0, outW, outH);
          gl.useProgram(webglRes.peakMrtPass2Program);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, boundVideoTexture);
          gl.activeTexture(gl.TEXTURE1 ?? 0x84c1);
          gl.bindTexture(gl.TEXTURE_2D, webglRes.peakMrtResidualTex!);
          gl.activeTexture(gl.TEXTURE2 ?? 0x84c2);
          gl.bindTexture(gl.TEXTURE_2D, webglRes.peakMrtEdgeGateTex!);
          const cU = webglRes.peakMrtPass2Uniforms;
          if (cU?.uVideo != null) gl.uniform1i(cU.uVideo, 0);
          if (cU?.uResidualTex != null) gl.uniform1i(cU.uResidualTex, 1);
          if (cU?.uEdgeGateTex != null) gl.uniform1i(cU.uEdgeGateTex, 2);
          if (cU?.uSplitPosition != null) gl.uniform1f(cU.uSplitPosition, state.splitPosition);
          if (cU?.uSharpness != null) gl.uniform1f(cU.uSharpness, gl2Qp.sharpness);
          if (cU?.uRestoreStrength != null) gl.uniform1f(cU.uRestoreStrength, params.restoreStrength);
          if (cU?.uDebandStrength != null) gl.uniform1f(cU.uDebandStrength, gl2Qp.debandStrength);
          if (cU?.uDebandThreshold != null) gl.uniform1f(cU.uDebandThreshold, gl2Qp.debandThreshold);
          if (cU?.uSharpEdgeFloor != null) gl.uniform1f(cU.uSharpEdgeFloor, gl2Qp.sharpEdgeFloor);
          if (cU?.uTexelSize != null) gl.uniform2f(cU.uTexelSize, texelX, texelY);
          if (cU?.uRadius != null) gl.uniform1f(cU.uRadius, params.radius);
          if (cU?.uCamRestoreStrength != null) gl.uniform1f(cU.uCamRestoreStrength, params.camRestoreStrength);
          if (typeof gl.uniform4f === "function") {
            if (cU?.uFitUvTransform != null) {
              gl.uniform4f(
                cU.uFitUvTransform,
                fitUv.uvScaleX,
                fitUv.uvScaleY,
                fitUv.uvOffsetX,
                fitUv.uvOffsetY
              );
            }
            if (cU?.uFitVisibleBounds != null) {
              gl.uniform4f(
                cU.uFitVisibleBounds,
                fitUv.visibleMinX,
                fitUv.visibleMinY,
                fitUv.visibleMaxX,
                fitUv.visibleMaxY
              );
            }
            if (cU?.uLoupeParams != null) {
              gl.uniform4f(
                cU.uLoupeParams,
                loupeConfig.x,
                loupeConfig.y,
                loupeConfig.radius,
                loupeConfig.enabled ? loupeConfig.zoom : 0
              );
            }
            if (cU?.uColorMatRow0 != null) {
              gl.uniform4f(
                cU.uColorMatRow0,
                colorMatrixData[0],
                colorMatrixData[1],
                colorMatrixData[2],
                colorMatrixData[3]
              );
            }
            if (cU?.uColorMatRow1 != null) {
              gl.uniform4f(
                cU.uColorMatRow1,
                colorMatrixData[4],
                colorMatrixData[5],
                colorMatrixData[6],
                colorMatrixData[7]
              );
            }
            if (cU?.uColorMatRow2 != null) {
              gl.uniform4f(
                cU.uColorMatRow2,
                colorMatrixData[8],
                colorMatrixData[9],
                colorMatrixData[10],
                colorMatrixData[11]
              );
            }
          }
          gl.drawArrays(gl.TRIANGLES, 0, 3);

          // Strictly call gl.invalidateFramebuffer ONLY on offscreen MRT FBO [COLOR_ATTACHMENT0, COLOR_ATTACHMENT1], NEVER on null!
          if (typeof gl.invalidateFramebuffer === "function") {
            gl.bindFramebuffer?.(fbTarget, webglRes.peakMrtFbo);
            gl.invalidateFramebuffer(fbTarget, [colorAtt0, colorAtt1]);
          }
          gl.bindFramebuffer?.(fbTarget, null);
          gl.activeTexture(gl.TEXTURE0);
          state.liteV2PassesDispatched = (state.liteV2PassesDispatched ?? 0) + 1;
        } else {
          // Ensure default (screen) framebuffer is bound before drawing to the canvas
          if (
            webglRes.isWebGL2 &&
            webglRes.peakMrtFbo &&
            typeof gl.bindFramebuffer === "function"
          ) {
            gl.bindFramebuffer(fbTarget, null);
          }

          gl.uniform1i(webglRes.uVideo, 0);
          gl.uniform1f(webglRes.uSplitPosition, state.splitPosition);
          gl.uniform1f(webglRes.uSharpness, webglRes.isWebGL2 ? gl2Qp.sharpness : params.sharpness);
          gl.uniform1f(webglRes.uRestoreStrength, params.restoreStrength);
          gl.uniform1f(webglRes.uDebandStrength, webglRes.isWebGL2 ? gl2Qp.debandStrength : params.debandStrength);
          gl.uniform1f(webglRes.uDebandThreshold, webglRes.isWebGL2 ? gl2Qp.debandThreshold : params.debandThreshold);
          if (webglRes.uSharpEdgeFloor != null) {
            gl.uniform1f(webglRes.uSharpEdgeFloor, gl2Qp.sharpEdgeFloor);
          }
          gl.uniform2f(webglRes.uTexelSize, texelX, texelY);
          gl.uniform1f(webglRes.uRadius, params.radius);
          gl.uniform1f(webglRes.uCamRestoreStrength, params.camRestoreStrength);
          if (webglRes.uRegimeCode != null) {
            gl.uniform1f(webglRes.uRegimeCode, routing.regimeCode);
          }

          if (typeof gl.uniform4f === "function") {
            if (webglRes.uFitUvTransform != null) {
              gl.uniform4f(
                webglRes.uFitUvTransform,
                fitUv.uvScaleX,
                fitUv.uvScaleY,
                fitUv.uvOffsetX,
                fitUv.uvOffsetY
              );
            }
            if (webglRes.uFitVisibleBounds != null) {
              // (visibleMinX, visibleMinY, visibleMaxX, visibleMaxY) — unified with WGSL FitTransform
              gl.uniform4f(
                webglRes.uFitVisibleBounds,
                fitUv.visibleMinX,
                fitUv.visibleMinY,
                fitUv.visibleMaxX,
                fitUv.visibleMaxY
              );
            }
            if (webglRes.uLoupeParams != null) {
              gl.uniform4f(
                webglRes.uLoupeParams,
                loupeConfig.x,
                loupeConfig.y,
                loupeConfig.radius,
                loupeConfig.enabled ? loupeConfig.zoom : 0
              );
            }
            if (webglRes.uColorMatRow0 != null) {
              gl.uniform4f(
                webglRes.uColorMatRow0,
                colorMatrixData[0],
                colorMatrixData[1],
                colorMatrixData[2],
                colorMatrixData[3]
              );
            }
            if (webglRes.uColorMatRow1 != null) {
              gl.uniform4f(
                webglRes.uColorMatRow1,
                colorMatrixData[4],
                colorMatrixData[5],
                colorMatrixData[6],
                colorMatrixData[7]
              );
            }
            if (webglRes.uColorMatRow2 != null) {
              gl.uniform4f(
                webglRes.uColorMatRow2,
                colorMatrixData[8],
                colorMatrixData[9],
                colorMatrixData[10],
                colorMatrixData[11]
              );
            }
          }

          // Legacy scalar filter uniforms (no-op when shader returns null location)
          if (webglRes.uFilterBrightness != null) {
            gl.uniform1f(webglRes.uFilterBrightness, parsedFilter.brightness);
          }
          if (webglRes.uFilterContrast != null) {
            gl.uniform1f(webglRes.uFilterContrast, parsedFilter.contrast);
          }
          if (webglRes.uFilterSaturate != null) {
            gl.uniform1f(webglRes.uFilterSaturate, parsedFilter.saturate);
          }

          gl.viewport(0, 0, outW, outH);

          if (webglRes.isWebGL2) {
            gl.drawArrays(gl.TRIANGLES, 0, 3);
          } else {
            if (
              webglRes.quadBuffer &&
              webglRes.posAttrLoc >= 0 &&
              typeof gl.bindBuffer === "function" &&
              typeof gl.enableVertexAttribArray === "function" &&
              typeof gl.vertexAttribPointer === "function"
            ) {
              gl.bindBuffer(gl.ARRAY_BUFFER ?? 0x8892, webglRes.quadBuffer);
              gl.enableVertexAttribArray(webglRes.posAttrLoc);
              gl.vertexAttribPointer(webglRes.posAttrLoc, 2, gl.FLOAT ?? 0x1406, false, 0, 0);
            }
            gl.drawArrays(gl.TRIANGLE_STRIP ?? 5, 0, 4);
          }
        }

        if (checkFirstFrameGlError) {
          const glErr = gl.getError!();
          if (glErr !== glNoError) {
            state.lastError = `WebGL error 0x${glErr.toString(16)} during first-frame render`;
            return false;
          }
        }

        state.framesRendered += 1;
        const renderEndMs =
          typeof performance !== "undefined" && typeof performance.now === "function"
            ? performance.now()
            : Date.now();
        state.lastFrameTimeMs = Math.max(0, renderEndMs - renderStartMs);
        options.onFrameTiming?.({
          gpuTimeMs: state.lastFrameTimeMs,
          cpuTimeMs: state.lastFrameTimeMs,
          source: "raf-estimate",
        });
        if (!state.firstFrameVerified) {
          state.firstFrameVerified = true;
          emitState();
        }
        return true;
      } catch (error) {
        const msg = errorMessageOf(error);
        state.lastError = msg;
        if (isSecurityOrTaintError(error)) {
          state.tainted = true;
          state.firstFrameVerified = false;
          if (allowCssFallback) {
            state.backend = "css";
          }
          syncActiveFlag();
          emitState();
          options.onTainted?.(msg);
        } else {
          state.contextLost = true;
          state.firstFrameVerified = false;
          state.backend = allowCssFallback ? "css" : "noop";
          syncActiveFlag();
          emitState();
          options.onContextLost?.(msg);
          options.onContextRecoveryFailed?.(msg);
        }
        return false;
      }
    }

    return false;
  };

  /**
   * Synchronously renders the active video frame to the GPU canvas and copies it
   * into a 2D offscreen `<canvas>` snapshot so screenshots are never solid black
   * despite `preserveDrawingBuffer: false`.
   */
  const captureFrame = (videoOverride?: Anime4KVideoSource): HTMLCanvasElement | null => {
    if (!canvasRef || !state.active || state.backend === "css" || state.backend === "noop") {
      return null;
    }
    const ok = renderFrame(videoOverride);
    if (!ok || canvasRef.width <= 0 || canvasRef.height <= 0) {
      return null;
    }
    if (typeof document === "undefined" || typeof document.createElement !== "function") {
      return null;
    }
    try {
      const snap = document.createElement("canvas");
      snap.width = canvasRef.width;
      snap.height = canvasRef.height;
      const ctx = snap.getContext("2d");
      if (!ctx) return null;
      ctx.drawImage(canvasRef as unknown as CanvasImageSource, 0, 0, snap.width, snap.height);
      return snap;
    } catch {
      return null;
    }
  };

  /** Uniform-only preset switch (~0.001ms, zero pipeline teardown or black flash). */
  const setPreset = (preset: Anime4KPreset): void => {
    if (!isAnime4KPreset(preset)) return;
    if (state.preset === preset) return;
    state.preset = preset;
    resetTemporalHistory();
    syncActiveFlag();
    emitState();

    // On desktop-eligible WebGPU, asynchronously switch between 8ch (Auto AI) and 16ch (Crisp Modern / HQ)
    // compute pipelines & weight buffers when the user toggles presets.
    if (
      state.backend === "webgpu" &&
      webgpuRes &&
      webgpuRes.desktopRestoreEligible &&
      webgpuRes.computePipeline &&
      typeof webgpuRes.device.createComputePipelineAsync === "function"
    ) {
      const wants16ch = preset === "hq" || preset === "crisp" || preset === "ultra";
      const targetChannels: 8 | 16 = wants16ch ? 16 : 8;
      if (webgpuRes.cnnChannels !== targetChannels) {
        const res = webgpuRes;
        const token = mountToken;
        res.channelSwitchToken += 1;
        const switchToken = res.channelSwitchToken;
        const hasErrorScopes =
          typeof res.device.pushErrorScope === "function" &&
          typeof res.device.popErrorScope === "function";

        const compileChannelPipeline = async (directSwapchain: boolean): Promise<Anime4KWebGPUPipelineLike | null> => {
          if (hasErrorScopes) res.device.pushErrorScope!("validation");
          let compiled: Anime4KWebGPUPipelineLike | null = null;
          try {
            const code = buildWgslComputeShader({
              useF16: res.webgpuFeatures.f16,
              useSubgroups: res.webgpuFeatures.subgroups,
              useExternalTexture: res.computeUsesExternalTexture,
              directSwapchain,
              desktopRestore: targetChannels === 16,
              channels: targetChannels,
            });
            const mod = res.device.createShaderModule({ code });
            compiled = await res.device.createComputePipelineAsync!({
              layout: "auto",
              compute: { module: mod, entryPoint: "cs_main" },
            });
          } catch {
            compiled = null;
          }
          if (hasErrorScopes) {
            try {
              const err = await res.device.popErrorScope!();
              if (err) compiled = null;
            } catch {
              compiled = null;
            }
          }
          return compiled;
        };

        void (async () => {
          const nextCompute = await compileChannelPipeline(false);
          if (!nextCompute || token !== mountToken || webgpuRes !== res || res.channelSwitchToken !== switchToken) {
            return;
          }
          const nextDirect = res.bgra8unormStorage ? await compileChannelPipeline(true) : null;
          if (token !== mountToken || webgpuRes !== res || res.channelSwitchToken !== switchToken) {
            return;
          }
          const weightParams =
            targetChannels === 16 ? Z4KW_REPVGG_16CH_PARAMS : Z4KW_REPVGG_8CH_PARAMS;
          const weightBufferBytes = res.webgpuFeatures.f16
            ? Math.ceil(weightParams / 4) * 8
            : weightParams * 4;
          const nextWeightBuffer = res.device.createBuffer({
            size: weightBufferBytes,
            usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST,
          });
          res.weightBuffer?.destroy?.();
          res.weightBuffer = nextWeightBuffer;
          res.computePipeline = nextCompute;
          res.computeBindGroupLayout0 = nextCompute.getBindGroupLayout(0);
          res.computeBindGroupLayout1 = nextCompute.getBindGroupLayout(1);
          res.directComputePipeline = nextDirect;
          res.directBindGroupLayout0 = nextDirect ? nextDirect.getBindGroupLayout(0) : null;
          res.directBindGroupLayout1 = nextDirect ? nextDirect.getBindGroupLayout(1) : null;
          res.cnnChannels = targetChannels;
          res.computeSrcW = 0;
          res.computeSrcH = 0;
          res.staticBindGroups = [null, null];
          res.directStaticBindGroups = [null, null];
          activeWeightProfile = null;
          weightFetchRetryAfterMs = 0;
          state.cnnChannels = targetChannels;
          state.weightsLoaded = false;
          state.desktopCnnActive = false;
          resetTemporalHistory();
          emitState();
        })();
      }
    }
  };

  const setSplitPosition = (position: number): void => {
    const clamped = clampSplitPosition(position);
    if (state.splitPosition === clamped) return;
    state.splitPosition = clamped;
    emitState();
  };

  const setFitMode = (fitMode: Anime4KFitMode): void => {
    if (state.fitMode === fitMode) return;
    state.fitMode = fitMode;
    emitState();
  };

  const setLoupe = (loupe: Partial<HyperResLoupeConfig>): void => {
    loupeConfig = clampLoupeConfig({ ...loupeConfig, ...loupe });
    state.loupe = { ...loupeConfig };
    emitState();
  };

  const setFastTierProfile = (profile: FastTierShaderProfileId | undefined): void => {
    if (currentFastTierProfile === profile) return;
    currentFastTierProfile = profile;
    if (!interactiveYieldActive) {
      state.activeFastProfile = profile;
    }
    if (profile === "hyperres-2x-lite-v2" && webglRes?.isWebGL2) {
      ensurePeakMrtResources(webglRes);
    }
    emitState();
  };

  const setCalibQualityTier = (tier: "hyperres-2x" | "easu" | "fast" | null | undefined): void => {
    const normalized = tier ?? null;
    if (currentCalibQualityTier === normalized) return;
    currentCalibQualityTier = normalized;
    state.calibQualityTier = normalized;
    emitState();
  };

  const setInteractiveYield = (active: boolean): void => {
    const next = Boolean(active);
    if (interactiveYieldActive === next) return;
    interactiveYieldActive = next;
    state.interactiveYield = next;
    state.activeFastProfile = next ? "hyperres-2x-nano" : currentFastTierProfile;
    if (next) {
      resetTemporalHistory();
    }
    emitState();
  };

  const setVideoFilter = (filterCss: string | null | undefined): void => {
    const normalized = filterCss && filterCss.trim() ? filterCss.trim() : null;
    if (state.videoFilter === normalized) return;
    state.videoFilter = normalized;
    parsedFilter = parseVideoFilterCss(normalized);
    computeW3cColorMatrix3x4(parsedFilter, colorMatrixData, normalized);
    syncCssFilter();
    emitState();
  };

  const resize = (width: number, height: number): void => {
    const nextW = clampDimension(width, state.width || 1280);
    const nextH = clampDimension(height, state.height || 720);
    // Strict zero-cost early return for no-op resizes: never mutate canvas.width/height,
    // reset TELA temporal history, or fire emitState() when dimensions are unchanged.
    if (
      state.width === nextW &&
      state.height === nextH &&
      (!canvasRef || (canvasRef.width === nextW && canvasRef.height === nextH))
    ) {
      return;
    }
    state.width = nextW;
    state.height = nextH;
    state.firstFrameVerified = false;
    resetTemporalHistory();
    if (canvasRef) {
      canvasRef.width = nextW;
      canvasRef.height = nextH;
    }
    if (videoRef && videoRef.videoWidth > 0 && videoRef.videoHeight > 0) {
      const routing = selectScaleRegime(
        videoRef.videoWidth,
        videoRef.videoHeight,
        nextW,
        nextH,
        state.fitMode
      );
      state.scaleFactor = routing.scale;
      state.scaleRegime = routing.regime;
    }
    if (webglRes && !state.contextLost) {
      try {
        webglRes.gl.viewport(0, 0, nextW, nextH);
      } catch {
        // Ignore viewport errors during teardown
      }
    }
    emitState();
  };

  const resizeToStage = (
    stageWidth: number,
    stageHeight: number,
    opts?: Partial<DrsInput>
  ): DrsResult => {
    const srcWidth = opts?.srcWidth ?? (videoRef?.videoWidth || undefined);
    const srcHeight = opts?.srcHeight ?? (videoRef?.videoHeight || state.srcHeight || undefined);
    const nextCssW = Number.isFinite(stageWidth) && stageWidth > 0 ? stageWidth : 0;
    const nextCssH = Number.isFinite(stageHeight) && stageHeight > 0 ? stageHeight : 0;
    stageCssWidth = nextCssW;
    stageCssHeight = nextCssH;
    const drs = computeDrsTargetDimensions({
      stageWidth,
      stageHeight,
      ...opts,
      ...(srcWidth && srcWidth > 0 ? { srcWidth } : {}),
      ...(srcHeight && srcHeight > 0 ? { srcHeight } : {}),
    });
    const unchanged =
      state.drsBypassed === drs.bypassed &&
      state.width === drs.width &&
      state.height === drs.height &&
      (drs.bypassed ||
        !canvasRef ||
        (canvasRef.width === drs.width && canvasRef.height === drs.height));
    if (unchanged) {
      return drs;
    }
    state.drsBypassed = drs.bypassed;
    if (!drs.bypassed) {
      resize(drs.width, drs.height);
    } else {
      state.width = drs.width;
      state.height = drs.height;
    }
    syncActiveFlag();
    emitState();
    return drs;
  };

  const getState = (): Readonly<Anime4KEngineState> => ({ ...state });

  const dispose = (): void => {
    mountToken += 1;
    releaseBackendResources();
    if (canvasRef) {
      try {
        canvasRef.width = 0;
        canvasRef.height = 0;
      } catch {
        // Ignore canvas reset errors
      }
    }
    videoRef = null;
    canvasRef = null;
    state.mounted = false;
    state.active = false;
    state.firstFrameVerified = false;
    state.drsBypassed = false;
    state.backend = "noop";
    state.contextLost = false;
    state.cssFilter = null;
    emitState();
  };

  return {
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
    getState,
    dispose,
  };
}
