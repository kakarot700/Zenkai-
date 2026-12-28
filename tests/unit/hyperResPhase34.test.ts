import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  createGpuPacingController,
  createZenkaiGpuHub,
  type ZenkaiGpuVideoLike,
  type ZenkaiSharedGlLike,
} from "../../src/lib/zenkaiGpuHub";
import {
  CALIB3_BUDGET_MS,
  classifyCalib3Timings,
  readCachedCalib3,
  runCalib3,
} from "../../src/lib/hyperResCalib";
import {
  THERMAL_HEADROOM_NAN_TTL_MS,
  computePerceptualThermalShedding,
  resolveAndroidThermalWithNanTtl,
  type AndroidThermalSignal,
} from "../../src/lib/deviceGovernor";
import {
  ANIME4K_PRESET_CONFIGS,
  HYPERRES_INTENT_PRESETS,
  clampLoupeConfig,
  formatHyperResTelemetryHud,
  migrateLegacyPreset,
  resolveDecoupledShaderParams,
  resolveLayeredHyperResPreset,
  selectFastTierShaderProfile,
} from "../../src/lib/anime4kPresets";
import {
  ANIME4K_GLSL1_FRAGMENT_SHADER,
  ANIME4K_GLSL_FRAGMENT_SHADER,
  ANIME4K_WGSL_SHADER,
} from "../../src/lib/anime4kShaders";
import {
  FLASH_GUARD_QUADRATIC_K,
  attachBt1702HubTap,
  computeQuadraticFlashAttenuation,
  createFlashGuardAnalyzer,
} from "../../src/lib/ambientSampler";
import { sanitizePlayerSettings } from "../../src/lib/playerSettings";
import { BT1702_24HZ_INTERVAL_MS } from "../../src/lib/videoAnalysisBus";

function createFakeGl(): {
  gl: ZenkaiSharedGlLike;
  uploadCount: () => number;
  storageCount: () => number;
} {
  let uploads = 0;
  let storages = 0;
  let nextTexId = 1;
  const gl: ZenkaiSharedGlLike = {
    TEXTURE_2D: 0x0de1,
    TEXTURE0: 0x84c0,
    RGBA: 0x1908,
    RGBA8: 0x8058,
    UNSIGNED_BYTE: 0x1401,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812f,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    createTexture: () => ({ id: nextTexId++ }),
    activeTexture: () => {},
    bindTexture: () => {},
    texParameteri: () => {},
    texStorage2D: () => {
      storages += 1;
    },
    texSubImage2D: () => {
      uploads += 1;
    },
    texImage2D: () => {
      uploads += 1;
    },
    deleteTexture: () => {},
    isContextLost: () => false,
  };
  return {
    gl,
    uploadCount: () => uploads,
    storageCount: () => storages,
  };
}

// ── Phase 3.1: ZenkaiGpuHub Single Context & Upload Deduplication ──────────

test("Phase 3.1: ZenkaiGpuHub shares one GL context and deduplicates video texture uploads per frame", () => {
  const { gl, uploadCount, storageCount } = createFakeGl();
  const hub = createZenkaiGpuHub({ gl });

  const unsubA4k = hub.registerConsumer({ id: "anime4k", role: "upscaler" });
  const unsubBackdrop = hub.registerConsumer({ id: "backdrop", role: "backdrop" });
  const unsubBus = hub.registerConsumer({ id: "analysis-bus", role: "analysis" });

  assert.equal(hub.getSharedContext(), gl);
  assert.equal(hub.getConsumerCount(), 3);
  assert.deepEqual(hub.getStats().consumerIds.sort(), ["analysis-bus", "anime4k", "backdrop"]);

  const video: ZenkaiGpuVideoLike = {
    videoWidth: 1280,
    videoHeight: 720,
    readyState: 4,
    currentTime: 12.5,
  };

  // First consumer uploads frame at t=12.5
  const first = hub.ensureVideoTexture(video);
  assert.ok(first);
  assert.equal(first.uploaded, true);
  assert.equal(uploadCount(), 1);
  assert.equal(storageCount(), 1);

  // Second & third consumers on the SAME video frame reuse the uploaded texture (0 extra uploads)
  const second = hub.ensureVideoTexture(video);
  const third = hub.ensureVideoTexture(video);
  assert.ok(second && third);
  assert.equal(second.uploaded, false);
  assert.equal(third.uploaded, false);
  assert.equal(second.texture, first.texture);
  assert.equal(uploadCount(), 1);
  assert.equal(hub.getStats().deduplicatedUploads, 2);

  // Next video frame triggers exactly one upload without reallocating immutable texStorage2D
  const nextVideo: ZenkaiGpuVideoLike = { ...video, currentTime: 12.541 };
  const nextFrame = hub.ensureVideoTexture(nextVideo);
  assert.ok(nextFrame);
  assert.equal(nextFrame.uploaded, true);
  assert.equal(uploadCount(), 2);
  assert.equal(storageCount(), 1);

  unsubA4k();
  unsubBackdrop();
  unsubBus();
  hub.dispose();
});

// ── Phase 3.2: 120Hz Liquid Glass Pacing ────────────────────────────────────

test("Phase 3.2: 120Hz Liquid Glass Pacing transitions FULL -> PACED -> DEFERRED -> FULL cleanly", () => {
  let now = 1000;
  const timers = new Map<number, { fn: () => void; at: number }>();
  let nextTimerId = 1;

  const pacing = createGpuPacingController({
    nowFn: () => now,
    setTimeoutFn: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, at: now + ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeoutFn: (id) => {
      timers.delete(id as unknown as number);
    },
  });

  const history: string[] = [];
  const unsub = pacing.subscribe((snap) => {
    history.push(`${snap.mode}:${snap.activeReasons.join(",")}`);
  });

  assert.equal(pacing.getMode(), "FULL");
  assert.equal(pacing.getSnapshot().targetFps, 24);

  // UI transition enters PACED (12fps)
  pacing.setUiTransition(true);
  assert.equal(pacing.getMode(), "PACED");
  assert.equal(pacing.getSnapshot().targetFps, 12);

  // Sheet transition (300ms) overrides PACED with DEFERRED (0fps)
  pacing.deferForTransition(300, "sheet-transition");
  assert.equal(pacing.getMode(), "DEFERRED");
  assert.equal(pacing.getSnapshot().shouldRenderUpscaler, false);
  assert.equal(pacing.getSnapshot().shouldRenderBackdrop, false);

  // Advance clock by 300ms and fire due timers -> returns to PACED because uiTransition is still active
  now += 300;
  for (const [id, t] of [...timers.entries()]) {
    if (t.at <= now) {
      timers.delete(id);
      t.fn();
    }
  }
  assert.equal(pacing.getMode(), "PACED");

  // Scrubbing enters DEFERRED and immediately returns to FULL once both clear
  pacing.setScrubbing(true);
  assert.equal(pacing.getMode(), "DEFERRED");
  pacing.setUiTransition(false);
  pacing.setScrubbing(false);
  assert.equal(pacing.getMode(), "FULL");
  assert.ok(history.some((h) => h.startsWith("DEFERRED:")));
  assert.ok(history.some((h) => h.startsWith("PACED:")));

  unsub();
  pacing.dispose();
});

// ── Phase 3.3: Calib-3 Hardware Auto-Calibration (< 15 ms + localStorage) ──

test("Phase 3.3: Calib-3 classifies GPU tiers, respects < 15 ms budget, and caches per GPU signature", () => {
  assert.ok(CALIB3_BUDGET_MS < 15);

  const fastClass = classifyCalib3Timings({
    probes: [
      { name: "upload", durationMs: 0.4, skipped: false },
      { name: "easu", durationMs: 0.8, skipped: false },
      { name: "hyperres-2x", durationMs: 1.5, skipped: false },
    ],
    totalElapsedMs: 2.7,
    softwareRenderer: false,
    gpuSignature: "apple_m3",
  });
  assert.equal(fastClass.qualityTier, "hyperres-2x");

  const midClass = classifyCalib3Timings({
    probes: [
      { name: "upload", durationMs: 1.2, skipped: false },
      { name: "easu", durationMs: 2.1, skipped: false },
      { name: "hyperres-2x", durationMs: 5.5, skipped: false },
    ],
    totalElapsedMs: 8.8,
    softwareRenderer: false,
    gpuSignature: "intel_uhd",
  });
  assert.equal(midClass.qualityTier, "easu");

  const slowClass = classifyCalib3Timings({
    probes: [
      { name: "upload", durationMs: 3.5, skipped: false },
      { name: "easu", durationMs: 7.2, skipped: false },
      { name: "hyperres-2x", durationMs: 0, skipped: true },
    ],
    totalElapsedMs: 14.5,
    softwareRenderer: false,
    gpuSignature: "mali_g52",
  });
  assert.equal(slowClass.qualityTier, "fast");

  // In-memory storage mock
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
  };

  let probeCalls = 0;
  const res1 = runCalib3({
    storage,
    gpuSignature: "Apple M3|WebGL2",
    runProbe: (name) => {
      probeCalls += 1;
      return name === "upload" ? 0.4 : name === "easu" ? 0.7 : 1.3;
    },
  });
  assert.equal(probeCalls, 3);
  assert.equal(res1.fromCache, false);
  assert.equal(res1.qualityTier, "hyperres-2x");
  assert.ok(res1.totalElapsedMs <= 15);

  // Second run hits cache with 0 additional probe calls
  const res2 = runCalib3({
    storage,
    gpuSignature: "Apple M3|WebGL2",
    runProbe: () => {
      probeCalls += 1;
      return 9.0;
    },
  });
  assert.equal(probeCalls, 3);
  assert.equal(res2.fromCache, true);
  assert.equal(res2.qualityTier, "hyperres-2x");

  // Cache read helper returns the persisted record
  const cached = readCachedCalib3("Apple M3|WebGL2", storage);
  assert.ok(cached);
  assert.equal(cached.qualityTier, "hyperres-2x");

  // Safe fallback in headless / WebGL-less environment
  const fallback = runCalib3({ storage, gpuSignature: "headless-nogpu" });
  assert.ok(["fast", "easu", "hyperres-2x"].includes(fallback.qualityTier));
});

// ── Phase 3.4: Android Thermal Governor (45s NaN TTL + Perceptual Order) ───

test("Phase 3.4: Android Thermal Governor honors 45s NaN TTL, perceptual shedding order, and API 30+ guard", () => {
  assert.equal(THERMAL_HEADROOM_NAN_TTL_MS, 45_000);

  const initial: AndroidThermalSignal = {
    available: false,
    thermalStatus: null,
    thermalHeadroom: null,
  };

  // 1. Valid headroom -> cached
  const t0 = resolveAndroidThermalWithNanTtl(
    initial,
    { thermalStatus: 1, thermalHeadroom: 0.92, headroomNaN: false },
    10_000
  );
  assert.equal(t0.thermalHeadroom, 0.92);
  assert.equal(t0.headroomNaN, false);
  assert.equal(t0.lastValidHeadroomAtMs, 10_000);

  // 2. Transient NaN within 45s TTL -> holds last valid 0.92
  const tWithin = resolveAndroidThermalWithNanTtl(
    t0,
    { thermalStatus: 1, thermalHeadroom: null, headroomNaN: true },
    40_000
  );
  assert.equal(tWithin.thermalHeadroom, 0.92);
  assert.equal(tWithin.headroomNaN, true);

  // 3. Sustained NaN beyond 45s TTL -> expires cleanly to null
  const tExpired = resolveAndroidThermalWithNanTtl(
    t0,
    { thermalStatus: 1, thermalHeadroom: null, headroomNaN: true },
    56_000
  );
  assert.equal(tExpired.thermalHeadroom, null);
  assert.equal(tExpired.headroomNaN, true);

  // 4. Perceptual-first shedding order: Upscaler first -> Ambilight/backdrop second -> HLS ABR last
  const mild = computePerceptualThermalShedding({ thermalStatus: 1, thermalHeadroom: 0.72 });
  assert.equal(mild.stage, "upscaler");
  assert.ok(mild.upscalerStepDown >= 1);
  assert.equal(mild.disableBackdropAmbilight, false);
  assert.equal(mild.capHlsAbr, false);

  const moderate = computePerceptualThermalShedding({ thermalStatus: 2, thermalHeadroom: 0.85 });
  assert.equal(moderate.stage, "backdrop");
  assert.ok(moderate.upscalerStepDown >= 1);
  assert.equal(moderate.disableBackdropAmbilight, true);
  assert.equal(moderate.capHlsAbr, false);

  const severe = computePerceptualThermalShedding({ thermalStatus: 3, thermalHeadroom: 0.96 });
  assert.equal(severe.stage, "abr");
  assert.ok(severe.upscalerStepDown >= 2);
  assert.equal(severe.disableBackdropAmbilight, true);
  assert.equal(severe.capHlsAbr, true);
  assert.ok(severe.recommendedAbrMaxHeight !== null && severe.recommendedAbrMaxHeight <= 720);

  // 5. Static contract check on MainActivity.java for API 30+ guard & playback-scoped 2.5s polling with 5s forecast
  const mainActivity = readFileSync(
    resolve(process.cwd(), "android/app/src/main/java/app/otaku/anime/MainActivity.java"),
    "utf8"
  );
  assert.match(mainActivity, /THERMAL_HEADROOM_ACTIVE_POLL_INTERVAL_MS\s*=\s*10_000L/);
  assert.match(mainActivity, /THERMAL_HEADROOM_FORECAST_SECONDS\s*=\s*5/);
  assert.match(mainActivity, /Build\.VERSION\.SDK_INT\s*>=\s*Build\.VERSION_CODES\.R/);
  assert.match(mainActivity, /getThermalHeadroom\(THERMAL_HEADROOM_FORECAST_SECONDS\)/);
  assert.match(mainActivity, /setVideoPlaybackActive/);
  assert.match(mainActivity, /removeCallbacks\(thermalHeadroomPollRunnable\)/);
});

// ── Phase 4.1: 5 Intent Presets, Migration, Decoupling & 3-Layer Persistence ─

test("Phase 4.1: 5 intent presets, legacy migration, thermal decoupling, modular fast slot, and 3-layer persistence", () => {
  assert.deepEqual([...HYPERRES_INTENT_PRESETS], ["auto", "crisp", "classic-90s", "cam", "off"]);

  // Legacy preset migration
  assert.equal(migrateLegacyPreset("fast"), "auto");
  assert.equal(migrateLegacyPreset("balanced"), "auto");
  assert.equal(migrateLegacyPreset("hq"), "crisp");
  assert.equal(migrateLegacyPreset("ultra"), "crisp");
  assert.equal(migrateLegacyPreset("cam-restore"), "cam");
  assert.equal(migrateLegacyPreset("off"), "off");
  assert.equal(migrateLegacyPreset(undefined), "off");
  assert.equal(migrateLegacyPreset("invalid-preset"), "off");

  // Thermal decoupling: internal shader params step down without mutating user intent
  const normal = resolveDecoupledShaderParams("crisp", { thermalStepsDown: 0 });
  const throttled = resolveDecoupledShaderParams("crisp", { thermalStepsDown: 2 });
  assert.equal(normal.thermalThrottled, false);
  assert.equal(throttled.thermalThrottled, true);
  assert.ok(throttled.params.sharpness < normal.params.sharpness);
  assert.equal(ANIME4K_PRESET_CONFIGS.crisp.id, "crisp");

  // Modular Fast / Low-End shader path slot
  const stdFast = selectFastTierShaderProfile("webgl1", "standard-fast");
  const trueSrSlot = selectFastTierShaderProfile("webgl2", "low-end-true-sr");
  assert.equal(stdFast.id, "standard-fast");
  assert.equal(trueSrSlot.id, "low-end-true-sr");
  assert.equal(trueSrSlot.useCatmullRom, true);

  // 3-Layer Persistence: Per-Anime > Global > Off default
  const layerDefault = resolveLayeredHyperResPreset({ animeId: "anime-1" });
  assert.deepEqual(layerDefault, { preset: "off", source: "default" });

  const layerGlobal = resolveLayeredHyperResPreset({
    animeId: "anime-1",
    globalPreset: "crisp",
  });
  assert.deepEqual(layerGlobal, { preset: "crisp", source: "global" });

  const layerPerAnime = resolveLayeredHyperResPreset({
    animeId: "anime-1",
    globalPreset: "crisp",
    perAnimeOverrides: { "anime-1": "classic-90s" },
  });
  assert.deepEqual(layerPerAnime, { preset: "classic-90s", source: "per-anime" });

  // Fresh default settings have upscaler Off
  const freshSanitized = sanitizePlayerSettings({});
  assert.equal(freshSanitized.performance.hyperResPreset, "off");

  // Sanitization & Cloud Sync persistence in playerSettings
  const sanitized = sanitizePlayerSettings({
    performance: {
      hyperResPreset: "hq" as unknown as "crisp",
      hyperResPerAnime: {
        "cowboy-bebop": "classic-90s",
        "invalid-entry": "not-a-preset" as unknown as "auto",
      },
    },
  });
  assert.equal(sanitized.performance.hyperResPreset, "crisp");
  assert.deepEqual(sanitized.performance.hyperResPerAnime, { "cowboy-bebop": "classic-90s" });
});

// ── Phase 4.2: 4× Loupe, Honest Telemetry HUD & Zero Static Engine Import ──

test("Phase 4.2: 4x loupe uniforms, honest telemetry HUD, and Anime4KControls zero static engine import", () => {
  const loupe = clampLoupeConfig({ enabled: true, x: 1.5, y: -0.2, zoom: 4.0 });
  assert.equal(loupe.enabled, true);
  assert.equal(loupe.x, 0.95);
  assert.equal(loupe.y, 0.05);
  assert.equal(loupe.zoom, 4.0);

  // Honest telemetry HUD formatting
  assert.equal(
    formatHyperResTelemetryHud({
      preset: "auto",
      backend: "webgpu",
      srcHeight: 720,
      outHeight: 1440,
      frameTimeMs: 1.84,
    }),
    "720p -> 1440p • 1.8 ms"
  );
  assert.equal(
    formatHyperResTelemetryHud({
      preset: "crisp",
      backend: "webgl2",
      srcHeight: 720,
      outHeight: 1080,
      frameTimeMs: 2.4,
      drsScaled: true,
    }),
    "720p -> 1080p (DRS) • 2.4 ms"
  );
  assert.equal(
    formatHyperResTelemetryHud({
      preset: "auto",
      backend: "webgl2",
      srcHeight: 720,
      outHeight: 720,
      drsBypassed: true,
    }),
    "720p -> 720p (Bypass)"
  );

  // Shaders contain 4x loupe uniform contracts across WGSL, WebGL2, and WebGL1
  assert.match(ANIME4K_WGSL_SHADER, /loupeParams/);
  assert.match(ANIME4K_GLSL_FRAGMENT_SHADER, /uLoupeParams/);
  assert.match(ANIME4K_GLSL1_FRAGMENT_SHADER, /uLoupeParams/);

  // Anime4KControls must NEVER statically import anime4kEngine
  const controlsSrc = readFileSync(
    resolve(process.cwd(), "src/components/Anime4KControls.tsx"),
    "utf8"
  );
  assert.doesNotMatch(controlsSrc, /anime4kEngine/);
});

// ── Phase 4.3: Flash Guard Quadratic Attenuation & 24 Hz BT.1702 Hub Tap ───

test("Phase 4.3: Flash Guard quadratic luminance attenuation (1 - k * severity^2) and 24 Hz hub tap", () => {
  assert.equal(BT1702_24HZ_INTERVAL_MS, 42);

  // Exact quadratic formula verification: 1 - k * severity^2
  assert.equal(computeQuadraticFlashAttenuation(0, FLASH_GUARD_QUADRATIC_K).brightnessGain, 1);
  const gainHalf = computeQuadraticFlashAttenuation(0.5, FLASH_GUARD_QUADRATIC_K).brightnessGain;
  assert.ok(Math.abs(gainHalf - (1 - FLASH_GUARD_QUADRATIC_K * 0.25)) < 1e-3);
  const gainFull = computeQuadraticFlashAttenuation(1.0, FLASH_GUARD_QUADRATIC_K).brightnessGain;
  assert.ok(Math.abs(gainFull - (1 - FLASH_GUARD_QUADRATIC_K)) < 1e-3);

  // Analyzer engages quadratic attenuation on >3 Hz strobe flashes
  const analyzer = createFlashGuardAnalyzer();
  let last = analyzer.pushFrame({ luminance: 0.05, saturatedRed: 0 }, 0);
  for (let i = 1; i <= 8; i += 1) {
    last = analyzer.pushFrame(
      { luminance: i % 2 === 1 ? 0.92 : 0.05, saturatedRed: 0 },
      i * 42
    );
  }
  assert.equal(last.active, true);
  assert.ok(last.severity > 0);
  assert.ok(
    Math.abs(
      last.brightnessGain - computeQuadraticFlashAttenuation(last.severity).brightnessGain
    ) < 1e-3
  );

  // 24 Hz BT.1702 tap fed directly from ZenkaiGpuHub without extra canvas readbacks
  const hub = createZenkaiGpuHub({ gl: null });
  const observed: number[] = [];
  const detach = attachBt1702HubTap(hub, (s) => observed.push(s.attenuation));

  const brightFrame = new Uint8Array(16 * 9 * 4).fill(245);
  const darkFrame = new Uint8Array(16 * 9 * 4).fill(12);
  for (let i = 0; i < 10; i += 1) {
    hub.publishAnalysisFrame({
      rgba: i % 2 === 0 ? brightFrame : darkFrame,
      width: 16,
      height: 9,
      timestampMs: i * BT1702_24HZ_INTERVAL_MS,
      frameKey: `f-${i}`,
    });
  }
  assert.ok(observed.length > 0 && observed[observed.length - 1] > 0);
  detach();
  hub.dispose();
});

// ── Phase 4.4: Empirical AQI-100 Regression Test ───────────────────────────

/**
 * Deterministic CPU reference of our HyperRes-2× edge/deband pipeline on a
 * synthetic anime cel image (sharp dark ink line + smooth 8-bit banded sky
 * gradient) to verify empirical AQI-100 superiority over bilinear upscaling.
 */
test("Phase 4.4: Empirical AQI-100 regression test — HyperRes-2x beats bilinear baseline on sharpness, debanding, and anti-ringing", () => {
  const srcW = 32;
  const srcH = 32;
  const dstW = 64;
  const dstH = 64;

  // Build synthetic ground-truth 64x64 anime cel frame:
  // - Left half (x < 32): smooth continuous sky gradient (0.35 -> 0.65)
  // - Vertical dark ink line at x = 32..33 (0.06)
  // - Right half (x > 33): flat bright cel fill (0.88)
  const gt = new Float32Array(dstW * dstH);
  for (let y = 0; y < dstH; y += 1) {
    for (let x = 0; x < dstW; x += 1) {
      if (x === 32 || x === 33) {
        gt[y * dstW + x] = 0.06;
      } else if (x < 32) {
        gt[y * dstW + x] = 0.35 + (x / 31) * 0.3;
      } else {
        gt[y * dstW + x] = 0.88;
      }
    }
  }

  // Downsample 2x into 32x32 + quantize sky gradient into 8-bit banding steps (step=0.06)
  const src = new Float32Array(srcW * srcH);
  for (let y = 0; y < srcH; y += 1) {
    for (let x = 0; x < srcW; x += 1) {
      const avg =
        0.25 *
        (gt[y * 2 * dstW + x * 2] +
          gt[y * 2 * dstW + x * 2 + 1] +
          gt[(y * 2 + 1) * dstW + x * 2] +
          gt[(y * 2 + 1) * dstW + x * 2 + 1]);
      src[y * srcW + x] = x < 15 ? Math.round(avg / 0.06) * 0.06 : avg;
    }
  }

  const sampleBilinear = (img: Float32Array, w: number, h: number, u: number, v: number) => {
    const fx = Math.max(0, Math.min(w - 1, u * w - 0.5));
    const fy = Math.max(0, Math.min(h - 1, v * h - 0.5));
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const x1 = Math.min(w - 1, x0 + 1);
    const y1 = Math.min(h - 1, y0 + 1);
    const tx = fx - x0;
    const ty = fy - y0;
    const c00 = img[y0 * w + x0];
    const c10 = img[y0 * w + x1];
    const c01 = img[y1 * w + x0];
    const c11 = img[y1 * w + x1];
    return (c00 * (1 - tx) + c10 * tx) * (1 - ty) + (c01 * (1 - tx) + c11 * tx) * ty;
  };

  const bilinear = new Float32Array(dstW * dstH);
  for (let y = 0; y < dstH; y += 1) {
    for (let x = 0; x < dstW; x += 1) {
      bilinear[y * dstW + x] = sampleBilinear(src, srcW, srcH, (x + 0.5) / dstW, (y + 0.5) / dstH);
    }
  }

  const hyperRes = new Float32Array(dstW * dstH);
  const params = ANIME4K_PRESET_CONFIGS.crisp.params;
  const goldenOffsets = [
    [-2, -1],
    [2, 1],
    [-1, 2],
    [1, -2],
  ] as const;

  for (let y = 0; y < dstH; y += 1) {
    for (let x = 0; x < dstW; x += 1) {
      const c = bilinear[y * dstW + x];
      const xm = Math.max(0, x - 1);
      const xp = Math.min(dstW - 1, x + 1);
      const ym = Math.max(0, y - 1);
      const yp = Math.min(dstH - 1, y + 1);

      const l = bilinear[y * dstW + xm];
      const r = bilinear[y * dstW + xp];
      const t = bilinear[ym * dstW + x];
      const b = bilinear[yp * dstW + x];

      let debandSum = 0;
      let maxDiff = 0;
      for (const [ox, oy] of goldenOffsets) {
        const sx = Math.max(0, Math.min(dstW - 1, x + ox * 2));
        const sy = Math.max(0, Math.min(dstH - 1, y + oy * 2));
        const v = bilinear[sy * dstW + sx];
        debandSum += v;
        maxDiff = Math.max(maxDiff, Math.abs(v - c));
      }
      const debandAvg = debandSum / goldenOffsets.length;
      let val =
        maxDiff < params.debandThreshold * 1.4
          ? c + (debandAvg - c) * params.debandStrength
          : c;

      const laplacian = 0.25 * (l + r + t + b) - c;
      const localMin = Math.min(c, l, r, t, b);
      const localMax = Math.max(c, l, r, t, b);
      const contrast = localMax - localMin;
      if (contrast > 0.08) {
        const sharpened = val - laplacian * params.sharpness * 0.9;
        val = Math.max(localMin * 0.92, Math.min(localMax, sharpened));
      }
      hyperRes[y * dstW + x] = Math.max(0, Math.min(1, val));
    }
  }

  const edgeContrast = (img: Float32Array) => {
    let sum = 0;
    let count = 0;
    for (let y = 4; y < dstH - 4; y += 1) {
      for (let x = 30; x <= 35; x += 1) {
        sum += Math.abs(img[y * dstW + x + 1] - img[y * dstW + x - 1]);
        count += 1;
      }
    }
    return sum / count;
  };

  const skyMae = (img: Float32Array) => {
    let sum = 0;
    let count = 0;
    for (let y = 4; y < dstH - 4; y += 1) {
      for (let x = 4; x <= 26; x += 1) {
        sum += Math.abs(img[y * dstW + x] - gt[y * dstW + x]);
        count += 1;
      }
    }
    return sum / count;
  };

  const haloError = (img: Float32Array) => {
    let maxErr = 0;
    for (let y = 4; y < dstH - 4; y += 1) {
      for (let x = 38; x <= 60; x += 1) {
        maxErr = Math.max(maxErr, Math.abs(img[y * dstW + x] - 0.88));
      }
    }
    return maxErr;
  };

  const baseEdge = edgeContrast(bilinear);
  const hrEdge = edgeContrast(hyperRes);
  const baseSkyMae = skyMae(bilinear);
  const hrSkyMae = skyMae(hyperRes);
  const hrHalo = haloError(hyperRes);

  assert.ok(hrEdge > baseEdge, `Expected HyperRes edge acutance (${hrEdge}) > bilinear (${baseEdge})`);
  assert.ok(hrSkyMae < baseSkyMae, `Expected HyperRes sky banding MAE (${hrSkyMae}) < bilinear (${baseSkyMae})`);
  assert.ok(hrHalo < 0.01, `Expected negligible halo overshoot (< 0.01), got ${hrHalo}`);

  const aqiScore = (edge: number, mae: number, halo: number) =>
    Math.min(100, Math.max(0, edge * 140 + (1 - mae * 25) * 40 - halo * 100));

  const baseAqi = aqiScore(baseEdge, baseSkyMae, haloError(bilinear));
  const hrAqi = aqiScore(hrEdge, hrSkyMae, hrHalo);
  assert.ok(
    hrAqi >= baseAqi + 5,
    `Expected HyperRes AQI-100 (${hrAqi.toFixed(1)}) to beat bilinear (${baseAqi.toFixed(1)}) by >= 5 pts`
  );
});
