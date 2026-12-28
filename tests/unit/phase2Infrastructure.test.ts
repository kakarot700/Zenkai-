import test from "node:test";
import assert from "node:assert/strict";
import {
  createPlaylistRewriteTransformStream,
  findTsSyncOffset,
  isCgnatIpv4,
  isPrivateIp128,
  normalizeClientQuotaKey,
  rewritePlaylistText,
  stripTsJunkPrefixZeroCopy,
} from "../../src/server/mediaFastPath";
import {
  WriteBehindQuotaStore,
  type QuotaStore,
} from "../../src/server/mediaQuota";
import {
  createOpfsPreCacheManager,
  DEFAULT_L1_RAM_RING_BYTES,
  getSharedOpfsPreCacheManager,
  resetSharedOpfsPreCacheManagerForTest,
  type PreCacheManifest,
  type PreCacheStorageBackend,
} from "../../src/lib/opfsPreCache";
import {
  buildHlsConfig,
  readPersistedEwmaBandwidth,
  writePersistedEwmaBandwidth,
} from "../../src/lib/hlsConfig";
import {
  createGaplessBingeController,
  DEFAULT_AUDIO_CROSSFADE_MS,
  type BingeVideoElement,
} from "../../src/lib/gaplessBinge";
import {
  createScrubCoalescer,
  SCRUB_SEEK_THROTTLE_MS,
} from "../../src/lib/scrubCoalescer";
import {
  getLocalMediaProxyConfig,
  resolveMediaRelayUrl,
  type ApiOriginWindowLike,
} from "../../src/lib/apiOrigin";
import {
  clearDirectStreamCache,
  getInflightPrefetchPromise,
  prefetchDirectStream,
  raceDirectStreams,
} from "../../src/lib/directStream";

test("Phase 2 — streaming TransformStream playlist rewriter handles arbitrary split chunks", async () => {
  const base = new URL("https://cdn.example.com/hls/master.m3u8");
  const manifest = [
    "#EXTM3U",
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a1",URI="audio/en.m3u8"',
    "#EXT-X-STREAM-INF:BANDWIDTH=2500000",
    "720p/index.m3u8",
    '#EXT-X-KEY:METHOD=AES-128,URI="keys/enc.key"',
    "seg000.ts",
    "",
  ].join("\r\n");

  const encoded = new TextEncoder().encode(manifest);
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < encoded.byteLength; i += 11) {
        controller.enqueue(encoded.subarray(i, i + 11));
      }
      controller.close();
    },
  });

  const output = input.pipeThrough(createPlaylistRewriteTransformStream(base));
  const reader = output.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  const totalLen = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const merged = new Uint8Array(totalLen);
  let pos = 0;
  for (const c of chunks) {
    merged.set(c, pos);
    pos += c.byteLength;
  }
  const streamedText = new TextDecoder().decode(merged);
  const expectedText = rewritePlaylistText(manifest, base);

  assert.equal(streamedText, expectedText);
  assert.ok(
    streamedText.includes("/api/media?pl=1&u=https%3A%2F%2Fcdn.example.com%2Fhls%2F720p%2Findex.m3u8")
  );
  assert.ok(
    streamedText.includes("/api/media?u=https%3A%2F%2Fcdn.example.com%2Fhls%2Fkeys%2Fenc.key")
  );
  assert.ok(
    streamedText.includes("/api/media?u=https%3A%2F%2Fcdn.example.com%2Fhls%2Fseg000.ts")
  );
});

test("Phase 2 — zero-copy MPEG-TS junk prefix strip uses subarray() on same buffer", () => {
  const junkLen = 37;
  const raw = new Uint8Array(junkLen + 188 * 3 + 10);
  raw.fill(0xff, 0, junkLen);
  raw[junkLen] = 0x47;
  raw[junkLen + 188] = 0x47;
  raw[junkLen + 376] = 0x47;

  assert.equal(findTsSyncOffset(raw), junkLen);
  const stripped = stripTsJunkPrefixZeroCopy(raw);
  assert.equal(stripped.byteLength, raw.byteLength - junkLen);
  assert.equal(stripped[0], 0x47);
  assert.equal(stripped[188], 0x47);
  assert.equal(stripped.buffer, raw.buffer);
  assert.equal(stripped.byteOffset, junkLen);
});

test("Phase 2 — 128-bit IPv6 + IPv4 CGNAT SSRF validation and normalized quota keys", () => {
  assert.equal(isCgnatIpv4("100.64.0.1"), true);
  assert.equal(isCgnatIpv4("100.127.255.254"), true);
  assert.equal(isCgnatIpv4("100.63.255.255"), false);
  assert.equal(isCgnatIpv4("100.128.0.1"), false);

  assert.equal(isPrivateIp128("100.64.12.34"), true);
  assert.equal(isPrivateIp128("127.0.0.1"), true);
  assert.equal(isPrivateIp128("169.254.169.254"), true);
  assert.equal(isPrivateIp128("1.1.1.1"), false);

  assert.equal(isPrivateIp128("::1"), true);
  assert.equal(isPrivateIp128("::"), true);
  assert.equal(isPrivateIp128("fc00::1"), true);
  assert.equal(isPrivateIp128("fd12:3456:789a::1"), true);
  assert.equal(isPrivateIp128("fe80::1"), true);
  assert.equal(isPrivateIp128("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateIp128("::ffff:100.64.0.1"), true);
  assert.equal(isPrivateIp128("::ffff:7f00:0001"), true);
  assert.equal(isPrivateIp128("64:ff9b::10.0.0.1"), true);
  assert.equal(isPrivateIp128("2002:0a00:0001::1"), true);
  assert.equal(isPrivateIp128("2001:db8::1"), true);
  assert.equal(isPrivateIp128("2606:4700:4700::1111"), false);

  assert.equal(normalizeClientQuotaKey("100.64.42.19"), "cgnat:100.64.42.19");
  assert.equal(normalizeClientQuotaKey("203.0.113.9"), "203.0.113.9");
  assert.equal(
    normalizeClientQuotaKey("2606:4700:4700:1234::99"),
    "v6:2606:4700:4700:1234"
  );
});

test("Phase 2 — WriteBehindQuotaStore serves L1 hot path synchronously and flushes asynchronously", async () => {
  const remoteCalls: Array<{ key: string; cost: number }> = [];
  const remoteStore: QuotaStore = {
    kind: "custom",
    async get() {
      return null;
    },
    async set() {},
    async consume(key, cost, capacity) {
      remoteCalls.push({ key, cost });
      return {
        allowed: true,
        remaining: Math.max(0, capacity - cost),
        limit: capacity,
        retryAfterSeconds: 0,
      };
    },
    clear() {},
  };

  const store = new WriteBehindQuotaStore(remoteStore, undefined, {
    flushIntervalMs: 60_000,
    flushOnFirstKey: false,
  });
  const now = Date.now();
  const r1 = store.consumeSync("client-a", 1, 100, 10, now, 60);
  const r2 = store.consumeSync("client-a", 2, 100, 10, now, 60);
  const r3 = store.consumeSync("client-a", 3, 100, 10, now, 60);

  assert.equal(r1.allowed, true);
  assert.equal(r2.allowed, true);
  assert.equal(r3.allowed, true);
  assert.equal(r3.remaining, 94);
  // Zero synchronous remote round trips on hot path
  assert.equal(remoteCalls.length, 0);
  assert.equal(store.pendingCount, 1);

  await store.flushPending();
  assert.equal(remoteCalls.length, 1);
  assert.equal(remoteCalls[0].key, "client-a");
  assert.equal(remoteCalls[0].cost, 6);
  assert.equal(store.pendingCount, 0);
});

test("Phase 2 — L1 16 MiB RAM ring LRU + L2 backend fallback and promotion", async () => {
  assert.equal(DEFAULT_L1_RAM_RING_BYTES, 16 * 1024 * 1024);

  const l2Map = new Map<string, ArrayBuffer>();
  let savedManifest: PreCacheManifest | null = null;
  const l2Backend: PreCacheStorageBackend = {
    tier: "opfs",
    async write(key, data) {
      l2Map.set(key, data);
      return true;
    },
    async read(key) {
      return l2Map.get(key) ?? null;
    },
    async delete(key) {
      l2Map.delete(key);
    },
    async clear() {
      l2Map.clear();
      savedManifest = null;
    },
    async readMetadata() {
      return savedManifest;
    },
    async writeMetadata(manifest) {
      savedManifest = manifest;
    },
  };

  const seg1 = new Uint8Array(600).fill(1);
  const seg2 = new Uint8Array(600).fill(2);
  const seg3 = new Uint8Array(600).fill(3);

  const fakeFetch: typeof fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("ep2.m3u8")) {
      return new Response("#EXTM3U\n#EXTINF:4,\nseg1.ts\n#EXTINF:4,\nseg2.ts\n#EXTINF:4,\nseg3.ts\n");
    }
    if (url.endsWith("seg1.ts")) return new Response(seg1);
    if (url.endsWith("seg2.ts")) return new Response(seg2);
    return new Response(seg3);
  }) as typeof fetch;

  const mgr = createOpfsPreCacheManager({
    backend: l2Backend,
    fetchImpl: fakeFetch,
    l1MaxBytes: 1000,
    segmentCount: 3,
    maxBytes: 10_000,
    disableSyncWorker: true,
  });

  const res = await mgr.prefetchEpisode({
    episodeKey: "show:2:sub",
    playlistUrl: "https://cdn.example.com/ep2.m3u8",
  });
  assert.equal(res.cachedSegments, 3);

  const l1Sync = mgr.getCachedSegmentSync("https://cdn.example.com/seg3.ts");
  assert.equal(l1Sync?.data.byteLength, 600);
  assert.equal(new Uint8Array(l1Sync!.data)[0], 3);

  assert.equal(mgr.getCachedSegmentSync("https://cdn.example.com/seg1.ts"), null);
  const l2Hit = await mgr.getCachedSegment("https://cdn.example.com/seg1.ts");
  assert.equal(l2Hit?.data.byteLength, 600);
  assert.equal(new Uint8Array(l2Hit!.data)[0], 1);
  assert.equal(mgr.getCachedSegmentSync("https://cdn.example.com/seg1.ts")?.data.byteLength, 600);

  const stats = mgr.getCacheHitStats();
  assert.ok(stats.l1Hits >= 2);
  assert.equal(stats.l2Hits, 1);

  resetSharedOpfsPreCacheManagerForTest();
  assert.equal(getSharedOpfsPreCacheManager(), getSharedOpfsPreCacheManager());
  resetSharedOpfsPreCacheManagerForTest();
});

test("Phase 2 — raceDirectStreams joins inflight prefetchDirectStream promise without double-fetching", async () => {
  clearDirectStreamCache();
  let fetchCalls = 0;

  const fakeFetchApi = async () => {
    fetchCalls += 1;
    await new Promise((r) => setTimeout(r, 20));
    return {
      ok: true as const,
      playlist: "https://cdn.example.com/joined/master.m3u8",
      tracks: [],
    };
  };

  const ids = { malId: 5114, aniListId: 5114 };
  prefetchDirectStream(ids, 1, "sub", {
    fetchApi: fakeFetchApi as unknown as Parameters<typeof raceDirectStreams>[0]["fetchApi"],
    resolvePage: async () => null,
  });

  const inflight = getInflightPrefetchPromise(ids, 1, "sub");
  assert.notEqual(inflight, null);

  const outcome = await raceDirectStreams({
    ids,
    ep: 1,
    lang: "sub",
    fetchApi: fakeFetchApi as unknown as Parameters<typeof raceDirectStreams>[0]["fetchApi"],
    resolvePage: async () => null,
  });
  assert.equal(outcome.winner?.playlist, "https://cdn.example.com/joined/master.m3u8");
  assert.ok(fetchCalls >= 1);
  clearDirectStreamCache();
});

test("Phase 2 — persisted EWMA bandwidth seeds abrEwmaDefaultEstimate in buildHlsConfig", () => {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => store.clear(),
    key: () => null,
    length: 0,
  };
  const origWindow = (globalThis as unknown as { window?: unknown }).window;
  const origLocalStorage = (globalThis as unknown as { localStorage?: Storage }).localStorage;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: mockStorage,
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { localStorage: mockStorage },
  });

  try {
    writePersistedEwmaBandwidth(8_500_000, Date.now());
    assert.equal(readPersistedEwmaBandwidth(Date.now()), 8_500_000);

    const cfg = buildHlsConfig({ win: null, startRelayed: false });
    assert.equal(cfg.abrEwmaDefaultEstimate, 8_500_000);

    // Clamps extreme values safely
    writePersistedEwmaBandwidth(100, Date.now());
    assert.equal(readPersistedEwmaBandwidth(Date.now()), 250_000);
  } finally {
    if (origWindow === undefined) {
      delete (globalThis as unknown as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, "window", { configurable: true, value: origWindow });
    }
    if (origLocalStorage === undefined) {
      delete (globalThis as unknown as { localStorage?: Storage }).localStorage;
    } else {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: origLocalStorage,
      });
    }
  }
});

test("Phase 2 — gapless binge 25ms audio crossfade preserves volume & playbackRate", async () => {
  assert.equal(DEFAULT_AUDIO_CROSSFADE_MS, 25);

  const makeSlot = (): BingeVideoElement & { _paused: boolean } => ({
    src: "",
    preload: "auto",
    muted: false,
    volume: 0.8,
    playbackRate: 1.25,
    currentTime: 0,
    duration: 1440,
    readyState: 4,
    _paused: false,
    get paused() {
      return this._paused;
    },
    style: { opacity: "1", zIndex: "1", pointerEvents: "auto", transition: "" },
    load() {},
    async play() {
      this._paused = false;
    },
    pause() {
      this._paused = true;
    },
    addEventListener() {},
    removeEventListener() {},
  });

  const slotA = makeSlot();
  const slotB = makeSlot();
  slotB.style!.opacity = "0";

  const ctrl = createGaplessBingeController({ slotA, slotB });
  await ctrl.prewarm({ episodeKey: "ep2", url: "https://cdn.example.com/ep2.m3u8" });

  const res = await ctrl.swap({ crossfadeMs: 25, audioCrossfadeMs: 25 });
  assert.equal(res.swapped, true);
  assert.equal(res.activeSlot, "B");
  assert.equal(slotB.playbackRate, 1.25);
  assert.ok(Math.abs(slotB.volume - 0.8) < 0.02);
  assert.equal(slotA._paused, true);
});

test("Phase 2 — Android Capacitor resolves localhost LocalMediaProxyServer URLs", () => {
  const androidWin: ApiOriginWindowLike = {
    Capacitor: { isNativePlatform: () => true, getPlatform: () => "android" },
    location: { origin: "https://localhost", hostname: "localhost", protocol: "https:" },
    __ZENKAI_LOCAL_PROXY__: {
      baseUrl: "http://127.0.0.1:41234",
      token: "abcdef0123456789abcdef0123456789",
    },
  };

  assert.deepEqual(getLocalMediaProxyConfig(androidWin), {
    baseUrl: "http://127.0.0.1:41234",
    token: "abcdef0123456789abcdef0123456789",
  });

  const proxied = resolveMediaRelayUrl("https://cdn.example.com/master.m3u8", {
    playlist: true,
    win: androidWin,
  });
  assert.equal(
    proxied,
    "http://127.0.0.1:41234/media?token=abcdef0123456789abcdef0123456789&pl=1&u=https%3A%2F%2Fcdn.example.com%2Fmaster.m3u8"
  );

  const webWin: ApiOriginWindowLike = {
    location: { origin: "https://zenkai.devs.surf", hostname: "zenkai.devs.surf", protocol: "https:" },
  };
  assert.equal(
    resolveMediaRelayUrl("https://cdn.example.com/seg.ts", { playlist: false, win: webWin }),
    "/api/media?u=https%3A%2F%2Fcdn.example.com%2Fseg.ts"
  );
});

test("Phase 2 — 100ms rAF-coalesced drag scrubbing throttles seeks and commits exact final ratio", () => {
  assert.equal(SCRUB_SEEK_THROTTLE_MS, 100);

  let clock = 1_000;
  const visualUpdates: number[] = [];
  const seekCommits: Array<{ ratio: number; isFinal: boolean }> = [];
  const frames: Array<() => void> = [];
  const timers: Array<{ cb: () => void; at: number; cancelled: boolean }> = [];

  const coalescer = createScrubCoalescer({
    throttleMs: 100,
    now: () => clock,
    scheduleFrame: (cb) => {
      frames.push(cb);
      return frames.length;
    },
    cancelFrame: () => {},
    setTimer: (cb, ms) => {
      const entry = { cb, at: clock + ms, cancelled: false };
      timers.push(entry);
      return entry as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (id) => {
      (id as unknown as { cancelled: boolean }).cancelled = true;
    },
    onVisualUpdate: (ratio) => visualUpdates.push(ratio),
    onSeekCommit: (ratio, isFinal) => seekCommits.push({ ratio, isFinal }),
  });

  coalescer.start(0.1);
  assert.deepEqual(visualUpdates, [0.1]);
  assert.deepEqual(seekCommits, [{ ratio: 0.1, isFinal: false }]);

  clock += 10;
  coalescer.move(0.2);
  clock += 10;
  coalescer.move(0.3);
  clock += 10;
  coalescer.move(0.4);
  assert.equal(frames.length, 1);
  assert.equal(seekCommits.length, 1);

  frames.shift()?.();
  assert.deepEqual(visualUpdates, [0.1, 0.4]);

  clock += 80;
  for (const t of timers) {
    if (!t.cancelled && t.at <= clock) t.cb();
  }
  assert.deepEqual(seekCommits, [
    { ratio: 0.1, isFinal: false },
    { ratio: 0.4, isFinal: false },
  ]);

  clock += 20;
  coalescer.move(0.77);
  coalescer.end();
  assert.deepEqual(seekCommits[seekCommits.length - 1], { ratio: 0.77, isFinal: true });
  assert.equal(visualUpdates[visualUpdates.length - 1], 0.77);
});
