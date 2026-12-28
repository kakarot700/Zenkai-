import test from "node:test";
import assert from "node:assert/strict";
import {
  buildFourZoneAmbientBackground,
  computeFourZoneEdgeColors,
  computeFramePerceptualMetrics,
  createFlashGuardAnalyzer,
  shouldEnableFourZoneAmbilight,
  shouldRunAmbientSampler,
  shouldRunFlashGuardSampler,
  shouldRunSubVisionSampler,
  startAmbientSampler,
  type AmbientGlowElementLike,
} from "../../src/lib/ambientSampler";

test("shouldRunFlashGuardSampler and shouldRunSubVisionSampler gate off nativeAndroid and lite graphicsTier", () => {
  assert.equal(
    shouldRunFlashGuardSampler({
      flashGuard: true,
      playing: true,
      nativeAndroid: false,
      graphicsTier: "full",
      tainted: false,
    }),
    true
  );
  assert.equal(
    shouldRunFlashGuardSampler({
      flashGuard: true,
      playing: true,
      nativeAndroid: false,
      graphicsTier: "balanced",
      tainted: false,
    }),
    true
  );
  assert.equal(
    shouldRunFlashGuardSampler({
      flashGuard: true,
      playing: true,
      nativeAndroid: true,
      graphicsTier: "balanced",
      tainted: false,
    }),
    false
  );
  assert.equal(
    shouldRunFlashGuardSampler({
      flashGuard: true,
      playing: true,
      nativeAndroid: false,
      graphicsTier: "lite",
      tainted: false,
    }),
    false
  );

  assert.equal(
    shouldRunSubVisionSampler({
      enabled: false,
      hasSubtitles: true,
      playing: true,
      nativeAndroid: false,
      graphicsTier: "full",
      tainted: false,
    }),
    false
  );
  assert.equal(
    shouldRunSubVisionSampler({
      enabled: true,
      hasSubtitles: true,
      playing: true,
      nativeAndroid: false,
      graphicsTier: "full",
      tainted: false,
    }),
    true
  );
  assert.equal(
    shouldRunSubVisionSampler({
      enabled: true,
      hasSubtitles: true,
      playing: true,
      nativeAndroid: true,
      graphicsTier: "balanced",
      tainted: false,
    }),
    false
  );
  assert.equal(
    shouldRunSubVisionSampler({
      enabled: true,
      hasSubtitles: true,
      playing: true,
      nativeAndroid: false,
      graphicsTier: "lite",
      tainted: false,
    }),
    false
  );
});

test("shouldRunAmbientSampler gates off Capacitor Android, coarse-pointer mobile, liteGlass/disabled, fullscreen, paused, and tainted streams", () => {
  const desktopPlaying = {
    effectiveAmbient: true,
    playing: true,
    isFullscreen: false,
    nativeAndroid: false,
    coarsePointer: false,
    tainted: false,
  };

  assert.equal(shouldRunAmbientSampler(desktopPlaying), true);
  assert.equal(shouldRunAmbientSampler({ ...desktopPlaying, nativeAndroid: true }), false);
  assert.equal(shouldRunAmbientSampler({ ...desktopPlaying, coarsePointer: true }), false);
  assert.equal(shouldRunAmbientSampler({ ...desktopPlaying, effectiveAmbient: false }), false);
  assert.equal(shouldRunAmbientSampler({ ...desktopPlaying, playing: false }), false);
  assert.equal(shouldRunAmbientSampler({ ...desktopPlaying, isFullscreen: true }), false);
  assert.equal(shouldRunAmbientSampler({ ...desktopPlaying, tainted: true }), false);
});

test("startAmbientSampler updates glow element style directly via DOM ref without throwing", () => {
  const glowEl: AmbientGlowElementLike = { style: { background: "", opacity: "0" } };
  let tick: (() => void) | null = null;
  let clearedId: number | null = null;

  const stop = startAmbientSampler({
    video: { paused: false, readyState: 4, videoWidth: 1280 },
    getGlowElement: () => glowEl,
    createContext: () => ({
      drawImage: () => {},
      getImageData: () => ({
        data: new Uint8ClampedArray([
          100, 150, 200, 255,
          140, 170, 220, 255,
        ]),
      }),
    }),
    setIntervalFn: (cb) => {
      tick = cb;
      return 42;
    },
    clearIntervalFn: (id) => {
      clearedId = id;
    },
  });

  assert.ok(tick, "interval callback should be registered");
  (tick as () => void)();
  assert.equal(
    glowEl.style.background,
    "radial-gradient(ellipse at center, rgb(120, 160, 210) 0%, rgba(0,0,0,0) 78%)"
  );
  assert.equal(glowEl.style.opacity, "0.35");

  stop();
  assert.equal(clearedId, 42);
});

test("startAmbientSampler clears interval immediately on first SecurityError and never reads again", () => {
  const glowEl: AmbientGlowElementLike = {
    style: { background: "radial-gradient(red, transparent)", opacity: "0.35" },
  };
  let tick: (() => void) | null = null;
  let clearedId: number | null = null;
  let getImageDataCalls = 0;
  let taintedCalls = 0;

  startAmbientSampler({
    video: { paused: false, readyState: 4, videoWidth: 1280 },
    getGlowElement: () => glowEl,
    onTainted: () => {
      taintedCalls += 1;
    },
    createContext: () => ({
      drawImage: () => {},
      getImageData: () => {
        getImageDataCalls += 1;
        throw new DOMException("The canvas has been tainted by cross-origin data.", "SecurityError");
      },
    }),
    setIntervalFn: (cb) => {
      tick = cb;
      return 99;
    },
    clearIntervalFn: (id) => {
      clearedId = id;
    },
  });

  assert.ok(tick);
  // First tick throws SecurityError -> clears interval, resets glow, marks tainted
  (tick as () => void)();
  assert.equal(getImageDataCalls, 1);
  assert.equal(clearedId, 99);
  assert.equal(taintedCalls, 1);
  assert.equal(glowEl.style.background, "");
  assert.equal(glowEl.style.opacity, "0");

  // Even if callback were invoked again, stopped guard prevents further getImageData calls
  (tick as () => void)();
  assert.equal(getImageDataCalls, 1);
  assert.equal(taintedCalls, 1);
});

test("startAmbientSampler zeroes the 16x9 canvas on stop() and skips sampling while document.hidden is true", () => {
  const glowEl: AmbientGlowElementLike = { style: { background: "", opacity: "0" } };
  let tick: (() => void) | null = null;
  let drawImageCalls = 0;
  let getImageDataCalls = 0;
  let hidden = true;
  const createdCanvas = {
    width: 0,
    height: 0,
    getContext: () => ({
      drawImage: () => {
        drawImageCalls += 1;
      },
      getImageData: () => {
        getImageDataCalls += 1;
        return {
          data: new Uint8ClampedArray([80, 120, 160, 255]),
        };
      },
    }),
  };

  const prevDocument = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = {
    get hidden() {
      return hidden;
    },
    createElement: (tag: string) => {
      assert.equal(tag, "canvas");
      return createdCanvas;
    },
  };

  try {
    const stop = startAmbientSampler({
      video: { paused: false, readyState: 4, videoWidth: 1280 },
      getGlowElement: () => glowEl,
      setIntervalFn: (cb) => {
        tick = cb;
        return 7;
      },
      clearIntervalFn: () => {},
    });

    assert.equal(createdCanvas.width, 16);
    assert.equal(createdCanvas.height, 9);
    assert.ok(tick, "interval callback should be registered");

    // While tab is hidden, sample() must skip drawImage and getImageData
    (tick as () => void)();
    assert.equal(drawImageCalls, 0);
    assert.equal(getImageDataCalls, 0);
    assert.equal(glowEl.style.opacity, "0");

    // Once tab becomes visible, sampling resumes normally
    hidden = false;
    (tick as () => void)();
    assert.equal(drawImageCalls, 1);
    assert.equal(getImageDataCalls, 1);
    assert.equal(glowEl.style.opacity, "0.35");

    // Stopping the sampler zeroes the 16x9 canvas buffer
    stop();
    assert.equal(createdCanvas.width, 0);
    assert.equal(createdCanvas.height, 0);
  } finally {
    if (prevDocument === undefined) {
      delete (globalThis as Record<string, unknown>).document;
    } else {
      (globalThis as Record<string, unknown>).document = prevDocument;
    }
  }
});

test("shouldRunAmbientSampler gates off miniplayer mode", () => {
  const desktopPlaying = {
    effectiveAmbient: true,
    playing: true,
    isFullscreen: false,
    isMiniplayer: false,
    nativeAndroid: false,
    coarsePointer: false,
    tainted: false,
  };

  assert.equal(shouldRunAmbientSampler(desktopPlaying), true);
  assert.equal(shouldRunAmbientSampler({ ...desktopPlaying, isMiniplayer: true }), false);
});

test("startAmbientSampler invokes onSample callback when a live frame color is painted", () => {
  const glowEl: AmbientGlowElementLike = { style: { background: "", opacity: "0" } };
  let tick: (() => void) | null = null;
  let sampleCalls = 0;

  const stop = startAmbientSampler({
    video: { paused: false, readyState: 4, videoWidth: 1280 },
    getGlowElement: () => glowEl,
    onSample: () => {
      sampleCalls += 1;
    },
    createContext: () => ({
      drawImage: () => {},
      getImageData: () => ({
        data: new Uint8ClampedArray([50, 100, 150, 255]),
      }),
    }),
    setIntervalFn: (cb) => {
      tick = cb;
      return 7;
    },
    clearIntervalFn: () => {},
  });

  assert.equal(sampleCalls, 0);
  (tick as unknown as () => void)();
  assert.equal(sampleCalls, 1);
  stop();
});

test("shouldEnableFourZoneAmbilight gates off lite tier, <=2GB RAM, reduced motion, and disabled ambient glow", () => {
  assert.equal(
    shouldEnableFourZoneAmbilight({
      tier: "full",
      deviceMemoryGb: 8,
      reducedMotion: false,
      ambientGlow: true,
    }),
    true
  );
  assert.equal(
    shouldEnableFourZoneAmbilight({
      tier: "balanced",
      deviceMemoryGb: 4,
      reducedMotion: false,
      ambientGlow: true,
    }),
    true
  );
  assert.equal(
    shouldEnableFourZoneAmbilight({
      tier: "lite",
      deviceMemoryGb: 8,
      reducedMotion: false,
      ambientGlow: true,
    }),
    false
  );
  assert.equal(
    shouldEnableFourZoneAmbilight({
      tier: "balanced",
      deviceMemoryGb: 2,
      reducedMotion: false,
      ambientGlow: true,
    }),
    false
  );
  assert.equal(
    shouldEnableFourZoneAmbilight({
      tier: "full",
      deviceMemoryGb: 8,
      reducedMotion: true,
      ambientGlow: true,
    }),
    false
  );
  assert.equal(
    shouldEnableFourZoneAmbilight({
      tier: "full",
      deviceMemoryGb: 8,
      reducedMotion: false,
      ambientGlow: false,
    }),
    false
  );
});

test("computeFourZoneEdgeColors and buildFourZoneAmbientBackground compute directional top/bottom/left/right edge gradients from 16x9 buffer", () => {
  const width = 16;
  const height = 9;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      if (y < 3) {
        data[idx] = 240; data[idx + 1] = 20; data[idx + 2] = 20; data[idx + 3] = 255; // red top
      } else if (y >= 6) {
        data[idx] = 20; data[idx + 1] = 20; data[idx + 2] = 240; data[idx + 3] = 255; // blue bottom
      } else if (x < 4) {
        data[idx] = 20; data[idx + 1] = 220; data[idx + 2] = 20; data[idx + 3] = 255; // green left
      } else if (x >= 12) {
        data[idx] = 240; data[idx + 1] = 240; data[idx + 2] = 20; data[idx + 3] = 255; // yellow right
      } else {
        data[idx] = 100; data[idx + 1] = 100; data[idx + 2] = 100; data[idx + 3] = 255;
      }
    }
  }

  const zones = computeFourZoneEdgeColors(data, width, height);
  assert.equal(zones.top.r, 240);
  assert.equal(zones.bottom.b, 240);
  assert.ok(zones.left.g > zones.top.g);
  assert.ok(zones.right.r > zones.left.r);

  const bg = buildFourZoneAmbientBackground(zones);
  assert.ok(bg.includes("at 50% 0%"));
  assert.ok(bg.includes("at 50% 100%"));
  assert.ok(bg.includes("at 0% 50%"));
  assert.ok(bg.includes("at 100% 50%"));
});

test("createFlashGuardAnalyzer detects >3 alternating luminance and saturated-red flashes/sec and eases back after 1.5s calm", () => {
  const analyzer = createFlashGuardAnalyzer();

  // Compute perceptual metrics for bright white, dark black, and saturated red frames
  const whiteFrame = new Uint8ClampedArray([255, 255, 255, 255]);
  const blackFrame = new Uint8ClampedArray([0, 0, 0, 255]);
  const redFrame = new Uint8ClampedArray([255, 0, 0, 255]);

  const whiteMetrics = computeFramePerceptualMetrics(whiteFrame);
  const blackMetrics = computeFramePerceptualMetrics(blackFrame);
  const redMetrics = computeFramePerceptualMetrics(redFrame);

  assert.ok(whiteMetrics.luminance > 0.9);
  assert.equal(blackMetrics.luminance, 0);
  assert.ok(redMetrics.saturatedRed > 0.9);

  // Feed rapid alternating flashes (> 3 flashes within 1 second)
  let state = analyzer.pushFrame(blackMetrics, 0);
  assert.equal(state.active, false);

  const times = [100, 200, 300, 400, 500, 600, 700, 800, 900];
  for (let i = 0; i < times.length; i += 1) {
    state = analyzer.pushFrame(i % 2 === 0 ? whiteMetrics : blackMetrics, times[i]);
  }
  assert.equal(state.active, true, "flash guard must engage on >3 flashes/sec");
  assert.ok(state.attenuation > 0.25, "attenuation should ramp up");
  assert.ok(state.flashesPerSecond > 3);

  // Calm steady frames (staying at whiteMetrics) for > 1.5s should ease attenuation back to 0
  for (let t = 2500; t <= 4500; t += 200) {
    state = analyzer.pushFrame(whiteMetrics, t);
  }
  assert.equal(state.attenuation, 0, "attenuation should ease back to 0 after calm window");
  assert.equal(state.active, false);

  // Saturated-red flashes should also trigger protection
  analyzer.reset();
  analyzer.pushFrame(blackMetrics, 10000);
  for (let i = 0; i < 8; i += 1) {
    state = analyzer.pushFrame(i % 2 === 0 ? redMetrics : blackMetrics, 10100 + i * 100);
  }
  assert.equal(state.active, true, "saturated-red flashes must also trigger flash guard");
});

test("startAmbientSampler supports fourZone ambilight and flashGuard on a single 16x9 readback and resets flashGuard on SecurityError", () => {
  const glowEl: AmbientGlowElementLike = { style: { background: "", opacity: "0" } };
  let tick: (() => void) | null = null;
  const flashAttenuations: number[] = [];
  let shouldThrow = false;

  const width = 16;
  const height = 9;
  const frameA = new Uint8ClampedArray(width * height * 4).fill(255);
  const frameB = new Uint8ClampedArray(width * height * 4);
  for (let i = 3; i < frameB.length; i += 4) frameB[i] = 255;

  let frameIndex = 0;
  let now = 1000;

  const stop = startAmbientSampler({
    video: { paused: false, readyState: 4, videoWidth: 1280 },
    getGlowElement: () => glowEl,
    fourZone: true,
    flashGuard: true,
    nowFn: () => {
      now += 100;
      return now;
    },
    onFlashAttenuation: (att) => {
      flashAttenuations.push(att);
    },
    createContext: () => ({
      drawImage: () => {},
      getImageData: () => {
        if (shouldThrow) {
          throw new DOMException("Tainted canvas", "SecurityError");
        }
        frameIndex += 1;
        return { data: frameIndex % 2 === 0 ? frameA : frameB };
      },
    }),
    setIntervalFn: (cb) => {
      tick = cb;
      return 12;
    },
    clearIntervalFn: () => {},
  });

  assert.ok(tick);
  for (let i = 0; i < 10; i += 1) {
    (tick as unknown as () => void)();
  }
  assert.ok(glowEl.style.background.includes("at 50% 0%"), "fourZone should paint 4-zone radial gradients");
  assert.ok(flashAttenuations.some((a) => a > 0.05), "flashGuard should emit active attenuation on rapid alternating frames");

  // On CORS SecurityError, flashGuard must cleanly reset to attenuation 0
  shouldThrow = true;
  (tick as unknown as () => void)();
  const lastAttenuation = flashAttenuations[flashAttenuations.length - 1];
  assert.equal(lastAttenuation, 0);
  stop();
});

