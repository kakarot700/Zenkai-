import test from "node:test";
import assert from "node:assert/strict";
import {
  applyManualOverride,
  applyPolicyHysteresis,
  computeDroppedFrameWindow,
  createDeviceGovernor,
  createInitialHysteresisState,
  evaluateDeviceSignals,
  policyForLevel,
  readAndroidThermalSignal,
  readNetworkSignal,
  readVideoPlaybackSample,
  stepDownAnime4KPresetForThermal,
  type BatteryManagerLike,
  type DeviceTelemetrySnapshot,
  type GovernorPolicy,
  type NetworkInformationLike,
  type VideoElementLike,
} from "../../src/lib/deviceGovernor";

function makeSnapshot(
  overrides: Partial<{
    battery: Partial<DeviceTelemetrySnapshot["battery"]>;
    network: Partial<DeviceTelemetrySnapshot["network"]>;
    playback: Partial<DeviceTelemetrySnapshot["playback"]>;
    timestampMs: number;
  }> = {}
): DeviceTelemetrySnapshot {
  return {
    battery: {
      available: true,
      charging: true,
      level: 0.9,
      ...(overrides.battery || {}),
    },
    network: {
      available: true,
      saveData: false,
      effectiveType: "4g",
      downlinkMbps: 15,
      connectionType: "wifi",
      ...(overrides.network || {}),
    },
    playback: {
      available: true,
      droppedFrameRatio: 0,
      windowFrames: 120,
      windowDroppedFrames: 0,
      ...(overrides.playback || {}),
    },
    timestampMs: overrides.timestampMs !== undefined ? overrides.timestampMs : 1000,
  };
}

test("evaluateDeviceSignals returns unrestricted 1080p/full/60fps when healthy", () => {
  const result = evaluateDeviceSignals(makeSnapshot());
  assert.equal(result.policy.level, "unrestricted");
  assert.equal(result.policy.abrMaxHeight, 1080);
  assert.equal(result.policy.glassTier, "full");
  assert.equal(result.policy.targetFps, 60);
  assert.equal(result.policy.ambilightEnabled, true);
  assert.equal(result.policy.effectsThrottled, false);
  assert.deepEqual(result.policy.reasons, []);
});

test("evaluateDeviceSignals downshifts on low and critical discharging battery but ignores when charging", () => {
  // Low battery while charging -> unrestricted
  const chargingLow = evaluateDeviceSignals(
    makeSnapshot({ battery: { available: true, charging: true, level: 0.08 } })
  );
  assert.equal(chargingLow.policy.level, "unrestricted");

  // Discharging <= 25% -> strict (480p, lite, 30fps, ambilight off)
  const lowBat = evaluateDeviceSignals(
    makeSnapshot({ battery: { available: true, charging: false, level: 0.2 } })
  );
  assert.equal(lowBat.policy.level, "strict");
  assert.equal(lowBat.policy.abrMaxHeight, 480);
  assert.equal(lowBat.policy.glassTier, "lite");
  assert.equal(lowBat.policy.targetFps, 30);
  assert.equal(lowBat.policy.ambilightEnabled, false);
  assert.ok(lowBat.policy.reasons.includes("low-battery"));

  // Discharging <= 12% -> critical (360p, lite, 30fps)
  const critBat = evaluateDeviceSignals(
    makeSnapshot({ battery: { available: true, charging: false, level: 0.1 } })
  );
  assert.equal(critBat.policy.level, "critical");
  assert.equal(critBat.policy.abrMaxHeight, 360);
  assert.equal(critBat.policy.glassTier, "lite");
  assert.ok(critBat.policy.reasons.includes("critical-battery"));
});

test("evaluateDeviceSignals responds to saveData, cellular, slow-2g/2g/3g, and downlink caps", () => {
  const cellular = evaluateDeviceSignals(
    makeSnapshot({ network: { connectionType: "cellular", downlinkMbps: 10 } })
  );
  assert.equal(cellular.policy.level, "conserve");
  assert.equal(cellular.policy.abrMaxHeight, 720);
  assert.equal(cellular.policy.glassTier, "balanced");
  assert.ok(cellular.policy.reasons.includes("cellular-network"));

  const saveData = evaluateDeviceSignals(
    makeSnapshot({ network: { saveData: true } })
  );
  assert.equal(saveData.policy.level, "strict");
  assert.equal(saveData.policy.abrMaxHeight, 480);
  assert.ok(saveData.policy.reasons.includes("data-saver"));

  const slow2g = evaluateDeviceSignals(
    makeSnapshot({ network: { effectiveType: "2g", downlinkMbps: 0.2 } })
  );
  assert.equal(slow2g.policy.level, "critical");
  assert.equal(slow2g.policy.abrMaxHeight, 360);
  assert.ok(slow2g.policy.reasons.includes("slow-network"));
});

test("computeDroppedFrameWindow handles rolling deltas, startup jitter floor, and counter resets", () => {
  // Below minWindowFrames (30) -> ratio stays 0 so startup jitter does not throttle
  const jitter = computeDroppedFrameWindow(
    [
      { timestampMs: 0, totalVideoFrames: 0, droppedVideoFrames: 0 },
      { timestampMs: 1000, totalVideoFrames: 12, droppedVideoFrames: 6 },
    ],
    30
  );
  assert.equal(jitter.droppedFrameRatio, 0);
  assert.equal(jitter.windowFrames, 12);

  // Sustained 10% drop across 100 frames -> moderate frame drops
  const moderate = computeDroppedFrameWindow([
    { timestampMs: 0, totalVideoFrames: 100, droppedVideoFrames: 0 },
    { timestampMs: 2000, totalVideoFrames: 200, droppedVideoFrames: 10 },
  ]);
  assert.equal(moderate.windowFrames, 100);
  assert.equal(moderate.droppedFrameRatio, 0.1);

  const evalMod = evaluateDeviceSignals(makeSnapshot({ playback: moderate }));
  assert.equal(evalMod.policy.level, "conserve");
  assert.equal(evalMod.policy.ambilightEnabled, false);
  assert.equal(evalMod.policy.targetFps, 30);
  assert.ok(evalMod.policy.reasons.includes("frame-drops"));

  // Counter reset mid-window (episode switch) is skipped cleanly without negative deltas
  const withReset = computeDroppedFrameWindow([
    { timestampMs: 0, totalVideoFrames: 500, droppedVideoFrames: 20 },
    { timestampMs: 2000, totalVideoFrames: 10, droppedVideoFrames: 0 },
    { timestampMs: 4000, totalVideoFrames: 110, droppedVideoFrames: 25 },
  ]);
  assert.equal(withReset.windowFrames, 100);
  assert.equal(withReset.windowDroppedFrames, 25);
  assert.equal(withReset.droppedFrameRatio, 0.25);

  const evalThermal = evaluateDeviceSignals(makeSnapshot({ playback: withReset }));
  assert.equal(evalThermal.policy.level, "critical");
  assert.equal(evalThermal.policy.abrMaxHeight, 360);
  assert.ok(evalThermal.policy.reasons.includes("thermal-throttle"));
});

test("applyPolicyHysteresis prevents rapid oscillation on transient blips and enforces upshift cooldown", () => {
  let policy: GovernorPolicy = policyForLevel("unrestricted");
  let state = createInitialHysteresisState(0);
  const opts = { downshiftDebounceMs: 3000, upshiftCooldownMs: 15000, upshiftRequiredReadings: 2 };

  const conserveEval = evaluateDeviceSignals(
    makeSnapshot({ network: { connectionType: "cellular" } })
  );
  const healthyEval = evaluateDeviceSignals(makeSnapshot());

  // First conserve reading at t=1000 -> debounced, stays unrestricted
  let res = applyPolicyHysteresis(policy, conserveEval, state, 1000, opts);
  assert.equal(res.changed, false);
  assert.equal(res.policy.level, "unrestricted");
  policy = res.policy;
  state = res.state;

  // Still conserve at t=4500 (>= 3000ms debounce) -> downshifts to conserve
  res = applyPolicyHysteresis(policy, conserveEval, state, 4500, opts);
  assert.equal(res.changed, true);
  assert.equal(res.policy.level, "conserve");
  policy = res.policy;
  state = res.state;

  // Immediate healthy reading at t=6000 -> blocked by 15000ms upshift cooldown
  res = applyPolicyHysteresis(policy, healthyEval, state, 6000, opts);
  assert.equal(res.changed, false);
  assert.equal(res.policy.level, "conserve");
  policy = res.policy;
  state = res.state;

  // Healthy reading after cooldown (t=22000, 2nd consecutive healthy reading) -> upshifts back
  res = applyPolicyHysteresis(policy, healthyEval, state, 22000, opts);
  assert.equal(res.changed, true);
  assert.equal(res.policy.level, "unrestricted");
});

test("applyPolicyHysteresis downshifts immediately on critical battery or data-saver", () => {
  const current = policyForLevel("unrestricted");
  const state = createInitialHysteresisState(0);
  const critEval = evaluateDeviceSignals(
    makeSnapshot({ battery: { available: true, charging: false, level: 0.09 } })
  );
  const res = applyPolicyHysteresis(current, critEval, state, 100, {
    downshiftDebounceMs: 5000,
  });
  assert.equal(res.changed, true);
  assert.equal(res.policy.level, "critical");
});

test("safe feature detection handles missing browser APIs and Safari webkit fallback without throwing", () => {
  const noNet = readNetworkSignal(null);
  assert.equal(noNet.available, false);
  assert.equal(noNet.effectiveType, "unknown");

  const webkitVideo: VideoElementLike = {
    webkitDecodedFrameCount: 240,
    webkitDroppedFrameCount: 12,
  };
  const sample = readVideoPlaybackSample(webkitVideo, 5000);
  assert.deepEqual(sample, {
    timestampMs: 5000,
    totalVideoFrames: 240,
    droppedVideoFrames: 12,
  });

  const throwingVideo: VideoElementLike = {
    getVideoPlaybackQuality() {
      throw new Error("detached");
    },
  };
  assert.equal(readVideoPlaybackSample(throwingVideo, 5000), null);
});

test("createDeviceGovernor supports subscribe/unsubscribe, battery/network events, and manual override", async () => {
  let clock = 1000;
  const batteryListeners: Record<string, Array<() => void>> = {};
  const connListeners: Array<() => void> = [];

  const mockBattery: BatteryManagerLike = {
    charging: true,
    level: 0.85,
    addEventListener(type, fn) {
      if (!batteryListeners[type]) batteryListeners[type] = [];
      batteryListeners[type].push(fn);
    },
    removeEventListener(type, fn) {
      if (!batteryListeners[type]) return;
      batteryListeners[type] = batteryListeners[type].filter((x) => x !== fn);
    },
  };

  const mockConn: NetworkInformationLike = {
    saveData: false,
    effectiveType: "4g",
    downlink: 20,
    type: "wifi",
    addEventListener(_type, fn) {
      connListeners.push(fn);
    },
    removeEventListener(_type, fn) {
      const idx = connListeners.indexOf(fn);
      if (idx >= 0) connListeners.splice(idx, 1);
    },
  };

  const gov = createDeviceGovernor({
    navigatorLike: {
      getBattery: () => Promise.resolve(mockBattery),
      connection: mockConn,
    },
    now: () => clock,
    hysteresis: { downshiftDebounceMs: 0, upshiftCooldownMs: 1000, upshiftRequiredReadings: 1 },
  });

  const observed: GovernorPolicy[] = [];
  const unsubscribe = gov.subscribe((p) => observed.push(p));

  // Wait for getBattery promise microtask
  await Promise.resolve();
  assert.equal(gov.getPolicy().level, "unrestricted");

  // Simulate unplugging at 10% battery -> critical immediately
  clock += 500;
  mockBattery.charging = false;
  mockBattery.level = 0.1;
  for (const fn of batteryListeners.levelchange || []) fn();

  assert.equal(gov.getPolicy().level, "critical");
  assert.equal(gov.getPolicy().abrMaxHeight, 360);
  assert.ok(observed.length >= 1);

  // Manual override forces 1080p full tier
  const overridden = gov.setManualOverride({
    level: "unrestricted",
    abrMaxHeight: 1080,
    glassTier: "full",
  });
  assert.equal(overridden.manualOverrideActive, true);
  assert.equal(overridden.abrMaxHeight, 1080);
  assert.ok(overridden.reasons.includes("manual-override"));

  // Clearing override restores evaluated policy
  const restored = gov.setManualOverride(null);
  assert.equal(restored.manualOverrideActive, false);
  assert.equal(restored.level, "critical");

  // Unsubscribe & destroy cleans up listeners
  const countBefore = observed.length;
  unsubscribe();
  mockConn.saveData = true;
  for (const fn of connListeners) fn();
  assert.equal(observed.length, countBefore);

  gov.destroy();
  assert.equal(connListeners.length, 0);
  assert.equal((batteryListeners.levelchange || []).length, 0);
});

test("applyManualOverride merges partial fields over preset defaults", () => {
  const base = policyForLevel("strict", ["low-battery"]);
  const merged = applyManualOverride(base, { abrMaxHeight: 720, ambilightEnabled: true });
  assert.equal(merged.abrMaxHeight, 720);
  assert.equal(merged.ambilightEnabled, true);
  assert.equal(merged.manualOverrideActive, true);
  assert.ok(merged.reasons.includes("manual-override"));
  assert.ok(merged.reasons.includes("low-battery"));
});

test("Android thermal governor evaluates thermalStatus/thermalHeadroom and steps down Anime4K presets smoothly", () => {
  const read = readAndroidThermalSignal({
    __ZENKAI_ANDROID_TELEMETRY__: { thermalStatus: 2, thermalHeadroom: 0.84 },
  });
  assert.equal(read.available, true);
  assert.equal(read.thermalStatus, 2);
  assert.equal(read.thermalHeadroom, 0.84);

  // THERMAL_STATUS_MODERATE (2) / headroom 0.82 -> sheds Ambilight/backdrop first, keeps ABR untouched
  const moderate = evaluateDeviceSignals({
    ...makeSnapshot(),
    androidThermal: { available: true, thermalStatus: 2, thermalHeadroom: 0.82 },
  });
  assert.equal(moderate.policy.ambilightEnabled, false);
  assert.equal(moderate.policy.effectsThrottled, true);
  assert.equal(moderate.policy.abrMaxHeight, 1080);
  assert.ok(moderate.policy.reasons.includes("thermal-throttle"));

  // THERMAL_STATUS_SEVERE (3) / headroom 0.96 -> sheds ABR last to 720p (conserve), NEVER 360p
  const severe = evaluateDeviceSignals({
    ...makeSnapshot(),
    androidThermal: { available: true, thermalStatus: 3, thermalHeadroom: 0.96 },
  });
  assert.equal(severe.policy.level, "conserve");
  assert.equal(severe.policy.abrMaxHeight, 720);
  assert.ok(severe.policy.reasons.includes("thermal-throttle"));

  // THERMAL_STATUS_CRITICAL (4) / headroom >= 1.0 -> caps ABR at 480p (strict), NEVER 360p
  const critical = evaluateDeviceSignals({
    ...makeSnapshot(),
    androidThermal: { available: true, thermalStatus: 4, thermalHeadroom: 1.02 },
  });
  assert.equal(critical.policy.level, "strict");
  assert.equal(critical.policy.abrMaxHeight, 480);
  assert.ok(critical.policy.reasons.includes("thermal-throttle"));

  // Anime4K step-down ladder: hq -> balanced -> fast -> off
  assert.deepEqual(
    stepDownAnime4KPresetForThermal("hq", { thermalStatus: 0, thermalHeadroom: 0.4 }),
    { preset: "hq", throttled: false, stepsDown: 0 }
  );
  assert.deepEqual(
    stepDownAnime4KPresetForThermal("hq", { thermalStatus: 2, thermalHeadroom: null }),
    { preset: "balanced", throttled: true, stepsDown: 1 }
  );
  assert.deepEqual(
    stepDownAnime4KPresetForThermal("hq", { thermalStatus: 3, thermalHeadroom: null }),
    { preset: "fast", throttled: true, stepsDown: 2 }
  );
  assert.deepEqual(
    stepDownAnime4KPresetForThermal("hq", { thermalStatus: 4, thermalHeadroom: null }),
    { preset: "off", throttled: true, stepsDown: 3 }
  );
  assert.deepEqual(
    stepDownAnime4KPresetForThermal("cam-restore", { thermalStatus: 2, thermalHeadroom: 0.85 }),
    { preset: "balanced", throttled: true, stepsDown: 1 }
  );
  assert.deepEqual(
    stepDownAnime4KPresetForThermal("fast", { thermalStatus: 2, thermalHeadroom: null }),
    { preset: "off", throttled: true, stepsDown: 1 }
  );
});
