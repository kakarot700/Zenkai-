import test from "node:test";
import assert from "node:assert/strict";
import {
  createOpfsPreCacheManager,
  DEFAULT_PRECACHE_THRESHOLD,
  MemoryPreCacheBackend,
  resolvePreCacheBackend,
  resolvePreCachePlan,
  shouldTriggerPreCache,
  type OpfsDirectoryHandleLike,
  type OpfsFileHandleLike,
} from "../../src/lib/opfsPreCache";

function makeBytes(size: number, fill: number): ArrayBuffer {
  const buf = new Uint8Array(size);
  buf.fill(fill);
  return buf.buffer;
}

function makeFakeOpfsRoot(options?: { omitCreateWritable?: boolean }) {
  const dirs = new Map<string, Map<string, Uint8Array>>();

  const makeDirHandle = (dirMap: Map<string, Uint8Array>): OpfsDirectoryHandleLike => ({
    async getDirectoryHandle(name: string) {
      let sub = dirs.get(name);
      if (!sub) {
        sub = new Map<string, Uint8Array>();
        dirs.set(name, sub);
      }
      return makeDirHandle(sub);
    },
    async getFileHandle(name: string, opts?: { create?: boolean }): Promise<OpfsFileHandleLike> {
      if (!dirMap.has(name)) {
        if (!opts?.create) throw new Error(`NotFoundError: ${name}`);
        dirMap.set(name, new Uint8Array(0));
      }
      const handle: OpfsFileHandleLike = {
        async getFile() {
          const data = dirMap.get(name) ?? new Uint8Array(0);
          return {
            async arrayBuffer() {
              return data.slice().buffer;
            },
            async text() {
              return new TextDecoder().decode(data);
            },
          };
        },
      };
      if (!options?.omitCreateWritable) {
        handle.createWritable = async () => {
          let written = new Uint8Array(0);
          return {
            async write(chunk: ArrayBuffer | Uint8Array | string) {
              if (typeof chunk === "string") {
                written = new TextEncoder().encode(chunk);
              } else if (chunk instanceof Uint8Array) {
                written = chunk.slice();
              } else {
                written = new Uint8Array(chunk.slice(0));
              }
            },
            async close() {
              dirMap.set(name, written);
            },
          };
        };
      }
      return handle;
    },
    async removeEntry(name: string) {
      dirMap.delete(name);
    },
    async *keys() {
      for (const k of dirMap.keys()) yield k;
    },
  });

  const rootMap = new Map<string, Uint8Array>();
  return {
    root: makeDirHandle(rootMap),
    dirs,
  };
}

function makeFakeIndexedDb(): IDBFactory {
  const stores = new Map<string, Map<string, unknown>>();

  const makeRequest = <T>(executor: () => T): IDBRequest<T> => {
    const req: any = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    queueMicrotask(() => {
      try {
        req.result = executor();
        req.onsuccess?.({ target: req });
      } catch (err) {
        req.error = err;
        req.onerror?.({ target: req });
      }
    });
    return req as IDBRequest<T>;
  };

  const db: any = {
    objectStoreNames: {
      contains: (name: string) => stores.has(name),
    },
    createObjectStore(name: string) {
      if (!stores.has(name)) stores.set(name, new Map());
      return {};
    },
    transaction(storeName: string) {
      return {
        objectStore() {
          const map = stores.get(storeName) ?? new Map<string, unknown>();
          stores.set(storeName, map);
          return {
            get: (key: string) => makeRequest(() => map.get(key)),
            put: (value: unknown, key: string) =>
              makeRequest(() => {
                map.set(key, value);
                return key;
              }),
            delete: (key: string) =>
              makeRequest(() => {
                map.delete(key);
                return undefined;
              }),
            clear: () =>
              makeRequest(() => {
                map.clear();
                return undefined;
              }),
          };
        },
      };
    },
  };

  return {
    open() {
      const req: any = {
        result: db,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        req.onupgradeneeded?.({ target: req });
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  } as unknown as IDBFactory;
}

test("shouldTriggerPreCache enforces 75% threshold, validity, and network guards", () => {
  assert.equal(DEFAULT_PRECACHE_THRESHOLD, 0.75);
  assert.equal(shouldTriggerPreCache({ currentTime: 74, duration: 100 }), false);
  assert.equal(shouldTriggerPreCache({ currentTime: 75, duration: 100 }), true);
  assert.equal(shouldTriggerPreCache({ currentTime: 90, duration: 100 }), true);
  assert.equal(shouldTriggerPreCache({ currentTime: 60, duration: 100 }, 0.6), true);

  // Guard invalid / offline / saveData
  assert.equal(shouldTriggerPreCache({ currentTime: 80, duration: 0 }), false);
  assert.equal(shouldTriggerPreCache({ currentTime: -1, duration: 100 }), false);
  assert.equal(shouldTriggerPreCache({ currentTime: 80, duration: 100, online: false }), false);
  assert.equal(shouldTriggerPreCache({ currentTime: 80, duration: 100, saveData: true }), false);
});

test("resolvePreCachePlan resolves master -> variant -> init + first 3 media segments", async () => {
  const master = [
    "#EXTM3U",
    "#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080",
    "1080p/index.m3u8",
    "#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720",
    "720p/index.m3u8",
  ].join("\n");

  const media = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    '#EXT-X-MAP:URI="init.mp4"',
    "#EXTINF:6.0,",
    "#EXT-X-BYTERANGE:1000@0",
    "seg0.m4s",
    "#EXTINF:6.0,",
    "seg1.m4s",
    "#EXTINF:6.0,",
    "seg2.m4s",
    "#EXTINF:6.0,",
    "seg3.m4s",
  ].join("\n");

  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("master.m3u8")) {
      return new Response(master, { status: 200 });
    }
    if (url.endsWith("1080p/index.m3u8")) {
      return new Response(media, { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const plan = await resolvePreCachePlan("https://cdn.example.com/ep2/master.m3u8", {
    fetchImpl,
  });

  assert.equal(plan.mediaPlaylistUrl, "https://cdn.example.com/ep2/1080p/index.m3u8");
  assert.equal(plan.targets.length, 4); // init + 3 media segments
  assert.equal(plan.targets[0].isInit, true);
  assert.equal(plan.targets[0].url, "https://cdn.example.com/ep2/1080p/init.mp4");
  assert.equal(plan.targets[1].url, "https://cdn.example.com/ep2/1080p/seg0.m4s");
  assert.deepEqual(plan.targets[1].range, { length: 1000, offset: 0 });
  assert.equal(plan.targets[2].url, "https://cdn.example.com/ep2/1080p/seg1.m4s");
  assert.equal(plan.targets[3].url, "https://cdn.example.com/ep2/1080p/seg2.m4s");
});

test("storage tier selection: OPFS -> IndexedDB -> Memory -> Noop", async () => {
  // 1. OPFS primary
  const opfs = makeFakeOpfsRoot();
  const b1 = await resolvePreCacheBackend({
    getOpfsRoot: async () => opfs.root,
    indexedDBImpl: null,
  });
  assert.equal(b1.tier, "opfs");

  // 2. Safari-like OPFS without createWritable -> falls back to IndexedDB
  const safariOpfs = makeFakeOpfsRoot({ omitCreateWritable: true });
  const fakeIdb = makeFakeIndexedDb();
  const b2 = await resolvePreCacheBackend({
    getOpfsRoot: async () => safariOpfs.root,
    indexedDBImpl: fakeIdb,
  });
  assert.equal(b2.tier, "indexeddb");

  // 3. No OPFS & no IndexedDB -> falls back to Memory
  const b3 = await resolvePreCacheBackend({
    getOpfsRoot: async () => null,
    indexedDBImpl: null,
  });
  assert.equal(b3.tier, "memory");

  // 4. Disabled memory fallback -> Noop
  const b4 = await resolvePreCacheBackend({
    getOpfsRoot: async () => null,
    indexedDBImpl: null,
    disableMemoryFallback: true,
  });
  assert.equal(b4.tier, "noop");

  // 5. maxBytes === 0 -> Noop
  const b5 = await resolvePreCacheBackend({
    getOpfsRoot: async () => opfs.root,
    maxBytes: 0,
  });
  assert.equal(b5.tier, "noop");
});

test("OPFS tier end-to-end: 75% trigger, deduplication, Range header, read & rehydration", async () => {
  const opfs = makeFakeOpfsRoot();
  const requests: Array<{ url: string; range: string | null }> = [];

  const mediaPlaylist = [
    "#EXTM3U",
    '#EXT-X-MAP:URI="init.mp4"',
    "#EXTINF:6.0,",
    "#EXT-X-BYTERANGE:16@0",
    "seg0.m4s",
    "#EXTINF:6.0,",
    "seg1.m4s",
    "#EXTINF:6.0,",
    "seg2.m4s",
    "#EXTINF:6.0,",
    "seg3.m4s",
  ].join("\n");

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    requests.push({ url, range: headers.get("Range") });

    if (url.endsWith("index.m3u8")) {
      return new Response(mediaPlaylist, { status: 200 });
    }
    if (url.endsWith("init.mp4")) {
      return new Response(makeBytes(32, 0xaa), {
        status: 200,
        headers: { "content-type": "video/mp4" },
      });
    }
    return new Response(makeBytes(64, 0xbb), {
      status: 200,
      headers: { "content-type": "video/iso.segment" },
    });
  }) as typeof fetch;

  const manager = createOpfsPreCacheManager({
    getOpfsRoot: async () => opfs.root,
    indexedDBImpl: null,
    fetchImpl,
  });

  assert.equal(await manager.getTier(), "opfs");

  const nextSpec = {
    episodeKey: "anime-1:ep-2",
    playlistUrl: "https://cdn.example.com/ep2/index.m3u8",
  };

  // Below 75%: does not trigger
  const below = await manager.onPlaybackProgress({ currentTime: 700, duration: 1000 }, nextSpec);
  assert.equal(below.triggered, false);
  assert.equal(below.reason, "below-threshold");
  assert.equal(requests.length, 0);

  // Cross 75%: triggers init + first 3 segments
  const started = await manager.onPlaybackProgress({ currentTime: 760, duration: 1000 }, nextSpec);
  assert.equal(started.triggered, true);
  assert.equal(started.reason, "started");
  assert.equal(started.status?.state, "cached");
  assert.equal(started.status?.initCached, true);
  assert.equal(started.status?.cachedSegments, 4); // init + 3 media segments
  assert.equal(started.status?.totalBytes, 32 + 64 * 3);

  // Verify Range header was passed for byte-range segment
  const seg0Req = requests.find((r) => r.url.endsWith("seg0.m4s"));
  assert.equal(seg0Req?.range, "bytes=0-15");

  // Repeated tick at 80%: deduplicated ("already-cached")
  const again = await manager.onPlaybackProgress({ currentTime: 800, duration: 1000 }, nextSpec);
  assert.equal(again.triggered, false);
  assert.equal(again.reason, "already-cached");
  assert.equal(requests.length, 5); // 1 playlist + 1 init + 3 segments (no extra fetches)

  // Fast-path sync check & segment retrieval
  assert.equal(manager.hasCachedSegment("https://cdn.example.com/ep2/init.mp4"), true);
  assert.equal(manager.hasCachedSegment("https://cdn.example.com/ep2/seg3.m4s"), false);

  const initSeg = await manager.getCachedSegment("https://cdn.example.com/ep2/init.mp4");
  assert.ok(initSeg);
  assert.equal(initSeg.isInit, true);
  assert.equal(initSeg.tier, "opfs");
  assert.equal(initSeg.data.byteLength, 32);
  assert.equal(new Uint8Array(initSeg.data)[0], 0xaa);

  // New manager instance pointing at the same OPFS root rehydrates persisted manifest
  const rehydrated = createOpfsPreCacheManager({
    getOpfsRoot: async () => opfs.root,
    indexedDBImpl: null,
    fetchImpl,
  });
  const statusAfterReload = await rehydrated.getEpisodeStatus("anime-1:ep-2");
  assert.equal(statusAfterReload.state, "cached");
  assert.equal(statusAfterReload.cachedSegments, 4);
  const seg1 = await rehydrated.getCachedSegment("https://cdn.example.com/ep2/seg1.m4s");
  assert.ok(seg1);
  assert.equal(seg1.data.byteLength, 64);
});

test("IndexedDB fallback stores, reads, and clears segments cleanly", async () => {
  const fakeIdb = makeFakeIndexedDb();
  const fetchImpl = (async () => new Response(makeBytes(40, 0x55), { status: 200 })) as typeof fetch;

  const manager = createOpfsPreCacheManager({
    getOpfsRoot: async () => null,
    indexedDBImpl: fakeIdb,
    fetchImpl,
  });

  assert.equal(await manager.getTier(), "indexeddb");

  const status = await manager.prefetchEpisode({
    episodeKey: "idb-ep-1",
    initUrl: "https://cdn.example.com/idb/init.mp4",
    segmentUrls: [
      "https://cdn.example.com/idb/seg0.m4s",
      "https://cdn.example.com/idb/seg1.m4s",
      "https://cdn.example.com/idb/seg2.m4s",
    ],
  });

  assert.equal(status.state, "cached");
  assert.equal(status.tier, "indexeddb");
  assert.equal(status.cachedSegments, 4);

  const seg = await manager.getCachedSegment("https://cdn.example.com/idb/seg0.m4s");
  assert.ok(seg);
  assert.equal(seg.tier, "indexeddb");
  assert.equal(new Uint8Array(seg.data)[0], 0x55);

  await manager.clear();
  assert.equal(await manager.getCachedSegment("https://cdn.example.com/idb/seg0.m4s"), null);
  assert.equal((await manager.getStats()).episodeCount, 0);
});

test("bounded LRU eviction enforces maxBytes and maxEpisodes and cleans up evicted blobs", async () => {
  let clock = 1000;
  const backend = new MemoryPreCacheBackend();
  const fetchImpl = (async () => new Response(makeBytes(50, 0x11), { status: 200 })) as typeof fetch;

  // Each episode = 2 segments * 50 bytes = 100 bytes. maxBytes = 220, maxEpisodes = 2.
  const manager = createOpfsPreCacheManager({
    backend,
    segmentCount: 2,
    maxBytes: 220,
    maxEpisodes: 2,
    fetchImpl,
    now: () => {
      clock += 100;
      return clock;
    },
  });

  await manager.prefetchEpisode({
    episodeKey: "ep1",
    segmentUrls: ["https://cdn.example.com/ep1/0.ts", "https://cdn.example.com/ep1/1.ts"],
  });
  await manager.prefetchEpisode({
    episodeKey: "ep2",
    segmentUrls: ["https://cdn.example.com/ep2/0.ts", "https://cdn.example.com/ep2/1.ts"],
  });

  // Touch ep1 so ep2 becomes least-recently-used
  const touched = await manager.getCachedSegment("https://cdn.example.com/ep1/0.ts");
  assert.ok(touched);

  // Add ep3 -> should evict ep2 (LRU), keeping ep1 and ep3
  await manager.prefetchEpisode({
    episodeKey: "ep3",
    segmentUrls: ["https://cdn.example.com/ep3/0.ts", "https://cdn.example.com/ep3/1.ts"],
  });

  const stats = await manager.getStats();
  assert.equal(stats.episodeCount, 2);
  assert.equal(stats.totalBytes, 200);
  assert.equal((await manager.getEpisodeStatus("ep1")).state, "cached");
  assert.equal((await manager.getEpisodeStatus("ep2")).state, "idle");
  assert.equal((await manager.getEpisodeStatus("ep3")).state, "cached");
  assert.equal(await manager.getCachedSegment("https://cdn.example.com/ep2/0.ts"), null);
});

test("in-flight deduplication and abort/cancellation on episode change", async () => {
  let fetchCount = 0;
  let abortedSignals = 0;
  let releaseFirst: (() => void) | null = null;

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    fetchCount += 1;
    const url = String(input);
    if (url.includes("ep-slow")) {
      await new Promise<void>((resolve, reject) => {
        releaseFirst = resolve;
        init?.signal?.addEventListener("abort", () => {
          abortedSignals += 1;
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    }
    return new Response(makeBytes(16, 0x33), { status: 200 });
  }) as typeof fetch;

  const manager = createOpfsPreCacheManager({
    backend: new MemoryPreCacheBackend(),
    segmentCount: 1,
    fetchImpl,
  });

  // Two concurrent prefetch calls for the same episodeKey deduplicate into 1 fetch
  const p1 = manager.prefetchEpisode({
    episodeKey: "ep-slow",
    segmentUrls: ["https://cdn.example.com/ep-slow/0.ts"],
  });
  const p2 = manager.prefetchEpisode({
    episodeKey: "ep-slow",
    segmentUrls: ["https://cdn.example.com/ep-slow/0.ts"],
  });

  // Allow ensureReady() microtasks to resolve and enter fetchImpl
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
  assert.equal(fetchCount, 1);

  // Cancel the in-flight prefetch
  manager.cancelEpisode("ep-slow");
  const [res1, res2] = await Promise.all([p1, p2]);
  assert.equal(abortedSignals, 1);
  assert.equal(res1.state, "error");
  assert.equal(res1.error, "aborted");
  assert.equal(res2.error, "aborted");

  // Keep lint happy if releaseFirst wasn't called
  if (releaseFirst) (releaseFirst as () => void)();
  manager.dispose();
});

test("OPFS pre-cache normalizes web /api/media and Android local proxy URLs to canonical upstream keys", async () => {
  const canonicalUrl = "https://cdn.example.com/anime/ep2/seg0.ts?token=abc";
  const payload = makeBytes(64, 0x47);
  const fetchImpl = (async () => new Response(payload, { status: 200 })) as typeof fetch;

  const manager = createOpfsPreCacheManager({
    backend: new MemoryPreCacheBackend(),
    segmentCount: 1,
    fetchImpl,
  });

  await manager.prefetchEpisode({
    episodeKey: "ep-relayed",
    segmentUrls: [canonicalUrl],
  });

  const webRelayed = `/api/media?u=${encodeURIComponent(canonicalUrl)}`;
  const absRelayed = `https://otaku.example.com/api/media?u=${encodeURIComponent(canonicalUrl)}`;
  const androidRelayed = `http://127.0.0.1:45678/media?token=secret123&u=${encodeURIComponent(canonicalUrl)}`;

  assert.equal(manager.hasCachedSegment(canonicalUrl), true);
  assert.equal(manager.hasCachedSegment(webRelayed), true);
  assert.equal(manager.hasCachedSegment(absRelayed), true);
  assert.equal(manager.hasCachedSegment(androidRelayed), true);

  const l1Web = manager.getCachedSegmentSync(webRelayed);
  assert.ok(l1Web && l1Web.data.byteLength === 64);
  const l1Android = manager.getCachedSegmentSync(androidRelayed);
  assert.ok(l1Android && l1Android.data.byteLength === 64);

  manager.dispose();
});
