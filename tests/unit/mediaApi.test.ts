import test from "node:test";
import assert from "node:assert/strict";
import handler, {
  fetchUpstream,
  MAX_BUFFERED_BYTES,
  MAX_BYTES,
  parseRetryAfterMs,
  refererFor,
  rewritePlaylist,
  targetUrl,
  upstreamHeaders,
} from "../../api/media";
import {
  DEFAULT_MEDIA_BURST_LIMIT,
  isPublicHost,
  resetHostCache,
  resetRateLimits,
  setHostResolver,
} from "../../src/server/guard.js";

/**
 * No test touches DNS. Every name the relay is asked about resolves to a
 * public address unless the test says otherwise, which is what makes the
 * address guard testable at all — the bug it exists for is a *name* that
 * resolves somewhere private.
 */
const PUBLIC_NAMES: Record<string, { address: string; family: number }[]> = {
  "cdn.test": [{ address: "203.0.113.9", family: 4 }],
  "megaplay.buzz": [{ address: "203.0.113.10", family: 4 }],
  "other.test": [{ address: "203.0.113.11", family: 4 }],
  "evil.127.0.0.1.nip.io": [{ address: "127.0.0.1", family: 4 }],
  "x.10.0.0.1.nip.io": [{ address: "10.0.0.1", family: 4 }],
  "metadata.google.internal": [{ address: "169.254.169.254", family: 4 }],
  "mixed.test": [
    { address: "203.0.113.12", family: 4 },
    { address: "127.0.0.1", family: 4 },
  ],
};
setHostResolver(async (hostname) => PUBLIC_NAMES[hostname] ?? []);
resetRateLimits();

/** The handler needs nothing from Node beyond these two shapes. */
function fakeRes() {
  const state = { statusCode: 0, headers: {} as Record<string, string>, body: undefined as any };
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
    end(body?: any) {
      state.body = body;
    },
  };
}

/** A request with the headers Node would hand the function. */
const request = (url: string, method = "GET", headers: Record<string, string> = {}) =>
  ({ method, url, headers: { host: "otaku.test", ...headers } }) as any;

function withFetch(response: () => Response | Promise<Response>) {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any) => {
    seen.push({ url: String(input), headers: init?.headers ?? {} });
    return response();
  }) as unknown as typeof fetch;
  return {
    seen,
    restore() {
      globalThis.fetch = original;
    },
  };
}

test("the relay only accepts public https targets", () => {
  assert.equal(targetUrl("https://cdn.test/a.ts")?.hostname, "cdn.test");
  assert.equal(targetUrl("http://cdn.test/a.ts"), null, "plain http is refused");
  assert.equal(targetUrl("https://localhost/a.ts"), null);
  assert.equal(targetUrl("https://127.0.0.1/a.ts"), null);
  assert.equal(targetUrl("https://192.168.1.5/a.ts"), null);
  assert.equal(targetUrl("https://10.0.0.2/a.ts"), null);
  assert.equal(targetUrl("https://172.20.1.1/a.ts"), null);
  assert.equal(targetUrl("https://169.254.169.254/latest"), null, "metadata endpoints stay unreachable");
  assert.equal(targetUrl("https://intranet/a.ts"), null);
  assert.equal(targetUrl("nonsense"), null);
  assert.equal(targetUrl(null), null);
});

test("the upstream request looks like the player asking for its own file", () => {
  assert.equal(refererFor(new URL("https://cdn.example.org/a.ts")), "https://megaplay.buzz/");
  assert.equal(refererFor(new URL("https://megaplay.buzz/stream/mal/1/2/sub")), "https://megaplay.buzz/");
  assert.equal(refererFor(new URL("https://ani.megaplay.su/mal/1/2/sub")), "https://ani.megaplay.su/");
  const headers = upstreamHeaders(new URL("https://cdn.example.org/a.ts"));
  assert.equal(headers.referer, "https://megaplay.buzz/");
  assert.match(headers["user-agent"], /Mozilla/);
});

test("a segment is relayed with bytes, type and an open origin", async (t) => {
  const stub = withFetch(
    () => new Response(new Uint8Array([0x47, 1, 2, 3]), { headers: { "content-type": "video/mp2t" } })
  );
  t.after(() => stub.restore());

  const res = fakeRes();
  await handler(request("/api/media?u=https%3A%2F%2Fcdn.test%2Fa.ts"), res as any);

  assert.equal(res.state.statusCode, 200);
  assert.equal(res.state.headers["content-type"], "video/mp2t");
  assert.equal(res.state.headers["access-control-allow-origin"], "*");
  assert.equal(res.state.headers["content-length"], "4");
  assert.deepEqual([...res.state.body], [0x47, 1, 2, 3]);
  assert.equal(stub.seen[0].url, "https://cdn.test/a.ts");
  assert.equal(stub.seen[0].headers.referer, "https://megaplay.buzz/");
});

test("the player's JSON answer and fake-extension segments pass through", async (t) => {
  // This is the live shape: the source endpoint answers 200 JSON, and the CDN
  // labels real MPEG-TS segments as images.
  const json = withFetch(
    () => new Response(JSON.stringify({ enc: "abc" }), { headers: { "content-type": "application/json" } })
  );
  t.after(() => json.restore());
  const source = fakeRes();
  await handler(request("/api/media?u=https%3A%2F%2Fmegaplay.buzz%2Fvideojs%2Fstream%2FgetSources%3Fid%3D1"), source as any);
  assert.equal(source.state.statusCode, 200);
  assert.equal(source.state.headers["cache-control"], "no-store");
  assert.match(String(source.state.body), /enc/);

  const image = withFetch(
    () => new Response(new Uint8Array([0x47, 9, 9]), { headers: { "content-type": "image/jpeg" } })
  );
  t.after(() => image.restore());
  const segment = fakeRes();
  await handler(request("/api/media?u=https%3A%2F%2Fcdn.test%2Fseg.jpg"), segment as any);
  assert.equal(segment.state.statusCode, 200);
  assert.equal(segment.state.headers["content-type"], "image/jpeg");
  assert.deepEqual([...segment.state.body], [0x47, 9, 9]);
});

test("an upstream body failure returns a relay error instead of Vercel's generic 500", async (t) => {
  const stub = withFetch(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("upstream socket closed"));
          },
        }),
        { headers: { "content-type": "application/json" } }
      )
  );
  const originalError = console.error;
  console.error = () => undefined;
  t.after(() => {
    stub.restore();
    console.error = originalError;
  });

  const res = fakeRes();
  await handler(
    request("/api/media?u=https%3A%2F%2Fmegaplay.buzz%2Fvideojs%2Fstream%2FgetSources%3Fid%3D179992"),
    res as any
  );

  assert.equal(res.state.statusCode, 502);
  assert.match(String(res.state.body), /Relay failed while handling the upstream response/);
  assert.match(String(res.state.body), /upstream socket closed/);
});

test("a playlist is relayed as text and never cached", async (t) => {
  const stub = withFetch(
    () =>
      new Response("#EXTM3U\n#EXTINF:6,\na.ts\n", {
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      })
  );
  t.after(() => stub.restore());

  const res = fakeRes();
  await handler(request("/api/media?u=https%3A%2F%2Fcdn.test%2Fm.m3u8"), res as any);
  assert.equal(res.state.statusCode, 200);
  assert.equal(res.state.headers["cache-control"], "no-store");
});

test("refusals are reported, not disguised as media", async (t) => {
  const bad = withFetch(() => new Response("nope", { status: 403, headers: { "content-type": "text/html" } }));
  t.after(() => bad.restore());
  const forbidden = fakeRes();
  await handler(request("/api/media?u=https%3A%2F%2Fcdn.test%2Fa.ts"), forbidden as any);
  assert.equal(forbidden.state.statusCode, 403);

  const html = withFetch(() => new Response("<html>err</html>", { headers: { "content-type": "text/html" } }));
  html.restore();
  const mocked = withFetch(
    () => new Response("<html>err</html>", { headers: { "content-type": "text/html" } })
  );
  t.after(() => mocked.restore());
  const wrongType = fakeRes();
  await handler(request("/api/media?u=https%3A%2F%2Fcdn.test%2Fa.ts"), wrongType as any);
  assert.equal(wrongType.state.statusCode, 415);
  assert.match(String(wrongType.state.body), /returned a page/);
});

test("disguised .html MPEG-TS segments pass through as video/mp2t with nosniff", async (t) => {
  const ts = new Uint8Array(376);
  ts[0] = 0x47;
  ts[188] = 0x47;
  const stub = withFetch(() => new Response(ts, { headers: { "content-type": "text/html" } }));
  t.after(() => stub.restore());

  const res = fakeRes();
  await handler(request("/api/media?u=https%3A%2F%2Fcdn.test%2Fseg-4-f1-v1-a1.html"), res as any);
  assert.equal(res.state.statusCode, 200);
  assert.equal(res.state.headers["content-type"], "video/mp2t");
  assert.equal(res.state.headers["x-content-type-options"], "nosniff");
  assert.equal(res.state.body.byteLength, 376);
});

test("only reads are served, and a bad target costs no upstream request", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response("");
  }) as unknown as typeof fetch;
  try {
    const post = fakeRes();
    await handler(request("/api/media?u=https%3A%2F%2Fcdn.test%2Fa.ts", "POST"), post as any);
    assert.equal(post.state.statusCode, 405);

    const blocked = fakeRes();
    await handler(request("/api/media?u=https%3A%2F%2F127.0.0.1%2Fa.ts"), blocked as any);
    assert.equal(blocked.state.statusCode, 400);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test("a host that refuses our referer gets one plain retry", async (t) => {
  let call = 0;
  const stub = withFetch((() => {
    call += 1;
    const headers = stub.seen[stub.seen.length - 1]?.headers ?? {};
    if (headers.referer) {
      return new Response("hotlink", { status: 403, headers: { "content-type": "text/html" } });
    }
    return new Response(new Uint8Array([0x47, 1]), { headers: { "content-type": "video/mp2t" } });
  }) as never);
  t.after(() => stub.restore());

  const res = fakeRes();
  await handler(request("/api/media?u=https%3A%2F%2Fcdn.test%2Fseg.ts"), res as any);

  assert.equal(res.state.statusCode, 200, "the second, plainer attempt is what counts");
  assert.equal(stub.seen.length, 2, "exactly one retry");
  assert.ok(stub.seen[0].headers.referer, "the first attempt speaks the player's dialect");
  assert.equal(stub.seen[1].headers.referer, undefined, "the retry names no referer");
  assert.equal(stub.seen[1].headers.origin, undefined, "and no origin");
  assert.equal(call, 2);
});

test("a host that refuses everyone is reported as a refusal, after the retry", async (t) => {
  const stub = withFetch(() => new Response("nope", { status: 403 }));
  t.after(() => stub.restore());
  const res = fakeRes();
  await handler(request("/api/media?u=https%3A%2F%2Fcdn.test%2Fseg.ts"), res as any);
  assert.equal(res.state.statusCode, 403);
  assert.equal(stub.seen.length, 2, "retried once, then believed");
});

test("a 404 is an answer, not a header problem: no second request", async (t) => {
  const stub = withFetch(() => new Response("gone", { status: 404 }));
  t.after(() => stub.restore());
  const res = fakeRes();
  await handler(request("/api/media?u=https%3A%2F%2Fcdn.test%2Fseg.ts"), res as any);
  assert.equal(res.state.statusCode, 404);
  assert.equal(stub.seen.length, 1, "one request, because the referer was not the problem");
});

test("a relayed playlist sends every URI back through the relay", () => {
  const master = [
    "#EXTM3U",
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",URI="subs/en.m3u8"',
    "#EXT-X-STREAM-INF:BANDWIDTH=1200000,SUBTITLES=\"subs\"",
    "720p/index.m3u8",
    "#EXT-X-STREAM-INF:BANDWIDTH=400000",
    "https://other.test/360p/index.m3u8",
    "",
  ].join("\n");

  const text = rewritePlaylist(master, new URL("https://cdn.test/show/master.m3u8"));
  const lines = text.split("\n");

  assert.equal(lines[0], "#EXTM3U", "the header is left alone");
  assert.match(
    lines[1],
    /URI="\/api\/media\?pl=1&u=https%3A%2F%2Fcdn\.test%2Fshow%2Fsubs%2Fen\.m3u8"/,
    "relative media playlist URI, absolutised with pl=1"
  );
  assert.match(lines[3], /^\/api\/media\?pl=1&u=/, "a variant playlist is relayed with pl=1");
  assert.equal(decodeURIComponent(lines[3].split("u=")[1]), "https://cdn.test/show/720p/index.m3u8");
  assert.match(lines[5], /^\/api\/media\?pl=1&u=/, "absolute variant playlist is relayed with pl=1");
  assert.equal(decodeURIComponent(lines[5].split("u=")[1]), "https://other.test/360p/index.m3u8", "already absolute stays absolute");
  assert.equal(lines[2], "#EXT-X-STREAM-INF:BANDWIDTH=1200000,SUBTITLES=\"subs\"", "tags that are not URIs keep their text");
  assert.equal(lines[4], "#EXT-X-STREAM-INF:BANDWIDTH=400000", "so does the next one");
  assert.equal(lines[6], "", "blank lines survive");
});

test("a playlist is only rewritten when the player asks for it (pl=1)", async (t) => {
  const stub = withFetch(
    () => new Response("#EXTM3U\n#EXTINF:6,\nhttps://cdn.test/seg.ts\n", { headers: { "content-type": "application/vnd.apple.mpegurl" } })
  );
  t.after(() => stub.restore());

  // The download pipeline: bytes as they are, URIs resolved by the caller.
  const raw = fakeRes();
  await handler({ method: "GET", url: "/api/media?u=https%3A%2F%2Fcdn.test%2Fm.m3u8" } as any, raw as any);
  assert.equal(raw.state.statusCode, 200);
  assert.match(String(raw.state.body), /https:\/\/cdn\.test\/seg\.ts/, "the CDN URL is left alone");
  assert.doesNotMatch(String(raw.state.body), /\/api\/media\?u=/, "and nothing is sent back through us");

  // The player: every URI comes back through the relay.
  const rewritten = fakeRes();
  await handler({ method: "GET", url: "/api/media?pl=1&u=https%3A%2F%2Fcdn.test%2Fm.m3u8" } as any, rewritten as any);
  assert.equal(rewritten.state.statusCode, 200);
  assert.equal(rewritten.state.headers["cache-control"], "no-store");
  assert.match(String(rewritten.state.body), /\/api\/media\?u=/, "the segment is relayed");
});

test("a relayed playlist answers as a playlist, never cached", async (t) => {
  const stub = withFetch(
    () => new Response("#EXTM3U\n#EXTINF:6,\na.ts\n", { headers: { "content-type": "application/vnd.apple.mpegurl" } })
  );
  t.after(() => stub.restore());

  const res = fakeRes();
  await handler(request("/api/media?pl=1&u=https%3A%2F%2Fcdn.test%2Fm.m3u8"), res as any);
  assert.equal(res.state.statusCode, 200);
  assert.match(String(res.state.headers["content-type"]), /mpegurl/);
  assert.equal(res.state.headers["cache-control"], "no-store");
  assert.match(String(res.state.body), /\/api\/media\?u=/, "the segment is relayed through us");
});

/* ── the guard that a hostname cannot get around ─────────────────────────── */

test("a public-looking name that resolves to loopback is refused", async () => {
  // The old guard was a string prefix, so this name walked straight through.
  assert.equal(await isPublicHost("evil.127.0.0.1.nip.io"), false);
  assert.equal(await isPublicHost("x.10.0.0.1.nip.io"), false);
  assert.equal(await isPublicHost("metadata.google.internal"), false);
  assert.equal(await isPublicHost("mixed.test"), false, "one internal answer is enough");
  assert.equal(await isPublicHost("cdn.test"), true);
  assert.equal(await isPublicHost("127.0.0.1"), false);
  assert.equal(await isPublicHost("[::ffff:127.0.0.1]"), false, "mapped loopback");
  assert.equal(await isPublicHost("[::1]"), false);
  assert.equal(await isPublicHost("[2606:4700::1111]"), true);
  assert.equal(await isPublicHost("203.0.113.9"), true, "a literal public address needs no DNS");
});

test("a name that resolves privately costs no upstream request", async () => {
  let asked = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    asked += 1;
    return new Response("");
  }) as unknown as typeof fetch;
  try {
    const res = fakeRes();
    await handler(
      request(`/api/media?u=${encodeURIComponent("https://evil.127.0.0.1.nip.io/a.ts")}`),
      res as any
    );
    assert.equal(res.state.statusCode, 400);
    assert.equal(asked, 0, "refused before the connection was made");
  } finally {
    globalThis.fetch = original;
  }
});

test("a redirect to a private address is not followed", async () => {
  const asked: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    asked.push(url);
    if (url === "https://cdn.test/redirect.ts") {
      return new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      });
    }
    return new Response(new Uint8Array([1]));
  }) as unknown as typeof fetch;
  try {
    const res = fakeRes();
    await handler(request(`/api/media?u=${encodeURIComponent("https://cdn.test/redirect.ts")}`), res as any);
    assert.equal(res.state.statusCode, 502, "the hop out is an upstream failure, not a fetch");
    assert.deepEqual(asked, ["https://cdn.test/redirect.ts"], "the private URL was never requested");
  } finally {
    globalThis.fetch = original;
  }
});

test("a redirect to another public host is followed, with the hop re-checked", async () => {
  const asked: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    asked.push(url);
    if (url === "https://cdn.test/moved.ts") {
      return new Response(null, { status: 301, headers: { location: "https://other.test/final.ts" } });
    }
    return new Response(new Uint8Array([9, 9]), { headers: { "content-type": "video/mp2t" } });
  }) as unknown as typeof fetch;
  try {
    const res = fakeRes();
    await handler(request(`/api/media?u=${encodeURIComponent("https://cdn.test/moved.ts")}`), res as any);
    assert.equal(res.state.statusCode, 200);
    assert.deepEqual(asked, ["https://cdn.test/moved.ts", "https://other.test/final.ts"]);
    assert.deepEqual([...res.state.body], [9, 9]);
  } finally {
    globalThis.fetch = original;
  }
});

test("a cross-origin caller that is not on the allowlist cannot read the answer", async () => {
  const stub = withFetch(() => new Response(new Uint8Array([1]), { headers: { "content-type": "video/mp2t" } }));
  try {
    const stranger = fakeRes();
    await handler(
      request(`/api/media?u=${encodeURIComponent("https://cdn.test/a.ts")}`, "GET", {
        origin: "https://someone-elses-site.test",
      }),
      stranger as any
    );
    assert.equal(stranger.state.headers["access-control-allow-origin"], "null");

    const own = fakeRes();
    await handler(
      request(`/api/media?u=${encodeURIComponent("https://cdn.test/a.ts")}`, "GET", {
        origin: "https://otaku.test",
      }),
      own as any
    );
    assert.equal(own.state.headers["access-control-allow-origin"], "https://otaku.test");

    const noOrigin = fakeRes();
    await handler(
      request(`/api/media?u=${encodeURIComponent("https://cdn.test/a.ts")}`),
      noOrigin as any
    );
    assert.equal(noOrigin.state.headers["access-control-allow-origin"], "*", "a <video> sends none");

    const capacitorAndroid = fakeRes();
    await handler(
      request(`/api/media?u=${encodeURIComponent("https://cdn.test/a.ts")}`, "GET", {
        origin: "https://localhost",
      }),
      capacitorAndroid as any
    );
    assert.equal(capacitorAndroid.state.headers["access-control-allow-origin"], "https://localhost");

    const preflight = fakeRes();
    await handler(
      request(`/api/media?u=${encodeURIComponent("https://cdn.test/a.ts")}`, "OPTIONS", {
        origin: "https://localhost",
      }),
      preflight as any
    );
    assert.equal(preflight.state.statusCode, 204);
    assert.equal(preflight.state.headers["access-control-allow-origin"], "https://localhost");
    assert.match(preflight.state.headers["access-control-allow-headers"] ?? "", /Range/i);
  } finally {
    stub.restore();
  }
});

test("one caller has a budget, and the answer says so", async () => {
  resetRateLimits();
  const realNow = Date.now;
  const fixedNow = realNow();
  Date.now = () => fixedNow;
  const stub = withFetch(() => new Response(new Uint8Array([1]), { headers: { "content-type": "video/mp2t" } }));
  try {
    const limit = Number(process.env.MEDIA_RELAY_RATE_LIMIT ?? DEFAULT_MEDIA_BURST_LIMIT);
    const headers = { "x-real-ip": "198.51.100.7" };
    for (let index = 0; index < limit; index += 1) {
      const ok = fakeRes();
      await handler(
        request(`/api/media?u=${encodeURIComponent("https://cdn.test/a.ts")}`, "GET", headers),
        ok as any
      );
      assert.equal(ok.state.statusCode, 200, `request ${index + 1} of ${limit}`);
    }
    const over = fakeRes();
    await handler(
      request(`/api/media?u=${encodeURIComponent("https://cdn.test/a.ts")}`, "GET", headers),
      over as any
    );
    assert.equal(over.state.statusCode, 429);
    assert.ok(Number(over.state.headers["retry-after"]) >= 1);

    // Another caller is unaffected: the budget is per client, not global.
    const neighbour = fakeRes();
    await handler(
      request(`/api/media?u=${encodeURIComponent("https://cdn.test/a.ts")}`, "GET", {
        "x-real-ip": "198.51.100.8",
      }),
      neighbour as any
    );
    assert.equal(neighbour.state.statusCode, 200);
  } finally {
    Date.now = realNow;
    stub.restore();
    resetRateLimits();
  }
});

test("302 redirects to https://localhost/ and https://169.254.169.254/ are blocked", async (t) => {
  for (const target of ["https://localhost/admin", "https://169.254.169.254/latest/meta-data/"]) {
    const asked: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      asked.push(url);
      if (url === "https://cdn.test/ssrf.ts") {
        return new Response(null, { status: 302, headers: { location: target } });
      }
      return new Response("secret");
    }) as unknown as typeof fetch;
    t.after(() => {
      globalThis.fetch = original;
    });

    const res = fakeRes();
    await handler(request(`/api/media?u=${encodeURIComponent("https://cdn.test/ssrf.ts")}`), res as any);
    assert.equal(res.state.statusCode, 502, `redirect to ${target} must fail`);
    assert.deepEqual(asked, ["https://cdn.test/ssrf.ts"], `${target} must never be fetched`);
    globalThis.fetch = original;
  }
});

test("fetchUpstream aborts hanging fetches on timeout and cancels first.body before 403 and 5xx retries", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  // 1. Timeout aborts a hanging fetch
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    assert.ok(init?.signal instanceof AbortSignal, "timeout signal must be attached");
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
    () => fetchUpstream(new URL("https://cdn.test/hang.ts"), { timeoutMs: 40 }),
    /TimeoutError|AbortError|aborted/i
  );

  // 2. Cancels first.body before 403 plain-header retry
  let cancelled403 = false;
  let calls403 = 0;
  globalThis.fetch = (async () => {
    calls403 += 1;
    if (calls403 === 1) {
      const stream = new ReadableStream<Uint8Array>({
        cancel() {
          cancelled403 = true;
        },
      });
      return new Response(stream, { status: 403 });
    }
    return new Response(new Uint8Array([0x47, 1]), { status: 200 });
  }) as unknown as typeof fetch;

  const ok403 = await fetchUpstream(new URL("https://cdn.test/403.ts"));
  assert.equal(ok403.status, 200);
  assert.equal(cancelled403, true, "first 403 body must be cancelled before retry");

  // 3. Retries transient 502 once with backoff and cancels first.body
  let cancelled502 = false;
  let calls502 = 0;
  globalThis.fetch = (async () => {
    calls502 += 1;
    if (calls502 === 1) {
      const stream = new ReadableStream<Uint8Array>({
        cancel() {
          cancelled502 = true;
        },
      });
      return new Response(stream, { status: 502 });
    }
    return new Response(new Uint8Array([0x47, 2]), { status: 200 });
  }) as unknown as typeof fetch;

  const ok502 = await fetchUpstream(new URL("https://cdn.test/502.ts"));
  assert.equal(ok502.status, 200);
  assert.equal(calls502, 2);
  assert.equal(cancelled502, true, "first 502 body must be cancelled before retry");
});

test("non-streaming buffered responses enforce tighter MAX_BUFFERED_BYTES cap and disguised HTML streams after prefix sniff", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  // 1. Oversized playlist exceeding MAX_BUFFERED_BYTES returns 413 and cancels upstream
  let oversizedCancelled = false;
  globalThis.fetch = (async () => {
    let sent = 0;
    const chunk = new Uint8Array(512 * 1024);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent > MAX_BUFFERED_BYTES + 1024 * 1024) {
          controller.close();
          return;
        }
        sent += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel() {
        oversizedCancelled = true;
      },
    });
    return new Response(stream, { headers: { "content-type": "application/vnd.apple.mpegurl" } });
  }) as unknown as typeof fetch;

  const tooBig = fakeRes();
  await handler(request("/api/media?pl=1&u=https%3A%2F%2Fcdn.test%2Fhuge.m3u8"), tooBig as any);
  assert.equal(tooBig.state.statusCode, 413);
  assert.equal(oversizedCancelled, true, "oversized buffered stream must be cancelled early");

  // 2. Disguised HTML MPEG-TS streams chunks via res.write after sniffing only a small prefix
  const tsChunk1 = new Uint8Array(2048);
  tsChunk1[0] = 0x47;
  tsChunk1[188] = 0x47;
  const tsChunk2 = new Uint8Array(1024);
  tsChunk2.fill(0xaa);
  globalThis.fetch = (async () => {
    let idx = 0;
    const chunks = [tsChunk1, tsChunk2];
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (idx < chunks.length) controller.enqueue(chunks[idx++]);
        else controller.close();
      },
    });
    return new Response(stream, { headers: { "content-type": "text/html" } });
  }) as unknown as typeof fetch;

  const written: Uint8Array[] = [];
  const streamRes = Object.assign(fakeRes(), {
    write(chunk: Uint8Array) {
      written.push(new Uint8Array(chunk));
      return true;
    },
  });
  await handler(request("/api/media?u=https%3A%2F%2Fcdn.test%2Fseg.html"), streamRes as any);
  assert.equal(streamRes.state.statusCode, 200);
  assert.equal(streamRes.state.headers["content-type"], "video/mp2t");
  const totalBytes = written.reduce((sum, c) => sum + c.byteLength, 0);
  assert.equal(totalBytes, tsChunk1.byteLength + tsChunk2.byteLength);
});

test("chunked streaming segments without Content-Length enforce MAX_BYTES and disguised HTML single-chunk overflow returns 413", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  // 1. Chunked binary stream without Content-Length exceeding MAX_BYTES destroys response & cancels upstream
  let streamCancelled = false;
  globalThis.fetch = (async () => {
    let sent = 0;
    const chunk = new Uint8Array(4 * 1024 * 1024);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent > MAX_BYTES + 8 * 1024 * 1024) {
          controller.close();
          return;
        }
        sent += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel() {
        streamCancelled = true;
      },
    });
    return new Response(stream, { headers: { "content-type": "video/mp2t" } });
  }) as unknown as typeof fetch;

  let destroyedError: Error | undefined;
  let bytesWritten = 0;
  const streamRes = Object.assign(fakeRes(), {
    write(chunk: Uint8Array) {
      bytesWritten += chunk.byteLength;
      return true;
    },
    destroy(err?: Error) {
      destroyedError = err;
    },
  });
  await handler(request("/api/media?u=https%3A%2F%2Fcdn.test%2Fchunked-huge.ts"), streamRes as any);
  assert.equal(streamCancelled, true, "oversized chunked stream must be cancelled");
  assert.ok(destroyedError, "response must be destroyed when streaming cap is exceeded");
  assert.ok(bytesWritten <= MAX_BYTES, "never writes more than MAX_BYTES");

  // 2. Non-streaming disguised HTML whose single prefix chunk exceeds MAX_BUFFERED_BYTES returns 413
  let prefixCancelled = false;
  globalThis.fetch = (async () => {
    const huge = new Uint8Array(MAX_BUFFERED_BYTES + 1);
    huge[0] = 0x47;
    huge[188] = 0x47;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(huge);
      },
      cancel() {
        prefixCancelled = true;
      },
    });
    return new Response(stream, { headers: { "content-type": "text/html" } });
  }) as unknown as typeof fetch;

  const nonStreamRes = fakeRes();
  await handler(request("/api/media?u=https%3A%2F%2Fcdn.test%2Fbig-prefix.html"), nonStreamRes as any);
  assert.equal(nonStreamRes.state.statusCode, 413);
  assert.equal(prefixCancelled, true);
});

test("non-redirecting /api/media resolves target host once even on cold cache, while keeping 400 private initial and 502 private redirect", async (t) => {
  const defaultResolver = async (hostname: string) => PUBLIC_NAMES[hostname] ?? [];
  const originalFetch = globalThis.fetch;
  t.after(() => {
    setHostResolver(defaultResolver);
    globalThis.fetch = originalFetch;
  });

  // Clearing the cache inside the resolver ensures this test fails if hop-0
  // deduplication in serveMedia -> fetchUpstream is ever reverted.
  const lookups: string[] = [];
  setHostResolver(async (hostname) => {
    lookups.push(hostname);
    resetHostCache();
    return PUBLIC_NAMES[hostname] ?? [];
  });

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "https://cdn.test/redirect-priv.ts") {
      return new Response(null, {
        status: 302,
        headers: { location: "https://evil.127.0.0.1.nip.io/secret.ts" },
      });
    }
    return new Response(new Uint8Array([0x47, 1, 2, 3]), {
      headers: { "content-type": "video/mp2t" },
    });
  }) as unknown as typeof fetch;

  // 1. Non-redirecting public request invokes resolveHost exactly once (not twice).
  const okRes = fakeRes();
  await handler(request(`/api/media?u=${encodeURIComponent("https://cdn.test/seg.ts")}`), okRes as any);
  assert.equal(okRes.state.statusCode, 200);
  assert.deepEqual(lookups, ["cdn.test"], "serveMedia must not re-run isPublicHost on hop 0");

  // 2. Private initial host still returns HTTP 400.
  lookups.length = 0;
  const privateRes = fakeRes();
  await handler(
    request(`/api/media?u=${encodeURIComponent("https://evil.127.0.0.1.nip.io/seg.ts")}`),
    privateRes as any
  );
  assert.equal(privateRes.state.statusCode, 400);
  assert.deepEqual(lookups, ["evil.127.0.0.1.nip.io"]);

  // 3. Redirect from public host to private DNS host still validates hop 1 and returns HTTP 502.
  lookups.length = 0;
  const redirectRes = fakeRes();
  await handler(
    request(`/api/media?u=${encodeURIComponent("https://cdn.test/redirect-priv.ts")}`),
    redirectRes as any
  );
  assert.equal(redirectRes.state.statusCode, 502);
  assert.deepEqual(lookups, ["cdn.test", "evil.127.0.0.1.nip.io"]);

  // 4. Direct fetchUpstream callers still validate hop 0 by default.
  lookups.length = 0;
  await assert.rejects(
    () => fetchUpstream(new URL("https://evil.127.0.0.1.nip.io/direct.ts")),
    /private/i
  );
  assert.deepEqual(lookups, ["evil.127.0.0.1.nip.io"]);
});

test("/api/media forwards Range and If-Range headers and relays 206 Partial Content headers", async (t) => {
  const seenHeaders: Record<string, string>[] = [];
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    seenHeaders.push((init?.headers as Record<string, string>) ?? {});
    return new Response(new Uint8Array([10, 20, 30, 40]), {
      status: 206,
      headers: {
        "content-type": "video/mp4",
        "content-range": "bytes 100-103/1000",
        "accept-ranges": "bytes",
        "content-length": "4",
      },
    });
  }) as unknown as typeof fetch;

  const chunks: Uint8Array[] = [];
  const streamRes = Object.assign(fakeRes(), {
    write(chunk: Uint8Array) {
      chunks.push(new Uint8Array(chunk));
      return true;
    },
  });

  await handler(
    request("/api/media?u=https%3A%2F%2Fcdn.test%2Fvideo.mp4", "GET", {
      range: "bytes=100-103",
      "if-range": '"etag-v1"',
    }),
    streamRes as any
  );

  assert.equal(seenHeaders[0]?.range, "bytes=100-103");
  assert.equal(seenHeaders[0]?.["if-range"], '"etag-v1"');
  assert.equal(streamRes.state.statusCode, 206);
  assert.equal(streamRes.state.headers["content-range"], "bytes 100-103/1000");
  assert.equal(streamRes.state.headers["accept-ranges"], "bytes");
  assert.equal(streamRes.state.headers["content-length"], "4");
  assert.deepEqual([...chunks[0]], [10, 20, 30, 40]);
});

test("fetchUpstream retries 429 (honoring Retry-After cap) and 500/503 with exponential backoff", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  // parseRetryAfterMs parses delta-seconds, HTTP dates, and caps large values.
  assert.equal(parseRetryAfterMs("2", 5_000), 2_000);
  assert.equal(parseRetryAfterMs("120", 5_000), 5_000);
  const now = Date.UTC(2026, 0, 1, 0, 0, 0);
  assert.equal(parseRetryAfterMs("Thu, 01 Jan 2026 00:00:03 GMT", 5_000, now), 3_000);

  let calls = 0;
  let cancelledCount = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(
        new ReadableStream<Uint8Array>({
          cancel() {
            cancelledCount += 1;
          },
        }),
        { status: 429, headers: { "retry-after": "1" } }
      );
    }
    if (calls === 2) {
      return new Response(
        new ReadableStream<Uint8Array>({
          cancel() {
            cancelledCount += 1;
          },
        }),
        { status: 500 }
      );
    }
    return new Response(new Uint8Array([0x47, 9]), { status: 200 });
  }) as unknown as typeof fetch;

  const ok = await fetchUpstream(new URL("https://cdn.test/flaky.ts"), {
    retryBaseMs: 10,
    maxRetryAfterMs: 30,
  });
  assert.equal(ok.status, 200);
  assert.equal(calls, 3);
  assert.equal(cancelledCount, 2, "both failed response bodies cancelled before retrying");
});

test("/api/media streams >24 MB media passthrough without buffering the full body", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  const chunkSize = 4 * 1024 * 1024;
  const totalChunks = 8; // 32 MB > old 24 MB cap
  const totalBytes = chunkSize * totalChunks;
  const sharedChunk = new Uint8Array(chunkSize);
  globalThis.fetch = (async () => {
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= totalChunks) {
          controller.close();
          return;
        }
        sent += 1;
        controller.enqueue(sharedChunk);
      },
    });
    return new Response(stream, {
      headers: { "content-type": "video/mp4", "content-length": String(totalBytes) },
    });
  }) as unknown as typeof fetch;

  let writtenBytes = 0;
  const streamRes = Object.assign(fakeRes(), {
    write(chunk: Uint8Array) {
      writtenBytes += chunk.byteLength;
      return true;
    },
  });

  await handler(request("/api/media?u=https%3A%2F%2Fcdn.test%2Flarge.mp4"), streamRes as any);
  assert.equal(streamRes.state.statusCode, 200);
  assert.equal(writtenBytes, totalBytes, "32 MB stream relayed completely past old 24 MB cap");
});

test("fetchUpstream separates header timeout from per-chunk stream idle timeout", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  // 1. Slow but active stream exceeding headerTimeoutMs (45ms) completes when chunks arrive within idleTimeoutMs (120ms)
  let activeSignalAborted = false;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    init?.signal?.addEventListener("abort", () => {
      activeSignalAborted = true;
    });
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (let i = 0; i < 4; i += 1) {
          await new Promise((r) => setTimeout(r, 25));
          controller.enqueue(new Uint8Array([i + 1]));
        }
        controller.close();
      },
    });
    return new Response(stream, { headers: { "content-type": "video/mp2t" } });
  }) as unknown as typeof fetch;

  const activeRes = await fetchUpstream(new URL("https://cdn.test/slow-active.ts"), {
    headerTimeoutMs: 45,
    idleTimeoutMs: 120,
  });
  const activeBytes = new Uint8Array(await activeRes.arrayBuffer());
  assert.deepEqual([...activeBytes], [1, 2, 3, 4]);
  assert.equal(activeSignalAborted, false, "header timeout must be cleared once headers arrive");

  // 2. Stalled stream aborts on idleTimeoutMs and aborts the upstream fetch signal
  let stallSignalAborted = false;
  let stallReaderCancelled = false;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    init?.signal?.addEventListener("abort", () => {
      stallSignalAborted = true;
    });
    let sentFirst = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sentFirst) {
          sentFirst = true;
          controller.enqueue(new Uint8Array([0x47, 1]));
          return;
        }
        return new Promise<void>(() => {
          // Stall indefinitely without sending another chunk
        });
      },
      cancel() {
        stallReaderCancelled = true;
      },
    });
    return new Response(stream, { headers: { "content-type": "video/mp2t" } });
  }) as unknown as typeof fetch;

  const stalledRes = await fetchUpstream(new URL("https://cdn.test/stalled.ts"), {
    headerTimeoutMs: 200,
    idleTimeoutMs: 50,
  });
  await assert.rejects(() => stalledRes.arrayBuffer(), /TimeoutError|stalled|idle timeout/i);
  assert.equal(stallSignalAborted, true, "idle timeout must abort upstream fetch signal");
  assert.equal(stallReaderCancelled, true, "idle timeout must cancel upstream stream reader");
});

test("/api/media enforces per-IP byte budgets, Upstash shared store + memory fallback, and Cache-Control: no-store on 206/range", async (t) => {
  const {
    MemoryQuotaStore,
    setMediaQuotaStore,
    UpstashRedisQuotaStore,
  } = await import("../../src/server/mediaQuota.js");

  const originalFetch = globalThis.fetch;
  const origByteBurst = process.env.MEDIA_RELAY_BYTE_BURST;
  const origByteRefill = process.env.MEDIA_RELAY_BYTE_REFILL_PER_MIN;
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (origByteBurst === undefined) delete process.env.MEDIA_RELAY_BYTE_BURST;
    else process.env.MEDIA_RELAY_BYTE_BURST = origByteBurst;
    if (origByteRefill === undefined) delete process.env.MEDIA_RELAY_BYTE_REFILL_PER_MIN;
    else process.env.MEDIA_RELAY_BYTE_REFILL_PER_MIN = origByteRefill;
    setMediaQuotaStore(null);
    resetRateLimits();
  });

  // 1. Safe Cache-Control: no-store on 206 and Range responses, public on normal 200
  resetRateLimits();
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const hdrs = (init?.headers as Record<string, string>) ?? {};
    if (hdrs.range === "bytes=0-3") {
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-range": "bytes 0-3/100",
          "content-length": "4",
        },
      });
    }
    return new Response(new Uint8Array([5, 6, 7, 8]), {
      status: 200,
      headers: { "content-type": "video/mp4", "content-length": "4" },
    });
  }) as unknown as typeof fetch;

  const partialRes = Object.assign(fakeRes(), { write: () => true });
  await handler(
    request("/api/media?u=https%3A%2F%2Fcdn.test%2Fclip.mp4", "GET", {
      "x-real-ip": "198.51.100.40",
      range: "bytes=0-3",
    }),
    partialRes as any
  );
  assert.equal(partialRes.state.statusCode, 206);
  assert.equal(partialRes.state.headers["cache-control"], "no-store");

  const range200Res = Object.assign(fakeRes(), { write: () => true });
  await handler(
    request("/api/media?u=https%3A%2F%2Fcdn.test%2Fclip.mp4", "GET", {
      "x-real-ip": "198.51.100.40",
      range: "bytes=10-20",
    }),
    range200Res as any
  );
  assert.equal(range200Res.state.statusCode, 200);
  assert.equal(range200Res.state.headers["cache-control"], "no-store");

  const fullRes = Object.assign(fakeRes(), { write: () => true });
  await handler(
    request("/api/media?u=https%3A%2F%2Fcdn.test%2Fclip.mp4", "GET", {
      "x-real-ip": "198.51.100.40",
    }),
    fullRes as any
  );
  assert.equal(fullRes.state.statusCode, 200);
  assert.equal(fullRes.state.headers["cache-control"], "public, max-age=3600, s-maxage=3600");

  // 2. Per-IP byte budget rejects when exhausted (declared Content-Length + pre-flight) while isolating other IPs
  resetRateLimits();
  process.env.MEDIA_RELAY_BYTE_BURST = "1024";
  process.env.MEDIA_RELAY_BYTE_REFILL_PER_MIN = "600"; // 10 B/s
  const payload600 = new Uint8Array(600);
  globalThis.fetch = (async () =>
    new Response(payload600, {
      status: 200,
      headers: { "content-type": "video/mp2t", "content-length": "600" },
    })) as unknown as typeof fetch;

  const firstOk = Object.assign(fakeRes(), { write: () => true });
  await handler(
    request("/api/media?u=https%3A%2F%2Fcdn.test%2Fseg1.ts", "GET", {
      "x-real-ip": "198.51.100.51",
    }),
    firstOk as any
  );
  assert.equal(firstOk.state.statusCode, 200);
  assert.ok(Number(firstOk.state.headers["x-ratelimit-bytes-remaining"]) >= 0);

  // Second 600-byte request from same IP exceeds remaining 424-byte budget -> 429 before streaming
  const secondBlocked = Object.assign(fakeRes(), { write: () => true });
  await handler(
    request("/api/media?u=https%3A%2F%2Fcdn.test%2Fseg2.ts", "GET", {
      "x-real-ip": "198.51.100.51",
    }),
    secondBlocked as any
  );
  assert.equal(secondBlocked.state.statusCode, 429);
  assert.equal(secondBlocked.state.headers["cache-control"], "no-store");
  assert.ok(Number(secondBlocked.state.headers["retry-after"]) >= 1);

  // Different IP is unaffected
  const otherIp = Object.assign(fakeRes(), { write: () => true });
  await handler(
    request("/api/media?u=https%3A%2F%2Fcdn.test%2Fseg1.ts", "GET", {
      "x-real-ip": "198.51.100.52",
    }),
    otherIp as any
  );
  assert.equal(otherIp.state.statusCode, 200);

  // 3. UpstashRedisQuotaStore uses REST EVAL when reachable and falls back to MemoryQuotaStore on failure
  const fallback = new MemoryQuotaStore();
  let upstashCalls = 0;
  let upstashDown = false;
  const mockUpstashFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    upstashCalls += 1;
    if (upstashDown) throw new Error("Upstash unreachable");
    const args = JSON.parse(String(init?.body ?? "[]")) as unknown[];
    if (args[0] === "EVAL") {
      return new Response(JSON.stringify({ result: [1, 777, 0] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ result: null }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;

  const upstashStore = new UpstashRedisQuotaStore(
    "https://upstash.example.test",
    "secret-token",
    fallback,
    mockUpstashFetch
  );
  const upstashResult = await upstashStore.consume("media:req:1.2.3.4", 1, 100, 10, 1000, 60);
  assert.equal(upstashCalls, 1);
  assert.deepEqual(upstashResult, { allowed: true, remaining: 777, retryAfterSeconds: 0 });

  upstashDown = true;
  const fallbackResult = await upstashStore.consume("media:req:1.2.3.4", 1, 100, 10, 1000, 60);
  assert.equal(fallbackResult.allowed, true);
  assert.equal(fallbackResult.remaining, 99, "falls back cleanly to MemoryQuotaStore on Upstash outage");
});

test("rewritePlaylist adds pl=1 only to nested playlists and omits it on segments, keys, and map URIs", () => {
  const master = [
    "#EXTM3U",
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Japanese",URI="/audio/jpn?token=1"',
    '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=250000,URI="iframes/stream"',
    "#EXT-X-STREAM-INF:BANDWIDTH=1800000",
    "/uwu/variant/1080p?sig=abc",
    "legacy/list.m3u?v=2",
  ].join("\n");

  const rewrittenMaster = rewritePlaylist(master, new URL("https://cdn.test/show/master.m3u8")).split("\n");
  assert.match(
    rewrittenMaster[1],
    /URI="\/api\/media\?pl=1&u=https%3A%2F%2Fcdn\.test%2Faudio%2Fjpn%3Ftoken%3D1"/,
    "#EXT-X-MEDIA extensionless URI gets pl=1"
  );
  assert.match(
    rewrittenMaster[2],
    /URI="\/api\/media\?pl=1&u=https%3A%2F%2Fcdn\.test%2Fshow%2Fiframes%2Fstream"/,
    "#EXT-X-I-FRAME-STREAM-INF URI gets pl=1"
  );
  assert.equal(
    rewrittenMaster[4],
    `/api/media?pl=1&u=${encodeURIComponent("https://cdn.test/uwu/variant/1080p?sig=abc")}`,
    "extensionless variant after #EXT-X-STREAM-INF gets pl=1"
  );
  assert.equal(
    rewrittenMaster[5],
    `/api/media?pl=1&u=${encodeURIComponent("https://cdn.test/show/legacy/list.m3u?v=2")}`,
    ".m3u URI gets pl=1"
  );

  const media = [
    "#EXTM3U",
    '#EXT-X-KEY:METHOD=AES-128,URI="keys/ep1.key"',
    '#EXT-X-MAP:URI="init/seg0.mp4"',
    "#EXTINF:6.0,",
    "seg-001.ts",
    "#EXTINF:6.0,",
    "seg-002.m4s?part=2",
    "#EXTINF:6.0,",
    "/chunks/raw-3",
  ].join("\n");

  const rewrittenMedia = rewritePlaylist(media, new URL("https://cdn.test/show/720p/index.m3u8")).split("\n");
  assert.match(
    rewrittenMedia[1],
    /URI="\/api\/media\?u=https%3A%2F%2Fcdn\.test%2Fshow%2F720p%2Fkeys%2Fep1\.key"/,
    "#EXT-X-KEY omits pl=1"
  );
  assert.match(
    rewrittenMedia[2],
    /URI="\/api\/media\?u=https%3A%2F%2Fcdn\.test%2Fshow%2F720p%2Finit%2Fseg0\.mp4"/,
    "#EXT-X-MAP omits pl=1"
  );
  assert.equal(
    rewrittenMedia[4],
    `/api/media?u=${encodeURIComponent("https://cdn.test/show/720p/seg-001.ts")}`,
    ".ts segment omits pl=1"
  );
  assert.equal(
    rewrittenMedia[6],
    `/api/media?u=${encodeURIComponent("https://cdn.test/show/720p/seg-002.m4s?part=2")}`,
    ".m4s segment omits pl=1"
  );
  assert.equal(
    rewrittenMedia[8],
    `/api/media?u=${encodeURIComponent("https://cdn.test/chunks/raw-3")}`,
    "extensionless segment omits pl=1"
  );
});

test("relayed progressive MP4 larger than 4 MiB streams with 200/206 without pl=1", async (t) => {
  resetRateLimits();
  const payloadSize = MAX_BUFFERED_BYTES + 1024 * 1024; // 5 MiB > 4 MiB buffered cap
  const stub = withFetch(() => {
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
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-length": String(payloadSize),
          "content-range": `bytes 0-${payloadSize - 1}/${payloadSize}`,
        },
      }
    );
  });
  t.after(() => stub.restore());

  let written = 0;
  const res = Object.assign(fakeRes(), {
    write(chunk: Uint8Array) {
      written += chunk.byteLength;
      return true;
    },
  });
  await handler(
    request("/api/media?u=https%3A%2F%2Fcdn.test%2Fepisode.mp4", "GET", {
      range: `bytes=0-${payloadSize - 1}`,
      "x-real-ip": "198.51.100.77",
    }),
    res as any
  );

  assert.equal(res.state.statusCode, 206);
  assert.equal(res.state.headers["content-type"], "video/mp4");
  assert.equal(written, payloadSize);
});

test("redirected HLS playlists rewrite relative segment URLs against the final redirected URL", async (t) => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url === "https://cdn.test/entry/master.m3u8") {
      return new Response(null, {
        status: 302,
        headers: { location: "https://other.test/edge/v2/playlist.m3u8" },
      });
    }
    if (url === "https://other.test/edge/v2/playlist.m3u8") {
      return new Response("#EXTM3U\n#EXTINF:6,\nseg0.ts\n", {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  const res = fakeRes();
  await handler(
    request("/api/media?pl=1&u=https%3A%2F%2Fcdn.test%2Fentry%2Fmaster.m3u8", "GET", {
      "x-real-ip": "198.51.100.88",
    }),
    res as any
  );

  assert.equal(res.state.statusCode, 200);
  const body = String(res.state.body);
  assert.match(
    body,
    /\/api\/media\?u=https%3A%2F%2Fother\.test%2Fedge%2Fv2%2Fseg0\.ts/,
    "relative segment must resolve against redirected final URL, not initial URL"
  );
});
