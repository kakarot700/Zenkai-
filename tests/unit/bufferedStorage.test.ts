import test from "node:test";
import assert from "node:assert/strict";
import { mapInBatches } from "../../src/lib/batches";
import {
  createBufferedJsonStore,
  flushAllBufferedStores,
} from "../../src/lib/bufferedStorage";

interface MockStorageEnv {
  data: Map<string, string>;
  getItemCalls: Map<string, number>;
  setItemCalls: Map<string, number>;
  removeItemCalls: Map<string, number>;
  quota: number;
  idleCallbacks: Array<() => void>;
  dispatchWindow(event: string): void;
  dispatchDocument(event: string, visibilityState: "visible" | "hidden"): void;
  runIdle(): void;
  resetCounts(): void;
}

function createMockBrowserEnv(): MockStorageEnv {
  const data = new Map<string, string>();
  const getItemCalls = new Map<string, number>();
  const setItemCalls = new Map<string, number>();
  const removeItemCalls = new Map<string, number>();
  const windowListeners = new Map<string, Set<() => void>>();
  const docListeners = new Map<string, Set<() => void>>();
  let nextIdleId = 1;
  const idleMap = new Map<number, () => void>();
  let visibilityState: "visible" | "hidden" = "visible";

  const env: MockStorageEnv = {
    data,
    getItemCalls,
    setItemCalls,
    removeItemCalls,
    quota: Infinity,
    get idleCallbacks() {
      return [...idleMap.values()];
    },
    dispatchWindow(event: string) {
      windowListeners.get(event)?.forEach((fn) => fn());
    },
    dispatchDocument(event: string, state: "visible" | "hidden") {
      visibilityState = state;
      docListeners.get(event)?.forEach((fn) => fn());
    },
    runIdle() {
      const pending = [...idleMap.entries()];
      idleMap.clear();
      for (const [, cb] of pending) cb();
    },
    resetCounts() {
      getItemCalls.clear();
      setItemCalls.clear();
      removeItemCalls.clear();
    },
  };

  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => {
        getItemCalls.set(k, (getItemCalls.get(k) ?? 0) + 1);
        return data.get(k) ?? null;
      },
      setItem: (k: string, v: string) => {
        setItemCalls.set(k, (setItemCalls.get(k) ?? 0) + 1);
        if (v.length > env.quota) throw new Error("QuotaExceededError");
        data.set(k, v);
      },
      removeItem: (k: string) => {
        removeItemCalls.set(k, (removeItemCalls.get(k) ?? 0) + 1);
        data.delete(k);
      },
    },
  });

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      addEventListener: (ev: string, fn: () => void) => {
        if (!windowListeners.has(ev)) windowListeners.set(ev, new Set());
        windowListeners.get(ev)!.add(fn);
      },
      requestIdleCallback: (cb: () => void) => {
        const id = nextIdleId++;
        idleMap.set(id, cb);
        return id;
      },
      cancelIdleCallback: (id: number) => {
        idleMap.delete(id);
      },
    },
  });

  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener: (ev: string, fn: () => void) => {
        if (!docListeners.has(ev)) docListeners.set(ev, new Set());
        docListeners.get(ev)!.add(fn);
      },
    },
  });

  return env;
}

const env = createMockBrowserEnv();

// Dynamically import modules under test after mock globals are installed.
const allanimeMod = await import("../../src/server/allanime");
const anilistMod = await import("../../src/server/anilist");
const playerSettingsMod = await import("../../src/lib/playerSettings");

test("createBufferedJsonStore lazily reads once and coalesces 20 burst writes into one idle flush", () => {
  const key = "test-buffered-burst";
  env.data.set(key, JSON.stringify({ seed: 1 }));
  env.resetCounts();

  const store = createBufferedJsonStore<Record<string, number>>({ key });
  for (let i = 0; i < 20; i += 1) {
    const map = store.read();
    map[`k${i}`] = i;
    store.markDirty();
  }

  assert.equal(env.getItemCalls.get(key) ?? 0, 1, "should parse localStorage once on cold start");
  assert.equal(env.setItemCalls.get(key) ?? 0, 0, "should not write synchronously during burst");
  assert.equal(env.idleCallbacks.length, 1, "should schedule only one requestIdleCallback");

  env.runIdle();

  assert.equal(env.setItemCalls.get(key) ?? 0, 1, "should coalesce all 20 writes into one setItem");
  const persisted = JSON.parse(env.data.get(key)!);
  assert.equal(persisted.seed, 1);
  assert.equal(persisted.k19, 19);
});

test("pagehide and visibilitychange(hidden) synchronously flush dirty buffered stores", () => {
  const keyA = "test-pagehide-store";
  const keyB = "test-visibility-store";
  env.resetCounts();

  const storeA = createBufferedJsonStore<Record<string, string>>({ key: keyA });
  storeA.read().status = "pending-pagehide";
  storeA.markDirty();
  assert.equal(env.setItemCalls.get(keyA) ?? 0, 0);

  env.dispatchWindow("pagehide");
  assert.equal(env.setItemCalls.get(keyA) ?? 0, 1);
  assert.equal(JSON.parse(env.data.get(keyA)!).status, "pending-pagehide");
  assert.equal(storeA.isDirty(), false);

  const storeB = createBufferedJsonStore<Record<string, string>>({ key: keyB });
  storeB.read().status = "pending-hidden";
  storeB.markDirty();

  // visibilitychange to "visible" must not flush
  env.dispatchDocument("visibilitychange", "visible");
  assert.equal(env.setItemCalls.get(keyB) ?? 0, 0);

  // visibilitychange to "hidden" flushes synchronously
  env.dispatchDocument("visibilitychange", "hidden");
  assert.equal(env.setItemCalls.get(keyB) ?? 0, 1);
  assert.equal(JSON.parse(env.data.get(keyB)!).status, "pending-hidden");
});

test("createBufferedJsonStore falls back to setTimeout when requestIdleCallback is unavailable", async () => {
  const key = "test-timeout-fallback";
  const prevRic = (globalThis.window as any).requestIdleCallback;
  const prevCic = (globalThis.window as any).cancelIdleCallback;
  (globalThis.window as any).requestIdleCallback = undefined;
  (globalThis.window as any).cancelIdleCallback = undefined;
  env.resetCounts();

  try {
    const store = createBufferedJsonStore<Record<string, number>>({
      key,
      fallbackDelayMs: 25,
    });
    for (let i = 0; i < 10; i += 1) {
      store.read()[`item-${i}`] = i;
      store.markDirty();
    }
    assert.equal(env.setItemCalls.get(key) ?? 0, 0);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(env.setItemCalls.get(key) ?? 0, 1);
    assert.equal(JSON.parse(env.data.get(key)!)["item-9"], 9);
  } finally {
    (globalThis.window as any).requestIdleCallback = prevRic;
    (globalThis.window as any).cancelIdleCallback = prevCic;
  }
});

test("allanime cached() deduplicates concurrent identical requests and coalesces 20 burst fills", async () => {
  const cacheKey = "otaku-api-cache-v2";
  flushAllBufferedStores();
  env.resetCounts();

  // 1. Concurrent deduplication for the same key
  let dedupeFetches = 0;
  let releaseFetch!: () => void;
  const gate = new Promise<void>((r) => {
    releaseFetch = r;
  });

  globalThis.fetch = async () => {
    dedupeFetches += 1;
    await gate;
    return Response.json({
      data: {
        shows: {
          edges: [{ _id: "dedupe-1", name: "Dedupe Show" }],
          pageInfo: { total: 1 },
        },
      },
    });
  };

  const p1 = allanimeMod.searchShows({ query: "dedupe-burst-target" });
  const p2 = allanimeMod.searchShows({ query: "dedupe-burst-target" });
  const p3 = allanimeMod.searchShows({ query: "dedupe-burst-target" });
  releaseFetch();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

  assert.equal(dedupeFetches, 1, "concurrent callers must share one fetch");
  assert.equal(r1.shows[0]._id, "dedupe-1");
  assert.equal(r2.shows[0]._id, "dedupe-1");
  assert.equal(r3.shows[0]._id, "dedupe-1");

  // Flush the dedupe entry and reset counters before testing a 20-key burst
  env.runIdle();
  env.resetCounts();

  // 2. Burst of 20 distinct cache keys through mapInBatches
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    const q = body?.variables?.search?.query ?? "unknown";
    return Response.json({
      data: {
        shows: {
          edges: [{ _id: `id-${q}`, name: `Show ${q}` }],
          pageInfo: { total: 1 },
        },
      },
    });
  };

  const queries = Array.from({ length: 20 }, (_, i) => `burst-show-${i}`);
  const results = await mapInBatches(
    queries,
    (q) => allanimeMod.searchShows({ query: q }),
    () => false
  );

  assert.equal(results.length, 20);
  assert.ok((env.getItemCalls.get(cacheKey) ?? 0) <= 1, "at most one localStorage.getItem during 20-key burst");
  assert.equal(env.setItemCalls.get(cacheKey) ?? 0, 0, "zero synchronous localStorage.setItem during burst");

  env.runIdle();
  assert.equal(env.setItemCalls.get(cacheKey) ?? 0, 1, "all 20 writes coalesce into one setItem");

  // 3. Quota error during flush trims oldest half and preserves newest entry
  env.quota = 2200;
  env.resetCounts();
  globalThis.fetch = async () =>
    Response.json({
      data: {
        shows: {
          edges: [{ _id: "newest-show", name: "Newest Show" }],
          pageInfo: { total: 1 },
        },
      },
    });
  await allanimeMod.searchShows({ query: "quota-newest" });
  env.runIdle();
  env.quota = Infinity;

  const afterQuota = JSON.parse(env.data.get(cacheKey)!);
  const newestKey = 'search:{"denyEcchi":true,"query":"quota-newest"}:1:24';
  assert.equal(afterQuota[newestKey]?.v?.shows?.[0]?._id, "newest-show");
  assert.ok(Object.keys(afterQuota).length < 21, "oldest entries should have been trimmed on quota error");
});

test("getAniListSeasonPage deduplicates concurrent requests and coalesces 20 season fills capped at 16", async () => {
  const seasonKey = "otaku-anilist-seasons-v1";
  flushAllBufferedStores();
  env.resetCounts();

  let fetchCount = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });

  globalThis.fetch = async () => {
    fetchCount += 1;
    await gate;
    return Response.json({
      data: {
        Page: {
          pageInfo: { hasNextPage: false },
          media: [
            {
              id: 777,
              idMal: 777,
              format: "TV",
              status: "FINISHED",
              episodes: 12,
              averageScore: 84,
              popularity: 1000,
              season: "SPRING",
              seasonYear: 2040,
              title: { english: "Season Dedupe", romaji: "Season Dedupe", native: "Season Dedupe" },
              coverImage: { extraLarge: "https://cdn.example/777.jpg", large: null },
            },
          ],
        },
      },
    });
  };

  const [a, b, c] = await (async () => {
    const p1 = anilistMod.getAniListSeasonPage({ season: "SPRING", year: 2040, page: 1 });
    const p2 = anilistMod.getAniListSeasonPage({ season: "SPRING", year: 2040, page: 1 });
    const p3 = anilistMod.getAniListSeasonPage({ season: "SPRING", year: 2040, page: 1 });
    release();
    return Promise.all([p1, p2, p3]);
  })();

  assert.equal(fetchCount, 1, "concurrent season page callers must share one fetch");
  assert.equal(a.items[0].aniListId, 777);
  assert.equal(b.items[0].aniListId, 777);
  assert.equal(c.items[0].aniListId, 777);

  env.runIdle();
  env.resetCounts();

  // Burst of 20 distinct season pages
  globalThis.fetch = async (_url, init) => {
    const vars = JSON.parse(String(init?.body)).variables;
    return Response.json({
      data: {
        Page: {
          pageInfo: { hasNextPage: false },
          media: [
            {
              id: vars.seasonYear * 10 + vars.page,
              idMal: null,
              format: "TV",
              status: "FINISHED",
              episodes: 12,
              averageScore: 80,
              popularity: 500,
              season: vars.season,
              seasonYear: vars.seasonYear,
              title: { english: `Season ${vars.seasonYear}`, romaji: `Season ${vars.seasonYear}` },
              coverImage: { extraLarge: "https://cdn.example/cover.jpg", large: null },
            },
          ],
        },
      },
    });
  };

  const years = Array.from({ length: 20 }, (_, i) => 2050 + i);
  await mapInBatches(
    years,
    (year) => anilistMod.getAniListSeasonPage({ season: "FALL", year, page: 1 }),
    () => false
  );

  assert.ok((env.getItemCalls.get(seasonKey) ?? 0) <= 1, "at most one getItem for season store");
  assert.equal(env.setItemCalls.get(seasonKey) ?? 0, 0, "zero synchronous setItem during season burst");

  env.runIdle();
  assert.equal(env.setItemCalls.get(seasonKey) ?? 0, 1, "coalesced into single setItem");
  const savedSeasons = JSON.parse(env.data.get(seasonKey)!);
  assert.equal(Object.keys(savedSeasons).length, 16, "season store capped at 16 entries");
});

test("saveResumeTime coalesces 50 playback ticks with zero getItem after hydration and supports immediate flush & clear", () => {
  const resumeKey = "otaku-resume-positions";
  playerSettingsMod.clearAllResumeTimes();
  env.data.set(resumeKey, JSON.stringify({ "existing:1": { t: 42, at: 1000 } }));
  env.resetCounts();

  // Initial read after clear already has in-memory mirror hydrated; verify 50 playback ticks do 0 getItem and 0 setItem
  for (let tick = 1; tick <= 50; tick += 1) {
    playerSettingsMod.saveResumeTime("ep-demo:1", tick * 5, 1440);
  }

  assert.equal(env.getItemCalls.get(resumeKey) ?? 0, 0, "zero synchronous localStorage.getItem during playback ticks");
  assert.equal(env.setItemCalls.get(resumeKey) ?? 0, 0, "zero synchronous localStorage.setItem during playback ticks");
  assert.equal(playerSettingsMod.getResumeTime("ep-demo:1"), 250, "synchronous getResumeTime reads latest value from memory");

  // Idle flush writes once
  env.runIdle();
  assert.equal(env.setItemCalls.get(resumeKey) ?? 0, 1, "all 50 ticks coalesce into one setItem");
  assert.equal(JSON.parse(env.data.get(resumeKey)!)["ep-demo:1"].t, 250);

  // Immediate flush (pause / unmount / failover checkpoint) persists synchronously
  playerSettingsMod.saveResumeTime("ep-demo:1", 315, 1440, { immediate: true });
  assert.equal(env.setItemCalls.get(resumeKey) ?? 0, 2, "immediate save flushes synchronously");
  assert.equal(JSON.parse(env.data.get(resumeKey)!)["ep-demo:1"].t, 315);

  // pagehide flush persists pending deferred save
  playerSettingsMod.saveResumeTime("ep-demo:1", 400, 1440);
  assert.equal(env.setItemCalls.get(resumeKey) ?? 0, 2);
  env.dispatchWindow("pagehide");
  assert.equal(env.setItemCalls.get(resumeKey) ?? 0, 3);
  assert.equal(JSON.parse(env.data.get(resumeKey)!)["ep-demo:1"].t, 400);

  // clearAllResumeTimes removes key immediately and clears memory
  playerSettingsMod.clearAllResumeTimes();
  assert.equal(env.removeItemCalls.get(resumeKey) ?? 0, 1);
  assert.equal(env.data.has(resumeKey), false);
  assert.equal(playerSettingsMod.getResumeTime("ep-demo:1"), 0);
});

test("getAniListDossier coalesces burst writes and caps persisted entries at 48", async () => {
  const dossierKey = "otaku-anilist-dossier-v1";
  flushAllBufferedStores();
  env.resetCounts();

  globalThis.fetch = async (_url, init) => {
    const vars = JSON.parse(String(init?.body)).variables;
    const id = Number(vars.id);
    return Response.json({
      data: {
        Media: {
          id,
          idMal: id,
          title: { english: `Dossier ${id}`, romaji: `Dossier ${id}`, native: `Dossier ${id}` },
          coverImage: { extraLarge: "https://cdn.example/cover.jpg", large: null },
          bannerImage: null,
          description: "Summary",
          format: "TV",
          status: "FINISHED",
          episodes: 12,
          duration: 24,
          season: "SPRING",
          seasonYear: 2025,
          averageScore: 80,
          popularity: 1000,
          genres: ["Action"],
          studios: { nodes: [{ name: "Studio" }] },
          trailer: null,
          nextAiringEpisode: null,
          airingSchedule: { nodes: [] },
          characters: { edges: [] },
          relations: { edges: [] },
          recommendations: { nodes: [] },
        },
      },
    });
  };

  const ids = Array.from({ length: 52 }, (_, i) => 90_000 + i);
  await mapInBatches(
    ids,
    (aniListId) => anilistMod.getAniListDossier({ aniListId }),
    () => false
  );

  assert.ok((env.getItemCalls.get(dossierKey) ?? 0) <= 1, "at most one getItem for dossier store");
  assert.equal(env.setItemCalls.get(dossierKey) ?? 0, 0, "zero synchronous setItem during dossier burst");

  env.runIdle();
  assert.equal(env.setItemCalls.get(dossierKey) ?? 0, 1, "coalesced into single setItem");
  const saved = JSON.parse(env.data.get(dossierKey)!);
  assert.equal(Object.keys(saved).length, 48, "dossier store capped at 48 entries");
});

test("createBufferedJsonStore guards missing browser globals cleanly", () => {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

  try {
    Object.defineProperty(globalThis, "window", { configurable: true, value: undefined });
    Object.defineProperty(globalThis, "document", { configurable: true, value: undefined });
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: undefined });

    const store = createBufferedJsonStore<Record<string, number>>({ key: "node-safe-key" });
    assert.deepEqual(store.read(), {});
    store.read().a = 1;
    store.markDirty();
    store.flush();
    store.clear();
    assert.deepEqual(store.read(), {});
  } finally {
    if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
    if (prevDocument) Object.defineProperty(globalThis, "document", prevDocument);
    if (prevStorage) Object.defineProperty(globalThis, "localStorage", prevStorage);
  }
});
