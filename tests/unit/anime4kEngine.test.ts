import test from "node:test";
import assert from "node:assert/strict";
import {
  ANIME4K_GLSL1_FRAGMENT_SHADER,
  ANIME4K_GLSL1_VERTEX_SHADER,
  ANIME4K_GLSL_FRAGMENT_SHADER,
  ANIME4K_GLSL_VERTEX_SHADER,
  ANIME4K_PRESETS,
  ANIME4K_WGSL_COMPUTE_SHADER,
  ANIME4K_WGSL_SHADER,
  buildCssUnsharpFilter,
  clampSplitPosition,
  createAnime4KEngine,
  detectAnime4KCapabilities,
  getAnime4KShaderParams,
  isAnime4KPreset,
  parseVideoFilterCss,
  recommendAnime4KPreset,
  type Anime4KCanvasLike,
  type Anime4KVideoSource,
  type Anime4KWebGL2ContextLike,
  type Anime4KWebGPUDeviceLike,
  type Anime4KWebGPUNavigatorGpuLike,
} from "../../src/lib/anime4kEngine";

function createVideo(overrides: Partial<Anime4KVideoSource> = {}): Anime4KVideoSource {
  return {
    videoWidth: 1280,
    videoHeight: 720,
    readyState: 4,
    paused: false,
    ...overrides,
  };
}

function createMockWebGPUEnv(opts: {
  throwOnImportExternalTexture?: Error;
  deviceLostResolver?: (resolve: (info: { reason?: string; message?: string }) => void) => void;
} = {}) {
  const calls = {
    writeBuffer: 0,
    importExternalTexture: 0,
    draw: 0,
    submit: 0,
    destroy: 0,
    lastUniforms: new Float32Array(36),
  };

  let lostPromise: Promise<{ reason?: string; message?: string }> | undefined;
  if (opts.deviceLostResolver) {
    lostPromise = new Promise((resolve) => {
      opts.deviceLostResolver?.(resolve);
    });
  }

  const device: Anime4KWebGPUDeviceLike = {
    queue: {
      writeBuffer: (_buf, _offset, data) => {
        calls.writeBuffer += 1;
        if (data instanceof Float32Array) {
          calls.lastUniforms.set(data);
        }
      },
      submit: () => {
        calls.submit += 1;
      },
    },
    createShaderModule: () => ({}),
    createRenderPipeline: () => ({
      getBindGroupLayout: () => ({}),
    }),
    createBuffer: () => ({
      destroy: () => {
        calls.destroy += 1;
      },
    }),
    createSampler: () => ({}),
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({
      beginRenderPass: () => ({
        setPipeline: () => {},
        setBindGroup: () => {},
        draw: () => {
          calls.draw += 1;
        },
        end: () => {},
      }),
      finish: () => ({}),
    }),
    importExternalTexture: () => {
      calls.importExternalTexture += 1;
      if (opts.throwOnImportExternalTexture) {
        throw opts.throwOnImportExternalTexture;
      }
      return {};
    },
    destroy: () => {
      calls.destroy += 1;
    },
    lost: lostPromise,
  };

  const gpu: Anime4KWebGPUNavigatorGpuLike = {
    requestAdapter: async () => ({
      requestDevice: async () => device,
    }),
    getPreferredCanvasFormat: () => "bgra8unorm",
  };

  const canvas: Anime4KCanvasLike = {
    width: 0,
    height: 0,
    getContext: (id: string) => {
      if (id === "webgpu") {
        return {
          configure: () => {},
          getCurrentTexture: () => ({ createView: () => ({}) }),
          unconfigure: () => {},
        };
      }
      return null;
    },
  };

  return { gpu, canvas, calls };
}

function createMockWebGL2Canvas(opts: {
  throwOnTexImage2D?: Error;
  rendererName?: string;
} = {}) {
  const calls = {
    texImage2D: 0,
    drawArrays: 0,
    deleteProgram: 0,
    deleteTexture: 0,
    viewportWidth: 0,
    viewportHeight: 0,
    uniforms: new Map<string, number | [number, number]>(),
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
    UNSIGNED_BYTE: 5121,
    TRIANGLES: 4,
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
    getUniformLocation: (_prog, name) => name,
    uniform1i: (loc, x) => {
      calls.uniforms.set(String(loc), x);
    },
    uniform1f: (loc, x) => {
      calls.uniforms.set(String(loc), x);
    },
    uniform2f: (loc, x, y) => {
      calls.uniforms.set(String(loc), [x, y]);
    },
    createTexture: () => ({}),
    activeTexture: () => {},
    bindTexture: () => {},
    texParameteri: () => {},
    texImage2D: () => {
      calls.texImage2D += 1;
      if (opts.throwOnTexImage2D) {
        throw opts.throwOnTexImage2D;
      }
    },
    deleteTexture: () => {
      calls.deleteTexture += 1;
    },
    viewport: (_x, _y, w, h) => {
      calls.viewportWidth = w;
      calls.viewportHeight = h;
    },
    drawArrays: () => {
      calls.drawArrays += 1;
    },
    isContextLost: () => false,
    getExtension: (name: string) =>
      name === "WEBGL_debug_renderer_info" && opts.rendererName
        ? { UNMASKED_RENDERER_WEBGL: 37446 }
        : null,
    getParameter: (pname: number) => (pname === 37446 ? opts.rendererName ?? "" : ""),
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
    const fakeEvent = { preventDefault: () => {} } as unknown as Event;
    for (const fn of listeners.get(type) ?? []) {
      fn(fakeEvent);
    }
  };

  return { canvas, calls, dispatch };
}

test("preset validation, parameter progression, and WGSL/GLSL shader contracts", () => {
  assert.deepEqual(ANIME4K_PRESETS, ["off", "fast", "balanced", "hq", "cam-restore"]);
  assert.equal(isAnime4KPreset("hq"), true);
  assert.equal(isAnime4KPreset("cam-restore"), true);
  assert.equal(isAnime4KPreset("ultra"), true); // legacy alias preserved
  assert.equal(isAnime4KPreset("invalid"), false);

  const off = getAnime4KShaderParams("off");
  const fast = getAnime4KShaderParams("fast");
  const balanced = getAnime4KShaderParams("balanced");
  const hq = getAnime4KShaderParams("hq");
  const cam = getAnime4KShaderParams("cam-restore");

  assert.equal(off.sharpness, 0);
  assert.ok(fast.sharpness > 0 && balanced.sharpness > fast.sharpness && hq.sharpness > balanced.sharpness);
  assert.ok(hq.debandStrength > balanced.debandStrength && balanced.debandStrength > fast.debandStrength);
  assert.ok(cam.camRestoreStrength > 0.5 && hq.camRestoreStrength === 0);

  assert.ok(ANIME4K_WGSL_SHADER.includes("texture_external"));
  assert.ok(ANIME4K_WGSL_SHADER.includes("splitPosition"));
  assert.ok(ANIME4K_WGSL_SHADER.includes("camRestoreStrength"));
  assert.ok(ANIME4K_WGSL_COMPUTE_SHADER.includes("@workgroup_size(16, 16, 1)"));
  assert.ok(ANIME4K_WGSL_COMPUTE_SHADER.includes("var<workgroup>"));
  assert.ok(ANIME4K_GLSL_VERTEX_SHADER.includes("#version 300 es"));
  assert.ok(ANIME4K_GLSL_FRAGMENT_SHADER.includes("uSplitPosition"));
  assert.ok(ANIME4K_GLSL_FRAGMENT_SHADER.includes("uDebandStrength"));
  assert.ok(ANIME4K_GLSL_FRAGMENT_SHADER.includes("uCamRestoreStrength"));
  assert.ok(ANIME4K_GLSL1_VERTEX_SHADER.includes("attribute vec2 aPos"));
  assert.ok(ANIME4K_GLSL1_FRAGMENT_SHADER.includes("texture2D"));
});

test("clampSplitPosition clamps strictly to 0..1 and handles NaN/Infinity safely", () => {
  assert.equal(clampSplitPosition(-2.5), 0);
  assert.equal(clampSplitPosition(0), 0);
  assert.equal(clampSplitPosition(0.42), 0.42);
  assert.equal(clampSplitPosition(1), 1);
  assert.equal(clampSplitPosition(99), 1);
  assert.equal(clampSplitPosition(Number.NaN), 0);
  assert.equal(clampSplitPosition(-Infinity), 0);
  assert.equal(clampSplitPosition(Infinity), 1);
});

test("recommendAnime4KPreset adapts to graphics tier, GPU availability, mobile/WebView, and software renderers", () => {
  // No GPU APIs -> off
  assert.equal(recommendAnime4KPreset({ hasWebGPU: false, hasWebGL2: false, tier: "full" }), "off");

  // Lite tier or low RAM or software renderer -> off
  assert.equal(recommendAnime4KPreset({ hasWebGPU: true, hasWebGL2: true, tier: "lite" }), "off");
  assert.equal(recommendAnime4KPreset({ hasWebGPU: true, hasWebGL2: true, tier: "full", deviceMemoryGb: 2 }), "off");
  assert.equal(recommendAnime4KPreset({ hasWebGPU: true, hasWebGL2: true, tier: "full", isSoftwareRenderer: true }), "off");
  assert.equal(recommendAnime4KPreset({ hasWebGPU: false, hasWebGL2: true, adapterName: "Google SwiftShader" }), "off");

  // Desktop full tier
  assert.equal(recommendAnime4KPreset({ hasWebGPU: true, hasWebGL2: true, tier: "full", deviceMemoryGb: 16 }), "hq");
  assert.equal(recommendAnime4KPreset({ hasWebGPU: true, hasWebGL2: true, tier: "full", deviceMemoryGb: 6 }), "balanced");
  assert.equal(recommendAnime4KPreset({ hasWebGPU: false, hasWebGL2: true, tier: "full", deviceMemoryGb: 16 }), "balanced");
  assert.equal(recommendAnime4KPreset({ hasWebGPU: false, hasWebGL2: false, hasWebGL1: true, tier: "full", deviceMemoryGb: 16 }), "fast");

  // Mobile / Android WebView / balanced tier
  assert.equal(recommendAnime4KPreset({ hasWebGPU: true, hasWebGL2: true, isMobile: true, deviceMemoryGb: 8 }), "balanced");
  assert.equal(recommendAnime4KPreset({ hasWebGPU: true, hasWebGL2: true, isAndroidWebView: true, deviceMemoryGb: 4 }), "fast");
  assert.equal(recommendAnime4KPreset({ hasWebGPU: false, hasWebGL2: true, isMobile: true, deviceMemoryGb: 8 }), "fast");
});

test("detectAnime4KCapabilities safely handles Node/Chrome 64 without WebGPU or WebGL2 and detects software renderers", () => {
  // Default in Node (no DOM/WebGPU/WebGL2) -> noop without throwing
  const nodeCaps = detectAnime4KCapabilities();
  assert.equal(nodeCaps.webgpu, false);
  assert.equal(nodeCaps.webgl2, false);
  assert.equal(nodeCaps.preferredBackend, "noop");
  assert.equal(nodeCaps.recommendedPreset, "off");

  // Mocked WebGL2 with SwiftShader software renderer
  const { canvas } = createMockWebGL2Canvas({ rendererName: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))" });
  const swCaps = detectAnime4KCapabilities({
    gpu: null,
    createProbeCanvas: () => canvas,
    tierHint: { tier: "full" },
  });
  assert.equal(swCaps.webgl2, true);
  assert.equal(swCaps.isSoftwareRenderer, true);
  assert.equal(swCaps.recommendedPreset, "off");
});

test("WebGPU primary path mounts, imports external texture, clamps split-screen, resizes, and disposes cleanly", async () => {
  const { gpu, canvas, calls } = createMockWebGPUEnv();
  const engine = createAnime4KEngine({
    gpu,
    initialPreset: "ultra",
    initialSplitPosition: 1.5, // clamped to 1
  });

  assert.equal(engine.getState().splitPosition, 1);

  const backend = await engine.mount(createVideo(), canvas);
  assert.equal(backend, "webgpu");
  assert.equal(engine.getState().active, true);
  assert.equal(canvas.width, 1280);
  assert.equal(canvas.height, 720);

  engine.setSplitPosition(0.35);
  assert.equal(engine.renderFrame(), true);
  assert.equal(calls.importExternalTexture, 1);
  assert.equal(calls.draw, 1);
  assert.equal(calls.submit, 1);
  assert.ok(Math.abs(calls.lastUniforms[0] - 0.35) < 1e-5);
  assert.ok(calls.lastUniforms[1] > 0.8); // ultra sharpness

  // Off preset skips rendering without throwing
  engine.setPreset("off");
  assert.equal(engine.getState().active, false);
  assert.equal(engine.renderFrame(), false);
  assert.equal(calls.importExternalTexture, 1);

  engine.resize(1920, 1080);
  assert.equal(canvas.width, 1920);
  assert.equal(canvas.height, 1080);

  engine.dispose();
  assert.equal(engine.getState().mounted, false);
  assert.equal(engine.getState().backend, "noop");
  assert.ok(calls.destroy >= 2);
});

test("WebGL2 fallback path activates when WebGPU is unavailable and handles context loss/restoration", async () => {
  const { canvas, calls, dispatch } = createMockWebGL2Canvas();
  let lostReason = "";
  const engine = createAnime4KEngine({
    gpu: null,
    initialPreset: "balanced",
    onContextLost: (reason) => {
      lostReason = reason;
    },
  });

  const backend = await engine.attach(createVideo(), canvas);
  assert.equal(backend, "webgl2");
  assert.equal(engine.getState().active, true);

  engine.setSplitPosition(0.5);
  assert.equal(engine.renderFrame(), true);
  assert.equal(calls.texImage2D, 1);
  assert.equal(calls.drawArrays, 1);
  assert.equal(calls.uniforms.get("uSplitPosition"), 0.5);

  // Context loss pauses rendering cleanly
  dispatch("webglcontextlost");
  assert.equal(engine.getState().contextLost, true);
  assert.equal(engine.getState().active, false);
  assert.equal(lostReason, "WebGL2 context lost");
  assert.equal(engine.renderFrame(), false);

  // Context restored resumes rendering
  dispatch("webglcontextrestored");
  assert.equal(engine.getState().contextLost, false);
  assert.equal(engine.getState().active, true);
  assert.equal(engine.renderFrame(), true);
  assert.equal(calls.drawArrays, 2);

  engine.dispose();
  assert.ok(calls.deleteProgram >= 1);
  assert.ok(calls.deleteTexture >= 1);
});

test("graceful noop fallback when neither WebGPU nor WebGL2 is available", async () => {
  const emptyCanvas: Anime4KCanvasLike = {
    width: 0,
    height: 0,
    getContext: () => null,
  };
  const engine = createAnime4KEngine({ gpu: null, initialPreset: "balanced" });
  const backend = await engine.mount(createVideo(), emptyCanvas);
  assert.equal(backend, "noop");
  assert.equal(engine.getState().active, false);
  assert.equal(engine.renderFrame(), false);
  engine.dispose();
});

test("CORS-tainted video texture latches tainted state on both WebGPU and WebGL2 without throwing", async () => {
  const securityErr = new DOMException("The video element contains cross-origin data.", "SecurityError");

  // 1. WebGPU taint
  let gpuTaintedCount = 0;
  const gpuEnv = createMockWebGPUEnv({ throwOnImportExternalTexture: securityErr });
  const gpuEngine = createAnime4KEngine({
    gpu: gpuEnv.gpu,
    initialPreset: "balanced",
    onTainted: () => {
      gpuTaintedCount += 1;
    },
  });
  await gpuEngine.mount(createVideo(), gpuEnv.canvas);
  assert.equal(gpuEngine.renderFrame(), false);
  assert.equal(gpuEngine.getState().tainted, true);
  assert.equal(gpuEngine.getState().active, false);
  assert.equal(gpuTaintedCount, 1);
  // Subsequent frames are skipped immediately without calling importExternalTexture again
  assert.equal(gpuEngine.renderFrame(), false);
  assert.equal(gpuEnv.calls.importExternalTexture, 1);

  // 2. WebGL2 taint
  let glTaintedCount = 0;
  const glEnv = createMockWebGL2Canvas({ throwOnTexImage2D: securityErr });
  const glEngine = createAnime4KEngine({
    gpu: null,
    initialPreset: "balanced",
    onTainted: () => {
      glTaintedCount += 1;
    },
  });
  await glEngine.mount(createVideo(), glEnv.canvas);
  assert.equal(glEngine.renderFrame(), false);
  assert.equal(glEngine.getState().tainted, true);
  assert.equal(glTaintedCount, 1);
  assert.equal(glEngine.renderFrame(), false);
  assert.equal(glEnv.calls.texImage2D, 1);
});

test("WebGPU device.lost degrades gracefully to noop without unhandled rejections", async () => {
  let resolveLost: ((info: { reason?: string; message?: string }) => void) | null = null;
  let lostCallbackMsg = "";
  const gpuEnv = createMockWebGPUEnv({
    deviceLostResolver: (resolve) => {
      resolveLost = resolve;
    },
  });
  const engine = createAnime4KEngine({
    gpu: gpuEnv.gpu,
    initialPreset: "balanced",
    onContextLost: (msg) => {
      lostCallbackMsg = msg;
    },
  });

  await engine.mount(createVideo(), gpuEnv.canvas);
  assert.equal(engine.getState().backend, "webgpu");

  assert.ok(resolveLost);
  (resolveLost as (info: { reason?: string; message?: string }) => void)({
    reason: "destroyed",
    message: "GPU reset",
  });
  await Promise.resolve();

  assert.equal(engine.getState().contextLost, true);
  assert.equal(engine.getState().backend, "noop");
  assert.equal(engine.getState().active, false);
  assert.equal(lostCallbackMsg, "GPU reset");
});

test("A4K-Next Tier 2 WebGL2 uses zero-reallocation texStorage2D/texSubImage2D and uniform-only preset switching", async () => {
  let texStorageCalls = 0;
  let texSubImageCalls = 0;
  let texImageCalls = 0;
  let deleteProgramCalls = 0;
  const uniforms = new Map<string, number | [number, number]>();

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
      deleteProgramCalls += 1;
    },
    useProgram: () => {},
    getUniformLocation: (_p, name) => name,
    uniform1i: (loc, x) => {
      uniforms.set(String(loc), x);
    },
    uniform1f: (loc, x) => {
      uniforms.set(String(loc), x);
    },
    uniform2f: (loc, x, y) => {
      uniforms.set(String(loc), [x, y]);
    },
    createTexture: () => ({}),
    activeTexture: () => {},
    bindTexture: () => {},
    texParameteri: () => {},
    texStorage2D: () => {
      texStorageCalls += 1;
    },
    texSubImage2D: () => {
      texSubImageCalls += 1;
    },
    texImage2D: () => {
      texImageCalls += 1;
    },
    deleteTexture: () => {},
    viewport: () => {},
    drawArrays: () => {},
    isContextLost: () => false,
  };

  const canvas: Anime4KCanvasLike = {
    width: 0,
    height: 0,
    getContext: (id: string) => (id === "webgl2" ? gl : null),
  };

  const engine = createAnime4KEngine({ gpu: null, initialPreset: "fast" });
  const backend = await engine.mount(createVideo({ videoWidth: 1280, videoHeight: 720 }), canvas);
  assert.equal(backend, "webgl2");

  // Render 5 frames at same resolution -> 1 texStorage2D allocation, 5 texSubImage2D updates, 0 texImage2D
  for (let i = 0; i < 5; i += 1) {
    assert.equal(engine.renderFrame(), true);
  }
  assert.equal(texStorageCalls, 1);
  assert.equal(texSubImageCalls, 5);
  assert.equal(texImageCalls, 0);
  assert.equal(engine.getState().textureAllocations, 1);
  assert.equal(engine.getState().firstFrameVerified, true);

  // Uniform-only preset switch to cam-restore & hq -> 0 program deletions/recompiles
  engine.setPreset("cam-restore");
  assert.equal(engine.renderFrame(), true);
  assert.equal(deleteProgramCalls, 0);
  assert.ok(Number(uniforms.get("uCamRestoreStrength")) > 0.5);

  engine.setPreset("hq");
  assert.equal(engine.renderFrame(), true);
  assert.equal(deleteProgramCalls, 0);
  assert.equal(uniforms.get("uCamRestoreStrength"), 0);

  // Video dimension change triggers exactly 1 new immutable allocation
  assert.equal(engine.renderFrame(createVideo({ videoWidth: 1920, videoHeight: 1080 })), true);
  assert.equal(texStorageCalls, 2);
  assert.equal(engine.getState().textureAllocations, 2);

  engine.dispose();
});

test("A4K-Next Tier 3 WebGL1 and Tier 4 CSS/SVG cascade, videoFilter forwarding, and zero-black-frame CORS escalation", async () => {
  // 1. Parse videoFilter CSS (Flash Guard + Cinema profile)
  const parsed = parseVideoFilterCss("brightness(0.62) contrast(0.75) saturate(1.24)");
  assert.ok(Math.abs(parsed.brightness - 0.62) < 1e-4);
  assert.ok(Math.abs(parsed.contrast - 0.75) < 1e-4);
  assert.ok(Math.abs(parsed.saturate - 1.24) < 1e-4);

  // 2. Tier 3 WebGL1 fallback when WebGPU & WebGL2 are unavailable
  const gl1Uniforms = new Map<string, number>();
  let gl1Draws = 0;
  const gl1Canvas: Anime4KCanvasLike = {
    width: 0,
    height: 0,
    getContext: (id: string) => {
      if (id !== "webgl") return null;
      return {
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
        UNSIGNED_BYTE: 5121,
        TRIANGLES: 4,
        TRIANGLE_STRIP: 5,
        ARRAY_BUFFER: 0x8892,
        STATIC_DRAW: 0x88e4,
        FLOAT: 0x1406,
        createShader: () => ({}),
        shaderSource: () => {},
        compileShader: () => {},
        getShaderParameter: () => true,
        deleteShader: () => {},
        createProgram: () => ({}),
        attachShader: () => {},
        linkProgram: () => {},
        getProgramParameter: () => true,
        deleteProgram: () => {},
        useProgram: () => {},
        getUniformLocation: (_p: unknown, name: string) => name,
        getAttribLocation: () => 0,
        enableVertexAttribArray: () => {},
        vertexAttribPointer: () => {},
        createBuffer: () => ({}),
        bindBuffer: () => {},
        bufferData: () => {},
        deleteBuffer: () => {},
        uniform1i: (loc: unknown, x: number) => gl1Uniforms.set(String(loc), x),
        uniform1f: (loc: unknown, x: number) => gl1Uniforms.set(String(loc), x),
        uniform2f: () => {},
        createTexture: () => ({}),
        activeTexture: () => {},
        bindTexture: () => {},
        texParameteri: () => {},
        texImage2D: () => {},
        deleteTexture: () => {},
        viewport: () => {},
        drawArrays: () => {
          gl1Draws += 1;
        },
        isContextLost: () => false,
      };
    },
  };

  const gl1Engine = createAnime4KEngine({
    gpu: null,
    initialPreset: "balanced",
    initialVideoFilter: "brightness(0.62) contrast(0.75)",
  });
  assert.equal(await gl1Engine.mount(createVideo(), gl1Canvas), "webgl1");
  assert.equal(gl1Engine.renderFrame(), true);
  assert.equal(gl1Draws, 1);
  assert.ok(Math.abs((gl1Uniforms.get("uFilterBrightness") ?? 0) - 0.62) < 1e-4);
  assert.ok(Math.abs((gl1Uniforms.get("uFilterContrast") ?? 0) - 0.75) < 1e-4);
  gl1Engine.dispose();

  // 3. Tier 4 pure CSS color/contrast fallback (no SVG <feConvolveMatrix>) when no GPU APIs exist
  const noGlCanvas: Anime4KCanvasLike = { width: 0, height: 0, getContext: () => null };
  const cssEngine = createAnime4KEngine({
    gpu: null,
    initialPreset: "cam-restore",
    initialVideoFilter: "brightness(0.70)",
    allowCssFallback: true,
  });
  assert.equal(await cssEngine.mount(createVideo(), noGlCanvas), "css");
  assert.ok(!cssEngine.getState().cssFilter?.includes("url(#"));
  assert.ok(cssEngine.getState().cssFilter?.includes("contrast("));
  assert.ok(cssEngine.getState().cssFilter?.includes("brightness(0.70)"));
  assert.ok(buildCssUnsharpFilter("hq", "contrast(0.80)")?.includes("contrast(0.80)"));
  cssEngine.dispose();

  // 4. Zero-black-frame CORS escalation: first frame throws SecurityError -> never marks firstFrameVerified, escalates to CSS
  const securityErr = new DOMException("Tainted canvas", "SecurityError");
  const { canvas: taintedCanvas } = createMockWebGL2Canvas({ throwOnTexImage2D: securityErr });
  const corsEngine = createAnime4KEngine({
    gpu: null,
    initialPreset: "hq",
    initialVideoFilter: "brightness(0.65)",
    allowCssFallback: true,
  });
  assert.equal(await corsEngine.mount(createVideo(), taintedCanvas), "webgl2");
  assert.equal(corsEngine.getState().firstFrameVerified, false);
  assert.equal(corsEngine.renderFrame(), false);
  assert.equal(corsEngine.getState().firstFrameVerified, false);
  assert.equal(corsEngine.getState().tainted, true);
  assert.equal(corsEngine.getState().backend, "css");
  assert.ok(corsEngine.getState().cssFilter?.includes("brightness(0.65)"));
  corsEngine.dispose();
});

test("createAnime4KEngine defaults to 'off' when initialPreset is omitted", () => {
  const engine = createAnime4KEngine({ gpu: null });
  assert.equal(engine.getState().preset, "off");
  engine.dispose();
});

