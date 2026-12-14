import test from "node:test";
import assert from "node:assert/strict";
import { PROXY_PATH, createTransport, describeAttempts, sourceFailureMessage } from "../../src/lib/transport";

const SEGMENT = "https://cdn.test/anime/x/y/seg1.ts";

function responder(table: Record<string, () => Response | Promise<Response>>) {
  const asked: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    asked.push(url);
    const key = Object.keys(table).find((fragment) => url.includes(fragment));
    return key ? table[key]() : new Response("", { status: 404 });
  }) as unknown as typeof fetch;
  return { fetchImpl, asked };
}

test("a readable stream is fetched directly and never relayed", async () => {
  const { fetchImpl, asked } = responder({ [SEGMENT]: () => new Response(new Uint8Array([1, 2])) });
  const transport = createTransport({ fetchImpl });
  const response = await transport.fetch(SEGMENT);
  assert.equal(response.status, 200);
  assert.equal(asked.length, 1, "no second request when the first works");
  assert.deepEqual(transport.log, [{ url: "cdn.test/anime/x/y/seg1.ts", via: "direct", status: 200, ok: true }]);
});

test("a refused stream is retried through this site's own hop", async () => {
  const { fetchImpl, asked } = responder({
    [SEGMENT]: () => new Response("", { status: 403 }),
    [PROXY_PATH]: () => new Response(new Uint8Array([7, 8, 9])),
  });
  const transport = createTransport({ fetchImpl });
  const response = await transport.fetch(SEGMENT);
  assert.equal(response.status, 200);
  assert.equal((await response.arrayBuffer()).byteLength, 3);
  assert.ok(asked[1].startsWith(`${PROXY_PATH}?u=`), asked.join(" "));
  assert.ok(asked[1].includes(encodeURIComponent(SEGMENT)));
  assert.deepEqual(
    transport.log.map((a) => `${a.via}:${a.status}`),
    ["direct:403", "proxy:200"]
  );
});

test("a network refusal (the usual CORS block) is caught and relayed too", async () => {
  const { fetchImpl, asked } = responder({
    [SEGMENT]: () => {
      throw new TypeError("Failed to fetch");
    },
    [PROXY_PATH]: () => new Response("ok"),
  });
  const transport = createTransport({ fetchImpl });
  assert.equal((await transport.fetch(SEGMENT)).status, 200);
  assert.equal(asked.length, 2);
  assert.match(transport.log[0].error ?? "", /^TypeError: Failed to fetch/);
});

test("when both paths fail the error carries both reasons and the log keeps them", async () => {
  const { fetchImpl } = responder({
    [SEGMENT]: () => new Response("", { status: 403 }),
    [PROXY_PATH]: () => new Response("nope", { status: 502 }),
  });
  const transport = createTransport({ fetchImpl });
  await assert.rejects(() => transport.fetch(SEGMENT), /HTTP 403.*HTTP 502/s);
  const lines = describeAttempts(transport.log);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^direct · HTTP 403 · cdn\.test/);
  assert.match(lines[1], /^via site · HTTP 502 · nope · cdn\.test/);
});

test("a static fallback page is reported as a missing relay, not as media", async () => {
  const { fetchImpl } = responder({
    [SEGMENT]: () => new Response("", { status: 403 }),
    [PROXY_PATH]: () => new Response("<!doctype html><div id=root>", { headers: { "content-type": "text/html" } }),
  });
  const transport = createTransport({ fetchImpl });
  await assert.rejects(() => transport.fetch(SEGMENT), /relay .* isn't deployed/);
  assert.equal(transport.log.at(-1)?.error, "relay missing");
});

test("a relay that never answers is diagnosed, not just reported as a network error", async () => {
  // Deployment protection: the probe comes back as an opaque redirect.
  const protectedDeploy = (async (input: RequestInfo | URL) => {
    if (String(input).includes("probe=1")) {
      return { type: "opaqueredirect", status: 0, ok: false, headers: new Headers() } as unknown as Response;
    }
    throw new TypeError("Failed to fetch");
  }) as unknown as typeof fetch;
  const locked = createTransport({ fetchImpl: protectedDeploy });
  await assert.rejects(() => locked.fetch(SEGMENT), /Could not read the stream/);
  const lockedRelay = locked.log.find((entry) => entry.via === "proxy");
  assert.match(lockedRelay?.error ?? "", /redirected \(sign-in protection\?\)/);

  const missing = (async (input: RequestInfo | URL) => {
    if (String(input).includes("probe=1")) return new Response("", { status: 404 });
    throw new TypeError("Failed to fetch");
  }) as unknown as typeof fetch;
  const absent = createTransport({ fetchImpl: missing });
  await assert.rejects(() => absent.fetch(SEGMENT));
  assert.match(absent.log.find((entry) => entry.via === "proxy")?.error ?? "", /relay is not deployed here/);
});

test("only reads are relayed, and the direct path can be tested alone", async () => {
  const writes = responder({ [SEGMENT]: () => new Response("", { status: 500 }) });
  await assert.rejects(
    () => createTransport({ fetchImpl: writes.fetchImpl }).fetch(SEGMENT, { method: "POST" }),
    /Could not read the stream/
  );
  assert.equal(writes.asked.length, 1, "a write is never replayed through the proxy");

  const solo = responder({ [SEGMENT]: () => new Response("", { status: 403 }) });
  await assert.rejects(() => createTransport({ fetchImpl: solo.fetchImpl, proxy: false }).fetch(SEGMENT));
  assert.equal(solo.asked.length, 1);
});

test("a Vercel relay crash is described as a site error, not a player refusal", () => {
  const message = sourceFailureMessage([
    { url: "megaplay.buzz/stream/mal/64534/1/sub", via: "direct", status: 200, ok: true },
    {
      url: "megaplay.buzz/videojs/stream/getSources?id=179992",
      via: "proxy",
      status: 500,
      ok: false,
      error: "A server error has occurred",
    },
    {
      url: "megaplay.buzz/videojs/stream/getSources?id=179992",
      via: "direct",
      status: null,
      ok: false,
      error: "TypeError: Failed to fetch",
    },
  ]);

  assert.match(message ?? "", /media relay returned an internal error \(HTTP 500\)/);
  assert.match(message ?? "", /episode page loaded/);
  assert.doesNotMatch(message ?? "", /player refused/i);
});

test("a real upstream source refusal is identified as upstream", () => {
  const message = sourceFailureMessage([
    {
      url: "megaplay.buzz/videojs/stream/getSources?id=1",
      via: "proxy",
      status: 403,
      ok: false,
      error: "Upstream refused (403 text/html).",
    },
    {
      url: "megaplay.buzz/videojs/stream/getSources?id=1",
      via: "direct",
      status: null,
      ok: false,
      error: "TypeError: Failed to fetch",
    },
  ]);

  assert.match(message ?? "", /player refused its source request \(HTTP 403\)/);
});

test("a readable source response is not mislabeled as a relay failure", () => {
  assert.equal(
    sourceFailureMessage([
      {
        url: "megaplay.buzz/videojs/stream/getSources?id=1",
        via: "proxy",
        status: 200,
        ok: true,
      },
    ]),
    null
  );
});

test("a host that once refused is relayed first from then on", async () => {
  let direct = 0;
  const asked: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    asked.push(url);
    if (url.startsWith(PROXY_PATH)) return new Response(new Uint8Array([1]));
    direct += 1;
    throw new TypeError("Failed to fetch");
  }) as unknown as typeof fetch;

  const transport = createTransport({ fetchImpl });
  await transport.fetch(SEGMENT);
  await transport.fetch(SEGMENT.replace("seg1", "seg2"));
  await transport.fetch(SEGMENT.replace("seg1", "seg3"));

  assert.equal(direct, 1, "the doomed direct attempt happens once, not per segment");
  assert.equal(
    asked.filter((url) => url.startsWith(PROXY_PATH)).length,
    3,
    "every segment still arrives, through the relay"
  );
});
