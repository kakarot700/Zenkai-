import test from "node:test";
import assert from "node:assert/strict";
import handler, { refererFor, rewritePlaylist, targetUrl, upstreamHeaders } from "../../api/media";
import {
  DEFAULT_RELAY_RATE_LIMIT,
  isPublicHost,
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
  assert.match(lines[1], /URI="\/api\/media\?u=https%3A%2F%2Fcdn\.test%2Fshow%2Fsubs%2Fen\.m3u8"/, "relative URI, absolutised");
  assert.match(lines[3], /^\/api\/media\?u=/, "a variant is relayed too");
  assert.equal(decodeURIComponent(lines[3].split("u=")[1]), "https://cdn.test/show/720p/index.m3u8");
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
  const stub = withFetch(() => new Response(new Uint8Array([1]), { headers: { "content-type": "video/mp2t" } }));
  try {
    const limit = Number(process.env.RELAY_RATE_LIMIT ?? DEFAULT_RELAY_RATE_LIMIT);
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
    stub.restore();
    resetRateLimits();
  }
});
