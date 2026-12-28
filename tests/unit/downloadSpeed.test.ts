import test from "node:test";
import assert from "node:assert/strict";
import {
  AdaptivePoolTuner,
  AIMDDownloadScheduler,
  computeConcurrencyPlan,
  type DeviceProfile,
} from "../../src/lib/downloadSpeed";
import type { NetworkHint } from "../../src/lib/network";

const DESKTOP_FAST: DeviceProfile = { cores: 8, memoryGb: 8, isMobile: false };
const MOBILE_MID: DeviceProfile = { cores: 6, memoryGb: 4, isMobile: true };
const PHONE_LOW_RAM: DeviceProfile = { cores: 4, memoryGb: 2, isMobile: true };
const FAST_NET: NetworkHint = { effectiveType: "4g", downlinkMbps: 50, saveData: false };

test("computeConcurrencyPlan scales aggressively on desktop Turbo and protects low-RAM/slow links", () => {
  const desktopTurbo = computeConcurrencyPlan("turbo", FAST_NET, DESKTOP_FAST);
  assert.equal(desktopTurbo.start, 28);
  assert.equal(desktopTurbo.max, 48);
  assert.equal(desktopTurbo.min, 10);
  assert.equal(desktopTurbo.hedge, true);

  const mobileTurbo = computeConcurrencyPlan("turbo", FAST_NET, MOBILE_MID);
  assert.equal(mobileTurbo.start, 22);
  assert.equal(mobileTurbo.min, 10);
  assert.equal(mobileTurbo.max, 32);
  assert.equal(mobileTurbo.step, 4);
  assert.equal(mobileTurbo.windowMs, 700);
  assert.equal(mobileTurbo.samples, 3);
  assert.equal(mobileTurbo.hedge, true);

  // Mobile 4G with stale 1.5 Mbps downlink estimate must NOT throttle Turbo down to 6 workers
  const mobileTurboLowDownlink = computeConcurrencyPlan(
    "turbo",
    { effectiveType: "4g", downlinkMbps: 1.5, saveData: false },
    MOBILE_MID
  );
  assert.equal(mobileTurboLowDownlink.start, 22);
  assert.equal(mobileTurboLowDownlink.max, 32);

  const androidTurbo = computeConcurrencyPlan("turbo", FAST_NET, {
    ...MOBILE_MID,
    isNativeAndroid: true,
  });
  assert.equal(androidTurbo.start, 24);
  assert.equal(androidTurbo.max, 40);
  assert.equal(androidTurbo.hedge, true);

  const androidBalanced = computeConcurrencyPlan("balanced", FAST_NET, {
    ...MOBILE_MID,
    isNativeAndroid: true,
  });
  assert.equal(androidBalanced.start, 16);
  assert.equal(androidBalanced.max, 26);

  const lowRamTurbo = computeConcurrencyPlan("turbo", FAST_NET, PHONE_LOW_RAM);
  assert.equal(lowRamTurbo.start, 14);
  assert.equal(lowRamTurbo.max, 20);
  assert.equal(lowRamTurbo.step, 3);

  const balancedDesktop = computeConcurrencyPlan("balanced", FAST_NET, DESKTOP_FAST);
  assert.equal(balancedDesktop.start, 16);
  assert.equal(balancedDesktop.max, 28);

  const saverDesktop = computeConcurrencyPlan("saver", FAST_NET, DESKTOP_FAST);
  assert.equal(saverDesktop.start, 6);
  assert.equal(saverDesktop.max, 10);
  assert.equal(saverDesktop.hedge, false);

  const saveData = computeConcurrencyPlan(
    "turbo",
    { effectiveType: "4g", saveData: true },
    DESKTOP_FAST
  );
  assert.equal(saveData.start, 4);
  assert.equal(saveData.max, 6);
  assert.equal(saveData.hedge, false);

  const slow3g = computeConcurrencyPlan(
    "turbo",
    { effectiveType: "3g", downlinkMbps: 1.4, saveData: false },
    DESKTOP_FAST
  );
  assert.equal(slow3g.start, 6);
  assert.equal(slow3g.max, 10);
});

test("AdaptivePoolTuner climbs on healthy windows, trims gently on drops, and heals back up", () => {
  const tuner = new AdaptivePoolTuner({
    start: 20,
    min: 10,
    max: 36,
    step: 4,
    windowMs: 1_000,
    samples: 4,
  });

  // Prime start clock
  assert.equal(tuner.observe(0, 0), 20);
  // Healthy 10 MB/s window -> climbs by +4
  assert.equal(tuner.observe(10_000_000, 1_000), 24);
  // Sustained fast window -> climbs again to 28
  assert.equal(tuner.observe(12_000_000, 2_000), 28);

  // Sudden sharp congestion (0.5 MB/s) -> drops gently (~25% off), NEVER down to 2
  const afterJitter = tuner.observe(500_000, 3_000);
  assert.ok(afterJitter >= 10 && afterJitter < 28, `expected gentle trim, got ${afterJitter}`);

  // Two clean recovery windows lift softCap and ramp concurrency back up
  const r1 = tuner.observe(12_000_000, 4_000);
  const r2 = tuner.observe(12_000_000, 5_000);
  const r3 = tuner.observe(12_000_000, 6_000);
  assert.ok(r3 > afterJitter, `expected recovery above ${afterJitter}, got ${r1} -> ${r2} -> ${r3}`);
  assert.ok(r3 <= 36);
});

test("AIMDDownloadScheduler ignores sub-250ms burst spikes and ramps fast without false halving", () => {
  const aimd = new AIMDDownloadScheduler({
    start: 22,
    min: 10,
    max: 32,
    additiveStep: 4,
    windowMs: 700,
    samples: 3,
    initialHedge: true,
  });

  // Prime clock on first segment completion
  assert.equal(aimd.observe(2_000_000, 1_000), 22);
  // 3 parallel segments arrive within 60ms -> must NOT compute a bogus 100 MB/s peakRate
  assert.equal(aimd.observe(2_000_000, 1_020), 22);
  assert.equal(aimd.observe(2_000_000, 1_040), 22);
  assert.equal(aimd.observe(2_000_000, 1_060), 22);

  // Next completion after >= 250ms evaluates cleanly and ramps by +4 to 26
  assert.equal(aimd.observe(2_000_000, 1_400), 26);
  // Steady 2 MB/s window must NOT trigger false congestion halving
  assert.equal(aimd.observe(1_400_000, 2_100), 30);
  assert.equal(aimd.shouldHedge, true);
});

test("AIMDDownloadScheduler requires 2 consecutive slow windows before suppressing hedging", () => {
  const aimd = new AIMDDownloadScheduler({
    start: 16,
    min: 8,
    max: 28,
    additiveStep: 4,
    windowMs: 700,
    samples: 3,
    initialHedge: true,
    scarceBytesPerSec: 150 * 1024,
  });

  aimd.observe(0, 0);
  // Single cold-start slow window (~80 KB/s): must keep hedging enabled
  aimd.observe(80_000, 1_000);
  assert.equal(aimd.shouldHedge, true, "single slow cold-start window must not kill early hedging");

  // Second consecutive slow window confirms scarce origin and disables hedging
  aimd.observe(80_000, 2_000);
  assert.equal(aimd.shouldHedge, false, "two consecutive slow windows disable hedging");
});
