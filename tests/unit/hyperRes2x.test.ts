import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  ANIME4K_GLSL1_FRAGMENT_SHADER,
  ANIME4K_GLSL1_VERTEX_SHADER,
  ANIME4K_GLSL_FRAGMENT_SHADER,
  ANIME4K_GLSL_MRT_FRAGMENT_SHADER,
  ANIME4K_GLSL_VERTEX_SHADER,
  ANIME4K_WGSL_COMPUTE_SHADER,
  ANIME4K_WGSL_SHADER,
  DRS_MIN_BYPASS_PIXELS,
  DRS_TIER_MAX_PIXELS,
  alignTo16,
  applyW3cColorMatrix3x4,
  buildCssColorFallbackFilter,
  computeDrsTargetDimensions,
  computeFitModeUvTransform,
  computeW3cColorMatrix3x4,
  createAnime4KEngine,
  createBresenhamCadence,
  parseVideoFilterCss,
  selectScaleRegime,
  type Anime4KCanvasLike,
  type Anime4KVideoSource,
  type Anime4KWebGL2ContextLike,
  type Anime4KWebGPUDeviceLike,
  type Anime4KWebGPUNavigatorGpuLike,
} from "../../src/lib/anime4kEngine";
import { buildAnime4KCanvasKey } from "../../src/lib/useAnime4K";
import {
  Z4KW_EXPECTED_PARAMS,
  Z4KW_MAGIC,
  clearHyperResWeightCache,
  loadHyperResWeights,
  parseZ4kwWeights,
} from "../../src/lib/hyperResWeights";
import { compositePlayerFrame } from "../../src/lib/playerScreenshot";
import { createZenkaiGpuHub, type ZenkaiSharedGlLike } from "../../src/lib/zenkaiGpuHub";

const ROOT = resolve(import.meta.dirname, "../..");

function createVideo(overrides: Partial<Anime4KVideoSource> = {}): Anime4KVideoSource {
  return {
    videoWidth: 1280,
    videoHeight: 720,
    readyState: 4,
    paused: false,
    ...overrides,
  };
}

function createFullMockWebGL2Canvas() {
  const calls = {
    deleteProgram: 0,
    deleteTexture: 0,
    texStorage2D: 0,
    texSubImage2D: 0,
    bufferSubData: 0,
    invalidateFramebuffer: 0,
    drawArrays: 0,
    khrParallelQueried: false,
  };
  const listeners = new Map<string, Set<(e: Event) => void>>();

  const gl: Anime4KWebGL2ContextLike = {
    VERTEX_SHADER: 35633,
    FRAGMENT_SHADER: 35632,
    COMPILE_STATUS: 35713,
    LINK_STATUS: 35714,
    TEXTURE_2D: 3553,
    TEXTURE0: 33984,
    TEXTURE_MIN_FILTER: 10241,
    TEXTURE_MAG_FILTER: 10240,
    TEXTURE_WRAP_S: 10242,
    TEXTURE_WRAP_T: 10243,
    LINEAR: 9729,
    CLAMP_TO_EDGE: 33071,
    RGBA: 6408,
    RGBA8: 0x8058,
    UNSIGNED_BYTE: 5121,
    TRIANGLES: 4,
    UNIFORM_BUFFER: 0x8a11,
    DYNAMIC_DRAW: 0x88e8,
    FRAMEBUFFER: 0x8d40,
    COLOR_ATTACHMENT0: 0x8ce0,
    COLOR_ATTACHMENT1: 0x8ce1,
    createShader: () => ({}),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    deleteShader: () => {},
    createProgram: () => ({}),
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    deleteProgram: () => {
      calls.deleteProgram += 1;
    },
    useProgram: () => {},
    getUniformLocation: (_p, name) => name,
    getUniformBlockIndex: () => 0,
    uniformBlockBinding: () => {},
    bindBufferBase: () => {},
    createBuffer: () => ({}),
    bindBuffer: () => {},
    bufferData: () => {},
    bufferSubData: () => {
      calls.bufferSubData += 1;
    },
    deleteBuffer: () => {},
    uniform1i: () => {},
    uniform1f: () => {},
    uniform2f: () => {},
    uniform4f: () => {},
    createTexture: () => ({}),
    activeTexture: () => {},
    bindTexture: () => {},
    texParameteri: () => {},
    texStorage2D: () => {
      calls.texStorage2D += 1;
    },
    texSubImage2D: () => {
      calls.texSubImage2D += 1;
    },
    texImage2D: () => {},
    deleteTexture: () => {
      calls.deleteTexture += 1;
    },
    createFramebuffer: () => ({}),
    bindFramebuffer: () => {},
    framebufferTexture2D: () => {},
    drawBuffers: () => {},
    invalidateFramebuffer: () => {
      calls.invalidateFramebuffer += 1;
    },
    deleteFramebuffer: () => {},
    viewport: () => {},
    drawArrays: () => {
      calls.drawArrays += 1;
    },
    isContextLost: () => false,
    getExtension: (name: string) => {
      if (name === "KHR_parallel_shader_compile") {
        calls.khrParallelQueried = true;
        return { COMPLETION_STATUS_KHR: 0x91b1 };
      }
      return null;
    },
  };

  const canvas: Anime4KCanvasLike = {
    width: 0,
    height: 0,
    getContext: (id: string) => (id === "webgl2" ? gl : null),
    addEventListener: (type, fn) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type, fn) => {
      listeners.get(type)?.delete(fn);
    },
  };

  const dispatch = (type: string) => {
    let defaultPrevented = false;
    const fakeEvent = {
      preventDefault: () => {
        defaultPrevented = true;
      },
    } as unknown as Event;
    for (const fn of listeners.get(type) ?? []) {
      fn(fakeEvent);
    }
    return defaultPrevented;
  };

  return { canvas, calls, dispatch };
}

test("DRS 16px alignment, device-tier pixel caps, and < 0.12 Mpx auto-bypass", () => {
  assert.equal(alignTo16(1), 16);
  assert.equal(alignTo16(1080), 1088);
  assert.equal(alignTo16(1920), 1920);
  assert.equal(alignTo16(0), 16);

  // < 0.12 Mpx mini-player bypasses GPU upscaling
  const tiny = computeDrsTargetDimensions({ stageWidth: 320, stageHeight: 180, dpr: 1 });
  assert.equal(tiny.bypassed, true);
  assert.ok(320 * 180 < DRS_MIN_BYPASS_PIXELS);

  // Mobile balanced / DPR <= 1.5 capped at <= 1.38 Mpx
  const mobBal = computeDrsTargetDimensions({
    stageWidth: 1920,
    stageHeight: 1080,
    dpr: 1.5,
    isMobile: true,
  });
  assert.equal(mobBal.bypassed, false);
  assert.equal(mobBal.tier, "mobile-balanced");
  assert.equal(mobBal.width % 16, 0);
  assert.equal(mobBal.height % 16, 0);
  assert.ok(mobBal.pixels <= DRS_TIER_MAX_PIXELS["mobile-balanced"]);

  // Flagship mobile / inline desktop capped at <= 2.07 Mpx
  const inlineDesk = computeDrsTargetDimensions({
    stageWidth: 1600,
    stageHeight: 900,
    dpr: 1.5,
    tier: "inline-desktop",
  });
  assert.equal(inlineDesk.width % 16, 0);
  assert.equal(inlineDesk.height % 16, 0);
  assert.ok(inlineDesk.pixels <= DRS_TIER_MAX_PIXELS["inline-desktop"]);

  // Theater / iGPU capped at <= 3.69 Mpx
  const theater = computeDrsTargetDimensions({
    stageWidth: 2560,
    stageHeight: 1440,
    dpr: 2,
    tier: "theater-igpu",
  });
  assert.equal(theater.width % 16, 0);
  assert.equal(theater.height % 16, 0);
  assert.ok(theater.pixels <= DRS_TIER_MAX_PIXELS["theater-igpu"]);

  // Desktop dGPU capped at <= 8.29 Mpx
  const dgpu = computeDrsTargetDimensions({
    stageWidth: 3840,
    stageHeight: 2160,
    dpr: 2,
    tier: "desktop-dgpu",
  });
  assert.equal(dgpu.width % 16, 0);
  assert.equal(dgpu.height % 16, 0);
  assert.ok(dgpu.pixels <= DRS_TIER_MAX_PIXELS["desktop-dgpu"]);
});

test("canvasKey stability (never keyed off backend) and webglcontextlost/restored in-place recovery + timeout fallback", async () => {
  // canvasKey depends solely on canvasGeneration — never changes on noop -> webgpu/webgl2
  assert.equal(buildAnime4KCanvasKey(0), "a4k-gen-0");
  assert.equal(buildAnime4KCanvasKey(1), "a4k-gen-1");
  const hookSrc = readFileSync(resolve(ROOT, "src/lib/useAnime4K.ts"), "utf8");
  assert.ok(!hookSrc.includes("backendGroup"), "canvasKey must not depend on state.backend");

  // In-place recovery via webglcontextlost (preventDefault) -> webglcontextrestored
  const { canvas, dispatch } = createFullMockWebGL2Canvas();
  let recoveryFailed = 0;
  const engine = createAnime4KEngine({
    gpu: null,
    initialPreset: "balanced",
    allowCssFallback: true,
    contextRecoveryTimeoutMs: 50,
    onContextRecoveryFailed: () => {
      recoveryFailed += 1;
    },
  });

  assert.equal(await engine.mount(createVideo(), canvas), "webgl2");
  assert.equal(engine.renderFrame(), true);

  const prevented = dispatch("webglcontextlost");
  assert.equal(prevented, true, "webglcontextlost must call event.preventDefault()");
  assert.equal(engine.getState().contextLost, true);
  assert.equal(engine.getState().backend, "webgl2", "must stay on webgl2 while awaiting restoration");
  assert.equal(recoveryFailed, 0);

  dispatch("webglcontextrestored");
  assert.equal(engine.getState().contextLost, false);
  assert.equal(engine.getState().backend, "webgl2");
  assert.equal(engine.renderFrame(), true);
  assert.equal(recoveryFailed, 0);

  // If context is lost and restoration never arrives, timeout triggers clean fallback
  dispatch("webglcontextlost");
  await new Promise((r) => setTimeout(r, 75));
  assert.equal(recoveryFailed, 1);
  assert.equal(engine.getState().backend, "css");
  engine.dispose();
});

test("fitMode UV crop math (contain, cover, fill) and opacity: 0.0001 occlusion wiring", () => {
  // fill: identity UV, full visible bounds
  const fill = computeFitModeUvTransform("fill", 1280, 720, 1000, 1000);
  assert.equal(fill.uvScaleX, 1);
  assert.equal(fill.uvScaleY, 1);
  assert.equal(fill.uvOffsetX, 0);
  assert.equal(fill.uvOffsetY, 0);

  // contain: 16:9 video inside 4:3 stage -> letterbox top/bottom bars
  const containLetterbox = computeFitModeUvTransform("contain", 1920, 1080, 1200, 900);
  assert.equal(containLetterbox.visibleMinX, 0);
  assert.equal(containLetterbox.visibleMaxX, 1);
  assert.ok(containLetterbox.visibleMinY > 0.1 && containLetterbox.visibleMaxY < 0.9);
  // Center of canvas maps to center of video (0.5, 0.5)
  const centerY = 0.5 * containLetterbox.uvScaleY + containLetterbox.uvOffsetY;
  assert.ok(Math.abs(centerY - 0.5) < 1e-5);

  // contain: 4:3 video inside 16:9 stage -> pillarbox left/right bars
  const containPillar = computeFitModeUvTransform("contain", 1440, 1080, 1920, 1080);
  assert.ok(containPillar.visibleMinX > 0.1 && containPillar.visibleMaxX < 0.9);
  assert.equal(containPillar.visibleMinY, 0);
  assert.equal(containPillar.visibleMaxY, 1);

  // cover: 16:9 video inside 4:3 stage -> crops left/right
  const coverWide = computeFitModeUvTransform("cover", 1920, 1080, 1200, 900);
  assert.ok(coverWide.uvScaleX < 1 && coverWide.uvOffsetX > 0);
  assert.equal(coverWide.uvScaleY, 1);
  assert.equal(coverWide.visibleMinX, 0);
  assert.equal(coverWide.visibleMaxX, 1);

  // Verify NativePlayer uses 0.0001 opacity occlusion and Anime4KCanvasBridge has no hardcoded object-contain
  const nativePlayerSrc = readFileSync(resolve(ROOT, "src/components/NativePlayer.tsx"), "utf8");
  const bridgeSrc = readFileSync(resolve(ROOT, "src/components/player/Anime4KCanvasBridge.tsx"), "utf8");
  assert.ok(nativePlayerSrc.includes("hideVideoUnderGpu ? 0.0001 : 1"));
  assert.ok(!bridgeSrc.includes("object-contain"), "Anime4KCanvasBridge must not hardcode object-contain");
});

test("24fps Bresenham cadence produces exact 24fps (3:2 pattern) on 60 Hz & paused-seek redraw is wired", () => {
  const cadence = createBresenhamCadence(24);
  const frameMs60Hz = 1000 / 60;
  let rendered = 0;
  for (let i = 0; i < 60; i += 1) {
    if (cadence.shouldRender(i * frameMs60Hz)) {
      rendered += 1;
    }
  }
  assert.equal(rendered, 24, `expected 24 frames in 60 ticks @ 60Hz, got ${rendered}`);

  // Normal forward mediaTime advance respects 24fps cadence; seek/discontinuity triggers immediate render
  cadence.reset();
  assert.equal(cadence.shouldRender(0, 10.0), true);
  assert.equal(cadence.shouldRender(5, 10.042), false);
  assert.equal(cadence.shouldRender(10, 12.5), true);

  // Verify Anime4KCanvasBridge listens to seeked & loadeddata for paused-seek redraw
  const bridgeSrc = readFileSync(resolve(ROOT, "src/components/player/Anime4KCanvasBridge.tsx"), "utf8");
  assert.ok(bridgeSrc.includes('"seeked"'));
  assert.ok(bridgeSrc.includes('"loadeddata"'));
});

test("gapless binge rebindVideo preserves GPU pipeline and captureFrame integrates into compositePlayerFrame", async () => {
  const { canvas, calls } = createFullMockWebGL2Canvas();
  const engine = createAnime4KEngine({ gpu: null, initialPreset: "hq" });
  const videoA = createVideo({ videoWidth: 1280, videoHeight: 720 });
  const videoB = createVideo({ videoWidth: 1280, videoHeight: 720 });

  assert.equal(await engine.mount(videoA, canvas), "webgl2");
  engine.resizeToStage(2560, 1440, { dpr: 1, tier: "theater-igpu" });
  assert.equal(engine.renderFrame(), true);
  assert.equal(calls.khrParallelQueried, true);
  assert.equal(calls.bufferSubData, 0, "single-pass WebGL2 must not upload unused Peak MRT UBO");
  assert.equal(calls.invalidateFramebuffer, 0, "invalidateFramebuffer must NOT be called on the default framebuffer (null)");
  assert.equal(calls.texStorage2D, 1);

  // Gapless swap to videoB: 0 program deletions, 0 texture reallocations when resolution matches
  assert.equal(engine.rebindVideo(videoB), true);
  assert.equal(engine.renderFrame(), true);
  assert.equal(calls.deleteProgram, 0);
  assert.equal(calls.deleteTexture, 0);
  assert.equal(calls.texStorage2D, 1);
  assert.equal(calls.texSubImage2D, 2);

  // compositePlayerFrame prefers synchronous captureAnime4KFrame() snapshot over raw canvas
  let captureCalled = 0;
  let drewFromSnapshot = false;
  const fakeSnapshot = { width: 1920, height: 1080, __isSnapshot: true } as unknown as HTMLCanvasElement;
  const fakeTarget = {
    width: 0,
    height: 0,
    getContext: () => ({
      drawImage: (src: unknown) => {
        if ((src as { __isSnapshot?: boolean })?.__isSnapshot) {
          drewFromSnapshot = true;
        }
      },
      getImageData: () => ({ data: new Uint8ClampedArray(4) }),
    }),
  } as unknown as HTMLCanvasElement;

  const comp = compositePlayerFrame(fakeTarget, {
    video: videoB as unknown as HTMLVideoElement,
    captureAnime4KFrame: () => {
      captureCalled += 1;
      return fakeSnapshot;
    },
  });
  assert.equal(comp.ok, true);
  assert.equal(comp.usedAnime4K, true);
  assert.equal(captureCalled, 1);
  assert.equal(drewFromSnapshot, true);
  assert.equal(fakeSnapshot.width, 0, "temporary snapshot buffer is released after compositing");

  engine.dispose();
});

test("4-regime scale router, W3C 3x4 affine color matrix (with sepia), and WebGPU validation error fallback", async () => {
  // 4-Regime Scale Router
  assert.equal(selectScaleRegime(1280, 720, 1280, 720).regime, "bypass-deband");
  assert.equal(selectScaleRegime(1280, 720, 1600, 900).regime, "easu");
  assert.equal(selectScaleRegime(1280, 720, 2560, 1440).regime, "hyperres-2x");
  assert.equal(selectScaleRegime(1280, 720, 3840, 2160).regime, "hyperres-2x-easu");

  // W3C 3x4 affine color matrix: identity
  const idMat = computeW3cColorMatrix3x4(parseVideoFilterCss(null));
  const [ir, ig, ib] = applyW3cColorMatrix3x4(idMat, 0.3, 0.6, 0.9);
  assert.ok(Math.abs(ir - 0.3) < 1e-5 && Math.abs(ig - 0.6) < 1e-5 && Math.abs(ib - 0.9) < 1e-5);

  // Full sepia(1) matches W3C Filter Effects Level 1 matrix
  const sepMat = computeW3cColorMatrix3x4(parseVideoFilterCss("sepia(1)"));
  const [sr, sg, sb] = applyW3cColorMatrix3x4(sepMat, 1, 0, 0);
  assert.ok(Math.abs(sr - 0.393) < 1e-3);
  assert.ok(Math.abs(sg - 0.349) < 1e-3);
  assert.ok(Math.abs(sb - 0.272) < 1e-3);

  // WebGPU validation error scope triggers clean fallback to WebGL2
  const { canvas: gl2Canvas } = createFullMockWebGL2Canvas();
  const failingDevice: Anime4KWebGPUDeviceLike = {
    queue: { writeBuffer: () => {}, submit: () => {} },
    createShaderModule: () => ({}),
    createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createBuffer: () => ({ destroy: () => {} }),
    createSampler: () => ({}),
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({
      beginRenderPass: () => ({ setPipeline: () => {}, setBindGroup: () => {}, draw: () => {}, end: () => {} }),
      finish: () => ({}),
    }),
    importExternalTexture: () => ({}),
    pushErrorScope: () => {},
    popErrorScope: async () => ({ message: "WGSL validation failed" }),
    destroy: () => {},
  };
  const failingGpu: Anime4KWebGPUNavigatorGpuLike = {
    requestAdapter: async () => ({ requestDevice: async () => failingDevice }),
    getPreferredCanvasFormat: () => "bgra8unorm",
  };
  const dualCanvas: Anime4KCanvasLike = {
    width: 0,
    height: 0,
    getContext: (id: string) => {
      if (id === "webgpu") {
        return { configure: () => {}, getCurrentTexture: () => ({ createView: () => ({}) }), unconfigure: () => {} };
      }
      return gl2Canvas.getContext(id);
    },
  };
  const fallbackEngine = createAnime4KEngine({ gpu: failingGpu, initialPreset: "balanced" });
  const chosen = await fallbackEngine.mount(createVideo(), dualCanvas);
  assert.equal(chosen, "webgl2", "WebGPU validation error must cleanly fall back to WebGL2");
  fallbackEngine.dispose();
});

test(".z4kw.bin binary weight packs parse, validate CRC32/magic, and degrade cleanly when offline", async () => {
  clearHyperResWeightCache();
  for (const name of [
    "hyperres-2x-balanced.z4kw.bin",
    "hyperres-2x-hq.z4kw.bin",
    "hyperres-2x-cam.z4kw.bin",
  ]) {
    const raw = readFileSync(resolve(ROOT, "public/weights", name));
    const parsed = parseZ4kwWeights(raw);
    assert.equal(parsed.paramCount, Z4KW_EXPECTED_PARAMS);
    assert.equal(parsed.layerCount, 4);
    assert.equal(parsed.float32.length, Z4KW_EXPECTED_PARAMS);
    assert.equal(parsed.float16.length, Z4KW_EXPECTED_PARAMS);
    assert.equal(raw.readUInt32LE(0), Z4KW_MAGIC);
  }

  // Corrupt magic throws
  const validBytes = new Uint8Array(readFileSync(resolve(ROOT, "public/weights/hyperres-2x-balanced.z4kw.bin")));
  const badMagic = validBytes.slice();
  badMagic[0] = 0x00;
  assert.throws(() => parseZ4kwWeights(badMagic), /Invalid Z4KW magic/);

  // Corrupt payload byte triggers CRC32 mismatch
  const badCrc = validBytes.slice();
  badCrc[badCrc.length - 1] ^= 0xff;
  assert.throws(() => parseZ4kwWeights(badCrc), /CRC32 mismatch/);

  // Offline / 404 fetch returns null gracefully without throwing
  const offline = await loadHyperResWeights("balanced", {
    fetchFn: (async () => ({ ok: false, status: 404 })) as unknown as typeof fetch,
  });
  assert.equal(offline, null);
});

test("shader source integrity invariants & lazy anime4kPresets split (zero feConvolveMatrix)", () => {
  // WebGPU compute & render invariants
  assert.ok(ANIME4K_WGSL_COMPUTE_SHADER.includes("toLin256"));
  assert.ok(ANIME4K_WGSL_COMPUTE_SHADER.includes("0.00048828125"));
  assert.ok(ANIME4K_WGSL_COMPUTE_SHADER.includes("tileVarianceFlag"));
  assert.ok(ANIME4K_WGSL_COMPUTE_SHADER.includes("SSIM_BP_BETA"));
  assert.ok(ANIME4K_WGSL_COMPUTE_SHADER.includes("0.032"));
  assert.ok(ANIME4K_WGSL_COMPUTE_SHADER.includes("0.14"));
  assert.ok(ANIME4K_WGSL_SHADER.includes("toLin256"));
  assert.ok(ANIME4K_WGSL_SHADER.includes("applyColorMatrix"));

  // WebGL2 2-MRT Biased RGBA8 + 48-byte std140 UBO + highp UVs
  assert.ok(ANIME4K_GLSL_VERTEX_SHADER.includes("out highp vec2 vUv"));
  assert.ok(ANIME4K_GLSL_MRT_FRAGMENT_SHADER.includes("layout(std140) uniform HyperResParams"));
  assert.ok(ANIME4K_GLSL_MRT_FRAGMENT_SHADER.includes("128.0 / 255.0"));
  assert.ok(ANIME4K_GLSL_MRT_FRAGMENT_SHADER.includes("layout(location = 0) out vec4 mrtResidual"));
  assert.ok(ANIME4K_GLSL_MRT_FRAGMENT_SHADER.includes("layout(location = 1) out vec4 mrtEdgeGate"));
  assert.ok(ANIME4K_GLSL_FRAGMENT_SHADER.includes("in highp vec2 vUv"));
  assert.ok(ANIME4K_GLSL_FRAGMENT_SHADER.includes("toLin256"));
  assert.ok(ANIME4K_GLSL_FRAGMENT_SHADER.includes("128.0 / 255.0"));

  // WebGL1 highp UVs + Scalar RCAS (2.0 - maxRgb)
  assert.ok(ANIME4K_GLSL1_VERTEX_SHADER.includes("varying highp vec2 vUv"));
  assert.ok(ANIME4K_GLSL1_FRAGMENT_SHADER.includes("varying highp vec2 vUv"));
  assert.ok(ANIME4K_GLSL1_FRAGMENT_SHADER.includes("2.0 - maxRgb"));
  assert.ok(ANIME4K_GLSL1_FRAGMENT_SHADER.includes("applyColorMatrix"));

  // Zero <feConvolveMatrix> in fallback tier & CanvasBridge
  const bridgeSrc = readFileSync(resolve(ROOT, "src/components/player/Anime4KCanvasBridge.tsx"), "utf8");
  const controlsSrc = readFileSync(resolve(ROOT, "src/components/Anime4KControls.tsx"), "utf8");
  assert.ok(!bridgeSrc.includes("feConvolveMatrix"));
  assert.ok(!buildCssColorFallbackFilter("hq")?.includes("url(#"));

  // Anime4KControls must NOT statically import anime4kEngine
  assert.ok(controlsSrc.includes('@/lib/anime4kPresets'));
  assert.ok(!controlsSrc.includes("anime4kEngine"));
});

test("P0 regression guards: WebGPU FitTransform layout [minX,minY,maxX,maxY], isolated compute scope, no default-FBO invalidateFramebuffer, first-frame GL error guard, and ZenkaiGpuHub t=0/flipY", async () => {
  // 1. Verify exact WebGPU fitTransformData indices written to fitTransformBuffer
  let bufferIdx = 0;
  const writtenBuffers = new Map<number, Float32Array>();
  let scopeDepth = 0;
  let computeScopeRejected = false;

  const webgpuDevice: Anime4KWebGPUDeviceLike = {
    queue: {
      writeBuffer: (buffer, _offset, data) => {
        const id = (buffer as { id: number }).id;
        writtenBuffers.set(id, new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)));
      },
      submit: () => {},
    },
    createShaderModule: () => ({}),
    createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createComputePipelineAsync: async () => {
      computeScopeRejected = true;
      return { getBindGroupLayout: () => ({}) };
    },
    createBuffer: () => {
      bufferIdx += 1;
      return { id: bufferIdx, destroy: () => {} };
    },
    createSampler: () => ({}),
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({
      beginRenderPass: () => ({ setPipeline: () => {}, setBindGroup: () => {}, draw: () => {}, end: () => {} }),
      finish: () => ({}),
    }),
    importExternalTexture: () => ({}),
    pushErrorScope: () => {
      scopeDepth += 1;
    },
    popErrorScope: async () => {
      scopeDepth -= 1;
      // Simulate compute shader validation failure ONLY on the second (compute) error scope
      if (computeScopeRejected) {
        return { message: "Simulated compute pipeline validation failure" };
      }
      return null;
    },
    destroy: () => {},
  };

  const gpuCanvas: Anime4KCanvasLike = {
    width: 1200,
    height: 900,
    getContext: (id: string) =>
      id === "webgpu"
        ? { configure: () => {}, getCurrentTexture: () => ({ createView: () => ({}) }), unconfigure: () => {} }
        : null,
  };

  const gpuEngine = createAnime4KEngine({
    gpu: {
      requestAdapter: async () => ({ requestDevice: async () => webgpuDevice }),
      getPreferredCanvasFormat: () => "bgra8unorm",
    },
    initialPreset: "auto",
    initialFitMode: "contain",
  });

  // Compute pipeline validation error must NOT abort the WebGPU render pipeline
  assert.equal(await gpuEngine.mount(createVideo({ videoWidth: 1920, videoHeight: 1080 }), gpuCanvas), "webgpu");
  assert.equal(scopeDepth, 0, "all WebGPU validation error scopes must be balanced");
  assert.equal(gpuEngine.getState().computeActive, false, "failed compute pipeline must stay disabled while render pipeline stays active");

  // Buffer creation order: 1 = uniformBuffer, 2 = colorMatrixBuffer, 3 = fitTransformBuffer
  // Test 16:9 video inside 4:3 stage (1200x900) -> letterbox: visibleMin = (0, 0.125), visibleMax = (1, 0.875)
  gpuEngine.resize(1200, 900);
  assert.equal(gpuEngine.renderFrame(), true);
  const fitLetterbox = writtenBuffers.get(3);
  assert.ok(fitLetterbox && fitLetterbox.length === 12);
  const expectedLetterbox = computeFitModeUvTransform("contain", 1920, 1080, 1200, 900);
  assert.ok(Math.abs(fitLetterbox[4] - expectedLetterbox.visibleMinX) < 1e-5, "[4] must be visibleMinX");
  assert.ok(Math.abs(fitLetterbox[5] - expectedLetterbox.visibleMinY) < 1e-5, "[5] must be visibleMinY");
  assert.ok(Math.abs(fitLetterbox[6] - expectedLetterbox.visibleMaxX) < 1e-5, "[6] must be visibleMaxX");
  assert.ok(Math.abs(fitLetterbox[7] - expectedLetterbox.visibleMaxY) < 1e-5, "[7] must be visibleMaxY");
  assert.ok(fitLetterbox[4] < fitLetterbox[6], "visibleMin.x must be < visibleMax.x");
  assert.ok(fitLetterbox[5] < fitLetterbox[7], "visibleMin.y must be < visibleMax.y");

  // Test 16:9 video inside 16:9 stage (1280x720) -> full frame: visibleMin = (0, 0), visibleMax = (1, 1)
  gpuEngine.resize(1280, 720);
  assert.equal(gpuEngine.renderFrame(), true);
  const fitFull = writtenBuffers.get(3);
  assert.ok(fitFull);
  assert.equal(fitFull[4], 0);
  assert.equal(fitFull[5], 0);
  assert.equal(fitFull[6], 1);
  assert.equal(fitFull[7], 1);
  gpuEngine.dispose();

  // 2. Verify WebGL2 never calls invalidateFramebuffer on default framebuffer (null) & blocks firstFrameVerified on GL error
  const { canvas: glCanvas, calls } = createFullMockWebGL2Canvas();
  const glCtx = glCanvas.getContext("webgl2") as Anime4KWebGL2ContextLike;
  let glErrorToReturn = 0x0502; // GL_INVALID_OPERATION
  let getErrorCalls = 0;
  let boundFbo: unknown = "unset";
  let invalidateCalledOnNull = false;
  const origBindFbo = glCtx.bindFramebuffer;
  glCtx.bindFramebuffer = (target, fb) => {
    boundFbo = fb;
    origBindFbo?.(target, fb);
  };
  const origInvalidate = glCtx.invalidateFramebuffer;
  glCtx.invalidateFramebuffer = (target, attachments) => {
    if (boundFbo === null) invalidateCalledOnNull = true;
    origInvalidate?.(target, attachments);
  };
  (glCtx as { NO_ERROR?: number }).NO_ERROR = 0;
  glCtx.getError = () => {
    getErrorCalls += 1;
    // First call is pre-draw drain -> return 0; second call is post-draw check -> return glErrorToReturn
    return getErrorCalls === 2 ? glErrorToReturn : 0;
  };

  const glEngine = createAnime4KEngine({ gpu: null, initialPreset: "auto" });
  assert.equal(await glEngine.mount(createVideo(), glCanvas), "webgl2");
  // First frame hits GL_INVALID_OPERATION -> must NOT mark firstFrameVerified = true
  assert.equal(glEngine.renderFrame(), false);
  assert.equal(glEngine.getState().firstFrameVerified, false);
  assert.equal(invalidateCalledOnNull, false);
  assert.equal(calls.invalidateFramebuffer, 0);

  // Next frame succeeds with NO_ERROR -> marks firstFrameVerified = true
  glErrorToReturn = 0;
  assert.equal(glEngine.renderFrame(), true);
  assert.equal(glEngine.getState().firstFrameVerified, true);
  assert.equal(calls.invalidateFramebuffer, 0, "invalidateFramebuffer must not be called when default framebuffer is bound");
  glEngine.dispose();

  // 3. Verify ZenkaiGpuHub resets UNPACK_FLIP_Y_WEBGL to 0 and does NOT deduplicate at currentTime === 0
  const pixelStoreCalls: Array<[number, number]> = [];
  let hubUploads = 0;
  const mockHubGl: ZenkaiSharedGlLike = {
    TEXTURE_2D: 3553,
    TEXTURE0: 33984,
    TEXTURE_MIN_FILTER: 10241,
    TEXTURE_MAG_FILTER: 10240,
    TEXTURE_WRAP_S: 10242,
    TEXTURE_WRAP_T: 10243,
    LINEAR: 9729,
    CLAMP_TO_EDGE: 33071,
    RGBA: 6408,
    RGBA8: 0x8058,
    UNSIGNED_BYTE: 5121,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    createTexture: () => ({}),
    activeTexture: () => {},
    bindTexture: () => {},
    texParameteri: () => {},
    texStorage2D: () => {},
    texSubImage2D: () => {
      hubUploads += 1;
    },
    texImage2D: () => {
      hubUploads += 1;
    },
    pixelStorei: (pname, param) => {
      pixelStoreCalls.push([pname, param]);
    },
    deleteTexture: () => {},
    isContextLost: () => false,
  };
  const hub = createZenkaiGpuHub({ gl: mockHubGl });
  const streamVideo = { videoWidth: 640, videoHeight: 360, readyState: 4, currentTime: 0 };
  const u1 = hub.ensureVideoTexture(streamVideo);
  const u2 = hub.ensureVideoTexture(streamVideo);
  assert.ok(u1 && u2);
  assert.equal(u1.uploaded, true);
  assert.equal(u2.uploaded, true, "t=0 frames (e.g. initial decode / MediaStream) must never be deduplicated");
  assert.equal(hubUploads, 2);
  assert.deepEqual(pixelStoreCalls[0], [0x9240, 0], "UNPACK_FLIP_Y_WEBGL must be explicitly reset to 0 before upload");
  hub.dispose();
});
