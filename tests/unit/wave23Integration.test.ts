import test from "node:test";
import assert from "node:assert/strict";
import { startAmbientSampler } from "../../src/lib/ambientSampler.js";
import type { AdaptiveSubtitleVisionResult } from "../../src/lib/adaptiveSubtitleVision.js";
import { detectDeviceGraphicsTier, type GraphicsTierContext } from "../../src/lib/graphicsTier.js";
import {
  buildHlsConfig,
  LOW_MEMORY_HLS_BUFFER_PROFILE,
  resolveAutoLevelCapping,
  resolveAutoMaxQualityHeight,
} from "../../src/lib/hlsConfig.js";
import { hasPreCachedEpisodeSegments } from "../../src/lib/directRecovery.js";
import {
  buildFrameCacheKey,
  clearTranslateFrameCache,
  hashFrameSignature,
  translateVideoFrame,
} from "../../src/lib/translateFrameLens.js";
import { applyTvDocumentAttribute, isTelevision } from "../../src/lib/tvNavigation.js";

test("ambientSampler runs Adaptive Subtitle Vision on shared 16x9 buffer with zero extra GPU readbacks", () => {
  const brightFrame = new Uint8ClampedArray(16 * 9 * 4);
  for (let i = 0; i < brightFrame.length; i += 4) {
    brightFrame[i] = 245;
    brightFrame[i + 1] = 245;
    brightFrame[i + 2] = 245;
    brightFrame[i + 3] = 255;
  }

  let readbacks = 0;
  let tickFn: (() => void) | null = null;
  let now = 1_000;
  const visions: AdaptiveSubtitleVisionResult[] = [];

  const stop = startAmbientSampler({
    video: { paused: false, readyState: 4, videoWidth: 1280 },
    getGlowElement: () => null,
    adaptiveSubtitles: true,
    reducedMotion: true,
    onSubtitleVision: (res) => visions.push(res),
    nowFn: () => now,
    createContext: () => ({
      drawImage: () => {},
      getImageData: () => {
        readbacks += 1;
        return { data: brightFrame };
      },
    }),
    setIntervalFn: (cb) => {
      tickFn = cb;
      return 1;
    },
    clearIntervalFn: () => {},
  });

  assert.ok(tickFn);
  (tickFn as () => void)();
  assert.equal(readbacks, 1);
  assert.equal(visions.length, 1);
  assert.equal(visions[0].contrastMode, "bright-scene");
  assert.equal(visions[0].oledOffsetX, 0);
  assert.equal(visions[0].oledOffsetY, 0);

  now += 400;
  (tickFn as () => void)();
  assert.equal(readbacks, 2);
  assert.equal(visions.length, 2);
  stop();
});

test("graphicsTier coordinates with deviceGovernor thermal/battery pressure levels", () => {
  const baseDesktop: GraphicsTierContext = {
    device: { cores: 8, memoryGb: 16, memoryGbKnown: true, isMobile: false, isNativeAndroid: false },
    accessibility: {
      reducedTransparency: false,
      contrastMore: false,
      forcedColors: false,
      reducedMotion: false,
    },
    supportsRefraction: true,
  };

  assert.equal(detectDeviceGraphicsTier(baseDesktop), "full");
  assert.equal(detectDeviceGraphicsTier({ ...baseDesktop, governorLevel: "strict" }), "balanced");
  assert.equal(detectDeviceGraphicsTier({ ...baseDesktop, governorLevel: "critical" }), "lite");
});

test("hlsConfig coordinates buffer profiles and ABR capping with deviceGovernor", () => {
  const desktopWin = {
    innerWidth: 1440,
    navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/120.0", maxTouchPoints: 0, deviceMemory: 8 },
  };

  const strictCfg = buildHlsConfig({ win: desktopWin, startRelayed: false, governorLevel: "strict" });
  assert.equal(strictCfg.maxBufferLength, LOW_MEMORY_HLS_BUFFER_PROFILE.maxBufferLength);
  assert.equal(strictCfg.maxBufferSize, LOW_MEMORY_HLS_BUFFER_PROFILE.maxBufferSize);

  assert.equal(resolveAutoMaxQualityHeight(desktopWin, null), null);
  assert.equal(resolveAutoMaxQualityHeight(desktopWin, 480), 480);

  const levelsDesc = [
    { index: 2, height: 1080 },
    { index: 1, height: 720 },
    { index: 0, height: 480 },
  ];
  assert.equal(resolveAutoLevelCapping(levelsDesc, desktopWin, 480), 0);
  assert.equal(resolveAutoLevelCapping(levelsDesc, desktopWin, 720), 1);
});

test("directRecovery hasPreCachedEpisodeSegments degrades safely when empty or uncached", async () => {
  assert.equal(await hasPreCachedEpisodeSegments(""), false);
  assert.equal(await hasPreCachedEpisodeSegments("nonexistent:ep999:sub"), false);
});

test("translateFrameLens hashes, caches locally, and handles edge response cleanly", async () => {
  clearTranslateFrameCache();
  const sig = hashFrameSignature("640x360:sample");
  assert.equal(sig.length, 8);
  const key = buildFrameCacheKey({
    episodeKey: "show-1:ep2",
    timestampSec: 42.4,
    targetLang: "en",
    frameSignature: sig,
  });
  assert.ok(key.startsWith("lens:show-1:ep2:42:en:"));

  let fetchCalls = 0;
  const mockFetch = (async () => {
    fetchCalls += 1;
    return new Response(
      JSON.stringify({
        cached: false,
        source: "edge-cache",
        overlays: [
          {
            id: "ov-1",
            originalText: "立入禁止",
            translatedText: "Keep Out",
            box: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
            confidence: 0.96,
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as unknown as typeof fetch;

  const first = await translateVideoFrame({
    dataUrl: "data:image/jpeg;base64,abc",
    cacheKey: sig,
    episodeKey: "show-1:ep2",
    timestampSec: 42,
    fetchFn: mockFetch,
  });
  assert.equal(fetchCalls, 1);
  assert.equal(first.overlays.length, 1);
  assert.equal(first.overlays[0].translatedText, "Keep Out");

  const second = await translateVideoFrame({
    dataUrl: "data:image/jpeg;base64,abc",
    cacheKey: sig,
    episodeKey: "show-1:ep2",
    timestampSec: 42,
    fetchFn: mockFetch,
  });
  assert.equal(fetchCalls, 1);
  assert.equal(second.cached, true);
  assert.equal(second.source, "local-cache");
});

test("tvNavigation detects Android TV / Leanback and toggles document data-tv attribute", () => {
  assert.equal(isTelevision({ navigator: { userAgent: "Mozilla/5.0 (Linux; Android 11; SHIELD Android TV)" } }), true);
  assert.equal(isTelevision({ __ZENKAI_IS_TV__: true }), true);
  assert.equal(isTelevision({ navigator: { userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8)" } }), false);

  const attrs = new Map<string, string>();
  const fakeDoc = {
    documentElement: {
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      removeAttribute: (k: string) => attrs.delete(k),
    },
  } as unknown as Document;

  assert.equal(applyTvDocumentAttribute({ __ZENKAI_IS_TV__: true }, fakeDoc), true);
  assert.equal(attrs.get("data-tv"), "true");
  assert.equal(applyTvDocumentAttribute({ __ZENKAI_IS_TV__: false }, fakeDoc), false);
  assert.equal(attrs.has("data-tv"), false);
});
