import test from "node:test";
import assert from "node:assert/strict";
import {
  isPublicHost,
  MAX_HOST_CACHE_ENTRIES,
  PRIVATE_HOST_TTL_MS,
  PUBLIC_HOST_TTL_MS,
  resetHostCache,
  setHostResolver,
} from "../../src/server/guard.js";

test("20 concurrent isPublicHost calls for the same normalized hostname coalesce into one resolver call", async (t) => {
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  setHostResolver(async (hostname) => {
    calls += 1;
    assert.equal(hostname, "cdn.test");
    await gate;
    return [{ address: "203.0.113.9", family: 4 }];
  });
  t.after(() => setHostResolver(null));

  const variants = Array.from({ length: 20 }, (_, i) =>
    i % 3 === 0 ? "CDN.TEST" : i % 3 === 1 ? "[cdn.test]" : "cdn.test"
  );
  const pending = variants.map((host) => isPublicHost(host));
  release();
  const results = await Promise.all(pending);

  assert.equal(calls, 1, "20 concurrent lookups must coalesce into one resolver invocation");
  assert.ok(results.every((allowed) => allowed === true));

  // Subsequent call within TTL is served from cache without calling the resolver again.
  assert.equal(await isPublicHost("cdn.test"), true);
  assert.equal(calls, 1, "cached hostname must not re-invoke resolver within TTL");
});

test("cached public and private host entries expire after their configured TTLs", async (t) => {
  let now = 1_000_000;
  const originalNow = Date.now;
  Date.now = () => now;
  t.after(() => {
    Date.now = originalNow;
    setHostResolver(null);
  });

  const counts = new Map<string, number>();
  setHostResolver(async (hostname) => {
    counts.set(hostname, (counts.get(hostname) ?? 0) + 1);
    if (hostname === "public.test") return [{ address: "203.0.113.10", family: 4 }];
    if (hostname === "private.test") return [{ address: "127.0.0.1", family: 4 }];
    return [];
  });

  assert.equal(await isPublicHost("public.test"), true);
  assert.equal(await isPublicHost("private.test"), false);
  assert.equal(counts.get("public.test"), 1);
  assert.equal(counts.get("private.test"), 1);

  // Just before private TTL expires: both remain cached.
  now += PRIVATE_HOST_TTL_MS - 1;
  assert.equal(await isPublicHost("public.test"), true);
  assert.equal(await isPublicHost("private.test"), false);
  assert.equal(counts.get("public.test"), 1);
  assert.equal(counts.get("private.test"), 1);

  // At private TTL boundary: private expires, public stays cached.
  now += 1;
  assert.equal(await isPublicHost("private.test"), false);
  assert.equal(await isPublicHost("public.test"), true);
  assert.equal(counts.get("private.test"), 2, "private entry must expire after PRIVATE_HOST_TTL_MS");
  assert.equal(counts.get("public.test"), 1, "public entry must still be cached");

  // Past public TTL: public expires and triggers a fresh lookup.
  now += PUBLIC_HOST_TTL_MS;
  assert.equal(await isPublicHost("public.test"), true);
  assert.equal(counts.get("public.test"), 2, "public entry must expire after PUBLIC_HOST_TTL_MS");
});

test("transient resolver errors bypass negative caching and recover immediately", async (t) => {
  let calls = 0;
  setHostResolver(async () => {
    calls += 1;
    if (calls === 1) throw new Error("EAI_AGAIN");
    return [{ address: "203.0.113.20", family: 4 }];
  });
  t.after(() => setHostResolver(null));

  assert.equal(await isPublicHost("flaky.test"), false);
  assert.equal(calls, 1);

  assert.equal(await isPublicHost("flaky.test"), true, "next call must recover immediately");
  assert.equal(calls, 2);
});

test("setHostResolver and resetHostCache clear cached entries and isolate in-flight lookups", async (t) => {
  let calls = 0;
  setHostResolver(async () => {
    calls += 1;
    return [{ address: "203.0.113.30", family: 4 }];
  });
  t.after(() => setHostResolver(null));

  assert.equal(await isPublicHost("swap.test"), true);
  assert.equal(calls, 1);

  resetHostCache();
  assert.equal(await isPublicHost("swap.test"), true);
  assert.equal(calls, 2, "resetHostCache must clear cached entries");

  // Swapping the resolver immediately clears the cache so the new answer takes effect.
  setHostResolver(async () => [{ address: "10.0.0.1", family: 4 }]);
  assert.equal(await isPublicHost("swap.test"), false, "setHostResolver must invalidate cache immediately");

  // An in-flight lookup from an older resolver must not overwrite the cache after setHostResolver.
  let releaseOld!: () => void;
  const oldGate = new Promise<void>((resolve) => {
    releaseOld = resolve;
  });
  setHostResolver(async () => {
    await oldGate;
    return [{ address: "203.0.113.40", family: 4 }];
  });
  const stalePromise = isPublicHost("race.test");

  setHostResolver(async () => [{ address: "127.0.0.1", family: 4 }]);
  releaseOld();
  assert.equal(await stalePromise, true);
  assert.equal(await isPublicHost("race.test"), false, "stale in-flight result must not pollute new cache");
});

test("literal IPs stay synchronous and never invoke the resolver or pollute the cache", async (t) => {
  let calls = 0;
  setHostResolver(async () => {
    calls += 1;
    return [{ address: "203.0.113.50", family: 4 }];
  });
  t.after(() => setHostResolver(null));

  assert.equal(await isPublicHost("203.0.113.9"), true);
  assert.equal(await isPublicHost("127.0.0.1"), false);
  assert.equal(await isPublicHost("[2606:4700::1111]"), true);
  assert.equal(await isPublicHost("[::1]"), false);
  assert.equal(calls, 0, "IP literals must not invoke DNS resolver");
});

test("host cache enforces MAX_HOST_CACHE_ENTRIES by evicting oldest entries when full", async (t) => {
  const counts = new Map<string, number>();
  setHostResolver(async (hostname) => {
    counts.set(hostname, (counts.get(hostname) ?? 0) + 1);
    return [{ address: "203.0.113.60", family: 4 }];
  });
  t.after(() => setHostResolver(null));

  for (let i = 0; i < MAX_HOST_CACHE_ENTRIES + 5; i += 1) {
    assert.equal(await isPublicHost(`host-${i}.test`), true);
  }

  // Oldest entry (host-0.test) was evicted when cache exceeded MAX_HOST_CACHE_ENTRIES.
  assert.equal(await isPublicHost("host-0.test"), true);
  assert.equal(counts.get("host-0.test"), 2, "evicted oldest host must be resolved again");

  // Most recent entry stays cached.
  const newest = `host-${MAX_HOST_CACHE_ENTRIES + 4}.test`;
  assert.equal(await isPublicHost(newest), true);
  assert.equal(counts.get(newest), 1, "newest host must remain cached");
});
