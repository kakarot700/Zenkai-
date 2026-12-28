import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ANIME4K_GLSL1_FAST_12TAP_FRAGMENT_SHADER,
  ANIME4K_GLSL1_NANO_6TAP_FRAGMENT_SHADER,
  ANIME4K_GLSL_LITE_V2_COMPOSITE_FRAGMENT_SHADER,
  ANIME4K_GLSL_LITE_V2_RESIDUAL_FRAGMENT_SHADER,
  ANIME4K_GLSL_LITE_V2_TILEGATE_FRAGMENT_SHADER,
  ANIME4K_WGSL_COMPUTE_SHADER,
  DRS_TIER_MAX_PIXELS,
  FAST_TIER_SHADER_PROFILES,
  FRONTIER_CNN_PARAMS,
  FRONTIER_WORKGROUP_SRAM_BYTES,
  computeDrsTargetDimensions,
  createAnime4KEngine,
  selectFastTierShaderProfile,
  type Anime4KCanvasLike,
  type Anime4KVideoSource,
} from "../../src/lib/anime4kEngine.js";
import { classifyMobileGpuRenderer } from "../../src/lib/graphicsTier.js";
import {
  THERMAL_LADDER_DOWN_MS,
  THERMAL_LADDER_UP_MS,
  createThermalLadderController,
  evaluateThermalLadder5Step,
} from "../../src/lib/deviceGovernor.js";
import { disambiguateMaliG57ViaTmu, runCalib3 } from "../../src/lib/hyperResCalib.js";
import { Z4KW_EXPECTED_PARAMS, parseZ4kwWeights } from "../../src/lib/hyperResWeights.js";

test("Wave 2 Low-End True-SR profiles: Lite v2 (3-pass WebGL2), Fast (12-tap WebGL1), Nano (6-tap floor)", () => {
  const lite = selectFastTierShaderProfile("webgl2", "hyperres-2x-lite-v2");
  assert.equal(lite.id, "hyperres-2x-lite-v2");
  assert.equal(lite.passCount, 3);
  assert.equal(lite.tapCount, 6);
  assert.equal(lite.shaderVariant, "lite-v2");

  // Lite v2 degrades cleanly to 12-tap zero-FBO Fast on WebGL1
  const liteOnGl1 = selectFastTierShaderProfile("webgl1", "hyperres-2x-lite-v2");
  assert.equal(liteOnGl1.id, "hyperres-2x-fast");
  assert.equal(liteOnGl1.passCount, 1);
  assert.equal(liteOnGl1.tapCount, 12);

  const nano = selectFastTierShaderProfile("webgl1", "hyperres-2x-nano");
  assert.equal(nano.id, "hyperres-2x-nano");
  assert.equal(nano.passCount, 1);
  assert.equal(nano.tapCount, 6);
  assert.equal(nano.shaderVariant, "nano-6tap");

  assert.ok(FAST_TIER_SHADER_PROFILES["hyperres-2x-lite-v2"]);
  assert.ok(FAST_TIER_SHADER_PROFILES["hyperres-2x-fast"]);
  assert.ok(FAST_TIER_SHADER_PROFILES["hyperres-2x-nano"]);
});

test("Wave 2 Low-End GLSL shaders enforce mediump FP16 rules (highp UVs, 32.0 scale, FP16_EPS, zero exp/pow/atan)", () => {
  const shaders = [
    ["Lite v2 TileGate", ANIME4K_GLSL_LITE_V2_TILEGATE_FRAGMENT_SHADER],
    ["Lite v2 Residual", ANIME4K_GLSL_LITE_V2_RESIDUAL_FRAGMENT_SHADER],
    ["Lite v2 Composite", ANIME4K_GLSL_LITE_V2_COMPOSITE_FRAGMENT_SHADER],
    ["Fast 12-tap", ANIME4K_GLSL1_FAST_12TAP_FRAGMENT_SHADER],
    ["Nano 6-tap", ANIME4K_GLSL1_NANO_6TAP_FRAGMENT_SHADER],
  ] as const;

  for (const [name, src] of shaders) {
    assert.ok(src.includes("#ifdef GL_FRAGMENT_PRECISION_HIGH"), `${name} missing GL_FRAGMENT_PRECISION_HIGH`);
    assert.ok(src.includes("precision mediump float"), `${name} missing mediump float`);
    assert.ok(src.includes("highp vec2 vUv"), `${name} missing highp UVs`);
    assert.ok(src.includes("32.0"), `${name} missing 32.0 gradient scale`);
    assert.ok(src.includes("0.00048828125"), `${name} missing FP16_EPS = 0.00048828125`);
    assert.ok(!/\bexp\s*\(/.test(src), `${name} must NOT call exp()`);
    assert.ok(!/\bpow\s*\(/.test(src), `${name} must NOT call pow()`);
    assert.ok(!/\batan\s*\(/.test(src), `${name} must NOT call atan()`);
  }

  // Lite v2 uses 128.0 / 255.0 bias
  assert.ok(ANIME4K_GLSL_LITE_V2_RESIDUAL_FRAGMENT_SHADER.includes("128.0 / 255.0"));
  assert.ok(ANIME4K_GLSL_LITE_V2_COMPOSITE_FRAGMENT_SHADER.includes("128.0 / 255.0"));
});

test("classifyMobileGpuRenderer() + 16px-aligned mobile DRS caps & Calib-3 Mali-G57 TMU disambiguation", () => {
  const adreno610 = classifyMobileGpuRenderer("Adreno (TM) 610");
  assert.equal(adreno610.gpuClass, "adreno-610");
  assert.equal(adreno610.recommendedProfile, "hyperres-2x-lite-v2");
  assert.equal(adreno610.drsTier, "mobile-balanced");
  const adrenoDrs = computeDrsTargetDimensions({
    stageWidth: 1920,
    stageHeight: 1080,
    tier: adreno610.drsTier,
  });
  assert.ok(adrenoDrs.width <= 1568 && adrenoDrs.height <= 880);
  assert.equal(adrenoDrs.width % 16, 0);
  assert.equal(adrenoDrs.height % 16, 0);

  const maliG52 = classifyMobileGpuRenderer("Mali-G52 MC2");
  assert.equal(maliG52.gpuClass, "mali-g52-mc2");
  assert.equal(maliG52.drsTier, "mobile-mali-mid");
  assert.equal(DRS_TIER_MAX_PIXELS["mobile-mali-mid"], 921_600);
  const maliDrs = computeDrsTargetDimensions({
    stageWidth: 1920,
    stageHeight: 1080,
    tier: maliG52.drsTier,
  });
  assert.ok(maliDrs.width <= 1280 && maliDrs.height <= 720);

  const powervr = classifyMobileGpuRenderer("PowerVR Rogue GE8320");
  assert.equal(powervr.gpuClass, "powervr-ge8320");
  assert.equal(powervr.recommendedProfile, "hyperres-2x-nano");
  assert.equal(powervr.drsTier, "mobile-ultra-low");
  const pvrDrs = computeDrsTargetDimensions({
    stageWidth: 1920,
    stageHeight: 1080,
    tier: powervr.drsTier,
  });
  assert.ok(pvrDrs.width <= 960 && pvrDrs.height <= 544);

  // Ambiguous Mali-G57 triggers TMU micro-probe in Calib-3
  const ambigG57 = classifyMobileGpuRenderer("Mali-G57");
  assert.equal(ambigG57.needsTmuProbe, true);
  assert.equal(disambiguateMaliG57ViaTmu(1.4).gpuClass, "mali-g57-mc2");
  assert.equal(disambiguateMaliG57ViaTmu(3.8).gpuClass, "mali-g57-mp1");

  const calibMp1 = runCalib3({
    gpuSignature: "Mali-G57",
    isMobile: true,
    force: true,
    storage: null,
    runProbe: (name) => (name === "tmu" ? 3.6 : 1.2),
  });
  assert.equal(calibMp1.mobileGpuClass, "mali-g57-mp1");
  assert.equal(calibMp1.drsTier, "mobile-mali-mid");
  assert.ok(calibMp1.probes.some((p) => p.name === "tmu" && !p.skipped));

  const calibMc2 = runCalib3({
    gpuSignature: "Mali-G57",
    isMobile: true,
    force: true,
    storage: null,
    runProbe: (name) => (name === "tmu" ? 1.5 : 1.2),
  });
  assert.equal(calibMc2.mobileGpuClass, "mali-g57-mc2");
  assert.equal(calibMc2.drsTier, "mobile-balanced");
});

test("5-step DRS-first thermal ladder with 2.5s down / 20s up hysteresis", () => {
  assert.equal(evaluateThermalLadder5Step(0.5).step, 0);
  assert.equal(evaluateThermalLadder5Step(0.76).step, 1);
  assert.equal(evaluateThermalLadder5Step(0.76).drsRungDrop, 1);
  assert.equal(evaluateThermalLadder5Step(0.86).step, 2);
  assert.equal(evaluateThermalLadder5Step(0.86).shaderProfile, "hyperres-2x-fast");
  assert.equal(evaluateThermalLadder5Step(0.91).step, 3);
  assert.equal(evaluateThermalLadder5Step(0.91).shaderProfile, "hyperres-2x-nano");
  assert.equal(evaluateThermalLadder5Step(0.96).step, 4);
  assert.equal(evaluateThermalLadder5Step(0.96).force544p, true);
  assert.equal(evaluateThermalLadder5Step(0.98).step, 5);
  assert.equal(evaluateThermalLadder5Step(0.98).emergencyOff, true);

  const ctrl = createThermalLadderController();
  assert.equal(ctrl.update(0.86, 0).step, 0);
  assert.equal(ctrl.update(0.86, THERMAL_LADDER_DOWN_MS - 100).step, 0);
  assert.equal(ctrl.update(0.86, THERMAL_LADDER_DOWN_MS).step, 2);

  // Cooling back down requires full 20s upshift hysteresis
  assert.equal(ctrl.update(0.4, 10_000).step, 2);
  assert.equal(ctrl.update(0.4, 10_000 + THERMAL_LADDER_UP_MS - 500).step, 2);
  assert.equal(ctrl.update(0.4, 10_000 + THERMAL_LADDER_UP_MS).step, 0);
});

test("WebGL2 Lite v2 calls invalidateFramebuffer ONLY on offscreen FBOs, never on default framebuffer (null)", async () => {
  let boundFbo: unknown = null;
  const invalidatedTargets: Array<{ fbo: unknown; attachments: number[] }> = [];
  const glMock = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    TEXTURE_2D: 0x0de1,
    TEXTURE0: 0x84c0,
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
    FRAMEBUFFER: 0x8d40,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    UNIFORM_BUFFER: 0x8a11,
    DYNAMIC_DRAW: 0x88e8,
    COLOR_ATTACHMENT0: 0x8ce0,
    COLOR_ATTACHMENT1: 0x8ce1,
    NO_ERROR: 0,
    createBuffer: () => ({}),
    bindBuffer: () => {},
    bufferData: () => {},
    bufferSubData: () => {},
    deleteBuffer: () => {},
    getUniformBlockIndex: () => 0,
    uniformBlockBinding: () => {},
    bindBufferBase: () => {},
    checkFramebufferStatus: () => 0x8cd5,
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
    getUniformLocation: () => ({}),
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
    createFramebuffer: () => ({ fboId: Math.random() }),
    bindFramebuffer: (_t: number, fb: unknown | null) => {
      boundFbo = fb;
    },
    framebufferTexture2D: () => {},
    drawBuffers: () => {},
    invalidateFramebuffer: (_t: number, attachments: number[]) => {
      invalidatedTargets.push({ fbo: boundFbo, attachments });
    },
    deleteFramebuffer: () => {},
    viewport: () => {},
    drawArrays: () => {},
    getError: () => 0,
  };
  const canvas: Anime4KCanvasLike = {
    width: 1280,
    height: 720,
    getContext: (id: string) => (id === "webgl2" ? glMock : null),
  };
  const video: Anime4KVideoSource = { videoWidth: 640, videoHeight: 360, readyState: 4, currentTime: 1.0 };

  const engine = createAnime4KEngine({
    preferredBackend: "webgl2",
    fastTierProfile: "hyperres-2x-lite-v2",
    initialPreset: "auto",
  });
  await engine.mount(video, canvas);
  assert.equal(engine.renderFrame(video), true);
  assert.ok(invalidatedTargets.length >= 1);
  for (const call of invalidatedTargets) {
    assert.notEqual(call.fbo, null, "invalidateFramebuffer must NEVER be called on default framebuffer (null)");
    assert.deepEqual(call.attachments, [0x8ce0, 0x8ce1]);
  }
  assert.equal(boundFbo, null, "default framebuffer must be bound before final draw");

  // Interactive scrub/drawer yield steps down to Nano and restores cleanly
  engine.setInteractiveYield(true);
  assert.equal(engine.getState().interactiveYield, true);
  assert.equal(engine.getState().activeFastProfile, "hyperres-2x-nano");
  engine.setInteractiveYield(false);
  assert.equal(engine.getState().interactiveYield, false);
  engine.dispose();
});

test("Frontier WebGPU + TELA: <= 8 KB workgroup SRAM (~4.30 KB), 1,372-param .z4kw.bin, hard TELA history reset", () => {
  assert.ok(FRONTIER_WORKGROUP_SRAM_BYTES <= 8192);
  assert.equal(FRONTIER_WORKGROUP_SRAM_BYTES, 4404);
  assert.equal(FRONTIER_CNN_PARAMS, 1372);
  assert.equal(Z4KW_EXPECTED_PARAMS, 1372);

  assert.ok(ANIME4K_WGSL_COMPUTE_SHADER.includes("sramRgbaPacked"));
  assert.ok(ANIME4K_WGSL_COMPUTE_SHADER.includes("sramLuma"));
  assert.ok(ANIME4K_WGSL_COMPUTE_SHADER.includes("coherence"));
  assert.ok(ANIME4K_WGSL_COMPUTE_SHADER.includes("yDown1"));
  assert.ok(ANIME4K_WGSL_COMPUTE_SHADER.includes("yDown2"));
  assert.ok(ANIME4K_WGSL_COMPUTE_SHADER.includes("TELA_SCENE_CUT_THRESH"));
  assert.ok(ANIME4K_WGSL_COMPUTE_SHADER.includes("historyTex"));

  // Verify regenerated committed 1,372-param .z4kw.bin packs parse cleanly
  const packBuf = readFileSync(resolve(process.cwd(), "public/weights/hyperres-2x-balanced.z4kw.bin"));
  const parsed = parseZ4kwWeights(packBuf);
  assert.equal(parsed.paramCount, 1372);
  assert.equal(parsed.float32.length, 1372);
});
