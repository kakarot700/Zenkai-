// ─────────────────────────────────────────────────────────────
//  Microbenchmark: Baseline synchronous localStorage rewrites vs.
//  buffered in-memory mirror + coalesced idle flush.
//
//  Run with: npx tsx scripts/bench-buffered-storage.ts
// ─────────────────────────────────────────────────────────────

import { performance } from "node:perf_hooks";
import { createBufferedJsonStore } from "../src/lib/bufferedStorage";

interface BenchStorage {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
  getReads(): number;
  getWrites(): number;
  resetStats(): void;
}

function makeBenchStorage(): BenchStorage {
  const map = new Map<string, string>();
  let reads = 0;
  let writes = 0;
  return {
    getItem(k: string) {
      reads += 1;
      return map.get(k) ?? null;
    },
    setItem(k: string, v: string) {
      writes += 1;
      map.set(k, v);
    },
    removeItem(k: string) {
      map.delete(k);
    },
    getReads: () => reads,
    getWrites: () => writes,
    resetStats: () => {
      reads = 0;
      writes = 0;
    },
  };
}

const storage = makeBenchStorage();
const idleQueue: Array<() => void> = [];

Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: {
    addEventListener: () => {},
    requestIdleCallback: (cb: () => void) => {
      idleQueue.push(cb);
      return idleQueue.length;
    },
    cancelIdleCallback: () => {},
  },
});
Object.defineProperty(globalThis, "document", {
  configurable: true,
  value: { visibilityState: "visible", addEventListener: () => {} },
});

function runIdleQueue() {
  while (idleQueue.length) {
    idleQueue.shift()!();
  }
}

function makeShowPayload(index: number) {
  return {
    t: Date.now() + index,
    v: {
      shows: Array.from({ length: 12 }, (_, j) => ({
        _id: `show-${index}-${j}`,
        name: `Example Anime Series Title ${index}-${j}`,
        thumbnail: `https://cdn.example.test/posters/${index}-${j}.jpg`,
        score: 8.2,
        episodeCount: 24,
        status: "Releasing",
      })),
      total: 12,
    },
  };
}

// ── Scenario 1: 20-show hydration burst into an 80-entry API cache ──────────

function seedApiCache(key: string) {
  const initial: Record<string, ReturnType<typeof makeShowPayload>> = {};
  for (let i = 0; i < 65; i += 1) {
    initial[`seed:${i}`] = makeShowPayload(i);
  }
  storage.setItem(key, JSON.stringify(initial));
  storage.resetStats();
}

function benchApiCacheBaseline(iterations: number) {
  const key = "bench-api-baseline";
  let totalMs = 0;
  let totalReads = 0;
  let totalWrites = 0;

  for (let iter = 0; iter < iterations; iter += 1) {
    seedApiCache(key);
    const t0 = performance.now();
    for (let i = 0; i < 20; i += 1) {
      const raw = storage.getItem(key);
      const store = raw ? JSON.parse(raw) : {};
      store[`burst:${i}`] = makeShowPayload(100 + i);
      const keys = Object.keys(store).sort((a, b) => store[a].t - store[b].t);
      while (keys.length > 80) delete store[keys.shift()!];
      storage.setItem(key, JSON.stringify(store));
    }
    totalMs += performance.now() - t0;
    totalReads += storage.getReads();
    totalWrites += storage.getWrites();
  }

  return {
    avgMs: totalMs / iterations,
    readsPerBurst: totalReads / iterations,
    writesPerBurst: totalWrites / iterations,
  };
}

function benchApiCacheBuffered(iterations: number) {
  const key = "bench-api-buffered";
  let totalMs = 0;
  let totalReads = 0;
  let totalWrites = 0;

  for (let iter = 0; iter < iterations; iter += 1) {
    seedApiCache(key);
    const store = createBufferedJsonStore<Record<string, ReturnType<typeof makeShowPayload>>>({
      key,
      write: (s, k, data) => {
        const keys = Object.keys(data).sort((a, b) => data[a].t - data[b].t);
        while (keys.length > 80) delete data[keys.shift()!];
        s.setItem(k, JSON.stringify(data));
      },
    });
    const t0 = performance.now();
    for (let i = 0; i < 20; i += 1) {
      const data = store.read();
      data[`burst:${i}`] = makeShowPayload(100 + i);
      store.markDirty();
    }
    runIdleQueue();
    totalMs += performance.now() - t0;
    totalReads += storage.getReads();
    totalWrites += storage.getWrites();
  }

  return {
    avgMs: totalMs / iterations,
    readsPerBurst: totalReads / iterations,
    writesPerBurst: totalWrites / iterations,
  };
}

// ── Scenario 2: 50 playback resume ticks in a 120-entry resume map ──────────

function seedResumeMap(key: string) {
  const initial: Record<string, { t: number; at: number }> = {};
  for (let i = 0; i < 120; i += 1) {
    initial[`anime-${i}:1`] = { t: 120 + i, at: 1_700_000_000_000 + i };
  }
  storage.setItem(key, JSON.stringify(initial));
  storage.resetStats();
}

function benchResumeBaseline(iterations: number) {
  const key = "bench-resume-baseline";
  let totalMs = 0;
  let totalReads = 0;
  let totalWrites = 0;

  for (let iter = 0; iter < iterations; iter += 1) {
    seedResumeMap(key);
    const t0 = performance.now();
    for (let tick = 1; tick <= 50; tick += 1) {
      const raw = storage.getItem(key);
      const map = raw ? JSON.parse(raw) : {};
      map["anime-active:1"] = { t: tick * 5, at: Date.now() };
      const keys = Object.keys(map);
      if (keys.length > 120) {
        keys
          .sort((a, b) => (map[a]?.at ?? 0) - (map[b]?.at ?? 0))
          .slice(0, keys.length - 120)
          .forEach((k) => delete map[k]);
      }
      storage.setItem(key, JSON.stringify(map));
    }
    totalMs += performance.now() - t0;
    totalReads += storage.getReads();
    totalWrites += storage.getWrites();
  }

  return {
    avgMs: totalMs / iterations,
    readsPerSession: totalReads / iterations,
    writesPerSession: totalWrites / iterations,
  };
}

function benchResumeBuffered(iterations: number) {
  const key = "bench-resume-buffered";
  let totalMs = 0;
  let totalReads = 0;
  let totalWrites = 0;

  for (let iter = 0; iter < iterations; iter += 1) {
    seedResumeMap(key);
    const store = createBufferedJsonStore<Record<string, { t: number; at: number }>>({
      key,
      write: (s, k, map) => {
        const keys = Object.keys(map);
        if (keys.length > 120) {
          keys
            .sort((a, b) => (map[a]?.at ?? 0) - (map[b]?.at ?? 0))
            .slice(0, keys.length - 120)
            .forEach((entry) => delete map[entry]);
        }
        s.setItem(k, JSON.stringify(map));
      },
    });
    const t0 = performance.now();
    for (let tick = 1; tick <= 50; tick += 1) {
      const map = store.read();
      map["anime-active:1"] = { t: tick * 5, at: Date.now() };
      store.markDirty();
    }
    runIdleQueue();
    totalMs += performance.now() - t0;
    totalReads += storage.getReads();
    totalWrites += storage.getWrites();
  }

  return {
    avgMs: totalMs / iterations,
    readsPerSession: totalReads / iterations,
    writesPerSession: totalWrites / iterations,
  };
}

const ITERATIONS = 25;
const apiBase = benchApiCacheBaseline(ITERATIONS);
const apiBuf = benchApiCacheBuffered(ITERATIONS);
const resBase = benchResumeBaseline(ITERATIONS);
const resBuf = benchResumeBuffered(ITERATIONS);

console.log("\n=== Buffered Storage Microbenchmark (avg over 25 runs) ===\n");
console.log("1. 20-show API cache hydration burst (80-entry store):");
console.log(
  `   Baseline: ${apiBase.avgMs.toFixed(2)} ms | getItem: ${apiBase.readsPerBurst} | setItem: ${apiBase.writesPerBurst}`
);
console.log(
  `   Buffered: ${apiBuf.avgMs.toFixed(2)} ms | getItem: ${apiBuf.readsPerBurst} | setItem: ${apiBuf.writesPerBurst}`
);
console.log(
  `   Speedup:  ${(apiBase.avgMs / Math.max(apiBuf.avgMs, 0.001)).toFixed(1)}x faster | setItem reduced by ${apiBase.writesPerBurst}x\n`
);

console.log("2. 50 playback resume ticks (120-entry store):");
console.log(
  `   Baseline: ${resBase.avgMs.toFixed(2)} ms | getItem: ${resBase.readsPerSession} | setItem: ${resBase.writesPerSession}`
);
console.log(
  `   Buffered: ${resBuf.avgMs.toFixed(2)} ms | getItem: ${resBuf.readsPerSession} | setItem: ${resBuf.writesPerSession}`
);
console.log(
  `   Speedup:  ${(resBase.avgMs / Math.max(resBuf.avgMs, 0.001)).toFixed(1)}x faster | setItem reduced by ${resBase.writesPerSession}x\n`
);
