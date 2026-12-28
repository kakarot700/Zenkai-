import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  resolveMenuPortalTarget,
  resolveMenuPresentationMode,
} from "../../src/components/player/PlayerMenus";
import { canAttachWebAudio, resolveNativeVideoSource } from "../../src/components/NativePlayer";
import {
  createStallWatchdog,
  STALL_ESCALATION_DELAY_MS,
  STALL_NUDGE_DELAY_MS,
  type StallWatchdogScheduler,
  type StallWatchdogVideo,
} from "../../src/lib/stallWatchdog";
import {
  DEFAULT_FRAME_STEP_SECONDS,
  buildPlayerShortcutRows,
  formatScreenshotFilename,
  resolveFrameOrSpeedShortcut,
  resolveFrameStepSeconds,
  shouldWatchAnimeHandleEscape,
  updateEstimatedFrameDuration,
} from "../../src/lib/playerControlsHelpers";

const nativePlayerSource = readFileSync(
  new URL("../../src/components/NativePlayer.tsx", import.meta.url),
  "utf8"
);
const playerMenusSource = readFileSync(
  new URL("../../src/components/player/PlayerMenus.tsx", import.meta.url),
  "utf8"
);
const shortcutsModalSource = readFileSync(
  new URL("../../src/components/player/PlayerShortcutsModal.tsx", import.meta.url),
  "utf8"
);
const watchAnimeSource = readFileSync(
  new URL("../../src/pages/WatchAnime.tsx", import.meta.url),
  "utf8"
);

class FakeHTMLElement {
  tagName: string;
  constructor(tagName = "DIV") {
    this.tagName = tagName;
  }
}

test("resolveMenuPortalTarget prefers an HTMLElement fullscreenElement and falls back to document.body", () => {
  const prevHTMLElement = (globalThis as Record<string, unknown>).HTMLElement;
  (globalThis as Record<string, unknown>).HTMLElement = FakeHTMLElement;
  try {
    const body = new FakeHTMLElement("BODY") as unknown as HTMLElement;
    const playerWrap = new FakeHTMLElement("DIV") as unknown as HTMLElement;
    const svgEl = { tagName: "svg" } as unknown as Element;

    assert.equal(
      resolveMenuPortalTarget({ fullscreenElement: playerWrap, body }),
      playerWrap,
      "portals into active HTMLElement fullscreenElement"
    );

    assert.equal(
      resolveMenuPortalTarget({
        fullscreenElement: null,
        body,
        webkitFullscreenElement: playerWrap,
      } as unknown as Pick<Document, "fullscreenElement" | "body">),
      playerWrap,
      "supports prefixed webkitFullscreenElement when it is an HTMLElement"
    );

    assert.equal(
      resolveMenuPortalTarget({ fullscreenElement: null, body }),
      body,
      "falls back to document.body outside native fullscreen"
    );

    assert.equal(
      resolveMenuPortalTarget({ fullscreenElement: svgEl, body }),
      body,
      "falls back to document.body when fullscreenElement is not an HTMLElement"
    );

    assert.equal(resolveMenuPortalTarget(null), null, "returns null when no document exists");

    const rotatedWrap = new FakeHTMLElement("DIV") as unknown as HTMLElement;
    const playerContainer = {
      closest: (selector: string) =>
        selector === ".watch-player--landscape" ? rotatedWrap : null,
    } as unknown as Element;

    assert.equal(
      resolveMenuPortalTarget({ fullscreenElement: null, body }, playerContainer),
      rotatedWrap,
      "portals into nearest .watch-player--landscape ancestor when CSS rotation fallback is active"
    );

    assert.equal(
      resolveMenuPortalTarget({ fullscreenElement: playerWrap, body }, playerContainer),
      playerWrap,
      "prefers active fullscreenElement over .watch-player--landscape ancestor"
    );

    const nonRotatedContainer = {
      closest: () => null,
    } as unknown as Element;
    assert.equal(
      resolveMenuPortalTarget({ fullscreenElement: null, body }, nonRotatedContainer),
      body,
      "falls back to document.body when neither fullscreen nor .watch-player--landscape is active"
    );
  } finally {
    if (prevHTMLElement === undefined) {
      delete (globalThis as Record<string, unknown>).HTMLElement;
    } else {
      (globalThis as Record<string, unknown>).HTMLElement = prevHTMLElement;
    }
  }
});

test("resolveMenuPresentationMode selects sheet, drawer, or popover from width, height, pointer, and rotation", () => {
  // Portrait narrow screens -> bottom sheet
  assert.equal(
    resolveMenuPresentationMode({ width: 390, height: 844, isCoarsePointer: true }),
    "sheet"
  );
  assert.equal(
    resolveMenuPresentationMode({ width: 500, height: 800, isCoarsePointer: false }),
    "sheet"
  );

  // Short mobile landscape viewports (<=520px height) -> right-aligned side drawer
  assert.equal(
    resolveMenuPresentationMode({ width: 640, height: 360, isCoarsePointer: true }),
    "drawer"
  );
  assert.equal(
    resolveMenuPresentationMode({ width: 740, height: 360, isCoarsePointer: false }),
    "drawer"
  );
  assert.equal(
    resolveMenuPresentationMode({ width: 844, height: 390, isCoarsePointer: true }),
    "drawer"
  );
  assert.equal(
    resolveMenuPresentationMode({ width: 1280, height: 520, isCoarsePointer: false }),
    "drawer"
  );

  // Coarse-pointer landscape (even taller than 520px) -> side drawer
  assert.equal(
    resolveMenuPresentationMode({ width: 900, height: 600, isCoarsePointer: true }),
    "drawer"
  );

  // CSS-rotated .watch-player--landscape on portrait phone -> side drawer
  assert.equal(
    resolveMenuPresentationMode({
      width: 390,
      height: 844,
      isCoarsePointer: true,
      isRotatedLandscape: true,
    }),
    "drawer"
  );

  // Tall fine-pointer viewports -> anchored popover
  assert.equal(
    resolveMenuPresentationMode({ width: 1280, height: 521, isCoarsePointer: false }),
    "popover"
  );
  assert.equal(
    resolveMenuPresentationMode({ width: 1280, height: 720, isCoarsePointer: false }),
    "popover"
  );
});

test("canAttachWebAudio allows blob, same-origin, and anonymous CORS sources while blocking unsafe cross-origin streams", () => {
  const origin = "https://otaku.test";

  assert.equal(
    canAttachWebAudio(
      { currentSrc: "blob:https://otaku.test/1234", src: "", crossOrigin: null },
      origin
    ),
    true,
    "allows MSE blob: URLs"
  );

  assert.equal(
    canAttachWebAudio(
      { currentSrc: "https://otaku.test/api/media?u=abc", src: "", crossOrigin: null },
      origin
    ),
    true,
    "allows same-origin absolute URLs"
  );

  assert.equal(
    canAttachWebAudio(
      { currentSrc: "", src: "/media/clip.webm", crossOrigin: null },
      origin
    ),
    true,
    "allows same-origin relative URLs"
  );

  assert.equal(
    canAttachWebAudio(
      { currentSrc: "https://cdn.example.com/ep1.mp4", src: "", crossOrigin: "anonymous" },
      origin
    ),
    true,
    "allows cross-origin sources loaded with crossOrigin='anonymous'"
  );

  assert.equal(
    canAttachWebAudio(
      { currentSrc: "https://cdn.example.com/ep1.mp4", src: "", crossOrigin: null },
      origin
    ),
    false,
    "blocks cross-origin sources when crossOrigin is omitted"
  );

  assert.equal(
    canAttachWebAudio(
      { currentSrc: "https://cdn.example.com/ep1.mp4", src: "", crossOrigin: "use-credentials" },
      origin
    ),
    false,
    "blocks cross-origin sources with non-anonymous crossOrigin"
  );

  assert.equal(
    canAttachWebAudio({ currentSrc: "", src: "", crossOrigin: "anonymous" }, origin),
    false,
    "blocks when no video source is set"
  );
});

test("NativePlayer wires crossOrigin, fullscreen portal prop, swipe capture, and unmount timer cleanup", () => {
  assert.match(nativePlayerSource, /<video[\s\S]*?crossOrigin="anonymous"/);
  assert.match(nativePlayerSource, /<PlayerMenus[\s\S]*?isFullscreen=\{isFullscreen\}/);
  assert.match(nativePlayerSource, /<PlayerMenus[\s\S]*?playerContainerRef=\{containerRef\}/);
  assert.match(nativePlayerSource, /safeSetPointerCapture\(event\.currentTarget,\s*event\.pointerId\)/);
  assert.match(nativePlayerSource, /safeReleasePointerCapture\(captureTarget,\s*pointerId\)/);

  // Bottom control bar removes redundant standalone Quality/Speed triggers and uses container queries.
  assert.equal(
    /aria-label=\{`Video quality:/.test(nativePlayerSource),
    false,
    "standalone Quality button is removed from bottom control bar"
  );
  assert.equal(
    /aria-label=\{`Playback speed:/.test(nativePlayerSource),
    false,
    "standalone Speed button is removed from bottom control bar"
  );
  const controlRowStart = nativePlayerSource.indexOf('data-testid="player-control-row"');
  const menusStart = nativePlayerSource.indexOf("<PlayerMenus", controlRowStart);
  assert.ok(controlRowStart > 0 && menusStart > controlRowStart, "control row markup exists");
  const controlRowMarkup = nativePlayerSource.slice(controlRowStart, menusStart);
  assert.equal(
    /\b(?:sm|md|lg|xl):/.test(controlRowMarkup),
    false,
    "bottom control row uses @container queries instead of viewport sm:/md:/lg:/xl: breakpoints"
  );
  assert.match(controlRowMarkup, /@\[520px\]:/);
  assert.match(controlRowMarkup, /@\[680px\]:/);
  assert.match(controlRowMarkup, /@\[780px\]:/);

  // Both lock-hint timeouts must be tracked by lockHintTimerRef (no raw setTimeout(() => setLockHint(false))).
  assert.equal(
    /window\.setTimeout\(\(\)\s*=>\s*setLockHint\(false\)/.test(nativePlayerSource),
    false,
    "no untracked setLockHint(false) timeouts remain"
  );

  for (const timerRef of [
    "seekFeedbackTimerRef",
    "bezelTimerRef",
    "rippleTimerRef",
    "tapTimerRef",
    "holdTimerRef",
    "lockHintTimerRef",
  ]) {
    assert.ok(
      nativePlayerSource.includes(timerRef),
      `${timerRef} is tracked and cleaned up on unmount`
    );
  }

  assert.match(nativePlayerSource, /createStallWatchdog\(/);
  assert.match(nativePlayerSource, /video\.addEventListener\("stalled",\s*onStalled\)/);
  assert.match(nativePlayerSource, /video\.removeEventListener\("stalled",\s*onStalled\)/);
  assert.match(nativePlayerSource, /video\.addEventListener\("seeking",\s*onSeeking\)/);
  assert.match(nativePlayerSource, /video\.removeEventListener\("seeking",\s*onSeeking\)/);
  assert.match(nativePlayerSource, /video\.addEventListener\("ended",\s*onEndedEvent\)/);
  assert.match(nativePlayerSource, /video\.removeEventListener\("ended",\s*onEndedEvent\)/);
});

function createFakeScheduler() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map<number, { dueAt: number; fn: () => void }>();

  const scheduler: StallWatchdogScheduler<number> = {
    setTimeout(fn, ms) {
      const id = nextId++;
      tasks.set(id, { dueAt: now + ms, fn });
      return id;
    },
    clearTimeout(id) {
      tasks.delete(id);
    },
  };

  const advanceBy = (ms: number) => {
    const target = now + ms;
    while (true) {
      let nextEntry: [number, { dueAt: number; fn: () => void }] | null = null;
      for (const entry of tasks.entries()) {
        if (entry[1].dueAt <= target) {
          if (!nextEntry || entry[1].dueAt < nextEntry[1].dueAt) {
            nextEntry = entry;
          }
        }
      }
      if (!nextEntry) break;
      const [id, task] = nextEntry;
      tasks.delete(id);
      now = task.dueAt;
      task.fn();
    }
    now = target;
  };

  return {
    scheduler,
    advanceBy,
    pendingCount: () => tasks.size,
  };
}

test("stallWatchdog preserves 11s failover across 5.5s nudge-triggered seeking and timeupdate", () => {
  const clock = createFakeScheduler();
  let currentTime = 42;
  let nudges = 0;
  const escalations: number[] = [];

  let onSetCurrentTime: ((next: number) => void) | null = null;
  const video: StallWatchdogVideo = {
    get currentTime() {
      return currentTime;
    },
    set currentTime(next: number) {
      currentTime = next;
      onSetCurrentTime?.(currentTime);
    },
    duration: 1440,
    paused: false,
  };

  const watchdog = createStallWatchdog({
    video,
    hasPlayedFrame: () => true,
    onNudge: () => {
      nudges += 1;
    },
    onEscalate: (t) => {
      escalations.push(t);
    },
    scheduler: clock.scheduler,
  });

  // Simulate browser emitting seeking + timeupdate from the 5.5s nudge seek.
  onSetCurrentTime = (t) => {
    watchdog.onSeeking(t);
    watchdog.onTimeUpdate(t);
  };

  watchdog.arm();
  assert.equal(watchdog.isArmed(), true);

  clock.advanceBy(STALL_NUDGE_DELAY_MS);
  assert.equal(nudges, 1, "5.5s nudge fires once");
  assert.ok(Math.abs(currentTime - 42.1) < 1e-6, "nudge advances currentTime by 0.1s");
  assert.equal(watchdog.isArmed(), true, "nudge-triggered timeupdate does not cancel failover");
  assert.equal(escalations.length, 0, "failover has not fired yet at 5.5s");

  // Follow-up async timeupdate at the nudged timestamp must still not cancel failover.
  assert.equal(watchdog.onTimeUpdate(currentTime), false);
  assert.equal(watchdog.isArmed(), true);

  clock.advanceBy(STALL_ESCALATION_DELAY_MS - STALL_NUDGE_DELAY_MS);
  assert.equal(escalations.length, 1, "failover fires at 11s");
  assert.ok(Math.abs(escalations[0] - 42.1) < 1e-6);
  assert.equal(watchdog.isArmed(), false);
  assert.equal(clock.pendingCount(), 0);
});

test("stallWatchdog preserves 11s deadline across repeated waiting events before and after nudge", () => {
  const clock = createFakeScheduler();
  let currentTime = 100;
  let nudges = 0;
  const escalations: number[] = [];

  let onSetCurrentTime: ((next: number) => void) | null = null;
  const video: StallWatchdogVideo = {
    get currentTime() {
      return currentTime;
    },
    set currentTime(next: number) {
      currentTime = next;
      onSetCurrentTime?.(currentTime);
    },
    duration: 1440,
    paused: false,
  };

  const watchdog = createStallWatchdog({
    video,
    hasPlayedFrame: () => true,
    onNudge: () => {
      nudges += 1;
    },
    onEscalate: (t) => {
      escalations.push(t);
    },
    scheduler: clock.scheduler,
  });

  onSetCurrentTime = (t) => {
    watchdog.onTimeUpdate(t);
    // Browser emits a follow-up waiting event immediately after the nudge seek.
    watchdog.arm();
  };

  watchdog.arm();
  clock.advanceBy(2_000);
  watchdog.arm(); // repeated waiting before nudge
  clock.advanceBy(2_000);
  watchdog.arm(); // repeated waiting before nudge

  clock.advanceBy(STALL_NUDGE_DELAY_MS - 4_000);
  assert.equal(nudges, 1, "nudge still fires at original 5.5s mark");

  // Repeated waiting after nudge must not reschedule nudge or extend the 11s deadline.
  clock.advanceBy(2_000);
  watchdog.arm();

  clock.advanceBy(STALL_ESCALATION_DELAY_MS - STALL_NUDGE_DELAY_MS - 2_000);
  assert.equal(nudges, 1, "no second nudge loop scheduled");
  assert.equal(escalations.length, 1, "failover still fires at original 11s deadline");
});

test("stallWatchdog escalates on stalled events and near end of duration without nudge", () => {
  const clock = createFakeScheduler();
  const video = {
    currentTime: 99.95,
    duration: 100,
    paused: false,
  };
  let nudges = 0;
  const escalations: number[] = [];

  const watchdog = createStallWatchdog({
    video,
    hasPlayedFrame: () => true,
    onNudge: () => {
      nudges += 1;
    },
    onEscalate: (t) => {
      escalations.push(t);
    },
    scheduler: clock.scheduler,
  });

  // Simulates progressive / iOS Safari stalled listener arming recovery near duration end.
  watchdog.arm();
  clock.advanceBy(STALL_NUDGE_DELAY_MS);
  assert.equal(nudges, 1, "onNudge hook still runs");
  assert.equal(video.currentTime, 99.95, "nudge skips currentTime seek within 0.12s of duration");
  assert.equal(watchdog.isArmed(), true);

  clock.advanceBy(STALL_ESCALATION_DELAY_MS - STALL_NUDGE_DELAY_MS);
  assert.deepEqual(escalations, [99.95], "escalates at 11s when neither ended nor pause fires");
});

test("stallWatchdog cancels on real forward progress (>= 0.05s) but ignores sub-threshold jitter", () => {
  const clock = createFakeScheduler();
  const video = {
    currentTime: 50,
    duration: 1440,
    paused: false,
  };
  const escalations: number[] = [];

  const watchdog = createStallWatchdog({
    video,
    hasPlayedFrame: () => true,
    onEscalate: (t) => escalations.push(t),
    scheduler: clock.scheduler,
  });

  watchdog.arm();
  clock.advanceBy(2_000);

  // Jitter below 0.05s does not cancel the stall watchdog.
  video.currentTime = 50.03;
  assert.equal(watchdog.onTimeUpdate(video.currentTime), false);
  assert.equal(watchdog.isArmed(), true);

  // Real progress >= 0.05s cancels both timers.
  video.currentTime = 50.05;
  assert.equal(watchdog.onTimeUpdate(video.currentTime), true);
  assert.equal(watchdog.isArmed(), false);
  assert.equal(clock.pendingCount(), 0);

  // Also verify real progress after a 5.5s nudge cancels the 11s escalation.
  video.currentTime = 60;
  watchdog.arm();
  clock.advanceBy(STALL_NUDGE_DELAY_MS);
  assert.ok(Math.abs(video.currentTime - 60.1) < 1e-6);
  assert.equal(watchdog.onTimeUpdate(60.14), false, "0.04s after nudge is still below threshold");
  assert.equal(watchdog.onTimeUpdate(60.15), true, "0.05s after nudge clears failover timer");
  assert.equal(watchdog.isArmed(), false);

  clock.advanceBy(20_000);
  assert.equal(escalations.length, 0);
});

test("stallWatchdog cancels on pause, user seek, ended, and guards before first frame", () => {
  const clock = createFakeScheduler();
  const video = {
    currentTime: 30,
    duration: 1440,
    paused: false,
  };
  let hasPlayedFrame = true;
  let nudges = 0;
  const escalations: number[] = [];

  const watchdog = createStallWatchdog({
    video,
    hasPlayedFrame: () => hasPlayedFrame,
    onNudge: () => {
      nudges += 1;
    },
    onEscalate: (t) => escalations.push(t),
    scheduler: clock.scheduler,
  });

  // Pause cancels stall timers.
  watchdog.arm();
  clock.advanceBy(3_000);
  video.paused = true;
  watchdog.clear();
  assert.equal(watchdog.isArmed(), false);
  clock.advanceBy(15_000);
  assert.equal(escalations.length, 0);

  // User seek cancels stall timers even after a 5.5s nudge.
  video.paused = false;
  watchdog.arm();
  clock.advanceBy(STALL_NUDGE_DELAY_MS);
  assert.equal(nudges, 1);
  assert.equal(watchdog.isArmed(), true);
  video.currentTime = 120;
  assert.equal(watchdog.onSeeking(video.currentTime), true);
  assert.equal(watchdog.isArmed(), false);
  clock.advanceBy(15_000);
  assert.equal(escalations.length, 0);

  // Startup guard: before first frame plays, neither nudge nor escalation fires.
  hasPlayedFrame = false;
  watchdog.arm();
  clock.advanceBy(15_000);
  assert.equal(nudges, 1, "no nudge before first frame");
  assert.equal(escalations.length, 0, "no escalation before first frame");
});

test("NativePlayer routes all fatal call sites through an idempotent fatalFiredRef guard", () => {
  assert.match(nativePlayerSource, /const fatalFiredRef = useRef\(false\);/);
  assert.match(nativePlayerSource, /fatalFiredRef\.current = false;/);

  // emitFatal must guard against duplicate invocations and clear watchdogs before calling onFatalRef.current.
  assert.match(
    nativePlayerSource,
    /const emitFatal = useCallback\([\s\S]*?if \(fatalFiredRef\.current\) return;[\s\S]*?fatalFiredRef\.current = true;[\s\S]*?clearWatchdogsRef\.current\?\.\(\);[\s\S]*?onFatalRef\.current\(resumeAtSec, info\);/
  );

  // Exactly one direct invocation of onFatalRef.current(...) may exist (inside emitFatal).
  const rawFatalCalls = nativePlayerSource.match(/onFatalRef\.current\(/g) ?? [];
  assert.equal(
    rawFatalCalls.length,
    1,
    `expected exactly 1 onFatalRef.current(...) call inside emitFatal, found ${rawFatalCalls.length}`
  );

  // All 6 fatal sites (native error, startup/recovery watchdog, HLS network fatal, HLS media/other fatal, start catch, stall escalation) invoke emitFatal.
  const emitFatalCalls = nativePlayerSource.match(/\bemitFatal\(/g) ?? [];
  assert.ok(
    emitFatalCalls.length >= 6,
    `expected at least 6 emitFatal(...) call sites, found ${emitFatalCalls.length}`
  );
});

test("NativePlayer arms startup watchdogs before progressive and iOS Safari early returns and preserves relay position", () => {
  const armDefIdx = nativePlayerSource.indexOf("const armFatalWatchdog =");
  const relayTimerIdx = nativePlayerSource.indexOf("relayWatchdogTimer = window.setTimeout(");
  const startupFatalIdx = nativePlayerSource.indexOf(
    "armFatalWatchdog(nativeAndroid ? 18_000 : 14_000);"
  );
  const progressiveBranchIdx = nativePlayerSource.indexOf("if (isProgressiveVideoUrl(playlist))");
  const safariBranchIdx = nativePlayerSource.indexOf("if (!Hls.isSupported())");

  assert.ok(armDefIdx > 0, "armFatalWatchdog is defined");
  assert.ok(relayTimerIdx > armDefIdx, "relayWatchdogTimer is scheduled after armFatalWatchdog");
  assert.ok(
    startupFatalIdx > relayTimerIdx,
    "14s/18s startup fatal watchdog is armed after relayWatchdogTimer"
  );
  assert.ok(
    progressiveBranchIdx > startupFatalIdx,
    "startup watchdogs are armed before the isProgressiveVideoUrl early return"
  );
  assert.ok(
    safariBranchIdx > progressiveBranchIdx,
    "startup watchdogs are armed before the !Hls.isSupported() early return"
  );

  // Native fallback inside the 3.2s relay watchdog switches src via resolveNativeVideoSource (avoiding ?pl=1 on MP4), loads, and autoplays.
  assert.match(
    nativePlayerSource,
    /relayWatchdogTimer = window\.setTimeout\([\s\S]*?video\.src = resolveNativeVideoSource\(playlist, true\);[\s\S]*?video\.load\(\);[\s\S]*?tryAutoplay\(\);[\s\S]*?3_200\);/
  );

  // Mid-episode switch-relay captures currentTime, arms recovery watchdog, and loads relayed source.
  assert.match(
    nativePlayerSource,
    /if \(decision\.action === "switch-relay"\) \{[\s\S]*?pendingRelayResumeTime = video\.currentTime;[\s\S]*?armFatalWatchdog\(nativeAndroid \? 16_000 : 12_000, true\);[\s\S]*?hls\.loadSource\(relayedPlaylist\(playlist\)\);/
  );

  // Recovery watchdog clears on FRAG_LOADED (when hasPlayedFrameRef.current is true) and advancing timeupdate.
  assert.match(
    nativePlayerSource,
    /Hls\.Events\.FRAG_LOADED[\s\S]*?if \(hasPlayedFrameRef\.current\) \{[\s\S]*?clearRecoveryWatchdog\(\);/
  );
  assert.match(nativePlayerSource, /video\.addEventListener\("timeupdate", onRecoveryTimeUpdate\);/);
  assert.match(
    nativePlayerSource,
    /video\.removeEventListener\("timeupdate", onRecoveryTimeUpdate\);/
  );

  // applyInitialSettings restores pendingRelayResumeTime before checking resumedRef.current.
  const pendingRestoreIdx = nativePlayerSource.indexOf("if (pendingRelayResumeTime !== null)");
  const resumedGuardIdx = nativePlayerSource.indexOf("if (!resumedRef.current)");
  assert.ok(
    pendingRestoreIdx > 0 && pendingRestoreIdx < resumedGuardIdx,
    "pendingRelayResumeTime restores before the one-time resumedRef.current guard"
  );
});

test("resolveNativeVideoSource routes progressive videos to /api/media?u= and native HLS to /api/media?pl=1&u=", () => {
  const mp4 = "https://cdn.example.com/episodes/ep1.mp4?token=abc";
  const webm = "https://cdn.example.com/episodes/ep2.webm";
  const hls = "https://cdn.example.com/episodes/master.m3u8";
  const extensionlessHls = "https://cdn.example.com/uwu/stream/12345";

  assert.equal(resolveNativeVideoSource(mp4, false), mp4, "direct progressive URL stays untouched");
  assert.equal(resolveNativeVideoSource(hls, false), hls, "direct HLS URL stays untouched");

  assert.equal(
    resolveNativeVideoSource(mp4, true),
    `/api/media?u=${encodeURIComponent(mp4)}`,
    "relayed MP4 omits pl=1 to use the 256 MiB streaming fast path"
  );
  assert.equal(
    resolveNativeVideoSource(webm, true),
    `/api/media?u=${encodeURIComponent(webm)}`,
    "relayed WebM omits pl=1"
  );
  assert.equal(
    resolveNativeVideoSource(hls, true),
    `/api/media?pl=1&u=${encodeURIComponent(hls)}`,
    "relayed native HLS includes pl=1 for playlist rewriting"
  );
  assert.equal(
    resolveNativeVideoSource(extensionlessHls, true),
    `/api/media?pl=1&u=${encodeURIComponent(extensionlessHls)}`,
    "relayed extensionless playlist includes pl=1"
  );

  assert.match(
    nativePlayerSource,
    /onVideoError[\s\S]*?video\.src\s*=\s*resolveNativeVideoSource\(playlist,\s*true\)/,
    "onVideoError uses resolveNativeVideoSource(playlist, true) for direct fallback"
  );
  assert.match(
    nativePlayerSource,
    /if\s*\(isProgressiveVideoUrl\(playlist\)\)\s*\{[\s\S]*?video\.src\s*=\s*resolveNativeVideoSource\(playlist,\s*startRelayed\);/,
    "progressive branch uses resolveNativeVideoSource(playlist, startRelayed)"
  );
});

test("NativePlayer cleans up PiP, Web Audio nodes, screenshot canvases, and post-unmount callbacks", () => {
  assert.ok(
    nativePlayerSource.includes("audioSourceNodeRef"),
    "stores MediaElementAudioSourceNode in audioSourceNodeRef"
  );
  assert.ok(
    nativePlayerSource.includes("isMountedRef"),
    "tracks component mount state with isMountedRef"
  );
  assert.match(
    nativePlayerSource,
    /document\.pictureInPictureElement === mountedVideo[\s\S]*?document\.exitPictureInPicture\(\)/,
    "exits Picture-in-Picture on unmount when the component video is active"
  );
  assert.match(
    nativePlayerSource,
    /audioPipelineManager\.detachMasteringChain\(mountedVideo\)[\s\S]*?audioPipelineManager\.suspend\(mountedVideo\)/,
    "detaches mastering chain and suspends shared AudioPipelineManager on unmount without closing AudioContext"
  );
  const playerScreenshotSource = readFileSync(
    new URL("../../src/lib/playerScreenshot.ts", import.meta.url),
    "utf8"
  );
  assert.match(
    playerScreenshotSource,
    /activeCanvas\.width = 0;\s*activeCanvas\.height = 0;/,
    "zeroes screenshot canvas dimensions after toBlob completes"
  );
});

test("NativePlayer lazy-splits secondary surfaces and keeps PlayerStatsOverlay type-only on hls.js", () => {
  const statsOverlaySource = readFileSync(
    new URL("../../src/components/player/PlayerStatsOverlay.tsx", import.meta.url),
    "utf8"
  );

  // Lazy imports for secondary player surfaces
  assert.match(nativePlayerSource, /lazy\(\(\)\s*=>\s*import\("@\/components\/player\/PlayerMenus"\)\)/);
  assert.match(nativePlayerSource, /lazy\(\(\)\s*=>\s*import\("@\/components\/player\/PlayerStatsOverlay"\)\)/);
  assert.match(nativePlayerSource, /lazy\(\(\)\s*=>\s*import\("@\/components\/player\/PlayerShortcutsModal"\)\)/);
  assert.match(nativePlayerSource, /import\("@\/lib\/playerScreenshot"\)/);

  // No static runtime import of PlayerMenus, PlayerStatsOverlay, or download saveBlobAsync
  assert.equal(/import\s+PlayerMenus\s+from/.test(nativePlayerSource), false);
  assert.equal(/import\s+PlayerStatsOverlay\s+from/.test(nativePlayerSource), false);
  assert.equal(/from\s+"@\/lib\/download"/.test(nativePlayerSource), false);

  // PlayerMenus is gated on menu !== null
  assert.match(nativePlayerSource, /\{menu !== null && \(\s*<Suspense fallback=\{null\}>\s*<PlayerMenus/);

  // Buffer end uses resolveActiveBufferedEnd rather than last buffered range
  assert.equal(
    nativePlayerSource.includes("video.buffered.end(video.buffered.length - 1)"),
    false,
    "must not read last buffered range directly"
  );
  assert.match(nativePlayerSource, /resolveActiveBufferedEnd\(video\.buffered/);

  // PlayerStatsOverlay must only type-import hls.js
  assert.match(statsOverlaySource, /import type HlsType from "hls\.js"/);
  assert.equal(
    /^import\s+(?!type\b)[^\n]*?from\s+["']hls\.js["']/m.test(statsOverlaySource),
    false,
    "PlayerStatsOverlay must not eagerly import hls.js"
  );
});

test("NativePlayer syncs clockStore in both left and right double-tap seek branches", () => {
  const doubleTapBlock = nativePlayerSource.match(
    /if\s*\(side === "left"\)\s*\{[\s\S]*?flashRipple\("left",\s*nextAccum\);[\s\S]*?else if\s*\(side === "right"\)\s*\{[\s\S]*?flashRipple\("right",\s*nextAccum\);/
  );
  assert.ok(doubleTapBlock, "found left and right double-tap branches in handleStageClick");
  const syncCalls = doubleTapBlock[0].match(/clockStore\.setCurrentTime\(video\.currentTime\)/g) ?? [];
  assert.equal(syncCalls.length, 2, "both left and right double-tap branches sync clockStore");
});

test("NativePlayer gates keyboard shortcuts when locked and supports Space-hold-for-2x", () => {
  const keyboardEffect = nativePlayerSource.match(
    /\/\* Full YouTube Keyboard Shortcuts \*\/[\s\S]*?window\.addEventListener\("keydown",\s*onKey(?:,\s*true)?\);[\s\S]*?\]\);/
  );
  assert.ok(keyboardEffect, "found keyboard shortcuts effect");
  const block = keyboardEffect[0];

  assert.match(block, /if\s*\(locked\)\s*\{[\s\S]*?event\.shiftKey && key === "l"[\s\S]*?setLocked\(false\)/);
  assert.match(block, /showLockHint\(2600\)/, "locked key press shows lock hint");
  assert.match(block, /\[\s*locked,\s*showLockHint,/, "locked and showLockHint are in keyboard effect deps");
  assert.match(block, /video\.playbackRate < 2 - 0\.01/, "skips Space-hold-for-2x when already at 2x");
  assert.match(block, /window\.addEventListener\("keyup",\s*onKeyUp\)/, "restores playbackRate on keyup");
  assert.match(block, /window\.addEventListener\("blur",\s*onWindowBlur\)/, "restores playbackRate on window blur");
});

test("WatchAnime cancels Up-Next on native replay and wires outro Up-Next with dismissal and hover pause", () => {
  assert.match(nativePlayerSource, /onOutroStart\?:\s*\(\)\s*=>\s*void;/, "NativePlayerProps exposes onOutroStart");
  const outroBranch = nativePlayerSource.match(
    /const isOutro =[\s\S]*?if\s*\(playbackPrefs\.showSkipButtons\)/
  );
  assert.ok(outroBranch, "found outro timeupdate branch");
  assert.match(
    outroBranch[0],
    /shouldAutoSkip && !autoSkippedRef\.current\.has\(markerId\)[\s\S]*?return;[\s\S]*?if\s*\(isOutro && !outroNotifiedRef\.current\)[\s\S]*?onOutroStartRef\.current\?\.\(\)/,
    "autoSkipOutro jumps past outro before onOutroStart fires, and onOutroStart fires once per episode"
  );

  const onNativePlaybackBlock = watchAnimeSource.match(
    /const onNativePlayback = useCallback\(\(\) => \{[\s\S]*?\}, \[[^\]]+\]\);/
  );
  assert.ok(onNativePlaybackBlock, "found onNativePlayback callback");
  assert.match(onNativePlaybackBlock[0], /setUpNext\(null\)/, "onNativePlayback cancels pending Up-Next on replay");

  assert.match(
    watchAnimeSource,
    /const onNativeOutroStart = useCallback\(\(\) => \{[\s\S]*?!upNextDismissedRef\.current[\s\S]*?setUpNext\(next\)/,
    "onNativeOutroStart triggers Up-Next when autoNext is on and not dismissed"
  );
  assert.match(watchAnimeSource, /onOutroStart=\{onNativeOutroStart\}/, "WatchAnime passes onOutroStart to NativePlayer");
  assert.match(watchAnimeSource, /onMouseEnter=\{\(\) => setUpNextPaused\(true\)\}/, "Up-Next pauses countdown on hover");
  assert.match(watchAnimeSource, /Up next in \$\{upNextSec\}s/, "Up-Next renders countdown seconds");
  assert.match(watchAnimeSource, /nextEpInfo\?\.thumbnail/, "Up-Next renders next episode thumbnail when available");
});

test("NativePlayer and PlayerMenus expose Autoplay toggle in mobile tools sheet", () => {
  assert.match(playerMenusSource, /autoNext\?:\s*boolean;/, "PlayerMenusProps declares autoNext");
  assert.match(playerMenusSource, /onToggleAutoNext\?:\s*\(\)\s*=>\s*void;/, "PlayerMenusProps declares onToggleAutoNext");
  assert.match(
    playerMenusSource,
    /props\.onToggleAutoNext && typeof props\.autoNext === "boolean"[\s\S]*?aria-pressed=\{props\.autoNext\}[\s\S]*?<span>Autoplay<\/span>/,
    "PlayerMenus renders Autoplay toggle in tools sheet"
  );
  assert.match(
    nativePlayerSource,
    /<PlayerMenus[\s\S]*?autoNext=\{autoNext\}[\s\S]*?onToggleAutoNext=\{/,
    "NativePlayer wires autoNext and onToggleAutoNext into PlayerMenus"
  );
});

test("buildPlayerShortcutRows binds dynamic seekStep and includes frame step, speed, and screenshot shortcuts", () => {
  const defaultRows = buildPlayerShortcutRows(10);
  const seekRow = defaultRows.find(([k]) => k === "← / →");
  assert.deepEqual(seekRow, ["← / →", "Seek ±10s"]);

  const customRows = buildPlayerShortcutRows(15);
  assert.deepEqual(
    customRows.find(([k]) => k === "← / →"),
    ["← / →", "Seek ±15s"]
  );

  assert.deepEqual(
    defaultRows.find(([k]) => k === ", / ."),
    [", / .", "Frame step ±1f"]
  );
  assert.deepEqual(
    defaultRows.find(([k]) => k === "< / >"),
    ["< / >", "Speed 0.25–2×"]
  );
  assert.deepEqual(
    defaultRows.find(([k]) => k === "Shift+S"),
    ["Shift+S", "Screenshot"]
  );
});

test("resolveFrameOrSpeedShortcut strictly separates unshifted , / . from < / >", () => {
  assert.equal(resolveFrameOrSpeedShortcut({ key: ",", shiftKey: false }), "frame-prev");
  assert.equal(resolveFrameOrSpeedShortcut({ key: ".", shiftKey: false }), "frame-next");
  assert.equal(resolveFrameOrSpeedShortcut({ key: "<", shiftKey: true }), "speed-down");
  assert.equal(resolveFrameOrSpeedShortcut({ key: ">", shiftKey: true }), "speed-up");
  assert.equal(resolveFrameOrSpeedShortcut({ key: "<", shiftKey: false }), "speed-down");
  assert.equal(resolveFrameOrSpeedShortcut({ key: ">", shiftKey: false }), "speed-up");
  assert.equal(resolveFrameOrSpeedShortcut({ key: ",", shiftKey: true }), null);
  assert.equal(resolveFrameOrSpeedShortcut({ key: ".", shiftKey: true }), null);
  assert.equal(resolveFrameOrSpeedShortcut({ key: "k", shiftKey: false }), null);
});

test("resolveFrameStepSeconds falls back to 1 / 23.976s and updateEstimatedFrameDuration smooths valid deltas", () => {
  assert.equal(resolveFrameStepSeconds(null), DEFAULT_FRAME_STEP_SECONDS);
  assert.equal(resolveFrameStepSeconds(undefined), DEFAULT_FRAME_STEP_SECONDS);
  assert.equal(resolveFrameStepSeconds(0), DEFAULT_FRAME_STEP_SECONDS);
  assert.equal(resolveFrameStepSeconds(-0.04), DEFAULT_FRAME_STEP_SECONDS);
  assert.equal(resolveFrameStepSeconds(Number.NaN), DEFAULT_FRAME_STEP_SECONDS);
  assert.equal(resolveFrameStepSeconds(0.5), DEFAULT_FRAME_STEP_SECONDS, "rejects < 10fps outliers");
  assert.equal(resolveFrameStepSeconds(0.001), DEFAULT_FRAME_STEP_SECONDS, "rejects > 120fps outliers");

  // 60fps stream sample
  const est1 = updateEstimatedFrameDuration(null, 1 / 60, 1);
  assert.ok(est1 !== null && Math.abs(est1 - 1 / 60) < 1e-6);
  assert.equal(resolveFrameStepSeconds(est1), est1);

  // Zero or seek-jump deltas are ignored
  assert.equal(updateEstimatedFrameDuration(est1, 0, 1), est1);
  assert.equal(updateEstimatedFrameDuration(est1, -0.5, 1), est1);
  assert.equal(updateEstimatedFrameDuration(est1, 5.0, 1), est1);

  // Multi-frame presented delta normalizes per frame
  const est2 = updateEstimatedFrameDuration(est1, 2 / 60, 2);
  assert.ok(est2 !== null && Math.abs(est2 - 1 / 60) < 1e-6);
});

test("formatScreenshotFilename produces unique millisecond-precision filenames within the same second", () => {
  const first = formatScreenshotFilename("Frieren: Episode 1!", 42.125);
  const second = formatScreenshotFilename("Frieren: Episode 1!", 42.65);
  assert.equal(first, "Frieren Episode 1_42s-125ms.png");
  assert.equal(second, "Frieren Episode 1_42s-650ms.png");
  assert.notEqual(first, second);

  assert.equal(formatScreenshotFilename("   ", -3), "zenkai-frame_0s-000ms.png");
  assert.equal(formatScreenshotFilename("Clip", 0.009), "Clip_0s-009ms.png");
});

test("shouldWatchAnimeHandleEscape enforces single-layer dismissal", () => {
  assert.equal(
    shouldWatchAnimeHandleEscape({
      key: "Escape",
      defaultPrevented: false,
      hasFullscreen: false,
      hasOpenDialog: false,
      hasPlayerOverlay: false,
    }),
    true
  );
  assert.equal(
    shouldWatchAnimeHandleEscape({
      key: "Escape",
      defaultPrevented: true,
      hasFullscreen: false,
      hasOpenDialog: false,
      hasPlayerOverlay: false,
    }),
    false,
    "skips when NativePlayer already prevented default"
  );
  assert.equal(
    shouldWatchAnimeHandleEscape({
      key: "Escape",
      defaultPrevented: false,
      hasFullscreen: false,
      hasOpenDialog: false,
      hasPlayerOverlay: true,
    }),
    false,
    "skips when a player overlay is open"
  );
  assert.equal(
    shouldWatchAnimeHandleEscape({
      key: "Escape",
      defaultPrevented: false,
      hasFullscreen: true,
      hasOpenDialog: false,
      hasPlayerOverlay: false,
    }),
    false,
    "skips when browser fullscreen is active"
  );
  assert.equal(
    shouldWatchAnimeHandleEscape({
      key: "Escape",
      defaultPrevented: false,
      hasFullscreen: false,
      hasOpenDialog: true,
      hasPlayerOverlay: false,
    }),
    false,
    "skips when a native dialog[open] is open"
  );
});

test("NativePlayer lazy-loads PlayerShortcutsModal with focus trap, capture Escape, and locked guard", () => {
  assert.match(
    nativePlayerSource,
    /const PlayerShortcutsModal = lazy\(\(\) => import\("@\/components\/player\/PlayerShortcutsModal"\)\)/
  );
  assert.match(nativePlayerSource, /window\.addEventListener\("keydown", onKey, true\)/);
  assert.match(nativePlayerSource, /event\.stopImmediatePropagation\(\)/);
  assert.match(nativePlayerSource, /if \(locked\) return;/);
  assert.match(shortcutsModalSource, /use(Overlay)?FocusTrap/);
  assert.match(shortcutsModalSource, /resolveMenuPortalTarget/);
  assert.match(shortcutsModalSource, /data-player-overlay="true"/);
  assert.match(watchAnimeSource, /shouldWatchAnimeHandleEscape/);
});

test("NativePlayer and WatchAnime enforce playback resilience, cache safety, quality preservation, and Web Audio gesture guards", () => {
  // 1. Slow-server mode restores baseline buffer config and prevents byte double-counting
  assert.match(nativePlayerSource, /baselineHlsBufferConfig/);
  assert.match(nativePlayerSource, /recordedFragBytes/);
  assert.match(nativePlayerSource, /getBufferAheadSec:/);
  assert.match(nativePlayerSource, /!isHttpError && !isTimeoutError && byteWatchdog\.isAlive\(\)/);

  // 2. RelayedFragLoader delivers L1 asynchronously and implements abort()/destroy()
  assert.match(nativePlayerSource, /override abort\(\)/);
  assert.match(nativePlayerSource, /override destroy\(\)/);
  assert.match(nativePlayerSource, /Promise\.resolve\(\)\.then\(\(\) => \{\s*deliverCachedBytes\(l1Hit\.data\)/);

  // 3. Fatal 401/403/410 token refresh is bounded by tokenRefreshTimer
  assert.match(nativePlayerSource, /tokenRefreshTimer/);

  // 4. Pause/play preserves manual HLS quality and Web Audio requires user gesture + CORS safety
  assert.match(nativePlayerSource, /prevAudioOnlyModeRef/);
  assert.match(nativePlayerSource, /hasUserGestureRef/);

  // 5. WatchAnime shadow probes are bounded to 64 KiB, relayed, and stream refresh updates in place
  assert.match(watchAnimeSource, /MAX_PROBE_BYTES\s*=\s*65_536/);
  assert.match(watchAnimeSource, /reader\.cancel\(\)/);
  assert.match(watchAnimeSource, /lastShadowProbeAtRef/);
  assert.match(watchAnimeSource, /refreshingStreamRef/);
});
