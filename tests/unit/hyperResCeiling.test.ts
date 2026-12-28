import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { resolve } from "node:path";
import {
  ANIME4K_GLSL_FRAGMENT_SHADER,
  ANIME4K_GLSL_LITE_V2_COMPOSITE_FRAGMENT_SHADER,
  ANIME4K_GLSL_LITE_V2_RESIDUAL_FRAGMENT_SHADER,
  ANIME4K_GLSL_LITE_V2_TILEGATE_FRAGMENT_SHADER,
  ANIME4K_GLSL1_FAST_12TAP_FRAGMENT_SHADER,
  ANIME4K_GLSL1_NANO_6TAP_FRAGMENT_SHADER,
  ANIME4K_WGSL_COMPUTE_SHADER,
  ANIME4K_WGSL_COMPUTE_EXTERNAL_SHADER,
  ANIME4K_WGSL_COMPUTE_F16_SHADER,
  ANIME4K_WGSL_COMPUTE_SUBGROUPS_SHADER,
  ANIME4K_WGSL_COMPUTE_F16_SUBGROUPS_SHADER,
  ANIME4K_WGSL_PRESENT_SHADER,
  ANIME4K_WGSL_SHADER,
  buildWgslComputeShader,
} from "../../src/lib/anime4kShaders.js";
import {
  createAnime4KEngine,
  type Anime4KCanvasLike,
  type Anime4KVideoSource,
  type Anime4KWebGPUNavigatorGpuLike,
} from "../../src/lib/anime4kEngine.js";
import {
  Z4KW_V2_DESKTOP_PARAMS,
  Z4KW_V2_FRONTIER_PARAMS,
  Z4KW_V2_LITE_PARAMS,
  canLoadDesktopWeights,
  isDesktopOnlyWeightProfile,
  parseZ4kwWeights,
} from "../../src/lib/hyperResWeights.js";
import { runCalib3, readCachedCalib3 } from "../../src/lib/hyperResCalib.js";
import { applyThermalDrsRungDrop } from "../../src/lib/useAnime4K.js";
import { evaluateThermalLadder5Step } from "../../src/lib/deviceGovernor.js";

const ROOT = resolve(process.cwd());

function createMockVideo(w = 640, h = 360, currentTime = 1.0): Anime4KVideoSource {
  return {
    videoWidth: w,
    videoHeight: h,
    readyState: 4,
    currentTime,
  };
}

function createFullWebGPUMock(opts?: {
  features?: string[];
  adapterArch?: string;
  adapterDesc?: string;
  failExternalComputeValidation?: boolean;
  failF16Validation?: boolean;
}) {
  const computeDispatches: Array<[number, number, number]> = [];
  const renderDraws: number[] = [];
  const createdTextures: Array<{ size: readonly [number, number] | readonly [number, number, number] | { width: number; height: number }; usage: number }> = [];
  const copiesToHistory: number[] = [];
  const externalImports: number[] = [];
  const copyExternalCalls: number[] = [];
  const shaderCodes: string[] = [];
  let pendingValidationError: string | null = null;
  let inErrorScope = false;

  const featureSet = new Set(opts?.features ?? []);
  const device = {
    features: featureSet,
    queue: {
      writeBuffer: () => {},
      copyExternalImageToTexture: () => {
        copyExternalCalls.push(1);
      },
      submit: () => {},
    },
    createShaderModule: ({ code }: { code: string }) => {
      shaderCodes.push(code);
      if (inErrorScope && code.includes("@compute")) {
        if (opts?.failExternalComputeValidation && code.includes("texture_external")) {
          pendingValidationError = "texture_external not supported in compute";
        }
        if (opts?.failF16Validation && code.includes("enable f16;")) {
          pendingValidationError = "f16 shader validation failed";
        }
      }
      return { code };
    },
    createRenderPipeline: () => ({
      getBindGroupLayout: () => ({}),
    }),
    createComputePipelineAsync: async () => ({
      getBindGroupLayout: () => ({}),
    }),
    createBuffer: () => ({ destroy: () => {} }),
    createTexture: (desc: {
      size: readonly [number, number] | readonly [number, number, number] | { width: number; height: number };
      format: string;
      usage: number;
    }) => {
      createdTextures.push({ size: desc.size, usage: desc.usage });
      return {
        createView: () => ({ viewOf: desc.size }),
        destroy: () => {},
      };
    },
    createSampler: () => ({}),
    importExternalTexture: () => {
      externalImports.push(1);
      return { kind: "external" };
    },
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({
      beginComputePass: () => ({
        setPipeline: () => {},
        setBindGroup: () => {},
        dispatchWorkgroups: (x: number, y = 1, z = 1) => {
          computeDispatches.push([x, y, z]);
        },
        end: () => {},
      }),
      beginRenderPass: () => ({
        setPipeline: () => {},
        setBindGroup: () => {},
        draw: (count: number) => {
          renderDraws.push(count);
        },
        end: () => {},
      }),
      copyTextureToTexture: () => {
        copiesToHistory.push(1);
      },
      finish: () => ({}),
    }),
    pushErrorScope: () => {
      inErrorScope = true;
      pendingValidationError = null;
    },
    popErrorScope: async () => {
      inErrorScope = false;
      const err = pendingValidationError;
      pendingValidationError = null;
      return err ? { message: err } : null;
    },
    destroy: () => {},
  };

  const gpu: Anime4KWebGPUNavigatorGpuLike = {
    getPreferredCanvasFormat: () => "bgra8unorm",
    requestAdapter: async () => ({
      features: featureSet,
      info: {
        architecture: opts?.adapterArch ?? "rdna3",
        description: opts?.adapterDesc ?? "AMD Radeon RX 7900 XT",
      },
      requestDevice: async () => device,
    }),
  };

  const canvas: Anime4KCanvasLike = {
    width: 1280,
    height: 720,
    getContext: (id: string) =>
      id === "webgpu"
        ? {
            configure: () => {},
            unconfigure: () => {},
            getCurrentTexture: () => ({ createView: () => ({}) }),
          }
        : null,
  };

  return {
    gpu,
    canvas,
    device,
    computeDispatches,
    renderDraws,
    createdTextures,
    copiesToHistory,
    externalImports,
    copyExternalCalls,
    shaderCodes,
  };
}

function createTrackingWebGL2Canvas() {
  const usedPrograms: string[] = [];
  const drawnModes: number[] = [];
  const boundFbos: Array<unknown | null> = [];
  const invalidated: Array<{ fbo: unknown | null; attachments: number[] }> = [];
  let currentFbo: unknown | null = null;
  let progSeq = 0;

  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    TEXTURE_2D: 0x0de1,
    TEXTURE0: 0x84c0,
    TEXTURE1: 0x84c1,
    TEXTURE2: 0x84c2,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    LINEAR: 0x2601,
    NEAREST: 0x2600,
    CLAMP_TO_EDGE: 0x812f,
    RGBA: 0x1908,
    RGBA8: 0x8058,
    UNSIGNED_BYTE: 0x1401,
    TRIANGLES: 0x0004,
    TRIANGLE_STRIP: 0x0005,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    FLOAT: 0x1406,
    UNIFORM_BUFFER: 0x8a11,
    DYNAMIC_DRAW: 0x88e8,
    FRAMEBUFFER: 0x8d40,
    COLOR_ATTACHMENT0: 0x8ce0,
    COLOR_ATTACHMENT1: 0x8ce1,
    NO_ERROR: 0,
    createShader: (type: number) => ({ type, src: "" }),
    shaderSource: (shader: { src: string }, src: string) => {
      shader.src = src;
    },
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => "",
    deleteShader: () => {},
    createProgram: () => ({ id: `prog-${++progSeq}`, label: "" }),
    attachShader: (prog: { label: string }, shader: { type: number; src: string }) => {
      if (shader.type === 0x8b30) {
        if (shader.src.includes("mrtEdgeGate")) prog.label = "peak-mrt-pass1";
        else if (shader.src.includes("uEdgeGateTex") && shader.src.includes("uResidualTex")) prog.label = "peak-mrt-pass2";
        else if (shader.src.includes("tileGateOut")) prog.label = "lite-tilegate";
        else if (shader.src.includes("uTileGate") && shader.src.includes("uResidualTex")) prog.label = "lite-composite";
        else if (shader.src.includes("uTileGate")) prog.label = "lite-residual";
        else if (shader.src.includes("Nano") || shader.src.includes("gl_FragColor")) prog.label = "nano-6tap";
        else prog.label = "main-glsl3";
      }
    },
    linkProgram: () => {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => "",
    deleteProgram: () => {},
    useProgram: (prog: { label: string } | null) => {
      usedPrograms.push(prog ? prog.label : "null");
    },
    getUniformLocation: (_prog: unknown, name: string) => ({ name }),
    getUniformBlockIndex: () => 0,
    uniformBlockBinding: () => {},
    bindBufferBase: () => {},
    bufferSubData: () => {},
    getAttribLocation: () => 0,
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    createBuffer: () => ({}),
    bindBuffer: () => {},
    bufferData: () => {},
    deleteBuffer: () => {},
    uniform1i: () => {},
    uniform1f: () => {},
    uniform2f: () => {},
    uniform4f: () => {},
    createTexture: () => ({}),
    activeTexture: () => {},
    bindTexture: () => {},
    texParameteri: () => {},
    texStorage2D: () => {},
    texSubImage2D: () => {},
    texImage2D: () => {},
    deleteTexture: () => {},
    pixelStorei: () => {},
    getError: () => 0,
    createFramebuffer: () => ({ fboId: Math.random() }),
    bindFramebuffer: (_t: number, fbo: unknown | null) => {
      currentFbo = fbo;
      boundFbos.push(fbo);
    },
    framebufferTexture2D: () => {},
    drawBuffers: () => {},
    invalidateFramebuffer: (_t: number, attachments: number[]) => {
      invalidated.push({ fbo: currentFbo, attachments });
    },
    deleteFramebuffer: () => {},
    viewport: () => {},
    drawArrays: (mode: number) => {
      drawnModes.push(mode);
    },
    isContextLost: () => false,
  };

  const canvas: Anime4KCanvasLike = {
    width: 1280,
    height: 720,
    getContext: (id: string) => (id === "webgl2" ? gl : null),
  };

  return { canvas, gl, usedPrograms, drawnModes, boundFbos, invalidated };
}

const noopWeightsFetch: typeof fetch = async () =>
  new Response(null, { status: 404 });

test("Pass 4: Z4KW v2 weight packs parse cleanly with CRC32 and <= 25 KB gzipped mobile payload", () => {
  const lite = readFileSync(resolve(ROOT, "public/weights/hyperres-lite-v2.z4kw.bin"));
  const frontier = readFileSync(resolve(ROOT, "public/weights/hyperres-frontier-v2.z4kw.bin"));
  const desktop = readFileSync(resolve(ROOT, "public/weights/hyperres-desktop-v2.z4kw.bin"));

  const parsedLite = parseZ4kwWeights(lite.buffer.slice(lite.byteOffset, lite.byteOffset + lite.byteLength));
  const parsedFrontier = parseZ4kwWeights(
    frontier.buffer.slice(frontier.byteOffset, frontier.byteOffset + frontier.byteLength)
  );
  const parsedDesktop = parseZ4kwWeights(
    desktop.buffer.slice(desktop.byteOffset, desktop.byteOffset + desktop.byteLength)
  );

  assert.equal(parsedLite.version, 2);
  assert.equal(parsedLite.paramCount, Z4KW_V2_LITE_PARAMS);
  assert.equal(parsedLite.float32.length, Z4KW_V2_LITE_PARAMS);
  assert.equal(parsedLite.float16.length, Z4KW_V2_LITE_PARAMS);

  assert.equal(parsedFrontier.version, 2);
  assert.equal(parsedFrontier.paramCount, Z4KW_V2_FRONTIER_PARAMS);
  assert.equal(parsedFrontier.float32.length, Z4KW_V2_FRONTIER_PARAMS);
  assert.equal(parsedFrontier.float16.length, Z4KW_V2_FRONTIER_PARAMS);

  assert.equal(parsedDesktop.version, 2);
  assert.equal(parsedDesktop.paramCount, Z4KW_V2_DESKTOP_PARAMS);
  assert.equal(parsedDesktop.float32.length, Z4KW_V2_DESKTOP_PARAMS);
  assert.equal(parsedDesktop.float16.length, Z4KW_V2_DESKTOP_PARAMS);

  const mobileGzBytes = gzipSync(lite).byteLength + gzipSync(frontier).byteLength;
  assert.ok(mobileGzBytes <= 25 * 1024, `Mobile v2 gz payload ${mobileGzBytes} exceeds 25 KB`);
});

test("Pass 4: desktop-only 85K weights are strictly gated off on mobile, Android WebView, software, and non-WebGPU", () => {
  assert.equal(isDesktopOnlyWeightProfile("desktop-v2"), true);
  assert.equal(isDesktopOnlyWeightProfile("frontier-v2"), false);
  assert.equal(isDesktopOnlyWeightProfile("lite-v2"), false);

  assert.equal(canLoadDesktopWeights({ isMobile: true, isAndroidWebView: false, hasWebGPU: true }), false);
  assert.equal(canLoadDesktopWeights({ isMobile: false, isAndroidWebView: true, hasWebGPU: true }), false);
  assert.equal(canLoadDesktopWeights({ isMobile: false, isAndroidWebView: false, hasWebGPU: false }), false);
  assert.equal(
    canLoadDesktopWeights({ isMobile: false, isAndroidWebView: false, hasWebGPU: true, isSoftwareRenderer: true }),
    false
  );
  assert.equal(
    canLoadDesktopWeights({
      isMobile: false,
      isAndroidWebView: false,
      hasWebGPU: true,
      rendererName: "Mali-G57",
    }),
    false
  );
  assert.equal(
    canLoadDesktopWeights({
      isMobile: false,
      isAndroidWebView: false,
      hasWebGPU: true,
      rendererName: "NVIDIA GeForce RTX 4070",
    }),
    true
  );
});

test("Pass 4: 100% SFU-free WebGL2 GLSL3 and Tier 1/2/3 WGSL shader invariants", () => {
  const sfuRe = /\b(exp|sin|cos|pow|atan|tan|log)\s*\(/;
  assert.doesNotMatch(ANIME4K_GLSL_FRAGMENT_SHADER, sfuRe);
  assert.doesNotMatch(ANIME4K_GLSL_LITE_V2_TILEGATE_FRAGMENT_SHADER, sfuRe);
  assert.doesNotMatch(ANIME4K_GLSL_LITE_V2_RESIDUAL_FRAGMENT_SHADER, sfuRe);
  assert.doesNotMatch(ANIME4K_GLSL_LITE_V2_COMPOSITE_FRAGMENT_SHADER, sfuRe);
  assert.doesNotMatch(ANIME4K_GLSL1_FAST_12TAP_FRAGMENT_SHADER, sfuRe);
  assert.doesNotMatch(ANIME4K_GLSL1_NANO_6TAP_FRAGMENT_SHADER, sfuRe);

  // Tier 1 algorithmic restoration in GLSL3 & WGSL
  assert.ok(ANIME4K_GLSL_FRAGMENT_SHADER.includes("sampleCatmullRom5"));
  assert.ok(ANIME4K_GLSL_FRAGMENT_SHADER.includes("deblockAmt"));
  assert.ok(ANIME4K_GLSL_FRAGMENT_SHADER.includes("4:2:0"));
  assert.ok(ANIME4K_WGSL_SHADER.includes("sampleCatmullRom5"));
  assert.ok(ANIME4K_WGSL_SHADER.includes("deblockAmt"));
  assert.ok(ANIME4K_WGSL_SHADER.includes("4:2:0"));

  // Tier 2 & Tier 3 WGSL compute variants
  assert.ok(ANIME4K_WGSL_COMPUTE_SHADER.includes("texture_2d<f32>"));
  assert.ok(ANIME4K_WGSL_COMPUTE_SHADER.includes("sramFeat"));
  assert.ok(ANIME4K_WGSL_COMPUTE_SHADER.includes("outBase = srcCoord * 2"));
  assert.ok(ANIME4K_WGSL_COMPUTE_SHADER.includes("TELA_SCENE_CUT_THRESH"));
  assert.ok(ANIME4K_WGSL_COMPUTE_SHADER.includes("telaAlpha"));
  assert.ok(ANIME4K_WGSL_COMPUTE_SHADER.includes("rgbToYCoCg"));

  assert.ok(ANIME4K_WGSL_COMPUTE_EXTERNAL_SHADER.includes("texture_external"));
  assert.ok(ANIME4K_WGSL_COMPUTE_F16_SHADER.includes("enable f16;"));
  assert.ok(ANIME4K_WGSL_COMPUTE_SUBGROUPS_SHADER.includes("enable subgroups;"));
  assert.ok(ANIME4K_WGSL_COMPUTE_SUBGROUPS_SHADER.includes("subgroupAny"));
  assert.ok(ANIME4K_WGSL_COMPUTE_F16_SUBGROUPS_SHADER.includes("enable f16;"));
  assert.ok(ANIME4K_WGSL_COMPUTE_F16_SUBGROUPS_SHADER.includes("enable subgroups;"));

  const desktopShader = buildWgslComputeShader({ desktopRestore: true, channels: 16 });
  assert.ok(!desktopShader.includes("flagsInt & 4u"), "corrupted desktopStageBlock must be removed");
  assert.ok(ANIME4K_WGSL_PRESENT_SHADER.includes("FitTransform"));
});

test("Pass 4: WebGPU dispatches beginComputePass(), writes 2x dstTex, copies historyTex, and presents", async () => {
  const mock = createFullWebGPUMock({ features: ["shader-f16", "subgroups"] });
  const engine = createAnime4KEngine({
    initialPreset: "hq",
    preferredBackend: "webgpu",
    gpu: mock.gpu,
    desktopGate: {
      isMobile: false,
      isAndroidWebView: false,
      hasWebGPU: true,
      rendererName: "AMD Radeon RX 7900 XT",
    },
    weightsFetch: noopWeightsFetch,
  });

  const backend = await engine.mount(createMockVideo(640, 360), mock.canvas);
  assert.equal(backend, "webgpu");
  assert.equal(engine.getState().computeActive, true);
  assert.deepEqual(engine.getState().webgpuFeatures, {
    f16: true,
    subgroups: true,
    externalTextureCompute: true,
  });

  assert.equal(engine.renderFrame(), true);
  assert.deepEqual(mock.computeDispatches, [[Math.ceil(640 / 16), Math.ceil(360 / 16), 1]]);
  // Phase 2 replaces per-frame copyTextureToTexture with zero-copy ping-pong dstTexA/B swaps
  assert.equal(mock.copiesToHistory.length, 0);
  assert.equal(engine.getState().pingPongSwaps, 1);
  assert.deepEqual(mock.renderDraws, [3]);
  assert.equal(mock.externalImports.length, 1);
  assert.equal(engine.getState().computeDispatches, 1);

  assert.ok(
    mock.createdTextures.some((t) => Array.isArray(t.size) && t.size[0] === 1280 && t.size[1] === 720)
  );
  engine.dispose();
});

test("Pass 4: WebGPU compute falls back cleanly from f16 + texture_external to f32 + texture_2d<f32>", async () => {
  const mock = createFullWebGPUMock({
    features: ["shader-f16"],
    failExternalComputeValidation: true,
    failF16Validation: true,
  });
  const engine = createAnime4KEngine({
    initialPreset: "balanced",
    preferredBackend: "webgpu",
    gpu: mock.gpu,
    weightsFetch: noopWeightsFetch,
  });

  const backend = await engine.mount(createMockVideo(640, 360), mock.canvas);
  assert.equal(backend, "webgpu");
  assert.equal(engine.getState().computeActive, true);
  assert.deepEqual(engine.getState().webgpuFeatures, {
    f16: false,
    subgroups: false,
    externalTextureCompute: false,
  });

  assert.equal(engine.renderFrame(), true);
  assert.equal(mock.copyExternalCalls.length, 1);
  assert.equal(mock.computeDispatches.length, 1);
  engine.dispose();
});

test("Pass 4: WebGL2 Peak 2-Pass MRT dispatches 2 passes, never invalidates default FBO, and yields to Nano 6-tap", async () => {
  const mock = createTrackingWebGL2Canvas();
  const engine = createAnime4KEngine({
    initialPreset: "fast",
    preferredBackend: "webgl2",
    fastTierProfile: "hyperres-2x-lite-v2",
    weightsFetch: noopWeightsFetch,
  });

  const backend = await engine.mount(createMockVideo(640, 360), mock.canvas);
  assert.equal(backend, "webgl2");
  assert.equal(engine.renderFrame(), true);

  assert.ok(mock.usedPrograms.includes("peak-mrt-pass1"));
  assert.ok(mock.usedPrograms.includes("peak-mrt-pass2"));
  assert.equal(mock.usedPrograms.includes("lite-tilegate"), false);
  assert.equal(engine.getState().liteV2PassesDispatched, 1);

  assert.equal(mock.invalidated.length, 1);
  for (const inv of mock.invalidated) {
    assert.notEqual(inv.fbo, null);
    assert.deepEqual(inv.attachments, [mock.gl.COLOR_ATTACHMENT0, mock.gl.COLOR_ATTACHMENT1]);
  }
  assert.equal(mock.boundFbos[mock.boundFbos.length - 1], null);

  // Interactive yield switches to Nano 6-tap program and restores cleanly when idle
  mock.usedPrograms.length = 0;
  engine.setInteractiveYield(true);
  assert.equal(engine.renderFrame(), true);
  assert.ok(mock.usedPrograms.includes("nano-6tap"));
  assert.equal(engine.getState().nanoYieldDraws, 1);

  mock.usedPrograms.length = 0;
  engine.setInteractiveYield(false);
  assert.equal(engine.renderFrame(), true);
  assert.ok(mock.usedPrograms.includes("peak-mrt-pass2"));

  engine.dispose();
});

test("Pass 4: dynamic setFastTierProfile() switches to Lite v2 without teardown", async () => {
  const mock = createTrackingWebGL2Canvas();
  const engine = createAnime4KEngine({
    initialPreset: "auto",
    preferredBackend: "webgl2",
    weightsFetch: noopWeightsFetch,
  });

  await engine.mount(createMockVideo(640, 360), mock.canvas);
  engine.setFastTierProfile("hyperres-2x-lite-v2");
  assert.equal(engine.renderFrame(), true);
  assert.equal(engine.getState().liteV2PassesDispatched, 1);
  engine.dispose();
});

test("Pass 4: Calib-3 caches mobileGpuClass & recommendedFastProfile, and 5-step thermal ladder drops DRS rungs first", () => {
  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => {
      mem.set(k, v);
    },
  };

  const first = runCalib3({
    gpuSignature: "Mali-G57",
    isMobile: true,
    storage,
    runProbe: (name) => (name === "tmu" ? 3.5 : 1.0),
  });
  assert.equal(first.mobileGpuClass, "mali-g57-mp1");
  assert.equal(first.recommendedFastProfile, "hyperres-2x-lite-v2");

  const cached = readCachedCalib3("Mali-G57", storage);
  assert.equal(cached?.fromCache, true);
  assert.equal(cached?.mobileGpuClass, "mali-g57-mp1");
  assert.equal(cached?.recommendedFastProfile, "hyperres-2x-lite-v2");

  const step0 = evaluateThermalLadder5Step(0.5);
  const step1 = evaluateThermalLadder5Step(0.76);
  const step3 = evaluateThermalLadder5Step(0.91);
  const step4 = evaluateThermalLadder5Step(0.96);

  assert.equal(applyThermalDrsRungDrop("mobile-balanced", step0, true), "mobile-balanced");
  assert.equal(applyThermalDrsRungDrop("mobile-balanced", step1, true), "mobile-mali-mid");
  assert.equal(applyThermalDrsRungDrop("mobile-balanced", step3, true), "mobile-ultra-low");
  assert.equal(applyThermalDrsRungDrop("desktop-dgpu", step4, false), "mobile-ultra-low");
});
