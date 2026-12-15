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
  exposeHeaders = "Content-Length, Content-Range, Content-Disposition, Content-Type"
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
  res.setHeader("access-control-allow-headers", "Range, Accept, Content-Type");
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
const buckets = new Map<string, number[]>();

/** Exposed so a test (and a long-lived instance) can start from empty. */
export function resetRateLimits(): void {
  buckets.clear();
}

const callerOf = (req: IncomingMessage): string => {
  for (const name of ["x-real-ip", "x-vercel-forwarded-for", "x-forwarded-for"]) {
    const value = headerOf(req, name);
    if (value) return value.split(",")[0].trim();
  }
  return "anonymous";
};

export function rateLimit(req: IncomingMessage, now = Date.now()): Budget {
  if (!Number.isFinite(LIMIT) || LIMIT <= 0) {
    return { allowed: true, remaining: Number.POSITIVE_INFINITY, retryAfterSeconds: 0 };
  }
  const key = callerOf(req);
  const seen = (buckets.get(key) ?? []).filter((at) => now - at < WINDOW_MS);
  if (seen.length >= LIMIT) {
    const oldest = seen[0];
    const retryAfterSeconds = Math.max(1, Math.ceil((WINDOW_MS - (now - oldest)) / 1000));
    // Keep the trimmed list so the window keeps sliding.
    buckets.set(key, seen);
    return { allowed: false, remaining: 0, retryAfterSeconds };
  }
  seen.push(now);
  buckets.set(key, seen);
  // A relay sees many clients; an unbounded map of them is a leak.
  if (buckets.size > 5_000) {
    for (const [other, times] of buckets) {
      if (!times.length || now - times[times.length - 1] > WINDOW_MS) buckets.delete(other);
    }
  }
  return { allowed: true, remaining: LIMIT - seen.length, retryAfterSeconds: 0 };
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

const defaultResolver: HostResolver = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((entry) => ({
    address: entry.address,
    family: entry.family,
  }));

let resolveHost: HostResolver = defaultResolver;

/** Tests (and a self-hosted deployment behind split DNS) may replace this. */
export function setHostResolver(resolver: HostResolver | null): void {
  resolveHost = resolver ?? defaultResolver;
}

/** True for every range a relay must never reach: loopback, LAN, metadata. */
export function isPrivateAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, "");
  const family = isIP(bare);
  if (family === 4) {
    const [a, b] = bare.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (family === 6) {
    const normal = bare.toLowerCase();
    const dotted = normal.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (dotted) return isPrivateAddress(dotted[1]);
    // URL normalises `::ffff:127.0.0.1` into hex; unwrap it the same way.
    const hexed = normal.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexed) {
      const high = parseInt(hexed[1], 16);
      const low = parseInt(hexed[2], 16);
      return isPrivateAddress(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
    }
    return (
      normal === "::" ||
      normal === "::1" ||
      normal.startsWith("::") ||
      normal.startsWith("fc") ||
      normal.startsWith("fd") ||
      normal.startsWith("fe80") ||
      normal.startsWith("ff")
    );
  }
  return true; // not an address at all: never let it through
}

/**
 * Resolves `hostname` and refuses when *any* answer is internal. Refusing on
 * one bad answer rather than choosing a good one matters: `fetch` resolves
 * again, and the one it picks is not ours to control.
 */
export async function isPublicHost(hostname: string): Promise<boolean> {
  const bare = hostname.replace(/^\[|\]$/g, "");
  if (isIP(bare)) return !isPrivateAddress(bare);
  try {
    const answers = await resolveHost(bare);
    if (!answers.length) return false;
    return answers.every((answer) => !isPrivateAddress(answer.address));
  } catch {
    return false;
  }
}
