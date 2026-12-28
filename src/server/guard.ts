// ─────────────────────────────────────────────────────────────
//  Who may call a relay, and how often.
//
//  The three endpoints in `api/` fetch other people's bytes on our behalf.
//  That is their job, and it is also the thing that makes them worth abusing:
//  an open relay spends this deployment's bandwidth and its IP reputation on
//  somebody else's traffic, and a relay that answers `Access-Control-Allow-
//  Origin: *` lets any page in the world read what it fetches.
//
//  So two cheap guards sit in front of all three:
//
//    · an origin policy — same-origin, or an explicit `ALLOWED_RELAY_ORIGINS`
//      list. A browser that is not on it cannot read the answer;
//    · a sliding-window budget per caller per instance. Serverless instances
//      are many and short-lived, so this is a speed bump rather than a wall —
//      enough to stop one hot client, honest about the rest.
// ─────────────────────────────────────────────────────────────

import { lookup } from "node:dns/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { isPrivateIp128, normalizeClientQuotaKey } from "./mediaFastPath.js";
import {
  BYTE_CHARGE_FLUSH_THRESHOLD,
  chargeMediaByteQuota,
  checkMediaByteQuota,
  consumeMediaRequestQuota,
  DEFAULT_MEDIA_BYTE_BURST,
  DEFAULT_MEDIA_BYTE_REFILL_PER_MIN,
  DEFAULT_MEDIA_BYTE_REFILL_PER_SEC,
  resetMediaQuotas,
  setMediaQuotaStore,
  type QuotaBudget,
  type QuotaStore,
} from "./mediaQuota.js";

export {
  BYTE_CHARGE_FLUSH_THRESHOLD,
  DEFAULT_MEDIA_BYTE_BURST,
  DEFAULT_MEDIA_BYTE_REFILL_PER_MIN,
  DEFAULT_MEDIA_BYTE_REFILL_PER_SEC,
  setMediaQuotaStore,
  type QuotaBudget,
  type QuotaStore,
};

/** Paths the app itself calls; they are always same-origin in practice. */
export const RELAY_ORIGINS = (process.env.ALLOWED_RELAY_ORIGINS ?? "")
  .split(",")
  .map((origin) => origin.trim().replace(/\/$/, ""))
  .filter(Boolean);

/** Built-in Capacitor WebView origins used by the installed Zenkai mobile app. */
export const CAPACITOR_ORIGINS = new Set([
  "https://localhost",
  "http://localhost",
  "capacitor://localhost",
  "ionic://localhost",
]);

/** The origin to send back in `Access-Control-Allow-Origin`. */
const headerOf = (req: IncomingMessage, name: string): string => {
  const value = req.headers?.[name];
  const first = Array.isArray(value) ? value[0] : value;
  return (first ?? "").toString();
};

export function corsFor(req: IncomingMessage): string {
  const origin = headerOf(req, "origin").replace(/\/$/, "");
  // No `Origin` header: a same-origin navigation, a <video>, or a test client.
  // Nothing cross-origin is reading the body, so the permissive value is safe.
  if (!origin) return "*";
  if (CAPACITOR_ORIGINS.has(origin)) return origin;
  if (RELAY_ORIGINS.includes(origin)) return origin;
  // A browser always sends `Origin` cross-origin. Echoing the request's own
  // host keeps the app's own pages working behind any preview/proxy domain
  // without opening the relay to strangers.
  const host = headerOf(req, "host");
  if (host) {
    try {
      const requestOrigin = new URL(`https://${host}`).origin;
      if (origin === requestOrigin) return origin;
    } catch {
      /* fall through to the refusal */
    }
  }
  return "null";
}

export function applyCorsHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  exposeHeaders = "Content-Length, Content-Range, Accept-Ranges, Content-Disposition, Content-Type, Retry-After"
): string {
  const cors = corsFor(req);
  res.setHeader("access-control-allow-origin", cors);
  res.setHeader("access-control-expose-headers", exposeHeaders);
  if (cors !== "*") res.setHeader("vary", "origin");
  return cors;
}

export function handleCorsPreflight(
  req: IncomingMessage,
  res: ServerResponse,
  methods = "GET, HEAD, OPTIONS"
): boolean {
  if (req.method !== "OPTIONS") return false;
  applyCorsHeaders(req, res);
  res.setHeader("access-control-allow-methods", methods);
  res.setHeader("access-control-allow-headers", "Range, If-Range, Accept, Content-Type");
  res.setHeader("access-control-max-age", "86400");
  res.statusCode = 204;
  res.end();
  return true;
}

export function isOriginAllowed(req: IncomingMessage): boolean {
  const origin = headerOf(req, "origin");
  if (!origin) return true;
  return corsFor(req) !== "null";
}

export interface Budget {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

/**
 * A sliding window of `limit` requests per `windowMs`, keyed by caller.
 *
 * The key prefers the platform's own client-IP header over `x-forwarded-for`,
 * which any client can write. When no address is available every caller shares
 * one bucket: stricter for the honest, but it degrades toward *refusing* work
 * rather than *doing* it, which is the right direction for a relay.
 */
const WINDOW_MS = 60_000;
/** Enough headroom for a full 24-minute episode (~250-360 HLS segments) plus active playback. */
export const DEFAULT_RELAY_RATE_LIMIT = 960;
const LIMIT = Number(process.env.RELAY_RATE_LIMIT ?? DEFAULT_RELAY_RATE_LIMIT);
/**
 * Burst-friendly token bucket capacity for `/api/media` so Turbo multi-segment
 * downloads (up to 48 parallel workers + hedged retries + live playback) never
 * self-429 while still capping sustained abuse per caller IP.
 */
export const DEFAULT_MEDIA_BURST_LIMIT = 2_400;
const MEDIA_BURST = Number(process.env.MEDIA_RELAY_RATE_LIMIT ?? DEFAULT_MEDIA_BURST_LIMIT);
export const DEFAULT_MEDIA_REFILL_PER_SEC = MEDIA_BURST / 60;
const MAX_BUCKETS = 5_000;
const COMPACT_THRESHOLD = 64;

interface Bucket {
  times: number[];
  head: number;
}

interface TokenBucket {
  tokens: number;
  updatedAt: number;
}

const buckets = new Map<string, Bucket>();
const mediaBuckets = new Map<string, TokenBucket>();
let lastSweepAt = Number.NEGATIVE_INFINITY;
let lastMediaSweepAt = Number.NEGATIVE_INFINITY;

/** Exposed so a test (and a long-lived instance) can start from empty. */
export function resetRateLimits(): void {
  buckets.clear();
  mediaBuckets.clear();
  lastSweepAt = Number.NEGATIVE_INFINITY;
  lastMediaSweepAt = Number.NEGATIVE_INFINITY;
  resetMediaQuotas();
}

export const mediaCallerKey = (req: IncomingMessage): string => {
  for (const name of ["x-real-ip", "x-vercel-forwarded-for", "x-forwarded-for"]) {
    const value = headerOf(req, name);
    if (value) return normalizeClientQuotaKey(value);
  }
  return "anonymous";
};

const callerOf = mediaCallerKey;

export function rateLimit(req: IncomingMessage, now = Date.now()): Budget {
  if (!Number.isFinite(LIMIT) || LIMIT <= 0) {
    return { allowed: true, remaining: Number.POSITIVE_INFINITY, retryAfterSeconds: 0 };
  }
  const key = callerOf(req);
  const existing = buckets.get(key);
  const bucket: Bucket = existing ?? { times: [], head: 0 };

  while (bucket.head < bucket.times.length && now - bucket.times[bucket.head] >= WINDOW_MS) {
    bucket.head += 1;
  }
  if (bucket.head === bucket.times.length) {
    bucket.times.length = 0;
    bucket.head = 0;
  } else if (bucket.head >= COMPACT_THRESHOLD && bucket.head * 2 >= bucket.times.length) {
    bucket.times = bucket.times.slice(bucket.head);
    bucket.head = 0;
  }

  const count = bucket.times.length - bucket.head;
  if (count >= LIMIT) {
    const oldest = bucket.times[bucket.head];
    const retryAfterSeconds = Math.max(1, Math.ceil((WINDOW_MS - (now - oldest)) / 1000));
    // Refresh LRU position so an actively limited caller stays tracked.
    if (existing) buckets.delete(key);
    buckets.set(key, bucket);
    return { allowed: false, remaining: 0, retryAfterSeconds };
  }

  bucket.times.push(now);
  // Move accessed key to the tail to maintain O(1) LRU order.
  if (existing) buckets.delete(key);
  buckets.set(key, bucket);

  // A relay sees many clients; keep the map bounded without per-request full scans.
  if (buckets.size > MAX_BUCKETS) {
    if (now - lastSweepAt >= WINDOW_MS) {
      lastSweepAt = now;
      for (const [other, entry] of buckets) {
        if (
          entry.head >= entry.times.length ||
          now - entry.times[entry.times.length - 1] >= WINDOW_MS
        ) {
          buckets.delete(other);
        }
      }
    }
    while (buckets.size > MAX_BUCKETS) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
  }

  const active = bucket.times.length - bucket.head;
  return { allowed: true, remaining: LIMIT - active, retryAfterSeconds: 0 };
}

/**
 * O(1) per-IP token bucket for `/api/media`. Absorbs high-concurrency Turbo
 * segment bursts cleanly while refilling continuously and bounding memory via
 * LRU eviction at `MAX_BUCKETS`.
 */
export function mediaRateLimit(req: IncomingMessage, now = Date.now()): Budget {
  if (!Number.isFinite(MEDIA_BURST) || MEDIA_BURST <= 0) {
    return { allowed: true, remaining: Number.POSITIVE_INFINITY, retryAfterSeconds: 0 };
  }
  const refillPerSec = MEDIA_BURST / 60;
  const key = callerOf(req);
  const existing = mediaBuckets.get(key);
  let tokens: number;
  if (existing) {
    const elapsedSec = Math.max(0, (now - existing.updatedAt) / 1000);
    tokens = Math.min(MEDIA_BURST, existing.tokens + elapsedSec * refillPerSec);
  } else {
    tokens = MEDIA_BURST;
  }

  if (tokens < 1) {
    const retryAfterSeconds = Math.max(1, Math.ceil((1 - tokens) / refillPerSec));
    const entry: TokenBucket = { tokens, updatedAt: now };
    if (existing) mediaBuckets.delete(key);
    mediaBuckets.set(key, entry);
    return { allowed: false, remaining: 0, retryAfterSeconds };
  }

  tokens -= 1;
  const entry: TokenBucket = { tokens, updatedAt: now };
  if (existing) mediaBuckets.delete(key);
  mediaBuckets.set(key, entry);

  if (mediaBuckets.size > MAX_BUCKETS) {
    if (now - lastMediaSweepAt >= WINDOW_MS) {
      lastMediaSweepAt = now;
      for (const [other, otherEntry] of mediaBuckets) {
        if (now - otherEntry.updatedAt >= WINDOW_MS) {
          mediaBuckets.delete(other);
        }
      }
    }
    while (mediaBuckets.size > MAX_BUCKETS) {
      const oldestKey = mediaBuckets.keys().next().value;
      if (oldestKey === undefined) break;
      mediaBuckets.delete(oldestKey);
    }
  }

  return { allowed: true, remaining: Math.floor(tokens), retryAfterSeconds: 0 };
}

/**
 * Shared-store-backed per-IP request rate limiter for `/api/media` (Node).
 * Uses Upstash Redis REST when configured, with bounded LRU in-memory fallback.
 */
export function mediaRequestQuota(req: IncomingMessage, now = Date.now()): Promise<QuotaBudget> {
  return consumeMediaRequestQuota(mediaCallerKey(req), { now });
}

/**
 * Shared-store-backed per-IP byte-budget pre-check for `/api/media` (Node).
 */
export function mediaByteQuotaCheck(
  req: IncomingMessage,
  requiredBytes = 1,
  now = Date.now()
): Promise<QuotaBudget> {
  return checkMediaByteQuota(mediaCallerKey(req), requiredBytes, { now });
}

/**
 * Shared-store-backed per-IP byte-budget charge for `/api/media` (Node).
 */
export function mediaByteQuotaCharge(
  req: IncomingMessage,
  bytes: number,
  now = Date.now()
): Promise<QuotaBudget> {
  return chargeMediaByteQuota(mediaCallerKey(req), bytes, { now });
}

// ── addresses ────────────────────────────────────────────────
//
// A hostname is not an address. `evil.127.0.0.1.nip.io` reads as a perfectly
// ordinary name and resolves to loopback, so the only check worth making is
// on the answers DNS gives. This lives here, next to the rest of the guard,
// and the resolver is swappable so the rules can be tested without a network.

export interface ResolvedAddress {
  address: string;
  family: number;
}

export type HostResolver = (hostname: string) => Promise<ResolvedAddress[]>;

/** Positive (public) host validation TTL: short enough to limit DNS rebinding, long enough to absorb bursts. */
export const PUBLIC_HOST_TTL_MS = 30_000;
/** Confirmed private host validation TTL: shorter window for negative results. */
export const PRIVATE_HOST_TTL_MS = 5_000;
/** Upper bound on cached hostnames to prevent unbounded memory growth. */
export const MAX_HOST_CACHE_ENTRIES = 1_000;

interface HostCacheEntry {
  allowed: boolean;
  expiresAt: number;
}

const hostCache = new Map<string, HostCacheEntry>();
const inFlightHostLookups = new Map<string, Promise<boolean>>();
let hostCacheGeneration = 0;

/** Clears cached DNS validation results and in-flight lookups (used by tests and resolver swaps). */
export function resetHostCache(): void {
  hostCacheGeneration += 1;
  hostCache.clear();
  inFlightHostLookups.clear();
}

function pruneHostCache(now: number): void {
  if (hostCache.size <= MAX_HOST_CACHE_ENTRIES) return;
  for (const [key, entry] of hostCache) {
    if (entry.expiresAt <= now) hostCache.delete(key);
  }
  if (hostCache.size <= MAX_HOST_CACHE_ENTRIES) return;
  for (const key of hostCache.keys()) {
    hostCache.delete(key);
    if (hostCache.size <= MAX_HOST_CACHE_ENTRIES) break;
  }
}

const defaultResolver: HostResolver = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((entry) => ({
    address: entry.address,
    family: entry.family,
  }));

let resolveHost: HostResolver = defaultResolver;

/** Tests (and a self-hosted deployment behind split DNS) may replace this. */
export function setHostResolver(resolver: HostResolver | null): void {
  resolveHost = resolver ?? defaultResolver;
  resetHostCache();
}

/** True for every range a relay must never reach: loopback, LAN, CGNAT, 128-bit IPv6 private/mapped, metadata. */
export function isPrivateAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, "");
  const family = isIP(bare);
  if (family === 4 || family === 6) {
    return isPrivateIp128(bare);
  }
  return true; // not an address at all: never let it through
}

/**
 * Resolves `hostname` and returns its validated public IP addresses, or `null`
 * if any resolved address is private/internal (preventing DNS-rebinding TOCTOU).
 */
export async function resolvePublicHostAddresses(hostname: string): Promise<ResolvedAddress[] | null> {
  const bare = hostname.replace(/^\[|\]$/g, "");
  if (!bare) return null;
  const literalFamily = isIP(bare);
  if (literalFamily) {
    return isPrivateAddress(bare) ? null : [{ address: bare, family: literalFamily }];
  }
  try {
    const answers = await resolveHost(bare.toLowerCase());
    if (!answers.length) return null;
    if (!answers.every((answer) => !isPrivateAddress(answer.address))) return null;
    return answers;
  } catch {
    return null;
  }
}

/**
 * Resolves `hostname` and refuses when *any* answer is internal. Refusing on
 * one bad answer rather than choosing a good one matters: `fetch` resolves
 * again, and the one it picks is not ours to control.
 */
export async function isPublicHost(hostname: string): Promise<boolean> {
  const bare = hostname.replace(/^\[|\]$/g, "");
  if (!bare) return false;
  if (isIP(bare)) return !isPrivateAddress(bare);

  const key = bare.toLowerCase();
  const now = Date.now();
  const cached = hostCache.get(key);
  if (cached) {
    if (cached.expiresAt > now) return cached.allowed;
    hostCache.delete(key);
  }

  const existing = inFlightHostLookups.get(key);
  if (existing) return existing;

  const generation = hostCacheGeneration;
  let pending: Promise<boolean> | null = null;
  pending = (async () => {
    try {
      const answers = await resolveHost(key);
      if (!answers.length) return false;
      const allowed = answers.every((answer) => !isPrivateAddress(answer.address));
      if (generation === hostCacheGeneration) {
        const resolvedAt = Date.now();
        const ttl = allowed ? PUBLIC_HOST_TTL_MS : PRIVATE_HOST_TTL_MS;
        hostCache.delete(key);
        hostCache.set(key, { allowed, expiresAt: resolvedAt + ttl });
        pruneHostCache(resolvedAt);
      }
      return allowed;
    } catch {
      return false;
    } finally {
      if (inFlightHostLookups.get(key) === pending) {
        inFlightHostLookups.delete(key);
      }
    }
  })();

  inFlightHostLookups.set(key, pending);
  return pending;
}
