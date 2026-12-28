import test from "node:test";
import assert from "node:assert/strict";
import handler, {
  CACHE_FRESH_MS,
  clearSourceCache,
  seedSourceCacheForTest,
  verifyPlayablePlaylist,
} from "../../api/source";
import { resetHostCache, setHostResolver } from "../../src/server/guard.js";

// The provider hosts are names; the guard resolves them. In tests they resolve
// publicly, and one of them resolves somewhere private on purpose.
setHostResolver(async (hostname) =>
  hostname === "hijacked.test" ? [{ address: "10.1.2.3", family: 4 }] : [{ address: "203.0.113.20", family: 4 }]
);

function fakeRes() {
  const state = { statusCode: 0, headers: {} as Record<string, string>, body: "" };
  return {
    state,
    get statusCode() {
      return state.statusCode;
    },
    set statusCode(value: number) {
      state.statusCode = value;
    },
    setHeader(key: string, value: string) {
      state.headers[key.toLowerCase()] = value;
    },
    end(body?: string) {
      state.body = body ?? "";
    },
  };
}

function withFetch(response: () => Response | Promise<Response>) {
  const seen: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    seen.push(String(input));
    return response();
  }) as unknown as typeof fetch;
  return {
    seen,
    restore() {
      globalThis.fetch = original;
    },
  };
}

const call = async (query: string) => {
  const res = fakeRes();
  await handler(
    { method: "GET", url: `/api/source?${query}`, headers: { host: "otaku.test" } } as any,
    res as any
  );
  return { res, body: res.state.body ? JSON.parse(res.state.body) : null };
};

test("only the documented hosts, ids and languages are asked", async () => {
  for (const query of [
    "h=https%3A%2F%2Fevil.test&k=mal&id=21&ep=1&lang=sub",
    "h=https%3A%2F%2Fmegaplay.buzz&k=manga&id=21&ep=1&lang=sub",
    "h=https%3A%2F%2Fmegaplay.buzz&k=mal&id=abc&ep=1&lang=sub",
    "h=https%3A%2F%2Fmegaplay.buzz&k=mal&id=21&ep=&lang=sub",
    "h=https%3A%2F%2Fmegaplay.buzz&k=mal&id=21&ep=1&lang=raw",
  ]) {
    const { res } = await call(query);
    assert.equal(res.state.statusCode, 400, query);
  }
});

test("the documented route is the one asked, with the id that was given", async (t) => {
  const stub = withFetch(() => Response.json({ source: "https://cdn.test/master.m3u8", tracks: [] }));
  t.after(() => stub.restore());

  const { body } = await call("h=https%3A%2F%2Fmegaplay.buzz&k=ani&id=16498&ep=2&lang=dub");
  assert.deepEqual(stub.seen, ["https://megaplay.buzz/api/ani/16498/2/dub"]);
  assert.equal(body.ok, true);
  assert.equal(body.playlist, "https://cdn.test/master.m3u8");
});

test("a 404 is 'missing' — the one answer worth moving on for", async (t) => {
  const stub = withFetch(() => new Response("gone", { status: 404 }));
  t.after(() => stub.restore());
  const { body } = await call("h=https%3A%2F%2Fmegaplay.buzz&k=mal&id=21&ep=9999&lang=sub");
  assert.deepEqual(body, { ok: false, reason: "missing" });
});

test("a 200 with nothing playable in it is not called missing", async (t) => {
  const stub = withFetch(() => Response.json({ error: "rate limited" }));
  t.after(() => stub.restore());
  const { body } = await call("h=https%3A%2F%2Fmegaplay.buzz&k=mal&id=21&ep=1&lang=sub");
  assert.deepEqual(body, { ok: false, reason: "unavailable" }, "the page is still worth trying");
});

test("a refusal upstream is reported as unavailable, never as an empty episode", async (t) => {
  const stub = withFetch(() => new Response("no", { status: 403 }));
  t.after(() => stub.restore());
  const { body } = await call("h=https%3A%2F%2Fmegaplay.buzz&k=mal&id=21&ep=1&lang=sub");
  assert.deepEqual(body, { ok: false, reason: "unavailable" });
});


test("a provider host that resolves privately is never fetched, and is not called missing", async (t) => {
  // The host is on the fixed list, but DNS belongs to whoever runs it: a
  // hijacked or misconfigured record must not turn this into a LAN fetcher.
  setHostResolver(async () => [{ address: "10.1.2.3", family: 4 }]);
  let asked = 0;
  const stub = withFetch(() => {
    asked += 1;
    return Response.json({ source: "https://cdn.test/master.m3u8" });
  });
  t.after(() => {
    stub.restore();
    setHostResolver(async () => [{ address: "203.0.113.20", family: 4 }]);
  });

  const { res, body } = await call("h=https%3A%2F%2Fmegaplay.buzz&k=mal&id=21&ep=1&lang=sub");
  assert.equal(res.state.statusCode, 200);
  assert.equal(body.ok, false);
  assert.equal(body.reason, "unavailable", "a guess, not the fact 'missing'");
  assert.equal(asked, 0, "no connection was made");
});

test("the answer is private, because it names a CDN URL", async (t) => {
  const stub = withFetch(() => Response.json({ source: "https://cdn.test/master.m3u8" }));
  t.after(() => stub.restore());
  const { res } = await call("h=https%3A%2F%2Fmegaplay.buzz&k=mal&id=21&ep=1&lang=sub");
  assert.match(res.state.headers["cache-control"], /^private/);
});

test("verifyPlayablePlaylist follows up to 2 public HTTPS redirects and validates #EXTM3U", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  // 302 -> 200 with #EXTM3U passes
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url === "https://cdn-a.test/start.m3u8") {
      return new Response(null, { status: 302, headers: { location: "https://cdn-b.test/final.m3u8" } });
    }
    if (url === "https://cdn-b.test/final.m3u8") {
      return new Response("#EXTM3U\n#EXT-X-VERSION:3\n", {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  assert.equal(await verifyPlayablePlaylist("https://cdn-a.test/start.m3u8"), true);

  // 302 -> 403 fails
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url === "https://cdn-a.test/start.m3u8") {
      return new Response(null, { status: 302, headers: { location: "https://cdn-b.test/forbidden.m3u8" } });
    }
    return new Response("Forbidden", { status: 403 });
  }) as unknown as typeof fetch;
  assert.equal(await verifyPlayablePlaylist("https://cdn-a.test/start.m3u8"), false);

  // 302 -> 404 fails
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url === "https://cdn-a.test/start.m3u8") {
      return new Response(null, { status: 302, headers: { location: "https://cdn-b.test/missing.m3u8" } });
    }
    return new Response("Not Found", { status: 404 });
  }) as unknown as typeof fetch;
  assert.equal(await verifyPlayablePlaylist("https://cdn-a.test/start.m3u8"), false);

  // 302 -> 200 HTML challenge page fails
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url === "https://cdn-a.test/start.m3u8") {
      return new Response(null, { status: 302, headers: { location: "https://cdn-b.test/challenge" } });
    }
    return new Response("<!DOCTYPE html><html>Just a moment...</html>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }) as unknown as typeof fetch;
  assert.equal(await verifyPlayablePlaylist("https://cdn-a.test/start.m3u8"), false);

  // 302 -> private host (SSRF) fails without fetching private host
  setHostResolver(async (hostname) =>
    hostname === "hijacked.test" ? [{ address: "10.1.2.3", family: 4 }] : [{ address: "203.0.113.20", family: 4 }]
  );
  const visited: string[] = [];
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    visited.push(url);
    return new Response(null, { status: 302, headers: { location: "https://hijacked.test/internal.m3u8" } });
  }) as unknown as typeof fetch;
  assert.equal(await verifyPlayablePlaylist("https://cdn-a.test/start.m3u8"), false);
  assert.deepEqual(visited, ["https://cdn-a.test/start.m3u8"]);

  // >2 redirects fails
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.endsWith("/hop0")) return new Response(null, { status: 302, headers: { location: "https://cdn-a.test/hop1" } });
    if (url.endsWith("/hop1")) return new Response(null, { status: 302, headers: { location: "https://cdn-a.test/hop2" } });
    if (url.endsWith("/hop2")) return new Response(null, { status: 302, headers: { location: "https://cdn-a.test/hop3" } });
    return new Response("#EXTM3U\n", { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } });
  }) as unknown as typeof fetch;
  assert.equal(await verifyPlayablePlaylist("https://cdn-a.test/hop0"), false);
});

test("sourceCache evicts expired signed URLs past the freshness window and replaces them via fresh extraction", async (t) => {
  clearSourceCache();
  const original = globalThis.fetch;
  t.after(() => {
    clearSourceCache();
    globalThis.fetch = original;
  });

  const staleAt = Date.now() - CACHE_FRESH_MS - 5_000;
  seedSourceCacheForTest(
    "https://megavid.buzz|mal|21|77|sub",
    {
      ok: true,
      source: { playlist: "https://cdn-old.test/expired.m3u8", tracks: [] },
    },
    { at: staleAt, verifiedAt: staleAt }
  );

  const calls: string[] = [];
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    calls.push(url);
    if (url === "https://cdn-old.test/expired.m3u8") {
      return new Response("Expired token", { status: 403 });
    }
    if (url === "https://megavid.buzz/mal/21/77/sub/source") {
      return Response.json({ source: "https://cdn-new.test/live.m3u8", tracks: [] });
    }
    if (url === "https://cdn-new.test/live.m3u8") {
      return new Response("#EXTM3U\n#EXT-X-VERSION:3\n", {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    }
    return new Response("Not Found", { status: 404 });
  }) as unknown as typeof fetch;

  const { body } = await call("h=https%3A%2F%2Fmegavid.buzz&k=mal&id=21&ep=77&lang=sub&fast=1");
  assert.equal(body.ok, true);
  assert.equal(body.playlist, "https://cdn-new.test/live.m3u8");
  assert.ok(calls.includes("https://cdn-old.test/expired.m3u8"), "probed stale cached URL");
  assert.ok(calls.includes("https://megavid.buzz/mal/21/77/sub/source"), "re-extracted after evicting dead URL");
});

test("single-source lookups attach an AbortSignal timeout on both standard and fast paths", async (t) => {
  clearSourceCache();
  const signals: (AbortSignal | undefined)[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: any, init: any) => {
    signals.push(init?.signal);
    return Response.json({ source: "https://cdn.test/master.m3u8", tracks: [] });
  }) as unknown as typeof fetch;
  t.after(() => {
    clearSourceCache();
    globalThis.fetch = original;
  });

  await call("h=https%3A%2F%2Fmegaplay.buzz&k=mal&id=21&ep=1&lang=sub");
  await call("h=https%3A%2F%2Fmegaplay.buzz&k=mal&id=21&ep=1&lang=sub&fast=1");
  assert.ok(signals.length >= 2, "both paths called fetch");
  for (const sig of signals) {
    assert.ok(sig instanceof AbortSignal, "each upstream fetch received a timeout AbortSignal");
  }
});

function waitWithSignal(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const timer = setTimeout(resolve, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

test("resolveUniversalProvider probes embed variants and candidate streams concurrently and aborts slower siblings", async (t) => {
  clearSourceCache();
  const original = globalThis.fetch;
  setHostResolver(async (hostname) =>
    hostname === "hijacked.test" ? [{ address: "10.1.2.3", family: 4 }] : [{ address: "203.0.113.20", family: 4 }]
  );
  t.after(() => {
    clearSourceCache();
    globalThis.fetch = original;
  });

  const abortedUrls: string[] = [];
  const fetchedUrls: string[] = [];
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = String(input);
    fetchedUrls.push(url);
    init?.signal?.addEventListener("abort", () => {
      abortedUrls.push(url);
    }, { once: true });

    // First embed variant stalls (would exceed test threshold if sequential)
    if (url.includes("server=flow")) {
      await waitWithSignal(400, init?.signal);
      return new Response(`<script>const s="https://cdn-flow.test/never.m3u8";</script>`, { status: 200 });
    }
    // Second embed variant returns fast with a stalling first stream and a fast second stream
    if (url.includes("server=zuri")) {
      await waitWithSignal(15, init?.signal);
      return new Response(
        `<script>
          const s1 = "https://cdn-slow.test/stalled.m3u8";
          const s2 = "https://cdn-fast.test/winner.m3u8";
        </script>`,
        { status: 200 }
      );
    }
    if (url === "https://cdn-slow.test/stalled.m3u8") {
      await waitWithSignal(400, init?.signal);
      return new Response("Forbidden", { status: 403 });
    }
    if (url === "https://cdn-fast.test/winner.m3u8") {
      await waitWithSignal(15, init?.signal);
      return new Response("#EXTM3U\n#EXT-X-VERSION:3\n", {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    }
    return new Response("Not Found", { status: 404 });
  }) as unknown as typeof fetch;

  const started = performance.now();
  const { body } = await call("h=https%3A%2F%2Fvidhawk.buzz&k=mal&id=21&ep=11&lang=sub&fast=1");
  const elapsed = performance.now() - started;

  assert.equal(body.ok, true);
  assert.equal(body.playlist, "https://cdn-fast.test/winner.m3u8");
  assert.ok(elapsed < 220, `expected concurrent resolution well under 220ms, got ${Math.round(elapsed)}ms`);
  assert.ok(
    abortedUrls.some((u) => u.includes("server=flow")),
    "slow sibling embed variant must be aborted on first playable hit"
  );
  assert.ok(
    abortedUrls.includes("https://cdn-slow.test/stalled.m3u8"),
    "slow sibling candidate stream must be aborted on first playable hit"
  );
});

test("resolveUniversalProvider probes nested embeds concurrently only after direct streams fail and aborts slower nested sibling", async (t) => {
  clearSourceCache();
  const original = globalThis.fetch;
  setHostResolver(async () => [{ address: "203.0.113.20", family: 4 }]);
  t.after(() => {
    clearSourceCache();
    globalThis.fetch = original;
  });

  const abortedUrls: string[] = [];
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = String(input);
    init?.signal?.addEventListener("abort", () => {
      abortedUrls.push(url);
    }, { once: true });

    if (url.startsWith("https://babastream.top/embed/")) {
      return new Response(
        `<script>
          const broken = "https://cdn-dead.test/bad.m3u8";
          const n1 = "https://megavid.buzz/embed/slow";
          const n2 = "https://kuroko.cc/embed/fast";
        </script>`,
        { status: 200 }
      );
    }
    if (url === "https://cdn-dead.test/bad.m3u8") {
      return new Response("Gone", { status: 404 });
    }
    // First nested provider stalls
    if (url.startsWith("https://megavid.buzz/")) {
      await waitWithSignal(400, init?.signal);
      return Response.json({ source: "https://cdn-mv.test/slow.m3u8", tracks: [] });
    }
    // Second nested provider resolves quickly
    if (url.startsWith("https://kuroko.cc/index.php")) {
      await waitWithSignal(15, init?.signal);
      return Response.json({
        servers: [{ type: "sub", isM3U8: true, url: "https://cdn-kuroko.test/nested.m3u8", subs: [] }],
      });
    }
    if (url === "https://cdn-kuroko.test/nested.m3u8") {
      return new Response("#EXTM3U\n#EXT-X-VERSION:3\n", {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    }
    return new Response("Not Found", { status: 404 });
  }) as unknown as typeof fetch;

  const started = performance.now();
  const { body } = await call("h=https%3A%2F%2Fbabastream.top&k=ani&id=21&ep=12&lang=sub&fast=1");
  const elapsed = performance.now() - started;

  assert.equal(body.ok, true);
  assert.equal(body.playlist, "https://cdn-kuroko.test/nested.m3u8");
  assert.ok(elapsed < 220, `expected concurrent nested fallback under 220ms, got ${Math.round(elapsed)}ms`);
  assert.ok(
    abortedUrls.some((u) => u.startsWith("https://megavid.buzz/")),
    "slow nested embed sibling must be aborted on first playable hit"
  );
});

test("resolveKuroko and resolveUniversalProvider validate subtitle tracks in parallel, deduplicate DNS lookups per host, and preserve track order", async (t) => {
  clearSourceCache();
  const original = globalThis.fetch;
  const hostCounts = new Map<string, number>();
  setHostResolver(async (hostname) => {
    hostCounts.set(hostname, (hostCounts.get(hostname) ?? 0) + 1);
    await waitWithSignal(25);
    return hostname === "hijacked.test"
      ? [{ address: "10.1.2.3", family: 4 }]
      : [{ address: "203.0.113.20", family: 4 }];
  });
  t.after(() => {
    clearSourceCache();
    globalThis.fetch = original;
    setHostResolver(async (hostname) =>
      hostname === "hijacked.test" ? [{ address: "10.1.2.3", family: 4 }] : [{ address: "203.0.113.20", family: 4 }]
    );
  });

  // 1. Kuroko with 6 tracks across 3 hostnames (1 private, 2 public repeated)
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.includes("kuroko.cc/index.php")) {
      return Response.json({
        servers: [
          {
            type: "sub",
            isM3U8: true,
            url: "https://cdn-k.test/master.m3u8",
            subs: [
              { url: "https://subs-a.test/en.vtt", label: "English" },
              { url: "https://subs-b.test/es.vtt", label: "Spanish" },
              { url: "https://hijacked.test/evil.vtt", label: "Blocked" },
              { url: "https://subs-a.test/fr.vtt", label: "French" },
              { url: "https://subs-b.test/de.vtt", label: "German" },
              { url: "https://subs-a.test/jp.vtt", label: "Japanese" },
            ],
          },
        ],
      });
    }
    return new Response("#EXTM3U\n", {
      status: 200,
      headers: { "content-type": "application/vnd.apple.mpegurl" },
    });
  }) as unknown as typeof fetch;

  const kStart = performance.now();
  const kuroko = await call("h=https%3A%2F%2Fkuroko.cc&k=ani&id=21&ep=13&lang=sub&fast=1");
  const kElapsed = performance.now() - kStart;

  assert.equal(kuroko.body.ok, true);
  assert.deepEqual(
    kuroko.body.tracks.map((tr: { label: string }) => tr.label),
    ["English", "Spanish", "French", "German", "Japanese"]
  );
  assert.equal(hostCounts.get("subs-a.test"), 1, "subs-a.test DNS lookup deduplicated across 3 tracks");
  assert.equal(hostCounts.get("subs-b.test"), 1, "subs-b.test DNS lookup deduplicated across 2 tracks");
  assert.equal(hostCounts.get("hijacked.test"), 1, "private subtitle host checked once and filtered");
  assert.ok(kElapsed < 140, `Kuroko subtitle validation should run concurrently, got ${Math.round(kElapsed)}ms`);

  // 2. Universal provider with repeated subtitle hosts and private host
  hostCounts.clear();
  resetHostCache();
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.startsWith("https://babastream.top/embed/")) {
      return new Response(
        `<script>
          const stream = "https://cdn-u.test/live.m3u8";
          const tracks = [
            {"file":"https://subs-u1.test/en.vtt","label":"English"},
            {"file":"https://hijacked.test/bad.vtt","label":"Blocked"},
            {"file":"https://subs-u2.test/es.vtt","label":"Spanish"},
            {"file":"https://subs-u1.test/fr.vtt","label":"French"},
            {"file":"https://subs-u2.test/pt.vtt","label":"Portuguese"}
          ];
        </script>`,
        { status: 200 }
      );
    }
    if (url === "https://cdn-u.test/live.m3u8") {
      return new Response("#EXTM3U\n", {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    }
    return new Response("Not Found", { status: 404 });
  }) as unknown as typeof fetch;

  const uStart = performance.now();
  const uni = await call("h=https%3A%2F%2Fbabastream.top&k=ani&id=21&ep=14&lang=sub&fast=1");
  const uElapsed = performance.now() - uStart;

  assert.equal(uni.body.ok, true);
  assert.deepEqual(
    uni.body.tracks.map((tr: { label: string }) => tr.label),
    ["English", "Spanish", "French", "Portuguese"]
  );
  assert.equal(hostCounts.get("subs-u1.test"), 1, "universal subs-u1.test DNS lookup deduplicated");
  assert.equal(hostCounts.get("subs-u2.test"), 1, "universal subs-u2.test DNS lookup deduplicated");
  assert.equal(hostCounts.get("hijacked.test"), 1, "universal private subtitle host checked once and filtered");
  assert.ok(uElapsed < 140, `Universal subtitle validation should run concurrently, got ${Math.round(uElapsed)}ms`);
});

test("handleRace probes each warm cached candidate once on warm and pinned hits without re-invoking collectLiveCachedHits", async (t) => {
  clearSourceCache();
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  setHostResolver(async () => [{ address: "203.0.113.20", family: 4 }]);
  t.after(() => {
    clearSourceCache();
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
  });

  // Case 1: Warm race hit (2 cached entries older than CACHE_FRESH_MS)
  const baseNow = 1_750_000_000_000;
  let virtualNow = baseNow;
  Date.now = () => virtualNow;
  const staleAt = baseNow - CACHE_FRESH_MS - 5_000;

  seedSourceCacheForTest(
    "https://megavid.buzz|mal|21|30|sub",
    { ok: true, source: { playlist: "https://cdn-warm1.test/a.m3u8", tracks: [] } },
    { at: staleAt, verifiedAt: staleAt }
  );
  seedSourceCacheForTest(
    "https://zokoanime.video|mal|21|30|sub",
    { ok: true, source: { playlist: "https://cdn-warm2.test/b.m3u8", tracks: [] } },
    { at: staleAt, verifiedAt: staleAt }
  );

  const warmProbes = new Map<string, number>();
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    warmProbes.set(url, (warmProbes.get(url) ?? 0) + 1);
    // Advance clock past CACHE_FRESH_MS after probing so any duplicate collectLiveCachedHits call would trigger another fetch!
    virtualNow += CACHE_FRESH_MS + 1;
    return new Response("#EXTM3U\n#EXT-X-VERSION:3\n", {
      status: 200,
      headers: { "content-type": "application/vnd.apple.mpegurl" },
    });
  }) as unknown as typeof fetch;

  const warmRes = await call("mode=race&mal=21&ep=30&lang=sub");
  assert.equal(warmRes.body.ok, true);
  assert.equal(warmRes.body.playlist, "https://cdn-warm1.test/a.m3u8");
  assert.equal(warmRes.body.backups.length, 1);
  assert.equal(warmRes.body.backups[0].playlist, "https://cdn-warm2.test/b.m3u8");
  assert.equal(warmProbes.get("https://cdn-warm1.test/a.m3u8"), 1, "warm winner probed exactly once");
  assert.equal(warmProbes.get("https://cdn-warm2.test/b.m3u8"), 1, "warm backup probed exactly once");

  // Case 2: Pinned cache hit (pref=zoko with megavid also warm in cache)
  clearSourceCache();
  virtualNow = baseNow;
  seedSourceCacheForTest(
    "https://zokoanime.video|mal|21|31|sub",
    { ok: true, source: { playlist: "https://cdn-pin.test/pinned.m3u8", tracks: [] } },
    { at: staleAt, verifiedAt: staleAt }
  );
  seedSourceCacheForTest(
    "https://megavid.buzz|mal|21|31|sub",
    { ok: true, source: { playlist: "https://cdn-other.test/backup.m3u8", tracks: [] } },
    { at: staleAt, verifiedAt: staleAt }
  );

  const pinnedProbes = new Map<string, number>();
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    pinnedProbes.set(url, (pinnedProbes.get(url) ?? 0) + 1);
    virtualNow += CACHE_FRESH_MS + 1;
    return new Response("#EXTM3U\n#EXT-X-VERSION:3\n", {
      status: 200,
      headers: { "content-type": "application/vnd.apple.mpegurl" },
    });
  }) as unknown as typeof fetch;

  const pinRes = await call("mode=race&mal=21&ep=31&lang=sub&pref=zoko");
  assert.equal(pinRes.body.ok, true);
  assert.equal(pinRes.body.sourceId, "zoko");
  assert.equal(pinRes.body.playlist, "https://cdn-pin.test/pinned.m3u8");
  assert.equal(pinRes.body.backups.length, 1);
  assert.equal(pinRes.body.backups[0].playlist, "https://cdn-other.test/backup.m3u8");
  assert.equal(pinnedProbes.get("https://cdn-pin.test/pinned.m3u8"), 1, "pinned candidate probed exactly once");
  assert.equal(pinnedProbes.get("https://cdn-other.test/backup.m3u8"), 1, "cached standby backup probed exactly once");
});

test("api/source propagates thumbnails on single-host and mode=race payloads without breaking when absent", async (t) => {
  clearSourceCache();
  const stub = withFetch(() =>
    Response.json({
      source: "https://cdn.test/master.m3u8",
      tracks: [
        { file: "https://cdn.test/en.vtt", label: "English", kind: "captions" },
        { file: "https://cdn.test/thumbs.vtt", kind: "thumbnails" },
      ],
    })
  );
  t.after(() => {
    stub.restore();
    clearSourceCache();
  });

  const single = await call("h=https%3A%2F%2Fmegaplay.buzz&k=ani&id=16498&ep=7&lang=sub");
  assert.equal(single.body.ok, true);
  assert.equal(single.body.thumbnails, "https://cdn.test/thumbs.vtt");
  assert.deepEqual(single.body.tracks, [{ url: "https://cdn.test/en.vtt", label: "English" }]);

  // Seed warm race winner + backup with thumbnails
  const now = Date.now();
  seedSourceCacheForTest(
    "https://megavid.buzz|mal|21|42|sub",
    {
      ok: true,
      source: {
        playlist: "https://cdn-thumb.test/win.m3u8",
        tracks: [],
        thumbnails: "https://cdn-thumb.test/win-thumbs.vtt",
      },
    },
    { at: now, verifiedAt: now }
  );
  seedSourceCacheForTest(
    "https://zokoanime.video|mal|21|42|sub",
    {
      ok: true,
      source: {
        playlist: "https://cdn-thumb.test/bak.m3u8",
        tracks: [],
        thumbnails: "https://cdn-thumb.test/bak-thumbs.vtt",
      },
    },
    { at: now, verifiedAt: now }
  );

  const race = await call("mode=race&mal=21&ep=42&lang=sub&order=megavid,zoko");
  assert.equal(race.body.ok, true);
  assert.equal(race.body.thumbnails, "https://cdn-thumb.test/win-thumbs.vtt");
  assert.equal(race.body.backups[0]?.thumbnails, "https://cdn-thumb.test/bak-thumbs.vtt");
});


