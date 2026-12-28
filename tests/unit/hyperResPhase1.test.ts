import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";

import {
  createAnime4KEngine,
  type Anime4KCanvasLike,
  type Anime4KVideoSource,
  type Anime4KWebGPUAdapterLike,
  type Anime4KWebGPUBufferLike,
  type Anime4KWebGPUCanvasContextLike,
  type Anime4KWebGPUDeviceLike,
} from "../../src/lib/anime4kEngine";
import {
  ANIME4K_WGSL_COMPUTE_16CH_SHADER,
  ANIME4K_WGSL_COMPUTE_SHADER,
  ANIME4K_WGSL_PRESENT_SHADER,
  FRONTIER_16CH_WORKGROUP_SRAM_BYTES,
  REPVGG_16CH_PARAMS,
  REPVGG_8CH_PARAMS,
} from "../../src/lib/anime4kShaders";
import {
  SKIP_GRID_CELLS,
  SKIP_GRID_H,
  SKIP_GRID_W,
  createAnimeFrameSkipDetector,
  selectFrameSkipStrategy,
} from "../../src/lib/animeFrameSkip";
import {
  DEFAULT_HYPERRES_PID_CONFIG,
  createHyperResPidGovernor,
} from "../../src/lib/deviceGovernor";
import {
  Z4KW_REPVGG_16CH_PARAMS,
  Z4KW_REPVGG_8CH_PARAMS,
  parseZ4kwWeights,
} from "../../src/lib/hyperResWeights";

// ── 1. P0 WebGPU WGSL Uniformity & Bind-Group Slot Alignment ─────────────

test("Phase 1.1: WGSL compute shader fixes Dawn uniformity error via workgroupUniformLoad", () => {
  for (const [label, wgsl] of [
    ["8ch", ANIME4K_WGSL_COMPUTE_SHADER],
    ["16ch", ANIME4K_WGSL_COMPUTE_16CH_SHADER],
  ] as const) {
    assert.match(
      wgsl,
      /var<workgroup>\s+tileFlagUniform:\s*u32;/,
      `${label}: must declare workgroup tileFlagUniform`
    );
    assert.match(
      wgsl,
      /if\s*\(flatLocal == 0u\)\s*\{\s*tileFlagUniform = atomicLoad\(&tileVarianceFlag\);\s*\}/,
      `${label}: flatLocal == 0u must copy atomicLoad(&tileVarianceFlag) into tileFlagUniform`
    );
    assert.match(
      wgsl,
      /let tileActive = workgroupUniformLoad\(&tileFlagUniform\) != 0u;/,
      `${label}: must use workgroupUniformLoad(&tileFlagUniform) != 0u for uniform control flow`
    );
    assert.doesNotMatch(
      wgsl,
      /let tileActive = atomicLoad\(&tileVarianceFlag\) != 0u;/,
      `${label}: must NOT use non-uniform atomicLoad(&tileVarianceFlag) != 0u to gate workgroupBarrier`
    );
  }
});

test("Phase 1.1: WebGPU compute & present bind groups match WGSL @binding(0..5) and timestamp-query delivers GPU timing", async () => {
  const bindGroupCalls: Array<{ layout: unknown; entries: Array<{ binding: number; resource: unknown }> }> = [];
  const computeGroup0Tag = { tag: "compute-layout-0" };
  const computeGroup1Tag = { tag: "compute-layout-1" };
  const presentPipelineTag = { tag: "present-layout" };

  // Pre-build a 16-byte timestamp buffer representing 3.5 ms (3_500_000 ns)
  const tsAb = new ArrayBuffer(16);
  const tsDv = new DataView(tsAb);
  tsDv.setUint32(0, 1_000_000, true); // start lo
  tsDv.setUint32(4, 0, true); // start hi
  tsDv.setUint32(8, 4_500_000, true); // end lo (+3.5 ms)
  tsDv.setUint32(12, 0, true); // end hi

  const mockDevice: Anime4KWebGPUDeviceLike = {
    features: { has: (f: string) => f === "timestamp-query" },
    createShaderModule: () => ({}),
    createComputePipelineAsync: async () => ({
      getBindGroupLayout: (index: number) => (index === 0 ? computeGroup0Tag : computeGroup1Tag),
    }),
    createRenderPipeline: () => ({ getBindGroupLayout: () => presentPipelineTag }),
    createSampler: () => ({ tag: "sampler" }),
    createBuffer: (desc) => {
      const isRead = (desc.usage & 0x0001) !== 0;
      const buf: Anime4KWebGPUBufferLike = {
        destroy: () => {},
        mapAsync: isRead ? async () => {} : undefined,
        getMappedRange: isRead ? () => tsAb : undefined,
        unmap: isRead ? () => {} : undefined,
      };
      return buf;
    },
    createTexture: () => ({
      createView: () => ({ tag: "tex-view" }),
      destroy: () => {},
    }),
    createQuerySet: () => ({ destroy: () => {} }),
    importExternalTexture: () => ({ tag: "external-video-tex" }),
    createBindGroup: (descriptor) => {
      const d = descriptor as { layout: unknown; entries: Array<{ binding: number; resource: unknown }> };
      bindGroupCalls.push({ layout: d.layout, entries: d.entries });
      return { tag: "bind-group" };
    },
    createCommandEncoder: () => ({
      beginComputePass: () => ({
        setPipeline: () => {},
        setBindGroup: () => {},
        dispatchWorkgroups: () => {},
        end: () => {},
      }),
      beginRenderPass: () => ({
        setPipeline: () => {},
        setBindGroup: () => {},
        draw: () => {},
        end: () => {},
      }),
      copyTextureToTexture: () => {},
      resolveQuerySet: () => {},
      copyBufferToBuffer: () => {},
      finish: () => ({}),
    }),
    queue: {
      writeBuffer: () => {},
      copyExternalImageToTexture: () => {},
      submit: () => {},
    },
    destroy: () => {},
  };

  const mockAdapter: Anime4KWebGPUAdapterLike = {
    features: { has: (f: string) => f === "timestamp-query" },
    requestDevice: async () => mockDevice,
  };

  const mockGpuCtx: Anime4KWebGPUCanvasContextLike = {
    configure: () => {},
    getCurrentTexture: () => ({ createView: () => ({ tag: "swapchain-view" }) }),
  };

  const mockCanvas: Anime4KCanvasLike = {
    width: 1920,
    height: 1080,
    getContext: (type: string) => (type === "webgpu" ? mockGpuCtx : null),
  };

  const mockVideo: Anime4KVideoSource = {
    videoWidth: 960,
    videoHeight: 540,
    readyState: 4,
    currentTime: 1.0,
  };

  const timings: Array<{ gpuTimeMs: number; cpuTimeMs: number; source: "timestamp-query" | "raf-estimate" }> = [];
  const engine = createAnime4KEngine({
    initialPreset: "hq",
    preferredBackend: "webgpu",
    gpu: {
      requestAdapter: async () => mockAdapter,
      getPreferredCanvasFormat: () => "bgra8unorm",
    },
    onFrameTiming: (t) => timings.push(t),
  });

  const backend = await engine.mount(mockVideo, mockCanvas);
  assert.equal(backend, "webgpu");

  const rendered = engine.renderFrame(mockVideo);
  assert.equal(rendered, true);

  // Verify Phase 2 split compute bind groups: @group(0) cached static ping-pong [0..7] and @group(1) per-frame srcTex [0]
  const computeBg0 = bindGroupCalls.find((bg) => bg.layout === computeGroup0Tag);
  const computeBg1 = bindGroupCalls.find((bg) => bg.layout === computeGroup1Tag);
  assert.ok(computeBg0, "compute @group(0) static bind group must be created");
  assert.ok(computeBg1, "compute @group(1) per-frame srcTex bind group must be created");
  assert.deepEqual(
    computeBg0.entries.map((e) => e.binding),
    [0, 1, 2, 3, 4, 5, 6, 7],
    "compute @group(0) must have exact bindings 0..7 (dstTex, uniforms, colorMatrixBuffer, cnnWeights, historyTex, prevLatent, nextLatent, prevLuma/prevLumaOut)"
  );
  assert.deepEqual(
    computeBg1.entries.map((e) => e.binding),
    [0],
    "compute @group(1) must have exact binding 0 (srcTex)"
  );

  // Verify present bind group has exact 6 entries 0..5 matching ANIME4K_WGSL_PRESENT_SHADER
  const presentBg = bindGroupCalls.find((bg) => bg.layout === presentPipelineTag);
  assert.ok(presentBg, "present bind group must be created");
  assert.deepEqual(
    presentBg.entries.map((e) => e.binding),
    [0, 1, 2, 3, 4, 5],
    "present bind group must have exact 6 bindings 0..5 (samp, videoTexture, upscaledTex, uniforms, colorMatrixBuffer, historyTex)"
  );

  // Verify WGSL present shader declares all 6 bindings 0..5
  for (let b = 0; b <= 5; b++) {
    assert.match(
      ANIME4K_WGSL_PRESENT_SHADER,
      new RegExp(`@group\\(0\\)\\s+@binding\\(${b}\\)`),
      `ANIME4K_WGSL_PRESENT_SHADER must declare @binding(${b})`
    );
  }

  // Wait for async timestamp-query mapAsync readback
  await new Promise((r) => setTimeout(r, 15));
  const tsTiming = timings.find((t) => t.source === "timestamp-query");
  assert.ok(tsTiming, "timestamp-query readback must report real GPU execution time");
  assert.ok(
    Math.abs(tsTiming.gpuTimeMs - 3.5) < 0.01,
    `expected ~3.5ms from timestamp-query, got ${tsTiming.gpuTimeMs}`
  );

  engine.dispose();
});

// ── 2. End-to-End Trained RepVGG + SFU-Free Rational SPAN Weights ────────

test("Phase 1.2: RepVGG algebraic folding & SFU-free Rational SPAN math", async () => {
  const modPath = "../../scripts/generate-z4kw-weights.mjs";
  const gen = (await import(modPath)) as {
    foldRepVgg3x3And1x1: (
      w3: Float32Array,
      w1: Float32Array,
      b3: Float32Array,
      b1: Float32Array,
      inCh: number,
      outCh: number
    ) => { w: Float32Array; b: Float32Array };
    rationalSpanGate: (z: number) => number;
  };

  // Verify RepVGG 3x3 + 1x1 folding equals explicit 3x3 conv + 1x1 conv
  const inCh = 2;
  const outCh = 2;
  const w3 = new Float32Array(outCh * inCh * 9);
  const w1 = new Float32Array(outCh * inCh);
  const b3 = new Float32Array([0.1, -0.2]);
  const b1 = new Float32Array([0.05, 0.3]);
  for (let i = 0; i < w3.length; i++) w3[i] = ((i % 7) - 3) * 0.04;
  for (let i = 0; i < w1.length; i++) w1[i] = ((i % 5) - 2) * 0.08;

  const { w: wFolded, b: bFolded } = gen.foldRepVgg3x3And1x1(w3, b3, w1, b1, inCh, outCh);

  // Evaluate on a 3x3 patch with 2 input channels
  const patch = new Float32Array(inCh * 9);
  for (let i = 0; i < patch.length; i++) patch[i] = Math.sin(i * 1.3 + 0.5);

  for (let oc = 0; oc < outCh; oc++) {
    let explicitOut = b3[oc] + b1[oc];
    let foldedOut = bFolded[oc];
    for (let ic = 0; ic < inCh; ic++) {
      // 1x1 branch uses center pixel (k = 4)
      explicitOut += w1[oc * inCh + ic] * patch[ic * 9 + 4];
      for (let k = 0; k < 9; k++) {
        explicitOut += w3[(oc * inCh + ic) * 9 + k] * patch[ic * 9 + k];
        foldedOut += wFolded[(oc * inCh + ic) * 9 + k] * patch[ic * 9 + k];
      }
    }
    assert.ok(
      Math.abs(explicitOut - foldedOut) < 1e-5,
      `RepVGG folded output mismatch for oc=${oc}: explicit=${explicitOut}, folded=${foldedOut}`
    );
  }

  // Verify SFU-free Rational SPAN gate properties: 0.5 + 0.5 * z / (1 + |z|)
  assert.equal(gen.rationalSpanGate(0), 0.5);
  assert.ok(gen.rationalSpanGate(10) > 0.95 && gen.rationalSpanGate(10) < 1.0);
  assert.ok(gen.rationalSpanGate(-10) > 0.0 && gen.rationalSpanGate(-10) < 0.05);
  assert.ok(Math.abs(gen.rationalSpanGate(2) + gen.rationalSpanGate(-2) - 1.0) < 1e-6);
});

test("Phase 1.2: Z4KW RepVGG+SPAN 8ch & 16ch binaries, SRAM budget <= 16KB, and dialed-back WGSL post-sharpening", () => {
  const weightsDir = resolve(process.cwd(), "public/weights");
  const buf8 = readFileSync(resolve(weightsDir, "hyperres-repvgg-8ch.z4kw.bin"));
  const buf16 = readFileSync(resolve(weightsDir, "hyperres-repvgg-16ch.z4kw.bin"));

  const dec8 = parseZ4kwWeights(new Uint8Array(buf8.buffer, buf8.byteOffset, buf8.byteLength));
  const dec16 = parseZ4kwWeights(new Uint8Array(buf16.buffer, buf16.byteOffset, buf16.byteLength));

  assert.equal(dec8.paramCount, Z4KW_REPVGG_8CH_PARAMS);
  assert.equal(dec8.paramCount, REPVGG_8CH_PARAMS);
  assert.equal(dec8.paramCount, 1284);

  assert.equal(dec16.paramCount, Z4KW_REPVGG_16CH_PARAMS);
  assert.equal(dec16.paramCount, REPVGG_16CH_PARAMS);
  assert.equal(dec16.paramCount, 4868);

  const gz8Kb = gzipSync(buf8).byteLength / 1024;
  const gz16Kb = gzipSync(buf16).byteLength / 1024;
  assert.ok(gz8Kb <= 1.8, `8ch gzip ${gz8Kb.toFixed(2)} KB exceeds budget`);
  assert.ok(gz16Kb <= 4.8, `16ch gzip ${gz16Kb.toFixed(2)} KB exceeds budget`);

  // Verify 16ch workgroup SRAM stays strictly <= 16 KB (16384 bytes)
  assert.ok(
    FRONTIER_16CH_WORKGROUP_SRAM_BYTES <= 16384,
    `16ch workgroup SRAM ${FRONTIER_16CH_WORKGROUP_SRAM_BYTES} B exceeds 16 KB`
  );

  // Verify SFU-free Rational SPAN and INT8-S in-shader skip + dialed-back post-sharpening in WGSL
  for (const wgsl of [ANIME4K_WGSL_COMPUTE_SHADER, ANIME4K_WGSL_COMPUTE_16CH_SHADER]) {
    assert.match(wgsl, /spanGate\s*=\s*0\.5\s*\+\s*0\.5\s*\*\s*z2\s*\/\s*\(1\.0\s*\+\s*abs\(z2\)\)/);
    assert.match(wgsl, /feat3\[oc\]\s*=\s*clamp\(feat2\[oc\]\s*\+\s*z2\s*\*\s*spanGate,/);
    assert.match(wgsl, /postValleyScale\s*=\s*select\(1\.0,\s*0\.40,\s*runCnn\)/);
    assert.match(wgsl, /postBpScale\s*=\s*select\(1\.0,\s*0\.45,\s*runCnn\)/);
    assert.match(wgsl, /postSharpScale\s*=\s*select\(1\.0,\s*0\.45,\s*runCnn\)/);
  }
});

// ── 3. 32×18 Keyframe-Anchored Duplicate-Frame Skip Detector ─────────────

function makeAnimeCelGrid(): Float32Array {
  const g = new Float32Array(SKIP_GRID_CELLS);
  for (let y = 0; y < SKIP_GRID_H; y++) {
    for (let x = 0; x < SKIP_GRID_W; x++) {
      // Flat cel sky + sharp vertical character silhouette edge at x = 14..20
      const base = x >= 14 && x <= 20 && y >= 4 && y <= 15 ? 0.72 : 0.18;
      g[y * SKIP_GRID_W + x] = base;
    }
  }
  return g;
}

test("Phase 1.3: 32×18 detector accepts on-2s/on-3s holds with H.264 noise, rejects lip-flaps, pans, fades, and cuts", () => {
  const detector = createAnimeFrameSkipDetector();
  const baseCel = makeAnimeCelGrid();
  const mobileCtx = { backend: "webgl2" as const, isMobile: true };

  // Frame 0: anchor initialization -> must render
  const d0 = detector.evaluateLuma(baseCel, mobileCtx);
  assert.equal(d0.action, "render");
  assert.equal(d0.reason, "anchor-init");

  // Frame 1 & 2 (on-3s hold with zero-mean H.264 P/B compression noise ±0.004) -> must skip (0ms)
  const noisyHold = new Float32Array(baseCel);
  for (let i = 0; i < noisyHold.length; i++) {
    const noise = (i % 2 === 0 ? 1 : -1) * 0.004;
    noisyHold[i] = Math.max(0, Math.min(1, noisyHold[i] + noise));
  }
  const d1 = detector.evaluateLuma(noisyHold, mobileCtx);
  assert.equal(d1.action, "skip");
  assert.equal(d1.reason, "hold-skip");
  assert.equal(d1.holdStreak, 1);

  const d2 = detector.evaluateLuma(noisyHold, mobileCtx);
  assert.equal(d2.action, "skip");
  assert.equal(d2.holdStreak, 2);

  // Localized lip-flap / eye blink (only 3 cells change) -> must REJECT skip
  const lipFlap = new Float32Array(baseCel);
  lipFlap[8 * SKIP_GRID_W + 16] = 0.25;
  lipFlap[8 * SKIP_GRID_W + 17] = 0.25;
  lipFlap[9 * SKIP_GRID_W + 16] = 0.28;
  const dLip = detector.evaluateLuma(lipFlap, mobileCtx);
  assert.equal(dLip.action, "render");
  assert.equal(dLip.reason, "local-motion");

  // Re-anchor on clean cel, then test slow camera pan (coherent signed edge-phase shift)
  detector.reset();
  const panAnchor = new Float32Array(SKIP_GRID_CELLS);
  const panNext = new Float32Array(SKIP_GRID_CELLS);
  for (let y = 0; y < SKIP_GRID_H; y++) {
    for (let x = 0; x < SKIP_GRID_W; x++) {
      panAnchor[y * SKIP_GRID_W + x] = 0.5 + 0.35 * Math.sin((x + 0.3 * y) * 0.45);
      panNext[y * SKIP_GRID_W + x] = 0.5 + 0.35 * Math.sin((x - 0.12 + 0.3 * y) * 0.45);
    }
  }
  assert.equal(detector.evaluateLuma(panAnchor, mobileCtx).action, "render");
  const dPan = detector.evaluateLuma(panNext, mobileCtx);
  assert.equal(dPan.action, "render", "slow camera pan must be rejected (not skipped)");

  // Re-anchor, then test gradual fade-to-black (per-frame -0.004 over 5 frames -> cumulative -0.020 vs anchor)
  detector.reset();
  assert.equal(detector.evaluateLuma(baseCel, mobileCtx).action, "render");
  let fadeRendered = false;
  for (let step = 1; step <= 5; step++) {
    const faded = new Float32Array(baseCel);
    for (let i = 0; i < faded.length; i++) {
      faded[i] = Math.max(0, faded[i] - step * 0.004);
    }
    const dFade = detector.evaluateLuma(faded, mobileCtx);
    if (dFade.action === "render" && dFade.reason === "luma-fade") {
      fadeRendered = true;
      break;
    }
  }
  assert.equal(fadeRendered, true, "gradual fade must trigger keyframe-anchored luma-fade render");

  // Hard scene cut -> must set sceneCut: true and render
  const sceneCutGrid = new Float32Array(SKIP_GRID_CELLS);
  sceneCutGrid.fill(0.92);
  const dCut = detector.evaluateLuma(sceneCutGrid, mobileCtx);
  assert.equal(dCut.action, "render");
  assert.equal(dCut.sceneCut, true);
  assert.equal(dCut.reason, "scene-cut");
});

test("Phase 1.3: Strategy A vs Strategy C policy & automatic thermal/battery fallback", () => {
  // Desktop cool plugged-in WebGPU -> Strategy C (hybrid-refine)
  assert.equal(
    selectFrameSkipStrategy({
      backend: "webgpu",
      isMobile: false,
      onBattery: false,
      thermalHeadroom: 0.3,
      thermalStatus: 0,
    }),
    "hybrid-refine"
  );

  // Mobile, WebGL2, battery, or warm thermal -> Strategy A (skip-0ms)
  assert.equal(
    selectFrameSkipStrategy({ backend: "webgpu", isMobile: true, onBattery: false }),
    "skip-0ms"
  );
  assert.equal(
    selectFrameSkipStrategy({ backend: "webgl2", isMobile: false, onBattery: false }),
    "skip-0ms"
  );
  assert.equal(
    selectFrameSkipStrategy({ backend: "webgpu", isMobile: false, onBattery: true }),
    "skip-0ms"
  );
  assert.equal(
    selectFrameSkipStrategy({ backend: "webgpu", isMobile: false, thermalHeadroom: 0.7 }),
    "skip-0ms"
  );

  // Strategy C refines up to maxHybridRefinePasses (2) then drops to 0ms skip
  const det = createAnimeFrameSkipDetector();
  const cel = makeAnimeCelGrid();
  const deskCool = { backend: "webgpu" as const, isMobile: false, onBattery: false, thermalHeadroom: 0.2 };
  assert.equal(det.evaluateLuma(cel, deskCool).action, "render");
  assert.equal(det.evaluateLuma(cel, deskCool).action, "refine");
  assert.equal(det.evaluateLuma(cel, deskCool).action, "refine");
  assert.equal(det.evaluateLuma(cel, deskCool).action, "skip");
});

// ── 4. Dual-Loop Closed-Loop PID + 5s Predictive Thermal Governor ────────

test("Phase 1.4: Dual-Loop PID + 5s predictive thermal feedforward + <1-frame deadbeat reflex", () => {
  const pid = createHyperResPidGovernor();
  let t = 1000;

  // Steady on-budget frames (8ms <= 10ms target) -> stays at 1.0 with zero oscillation
  for (let i = 0; i < 10; i++) {
    t += 42;
    const out = pid.update({ gpuFrameMs: 8.0, thermalHeadroom5s: 0.3, nowMs: t });
    assert.equal(out.deadbeatTriggered, false);
    assert.equal(out.drsScale, 1.0);
  }

  // Single-frame sakuga spike (19ms > 1.45 * 11.5ms = 16.675ms) -> immediate <1-frame deadbeat reflex drop
  t += 42;
  const spike = pid.update({ gpuFrameMs: 19.0, thermalHeadroom5s: 0.3, nowMs: t });
  assert.equal(spike.deadbeatTriggered, true);
  assert.ok(
    spike.drsScale <= 0.85,
    `deadbeat reflex must immediately drop drsScale, got ${spike.drsScale}`
  );

  // Sustained mild overload (14.5ms > 11.5 + 1.0 deadband) -> smoothly settles downward without wild oscillation
  pid.reset();
  t = 5000;
  const scales: number[] = [];
  for (let i = 0; i < 20; i++) {
    t += 42;
    const out = pid.update({ gpuFrameMs: 14.5, thermalHeadroom5s: 0.35, nowMs: t });
    scales.push(out.drsScale);
  }
  assert.ok(scales[scales.length - 1] < 0.98, "PID should lower DRS scale under sustained overload");
  for (let i = 1; i < scales.length; i++) {
    assert.ok(
      Math.abs(scales[i] - scales[i - 1]) <= 0.08,
      `PID step ${i} oscillated too sharply: ${scales[i - 1]} -> ${scales[i]}`
    );
  }

  // 5s predictive thermal feedforward ramp (headroom rising 0.68 -> 0.88) preemptively caps drsScale
  pid.reset();
  t = 10000;
  pid.update({ gpuFrameMs: 7.0, thermalHeadroom5s: 0.68, nowMs: t });
  t += 2500;
  const hot = pid.update({ gpuFrameMs: 7.0, thermalHeadroom5s: 0.88, nowMs: t });
  assert.ok(
    hot.thermalDrsCap < 0.85 && hot.drsScale <= hot.thermalDrsCap + 1e-6,
    `5s predictive thermal headroom must cap drsScale (got drs=${hot.drsScale}, cap=${hot.thermalDrsCap})`
  );
  assert.ok(hot.drsScale >= DEFAULT_HYPERRES_PID_CONFIG.minDrsScale);
});
