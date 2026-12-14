import test from "node:test";
import assert from "node:assert/strict";
import {
  SpeedTuner,
  etaFor,
  hintLabel,
  hintMbps,
  readNetworkHint,
  retryDelay,
  suggestHeight,
} from "../../src/lib/network";

test("a connection the browser will not describe is not assumed to be anything", (t) => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true });
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, "navigator", saved);
    else delete (globalThis as { navigator?: unknown }).navigator;
  });

  assert.deepEqual(readNetworkHint(), {}, "no Network Information API means no hint");
  assert.equal(hintMbps(readNetworkHint()), null);
  assert.equal(hintLabel(readNetworkHint()), null);
});

test("the hint is read from the browser without trusting any one field", (t) => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    value: { connection: { effectiveType: "3g", downlink: 1.4, rtt: 300, saveData: true } },
    configurable: true,
  });
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, "navigator", saved);
    else delete (globalThis as { navigator?: unknown }).navigator;
  });

  const hint = readNetworkHint();
  assert.equal(hint.effectiveType, "3g");
  assert.equal(hint.downlinkMbps, 1.4);
  assert.equal(hint.rttMs, 300);
  assert.equal(hint.saveData, true);
  assert.equal(hintLabel(hint), "data-saver connection", "saving data outranks the speed class");
});

test("a slow connection is offered the smallest file, a fast one the biggest", () => {
  const heights = [360, 480, 720, 1080];

  assert.equal(suggestHeight({ saveData: true }, heights), 360);
  assert.equal(suggestHeight({ effectiveType: "2g" }, heights), 360);
  assert.equal(suggestHeight({ downlinkMbps: 1.5 }, heights), 480, "3G-speed fits 480p");
  assert.equal(suggestHeight({ downlinkMbps: 6 }, heights), 720, "6 Mbps fits 720p");
  assert.equal(suggestHeight({ downlinkMbps: 40 }, heights), 1080, "no ceiling on a fast link");
});

test("a master with nothing small enough still gets its smallest rendition", () => {
  assert.equal(suggestHeight({ effectiveType: "2g" }, [720, 1080]), 720);
  assert.equal(suggestHeight({}, [1080]), 1080);
  assert.equal(suggestHeight({}, []), null, "and nothing is suggested from nothing");
  assert.equal(suggestHeight({}, [null]), null, "a bitrate-only rendition is not a height");
});

test("with no hint the middle of the range is the safe default", () => {
  assert.equal(suggestHeight({}, [360, 480, 720, 1080]), 480);
});

test("a size becomes a time only when both are known", () => {
  assert.equal(etaFor(100_000_000, 1_000_000), 100);
  assert.equal(etaFor(null, 1_000_000), null);
  assert.equal(etaFor(100, null), null);
  assert.equal(etaFor(100, 0), null);
});

test("the pool grows while more requests are buying more bytes", () => {
  const tuner = new SpeedTuner({ start: 3, max: 8, windowMs: 1000 });
  // Each window brings a bigger share of the bandwidth back: still paying off.
  let at = 0;
  const rates = [200_000, 400_000, 700_000, 900_000];
  let reached = tuner.concurrency;
  for (const rate of rates) {
    at += 1000;
    reached = tuner.observe(rate, at);
  }
  assert.ok(reached > 3, `it grew (${reached})`);
  assert.ok(reached <= 8, "never past the ceiling");
});

test("an unchanged pipe is probed upward, but never past the ceiling", () => {
  const tuner = new SpeedTuner({ start: 4, max: 8, windowMs: 1000 });
  let at = 0;
  let current = 4;
  for (let window = 0; window < 6; window += 1) {
    at += 1000;
    current = tuner.observe(500_000, at);
  }
  // More requests only help if they are tried: a flat measurement is a
  // reason to try one round more, not a reason to stop.
  assert.ok(current > 4, `it tried more parallelism (${current})`);
  assert.ok(current <= 8, `and stopped at the ceiling (${current})`);
});

test("when more requests make it slower, it halves and stops climbing", () => {
  const tuner = new SpeedTuner({ start: 6, max: 8, windowMs: 500 });
  let at = 0;
  tuner.observe(800_000, at); // opens the clock
  at += 1000;
  tuner.observe(700_000, at); // 700 KB/s: a baseline, and it climbs
  assert.equal(tuner.concurrency, 8, "an unproven ceiling is worth testing");

  at += 1000;
  assert.equal(tuner.observe(100_000, at), 4, "half the requests, at once");

  // A level that measurably lost throughput is not tried again by accident.
  for (let window = 0; window < 4; window += 1) {
    at += 1000;
    tuner.observe(650_000, at);
  }
  assert.ok(tuner.concurrency <= 4, `the ceiling it found holds (${tuner.concurrency})`);
});

test("the tuner never goes below its floor", () => {
  const tuner = new SpeedTuner({ start: 2, min: 2, max: 6, windowMs: 500 });
  let at = 500;
  tuner.observe(1_000_000, at);
  for (let step = 0; step < 5; step += 1) {
    at += 500;
    assert.ok(tuner.observe(1000, at) >= 2);
  }
});

test("a retry waits longer each time, and not all at the same moment", () => {
  const first = retryDelay(1, () => 0.5);
  const second = retryDelay(2, () => 0.5);
  assert.ok(second > first, `${second} > ${first}`);
  assert.ok(retryDelay(9, () => 1) <= 5000, "and is capped");
  const spreads = new Set([0, 0.25, 0.5, 0.75, 1].map((value) => retryDelay(2, () => value)));
  assert.equal(spreads.size, 5, "jitter spreads simultaneous retries apart");
});
