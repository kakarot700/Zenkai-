import test from "node:test";
import assert from "node:assert/strict";
import handler from "../../api/source";
import { setHostResolver } from "../../src/server/guard.js";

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
