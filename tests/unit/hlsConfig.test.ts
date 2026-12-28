import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ANDROID_WEBVIEW_HLS_BUFFER_PROFILE,
  DESKTOP_HLS_BUFFER_PROFILE,
  LOW_MEMORY_AUTO_MAX_HEIGHT,
  LOW_MEMORY_HLS_BUFFER_PROFILE,
  MOBILE_HLS_BUFFER_PROFILE,
  REMOTE_RELAY_HLS_BUFFER_CAPS,
  buildHlsConfig,
  isLowMemoryDevice,
  isMobileViewport,
  isRemoteWebRelay,
  resolveAutoLevelCapping,
  resolveAutoMaxQualityHeight,
  resolvePreferredQualityLevel,
  shouldPreferPlaybackRelay,
  shouldSkipRemoteRelayPrewarm,
} from "../../src/lib/hlsConfig";
import { markHostNeedsRelay } from "../../src/lib/directStream";

test("desktop HLS config preserves existing buffer defaults without viewport capping", () => {
  const cfg = buildHlsConfig({
    win: {
      innerWidth: 1440,
      navigator: { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0" },
      matchMedia: () => ({ matches: false }),
    },
    startRelayed: false,
  });

  assert.equal(cfg.enableWorker, true);
  assert.equal(cfg.capLevelToPlayerSize, DESKTOP_HLS_BUFFER_PROFILE.capLevelToPlayerSize);
  assert.equal(cfg.capLevelToPlayerSize, false);
  assert.equal(cfg.maxBufferLength, 35);
  assert.equal(cfg.maxMaxBufferLength, 75);
  assert.equal(cfg.backBufferLength, 30);
  assert.equal(cfg.maxBufferSize, 60 * 1000 * 1000);
  assert.equal(cfg.manifestLoadingTimeOut, 8_000);
  assert.equal(cfg.manifestLoadingMaxRetry, 1);
});

test("mobile web viewport HLS config enables viewport capping and bounds buffers", () => {
  const mobileWin = {
    innerWidth: 390,
    navigator: { userAgent: "Mozilla/5.0 (Linux; Android 13; Pixel 6) AppleWebKit/537.36 Mobile Safari/537.36" },
    matchMedia: (q: string) => ({ matches: q.includes("768px") }),
  };

  assert.equal(isMobileViewport(mobileWin), true);
  const cfg = buildHlsConfig({ win: mobileWin, startRelayed: true });

  assert.equal(cfg.enableWorker, true);
  assert.equal(cfg.capLevelToPlayerSize, false);
  assert.equal(cfg.maxBufferLength, MOBILE_HLS_BUFFER_PROFILE.maxBufferLength);
  assert.equal(cfg.maxMaxBufferLength, MOBILE_HLS_BUFFER_PROFILE.maxMaxBufferLength);
  assert.equal(cfg.backBufferLength, MOBILE_HLS_BUFFER_PROFILE.backBufferLength);
  assert.equal(cfg.maxBufferSize, MOBILE_HLS_BUFFER_PROFILE.maxBufferSize);
  assert.ok((cfg.maxBufferLength ?? Infinity) < DESKTOP_HLS_BUFFER_PROFILE.maxBufferLength);
  assert.ok((cfg.maxMaxBufferLength ?? Infinity) < DESKTOP_HLS_BUFFER_PROFILE.maxMaxBufferLength);
  assert.ok((cfg.backBufferLength ?? Infinity) < DESKTOP_HLS_BUFFER_PROFILE.backBufferLength);
  assert.ok((cfg.maxBufferSize ?? Infinity) < DESKTOP_HLS_BUFFER_PROFILE.maxBufferSize);
  assert.equal(cfg.manifestLoadingMaxRetry, 3);
});

test("narrow desktop viewport triggers mobile buffer bounds", () => {
  const narrowWin = {
    innerWidth: 640,
    navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0.0.0" },
    matchMedia: () => ({ matches: false }),
  };
  assert.equal(isMobileViewport(narrowWin), true);
  const cfg = buildHlsConfig({ win: narrowWin, startRelayed: false });
  assert.equal(cfg.capLevelToPlayerSize, false);
  assert.equal(cfg.maxBufferSize, MOBILE_HLS_BUFFER_PROFILE.maxBufferSize);
});

test("Capacitor Android WebView HLS config applies tightest bounds and disables blob workers", () => {
  const androidWin = {
    innerWidth: 412,
    navigator: { userAgent: "Mozilla/5.0 (Linux; Android 11; WebView) AppleWebKit/537.36" },
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "android",
    },
  };

  const cfg = buildHlsConfig({ win: androidWin, startRelayed: true });

  assert.equal(cfg.enableWorker, false);
  assert.equal(cfg.capLevelToPlayerSize, false);
  assert.equal(cfg.maxBufferLength, ANDROID_WEBVIEW_HLS_BUFFER_PROFILE.maxBufferLength);
  assert.equal(cfg.maxMaxBufferLength, ANDROID_WEBVIEW_HLS_BUFFER_PROFILE.maxMaxBufferLength);
  assert.equal(cfg.backBufferLength, ANDROID_WEBVIEW_HLS_BUFFER_PROFILE.backBufferLength);
  assert.equal(cfg.maxBufferSize, ANDROID_WEBVIEW_HLS_BUFFER_PROFILE.maxBufferSize);
  assert.ok((cfg.maxBufferLength ?? Infinity) <= MOBILE_HLS_BUFFER_PROFILE.maxBufferLength);
  assert.ok((cfg.maxMaxBufferLength ?? Infinity) <= MOBILE_HLS_BUFFER_PROFILE.maxMaxBufferLength);
  assert.ok((cfg.backBufferLength ?? Infinity) <= MOBILE_HLS_BUFFER_PROFILE.backBufferLength);
  assert.ok((cfg.maxBufferSize ?? Infinity) <= MOBILE_HLS_BUFFER_PROFILE.maxBufferSize);
  assert.equal(cfg.manifestLoadingTimeOut, 11_000);
  assert.equal(cfg.levelLoadingTimeOut, 11_000);
  assert.equal(cfg.fragLoadingTimeOut, 16_000);
});

test("resolvePreferredQualityLevel picks exact match, nearest below cap, or lowest available", () => {
  const levels = [
    { index: 2, height: 1080 },
    { index: 1, height: 720 },
    { index: 0, height: 360 },
  ];

  assert.equal(resolvePreferredQualityLevel(levels, "auto"), null);
  assert.deepEqual(resolvePreferredQualityLevel(levels, 720), { index: 1, height: 720 });
  assert.deepEqual(resolvePreferredQualityLevel(levels, 480), { index: 0, height: 360 });
  assert.deepEqual(
    resolvePreferredQualityLevel(
      [
        { index: 1, height: 1080 },
        { index: 0, height: 720 },
      ],
      360
    ),
    { index: 0, height: 720 }
  );
  assert.equal(resolvePreferredQualityLevel([], 720), null);
});

test("2 GB RAM (deviceMemory <= 2) devices tighten HLS buffers and cap auto ABR at 720p", () => {
  const lowRamAndroid = {
    innerWidth: 360,
    navigator: {
      userAgent: "Mozilla/5.0 (Linux; Android 10; Moto G Play; wv) AppleWebKit/537.36",
      deviceMemory: 2,
    },
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "android",
    },
  };

  assert.equal(isLowMemoryDevice(lowRamAndroid), true);
  assert.equal(resolveAutoMaxQualityHeight(lowRamAndroid), LOW_MEMORY_AUTO_MAX_HEIGHT);
  assert.equal(resolveAutoMaxQualityHeight(lowRamAndroid), 720);

  const cfg = buildHlsConfig({ win: lowRamAndroid, startRelayed: false });
  assert.equal(cfg.enableWorker, false);
  assert.equal(cfg.startFragPrefetch, false);
  assert.equal(cfg.capLevelToPlayerSize, true);
  assert.equal(cfg.maxBufferLength, LOW_MEMORY_HLS_BUFFER_PROFILE.maxBufferLength);
  assert.equal(cfg.maxMaxBufferLength, LOW_MEMORY_HLS_BUFFER_PROFILE.maxMaxBufferLength);
  assert.equal(cfg.backBufferLength, LOW_MEMORY_HLS_BUFFER_PROFILE.backBufferLength);
  assert.equal(cfg.maxBufferSize, LOW_MEMORY_HLS_BUFFER_PROFILE.maxBufferSize);
  assert.ok((cfg.maxBufferLength ?? Infinity) < ANDROID_WEBVIEW_HLS_BUFFER_PROFILE.maxBufferLength);
  assert.ok((cfg.maxBufferSize ?? Infinity) < ANDROID_WEBVIEW_HLS_BUFFER_PROFILE.maxBufferSize);

  const levels = [
    { index: 3, height: 1080 },
    { index: 2, height: 720 },
    { index: 1, height: 480 },
    { index: 0, height: 360 },
  ];
  assert.equal(resolveAutoLevelCapping(levels, lowRamAndroid), 2);
  // Falls back to lowest available level when every level is > 720p
  assert.equal(resolveAutoLevelCapping([{ index: 1, height: 1080 }, { index: 0, height: 900 }], lowRamAndroid), 0);

  // 8 GB flagship Android stays on Android WebView profile and keeps auto ABR uncapped (-1)
  const flagshipAndroid = {
    innerWidth: 412,
    navigator: {
      userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro; wv) AppleWebKit/537.36",
      deviceMemory: 8,
    },
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "android",
    },
  };
  assert.equal(isLowMemoryDevice(flagshipAndroid), false);
  assert.equal(resolveAutoMaxQualityHeight(flagshipAndroid), null);
  assert.equal(resolveAutoLevelCapping(levels, flagshipAndroid), -1);
  const flagshipCfg = buildHlsConfig({ win: flagshipAndroid, startRelayed: false });
  assert.equal(flagshipCfg.maxBufferLength, ANDROID_WEBVIEW_HLS_BUFFER_PROFILE.maxBufferLength);
  assert.equal(flagshipCfg.startFragPrefetch, true);
});

test("NativePlayer HLS attachment effect does not tear down on speed, quality, or resume preference changes", () => {
  const source = readFileSync(new URL("../../src/components/NativePlayer.tsx", import.meta.url), "utf8");

  // Locate the HLS attachment effect that owns hls.destroy() and video.load()
  const attachStart = source.indexOf("/* Attach HLS / progressive stream to <video>");
  assert.ok(attachStart >= 0, "found HLS attachment effect comment");
  const nextEffect = source.indexOf("/* Apply live playback speed preference updates", attachStart);
  assert.ok(nextEffect > attachStart, "found live speed preference effect after HLS attachment");

  const attachBlock = source.slice(attachStart, nextEffect);
  assert.ok(attachBlock.includes("hls?.destroy()"), "attachment block owns hls.destroy()");
  assert.ok(attachBlock.includes("video.load()"), "attachment block owns video.load()");
  assert.ok(attachBlock.includes("buildHlsConfig("), "attachment block uses buildHlsConfig");

  // Extract the dependency array at the end of the HLS attachment effect
  const depsMatch = attachBlock.match(/\}\s*,\s*\[([\s\S]*?)\]\s*\);/);
  assert.ok(depsMatch, "found dependency array for HLS attachment effect");
  const deps = depsMatch[1];
  assert.ok(!deps.includes("playbackPrefs.defaultSpeed"), "defaultSpeed must not trigger HLS teardown");
  assert.ok(!deps.includes("playbackPrefs.preferredQuality"), "preferredQuality must not trigger HLS teardown");
  assert.ok(!deps.includes("playbackPrefs.resumePosition"), "resumePosition must not trigger HLS teardown");

  // Verify live preference update effects do not call hls.destroy() or video.load()
  const liveEnd = source.indexOf("/* Mid-playback stall watchdog", nextEffect);
  assert.ok(liveEnd > nextEffect, "found end of live preference effects");
  const liveBlock = source.slice(nextEffect, liveEnd);
  assert.ok(liveBlock.includes("[playbackPrefs.defaultSpeed]"), "live speed effect tracks defaultSpeed");
  assert.ok(liveBlock.includes("playbackPrefs.preferredQuality"), "live quality effect tracks preferredQuality");
  assert.ok(!liveBlock.includes("hls.destroy"), "live preference updates never destroy HLS");
  assert.ok(!liveBlock.includes("video.load"), "live preference updates never reload video");
});

test("desktop remote web relay uses leaner HLS buffer caps while direct desktop and Android local proxy stay unaffected", () => {
  const desktopWin = {
    innerWidth: 1440,
    navigator: { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0" },
    matchMedia: () => ({ matches: false }),
  };

  // Direct desktop keeps full 35s / 75s buffers
  const directCfg = buildHlsConfig({ win: desktopWin, startRelayed: false });
  assert.equal(directCfg.maxBufferLength, DESKTOP_HLS_BUFFER_PROFILE.maxBufferLength);
  assert.equal(directCfg.maxMaxBufferLength, DESKTOP_HLS_BUFFER_PROFILE.maxMaxBufferLength);
  assert.equal(directCfg.backBufferLength, DESKTOP_HLS_BUFFER_PROFILE.backBufferLength);
  assert.equal(directCfg.maxBufferSize, DESKTOP_HLS_BUFFER_PROFILE.maxBufferSize);

  // Remote web relay clamps desktop buffers to REMOTE_RELAY_HLS_BUFFER_CAPS (20s / 30s / 12s / 25MB)
  assert.equal(isRemoteWebRelay({ throughRelay: true, win: desktopWin }), true);
  const relayedCfg = buildHlsConfig({ win: desktopWin, startRelayed: true });
  assert.equal(relayedCfg.maxBufferLength, REMOTE_RELAY_HLS_BUFFER_CAPS.maxBufferLength);
  assert.equal(relayedCfg.maxMaxBufferLength, REMOTE_RELAY_HLS_BUFFER_CAPS.maxMaxBufferLength);
  assert.equal(relayedCfg.backBufferLength, REMOTE_RELAY_HLS_BUFFER_CAPS.backBufferLength);
  assert.equal(relayedCfg.maxBufferSize, REMOTE_RELAY_HLS_BUFFER_CAPS.maxBufferSize);
  assert.ok((relayedCfg.maxBufferLength ?? Infinity) <= 20);
  assert.ok((relayedCfg.maxBufferLength ?? Infinity) < DESKTOP_HLS_BUFFER_PROFILE.maxBufferLength);

  // Capacitor Android with active 127.0.0.1 LocalMediaProxyServer is NOT a remote web relay
  const androidLocalProxyWin = {
    innerWidth: 412,
    navigator: { userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36" },
    Capacitor: { isNativePlatform: () => true, getPlatform: () => "android" },
    location: { origin: "https://localhost", hostname: "localhost", protocol: "https:" },
    __ZENKAI_LOCAL_PROXY__: {
      baseUrl: "http://127.0.0.1:43210",
      token: "0123456789abcdef0123456789abcdef",
    },
  };
  assert.equal(isRemoteWebRelay({ throughRelay: true, win: androidLocalProxyWin }), false);
  const androidCfg = buildHlsConfig({ win: androidLocalProxyWin, startRelayed: true });
  assert.equal(androidCfg.maxBufferLength, ANDROID_WEBVIEW_HLS_BUFFER_PROFILE.maxBufferLength);
});

test("direct-first playback preference and remote-relay pre-warm / OPFS pre-cache gating", () => {
  const webWin = {
    innerWidth: 1440,
    navigator: { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0" },
    location: { origin: "https://zenkai.devs.surf", hostname: "zenkai.devs.surf", protocol: "https:" },
  };
  const androidLocalProxyWin = {
    innerWidth: 412,
    navigator: { userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36" },
    Capacitor: { isNativePlatform: () => true, getPlatform: () => "android" },
    location: { origin: "https://localhost", hostname: "localhost", protocol: "https:" },
    __ZENKAI_LOCAL_PROXY__: {
      baseUrl: "http://127.0.0.1:43210",
      token: "0123456789abcdef0123456789abcdef",
    },
  };

  const directUrl = "https://direct-first-ok.example.test/stream/master.m3u8";
  const blockedUrl = "https://cors-blocked-origin.example.test/stream/master.m3u8";
  markHostNeedsRelay(blockedUrl);

  // Direct-first on web: androidShield=false does not force relay unless hostNeedsRelay
  assert.equal(shouldPreferPlaybackRelay({ androidShield: false, playlist: directUrl }), false);
  assert.equal(shouldPreferPlaybackRelay({ androidShield: false, playlist: blockedUrl }), true);
  assert.equal(shouldPreferPlaybackRelay({ androidShield: true, playlist: directUrl }), true);

  // Remote-relay pre-warm & OPFS pre-cache gating:
  // Direct web playback -> allowed
  assert.equal(
    shouldSkipRemoteRelayPrewarm({ url: directUrl, preferRelay: false, win: webWin }),
    false
  );
  // Web playback where host needs relay -> skipped
  assert.equal(
    shouldSkipRemoteRelayPrewarm({ url: blockedUrl, preferRelay: false, win: webWin }),
    true
  );
  // Web playback with preferRelay=true -> skipped
  assert.equal(
    shouldSkipRemoteRelayPrewarm({ url: directUrl, preferRelay: true, win: webWin }),
    true
  );
  // Capacitor Android with local 127.0.0.1 proxy -> allowed (zero cloud egress)
  assert.equal(
    shouldSkipRemoteRelayPrewarm({ url: blockedUrl, preferRelay: true, win: androidLocalProxyWin }),
    false
  );
  // Local/blob URLs -> allowed
  assert.equal(
    shouldSkipRemoteRelayPrewarm({ url: "blob:https://zenkai.devs.surf/abc", preferRelay: true, win: webWin }),
    false
  );

  // Source wiring verification in WatchAnime.tsx & NativePlayer.tsx
  const watchSource = readFileSync(new URL("../../src/pages/WatchAnime.tsx", import.meta.url), "utf8");
  const playerSource = readFileSync(new URL("../../src/components/NativePlayer.tsx", import.meta.url), "utf8");
  assert.ok(
    watchSource.includes("preferRelay={androidShield}") &&
      !watchSource.includes('preferRelay={androidShield || native.stream.method === "api"}'),
    "WatchAnime passes direct-first preferRelay={androidShield} without method === 'api'"
  );
  assert.ok(
    !watchSource.includes('androidShield || native.stream.method === "api" || hostNeedsRelay'),
    "WatchAnime shadow probes do not force relay for method === 'api'"
  );
  assert.ok(
    watchSource.includes("shouldSkipRemoteRelayPrewarm("),
    "WatchAnime gates OPFS next-episode pre-cache with shouldSkipRemoteRelayPrewarm"
  );
  assert.ok(
    playerSource.includes("shouldSkipRemoteRelayPrewarm(") &&
      playerSource.includes("REMOTE_RELAY_HLS_BUFFER_CAPS"),
    "NativePlayer gates standby pre-warm and applies REMOTE_RELAY_HLS_BUFFER_CAPS on relay fallback"
  );
});
