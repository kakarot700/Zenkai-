import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SUBTITLE_VISION_CONFIG,
  SUBTITLE_VISION_BUFFER_LENGTH,
  SUBTITLE_VISION_SAMPLE_HEIGHT,
  SUBTITLE_VISION_SAMPLE_WIDTH,
  analyzeSubtitleVisionFrame,
  applySubtitleVisionHysteresis,
  buildAdaptiveSubtitleStyle,
  computeOledMicroShift,
  createAdaptiveSubtitleVisionConfig,
  createAdaptiveSubtitleVisionResult,
  createSubtitleVisionHysteresisState,
  createSubtitleVisionStore,
} from "../../src/lib/adaptiveSubtitleVision";

function makeSolidFrame(r: number, g: number, b: number): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(SUBTITLE_VISION_BUFFER_LENGTH);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
    buf[i + 3] = 255;
  }
  return buf;
}

function paintCheckerboardBand(
  buf: Uint8ClampedArray,
  rowStart: number,
  rowEnd: number,
  light: [number, number, number] = [250, 250, 250],
  dark: [number, number, number] = [10, 10, 10]
): void {
  const w = SUBTITLE_VISION_SAMPLE_WIDTH;
  for (let y = rowStart; y < rowEnd; y += 1) {
    for (let x = 2; x < w - 2; x += 1) {
      const idx = (y * w + x) * 4;
      const useLight = (x + y) % 2 === 0;
      const c = useLight ? light : dark;
      buf[idx] = c[0];
      buf[idx + 1] = c[1];
      buf[idx + 2] = c[2];
      buf[idx + 3] = 255;
    }
  }
}

test("16x9 RGBA buffer constants and safe stationary defaults match architecture", () => {
  assert.equal(SUBTITLE_VISION_SAMPLE_WIDTH, 16);
  assert.equal(SUBTITLE_VISION_SAMPLE_HEIGHT, 9);
  assert.equal(SUBTITLE_VISION_BUFFER_LENGTH, 576);
  assert.equal(DEFAULT_SUBTITLE_VISION_CONFIG.antiOverlap, false);
  assert.equal(DEFAULT_SUBTITLE_VISION_CONFIG.oledProtection, false);
});

test("local-luma contrast adaptation scales backdrop, outline, and shadow from dark to bright scenes", () => {
  const darkResult = createAdaptiveSubtitleVisionResult();
  const brightResult = createAdaptiveSubtitleVisionResult();

  analyzeSubtitleVisionFrame(makeSolidFrame(12, 14, 18), 0, darkResult);
  analyzeSubtitleVisionFrame(makeSolidFrame(245, 245, 245), 0, brightResult);

  assert.equal(darkResult.contrastMode, "dark-scene");
  assert.ok(darkResult.regionLuminance < 0.05);

  assert.equal(brightResult.contrastMode, "bright-scene");
  assert.ok(brightResult.regionLuminance > 0.85);

  assert.ok(
    brightResult.backdropOpacity > darkResult.backdropOpacity + 0.35,
    "bright scenes must significantly boost dark backdrop opacity"
  );
  assert.ok(
    brightResult.outlineWidthPx > darkResult.outlineWidthPx + 0.8,
    "bright scenes must thicken subtitle outline"
  );
  assert.ok(brightResult.shadowBlurPx > darkResult.shadowBlurPx);
  assert.ok(brightResult.shadowOpacity > darkResult.shadowOpacity);
});

test("analyzeSubtitleVisionFrame keeps dialogue anchored at bottom with zero vertical shift even on busy frames", () => {
  const frame = makeSolidFrame(24, 28, 36);
  // Busy high-contrast art across lower-third (rows 6..8)
  paintCheckerboardBand(frame, 6, 9, [255, 255, 255], [0, 0, 0]);

  const out = createAdaptiveSubtitleVisionResult();
  analyzeSubtitleVisionFrame(frame, 1000, out);

  assert.ok(out.lowerThirdBusyness >= 0.7, `expected busy lower third, got ${out.lowerThirdBusyness}`);
  assert.ok(out.upperSafeBusyness <= 0.05, `expected calm upper zone, got ${out.upperSafeBusyness}`);
  assert.equal(out.recommendedBand, "bottom", "must never teleport bottom dialogue to top");
  assert.equal(out.verticalShiftPct, 0, "must never bob subtitles vertically");
  assert.equal(out.oledOffsetX, 0, "OLED micro-shift must be off by default");
  assert.equal(out.oledOffsetY, 0, "OLED micro-shift must be off by default");
  // Contrast still reflects the actual lower-third region where subtitles render
  assert.equal(out.contrastMode, "high-contrast");

  // Even if antiOverlap: true is explicitly passed, positioning stays anchored at bottom
  const explicitAntiOverlap = createAdaptiveSubtitleVisionConfig({ antiOverlap: true });
  analyzeSubtitleVisionFrame(frame, 2000, out, explicitAntiOverlap);
  assert.equal(out.recommendedBand, "bottom");
  assert.equal(out.verticalShiftPct, 0);
});

test("OLED burn-in micro-shift is disabled by default and deterministic/bounded when explicitly enabled", () => {
  const frame = makeSolidFrame(50, 50, 50);
  const out = createAdaptiveSubtitleVisionResult();

  // Default config has oledProtection=false -> zero drift
  analyzeSubtitleVisionFrame(frame, 45_000, out);
  assert.equal(out.oledOffsetX, 0);
  assert.equal(out.oledOffsetY, 0);

  // Explicit computeOledMicroShift remains deterministic and bounded
  const a = { oledOffsetX: 0, oledOffsetY: 0 };
  const b = { oledOffsetX: 0, oledOffsetY: 0 };

  computeOledMicroShift(45_000, a, 3.0, 2.0);
  computeOledMicroShift(45_000, b, 3.0, 2.0);
  assert.deepEqual(a, b, "same timestamp must produce identical deterministic offsets");

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let t = 0; t <= 400_000; t += 1_000) {
    computeOledMicroShift(t, a, 3.0, 2.0);
    assert.ok(a.oledOffsetX >= -3.0 && a.oledOffsetX <= 3.0, `X out of bounds: ${a.oledOffsetX}`);
    assert.ok(a.oledOffsetY >= -2.0 && a.oledOffsetY <= 2.0, `Y out of bounds: ${a.oledOffsetY}`);
    if (a.oledOffsetX < minX) minX = a.oledOffsetX;
    if (a.oledOffsetX > maxX) maxX = a.oledOffsetX;
    if (a.oledOffsetY < minY) minY = a.oledOffsetY;
    if (a.oledOffsetY > maxY) maxY = a.oledOffsetY;
  }

  assert.ok(maxX - minX > 5.0, "OLED horizontal drift should span full safe range over time");
  assert.ok(maxY - minY > 3.5, "OLED vertical drift should span full safe range over time");

  // Reduced motion overrides explicit oledProtection=true
  analyzeSubtitleVisionFrame(
    frame,
    45_000,
    out,
    createAdaptiveSubtitleVisionConfig({ oledProtection: true, reducedMotion: true })
  );
  assert.equal(out.oledOffsetX, 0);
  assert.equal(out.oledOffsetY, 0);
});

test("zero-allocation reuse mutates the caller-provided result struct cleanly with no stale fields", () => {
  const reusableOut = createAdaptiveSubtitleVisionResult();

  const brightFrame = makeSolidFrame(240, 240, 240);
  const ret1 = analyzeSubtitleVisionFrame(brightFrame, 30_000, reusableOut);
  assert.strictEqual(ret1, reusableOut);
  assert.equal(reusableOut.recommendedBand, "bottom");
  assert.equal(reusableOut.verticalShiftPct, 0);
  assert.equal(reusableOut.contrastMode, "bright-scene");

  const calmDark = makeSolidFrame(10, 10, 14);
  const ret2 = analyzeSubtitleVisionFrame(calmDark, 60_000, reusableOut);
  assert.strictEqual(ret2, reusableOut);
  assert.equal(reusableOut.recommendedBand, "bottom");
  assert.equal(reusableOut.verticalShiftPct, 0);
  assert.equal(reusableOut.contrastMode, "dark-scene");
  assert.equal(reusableOut.lowerThirdBusyness, 0);
  assert.equal(reusableOut.upperSafeBusyness, 0);
});

test("malformed or undersized buffers fall back safely and buildAdaptiveSubtitleStyle does not emit verticalShiftPct bobbing", () => {
  const out = createAdaptiveSubtitleVisionResult();
  const ret = analyzeSubtitleVisionFrame(new Uint8Array(12), 15_000, out);
  assert.strictEqual(ret, out);
  assert.equal(out.recommendedBand, "bottom");
  assert.equal(out.verticalShiftPct, 0);
  assert.equal(out.contrastMode, "standard");

  const busyFrame = makeSolidFrame(40, 40, 40);
  paintCheckerboardBand(busyFrame, 8, 9, [160, 160, 160], [60, 60, 60]);
  analyzeSubtitleVisionFrame(busyFrame, 45_000, out);

  const style = buildAdaptiveSubtitleStyle(out);
  assert.equal(style.color, "#ffffff");
  assert.ok(style.backgroundColor.startsWith("rgba(8, 10, 16, "));
  assert.ok(style.textShadow.includes("px rgba(0, 0, 0, "));
  assert.equal(style.transform, "translate3d(0px, 0px, 0)");
});

test("applySubtitleVisionHysteresis suppresses single-frame jitter and commits sustained contrast transitions while staying at bottom", () => {
  const calmDark = makeSolidFrame(12, 14, 18);
  const brightSnow = makeSolidFrame(245, 245, 245);

  const out = createAdaptiveSubtitleVisionResult();
  const hyst = createSubtitleVisionHysteresisState();

  // Frame 0: initializes cleanly at bottom / dark-scene
  analyzeSubtitleVisionFrame(calmDark, 1000, out);
  applySubtitleVisionHysteresis(out, hyst, 1000, { contrastConfirmFrames: 2 });
  assert.equal(out.recommendedBand, "bottom");
  assert.equal(out.contrastMode, "dark-scene");

  // Single transient bright frame must NOT flip contrastMode immediately
  analyzeSubtitleVisionFrame(brightSnow, 1400, out);
  applySubtitleVisionHysteresis(out, hyst, 1400, { contrastConfirmFrames: 2 });
  assert.equal(out.recommendedBand, "bottom");
  assert.equal(out.contrastMode, "dark-scene");

  // Second consecutive bright frame commits contrastMode cleanly to bright-scene
  analyzeSubtitleVisionFrame(brightSnow, 1800, out);
  applySubtitleVisionHysteresis(out, hyst, 1800, { contrastConfirmFrames: 2 });
  assert.equal(out.recommendedBand, "bottom");
  assert.equal(out.verticalShiftPct, 0);
  assert.equal(out.contrastMode, "bright-scene");
});

test("createSubtitleVisionStore deduplicates identical contrastMode updates to avoid 3Hz re-renders", () => {
  const store = createSubtitleVisionStore();
  let notifications = 0;
  const unsub = store.subscribe(() => {
    notifications += 1;
  });

  // Initial null -> null is a no-op
  store.set(null);
  assert.equal(notifications, 0);
  assert.equal(store.getSnapshot(), null);

  // First non-null result notifies once
  const first = createAdaptiveSubtitleVisionResult();
  first.contrastMode = "standard";
  store.set({ ...first });
  assert.equal(notifications, 1);
  assert.equal(store.getSnapshot()?.contrastMode, "standard");

  // Repeated frames with identical contrastMode (even with different luminance/opacity) do NOT notify
  const second = { ...first, regionLuminance: 0.35, backdropOpacity: 0.42 };
  store.set(second);
  assert.equal(notifications, 1);

  // Discrete contrastMode transition notifies once
  const bright = { ...first, contrastMode: "bright-scene" as const };
  store.set(bright);
  assert.equal(notifications, 2);
  assert.equal(store.getSnapshot()?.contrastMode, "bright-scene");

  // Resetting to null notifies once, repeated null is a no-op
  store.set(null);
  assert.equal(notifications, 3);
  store.set(null);
  assert.equal(notifications, 3);

  unsub();
});
