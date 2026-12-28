import assert from "node:assert/strict";
import test from "node:test";
import {
  attemptChunkReloadRecovery,
  isChunkLoadError,
  retryDynamicImport,
  withCacheBustQuery,
} from "../../src/lib/lazyWithRetry.js";
import { createStallWatchdog, nudgeNativeHlsVideo } from "../../src/lib/stallWatchdog.js";
import { resolveNativeVideoSource } from "../../src/components/NativePlayer.js";
import { findOfflineEpisodeCopy } from "../../src/lib/directRecovery.js";
import { useDownloadStore } from "../../src/lib/downloadStore.js";
import { buildRetryImageSrc } from "../../src/components/Img.js";
import { createTimeoutAbortController } from "../../src/lib/browserCompat.js";
import { claimSpeculativeWarmSlot } from "../../src/lib/routePreload.js";
import { computeLensMapDimensions, fillLensMapPixels } from "../../src/lib/lensMapMath.js";
import {
  detectDeviceGraphicsTier,
  evaluateLongTaskWindow,
  type GraphicsTierContext,
} from "../../src/lib/graphicsTier.js";
import {
  __resetSourceEdgeStateForTests,
  onRequest as edgeSourceOnRequest,
} from "../../functions/api/source.js";

// ── Item 1: Stale Lazy-Chunk Auto-Recovery ─────────────────────────────────

test("Wave 2A #1: isChunkLoadError matches dynamic import / MIME errors and ignores regular errors", () => {
  assert.equal(isChunkLoadError(new TypeError("Failed to fetch dynamically imported module: https://app/assets/Watch-abc.js")), true);
  assert.equal(isChunkLoadError(new Error("Importing a module script failed.")), true);
  assert.equal(isChunkLoadError(new Error("Expected a JavaScript module script but the server responded with a MIME type of text/html")), true);
  assert.equal(isChunkLoadError(new Error("ChunkLoadError: Loading chunk 12 failed.")), true);
  assert.equal(isChunkLoadError(new Error("Cannot read properties of undefined (reading 'id')")), false);
});

test("Wave 2A #1: withCacheBustQuery appends version param cleanly", () => {
  assert.equal(withCacheBustQuery("/assets/Watch.js", 12345), "/assets/Watch.js?v=12345");
  assert.equal(withCacheBustQuery("/assets/Watch.js?foo=1", 99), "/assets/Watch.js?foo=1&v=99");
});

test("Wave 2A #1: retryDynamicImport retries chunk errors up to 2 times and succeeds", async () => {
  let attempts = 0;
  const mod = await retryDynamicImport(
    async () => {
      attempts += 1;
      if (attempts < 3) {
        throw new TypeError("Failed to fetch dynamically imported module: /assets/Foo.js");
      }
      return { default: "ok" };
    },
    { retries: 2, baseDelayMs: 5 }
  );
  assert.equal(attempts, 3);
  assert.equal(mod.default, "ok");
});

test("Wave 2A #1: retryDynamicImport does not retry non-chunk errors", async () => {
  let attempts = 0;
  await assert.rejects(
    retryDynamicImport(
      async () => {
        attempts += 1;
        throw new Error("Syntax bug in component");
      },
      { retries: 2, baseDelayMs: 5 }
    ),
    /Syntax bug in component/
  );
  assert.equal(attempts, 1);
});

test("Wave 2A #1: attemptChunkReloadRecovery guards against reload loops via sessionStorage", () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
  };
  let reloadCalls = 0;
  const mockLocation = {
    href: "https://zenkai.test/#/watch/can-1/2?lang=sub",
    pathname: "/",
    hash: "#/watch/can-1/2?lang=sub",
    reload: () => {
      reloadCalls += 1;
    },
  };
  const first = attemptChunkReloadRecovery({
    sessionStorage: storage,
    location: mockLocation,
    getVideoTime: () => 142.8,
  });
  assert.equal(first, true);
  assert.ok(mockLocation.hash.includes("t=142"), `expected t=142 in ${mockLocation.hash}`);
  assert.equal(reloadCalls, 1);

  // Second attempt within the same session must NOT loop
  const second = attemptChunkReloadRecovery({
    sessionStorage: storage,
    location: mockLocation,
    getVideoTime: () => 142.8,
  });
  assert.equal(second, false);
  assert.equal(reloadCalls, 1);
});

// ── Item 3 & 4: Progressive MP4 Relay + Native HLS Stall Recovery ──────────

test("Wave 2A #3: resolveNativeVideoSource never attaches ?pl=1 to progressive MP4 streams", () => {
  const mp4 = resolveNativeVideoSource("https://cdn.example.com/video/ep1.mp4", true);
  assert.ok(mp4.startsWith("/api/media?u="), `expected /api/media?u=..., got ${mp4}`);
  assert.equal(mp4.includes("pl=1"), false);

  const hls = resolveNativeVideoSource("https://cdn.example.com/hls/master.m3u8", true);
  assert.ok(hls.startsWith("/api/media?pl=1&u="), `expected /api/media?pl=1&u=..., got ${hls}`);
});

test("Wave 2A #4: nudgeNativeHlsVideo micro-seeks on attempt 1 and reloads src on attempt 2", () => {
  let loadCount = 0;
  let playCount = 0;
  const video = {
    src: "https://cdn.example.com/master.m3u8",
    currentTime: 42,
    duration: 1200,
    paused: false,
    crossOrigin: "anonymous" as string | null,
    load: () => {
      loadCount += 1;
    },
    play: () => {
      playCount += 1;
      return Promise.resolve();
    },
  };

  const first = nudgeNativeHlsVideo(video, { attempt: 1 });
  assert.equal(first.action, "micro-seek");
  assert.ok(Math.abs(video.currentTime - 42.05) < 0.001);
  assert.equal(loadCount, 0);
  assert.equal(playCount, 1);

  const second = nudgeNativeHlsVideo(video, { attempt: 2 });
  assert.equal(second.action, "reload");
  assert.equal(loadCount, 1);
  assert.equal(video.crossOrigin, null);
});

test("Wave 2A #4: stallWatchdog native HLS mode fires fast 1.2s + 4.5s nudges and 11s fatal even across onMediaReady", () => {
  const timers = new Map<number, { fn: () => void; at: number }>();
  let nextId = 1;
  let now = 0;
  const nudges: number[] = [];
  let fatalCount = 0;
  const video = {
    src: "https://cdn.example.com/master.m3u8",
    currentTime: 30,
    duration: 1200,
    paused: false,
    crossOrigin: "anonymous" as string | null,
    load: () => undefined,
    play: () => Promise.resolve(),
  };

  const watchdog = createStallWatchdog({
    video,
    hasPlayedFrame: () => true,
    isNativeHls: () => true,
    onNativeNudge: (_res, attempt) => {
      nudges.push(attempt);
    },
    onEscalate: () => {
      fatalCount += 1;
    },
    scheduler: {
      setTimeout: (fn: () => void, ms: number) => {
        const id = nextId++;
        timers.set(id, { fn, at: now + ms });
        return id;
      },
      clearTimeout: (id: number) => {
        timers.delete(id);
      },
    },
  });

  const advanceTo = (target: number) => {
    while (true) {
      let earliestId: number | null = null;
      let earliestAt = Infinity;
      for (const [id, entry] of timers) {
        if (entry.at <= target && entry.at < earliestAt) {
          earliestAt = entry.at;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = timers.get(earliestId)!;
      timers.delete(earliestId);
      now = entry.at;
      entry.fn();
    }
    now = target;
  };

  watchdog.arm();
  advanceTo(1_200);
  assert.deepEqual(nudges, [1]);
  // Internal nudge triggers play/canplay — must NOT reset the 11s hard fatal timer!
  watchdog.onMediaReady();
  advanceTo(4_500);
  assert.deepEqual(nudges, [1, 2]);
  advanceTo(11_000);
  assert.equal(fatalCount, 1);
  watchdog.clear();
});

// ── Item 5: Direct Stream Exhaustion Offline Recovery ──────────────────────

test("Wave 2A #5: findOfflineEpisodeCopy returns matching ready download from downloadStore", async () => {
  const prevReady = useDownloadStore.getState().ready;
  useDownloadStore.setState({
    ready: {
      title: "Frieren: Beyond Journey's End",
      ep: 3,
      lang: "sub",
      routePath: "/watch/frieren-1/3?lang=sub",
      bytes: 50_000_000,
      container: "mp4",
      height: 1080,
      files: [
        {
          name: "frieren-ep3.mp4",
          blob: new Blob(["ok"]),
          url: "blob:https://zenkai.test/ep3",
          primary: true,
        },
      ],
    },
  });
  try {
    const match = await findOfflineEpisodeCopy({
      showId: "frieren-1",
      title: "Frieren",
      ep: 3,
      lang: "sub",
    });
    assert.ok(match);
    assert.equal(match.url, "blob:https://zenkai.test/ep3");
    assert.equal(match.revokeOnCleanup, false);

    const miss = await findOfflineEpisodeCopy({
      showId: "other-show",
      title: "Naruto",
      ep: 99,
      lang: "sub",
    });
    assert.equal(miss, null);
  } finally {
    useDownloadStore.setState({ ready: prevReady });
  }
});

// ── Item 7: Img Silent Retry Helper ────────────────────────────────────────

test("Wave 2A #7: buildRetryImageSrc appends cache-busting _img_retry param safely", () => {
  assert.equal(buildRetryImageSrc("https://cdn.test/poster.jpg", 1), "https://cdn.test/poster.jpg?_img_retry=1");
  assert.equal(buildRetryImageSrc("https://cdn.test/poster.jpg?w=300", 1), "https://cdn.test/poster.jpg?w=300&_img_retry=1");
  assert.equal(buildRetryImageSrc("data:image/png;base64,AAA", 1), "data:image/png;base64,AAA");
  assert.equal(buildRetryImageSrc("blob:https://zenkai.test/123", 1), "blob:https://zenkai.test/123");
});

// ── Item 8: Cloudflare Edge /api/source Cache & In-Flight Coalescing ───────

test("Wave 2A #8: Cloudflare Edge /api/source coalesces concurrent races and caches verified ok:true responses", async () => {
  __resetSourceEdgeStateForTests();
  const cacheStore = new Map<string, Response>();
  const waitUntilTasks: Promise<unknown>[] = [];
  const prevCaches = (globalThis as unknown as { caches?: unknown }).caches;
  const prevFetch = globalThis.fetch;

  let upstreamHits = 0;
  (globalThis as unknown as { caches: unknown }).caches = {
    default: {
      match: async (key: string) => {
        const hit = cacheStore.get(key);
        return hit ? hit.clone() : undefined;
      },
      put: async (key: string, res: Response) => {
        cacheStore.set(key, res.clone());
      },
    },
  };

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const urlStr = String(input);
    if (urlStr.includes("kuroko.cc/index.php")) {
      upstreamHits += 1;
      await new Promise((r) => setTimeout(r, 25));
      return new Response(
        JSON.stringify({
          servers: [
            {
              name: "Kuroko Sub",
              type: "sub",
              url: "https://cdn.kuroko.test/ep1/master.m3u8",
              isM3U8: true,
              subs: [],
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (urlStr.includes("cdn.kuroko.test/ep1/master.m3u8")) {
      return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1200000\n720p.m3u8\n", {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;

  try {
    const makeCtx = (origin = "https://zenkai.test") => ({
      request: new Request("https://zenkai.test/api/source?mode=race&ani=21&ep=1&lang=sub&pref=kuroko", {
        headers: { origin },
      }),
      env: {},
      waitUntil: (p: Promise<unknown>) => {
        waitUntilTasks.push(p);
      },
    });

    // Two concurrent callers should coalesce into a single upstream race
    const [r1, r2] = await Promise.all([
      edgeSourceOnRequest(makeCtx("https://zenkai.test")),
      edgeSourceOnRequest(makeCtx("https://localhost")),
    ]);
    await Promise.all(waitUntilTasks);

    const b1 = (await r1.json()) as { ok: boolean; playlist?: string };
    const b2 = (await r2.json()) as { ok: boolean; playlist?: string };
    assert.equal(b1.ok, true);
    assert.equal(b2.ok, true);
    assert.equal(b1.playlist, "https://cdn.kuroko.test/ep1/master.m3u8");
    assert.equal(upstreamHits, 1, `expected 1 coalesced upstream hit, got ${upstreamHits}`);
    assert.match(r1.headers.get("cache-control") ?? "", /s-maxage=240/);
    assert.equal(r2.headers.get("access-control-allow-origin"), "https://localhost");

    // Third caller should hit Cloudflare Edge Cache with zero upstream calls
    const r3 = await edgeSourceOnRequest(makeCtx("capacitor://localhost"));
    const b3 = (await r3.json()) as { ok: boolean; playlist?: string };
    assert.equal(b3.ok, true);
    assert.equal(r3.headers.get("x-zenkai-cache"), "HIT");
    assert.equal(r3.headers.get("access-control-allow-origin"), "capacitor://localhost");
    assert.equal(upstreamHits, 1, "edge cache hit must not call upstream");
  } finally {
    globalThis.fetch = prevFetch;
    (globalThis as unknown as { caches: unknown }).caches = prevCaches;
    __resetSourceEdgeStateForTests();
  }
});

// ── Item 9: Cancelable Timeout AbortController ─────────────────────────────

test("Wave 2A #9: createTimeoutAbortController links parent abort and aborts on timeout", async () => {
  const parent = new AbortController();
  const linked = createTimeoutAbortController(5_000, parent.signal);
  assert.equal(linked.signal?.aborted, false);
  parent.abort();
  assert.equal(linked.signal?.aborted, true);
  linked.cleanup();

  const timed = createTimeoutAbortController(15);
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(timed.signal?.aborted, true);
  timed.cleanup();
});

// ── Item 10: Speculative Route Pre-Warming Slot Guard ──────────────────────

test("Wave 2A #10: claimSpeculativeWarmSlot enforces cooldown per key", () => {
  const key = `test-warm-${Date.now()}`;
  assert.equal(claimSpeculativeWarmSlot(key), true, "first claim should succeed");
  assert.equal(claimSpeculativeWarmSlot(key), false, "duplicate claim during cooldown should be skipped");
});

// ── Item 11: Off-Main-Thread Lens Map Math ─────────────────────────────────

test("Wave 2A #11: lensMapMath buckets dimensions and produces neutral interior + curved bezel", () => {
  const dims = computeLensMapDimensions(301, 103, 24, 192, 128);
  assert.equal(dims.w % 8, 0);
  assert.equal(dims.h % 8, 0);
  assert.ok(dims.cw <= 192 && dims.ch <= 128);

  const pixels = new Uint8ClampedArray(dims.cw * dims.ch * 4);
  fillLensMapPixels(pixels, dims);

  // Center pixel should be neutral (128, 128, 128, 255)
  const cx = Math.floor(dims.cw / 2);
  const cy = Math.floor(dims.ch / 2);
  const ci = (cy * dims.cw + cx) * 4;
  assert.equal(pixels[ci], 128);
  assert.equal(pixels[ci + 1], 128);
  assert.equal(pixels[ci + 2], 128);
  assert.equal(pixels[ci + 3], 255);
});

// ── Item 12: Multi-Signal Graphics Tier & Long-Task Governor ───────────────

const NO_A11Y = {
  reducedTransparency: false,
  contrastMore: false,
  forcedColors: false,
  reducedMotion: false,
};

test("Wave 2A #12: modern iPhone with undefined deviceMemory classifies as balanced, not lite", () => {
  const iphoneCtx: GraphicsTierContext = {
    device: {
      cores: 6,
      memoryGb: 4,
      memoryGbKnown: false,
      isMobile: true,
      isNativeAndroid: false,
    },
    accessibility: NO_A11Y,
    supportsRefraction: false,
    isAndroidWebView: false,
    gpu: { hasWebGl2: true, maxTextureSize: 16384, softwareRenderer: false },
    devicePixelRatio: 3,
  };
  assert.equal(detectDeviceGraphicsTier(iphoneCtx), "balanced");
});

test("Wave 2A #12: software GPU renderer on unknown-RAM mobile and runtime long-task downshift step tiers down safely", () => {
  const swMobile: GraphicsTierContext = {
    device: { cores: 6, memoryGb: 4, memoryGbKnown: false, isMobile: true },
    accessibility: NO_A11Y,
    supportsRefraction: false,
    gpu: { hasWebGl2: true, maxTextureSize: 4096, softwareRenderer: true, renderer: "Google SwiftShader" },
    devicePixelRatio: 3,
  };
  assert.equal(detectDeviceGraphicsTier(swMobile), "lite");

  const jankyDesktop: GraphicsTierContext = {
    device: { cores: 8, memoryGb: 16, memoryGbKnown: true, isMobile: false },
    accessibility: NO_A11Y,
    supportsRefraction: true,
    runtimeDownshift: true,
  };
  assert.equal(detectDeviceGraphicsTier(jankyDesktop), "balanced");

  assert.equal(evaluateLongTaskWindow([100, 250, 400, 800], 800, 1_000, 4), true);
  assert.equal(evaluateLongTaskWindow([100, 1500, 3000, 4500], 4500, 1_000, 4), false);
});
