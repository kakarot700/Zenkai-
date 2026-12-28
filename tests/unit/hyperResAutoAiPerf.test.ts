import assert from "node:assert/strict";
import test from "node:test";
import {
  createAnime4KEngine,
  type Anime4KCanvasLike,
  type Anime4KVideoSource,
  type Anime4KWebGPUAdapterLike,
  type Anime4KWebGPUCanvasContextLike,
  type Anime4KWebGPUDeviceLike,
  type Anime4KWebGPUNavigatorGpuLike,
} from "../../src/lib/anime4kEngine.js";
import { createAnimeFrameSkipDetector } from "../../src/lib/animeFrameSkip.js";
import { createPidDrsScaleStabilizer } from "../../src/lib/useAnime4K.js";

function createMockVideo(width = 640, height = 360, currentTime = 1.0): Anime4KVideoSource {
  return { videoWidth: width, videoHeight: height, readyState: 4, currentTime };
}

function createWebGpuPerfMock(opts?: {
  features?: string[];
  canvasWidth?: number;
  canvasHeight?: number;
  adapterDesc?: string;
  isFallbackAdapter?: boolean;
  throwOnFirstDirectSwapchain?: boolean;
}) {
  const featureSet = new Set(opts?.features ?? ["shader-f16", "bgra8unorm-storage"]);
  const configuredContexts: Array<{ format: string; usage?: number }> = [];
  const createdTextures: Array<{ size: unknown; format: string; usage: number }> = [];
  let computeDispatches = 0;
  let renderDraws = 0;
  let swapchainGetCalls = 0;
  let directThrown = false;

  const device: Anime4KWebGPUDeviceLike = {
    features: { has: (f: string) => featureSet.has(f) },
    queue: {
      writeBuffer: () => {},
      copyExternalImageToTexture: () => {},
      submit: () => {},
    },
    createShaderModule: () => ({}),
    createRenderPipeline: () => ({ getBindGroupLayout: () => ({ tag: "render-bgl" }) }),
    createComputePipelineAsync: async () => ({
      getBindGroupLayout: (idx: number) => ({ tag: `compute-bgl-${idx}` }),
    }),
    createBuffer: () => ({ destroy: () => {} }),
    createTexture: (desc) => {
      createdTextures.push({ size: desc.size, format: desc.format, usage: desc.usage });
      return { createView: () => ({ tag: "tex-view" }), destroy: () => {} };
    },
    createSampler: () => ({}),
    createBindGroup: () => ({}),
    importExternalTexture: () => ({ tag: "ext-tex" }),
    createCommandEncoder: () => ({
      beginComputePass: () => ({
        setPipeline: () => {},
        setBindGroup: () => {},
        dispatchWorkgroups: () => {
          computeDispatches += 1;
        },
        end: () => {},
      }),
      beginRenderPass: () => ({
        setPipeline: () => {},
        setBindGroup: () => {},
        draw: () => {
          renderDraws += 1;
        },
        end: () => {},
      }),
      copyBufferToTexture: () => {},
      finish: () => ({}),
    }),
    destroy: () => {},
  };

  const adapter: Anime4KWebGPUAdapterLike = {
    features: { has: (f: string) => featureSet.has(f) },
    info: { description: opts?.adapterDesc ?? "NVIDIA GeForce RTX 4070", vendor: "nvidia" },
    isFallbackAdapter: opts?.isFallbackAdapter ?? false,
    requestDevice: async () => device,
  };

  const gpu: Anime4KWebGPUNavigatorGpuLike = {
    requestAdapter: async () => adapter,
    getPreferredCanvasFormat: () => "bgra8unorm",
  };

  const ctx: Anime4KWebGPUCanvasContextLike = {
    configure: (c) => {
      configuredContexts.push({ format: c.format, usage: c.usage });
    },
    getCurrentTexture: () => {
      swapchainGetCalls += 1;
      if (opts?.throwOnFirstDirectSwapchain && !directThrown) {
        directThrown = true;
        throw new Error("Swapchain STORAGE_BINDING rejected by driver");
      }
      return { createView: () => ({ tag: "swapchain-view" }) };
    },
  };

  let width = opts?.canvasWidth ?? 1280;
  let height = opts?.canvasHeight ?? 720;
  let widthMutations = 0;
  let heightMutations = 0;

  const canvas: Anime4KCanvasLike = {
    get width() {
      return width;
    },
    set width(v: number) {
      widthMutations += 1;
      width = v;
    },
    get height() {
      return height;
    },
    set height(v: number) {
      heightMutations += 1;
      height = v;
    },
    getContext: (type: string) => (type === "webgpu" ? ctx : null),
  };

  return {
    gpu,
    canvas,
    configuredContexts,
    createdTextures,
    getComputeDispatches: () => computeDispatches,
    getRenderDraws: () => renderDraws,
    getSwapchainGetCalls: () => swapchainGetCalls,
    getWidthMutations: () => widthMutations,
    getHeightMutations: () => heightMutations,
  };
}

const noopWeightsFetch = (async () => new Response(null, { status: 404 })) as unknown as typeof fetch;

test("Auto AI Perf #1 & #2: zero synchronous drawImage/getImageData readback on hot path", async () => {
  // 1. animeFrameSkip.evaluateVideo is a zero-stall no-op unless explicitly opted in
  const detector = createAnimeFrameSkipDetector();
  const fakeVideo = {} as CanvasImageSource;
  const skipped = detector.evaluateVideo(fakeVideo, { backend: "webgl2" });
  assert.equal(skipped, null, "evaluateVideo must return null without allowSyncReadback opt-in");

  // 2. engine.renderFrame() never touches document.createElement('canvas') / getImageData
  const mock = createWebGpuPerfMock({ canvasWidth: 1280, canvasHeight: 720 });
  const engine = createAnime4KEngine({
    initialPreset: "auto",
    preferredBackend: "webgpu",
    gpu: mock.gpu,
    weightsFetch: noopWeightsFetch,
  });
  await engine.mount(createMockVideo(640, 360), mock.canvas);
  for (let i = 0; i < 12; i += 1) {
    assert.equal(engine.renderFrame(createMockVideo(640, 360, 1 + i * 0.041)), true);
  }
  assert.equal(engine.getState().framesRendered, 12);
  engine.dispose();
});

test("Auto AI Perf #3: PID DRS stabilizer hysteresis, cooldown, deadband & emergency step-down", () => {
  const stab = createPidDrsScaleStabilizer();

  // First call initializes timestamp at t=1000ms
  assert.deepEqual(stab.evaluate(0.96, 8.0, 1000), { scale: 1.0, changed: false, emergency: false });

  // Deadband (< 0.08): 0.94 delta = 0.06 -> must NOT change even after 2000ms
  assert.deepEqual(stab.evaluate(0.94, 8.0, 3500), { scale: 1.0, changed: false, emergency: false });

  // Cooldown (< 1500ms): large drop to 0.80 at t=1400ms (only 400ms elapsed, 1 slow frame) -> suppressed
  stab.reset();
  stab.evaluate(1.0, 8.0, 1000);
  assert.deepEqual(stab.evaluate(0.8, 16.0, 1400), { scale: 1.0, changed: false, emergency: false });

  // Emergency step-down: >= 6 consecutive slow frames AND >= 500ms elapsed
  stab.reset();
  stab.evaluate(1.0, 8.0, 1000);
  for (let i = 0; i < 5; i += 1) {
    const r = stab.evaluate(0.8, 18.0, 1100 + i * 100);
    assert.equal(r.changed, false, `frame ${i + 1} should not trigger emergency step-down yet`);
  }
  // 6th consecutive slow frame at t=1600ms (600ms >= 500ms) -> triggers emergency step-down!
  const emergency = stab.evaluate(0.8, 18.0, 1600);
  assert.deepEqual(emergency, { scale: 0.8, changed: true, emergency: true });

  // Normal recovery requires >= 1500ms cooldown after last change (1600 -> 3100ms)
  assert.deepEqual(stab.evaluate(1.0, 6.0, 2600), { scale: 0.8, changed: false, emergency: false });
  assert.deepEqual(stab.evaluate(1.0, 6.0, 3200), { scale: 1.0, changed: true, emergency: false });
});

test("Auto AI Perf #3b: engine.resize() & resizeToStage() no-op early return avoids thrashing", async () => {
  const mock = createWebGpuPerfMock({ canvasWidth: 1280, canvasHeight: 720 });
  let stateEmits = 0;
  const engine = createAnime4KEngine({
    initialPreset: "auto",
    preferredBackend: "webgpu",
    gpu: mock.gpu,
    weightsFetch: noopWeightsFetch,
    onStateChange: () => {
      stateEmits += 1;
    },
  });
  await engine.mount(createMockVideo(640, 360), mock.canvas);
  engine.resize(1280, 720);

  const emitsBefore = stateEmits;
  const resetsBefore = engine.getState().telaResetCount ?? 0;
  const wMutBefore = mock.getWidthMutations();
  const hMutBefore = mock.getHeightMutations();

  // Calling resize() and resizeToStage() with identical dimensions must be a strict zero-cost no-op
  engine.resize(1280, 720);
  engine.resizeToStage(1280, 720, { dpr: 1, tier: "inline-desktop", srcWidth: 640, srcHeight: 360 });

  assert.equal(stateEmits, emitsBefore, "no-op resize must not call emitState()");
  assert.equal(engine.getState().telaResetCount, resetsBefore, "no-op resize must not reset TELA history");
  assert.equal(mock.getWidthMutations(), wMutBefore, "no-op resize must not mutate canvas.width");
  assert.equal(mock.getHeightMutations(), hMutBefore, "no-op resize must not mutate canvas.height");

  engine.dispose();
});

test("Auto AI Perf #4: WebGPU compute pass gated on routing.needsMicroCnn, Auto AI defaults to 8ch, and Calib-3 qualityTier wired", async () => {
  // 1:1 1080p -> 1080p (`bypass-deband`, needsMicroCnn === false) must NOT allocate 4K dstTex or dispatch compute!
  const mock1x = createWebGpuPerfMock({ canvasWidth: 1920, canvasHeight: 1080 });
  const engine1x = createAnime4KEngine({
    initialPreset: "auto",
    preferredBackend: "webgpu",
    gpu: mock1x.gpu,
    weightsFetch: noopWeightsFetch,
  });
  await engine1x.mount(createMockVideo(1920, 1080), mock1x.canvas);
  assert.equal(engine1x.getState().cnnChannels, 8, "Auto AI must default to fast 8ch CNN on desktop WebGPU");
  assert.equal(engine1x.renderFrame(createMockVideo(1920, 1080)), true);
  assert.equal(engine1x.getState().scaleRegime, "bypass-deband");
  assert.equal(mock1x.getComputeDispatches(), 0, "1:1 playback must skip heavy 2x compute pass");
  assert.equal(mock1x.createdTextures.length, 0, "1:1 playback must not allocate 4K dstTexA/B");
  assert.equal(mock1x.getRenderDraws(), 1, "1:1 playback must use lightweight 1-pass WebGPU fragment pipeline");
  engine1x.dispose();

  // Calib-3 qualityTier === "easu" or "fast" on Auto AI skips heavy Micro-CNN even at 2x scale
  const mockCalib = createWebGpuPerfMock({ canvasWidth: 1280, canvasHeight: 720 });
  const engineCalib = createAnime4KEngine({
    initialPreset: "auto",
    preferredBackend: "webgpu",
    gpu: mockCalib.gpu,
    weightsFetch: noopWeightsFetch,
  });
  await engineCalib.mount(createMockVideo(640, 360), mockCalib.canvas);
  engineCalib.setCalibQualityTier?.("easu");
  assert.equal(engineCalib.renderFrame(createMockVideo(640, 360)), true);
  assert.equal(mockCalib.getComputeDispatches(), 0, "Calib-3 easu tier must skip heavy Micro-CNN compute");
  assert.equal(mockCalib.getRenderDraws(), 1);

  engineCalib.setCalibQualityTier?.("fast");
  assert.equal(engineCalib.renderFrame(createMockVideo(640, 360)), true);
  assert.equal(mockCalib.getComputeDispatches(), 0, "Calib-3 fast tier must skip heavy Micro-CNN compute");
  assert.equal(engineCalib.getState().activeFastProfile, "hyperres-2x-fast");

  // Switching Calib-3 to hyperres-2x enables the 8ch 2x compute pass at 2x scale
  engineCalib.setCalibQualityTier?.("hyperres-2x");
  assert.equal(engineCalib.renderFrame(createMockVideo(640, 360)), true);
  assert.equal(mockCalib.getComputeDispatches(), 1, "Calib-3 hyperres-2x tier at 2x scale must dispatch compute");
  engineCalib.dispose();

  // Explicit `hq` preset on desktop-eligible WebGPU still uses 16ch
  const mockHq = createWebGpuPerfMock({ canvasWidth: 1280, canvasHeight: 720 });
  const engineHq = createAnime4KEngine({
    initialPreset: "hq",
    preferredBackend: "webgpu",
    gpu: mockHq.gpu,
    weightsFetch: noopWeightsFetch,
  });
  await engineHq.mount(createMockVideo(640, 360), mockHq.canvas);
  assert.equal(engineHq.getState().cnnChannels, 16, "Explicit hq preset on desktop dGPU uses 16ch");
  engineHq.dispose();
});

test("Auto AI Perf #5: bgra8unorm-storage skipped on fallback/SwiftShader adapter & runtime error falls back cleanly to 2-pass", async () => {
  // 1. Software / fallback adapter must skip bgra8unorm-storage completely
  const mockSw = createWebGpuPerfMock({
    features: ["shader-f16", "bgra8unorm-storage"],
    adapterDesc: "Google SwiftShader",
    isFallbackAdapter: true,
    canvasWidth: 1280,
    canvasHeight: 720,
  });
  const engineSw = createAnime4KEngine({
    initialPreset: "auto",
    preferredBackend: "webgpu",
    gpu: mockSw.gpu,
    weightsFetch: noopWeightsFetch,
  });
  await engineSw.mount(createMockVideo(640, 360), mockSw.canvas);
  assert.equal(engineSw.getState().bgra8unormStorageSupported, false);
  assert.ok(
    mockSw.configuredContexts.every((c) => ((c.usage ?? 0) & 0x08) === 0),
    "Fallback/SwiftShader adapter must never configure swapchain with STORAGE_BINDING"
  );
  engineSw.dispose();

  // 2. Runtime rejection on first direct-swapchain frame disables directSwapchain and falls back to 2-pass without dropping WebGPU
  const mockFallback = createWebGpuPerfMock({
    features: ["shader-f16", "bgra8unorm-storage"],
    canvasWidth: 1280,
    canvasHeight: 720,
    throwOnFirstDirectSwapchain: true,
  });
  const engineFb = createAnime4KEngine({
    initialPreset: "hq",
    preferredBackend: "webgpu",
    gpu: mockFallback.gpu,
    weightsFetch: noopWeightsFetch,
  });
  await engineFb.mount(createMockVideo(640, 360), mockFallback.canvas);
  assert.equal(engineFb.getState().bgra8unormStorageSupported, true);

  // First frame triggers direct-swapchain error -> recovers cleanly to 2-pass compute -> present on same frame!
  assert.equal(engineFb.renderFrame(createMockVideo(640, 360)), true);
  assert.equal(engineFb.getState().backend, "webgpu", "Must stay on WebGPU after direct-swapchain fallback");
  assert.equal(engineFb.getState().bgra8unormStorageSupported, false);
  assert.equal(engineFb.getState().directSwapchainActive, false);
  assert.equal(mockFallback.getRenderDraws(), 1, "Fallback must complete frame via 2-pass presentPipeline");
  // Swapchain reconfigured without STORAGE_BINDING
  const lastConfig = mockFallback.configuredContexts[mockFallback.configuredContexts.length - 1];
  assert.equal((lastConfig.usage ?? 0) & 0x08, 0);
  engineFb.dispose();
});
