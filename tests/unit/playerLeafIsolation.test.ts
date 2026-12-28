import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildVideoFilter,
  resolveBackdropPosterClass,
} from "../../src/components/NativePlayer";
import PlayerSleepBadge, {
  formatSleepRemainingLabel,
} from "../../src/components/player/PlayerSleepBadge";
import PlayerStatsOverlay from "../../src/components/player/PlayerStatsOverlay";
import PlayerSubtitleOverlay from "../../src/components/player/PlayerSubtitleOverlay";
import PlayerSwipeHud, { createSwipeHudStore } from "../../src/components/player/PlayerSwipeHud";
import {
  createAdaptiveSubtitleVisionResult,
  createSubtitleVisionStore,
} from "../../src/lib/adaptiveSubtitleVision";
import { createPlaybackClockStore } from "../../src/lib/playbackClockStore";
import { PLAYER_SETTINGS_DEFAULTS } from "../../src/lib/playerSettings";
import type { VttCue } from "../../src/lib/subtitles";

const nativePlayerSource = readFileSync(
  new URL("../../src/components/NativePlayer.tsx", import.meta.url),
  "utf8"
);
const statsOverlaySource = readFileSync(
  new URL("../../src/components/player/PlayerStatsOverlay.tsx", import.meta.url),
  "utf8"
);
const subtitleOverlaySource = readFileSync(
  new URL("../../src/components/player/PlayerSubtitleOverlay.tsx", import.meta.url),
  "utf8"
);
const playerMenusSource = readFileSync(
  new URL("../../src/components/player/PlayerMenus.tsx", import.meta.url),
  "utf8"
);

test("buildVideoFilter composes brightness and colorProfile cleanly across profile changes", () => {
  assert.equal(buildVideoFilter(1, "standard"), undefined);
  assert.equal(buildVideoFilter(0.75, "standard"), "brightness(0.75)");
  assert.equal(
    buildVideoFilter(0.75, "vivid"),
    "brightness(0.75) saturate(1.24) contrast(1.07)"
  );
  assert.equal(
    buildVideoFilter(1.2, "cinema"),
    "brightness(1.20) contrast(1.09) saturate(1.06) sepia(0.08)"
  );
  assert.equal(
    buildVideoFilter(0.9, "night"),
    "brightness(0.90) brightness(0.88) sepia(0.16) contrast(0.96)"
  );
  assert.equal(buildVideoFilter(1, "vivid"), "saturate(1.24) contrast(1.07)");
});

test("resolveBackdropPosterClass omits blur-2xl and scale-115 when Lite Glass is active", () => {
  const fullClass = resolveBackdropPosterClass(false);
  assert.ok(fullClass.includes("blur-2xl"), "standard backdrop poster includes blur-2xl");
  assert.ok(fullClass.includes("scale-115"), "standard backdrop poster includes scale-115");

  const liteClass = resolveBackdropPosterClass(true);
  assert.ok(!liteClass.includes("blur-2xl"), "Lite Glass backdrop poster omits blur-2xl");
  assert.ok(!liteClass.includes("scale-115"), "Lite Glass backdrop poster omits scale-115");
  assert.ok(liteClass.includes("object-cover"), "Lite Glass backdrop poster keeps object-cover");
});

test("PlayerSleepBadge formats and renders off, ep, and countdown states for header and menu variants", () => {
  const now = 1_700_000_000_000;
  assert.equal(formatSleepRemainingLabel("off", null, now), null);
  assert.equal(formatSleepRemainingLabel("off", now + 60_000, now), null);
  assert.equal(formatSleepRemainingLabel("ep", null, now), "End of Ep");
  assert.equal(formatSleepRemainingLabel(15, null, now), null);
  assert.equal(formatSleepRemainingLabel(15, now + 125_000, now), "2:05");
  assert.equal(formatSleepRemainingLabel(15, now - 5_000, now), "0:00");

  assert.equal(
    renderToStaticMarkup(
      createElement(PlayerSleepBadge, { sleepTimer: "off", sleepEndsAt: null, variant: "header" })
    ),
    ""
  );

  const epHeader = renderToStaticMarkup(
    createElement(PlayerSleepBadge, { sleepTimer: "ep", sleepEndsAt: null, variant: "header" })
  );
  assert.ok(epHeader.includes("End of Ep"));

  const menuCountdown = renderToStaticMarkup(
    createElement(PlayerSleepBadge, {
      sleepTimer: 15,
      sleepEndsAt: Date.now() + 90_000,
      variant: "menu",
    })
  );
  assert.match(menuCountdown, /1:(29|30)/);
});

test("PlayerStatsOverlay reads clockStore.getSnapshot() without subscribing to raw clock ticks", () => {
  const clockStore = createPlaybackClockStore();
  let subscribeCalls = 0;
  const instrumentedStore = {
    ...clockStore,
    subscribe: (listener: () => void) => {
      subscribeCalls += 1;
      return clockStore.subscribe(listener);
    },
    subscribeTime: (listener: () => void) => {
      subscribeCalls += 1;
      return clockStore.subscribeTime(listener);
    },
    subscribeBuffered: (listener: () => void) => {
      subscribeCalls += 1;
      return clockStore.subscribeBuffered(listener);
    },
  };

  clockStore.setCurrentTime(10);
  clockStore.setBufferedEnd(24.5);

  const markup = renderToStaticMarkup(
    createElement(PlayerStatsOverlay, {
      clockStore: instrumentedStore,
      videoRef: { current: null },
      containerRef: { current: null },
      sourceLabel: "Direct",
      backupCount: 2,
      selectedLevel: -1,
      levels: [],
      activeHeight: 1080,
      muted: false,
      volume: 0.8,
      audioBoost: 1,
      stableVolume: false,
      speed: 1,
      fitMode: "contain",
      loopVideo: false,
      onClose: () => {},
      onFlashBadge: () => {},
    })
  );

  assert.equal(subscribeCalls, 0, "PlayerStatsOverlay must not subscribe to raw clock ticks");
  assert.ok(markup.includes("14.5s"), "PlayerStatsOverlay renders bufferAheadSec from getSnapshot()");
});

test("NativePlayer isolates gestures, volume drags, sleep expiration timeout, and backdrop unmount", () => {
  // 1. Touch swipe HUD and brightness updates do not re-render NativePlayer on pointermove
  assert.equal(
    /useState<[^>]*brightness[^>]*>\(null\)|setSwipeHud/.test(nativePlayerSource),
    false,
    "NativePlayer must not hold swipeHud in React state"
  );
  assert.match(
    nativePlayerSource,
    /videoRef\.current\.style\.filter\s*=\s*buildVideoFilter\(/,
    "brightness swipe updates videoRef.current.style.filter directly"
  );

  // 2. Volume drag ref skips onVolume state updates until pointerup/pointercancel/blur commit
  assert.match(
    nativePlayerSource,
    /const onVolume = \(\) => \{\s*if \(volumeDragActiveRef\.current\) return;/,
    "onVolume skips state updates while volumeDragActiveRef is active"
  );
  assert.match(
    nativePlayerSource,
    /onPointerDown=\{\(\) => \{\s*volumeDragActiveRef\.current = true;\s*\}\}/,
    "volume range slider marks drag active on pointerdown"
  );
  assert.match(
    nativePlayerSource,
    /onPointerUp=\{commitVolumeDrag\}[\s\S]*?onPointerCancel=\{commitVolumeDrag\}/,
    "volume range slider commits volume state on pointerup and pointercancel"
  );
  assert.match(
    nativePlayerSource,
    /window\.addEventListener\("blur",\s*finalizeActiveGestures\)/,
    "focus loss finalizes active swipe/volume gestures so HUD never sticks"
  );

  // 3. Sleep timer uses a single setTimeout in NativePlayer instead of 1Hz sleepTick setInterval
  assert.equal(
    nativePlayerSource.includes("sleepTick"),
    false,
    "NativePlayer must not maintain 1Hz sleepTick state"
  );
  assert.match(
    nativePlayerSource,
    /const remainingMs = Math\.max\(0, sleepEndsAt - Date\.now\(\)\);\s*const id = window\.setTimeout\(\(\) => \{[\s\S]*?videoRef\.current\?\.pause\(\);/,
    "NativePlayer schedules one setTimeout to pause playback when sleepEndsAt expires"
  );
  assert.ok(
    nativePlayerSource.includes("<PlayerSleepBadge"),
    "NativePlayer renders PlayerSleepBadge leaf in header"
  );
  assert.ok(
    playerMenusSource.includes("<PlayerSleepBadge"),
    "PlayerMenus renders PlayerSleepBadge leaf in sleep panel"
  );

  // 4. Backdrop unmounts after opacity fade and respects Lite Glass
  assert.match(
    nativePlayerSource,
    /\{backdropMounted && \(\s*<div[\s\S]*?data-testid="player-cinema-backdrop"/,
    "player-cinema-backdrop unmounts when backdropMounted becomes false"
  );
  assert.match(
    nativePlayerSource,
    /onTransitionEnd=\{\(e\) => \{\s*if \(hasFirstFrame && e\.propertyName === "opacity"\) \{\s*setBackdropMounted\(false\);\s*\}\s*\}\}/,
    "player-cinema-backdrop unmounts on opacity transitionend"
  );
  assert.match(
    nativePlayerSource,
    /dataset\.liteGlass === "on"/,
    "NativePlayer checks Lite Glass dataset/preference for backdrop"
  );

  // 5. Overlays do not subscribe raw clock ticks needlessly
  assert.equal(
    statsOverlaySource.includes("clockStore.subscribe"),
    false,
    "PlayerStatsOverlay must not subscribe to clockStore.subscribe"
  );
  assert.ok(
    subtitleOverlaySource.includes("areCueListsEqual"),
    "PlayerSubtitleOverlay memoizes active cue list identity inside useSyncExternalStore"
  );
});

test("PlayerSwipeHud renders null when idle, updates on swipe, and deduplicates identical values", () => {
  const store = createSwipeHudStore();
  let notifications = 0;
  const unsub = store.subscribe(() => {
    notifications += 1;
  });

  // Idle renders empty markup (unmounted)
  assert.equal(renderToStaticMarkup(createElement(PlayerSwipeHud, { store })), "");

  // Setting brightness updates and notifies once; identical value is deduplicated
  store.set({ kind: "brightness", pct: 72 });
  assert.equal(notifications, 1);
  store.set({ kind: "brightness", pct: 72 });
  assert.equal(notifications, 1);

  const activeMarkup = renderToStaticMarkup(createElement(PlayerSwipeHud, { store }));
  assert.ok(activeMarkup.includes("72%"));
  assert.ok(activeMarkup.includes("scaleX(0.72)"));

  // Clearing back to null unmounts cleanly
  store.set(null);
  assert.equal(notifications, 2);
  store.set(null);
  assert.equal(notifications, 2);
  assert.equal(renderToStaticMarkup(createElement(PlayerSwipeHud, { store })), "");

  unsub();
});

test("NativePlayer isolates subtitleVisionStore outside React state and PlayerSubtitleOverlay stays stationary and preserves user styling", () => {
  // 1. NativePlayer must not store subtitleVision in React useState (prevents 3Hz root re-renders)
  assert.equal(
    nativePlayerSource.includes("setSubtitleVision"),
    false,
    "NativePlayer must not call setSubtitleVision state setter"
  );
  assert.ok(
    nativePlayerSource.includes("createSubtitleVisionStore"),
    "NativePlayer should isolate subtitle vision in createSubtitleVisionStore"
  );

  // 2. PlayerSubtitleOverlay ignores subtitleVision when adaptiveContrast is false (default)
  const clockStore = createPlaybackClockStore();
  clockStore.setCurrentTime(1);
  const cues: VttCue[] = [
    { start: 0, end: 10, text: "Explicit top sign", band: "top" },
    { start: 0, end: 10, text: "Normal bottom dialogue" },
  ];
  const visionStore = createSubtitleVisionStore();
  const brightVision = {
    ...createAdaptiveSubtitleVisionResult(),
    contrastMode: "bright-scene" as const,
    recommendedBand: "top" as const,
    verticalShiftPct: 10,
    oledOffsetX: 2.5,
    oledOffsetY: -1.5,
    backdropOpacity: 0.78,
  };
  visionStore.set(brightVision);

  const defaultMarkup = renderToStaticMarkup(
    createElement(PlayerSubtitleOverlay, {
      clockStore,
      activeTrackUrl: "https://subs.test/en.vtt",
      cues,
      subtitlesPrefs: PLAYER_SETTINGS_DEFAULTS.subtitles,
      subtitleVisionStore: visionStore,
      controlsVisible: false,
      locked: false,
    })
  );

  assert.equal(
    defaultMarkup.includes("data-subtitle-vision"),
    false,
    "default adaptiveContrast=false must not activate subtitle vision"
  );
  assert.equal(
    defaultMarkup.includes("translate3d"),
    false,
    "must not apply OLED drift or verticalShiftPct transform"
  );
  assert.equal(
    defaultMarkup.includes("rgba(0, 0, 0, 0.78)"),
    false,
    "must not slap a dark scrim box onto transparent default subtitles"
  );
  // Top sign stays in top band; normal dialogue stays in bottom band
  const topIdx = defaultMarkup.indexOf('data-testid="player-subtitles-top"');
  const botIdx = defaultMarkup.indexOf('data-testid="player-subtitles-bottom"');
  assert.ok(topIdx !== -1 && botIdx !== -1 && topIdx < botIdx);
  assert.ok(defaultMarkup.slice(topIdx, botIdx).includes("Explicit top sign"));
  assert.equal(defaultMarkup.slice(topIdx, botIdx).includes("Normal bottom dialogue"), false);
  assert.ok(defaultMarkup.slice(botIdx).includes("Normal bottom dialogue"));

  // 3. When opted in (adaptiveContrast=true) with Liquid Glass preset, still stays stationary and preserves glass backdrop
  const glassOptInPrefs = {
    ...PLAYER_SETTINGS_DEFAULTS.subtitles,
    bgColor: "glass" as const,
    bgOpacity: 48,
    adaptiveContrast: true,
  };
  const optInMarkup = renderToStaticMarkup(
    createElement(PlayerSubtitleOverlay, {
      clockStore,
      activeTrackUrl: "https://subs.test/en.vtt",
      cues,
      subtitlesPrefs: glassOptInPrefs,
      subtitleVisionStore: visionStore,
      controlsVisible: false,
      locked: false,
    })
  );

  assert.ok(optInMarkup.includes('data-subtitle-vision="bright-scene"'));
  assert.ok(optInMarkup.includes("liquid-subtitle-glass"));
  assert.equal(
    optInMarkup.includes("background-color:rgba(0, 0, 0"),
    false,
    "opt-in adaptive contrast must never override Liquid Glass backgroundColor with a dark box"
  );
  assert.equal(
    optInMarkup.includes("translate3d"),
    false,
    "opt-in adaptive contrast must never drift or bob subtitles"
  );
  const optInTopIdx = optInMarkup.indexOf('data-testid="player-subtitles-top"');
  const optInBotIdx = optInMarkup.indexOf('data-testid="player-subtitles-bottom"');
  assert.equal(optInMarkup.slice(optInTopIdx, optInBotIdx).includes("Normal bottom dialogue"), false);
  assert.ok(optInMarkup.slice(optInBotIdx).includes("Normal bottom dialogue"));
});

