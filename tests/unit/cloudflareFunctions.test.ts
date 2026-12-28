import test from "node:test";
import assert from "node:assert/strict";
import {
  edgeCorsFor,
  edgeDisguisedMediaType,
  edgeFetchUpstream,
  edgeRewritePlaylist,
  edgeTargetUrl,
  isPrivateIpLiteral,
} from "../../functions/api/_shared";
import { onRequest as healthHandler } from "../../functions/api/health";
import {
  EDGE_MAX_BUFFERED_BYTES,
  EDGE_MAX_BYTES,
  onRequest as mediaHandler,
} from "../../functions/api/media";
import {
  onRequest as sourceHandler,
  verifyPlayablePlaylist,
} from "../../functions/api/source";

test("Cloudflare Edge SSRF guards block private IPs, metadata endpoints, HTTP, and rebinding hosts", () => {
  assert.equal(isPrivateIpLiteral("127.0.0.1"), true);
  assert.equal(isPrivateIpLiteral("169.254.169.254"), true);
  assert.equal(isPrivateIpLiteral("10.0.0.5"), true);
  assert.equal(isPrivateIpLiteral("192.168.1.1"), true);
  assert.equal(isPrivateIpLiteral("::1"), true);
  assert.equal(isPrivateIpLiteral("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateIpLiteral("1.1.1.1"), false);

  assert.equal(edgeTargetUrl("https://cdn.example.com/seg1.ts")?.hostname, "cdn.example.com");
  assert.equal(edgeTargetUrl("http://cdn.example.com/seg1.ts"), null);
  assert.equal(edgeTargetUrl("https://localhost/secret"), null);
  assert.equal(edgeTargetUrl("https://metadata.google.internal/computeMetadata"), null);
  assert.equal(edgeTargetUrl("https://127.0.0.1.nip.io/ssrf"), null);
  assert.equal(edgeTargetUrl("https://169.254.169.254/latest/meta-data/"), null);
});

test("Cloudflare Edge CORS permits same-origin or allowlisted origins and rejects others", () => {
  const sameOrigin = new Request("https://otaku.pages.dev/api/health", {
    headers: { origin: "https://otaku.pages.dev" },
  });
  assert.equal(edgeCorsFor(sameOrigin), "https://otaku.pages.dev");

  const crossOrigin = new Request("https://otaku.pages.dev/api/health", {
    headers: { origin: "https://evil.example" },
  });
  assert.equal(edgeCorsFor(crossOrigin), "null");
  assert.equal(
    edgeCorsFor(crossOrigin, { ALLOWED_RELAY_ORIGINS: "https://evil.example" }),
    "https://evil.example"
  );

  const capacitorOrigin = new Request("https://otaku.pages.dev/api/media", {
    headers: { origin: "https://localhost" },
  });
  assert.equal(edgeCorsFor(capacitorOrigin), "https://localhost");

  const iosCapacitorOrigin = new Request("https://otaku.pages.dev/api/media", {
    headers: { origin: "capacitor://localhost" },
  });
  assert.equal(edgeCorsFor(iosCapacitorOrigin), "capacitor://localhost");
});

test("Cloudflare Pages /functions/api/media responds 204 to Capacitor OPTIONS preflight", async () => {
  const res = await mediaHandler({
    request: new Request("https://otaku.pages.dev/api/media", {
      method: "OPTIONS",
      headers: { origin: "https://localhost" },
    }),
    env: {},
  });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("access-control-allow-origin"), "https://localhost");
  assert.match(res.headers.get("access-control-allow-headers") ?? "", /Range/i);
});

test("Cloudflare Pages /functions/api/health returns edge metadata JSON", async () => {
  const res = await healthHandler({
    request: new Request("https://otaku.pages.dev/api/health"),
    env: {},
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; runtime: string; streaming: boolean };
  assert.equal(body.ok, true);
  assert.equal(body.runtime, "cloudflare-pages");
  assert.equal(body.streaming, true);
});

test("Cloudflare Pages /functions/api/media blocks private URLs with 400", async () => {
  const res = await mediaHandler({
    request: new Request("https://otaku.pages.dev/api/media?u=https://127.0.0.1/secret.ts"),
    env: {},
  });
  assert.equal(res.status, 400);
});

test("edgeFetchUpstream aborts on timeout, cancels first.body, and retries transient 503 once", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  // 1. Timeout aborts hanging fetch
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    assert.ok(init?.signal instanceof AbortSignal, "edgeFetchUpstream must pass AbortSignal");
    return new Promise<Response>((_resolve, reject) => {
      const keepAlive = setTimeout(() => reject(new Error("test timeout")), 500);
      init.signal!.addEventListener(
        "abort",
        () => {
          clearTimeout(keepAlive);
          reject(init.signal!.reason);
        },
        { once: true }
      );
    });
  }) as unknown as typeof fetch;

  await assert.rejects(
    () => edgeFetchUpstream(new URL("https://cdn.example.com/hang.ts"), { timeoutMs: 40 }),
    /TimeoutError|AbortError|aborted/i
  );

  // 2. Cancels first.body and retries transient 503 once
  let cancelled = false;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(
        new ReadableStream<Uint8Array>({
          cancel() {
            cancelled = true;
          },
        }),
        { status: 503 }
      );
    }
    return new Response(new Uint8Array([0x47, 7]), { status: 200 });
  }) as unknown as typeof fetch;

  const res = await edgeFetchUpstream(new URL("https://cdn.example.com/seg.ts"));
  assert.equal(res.status, 200);
  assert.equal(calls, 2);
  assert.equal(cancelled, true);
});

test("Cloudflare Pages /functions/api/media sniffs disguised HTML prefix before streaming and enforces buffered cap", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  // 1. Disguised HTML MPEG-TS streams cleanly as video/mp2t
  const ts1 = new Uint8Array(2048);
  ts1[0] = 0x47;
  ts1[188] = 0x47;
  const ts2 = new Uint8Array(512);
  ts2.fill(0x55);
  globalThis.fetch = (async () => {
    let idx = 0;
    const chunks = [ts1, ts2];
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (idx < chunks.length) controller.enqueue(chunks[idx++]);
          else controller.close();
        },
      }),
      { headers: { "content-type": "text/html" } }
    );
  }) as unknown as typeof fetch;

  const mediaRes = await mediaHandler({
    request: new Request(
      "https://otaku.pages.dev/api/media?u=https%3A%2F%2Fcdn.example.com%2Fseg.html"
    ),
    env: {},
  });
  assert.equal(mediaRes.status, 200);
  assert.equal(mediaRes.headers.get("content-type"), "video/mp2t");
  const out = new Uint8Array(await mediaRes.arrayBuffer());
  assert.equal(out.byteLength, ts1.byteLength + ts2.byteLength);

  // 2. Oversized buffered playlist returns 413
  let oversizedCancelled = false;
  globalThis.fetch = (async () => {
    let sent = 0;
    const chunk = new Uint8Array(512 * 1024);
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent > EDGE_MAX_BUFFERED_BYTES + 1024 * 1024) {
            controller.close();
            return;
          }
          sent += chunk.byteLength;
          controller.enqueue(chunk);
        },
        cancel() {
          oversizedCancelled = true;
        },
      }),
      { headers: { "content-type": "application/vnd.apple.mpegurl" } }
    );
  }) as unknown as typeof fetch;

  const bigRes = await mediaHandler({
    request: new Request(
      "https://otaku.pages.dev/api/media?pl=1&u=https%3A%2F%2Fcdn.example.com%2Fhuge.m3u8"
    ),
    env: {},
  });
  assert.equal(bigRes.status, 413);
  assert.equal(oversizedCancelled, true);
});

test("Cloudflare Pages /functions/api/media enforces EDGE_MAX_BYTES on chunked streams without Content-Length", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  let cancelled = false;
  globalThis.fetch = (async () => {
    let sent = 0;
    const chunk = new Uint8Array(4 * 1024 * 1024);
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent > EDGE_MAX_BYTES + 8 * 1024 * 1024) {
            controller.close();
            return;
          }
          sent += chunk.byteLength;
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      }),
      { headers: { "content-type": "video/mp2t" } }
    );
  }) as unknown as typeof fetch;

  const res = await mediaHandler({
    request: new Request(
      "https://otaku.pages.dev/api/media?u=https%3A%2F%2Fcdn.example.com%2Fchunked-huge.ts"
    ),
    env: {},
  });
  assert.equal(res.status, 200);
  await assert.rejects(() => res.arrayBuffer(), /Stream exceeded maximum relay size/);
  assert.equal(cancelled, true, "oversized chunked upstream must be cancelled");
});

test("Cloudflare Pages /functions/api/source probes universal embed variants and candidate streams concurrently with abort on first hit", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  const waitWithSignal = (ms: number, signal?: AbortSignal | null) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new Error("aborted"));
        return;
      }
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(signal.reason ?? new Error("aborted"));
        },
        { once: true }
      );
    });

  const abortedUrls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    init?.signal?.addEventListener(
      "abort",
      () => {
        abortedUrls.push(url);
      },
      { once: true }
    );

    if (url.includes("server=flow")) {
      await waitWithSignal(400, init?.signal);
      return new Response(`<script>const s="https://cdn-edge-slow.test/never.m3u8";</script>`, { status: 200 });
    }
    if (url.includes("server=zuri")) {
      await waitWithSignal(15, init?.signal);
      return new Response(
        `<script>
          const s1 = "https://cdn-edge-slow.test/stalled.m3u8";
          const s2 = "https://cdn-edge-fast.test/winner.m3u8";
          const tracks = [
            {"file":"https://subs-edge.test/en.vtt","label":"English"},
            {"file":"https://127.0.0.1/blocked.vtt","label":"Blocked"}
          ];
        </script>`,
        { status: 200 }
      );
    }
    if (url === "https://cdn-edge-slow.test/stalled.m3u8") {
      await waitWithSignal(400, init?.signal);
      return new Response("Forbidden", { status: 403 });
    }
    if (url === "https://cdn-edge-fast.test/winner.m3u8") {
      await waitWithSignal(15, init?.signal);
      return new Response("#EXTM3U\n#EXT-X-VERSION:3\n", {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    }
    return new Response("Not Found", { status: 404 });
  }) as unknown as typeof fetch;

  const started = performance.now();
  const res = await sourceHandler({
    request: new Request(
      "https://otaku.pages.dev/api/source?h=https%3A%2F%2Fvidhawk.buzz&k=mal&id=21&ep=1&lang=sub"
    ),
    env: {},
  });
  const elapsed = performance.now() - started;

  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; playlist?: string; tracks?: { label: string }[] };
  assert.equal(body.ok, true);
  assert.equal(body.playlist, "https://cdn-edge-fast.test/winner.m3u8");
  assert.deepEqual(body.tracks?.map((tr) => tr.label), ["English"]);
  assert.ok(elapsed < 220, `expected concurrent edge resolution under 220ms, got ${Math.round(elapsed)}ms`);
  assert.ok(
    abortedUrls.some((u) => u.includes("server=flow")),
    "slow edge embed variant must be aborted on first playable hit"
  );
  assert.ok(
    abortedUrls.includes("https://cdn-edge-slow.test/stalled.m3u8"),
    "slow edge stream probe must be aborted on first playable hit"
  );
});

test("Cloudflare Pages /functions/api/media forwards Range/If-Range, relays 206 headers, and retries 429/500", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  const seenHeaders: Record<string, string>[] = [];
  let calls = 0;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls += 1;
    seenHeaders.push((init?.headers as Record<string, string>) ?? {});
    if (calls === 1) {
      return new Response("rate limited", { status: 429, headers: { "retry-after": "0" } });
    }
    return new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 206,
      headers: {
        "content-type": "video/mp4",
        "content-range": "bytes 0-3/100",
        "accept-ranges": "bytes",
        "content-length": "4",
      },
    });
  }) as unknown as typeof fetch;

  const res = await mediaHandler({
    request: new Request(
      "https://otaku.pages.dev/api/media?u=https%3A%2F%2Fcdn.example.com%2Fclip.mp4",
      { headers: { range: "bytes=0-3", "if-range": '"v1"' } }
    ),
    env: {},
  });

  assert.equal(calls, 2, "retried 429 upstream");
  assert.equal(seenHeaders[0]?.range, "bytes=0-3");
  assert.equal(seenHeaders[0]?.["if-range"], '"v1"');
  assert.equal(res.status, 206);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("content-range"), "bytes 0-3/100");
  assert.equal(res.headers.get("accept-ranges"), "bytes");
  assert.equal(res.headers.get("content-length"), "4");
  const bytes = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual([...bytes], [1, 2, 3, 4]);
});

test("edgeFetchUpstream separates header timeout from per-chunk stream idle timeout", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  // 1. Active stream exceeding headerTimeoutMs succeeds without aborting upstream
  let abortedActive = false;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    init?.signal?.addEventListener("abort", () => {
      abortedActive = true;
    });
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (let i = 0; i < 4; i += 1) {
          await new Promise((r) => setTimeout(r, 25));
          controller.enqueue(new Uint8Array([10 + i]));
        }
        controller.close();
      },
    });
    return new Response(stream, { headers: { "content-type": "video/mp2t" } });
  }) as unknown as typeof fetch;

  const active = await edgeFetchUpstream(new URL("https://cdn.example.com/slow-active.ts"), {
    headerTimeoutMs: 45,
    idleTimeoutMs: 120,
  });
  const activeBytes = new Uint8Array(await active.arrayBuffer());
  assert.deepEqual([...activeBytes], [10, 11, 12, 13]);
  assert.equal(abortedActive, false);

  // 2. Stalled stream aborts on idleTimeoutMs and cancels upstream
  let abortedStall = false;
  let cancelledStall = false;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    init?.signal?.addEventListener("abort", () => {
      abortedStall = true;
    });
    let first = true;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (first) {
          first = false;
          controller.enqueue(new Uint8Array([0x47]));
          return;
        }
        return new Promise<void>(() => {
          // Stall indefinitely
        });
      },
      cancel() {
        cancelledStall = true;
      },
    });
    return new Response(stream, { headers: { "content-type": "video/mp2t" } });
  }) as unknown as typeof fetch;

  const stalled = await edgeFetchUpstream(new URL("https://cdn.example.com/stalled.ts"), {
    headerTimeoutMs: 200,
    idleTimeoutMs: 50,
  });
  await assert.rejects(() => stalled.arrayBuffer(), /TimeoutError|stalled|idle timeout/i);
  assert.equal(abortedStall, true);
  assert.equal(cancelledStall, true);
});

test("Cloudflare Pages /functions/api/media enforces request-rate, byte-budget, KV shared store, and no-store on Range", async (t) => {
  const { resetMediaQuotas } = await import("../../src/server/mediaQuota");
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
    resetMediaQuotas();
  });

  // Mock Cloudflare KV namespace
  const kvMap = new Map<string, string>();
  let kvReads = 0;
  let kvWrites = 0;
  const mockKv = {
    async get(key: string, type?: "text" | "json") {
      kvReads += 1;
      const raw = kvMap.get(key);
      if (raw === undefined) return null;
      return type === "json" ? JSON.parse(raw) : raw;
    },
    async put(key: string, value: string) {
      kvWrites += 1;
      kvMap.set(key, value);
    },
  };

  resetMediaQuotas();
  globalThis.fetch = (async () =>
    new Response(new Uint8Array(600), {
      status: 200,
      headers: { "content-type": "video/mp2t", "content-length": "600" },
    })) as unknown as typeof fetch;

  const env = {
    MEDIA_QUOTA_KV: mockKv,
    MEDIA_RELAY_RATE_LIMIT: "2",
    MEDIA_RELAY_BYTE_BURST: "1000",
    MEDIA_RELAY_BYTE_REFILL_PER_MIN: "600",
  };

  // 1. First request succeeds and writes to KV; Range request gets Cache-Control: no-store
  const r1 = await mediaHandler({
    request: new Request(
      "https://otaku.pages.dev/api/media?u=https%3A%2F%2Fcdn.example.com%2Fseg1.ts",
      { headers: { "cf-connecting-ip": "203.0.113.55", range: "bytes=0-599" } }
    ),
    env,
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("cache-control"), "no-store");
  assert.equal(r1.headers.get("x-ratelimit-remaining"), "1");
  await r1.arrayBuffer();
  assert.ok(kvReads > 0 && kvWrites > 0, "Cloudflare KV shared store must be used when bound");

  // 2. Second 600-byte request from same IP exceeds remaining 400-byte budget -> 429
  const r2 = await mediaHandler({
    request: new Request(
      "https://otaku.pages.dev/api/media?u=https%3A%2F%2Fcdn.example.com%2Fseg2.ts",
      { headers: { "cf-connecting-ip": "203.0.113.55" } }
    ),
    env,
  });
  assert.equal(r2.status, 429);
  assert.equal(r2.headers.get("cache-control"), "no-store");
  assert.ok(Number(r2.headers.get("retry-after")) >= 1);

  // 3. Third request from same IP hits request-rate limit (burst 2) -> 429
  const r3 = await mediaHandler({
    request: new Request(
      "https://otaku.pages.dev/api/media?u=https%3A%2F%2Fcdn.example.com%2Fseg3.ts",
      { headers: { "cf-connecting-ip": "203.0.113.55" } }
    ),
    env,
  });
  assert.equal(r3.status, 429);

  // 4. Separate IP is unaffected and normal 200 gets cacheable header
  const other = await mediaHandler({
    request: new Request(
      "https://otaku.pages.dev/api/media?u=https%3A%2F%2Fcdn.example.com%2Fseg1.ts",
      { headers: { "cf-connecting-ip": "203.0.113.56" } }
    ),
    env,
  });
  assert.equal(other.status, 200);
  assert.equal(other.headers.get("cache-control"), "public, max-age=3600, s-maxage=3600");
  await other.arrayBuffer();
});

test("edgeRewritePlaylist adds pl=1 only to nested playlists and omits it on segments, keys, and map URIs", () => {
  const master = [
    "#EXTM3U",
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",URI="subs/en.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Japanese",URI="/audio/jpn?token=1"',
    '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=250000,URI="iframes/stream"',
    "#EXT-X-STREAM-INF:BANDWIDTH=1800000",
    "/uwu/variant/1080p?sig=abc",
    "#EXT-X-STREAM-INF:BANDWIDTH=800000",
    "720p/index.m3u8",
    "legacy/list.m3u",
  ].join("\n");

  const lines = edgeRewritePlaylist(master, new URL("https://cdn.example.com/show/master.m3u8")).split("\n");
  assert.match(
    lines[1],
    /URI="\/api\/media\?pl=1&u=https%3A%2F%2Fcdn\.example\.com%2Fshow%2Fsubs%2Fen\.m3u8"/
  );
  assert.match(
    lines[2],
    /URI="\/api\/media\?pl=1&u=https%3A%2F%2Fcdn\.example\.com%2Faudio%2Fjpn%3Ftoken%3D1"/
  );
  assert.match(
    lines[3],
    /URI="\/api\/media\?pl=1&u=https%3A%2F%2Fcdn\.example\.com%2Fshow%2Fiframes%2Fstream"/
  );
  assert.equal(
    lines[5],
    `/api/media?pl=1&u=${encodeURIComponent("https://cdn.example.com/uwu/variant/1080p?sig=abc")}`
  );
  assert.equal(
    lines[7],
    `/api/media?pl=1&u=${encodeURIComponent("https://cdn.example.com/show/720p/index.m3u8")}`
  );
  assert.equal(
    lines[8],
    `/api/media?pl=1&u=${encodeURIComponent("https://cdn.example.com/show/legacy/list.m3u")}`
  );

  const media = [
    "#EXTM3U",
    '#EXT-X-KEY:METHOD=AES-128,URI="keys/ep1.key"',
    '#EXT-X-MAP:URI="init/seg0.mp4"',
    "#EXTINF:6.0,",
    "seg-001.ts",
    "#EXTINF:6.0,",
    "seg-002.m4s",
  ].join("\n");

  const mediaLines = edgeRewritePlaylist(
    media,
    new URL("https://cdn.example.com/show/720p/index.m3u8")
  ).split("\n");
  assert.match(
    mediaLines[1],
    /URI="\/api\/media\?u=https%3A%2F%2Fcdn\.example\.com%2Fshow%2F720p%2Fkeys%2Fep1\.key"/
  );
  assert.match(
    mediaLines[2],
    /URI="\/api\/media\?u=https%3A%2F%2Fcdn\.example\.com%2Fshow%2F720p%2Finit%2Fseg0\.mp4"/
  );
  assert.equal(
    mediaLines[4],
    `/api/media?u=${encodeURIComponent("https://cdn.example.com/show/720p/seg-001.ts")}`
  );
  assert.equal(
    mediaLines[6],
    `/api/media?u=${encodeURIComponent("https://cdn.example.com/show/720p/seg-002.m4s")}`
  );
});

test("edgeDisguisedMediaType and /functions/api/media detect PNG/JPG-prefixed MPEG-TS within offsets 1..1024 and reject HTML", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  const makePrefixedTs = (header: number[], offset: number): Uint8Array<ArrayBuffer> => {
    const buf = new Uint8Array(offset + 564);
    buf.set(header, 0);
    buf[offset] = 0x47;
    buf[offset + 188] = 0x47;
    buf[offset + 376] = 0x47;
    return buf;
  };

  // PNG-prefixed MPEG-TS at offset 64
  const pngTs = makePrefixedTs([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 64);
  assert.equal(edgeDisguisedMediaType(pngTs.buffer as ArrayBuffer), "video/mp2t");

  // JPG-prefixed MPEG-TS at boundary offset 1024
  const jpgTs = makePrefixedTs([0xff, 0xd8, 0xff, 0xe0], 1024);
  assert.equal(edgeDisguisedMediaType(jpgTs.buffer as ArrayBuffer), "video/mp2t");

  // Beyond offset 1024 is not detected
  const tooDeepTs = makePrefixedTs([0x89, 0x50, 0x4e, 0x47], 1025);
  assert.equal(edgeDisguisedMediaType(tooDeepTs.buffer as ArrayBuffer), null);

  // Genuine HTML returns null
  const htmlBytes = new TextEncoder().encode("<!doctype html><html><body>Access denied</body></html>");
  assert.equal(edgeDisguisedMediaType(htmlBytes.buffer as ArrayBuffer), null);

  // End-to-end through /functions/api/media for PNG-prefixed MPEG-TS disguised as text/html
  globalThis.fetch = (async () =>
    new Response(pngTs, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })) as unknown as typeof fetch;

  const okRes = await mediaHandler({
    request: new Request("https://otaku.pages.dev/api/media?u=https%3A%2F%2Fcdn.example.com%2Fseg.html", {
      headers: { "cf-connecting-ip": "203.0.113.88" },
    }),
    env: {},
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get("content-type"), "video/mp2t");
  assert.equal((await okRes.arrayBuffer()).byteLength, pngTs.byteLength);

  // Genuine HTML still returns 415
  globalThis.fetch = (async () =>
    new Response(htmlBytes, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })) as unknown as typeof fetch;

  const blockedRes = await mediaHandler({
    request: new Request("https://otaku.pages.dev/api/media?u=https%3A%2F%2Fcdn.example.com%2Fpage.html", {
      headers: { "cf-connecting-ip": "203.0.113.89" },
    }),
    env: {},
  });
  assert.equal(blockedRes.status, 415);
});

test("Cloudflare Pages /functions/api/media streams progressive MP4 larger than 4 MiB without pl=1", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  const payloadSize = EDGE_MAX_BUFFERED_BYTES + 1024 * 1024; // 5 MiB > 4 MiB buffered cap
  globalThis.fetch = (async () => {
    const chunk = new Uint8Array(256 * 1024);
    let sent = 0;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= payloadSize) {
            controller.close();
            return;
          }
          const slice = chunk.subarray(0, Math.min(chunk.byteLength, payloadSize - sent));
          sent += slice.byteLength;
          controller.enqueue(slice);
        },
      }),
      {
        status: 200,
        headers: { "content-type": "video/mp4", "content-length": String(payloadSize) },
      }
    );
  }) as unknown as typeof fetch;

  const res = await mediaHandler({
    request: new Request("https://otaku.pages.dev/api/media?u=https%3A%2F%2Fcdn.example.com%2Fep1.mp4", {
      headers: { "cf-connecting-ip": "203.0.113.90" },
    }),
    env: {},
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "video/mp4");
  const out = await res.arrayBuffer();
  assert.equal(out.byteLength, payloadSize);
});

test("Cloudflare Pages verifyPlayablePlaylist follows up to two safe HTTPS redirects and validates the final manifest", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  // 1. 302 -> 200 #EXTM3U passes
  globalThis.fetch = (async (input: RequestInfo | URL) => {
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
    return new Response("Not Found", { status: 404 });
  }) as unknown as typeof fetch;
  assert.equal(await verifyPlayablePlaylist("https://cdn-a.test/start.m3u8"), true);

  // 2. Two redirects (302 -> 307 -> 206 #EXTM3U) passes
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "https://cdn-a.test/hop0.m3u8") {
      return new Response(null, { status: 302, headers: { location: "/hop1.m3u8" } });
    }
    if (url === "https://cdn-a.test/hop1.m3u8") {
      return new Response(null, { status: 307, headers: { location: "https://cdn-b.test/hop2.m3u8" } });
    }
    if (url === "https://cdn-b.test/hop2.m3u8") {
      return new Response("#EXTM3U\n#EXT-X-TARGETDURATION:6\n", {
        status: 206,
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    }
    return new Response("Not Found", { status: 404 });
  }) as unknown as typeof fetch;
  assert.equal(await verifyPlayablePlaylist("https://cdn-a.test/hop0.m3u8"), true);

  // 3. More than two redirects fails
  let hopCount = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    hopCount += 1;
    const url = String(input);
    if (url === "https://cdn-a.test/hop0.m3u8") {
      return new Response(null, { status: 302, headers: { location: "https://cdn-a.test/hop1.m3u8" } });
    }
    if (url === "https://cdn-a.test/hop1.m3u8") {
      return new Response(null, { status: 302, headers: { location: "https://cdn-a.test/hop2.m3u8" } });
    }
    if (url === "https://cdn-a.test/hop2.m3u8") {
      return new Response(null, { status: 302, headers: { location: "https://cdn-a.test/hop3.m3u8" } });
    }
    return new Response("#EXTM3U\n", { status: 200 });
  }) as unknown as typeof fetch;
  assert.equal(await verifyPlayablePlaylist("https://cdn-a.test/hop0.m3u8"), false);
  assert.equal(hopCount, 3, "must stop after initial request + 2 redirect hops");

  // 4. 3xx -> HTML error page fails
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "https://cdn-a.test/start.m3u8") {
      return new Response(null, { status: 302, headers: { location: "https://cdn-b.test/challenge" } });
    }
    return new Response("<!DOCTYPE html><html><body>Just a moment...</body></html>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }) as unknown as typeof fetch;
  assert.equal(await verifyPlayablePlaylist("https://cdn-a.test/start.m3u8"), false);

  // 5. 3xx -> non-200/206 status (403, 204) fails
  for (const status of [403, 404, 204]) {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://cdn-a.test/start.m3u8") {
        return new Response(null, { status: 302, headers: { location: "https://cdn-b.test/target.m3u8" } });
      }
      return new Response(status === 204 ? null : "error", { status });
    }) as unknown as typeof fetch;
    assert.equal(await verifyPlayablePlaylist("https://cdn-a.test/start.m3u8"), false, `status ${status} must fail`);
  }

  // 6. 3xx -> blocked private or HTTP host fails without fetching target
  const visited: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    visited.push(url);
    return new Response(null, { status: 302, headers: { location: "https://127.0.0.1/internal.m3u8" } });
  }) as unknown as typeof fetch;
  assert.equal(await verifyPlayablePlaylist("https://cdn-a.test/start.m3u8"), false);
  assert.deepEqual(visited, ["https://cdn-a.test/start.m3u8"]);
});

test("Cloudflare Pages /functions/api/source propagates thumbnails on single-host and mode=race responses", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/source")) {
      return Response.json({
        source: "https://cdn.example.com/edge/master.m3u8",
        tracks: [
          { file: "https://cdn.example.com/edge/en.vtt", label: "English", kind: "captions" },
          { file: "https://cdn.example.com/edge/thumbs.vtt", kind: "thumbnails" },
        ],
      });
    }
    if (url === "https://cdn.example.com/edge/master.m3u8") {
      return new Response("#EXTM3U\n#EXT-X-VERSION:3\n", {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const singleRes = await sourceHandler({
    request: new Request(
      "https://otaku.pages.dev/api/source?h=https%3A%2F%2Fmegavid.buzz&k=mal&id=21&ep=1&lang=sub"
    ),
    env: {},
  });
  assert.equal(singleRes.status, 200);
  const singleBody = (await singleRes.json()) as Record<string, unknown>;
  assert.equal(singleBody.ok, true);
  assert.equal(singleBody.thumbnails, "https://cdn.example.com/edge/thumbs.vtt");
  assert.deepEqual(singleBody.tracks, [{ url: "https://cdn.example.com/edge/en.vtt", label: "English" }]);

  const raceRes = await sourceHandler({
    request: new Request(
      "https://otaku.pages.dev/api/source?mode=race&mal=21&ep=1&lang=sub&pref=megavid"
    ),
    env: {},
  });
  assert.equal(raceRes.status, 200);
  const raceBody = (await raceRes.json()) as Record<string, unknown>;
  assert.equal(raceBody.ok, true);
  assert.equal(raceBody.thumbnails, "https://cdn.example.com/edge/thumbs.vtt");
});

test("Cloudflare Pages /functions/api/media rewrites redirected HLS playlists against the final redirected URL", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "https://cdn.example.com/entry/master.m3u8") {
      return new Response(null, {
        status: 302,
        headers: { location: "https://edge2.example.com/hls/v3/index.m3u8" },
      });
    }
    if (url === "https://edge2.example.com/hls/v3/index.m3u8") {
      return new Response("#EXTM3U\n#EXTINF:6,\nchunk0.ts\n", {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  const res = await mediaHandler({
    request: new Request(
      "https://otaku.pages.dev/api/media?pl=1&u=https%3A%2F%2Fcdn.example.com%2Fentry%2Fmaster.m3u8"
    ),
    env: {},
  });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(
    body,
    /\/api\/media\?u=https%3A%2F%2Fedge2\.example\.com%2Fhls%2Fv3%2Fchunk0\.ts/,
    "edge relay must resolve relative segments against final redirected URL"
  );
});
