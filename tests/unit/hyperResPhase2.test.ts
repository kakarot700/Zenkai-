import assert from "node:assert/strict";
import test from "node:test";

import {
  createAnime4KEngine,
  type Anime4KCanvasLike,
  type Anime4KVideoSource,
  type Anime4KWebGPUAdapterLike,
  type Anime4KWebGPUCanvasContextLike,
  type Anime4KWebGPUDeviceLike,
} from "../../src/lib/anime4kEngine";
import {
  ANIME4K_GLSL_FRAGMENT_SHADER,
  ANIME4K_GLSL_LITE_V2_COMPOSITE_FRAGMENT_SHADER,
  ANIME4K_GLSL_MRT_FRAGMENT_SHADER,
  ANIME4K_GLSL_PEAK_MRT_PASS1_FRAGMENT_SHADER,
  ANIME4K_GLSL_PEAK_MRT_PASS2_FRAGMENT_SHADER,
  ANIME4K_WGSL_COMPUTE_16CH_SHADER,
  ANIME4K_WGSL_COMPUTE_DIRECT_SWAPCHAIN_SHADER,
  ANIME4K_WGSL_COMPUTE_F16_SHADER,
  ANIME4K_WGSL_COMPUTE_SHADER,
  ANIME4K_WGSL_PRESENT_SHADER,
  ANIME4K_WGSL_SHADER,
  FRONTIER_16CH_WORKGROUP_SRAM_BYTES,
  FRONTIER_WORKGROUP_SRAM_BYTES,
  HYPERRES_UNIFORM_BYTES,
  HYPERRES_UNIFORM_FLOATS,
  PEAK_MRT_BIASED_ZERO,
  PEAK_MRT_RESIDUAL_RANGE,
  buildWgslComputeShader,
  decodePeakMrtResidualU8,
  encodePeakMrtResidualU8,
  evaluateVectorSdfV3,
  float32ToHalfBits,
  packHyperResUniforms,
  packWeightsToVec4F16,
} from "../../src/lib/anime4kShaders";
import {
  QP_ABR_SWITCH_DELTA_THRESH,
  QP_CLEAN_BD_EARLY_OUT_SEVERITY,
  QP_EMA_ALPHA,
  QP_SCENE_CUT_LUMA_THRESH,
  computeWebGL2QpUniforms,
  createQpConditioner,
  estimateFrameQpFromLuma,
} from "../../src/lib/qpEstimator";

const noopWeightsFetch: typeof fetch = async () => new Response(null, { status: 404 });

function createMockVideo(width = 640, height = 360, currentTime = 1.0): Anime4KVideoSource {
  return {
    videoWidth: width,
    videoHeight: height,
    readyState: 4,
    currentTime,
  };
}

function createPhase2WebGPUMock(options: {
  features?: string[];
  canvasWidth?: number;
  canvasHeight?: number;
} = {}) {
  const featureSet = new Set(options.features ?? []);
  const computeDispatches: Array<[number, number, number]> = [];
  const renderDraws: number[] = [];
  const copiesToTexture: number[] = [];
  const bufferToTextureCopies: number[] = [];
  const createdTextures: Array<{ size: unknown; format?: string; usage?: number }> = [];
  const createdBuffers: Array<{ size: number; usage: number }> = [];
  const writtenBuffers: Array<{ byteLength: number }> = [];
  const bindGroupCreations: Array<{ layout: unknown; entries: Array<{ binding: number; resource: unknown }> }> = [];
  const configuredContexts: Array<{ format: string; usage?: number }> = [];

  const group0Layout = { tag: "compute-g0" };
  const group1Layout = { tag: "compute-g1" };
  const directGroup0Layout = { tag: "direct-g0" };
  const directGroup1Layout = { tag: "direct-g1" };
  const presentLayout = { tag: "present-g0" };
  let computeCreateIdx = 0;

  const device: Anime4KWebGPUDeviceLike = {
    features: { has: (f: string) => featureSet.has(f) },
    createShaderModule: () => ({}),
    createComputePipelineAsync: async () => {
      const idx = computeCreateIdx++;
      const isDirect = idx >= 1 && featureSet.has("bgra8unorm-storage");
      return {
        getBindGroupLayout: (g: number) =>
          isDirect
            ? g === 0
              ? directGroup0Layout
              : directGroup1Layout
            : g === 0
              ? group0Layout
              : group1Layout,
      };
    },
    createRenderPipeline: () => ({
      getBindGroupLayout: () => presentLayout,
    }),
    createSampler: () => ({ tag: "sampler" }),
    createBuffer: (desc) => {
      createdBuffers.push({ size: desc.size, usage: desc.usage });
      return { destroy: () => {} };
    },
    createTexture: (desc) => {
      createdTextures.push({ size: desc.size, format: desc.format, usage: desc.usage });
      return {
        createView: () => ({ tag: `view-${desc.format ?? "rgba8"}` }),
        destroy: () => {},
      };
    },
    importExternalTexture: () => ({ tag: "ext-tex" }),
    createBindGroup: (descriptor) => {
      const d = descriptor as { layout: unknown; entries: Array<{ binding: number; resource: unknown }> };
      bindGroupCreations.push({ layout: d.layout, entries: d.entries });
      return { layout: d.layout, entries: d.entries };
    },
    createCommandEncoder: () => ({
      beginComputePass: () => ({
        setPipeline: () => {},
        setBindGroup: () => {},
        dispatchWorkgroups: (x: number, y?: number, z?: number) => {
          computeDispatches.push([x, y ?? 1, z ?? 1]);
        },
        end: () => {},
      }),
      beginRenderPass: () => ({
        setPipeline: () => {},
        setBindGroup: () => {},
        draw: (v: number) => {
          renderDraws.push(v);
        },
        end: () => {},
      }),
      copyTextureToTexture: () => {
        copiesToTexture.push(1);
      },
      copyBufferToTexture: () => {
        bufferToTextureCopies.push(1);
      },
      finish: () => ({}),
    }),
    queue: {
      writeBuffer: (_buf, _off, data) => {
        writtenBuffers.push({ byteLength: data.byteLength });
      },
      copyExternalImageToTexture: () => {},
      submit: () => {},
    },
    destroy: () => {},
  };

  const adapter: Anime4KWebGPUAdapterLike = {
    features: { has: (f: string) => featureSet.has(f) },
    requestDevice: async () => device,
  };

  const gpuCtx: Anime4KWebGPUCanvasContextLike = {
    configure: (cfg) => {
      configuredContexts.push({ format: cfg.format, usage: cfg.usage });
    },
    getCurrentTexture: () => ({
      createView: () => ({ tag: "swapchain-view" }),
    }),
  };

  const canvas: Anime4KCanvasLike = {
    width: options.canvasWidth ?? 1280,
    height: options.canvasHeight ?? 720,
    getContext: (id: string) => (id === "webgpu" ? gpuCtx : null),
  };

  return {
    gpu: {
      requestAdapter: async () => adapter,
      getPreferredCanvasFormat: () => "bgra8unorm",
    },
    canvas,
    computeDispatches,
    renderDraws,
    copiesToTexture,
    bufferToTextureCopies,
    createdTextures,
    createdBuffers,
    writtenBuffers,
    bindGroupCreations,
    configuredContexts,
    group0Layout,
    group1Layout,
    directGroup0Layout,
    directGroup1Layout,
  };
}

// ── 1. Packed 144-Byte Uniform Buffer & Vec4<f16> Weight Packing ─────────

test("Phase 2.1: 144 B (9 x vec4<f32>) HyperResUniforms strict TS <-> WGSL parity", () => {
  assert.equal(HYPERRES_UNIFORM_BYTES, 144);
  assert.equal(HYPERRES_UNIFORM_FLOATS, 36);

  const colorMatrix = new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
  ]);
  const buf = packHyperResUniforms({
    splitPosition: 0.5,
    sharpness: 0.72,
    restoreStrength: 0.45,
    debandStrength: 0.28,
    debandThreshold: 0.018,
    texelSizeX: 1 / 1280,
    texelSizeY: 1 / 720,
    radius: 1.0,
    camRestoreStrength: 0.25,
    scaleFactor: 2.0,
    regimeCode: 1,
    flags: 15,
    colorMatrix,
    qpSeverity: 0.62,
    qpDeblockGain: 0.34,
    qpDeringGain: 0.28,
    sharpEdgeFloor: 0.04,
    lumaStrideWords: 320,
    sceneCutThresh: 0.14,
    temporalBlendMax: 0.22,
    frameParity: 1,
    srcWidth: 1280,
    srcHeight: 720,
    dstWidth: 2560,
    dstHeight: 1440,
  });

  // Verify exact vec4 slot alignment
  assert.equal(buf.length, HYPERRES_UNIFORM_FLOATS);
  assert.equal(buf.byteLength, HYPERRES_UNIFORM_BYTES);
  assert.ok(Math.abs(buf[0] - 0.5) < 1e-6); // splitPosition
  assert.ok(Math.abs(buf[1] - 0.72) < 1e-6); // sharpness
  assert.ok(Math.abs(buf[2] - 0.45) < 1e-6); // restoreStrength
  assert.ok(Math.abs(buf[5] - 1 / 1280) < 1e-7); // texelSizeX
  assert.ok(Math.abs(buf[6] - 1 / 720) < 1e-7); // texelSizeY
  assert.equal(buf[11], 15); // flags
  assert.equal(buf[12], 1); // colorMatrix[0]
  assert.ok(Math.abs(buf[24] - 0.62) < 1e-6); // qpSeverity
  assert.ok(Math.abs(buf[25] - 0.34) < 1e-6); // qpDeblockGain
  assert.equal(buf[28], 320); // lumaStrideWords
  assert.equal(buf[31], 1); // frameParity
  assert.equal(buf[34], 2560); // dstWidth
  assert.equal(buf[35], 1440); // dstHeight

  // WGSL compute, present, and fragment shaders all use the exact 9 x vec4<f32> HyperResUniforms struct
  for (const wgsl of [ANIME4K_WGSL_COMPUTE_SHADER, ANIME4K_WGSL_PRESENT_SHADER, ANIME4K_WGSL_SHADER]) {
    assert.ok(wgsl.includes("struct HyperResUniforms"));
    assert.ok(wgsl.includes("v6: vec4<f32>") || wgsl.includes("qpSeverity"));
    assert.ok(wgsl.includes("v7: vec4<f32>") || wgsl.includes("frameParity"));
    assert.ok(wgsl.includes("v8: vec4<f32>") || wgsl.includes("dstWidth"));
  }
});

test("Phase 2.2: FP16 vec4<f16> weight packing (50% bandwidth) & dead 512 B sramTensor removed", () => {
  // Known IEEE-754 half-float encodings
  assert.equal(float32ToHalfBits(0.0), 0x0000);
  assert.equal(float32ToHalfBits(1.0), 0x3c00);
  assert.equal(float32ToHalfBits(-2.0), 0xc000);
  assert.equal(float32ToHalfBits(0.5), 0x3800);

  const f32 = new Float32Array([0.0, 1.0, -2.0, 0.5, 0.25]);
  const packed = packWeightsToVec4F16(f32);
  // 5 elements -> padded to 8 elements (2 x vec4<f16>) = 16 bytes
  assert.equal(packed.length, 8);
  assert.equal(packed.byteLength, 16);
  assert.equal(packed[0], 0x0000);
  assert.equal(packed[1], 0x3c00);
  assert.equal(packed[2], 0xc000);
  assert.equal(packed[3], 0x3800);
  assert.equal(packed[4], 0x3400); // 0.25
  assert.equal(packed[5], 0x0000); // zero padding

  // Large 1284-param RepVGG-8ch weight pack is exactly 50% byte size vs FP32
  const w8 = new Float32Array(1284);
  const packed8 = packWeightsToVec4F16(w8);
  assert.equal(packed8.byteLength, w8.byteLength / 2);

  // WGSL FP16 shader uses array<vec4<f16>> and SIMD dot(), while f32 fallback stays intact
  assert.ok(ANIME4K_WGSL_COMPUTE_F16_SHADER.includes("array<vec4<f16>>"));
  assert.ok(ANIME4K_WGSL_COMPUTE_F16_SHADER.includes("dot("));
  assert.ok(ANIME4K_WGSL_COMPUTE_SHADER.includes("array<f32>"));

  // Dead 512 B sramTensor must be completely removed from all compute shaders
  assert.equal(ANIME4K_WGSL_COMPUTE_SHADER.includes("sramTensor"), false);
  assert.equal(ANIME4K_WGSL_COMPUTE_16CH_SHADER.includes("sramTensor"), false);
  assert.equal(ANIME4K_WGSL_COMPUTE_F16_SHADER.includes("sramTensor"), false);

  // Workgroup SRAM budget must stay <= 16 KB
  assert.ok(FRONTIER_WORKGROUP_SRAM_BYTES <= 16384);
  assert.ok(FRONTIER_16CH_WORKGROUP_SRAM_BYTES <= 16384);
});

// ── 2. Vector-SDF v3 Cel-Ink Line Reconstruction ─────────────────────────

test("Phase 2.3: Vector-SDF v3 fixes all 4 Hessian-Valley bugs across WGSL & GLSL3", () => {
  // Bug 1 + 2 + 3: 45-degree diagonal dark ink valley (y = x) with symmetric center (∇Y = 0)
  // Grid:
  //   0.9  0.9  0.1
  //   0.9  0.1  0.9
  //   0.1  0.9  0.9
  const diagValley = evaluateVectorSdfV3(
    0.9, 0.9, 0.1,
    0.9, 0.1, 0.9,
    0.1, 0.9, 0.9,
    0.8
  );

  // Rank-2 4-quadrant structure tensor must yield a non-degenerate normal even though central ∇Y == 0
  const nLen = Math.hypot(diagValley.nx, diagValley.ny);
  assert.ok(Math.abs(nLen - 1.0) < 1e-2, `normal must be unit length, got ${nLen}`);

  // Tangent must be strictly orthogonal to normal (dot(N, T) == 0)
  const ntDot = diagValley.nx * diagValley.tx + diagValley.ny * diagValley.ty;
  assert.ok(Math.abs(ntDot) < 1e-5, `tangent must be orthogonal to normal, dot=${ntDot}`);

  // Cross-derivative dxy must be non-zero on a 45° diagonal line, giving strong valley curvature
  assert.ok(diagValley.hessianNormal > 0.5, `expected strong diagonal valley curvature, got ${diagValley.hessianNormal}`);

  // Bug 4: Halo-free clamp guarantees reconstructedY stays strictly within [minLocalY, maxLocalY]
  assert.ok(diagValley.reconstructedY >= diagValley.minLocalY - 1e-6);
  assert.ok(diagValley.reconstructedY <= diagValley.maxLocalY + 1e-6);

  // Flat cel interior -> zero valley curvature and zero reconstruction perturbation
  const flatPatch = evaluateVectorSdfV3(
    0.7, 0.7, 0.7,
    0.7, 0.7, 0.7,
    0.7, 0.7, 0.7,
    0.8
  );
  assert.equal(flatPatch.hessianNormal, 0);
  assert.ok(Math.abs(flatPatch.reconstructedY - 0.7) < 1e-6);

  // Verify all 4 fixes are present in WGSL compute, WGSL fragment, and GLSL3 fragment shaders
  for (const [name, src] of [
    ["WGSL compute", ANIME4K_WGSL_COMPUTE_SHADER],
    ["WGSL fragment", ANIME4K_WGSL_SHADER],
    ["GLSL3 fragment", ANIME4K_GLSL_FRAGMENT_SHADER],
  ] as const) {
    assert.ok(src.includes("2.0 * nx * ny * dxy"), `${name} must include full 2*nx*ny*dxy cross-derivative`);
    assert.ok(src.includes("minLocalY") && src.includes("maxLocalY"), `${name} must include halo-free [minLocalY, maxLocalY] clamp`);
    assert.ok(
      src.includes("dirTan") || src.includes("dirBlend"),
      `${name} must blend along the orthogonal edge tangent`
    );
  }
});

// ── 3. Halftone-Immune Strided Mod-8 QP Estimator & Conditioner ──────────

test("Phase 2.4: Halftone-Immune Mod-8 QP estimator detects CRF-28 blockiness with 0 halftone false positives", () => {
  const W = 128;
  const H = 128;

  // Case A: Clean Blu-ray smooth gradient -> severity < 0.08 (triggers clean-BD early-out)
  const cleanBd = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      cleanBd[y * W + x] = Math.round(((x + y) / (W + H)) * 200 + 20);
    }
  }
  const cleanRes = estimateFrameQpFromLuma(cleanBd, W, H);
  assert.ok(
    cleanRes.rawSeverity < QP_CLEAN_BD_EARLY_OUT_SEVERITY,
    `clean BD severity must be < ${QP_CLEAN_BD_EARLY_OUT_SEVERITY}, got ${cleanRes.rawSeverity}`
  );

  // Case B: Periodic 2x2 manga screentone / halftone dots -> excess8 == 0, 0 false positives!
  const halftone = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      halftone[y * W + x] = (x % 2 === 0 && y % 2 === 0) ? 40 : 215;
    }
  }
  const halftoneRes = estimateFrameQpFromLuma(halftone, W, H);
  assert.equal(halftoneRes.excess8, 0, "periodic 2x2 halftone must have zero mod-8 boundary excess");
  assert.ok(
    halftoneRes.rawSeverity < QP_CLEAN_BD_EARLY_OUT_SEVERITY,
    `halftone must produce 0 false positives (< ${QP_CLEAN_BD_EARLY_OUT_SEVERITY}), got ${halftoneRes.rawSeverity}`
  );

  // Case C: Heavy CRF-28 8x8 macroblock quantization -> strong mod-8 step excess, high severity
  const crf28 = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const bx = Math.floor(x / 8);
      const by = Math.floor(y / 8);
      const blockVal = 40 + (((bx * 37 + by * 53) % 7) * 28);
      crf28[y * W + x] = blockVal;
    }
  }
  const crfRes = estimateFrameQpFromLuma(crf28, W, H);
  assert.ok(crfRes.excess8 > 0.05, `CRF-28 must have positive excess8, got ${crfRes.excess8}`);
  assert.ok(crfRes.rawSeverity >= 0.3, `CRF-28 severity must be >= 0.30, got ${crfRes.rawSeverity}`);

  // Case D: Temporal EMA alpha = 0.22 with instant reset on scene cut (|ΔY| > 0.12) & ABR switch (|ΔQP| > 5.0)
  assert.equal(QP_EMA_ALPHA, 0.22);
  assert.equal(QP_SCENE_CUT_LUMA_THRESH, 0.12);
  assert.equal(QP_ABR_SWITCH_DELTA_THRESH, 5.0);

  const cond = createQpConditioner();
  const s1 = cond.updateFromLuma(cleanBd, W, H);
  assert.equal(s1.severity, cleanRes.rawSeverity);
  assert.equal(s1.deblockGain, 0); // clean BD early-out

  // Small gradual drift -> mild 8x8 step (same mean luma, small ΔQP <= 5.0) smoothed by EMA alpha = 0.22
  const mildBlock = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const bx = Math.floor(x / 8);
      const by = Math.floor(y / 8);
      const base = Math.round(((x + y) / (W + H)) * 200 + 20);
      const step = ((bx + by) % 2 === 0 ? 1 : 0);
      mildBlock[y * W + x] = Math.max(0, Math.min(255, base + step));
    }
  }
  const mildEst = estimateFrameQpFromLuma(mildBlock, W, H);
  const s2 = cond.updateFromLuma(mildBlock, W, H);
  assert.equal(s2.sceneCutReset, false);
  assert.equal(s2.abrSwitchReset, false);
  const expectedEma = cleanRes.rawSeverity + 0.22 * (mildEst.rawSeverity - cleanRes.rawSeverity);
  assert.ok(Math.abs(s2.severity - expectedEma) < 1e-4);

  // Scene cut (|ΔY| > 0.12): bright white frame -> instant reset
  const brightScene = new Uint8Array(W * H).fill(245);
  const s3 = cond.updateFromLuma(brightScene, W, H);
  assert.equal(s3.sceneCutReset, true);

  // ABR bitrate switch (|ΔQP| > 5.0 with same mean luma as crf28):
  // First settle on a clean frame with the same mean luma as crf28
  const sameMeanClean = new Uint8Array(W * H).fill(Math.round(crfRes.meanLuma * 255));
  cond.updateFromLuma(sameMeanClean, W, H);
  const s4 = cond.updateFromLuma(crf28, W, H);
  assert.equal(s4.abrSwitchReset, true);
  assert.ok(Math.abs(s4.severity - crfRes.rawSeverity) < 1e-5);

  // WebGL2 uniform-only conditioning: increases deband & edge floor, dials back sharpness on heavy QP
  const baseUniforms = { sharpness: 0.72, debandStrength: 0.25, debandThreshold: 0.018 };
  const uClean = computeWebGL2QpUniforms(baseUniforms, 0.02);
  const uHeavy = computeWebGL2QpUniforms(baseUniforms, 0.85);
  assert.ok(uHeavy.debandStrength > uClean.debandStrength);
  assert.ok(uHeavy.sharpEdgeFloor > uClean.sharpEdgeFloor);
  assert.ok(uHeavy.sharpness < uClean.sharpness);
});

// ── 4. WebGPU Direct Swapchain, Ping-Pong Zero-Copy, Cached @group(0) & RH-TSR ──

test("Phase 2.5: WebGPU 1-pass direct bgra8unorm-storage swapchain, fallback on split/loupe/crop, and zero-copy ping-pong", async () => {
  const mock = createPhase2WebGPUMock({
    features: ["shader-f16", "bgra8unorm-storage"],
    canvasWidth: 1280,
    canvasHeight: 720,
  });

  const engine = createAnime4KEngine({
    initialPreset: "hq",
    preferredBackend: "webgpu",
    gpu: mock.gpu,
    weightsFetch: noopWeightsFetch,
  });

  const backend = await engine.mount(createMockVideo(640, 360), mock.canvas);
  assert.equal(backend, "webgpu");
  assert.equal(engine.getState().bgra8unormStorageSupported, true);

  // Swapchain must be configured with STORAGE_BINDING | RENDER_ATTACHMENT (0x18)
  assert.ok(mock.configuredContexts.some((c) => ((c.usage ?? 0) & 0x08) !== 0));

  // Frame 1: canvas === 2x (1280x720), no split/loupe/crop -> 1-pass direct swapchain (0 renderDraws!)
  assert.equal(engine.renderFrame(), true);
  assert.equal(engine.getState().directSwapchainActive, true);
  assert.equal(engine.getState().directSwapchainDispatches, 1);
  assert.equal(mock.renderDraws.length, 0, "1-pass direct swapchain must skip presentPipeline");
  assert.equal(mock.copiesToTexture.length, 0, "must perform 0 copyTextureToTexture calls");
  assert.equal(engine.getState().pingPongSwaps, 1);

  // Verify Hybrid RH-TSR textures were lazily allocated on first compute frame:
  // rgba16float 1/2x LR latentA/B and r8unorm 1x LR prevLuma
  assert.ok(
    mock.createdTextures.some(
      (t) => t.format === "rgba16float" && Array.isArray(t.size) && t.size[0] === 320 && t.size[1] === 180
    ),
    "must allocate 1/2x LR rgba16float latentA/B textures"
  );
  assert.ok(
    mock.createdTextures.some(
      (t) => t.format === "r8unorm" && Array.isArray(t.size) && t.size[0] === 640 && t.size[1] === 360
    ),
    "must allocate 1x LR r8unorm prevLuma texture"
  );

  // Verify 144 B uniform buffer writes
  assert.ok(mock.writtenBuffers.some((w) => w.byteLength === HYPERRES_UNIFORM_BYTES));

  // Frame 2: cached @group(0) must NOT be recreated across frames
  const g0CountAfterFrame1 = mock.bindGroupCreations.filter(
    (b) => b.layout === mock.group0Layout || b.layout === mock.directGroup0Layout
  ).length;
  assert.equal(engine.renderFrame(), true);
  const g0CountAfterFrame2 = mock.bindGroupCreations.filter(
    (b) => b.layout === mock.group0Layout || b.layout === mock.directGroup0Layout
  ).length;
  assert.equal(g0CountAfterFrame2, g0CountAfterFrame1, "@group(0) bind groups must be cached across frames");

  // Enabling split-screen must automatically fall back to 2-pass presentPipeline
  engine.setSplitPosition(0.5);
  assert.equal(engine.renderFrame(), true);
  assert.equal(engine.getState().directSwapchainActive, false);
  assert.equal(mock.renderDraws.length, 1);

  // Disabling split-screen (splitPosition === 0 -> 100% upscaled) restores 1-pass direct swapchain
  engine.setSplitPosition(0);
  assert.equal(engine.renderFrame(), true);
  assert.equal(engine.getState().directSwapchainActive, true);
  assert.equal(mock.renderDraws.length, 1);

  // Enabling 4x loupe falls back to 2-pass presentPipeline
  engine.setLoupe?.({ enabled: true, x: 0.5, y: 0.5, radius: 0.14, zoom: 4 });
  assert.equal(engine.renderFrame(), true);
  assert.equal(engine.getState().directSwapchainActive, false);
  assert.equal(mock.renderDraws.length, 2);

  // Direct swapchain WGSL variant declares bgra8unorm write-only storage texture
  assert.ok(ANIME4K_WGSL_COMPUTE_DIRECT_SWAPCHAIN_SHADER.includes("texture_storage_2d<bgra8unorm, write>"));
  assert.ok(buildWgslComputeShader({ directSwapchain: true, useF16: true }).includes("texture_storage_2d<bgra8unorm, write>"));

  engine.dispose();
});

// ── 5. WebGL2 Peak 2-Pass MRT Exact-Zero Bias & 0-SFU Invariants ─────────

test("Phase 2.6: WebGL2 Peak 2-Pass MRT exact 128/255 zero bias, +/-0.375 range, and 0-SFU GLSL3", () => {
  assert.equal(PEAK_MRT_BIASED_ZERO, 128 / 255);
  assert.equal(PEAK_MRT_RESIDUAL_RANGE, 0.375);

  // Exact zero residual encodes to 128/255 and decodes back to 0.000000 LSB DC drift
  assert.equal(encodePeakMrtResidualU8(0), 128);
  assert.equal(decodePeakMrtResidualU8(128), 0);

  // Symmetric clamping around 128/255 (±127 levels -> [1..255]) at +/-0.375 extremes
  assert.equal(encodePeakMrtResidualU8(0.375), 255);
  assert.equal(encodePeakMrtResidualU8(-0.375), 1);
  assert.ok(Math.abs(decodePeakMrtResidualU8(255) - 0.375) < 0.004);
  assert.ok(Math.abs(decodePeakMrtResidualU8(1) + 0.375) < 0.004);

  // Pass 1 & Pass 2 aliases & 0-SFU invariants
  assert.equal(ANIME4K_GLSL_PEAK_MRT_PASS1_FRAGMENT_SHADER, ANIME4K_GLSL_MRT_FRAGMENT_SHADER);
  assert.equal(ANIME4K_GLSL_PEAK_MRT_PASS2_FRAGMENT_SHADER, ANIME4K_GLSL_LITE_V2_COMPOSITE_FRAGMENT_SHADER);

  const sfuRe = /\b(exp|sin|cos|pow|atan|tan|log)\s*\(/;
  assert.doesNotMatch(ANIME4K_GLSL_PEAK_MRT_PASS1_FRAGMENT_SHADER, sfuRe);
  assert.doesNotMatch(ANIME4K_GLSL_PEAK_MRT_PASS2_FRAGMENT_SHADER, sfuRe);
  assert.ok(ANIME4K_GLSL_PEAK_MRT_PASS1_FRAGMENT_SHADER.includes("128.0 / 255.0"));
  assert.ok(ANIME4K_GLSL_PEAK_MRT_PASS2_FRAGMENT_SHADER.includes("128.0 / 255.0"));
  assert.ok(ANIME4K_GLSL_PEAK_MRT_PASS2_FRAGMENT_SHADER.includes("sampleCatmullRom5"));
  assert.ok(ANIME4K_GLSL_PEAK_MRT_PASS2_FRAGMENT_SHADER.includes("uEdgeGateTex"));
});
