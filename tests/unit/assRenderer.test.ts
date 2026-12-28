import test from "node:test";
import assert from "node:assert/strict";
import {
  mountAssRenderer,
  parseAssFallbackCues,
  resolveAssRuntimeLimits,
} from "../../src/lib/assRenderer";

const SAMPLE_ASS = `[Script Info]
Title: Test Episode
ScriptType: v4.00+

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.20,0:00:04.50,Sign,,0,0,0,,{\\an8\\b1\\c&H7AE8FF&}Tokyo Tower
Dialogue: 0,0:00:02.00,0:00:05.00,Default,,0,0,0,,{\\i1}Wait for me!{\\i0}\\NLet's go, {\\u1}now{\\u0}.
Dialogue: 0,0:00:03.00,0:00:04.00,Drawing,,0,0,0,,{\\p1}m 0 0 l 100 0 100 100{\\p0}
`;

test("parseAssFallbackCues extracts timed ASS dialogue, formatting, top signs, and skips vector drawings", () => {
  const cues = parseAssFallbackCues(SAMPLE_ASS);
  assert.equal(cues.length, 2);

  assert.equal(cues[0].start, 1.2);
  assert.equal(cues[0].end, 4.5);
  assert.equal(cues[0].band, "top");
  assert.equal(cues[0].text, "Tokyo Tower");
  assert.deepEqual(cues[0].lines?.[0], [{ text: "Tokyo Tower", bold: true, color: "#ffe87a" }]);

  assert.equal(cues[1].start, 2.0);
  assert.equal(cues[1].end, 5.0);
  assert.equal(cues[1].text, "Wait for me!\nLet's go, now.");
  assert.deepEqual(cues[1].lines?.[0], [{ text: "Wait for me!", italic: true }]);
  assert.deepEqual(cues[1].lines?.[1], [
    { text: "Let's go, " },
    { text: "now", underline: true },
    { text: "." },
  ]);
});

test("resolveAssRuntimeLimits caps canvas prescaling and memory on lite tier or <=2GB RAM devices", () => {
  const lite = resolveAssRuntimeLimits("lite", 4);
  assert.equal(lite.isLowMemory, true);
  assert.equal(lite.prescaleFactor, 0.75);
  assert.equal(lite.maxRenderHeight, 720);
  assert.equal(lite.libassMemoryLimit, 32);
  assert.equal(lite.dropAllBlur, true);

  const lowRam = resolveAssRuntimeLimits("balanced", 2);
  assert.equal(lowRam.isLowMemory, true);

  const normal = resolveAssRuntimeLimits("full", 8);
  assert.equal(normal.isLowMemory, false);
  assert.equal(normal.prescaleFactor, 1.0);
  assert.equal(normal.maxRenderHeight, 1080);
  assert.equal(normal.dropAllBlur, false);
});

test("mountAssRenderer gracefully falls back to parsed cues when browser WebAssembly/Worker DOM is absent", async () => {
  const handle = await mountAssRenderer({
    video: {} as HTMLVideoElement,
    subContent: SAMPLE_ASS,
    timeOffset: 0,
    graphicsTier: "lite",
  });
  assert.equal(handle.mode, "fallback");
  assert.equal(handle.fallbackCues?.length, 2);
  assert.equal(handle.fallbackCues?.[0].text, "Tokyo Tower");
  handle.setTimeOffset(0.5);
  handle.resize();
  handle.dispose();
});
