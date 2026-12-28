import test from "node:test";
import assert from "node:assert/strict";
import { BoundedTtlCache, setBoundedMapEntry } from "../../src/lib/boundedCache";

test("BoundedTtlCache enforces maxEntries using LRU eviction", () => {
  const cache = new BoundedTtlCache<string, number>(3, 60_000);
  cache.set("a", 1, 1_000);
  cache.set("b", 2, 1_001);
  cache.set("c", 3, 1_002);

  // Touch "a" so "b" becomes least-recently used
  assert.equal(cache.get("a", 1_005), 1);

  cache.set("d", 4, 1_010);
  assert.equal(cache.size, 3);
  assert.equal(cache.get("b", 1_011), undefined);
  assert.equal(cache.get("a", 1_011), 1);
  assert.equal(cache.get("c", 1_011), 3);
  assert.equal(cache.get("d", 1_011), 4);
});

test("BoundedTtlCache expires entries past TTL and supports allowExpired fallback", () => {
  const cache = new BoundedTtlCache<string, string>(4, 5_000);
  cache.set("k1", "fresh", 10_000);

  assert.equal(cache.get("k1", 14_999), "fresh");
  assert.equal(cache.get("k1", 15_000, true), "fresh");
  assert.equal(cache.get("k1", 15_000, false), undefined);
  assert.equal(cache.size, 0);
});

test("BoundedTtlCache prunes expired entries before evicting live entries on set", () => {
  const cache = new BoundedTtlCache<string, number>(2, 1_000);
  cache.set("old", 1, 100);
  cache.set("live", 2, 900);

  // At t=1200, "old" is expired while "live" is still fresh
  cache.set("new", 3, 1_200);
  assert.equal(cache.size, 2);
  assert.equal(cache.get("old", 1_200), undefined);
  assert.equal(cache.get("live", 1_200), 2);
  assert.equal(cache.get("new", 1_200), 3);
});

test("BoundedTtlCache supports per-entry custom TTL overrides", () => {
  const cache = new BoundedTtlCache<string, string | null>(4, 60_000);
  cache.set("miss", null, 1_000, 5_000);
  cache.set("hit", "ok", 1_000);

  assert.equal(cache.get("miss", 5_999), null);
  assert.equal(cache.get("miss", 6_000), undefined);
  assert.equal(cache.get("hit", 6_000), "ok");
});

test("setBoundedMapEntry bounds plain Map growth by evicting oldest keys", () => {
  const map = new Map<number, string>();
  for (let i = 1; i <= 10; i++) {
    setBoundedMapEntry(map, i, `v${i}`, 4);
  }
  assert.equal(map.size, 4);
  assert.deepEqual([...map.keys()], [7, 8, 9, 10]);
});
