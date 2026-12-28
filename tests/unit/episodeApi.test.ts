import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import handler from "../../api/episode";
import { setHostResolver } from "../../src/server/guard.js";

// No DNS in tests: the fixture CDN is a name that resolves publicly, which is
// what the relay's address guard needs to approve it.
setHostResolver(async (hostname) =>
  hostname === "cdn.test" ? [{ address: "203.0.113.9", family: 4 }] : []
);

/* The endpoint is the difference between "the tab must stay open" and a real
   download, so it is exercised the same way the relay is: a fake request, a
   fake response, and a fake network underneath it. */

interface Fake {
  statusCode: number;
  headers: Record<string, string>;
  chunks: Buffer[];
  ended: boolean;
  /** set when the handler gave up on a dead client instead of finishing */
  destroyed: boolean;
}

function fakeRes(): { state: Fake; write: (chunk: Buffer) => void; end: () => void } & Fake {
  const state: Fake = { statusCode: 0, headers: {}, chunks: [], ended: false, destroyed: false };
  const listeners = new Map<string, Set<() => void>>();
  const res = {
    get statusCode() {
      return state.statusCode;
    },
    set statusCode(value: number) {
      state.statusCode = value;
    },
    setHeader(key: string, value: string) {
      state.headers[key.toLowerCase()] = String(value);
    },
    write(chunk: Buffer) {
      state.chunks.push(Buffer.from(chunk));
      return true;
    },
    end(body?: unknown) {
      if (body) state.chunks.push(Buffer.isBuffer(body) ? Buffer.from(body) : Buffer.from(String(body)));
      state.ended = true;
    },
    // The handler waits for `drain` when the socket is full and watches
    // `close` for a client that walked away, so the fake needs both.
    on(event: string, handler: () => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
      return res;
    },
    off(event: string, handler: () => void) {
      listeners.get(event)?.delete(handler);
      return res;
    },
    destroy() {
      state.destroyed = true;
      state.ended = true;
      for (const handler of listeners.get("close") ?? []) handler();
      return res;
    },
    get headers() {
      return state.headers;
    },
    get chunks() {
      return state.chunks;
    },
    get ended() {
      return state.ended;
    },
    get destroyed() {
      return state.destroyed;
    },
  };
  // `headers` is a getter on the object literal above; keep the request shape
  // separate so the guard can read it.
  return res as any;
}

const segments = readFileSync(new URL("../fixtures/segment.mpegts", import.meta.url));
const MEDIA = "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:6.0,\nhttps://cdn.test/a.ts\n#EXT-X-ENDLIST";

/** A CDN that answers with the captured segment, plus a subtitle track. */
function fakeNetwork(media = MEDIA) {
  const asked: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    asked.push(url);
    if (url.includes("media.m3u8")) return new Response(media);
    if (url.includes("en.vtt")) return new Response("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nhello\n");
    if (url.endsWith(".ts")) return new Response(segments);
    return new Response("", { status: 404 });
  }) as unknown as typeof fetch;
  return {
    asked,
    restore() {
      globalThis.fetch = original;
    },
  };
}

const request = (query: string, method = "GET", headers: Record<string, string> = {}) =>
  ({ method, url: `/api/episode?${query}`, headers: { host: "otaku.test", ...headers } }) as any;

const call = (query: string) => {
  const res = fakeRes();
  return (handler(request(query), res as any) as Promise<void>).then(() => res);
};

test("the endpoint answers a probe so the sheet knows it can use it", async () => {
  const res = fakeRes();
  await handler(request("probe=1"), res as any);
  assert.equal(res.statusCode, 200);
  assert.match(res.headers["content-type"], /json/);
  const body = JSON.parse(res.chunks.length ? Buffer.concat(res.chunks).toString() : "");
  assert.equal(body.ok, true);
  assert.ok(body.inFlight <= 12, `expected inFlight <= 12, got ${body.inFlight}`);
  assert.ok(
    body.maxBytes <= 200 * 1024 * 1024,
    `expected maxBytes <= 200 MB, got ${body.maxBytes}`
  );
});

test("a playlist is built into one file and sent as an attachment", async (t) => {
  const network = fakeNetwork();
  t.after(() => network.restore());

  const res = await call(
    `u=${encodeURIComponent("https://cdn.test/media.m3u8")}&name=${encodeURIComponent(
      "Otaku - Fixture - E01 (SUB)"
    )}`
  );

  assert.equal(res.statusCode, 200);
  assert.match(res.headers["content-type"], /video\/(mp4|mp2t)/);
  assert.match(res.headers["content-disposition"], /^attachment; filename="/);
  assert.ok(
    res.headers["content-disposition"].includes(encodeURIComponent("Otaku - Fixture - E01 (SUB)")),
    "the real name rides along for browsers that accept it"
  );
  assert.equal(res.headers["cache-control"], "no-store");

  const body = Buffer.concat(res.chunks);
  assert.equal(Number(res.headers["content-length"]), body.byteLength, "Chrome can show a total");
  assert.ok(body.byteLength > 0);
  // Whatever the container, the bytes are the episode: the MP4 starts with
  // ftyp, and a transport-stream fallback starts with the 0x47 sync byte.
  const head = body.subarray(0, 8).toString("latin1");
  assert.ok(head.includes("ftyp") || body[0] === 0x47, head);
  assert.equal(res.ended, true);
});

test("the native endpoint unwraps a same-origin media relay playlist", async (t) => {
  const network = fakeNetwork();
  t.after(() => network.restore());

  const upstream = "https://cdn.test/media.m3u8";
  const relayed = `https://otaku.test/api/media?u=${encodeURIComponent(upstream)}`;
  const res = await call(`u=${encodeURIComponent(relayed)}&name=Relayed`);

  assert.equal(res.statusCode, 200);
  assert.ok(network.asked.includes(upstream), network.asked.join("\\n"));
  assert.ok(!network.asked.some((url) => url.includes("otaku.test/api/media")));
});

test("a range is honoured, and a clip is named as one", async (t) => {
  const network = fakeNetwork(
    "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:6.0,\nhttps://cdn.test/a.ts\n#EXTINF:6.0,\nhttps://cdn.test/b.ts\n#EXT-X-ENDLIST"
  );
  t.after(() => network.restore());

  const res = await call(
    `u=${encodeURIComponent("https://cdn.test/media.m3u8")}&name=Fixture&from=6&to=12`
  );
  assert.equal(res.statusCode, 200);
  assert.ok(
    res.headers["content-disposition"].includes("- clip."),
    res.headers["content-disposition"]
  );
  assert.ok(network.asked.some((url) => url.endsWith("/b.ts")), "the second segment");
  assert.ok(!network.asked.some((url) => url.endsWith("/a.ts")), "only the window was fetched");
});

test("only a media playlist from a public https host is accepted", async () => {
  for (const query of [
    "",
    "u=nonsense",
    `u=${encodeURIComponent("http://cdn.test/media.m3u8")}`,
    `u=${encodeURIComponent("https://127.0.0.1/media.m3u8")}`,
    `u=${encodeURIComponent("https://cdn.test/segment.ts")}`,
  ]) {
    const res = await call(query);
    assert.equal(res.statusCode, 400, query);
  }

  const post = fakeRes();
  await handler(request("u=x", "POST"), post as any);
  assert.equal(post.statusCode, 405);
});

test("an upstream that refuses is reported, not streamed", async (t) => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response("", { status: 403 })) as unknown as typeof fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  const res = await call(`u=${encodeURIComponent("https://cdn.test/media.m3u8")}&name=x`);
  assert.equal(res.statusCode, 502);
  assert.match(Buffer.concat(res.chunks).toString(), /won't hand over|Could not build/i);
});

/* ── the endpoint's own discipline ────────────────────────────────────────
   It is the most expensive thing in the repo: minutes of CPU, hundreds of
   megabytes of a 2 GB function. These are the promises that keep it honest. */

test("a HEAD request does not build the episode just to throw it away", async (t) => {
  const network = fakeNetwork();
  t.after(() => network.restore());

  const res = fakeRes();
  await handler(request(`u=${encodeURIComponent("https://cdn.test/media.m3u8")}&name=x`, "HEAD"), res as any);

  assert.equal(res.statusCode, 405);
  assert.equal(res.headers.allow, "GET");
  assert.deepEqual(network.asked, [], "no segment was fetched for a body nobody will read");
});

test("the length is stated from the blob, and the body arrives in order", async (t) => {
  const network = fakeNetwork();
  t.after(() => network.restore());

  const res = await call(`u=${encodeURIComponent("https://cdn.test/media.m3u8")}&name=x`);
  const body = Buffer.concat(res.chunks);
  assert.equal(res.statusCode, 200);
  assert.equal(Number(res.headers["content-length"]), body.byteLength);
  assert.ok(body.byteLength > 0);
  assert.equal(res.ended, true);
  assert.equal(res.destroyed, false);
});

test("a client that hangs up mid-transfer stops the write, instead of buffering the episode", async (t) => {
  const network = fakeNetwork();
  t.after(() => network.restore());

  // A socket that accepts nothing, drains nothing, and then closes.
  const state: any = { chunks: [] as Buffer[], headers: {} as Record<string, string> };
  const listeners = new Map<string, Set<() => void>>();
  const res: any = {
    set statusCode(value: number) {
      state.statusCode = value;
    },
    get statusCode() {
      return state.statusCode;
    },
    setHeader(key: string, value: string) {
      state.headers[key.toLowerCase()] = String(value);
    },
    write() {
      // Full buffer: the handler must wait for `drain` rather than pile up.
      setTimeout(() => {
        for (const handler of listeners.get("close") ?? []) handler();
      }, 0);
      return false;
    },
    end() {
      state.ended = true;
    },
    on(event: string, handler: () => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
      return res;
    },
    off(event: string, handler: () => void) {
      listeners.get(event)?.delete(handler);
      return res;
    },
    destroy() {
      state.destroyed = true;
    },
  };

  await handler(request(`u=${encodeURIComponent("https://cdn.test/media.m3u8")}&name=x`), res);
  assert.equal(state.destroyed, true, "the socket was released, not written into");
  assert.equal(state.ended ?? false, false, "and not reported as a finished file");
});

test("DISABLE_SERVER_EPISODE_DOWNLOAD gates probe to { ok: false } and build requests to 503", async (t) => {
  const prev = process.env.DISABLE_SERVER_EPISODE_DOWNLOAD;
  const network = fakeNetwork();
  t.after(() => {
    network.restore();
    if (prev === undefined) {
      delete process.env.DISABLE_SERVER_EPISODE_DOWNLOAD;
    } else {
      process.env.DISABLE_SERVER_EPISODE_DOWNLOAD = prev;
    }
  });

  for (const flag of ["1", "true", " TRUE "]) {
    process.env.DISABLE_SERVER_EPISODE_DOWNLOAD = flag;

    const probeRes = fakeRes();
    await handler(request("probe=1"), probeRes as any);
    assert.equal(probeRes.statusCode, 200, `probe with flag=${flag}`);
    assert.match(probeRes.headers["content-type"], /json/);
    assert.equal(probeRes.headers["cache-control"], "no-store");
    const probeBody = JSON.parse(Buffer.concat(probeRes.chunks).toString());
    assert.equal(probeBody.ok, false);
    assert.equal(probeBody.disabled, true);

    const buildRes = await call(`u=${encodeURIComponent("https://cdn.test/media.m3u8")}&name=Disabled`);
    assert.equal(buildRes.statusCode, 503, `build with flag=${flag}`);
    assert.match(buildRes.headers["content-type"], /json/);
    assert.equal(buildRes.headers["cache-control"], "no-store");
    const buildBody = JSON.parse(Buffer.concat(buildRes.chunks).toString());
    assert.equal(buildBody.ok, false);
    assert.match(buildBody.error, /disabled/i);
  }

  assert.deepEqual(network.asked, [], "no upstream segments fetched while server downloads are disabled");
});
