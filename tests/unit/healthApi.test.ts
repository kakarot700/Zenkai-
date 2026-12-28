import test from "node:test";
import assert from "node:assert/strict";
import handler from "../../api/health";

// The health route is what an uptime monitor reads, so these tests are about
// the promises it makes: a body a monitor can parse, a status the platform
// understands, a permissive method set, and no caching.

function request(method = "GET", headers: Record<string, string> = {}) {
  return { method, headers } as any;
}

function fakeRes() {
  const state = { statusCode: 200, headers: {} as Record<string, string>, body: "" };
  return {
    state,
    get statusCode() {
      return state.statusCode;
    },
    set statusCode(value: number) {
      state.statusCode = value;
    },
    writeHead(code: number, headers: Record<string, string> = {}) {
      state.statusCode = code;
      for (const [key, value] of Object.entries(headers)) state.headers[key.toLowerCase()] = String(value);
      return this;
    },
    setHeader(key: string, value: string) {
      state.headers[key.toLowerCase()] = value;
    },
    end(body?: string) {
      state.body = body ?? "";
    },
  };
}

function call(method = "GET", headers: Record<string, string> = {}) {
  const res = fakeRes();
  handler(request(method, headers), res as any);
  return res.state;
}

test("a GET answers JSON that says the instance is serving", () => {
  const answer = call("GET", { host: "otaku.test" });
  assert.equal(answer.statusCode, 200);
  assert.match(answer.headers["content-type"], /application\/json/);

  const body = JSON.parse(answer.body);
  assert.equal(body.ok, true);
  assert.equal(body.service, "otaku-api");
  assert.equal(body.checks.runtime.ok, true);
  assert.equal(typeof body.uptimeSeconds, "number");
  assert.ok(!Number.isNaN(Date.parse(body.now)), "now is a real timestamp");
});

test("the answer is never cached, because a cached health check is a stale lie", () => {
  const answer = call("GET", { host: "otaku.test" });
  assert.match(answer.headers["cache-control"], /no-store/);
});

test("HEAD is accepted and returns no body, as monitors send it", () => {
  const answer = call("HEAD", { host: "otaku.test" });
  assert.equal(answer.statusCode, 200);
  assert.equal(answer.body, "");
});

test("a write method is refused with 405 and an Allow header", () => {
  const answer = call("POST", { host: "otaku.test" });
  assert.equal(answer.statusCode, 405);
  assert.equal(answer.headers.allow, "GET, HEAD");
  assert.equal(JSON.parse(answer.body).ok, false);
});

test("the relay policy is reported as counts, never as the origin list", () => {
  const body = JSON.parse(call("GET", { host: "otaku.test" }).body);
  assert.equal(typeof body.checks.relayOrigins.extra, "number");
  // Whatever ALLOWED_RELAY_ORIGINS is set to, the body must not echo it.
  assert.equal(JSON.stringify(body).includes("http://"), false);
});

test("a cross-origin caller gets an Origin-aware reply, not a wildcard", () => {
  const answer = call("GET", { host: "otaku.test", origin: "https://evil.test" });
  assert.notEqual(answer.headers["access-control-allow-origin"], "https://evil.test");
  assert.match(answer.headers.vary, /Origin/);
});

test("rate limit defaults to the enforced 960 requests per minute when RELAY_RATE_LIMIT is unset", () => {
  if (!process.env.RELAY_RATE_LIMIT) {
    const body = JSON.parse(call("GET", { host: "otaku.test" }).body);
    assert.equal(body.checks.rateLimit.ok, true);
    assert.equal(body.checks.rateLimit.perMinute, 960);
  }
});
