import test from "node:test";
import assert from "node:assert/strict";
import {
  HYPE_BUCKET_COUNT,
  HYPE_STORAGE_KEY,
  buildHypeHeatmapSvgPath,
  loadEpisodeHypeBuckets,
  mergeHypeBuckets,
  readLocalHypeBuckets,
  recordHypeSignal,
  timeToBucketIndex,
  type StorageLike,
} from "../../src/lib/hypeHeatmap";

function makeMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
  };
}

test("timeToBucketIndex maps playback positions into 0..99 safely", () => {
  assert.equal(timeToBucketIndex(0, 1440), 0);
  assert.equal(timeToBucketIndex(720, 1440), 50);
  assert.equal(timeToBucketIndex(1440, 1440), 99);
  assert.equal(timeToBucketIndex(10, 0), -1);
});

test("recordHypeSignal persists smoothed buckets into bounded storage and builds a valid SVG path", () => {
  const storage = makeMemoryStorage();
  const buckets = recordHypeSignal("ep-1", 600, 1200, "ab-loop", storage);
  assert.equal(buckets.length, HYPE_BUCKET_COUNT);
  assert.ok(buckets[50] > 0);
  assert.ok(buckets[49] > 0 && buckets[51] > 0, "neighbor buckets receive Gaussian smoothing");

  const reloaded = readLocalHypeBuckets("ep-1", storage);
  assert.deepEqual(reloaded, buckets);

  const svgPath = buildHypeHeatmapSvgPath(reloaded, 1000, 28);
  assert.ok(svgPath && svgPath.startsWith("M 0 28") && svgPath.endsWith("L 1000 28 Z"));

  // Empty buckets return null so no flat line is rendered
  assert.equal(buildHypeHeatmapSvgPath(new Array(100).fill(0)), null);
});

test("hypeHeatmap enforces bounded episode count and falls back cleanly when offline/unconfigured", async () => {
  const storage = makeMemoryStorage();
  for (let i = 0; i < 48; i += 1) {
    recordHypeSignal(`ep-${i}`, 100, 1000, "rewind", storage);
  }
  const raw = JSON.parse(storage.getItem(HYPE_STORAGE_KEY) || "{}") as Record<string, unknown>;
  assert.ok(Object.keys(raw).length <= 40, "stored episodes must be bounded to <= 40");

  const loaded = await loadEpisodeHypeBuckets("ep-47", {
    storage,
    isConfigured: false,
    isOnline: () => false,
  });
  assert.ok(loaded[10] > 0);

  const merged = mergeHypeBuckets([1, 2, 0], [3, 0, 5]);
  assert.equal(merged[0], 4);
  assert.equal(merged[1], 2);
  assert.equal(merged[2], 5);
});
