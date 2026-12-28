import test from "node:test";
import assert from "node:assert/strict";
import {
  LONG_FORM_DURATION_THRESHOLD_SEC,
  LONG_FORM_SEGMENT_THRESHOLD,
  buildHlsConfig,
  resolveLongFormHlsTuning,
} from "../../src/lib/hlsConfig";
import {
  createAbrStepDownController,
  createRecoveryLoopGuard,
  resolveInitialStartPosition,
  resolveSafeDurationUpdate,
  selectNextLowerAbrLevel,
  shouldAcceptClockTimeUpdate,
} from "../../src/lib/hlsRecovery";
import {
  createStallWatchdog,
  type StallWatchdogScheduler,
  type StallWatchdogVideo,
} from "../../src/lib/stallWatchdog";
import {
  ServerHealthGovernor,
  SessionServerSwitchBudget,
} from "../../src/lib/serverHealthGovernor";
import {
  raceDirectStreams,
  resetDirectStreamState,
  setCachedDirectStream,
} from "../../src/lib/directStream";

function createManualScheduler() {
  let now = 1_000;
  let nextId = 1;
  const tasks = new Map<number, { due: number; fn: () => void }>();
  const scheduler: StallWatchdogScheduler<number> = {
    setTimeout: (fn, ms) => {
      const id = nextId++;
      tasks.set(id, { due: now + ms, fn });
      return id;
    },
    clearTimeout: (id) => {
      tasks.delete(id);
    },
  };
  const advance = (ms: number) => {
    const target = now + ms;
    while (true) {
      let nextTask: { id: number; due: number; fn: () => void } | null = null;
      for (const [id, task] of tasks.entries()) {
        if (task.due <= target && (!nextTask || task.due < nextTask.due)) {
          nextTask = { id, due: task.due, fn: task.fn };
        }
      }
      if (!nextTask) break;
      now = nextTask.due;
      tasks.delete(nextTask.id);
      nextTask.fn();
    }
    now = target;
  };
  return { scheduler, advance, now: () => now };
}

// ─────────────────────────────────────────────────────────────
//  Invariant 1: Strict Anti-Loop / Rate-Limited Recovery Guard
// ─────────────────────────────────────────────────────────────

test("Invariant 1: RecoveryLoopGuard enforces cooldown, per-position cap, and sliding-window cap", () => {
  let clock = 10_000;
  const guard = createRecoveryLoopGuard({
    minCooldownMs: 4_000,
    windowMs: 30_000,
    maxAttemptsPerPosition: 2,
    maxAttemptsPerWindow: 4,
    now: () => clock,
  });

  // Attempt 1 at 55:12 (3312s) succeeds
  assert.equal(guard.canAttempt("reload", 3312), true);
  guard.recordAttempt("reload", 3312);

  // Within 4s cooldown -> blocked
  clock += 2_000;
  assert.equal(guard.canAttempt("reload", 3312), false);

  // After cooldown -> Attempt 2 at same position succeeds
  clock += 2_500;
  assert.equal(guard.canAttempt("reload", 3312.5), true);
  guard.recordAttempt("reload", 3312.5);

  // Attempt 3 at same stuck position -> blocked by per-position cap (2)
  clock += 5_000;
  assert.equal(guard.canAttempt("reload", 3312.8), false);

  // Different position (user scrubbed) still allowed up to sliding-window cap (4)
  assert.equal(guard.canAttempt("reload", 3400), true);
  guard.recordAttempt("reload", 3400);
  clock += 5_000;
  assert.equal(guard.canAttempt("reload", 3500), true);
  guard.recordAttempt("reload", 3500);

  // Attempt 5 within 30s sliding window -> blocked even at a brand new position
  clock += 5_000;
  assert.equal(guard.canAttempt("reload", 3600), false);
  assert.equal(guard.getAttemptCountInWindow("reload"), 4);

  // After 30s window expires, attempts are permitted again
  clock += 31_000;
  assert.equal(guard.canAttempt("reload", 3600), true);
});

test("Invariant 1: stallWatchdog caps repeated micro-nudges & native Safari reloads under waiting/stalled storms", () => {
  const { scheduler, advance, now } = createManualScheduler();
  let reloads = 0;
  let nudges = 0;
  const video: StallWatchdogVideo = {
    currentTime: 3312,
    duration: 7200,
    paused: false,
    src: "https://cdn.test/movie/master.m3u8",
    crossOrigin: "anonymous",
    load: () => {
      reloads += 1;
    },
    play: () => Promise.resolve(),
  };

  let escalations = 0;
  const wd = createStallWatchdog({
    video,
    hasPlayedFrame: () => true,
    isNativeHls: () => true,
    onNativeNudge: (res) => {
      if (res.action === "micro-seek") nudges += 1;
    },
    onEscalate: () => {
      escalations += 1;
    },
    scheduler,
    now,
    minNudgeCooldownMs: 8_000,
    maxNudgesPerPosition: 2,
    maxNudgesPerWindow: 4,
    nudgeWindowMs: 60_000,
  });

  // Simulate 6 back-to-back stall/clear/re-arm cycles at the same stuck position (55:12)
  for (let i = 0; i < 6; i += 1) {
    wd.arm();
    advance(5_000);
    wd.clear(); // simulates spurious pause/canplay churn
    advance(1_000);
  }

  // Must NEVER exceed per-position cap (2) for either micro-seeks or src reloads
  assert.ok(nudges <= 2, `expected <= 2 native micro-seek nudges, got ${nudges}`);
  assert.ok(reloads <= 2, `expected <= 2 native src reloads, got ${reloads}`);
  assert.equal(escalations, 0);
});

// ─────────────────────────────────────────────────────────────
//  Invariant 2: ABR Step-Down Before Server Switch
// ─────────────────────────────────────────────────────────────

test("Invariant 2: selectNextLowerAbrLevel steps down 1080p -> 720p -> 480p -> 360p regardless of array order", () => {
  // Deliberately unsorted hls.levels
  const levels = [
    { index: 0, height: 720, bitrate: 2_800_000 },
    { index: 1, height: 1080, bitrate: 5_500_000 },
    { index: 2, height: 360, bitrate: 800_000 },
    { index: 3, height: 480, bitrate: 1_400_000 },
  ];

  const step1 = selectNextLowerAbrLevel(levels, 1, -1);
  assert.equal(step1?.height, 720);
  assert.equal(step1?.index, 0);

  const step2 = selectNextLowerAbrLevel(levels, 0, 0);
  assert.equal(step2?.height, 480);
  assert.equal(step2?.index, 3);

  const step3 = selectNextLowerAbrLevel(levels, 3, 3);
  assert.equal(step3?.height, 360);
  assert.equal(step3?.index, 2);

  // Already at lowest rendition -> null
  assert.equal(selectNextLowerAbrLevel(levels, 2, 2), null);
});

test("Invariant 2: AbrStepDownController steps down before server switch, enforces 45s hold-down, and respects user lock", () => {
  let clock = 50_000;
  const controller = createAbrStepDownController({
    holdDownMs: 45_000,
    stepDownGraceMs: 8_000,
    maxStepDownsBeforeServerSwitch: 2,
    now: () => clock,
  });

  const levels = [
    { index: 0, height: 480, bitrate: 1_200_000 },
    { index: 1, height: 720, bitrate: 2_600_000 },
    { index: 2, height: 1080, bitrate: 5_400_000 },
  ];

  // Explicit user-locked quality: must NOT step down silently
  const lockedRes = controller.tryStepDown({
    levels,
    currentLevelIndex: 2,
    currentCapIndex: -1,
    isAutoMode: false,
  });
  assert.equal(lockedRes.steppedDown, false);
  assert.equal(lockedRes.shouldDeferServerSwitch, false);

  // Auto mode on slow 1080p: step 1 -> 720p and defer server switch
  const s1 = controller.tryStepDown({
    levels,
    currentLevelIndex: 2,
    currentCapIndex: -1,
    isAutoMode: true,
  });
  assert.equal(s1.steppedDown, true);
  assert.equal(s1.targetLevel?.height, 720);
  assert.equal(s1.shouldDeferServerSwitch, true);

  // Immediately after step-down: hold-down prevents thrashing back up to 1080p
  clock += 5_000;
  assert.equal(controller.canRestoreCap(), false);
  assert.equal(controller.isInStepDownGrace(), true);

  // During 8s grace window: still defers server switch
  const duringGrace = controller.tryStepDown({
    levels,
    currentLevelIndex: 1,
    currentCapIndex: 1,
    isAutoMode: true,
  });
  assert.equal(duringGrace.steppedDown, false);
  assert.equal(duringGrace.shouldDeferServerSwitch, true);

  // After grace window, still slow: step 2 -> 480p and defer server switch
  clock += 5_000;
  const s2 = controller.tryStepDown({
    levels,
    currentLevelIndex: 1,
    currentCapIndex: 1,
    isAutoMode: true,
  });
  assert.equal(s2.steppedDown, true);
  assert.equal(s2.targetLevel?.height, 480);
  assert.equal(s2.shouldDeferServerSwitch, true);

  // After grace window and max step-downs exhausted -> now allow server switch
  clock += 9_000;
  const exhausted = controller.tryStepDown({
    levels,
    currentLevelIndex: 0,
    currentCapIndex: 0,
    isAutoMode: true,
  });
  assert.equal(exhausted.steppedDown, false);
  assert.equal(exhausted.shouldDeferServerSwitch, false);

  // Only after 45s hold-down can cap be restored
  clock += 46_000;
  assert.equal(controller.canRestoreCap(), true);
});

test("Invariant 2: stallWatchdog triggers ABR step-down via onBeforeEscalate before killing a healthy server", () => {
  const { scheduler, advance, now } = createManualScheduler();
  const video: StallWatchdogVideo = {
    currentTime: 600,
    duration: 1440,
    paused: false,
  };
  let stepDowns = 0;
  let escalations = 0;

  const wd = createStallWatchdog({
    video,
    hasPlayedFrame: () => true,
    onBeforeEscalate: () => {
      if (stepDowns < 1) {
        stepDowns += 1;
        return true;
      }
      return false;
    },
    onEscalate: () => {
      escalations += 1;
    },
    scheduler,
    now,
  });

  wd.arm();
  // First 11s escalation window -> ABR step-down fires, server is NOT killed
  advance(11_000);
  assert.equal(stepDowns, 1);
  assert.equal(escalations, 0);
  assert.equal(wd.isArmed(), true);

  // If playback still fails after the fresh 11s window on the lower rendition -> escalate
  advance(11_000);
  assert.equal(escalations, 1);
});

// ─────────────────────────────────────────────────────────────
//  Invariant 3: Long-Form Movie HLS Tuning (> 45 min / 1500+ segs)
// ─────────────────────────────────────────────────────────────

test("Invariant 3: resolveLongFormHlsTuning leaves 24-min TV episodes untouched and tunes 2-3 hour movies safely", () => {
  // Standard 24-min TV episode (1440s, 240 segments) -> null
  assert.equal(
    resolveLongFormHlsTuning({
      durationSec: 24 * 60,
      segmentCount: 240,
      isMobile: true,
      isNativeAndroid: false,
      isLowMemory: false,
    }),
    null
  );

  // 2-hour movie (7200s) on mobile web -> tighter backBuffer, generous timeouts
  const mobileMovie = resolveLongFormHlsTuning({
    durationSec: 120 * 60,
    segmentCount: 1200,
    isMobile: true,
    isNativeAndroid: false,
    isLowMemory: false,
  });
  assert.ok(mobileMovie !== null);
  assert.equal(mobileMovie.backBufferLength, 8);
  assert.ok(mobileMovie.fragLoadingTimeOut >= 20_000);
  assert.ok(mobileMovie.levelLoadingTimeOut >= 16_000);
  assert.ok(mobileMovie.fragLoadingMaxRetry >= 5);

  // 1,600-segment playlist triggers long-form tuning even without duration metadata
  const segMovie = resolveLongFormHlsTuning({
    durationSec: null,
    segmentCount: LONG_FORM_SEGMENT_THRESHOLD + 100,
    isMobile: true,
    isNativeAndroid: true,
    isLowMemory: false,
  });
  assert.ok(segMovie !== null);
  assert.equal(segMovie.maxBufferSize, 14 * 1000 * 1000);

  // buildHlsConfig applies long-form tuning when expectedDurationSec > 45 min
  const cfg = buildHlsConfig({
    win: {
      innerWidth: 390,
      navigator: { userAgent: "Mozilla/5.0 (Linux; Android 13; Pixel 7) Mobile Safari/537.36" },
    },
    startRelayed: true,
    expectedDurationSec: LONG_FORM_DURATION_THRESHOLD_SEC + 3600,
  });
  assert.equal(cfg.backBufferLength, 8);
  assert.equal(cfg.fragLoadingTimeOut, 22_000);
  assert.equal(cfg.fragLoadingMaxRetry, 5);
});

// ─────────────────────────────────────────────────────────────
//  Invariant 4: Monotonic Server Exclusion, Switch Budget & Unified Deadline
// ─────────────────────────────────────────────────────────────

test("Invariant 4: SessionServerSwitchBudget prevents server ping-pong and caps auto-switches", () => {
  const gov = new ServerHealthGovernor();
  const budget = new SessionServerSwitchBudget({ maxAutoSwitches: 3, governor: gov });
  budget.syncSession("movie-1:1");

  // MegaPlay -> MegaVid -> ZenAnime -> Kuroko
  assert.equal(budget.recordAutoSwitch("megaplay", "megavid"), true);
  assert.equal(budget.isExcluded("megaplay"), true);
  // Ping-pong back to MegaPlay is structurally impossible
  assert.equal(budget.canAutoSwitch("megaplay"), false);
  assert.equal(budget.recordAutoSwitch("megavid", "megaplay"), false);

  assert.equal(budget.recordAutoSwitch("megavid", "zoko"), true);
  assert.equal(budget.recordAutoSwitch("zoko", "kuroko"), true);

  // Budget (3) exhausted: no 4th automatic switch allowed
  assert.equal(budget.remainingAutoSwitches(), 0);
  assert.equal(budget.canAutoSwitch("xxiku"), false);
  assert.equal(budget.recordAutoSwitch("kuroko", "xxiku"), false);

  // Filter candidates excludes all previously failed servers
  const filtered = budget.filterCandidates(
    ["megaplay", "megavid", "zoko", "kuroko", "xxiku"],
    "kuroko"
  );
  assert.deepEqual(filtered, ["xxiku"]);

  // Explicit user action (manual pick / Rescan) resets cleanly
  budget.resetForUserAction();
  assert.equal(budget.remainingAutoSwitches(), 3);
  assert.equal(budget.isExcluded("megaplay"), false);
});

test("Invariant 4: raceDirectStreams respects a single unified deadline <= timeoutMs across cache verify + waves", async () => {
  resetDirectStreamState();
  const ids = { malId: 99999, aniListId: 88888 };
  // Seed a stale cached entry (> 30s old) so cache verification runs first
  const staleAt = Date.now() - 45_000;
  setCachedDirectStream(
    ids,
    1,
    "sub",
    {
      sourceId: "megaplay",
      label: "MegaPlay",
      method: "api",
      playlist: "https://cdn.test/stale.m3u8",
      tracks: [],
      resolvedMs: 50,
    },
    staleAt
  );

  const timeoutMs = 450;
  const started = Date.now();
  const outcome = await raceDirectStreams({
    ids,
    ep: 1,
    lang: "sub",
    timeoutMs,
    // Slow cache verifier that hangs until aborted
    verifyCachedPlaylist: (_url, signal) =>
      new Promise((resolve) => {
        const t = setTimeout(() => resolve(false), 5_000);
        signal?.addEventListener("abort", () => {
          clearTimeout(t);
          resolve(false);
        });
      }),
    // Slow API candidates that hang until aborted
    fetchApi: (_url, signal) =>
      new Promise((resolve) => {
        const t = setTimeout(() => resolve({ ok: false, reason: "unavailable" }), 5_000);
        signal?.addEventListener("abort", () => {
          clearTimeout(t);
          resolve({ ok: false, reason: "unavailable" });
        });
      }),
  });
  const elapsed = Date.now() - started;
  assert.equal(outcome.winner, null);
  assert.ok(
    elapsed < timeoutMs + 250,
    `expected unified deadline <= ${timeoutMs}ms (+jitter), took ${elapsed}ms`
  );
  resetDirectStreamState();
});

// ─────────────────────────────────────────────────────────────
//  Invariant 5: Zero `0:00` Timestamp & Duration Reset Guarantee
// ─────────────────────────────────────────────────────────────

test("Invariant 5: deep 55:12 movie resume & server/SUB-DUB switches never flash 0:00 or lose duration", () => {
  const deepResume = resolveInitialStartPosition({
    pendingSwapTime: null,
    initialTime: 0,
    savedResumeTime: 3312, // 55:12
    resumePositionEnabled: true,
    alreadyResumed: false,
  });
  assert.equal(deepResume, 3312);

  // Transient video.currentTime === 0 before first frame must be REJECTED
  assert.equal(
    shouldAcceptClockTimeUpdate({
      nextTimeSec: 0,
      currentClockSec: 3312,
      pendingResumeSec: 3312,
      hasPlayedFrame: false,
    }),
    false
  );

  // Transient 0.2s tick during hot-backup / SUB-DUB swap must be REJECTED
  assert.equal(
    shouldAcceptClockTimeUpdate({
      nextTimeSec: 0.2,
      currentClockSec: 3312,
      pendingResumeSec: 3312,
      hasPlayedFrame: true,
    }),
    false
  );

  // Real resumed playback tick at 3312.4s is ACCEPTED
  assert.equal(
    shouldAcceptClockTimeUpdate({
      nextTimeSec: 3312.4,
      currentClockSec: 3312,
      pendingResumeSec: 3312,
      hasPlayedFrame: true,
    }),
    true
  );

  // Explicit user scrub to 0:00 is ALWAYS ACCEPTED
  assert.equal(
    shouldAcceptClockTimeUpdate({
      nextTimeSec: 0,
      currentClockSec: 3312,
      pendingResumeSec: 3312,
      hasPlayedFrame: true,
      isUserSeek: true,
    }),
    true
  );

  // Duration never resets to 0 or NaN during same-episode switch
  assert.equal(resolveSafeDurationUpdate(7200, 0), 7200);
  assert.equal(resolveSafeDurationUpdate(7200, Number.NaN), 7200);
  assert.equal(resolveSafeDurationUpdate(7200, 7205), 7205);
  assert.equal(resolveSafeDurationUpdate(0, 1440), 1440);
});
