import test from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";
import {
  applyCorsHeaders,
  DEFAULT_MEDIA_BURST_LIMIT,
  DEFAULT_RELAY_RATE_LIMIT,
  mediaRateLimit,
  rateLimit,
  resetRateLimits,
} from "../../src/server/guard.js";

const LIMIT = Number(process.env.RELAY_RATE_LIMIT ?? DEFAULT_RELAY_RATE_LIMIT);
const WINDOW_MS = 60_000;

function reqFrom(headers: Record<string, string> = {}): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

function ipReq(ip: string): IncomingMessage {
  return reqFrom({ "x-real-ip": ip });
}

test("rateLimit enforces sliding-window limits, remaining counts, and retryAfterSeconds", () => {
  resetRateLimits();
  try {
    const req = ipReq("198.51.100.10");
    const t0 = 100_000;

    // First request at t0, remaining requests at t0 + 5_000
    const first = rateLimit(req, t0);
    assert.deepEqual(first, { allowed: true, remaining: LIMIT - 1, retryAfterSeconds: 0 });

    for (let i = 1; i < LIMIT; i += 1) {
      const budget = rateLimit(req, t0 + 5_000);
      assert.equal(budget.allowed, true);
      assert.equal(budget.remaining, LIMIT - 1 - i);
      assert.equal(budget.retryAfterSeconds, 0);
    }

    // At t0 + 20_000, oldest entry (t0) expires in 40 seconds
    const blocked = rateLimit(req, t0 + 20_000);
    assert.deepEqual(blocked, { allowed: false, remaining: 0, retryAfterSeconds: 40 });

    // Sub-second remainder rounds up to at least 1 second
    const almostExpired = rateLimit(req, t0 + WINDOW_MS - 250);
    assert.deepEqual(almostExpired, { allowed: false, remaining: 0, retryAfterSeconds: 1 });

    // Exactly WINDOW_MS after t0, the first entry expires and one slot opens
    const reopened = rateLimit(req, t0 + WINDOW_MS);
    assert.deepEqual(reopened, { allowed: true, remaining: 0, retryAfterSeconds: 0 });

    // Next request at t0 + WINDOW_MS is blocked until t0 + 5_000 + WINDOW_MS (5s away)
    const blockedAgain = rateLimit(req, t0 + WINDOW_MS);
    assert.deepEqual(blockedAgain, { allowed: false, remaining: 0, retryAfterSeconds: 5 });
  } finally {
    resetRateLimits();
  }
});

test("rateLimit preserves exact counts across rolling windows and buffer compaction", () => {
  resetRateLimits();
  try {
    const req = ipReq("198.51.100.11");
    const t0 = 200_000;

    // Push 100 requests at t0 and 50 requests at t0 + 30_000
    for (let i = 0; i < 100; i += 1) {
      const b = rateLimit(req, t0);
      assert.equal(b.allowed, true);
      assert.equal(b.remaining, LIMIT - 1 - i);
    }
    for (let i = 0; i < 50; i += 1) {
      const b = rateLimit(req, t0 + 30_000);
      assert.equal(b.allowed, true);
      assert.equal(b.remaining, LIMIT - 101 - i);
    }

    // At t0 + WINDOW_MS, the 100 entries from t0 expire (>= 64 and >= half of 150 -> triggers compaction),
    // leaving 50 active entries plus this new request (= 51 active).
    const afterCompact = rateLimit(req, t0 + WINDOW_MS);
    assert.deepEqual(afterCompact, {
      allowed: true,
      remaining: LIMIT - 51,
      retryAfterSeconds: 0,
    });

    // At t0 + 30_000 + WINDOW_MS, the 50 entries from t0 + 30_000 expire, leaving only afterCompact + this call (= 2 active).
    const afterSecondSlide = rateLimit(req, t0 + 30_000 + WINDOW_MS);
    assert.deepEqual(afterSecondSlide, {
      allowed: true,
      remaining: LIMIT - 2,
      retryAfterSeconds: 0,
    });
  } finally {
    resetRateLimits();
  }
});

test("rateLimit caps buckets at 5,000 entries using LRU eviction", () => {
  resetRateLimits();
  try {
    const baseNow = 300_000;
    const ip0 = ipReq("10.1.0.0");
    const ip1 = ipReq("10.1.0.1");

    // Seed ip0 with 10 requests so we can distinguish tracked vs freshly evicted
    for (let i = 0; i < 10; i += 1) {
      rateLimit(ip0, baseNow);
    }
    // Seed ip1 with 2 requests
    rateLimit(ip1, baseNow + 1);
    rateLimit(ip1, baseNow + 1);

    // Fill remaining 4,998 distinct buckets (total = 5,000)
    for (let i = 2; i < 5_000; i += 1) {
      rateLimit(ipReq(`10.1.${(i >> 8) & 255}.${i & 255}`), baseNow + 2);
    }

    // Touch ip0 so it moves to the MRU tail, making ip1 the LRU entry
    const touchedIp0 = rateLimit(ip0, baseNow + 3);
    assert.equal(touchedIp0.remaining, LIMIT - 11);

    // Insert 5,001st distinct client -> evicts LRU (ip1), keeping ip0
    const overflow = rateLimit(ipReq("10.2.0.1"), baseNow + 4);
    assert.equal(overflow.remaining, LIMIT - 1);

    // ip1 was evicted, so its next request starts a fresh bucket (LIMIT - 1 instead of LIMIT - 3)
    const evictedIp1 = rateLimit(ip1, baseNow + 5);
    assert.equal(evictedIp1.remaining, LIMIT - 1);

    // ip0 survived eviction, so its budget continues from 11 -> 12
    const survivingIp0 = rateLimit(ip0, baseNow + 6);
    assert.equal(survivingIp0.remaining, LIMIT - 12);
  } finally {
    resetRateLimits();
  }
});

test("rateLimit handles throttled expiry sweeps and non-monotonic timestamps safely", () => {
  resetRateLimits();
  try {
    const t0 = 500_000;
    for (let i = 0; i < 5_000; i += 1) {
      rateLimit(ipReq(`10.3.${(i >> 8) & 255}.${i & 255}`), t0);
    }

    // Trigger initial sweep + eviction at t0 + 1
    rateLimit(ipReq("10.4.0.1"), t0 + 1);

    // Non-monotonic timestamp before lastSweepAt still caps buckets via LRU without throwing
    const earlier = rateLimit(ipReq("10.4.0.2"), t0 - 10_000);
    assert.equal(earlier.allowed, true);
    assert.equal(earlier.remaining, LIMIT - 1);

    // After WINDOW_MS elapses, sweep clears expired buckets and new caller is tracked cleanly
    const afterWindow = rateLimit(ipReq("10.4.0.3"), t0 + WINDOW_MS + 10);
    assert.equal(afterWindow.allowed, true);
    assert.equal(afterWindow.remaining, LIMIT - 1);
  } finally {
    resetRateLimits();
  }
});

test("resetRateLimits clears all caller budgets and sweep state", () => {
  resetRateLimits();
  try {
    const req = ipReq("198.51.100.20");
    const t0 = 600_000;
    for (let i = 0; i < LIMIT; i += 1) {
      assert.equal(rateLimit(req, t0).allowed, true);
    }
    assert.equal(rateLimit(req, t0).allowed, false);

    resetRateLimits();

    const fresh = rateLimit(req, t0);
    assert.deepEqual(fresh, { allowed: true, remaining: LIMIT - 1, retryAfterSeconds: 0 });
  } finally {
    resetRateLimits();
  }
});

test("rateLimit extracts caller key with header precedence and anonymous fallback", () => {
  resetRateLimits();
  try {
    const t0 = 700_000;
    const r1 = reqFrom({
      "x-real-ip": "203.0.113.1",
      "x-vercel-forwarded-for": "203.0.113.2",
      "x-forwarded-for": "203.0.113.3, 203.0.113.4",
    });
    assert.equal(rateLimit(r1, t0).remaining, LIMIT - 1);
    assert.equal(rateLimit(ipReq("203.0.113.1"), t0).remaining, LIMIT - 2);

    const rForwarded = reqFrom({ "x-forwarded-for": "203.0.113.5, 198.51.100.1" });
    assert.equal(rateLimit(rForwarded, t0).remaining, LIMIT - 1);
    assert.equal(rateLimit(ipReq("203.0.113.5"), t0).remaining, LIMIT - 2);

    const anonA = reqFrom({});
    const anonB = reqFrom({});
    assert.equal(rateLimit(anonA, t0).remaining, LIMIT - 1);
    assert.equal(rateLimit(anonB, t0).remaining, LIMIT - 2);
  } finally {
    resetRateLimits();
  }
});

test("rateLimit stays fast for 200 calls under 5,005 active buckets", () => {
  resetRateLimits();
  try {
    const baseNow = 1_000_000;
    for (let i = 0; i < 5_005; i += 1) {
      rateLimit(ipReq(`10.9.${(i >> 8) & 255}.${i & 255}`), baseNow);
    }
    const hotReq = ipReq("198.51.100.99");
    const t0 = performance.now();
    for (let i = 0; i < 200; i += 1) {
      const budget = rateLimit(hotReq, baseNow + i);
      assert.equal(budget.allowed, true);
    }
    const elapsedMs = performance.now() - t0;
    assert.ok(
      elapsedMs < 10,
      `expected 200 calls under 5,005 active buckets to complete in < 10ms, took ${elapsedMs.toFixed(2)}ms`
    );
  } finally {
    resetRateLimits();
  }
});

test("mediaRateLimit supports Turbo burst capacity, continuous token refill, and O(1) speed", () => {
  resetRateLimits();
  try {
    const burst = Number(process.env.MEDIA_RELAY_RATE_LIMIT ?? DEFAULT_MEDIA_BURST_LIMIT);
    const req = ipReq("198.51.100.77");
    const t0 = 2_000_000;

    // Full burst allowed without 429 (covers multiple Turbo episodes)
    assert.ok(burst >= 2_400, "media burst allowance must absorb Turbo multi-segment downloads");
    for (let i = 0; i < burst; i += 1) {
      const b = mediaRateLimit(req, t0);
      assert.equal(b.allowed, true);
      assert.equal(b.remaining, burst - 1 - i);
    }

    // Next immediate call is rate-limited with retryAfterSeconds >= 1
    const denied = mediaRateLimit(req, t0);
    assert.equal(denied.allowed, false);
    assert.equal(denied.remaining, 0);
    assert.ok(denied.retryAfterSeconds >= 1);

    // After 1 second, tokens refill continuously (burst / 60 tokens/sec)
    const refilled = mediaRateLimit(req, t0 + 1_000);
    assert.equal(refilled.allowed, true);
    assert.equal(refilled.remaining, Math.floor(burst / 60) - 1);

    // Performance under 5,005 active buckets stays well under 10ms
    for (let i = 0; i < 5_005; i += 1) {
      mediaRateLimit(ipReq(`10.8.${(i >> 8) & 255}.${i & 255}`), t0 + 2_000);
    }
    const hot = ipReq("198.51.100.88");
    const start = performance.now();
    for (let i = 0; i < 200; i += 1) {
      assert.equal(mediaRateLimit(hot, t0 + 2_000 + i).allowed, true);
    }
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 10, `expected 200 mediaRateLimit calls in < 10ms, took ${elapsed.toFixed(2)}ms`);
  } finally {
    resetRateLimits();
  }
});

test("applyCorsHeaders omits Vary: origin for wildcard (*) responses and sets it whenever Access-Control-Allow-Origin is not *", () => {
  const captureHeaders = (headers: Record<string, string>) => {
    const out: Record<string, string> = {};
    const res = {
      setHeader(key: string, value: string) {
        out[key.toLowerCase()] = String(value);
      },
    } as unknown as ServerResponse;
    applyCorsHeaders(reqFrom(headers), res);
    return out;
  };

  // No Origin header -> wildcard `*`, no Vary: origin
  const noOrigin = captureHeaders({ host: "zenkai.devs.surf" });
  assert.equal(noOrigin["access-control-allow-origin"], "*");
  assert.equal(noOrigin.vary, undefined);

  // Same-origin Origin header -> echoed origin WITH Vary: origin (prevents edge-cache CORS poisoning)
  const sameOrigin = captureHeaders({
    host: "zenkai.devs.surf",
    origin: "https://zenkai.devs.surf",
  });
  assert.equal(sameOrigin["access-control-allow-origin"], "https://zenkai.devs.surf");
  assert.equal(sameOrigin.vary, "origin");

  // Cross-origin allowlisted Capacitor origin -> echoed origin WITH Vary: origin
  const capacitor = captureHeaders({
    host: "zenkai.devs.surf",
    origin: "https://localhost",
  });
  assert.equal(capacitor["access-control-allow-origin"], "https://localhost");
  assert.equal(capacitor.vary, "origin");

  // Disallowed cross-origin -> "null" WITH Vary: origin
  const disallowed = captureHeaders({
    host: "zenkai.devs.surf",
    origin: "https://evil.example",
  });
  assert.equal(disallowed["access-control-allow-origin"], "null");
  assert.equal(disallowed.vary, "origin");
});
