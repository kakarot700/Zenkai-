// ─────────────────────────────────────────────────────────────
//  Shared Edge Utilities for Cloudflare Pages Functions (/functions/api/*)
//
//  Pure Web Fetch runtime — zero Node `IncomingMessage` assumptions, strict
//  SSRF protection (HTTPS-only, private/loopback/metadata IPv4/IPv6 block,
//  manual hop-by-hop redirect validation), and same-origin CORS enforcement.
// ─────────────────────────────────────────────────────────────

import {
  createHeaderTimeoutController,
  DEFAULT_HEADER_TIMEOUT_MS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  wrapResponseWithIdleTimeout,
  type HeaderTimeoutHandle,
} from "../../src/server/streamTimeout";
import type { QuotaEnvLike } from "../../src/server/mediaQuota";
import {
  isPrivateIp128,
  normalizeClientQuotaKey,
  rewritePlaylistText,
} from "../../src/server/mediaFastPath";

export interface EdgeEnv extends QuotaEnvLike {
  ALLOWED_RELAY_ORIGINS?: string;
  MEDIA_HEADER_TIMEOUT_MS?: string;
  MEDIA_IDLE_TIMEOUT_MS?: string;
}

export interface EdgeContext {
  request: Request;
  env: EdgeEnv;
  waitUntil?: (promise: Promise<unknown>) => void;
}

/** Extracts and normalizes caller IP key for Cloudflare Pages Functions rate/byte limiting. */
export function edgeCallerKey(request: Request): string {
  for (const name of ["cf-connecting-ip", "x-real-ip", "x-forwarded-for"]) {
    const value = request.headers.get(name);
    if (value && value.trim()) return normalizeClientQuotaKey(value);
  }
  return "anonymous";
}

export const EDGE_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const BLOCKED_HOSTNAME =
  /^(localhost|.*\.localhost|.*\.local|.*\.internal|metadata\.google\.internal|0\.0\.0\.0)$/i;

/** Check whether a literal IPv4/IPv6 string points to loopback, LAN, CGNAT, 128-bit IPv6 private/mapped, or metadata ranges. */
export function isPrivateIpLiteral(raw: string): boolean {
  const bare = raw.replace(/^\[|\]$/g, "").trim().toLowerCase();
  if (!bare) return false;
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(bare) || bare.includes(":")) {
    return isPrivateIp128(bare);
  }
  return false;
}

/** Strict URL validator for outbound fetches on Cloudflare Edge. */
export function edgeTargetUrl(raw: unknown): URL | null {
  if (typeof raw !== "string" || !raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const host = url.hostname.toLowerCase();
  if (!host || BLOCKED_HOSTNAME.test(host)) return null;
  // Block DNS-rebinding helper domains like *.127.0.0.1.nip.io
  if (/(?:^|\.)(127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+)\./.test(host)) {
    return null;
  }
  const bare = host.replace(/^\[|\]$/g, "");
  if (isPrivateIpLiteral(bare)) return null;
  const isIp = /^\d+\.\d+\.\d+\.\d+$/.test(bare) || bare.includes(":");
  if (!isIp && !host.includes(".")) return null;
  return url;
}

export const EDGE_CAPACITOR_ORIGINS = new Set([
  "https://localhost",
  "http://localhost",
  "capacitor://localhost",
]);

export function edgeCorsFor(request: Request, env?: EdgeEnv): string {
  const origin = (request.headers.get("origin") ?? "").replace(/\/$/, "");
  if (!origin) return "*";
  if (EDGE_CAPACITOR_ORIGINS.has(origin)) return origin;
  const allowlist = (env?.ALLOWED_RELAY_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim().replace(/\/$/, ""))
    .filter(Boolean);
  if (allowlist.includes(origin)) return origin;
  try {
    const reqOrigin = new URL(request.url).origin;
    if (origin === reqOrigin) return origin;
  } catch {
    // fall through
  }
  return "null";
}

export function edgeBaseHeaders(request: Request, env?: EdgeEnv): Headers {
  const cors = edgeCorsFor(request, env);
  const headers = new Headers({
    "access-control-allow-origin": cors,
    "access-control-expose-headers":
      "Content-Length, Content-Range, Accept-Ranges, Content-Disposition, Content-Type, Retry-After",
    "x-content-type-options": "nosniff",
  });
  if (cors !== "*") headers.set("vary", "origin");
  return headers;
}

export function edgePreflight(
  request: Request,
  env?: EdgeEnv,
  methods = "GET, HEAD, OPTIONS"
): Response {
  const headers = edgeBaseHeaders(request, env);
  headers.set("access-control-allow-methods", methods);
  headers.set("access-control-allow-headers", "Range, If-Range, Accept, Content-Type");
  headers.set("access-control-max-age", "86400");
  return new Response(null, { status: 204, headers });
}

export function edgeRefererFor(target: URL): string {
  if (/(^|\.)(megaplay|megavid)\.(buzz|su|xyz|com)$/i.test(target.hostname)) return target.origin + "/";
  if (/(^|\.)megavid\.se$/i.test(target.hostname)) return "https://megavid.buzz/";
  if (/(^|\.)(zokoanime\.video|dramahot\.top|drama1\.cfd)$/i.test(target.hostname)) {
    return "https://zokoanime.video/";
  }
  if (/(^|\.)xxiku\.com$/i.test(target.hostname)) return "https://player.xxiku.com/";
  if (/(^|\.)(kuroko\.cc|sssrr\.org)$/i.test(target.hostname)) return "https://kuroko.cc/";
  if (/(^|\.)vidhawk\.buzz$/i.test(target.hostname)) return "https://vidhawk.buzz/";
  if (/(^|\.)tryembed\.us\.cc$/i.test(target.hostname)) return "https://tryembed.us.cc/";
  if (/(^|\.)babastream\.top$/i.test(target.hostname)) return "https://babastream.top/";
  if (/(^|\.)aniembed\.se$/i.test(target.hostname)) return "https://aniembed.se/";
  if (/(^|\.)vidnest\.fun$/i.test(target.hostname)) return "https://vidnest.fun/";
  if (/(^|\.)vidy\.st$/i.test(target.hostname)) return "https://www.vidy.st/";
  if (/(^|\.)mysubsplay\.com$/i.test(target.hostname)) return "https://megaplay.buzz/";
  return "https://megaplay.buzz/";
}

export function edgeUpstreamHeaders(target: URL): Record<string, string> {
  const referer = edgeRefererFor(target);
  return {
    "user-agent": EDGE_UA,
    referer,
    origin: new URL(referer).origin,
    "x-requested-with": "XMLHttpRequest",
    accept: "*/*",
  };
}

export function edgePlainHeaders(): Record<string, string> {
  return {
    "user-agent": EDGE_UA,
    accept: "*/*",
    "accept-language": "en-US,en;q=0.9",
  };
}

const MAX_REDIRECTS = 5;
const EDGE_UPSTREAM_TIMEOUT_MS = DEFAULT_HEADER_TIMEOUT_MS;
const EDGE_MAX_RETRIES = 3;
const EDGE_RETRY_BASE_MS = 200;
const EDGE_MAX_RETRY_BACKOFF_MS = 3_000;
const EDGE_MAX_RETRY_AFTER_MS = 5_000;
const EDGE_RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

function readEdgeTimeoutMs(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseEdgeRetryAfterMs(raw: string | null, maxMs = EDGE_MAX_RETRY_AFTER_MS, now = Date.now()): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds <= 0) return 0;
    return Math.min(maxMs, seconds * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(maxMs, Math.max(0, dateMs - now));
  }
  return null;
}

function edgeRetryBackoffMs(
  attempt: number,
  response: Response,
  baseMs: number,
  maxRetryAfterMs: number
): number {
  if (response.status === 429) {
    const retryAfter = parseEdgeRetryAfterMs(response.headers.get("retry-after"), maxRetryAfterMs);
    if (retryAfter !== null) return Math.max(baseMs, retryAfter);
  }
  const exp = Math.min(EDGE_MAX_RETRY_BACKOFF_MS, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(exp * (0.75 + Math.random() * 0.5));
}

function withEdgeRangeHeaders(
  base: Record<string, string>,
  range?: string | null,
  ifRange?: string | null
): Record<string, string> {
  if (!range && !ifRange) return base;
  const merged = { ...base };
  if (range) merged.range = range;
  if (ifRange) merged["if-range"] = ifRange;
  return merged;
}

function edgeWaitWithSignal(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchRedirectSafe(
  target: URL,
  init: {
    method?: string;
    headers: Record<string, string>;
    signal?: AbortSignal | null;
    headerTimeoutMs: number;
  }
): Promise<{ response: Response; timeoutHandle: HeaderTimeoutHandle; finalUrl: URL }> {
  const timeoutHandle = createHeaderTimeoutController(init.signal, init.headerTimeoutMs);
  let current: URL | null = target;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!current || !edgeTargetUrl(current.toString())) {
        throw new Error("A redirect left safe public https targets.");
      }
      const response: Response = await fetch(current.toString(), {
        method: init.method ?? "GET",
        redirect: "manual",
        headers: init.headers,
        signal: timeoutHandle.controller.signal,
      });
      if (response.status < 300 || response.status >= 400) {
        timeoutHandle.clearHeaderTimeout();
        return { response, timeoutHandle, finalUrl: current };
      }
      const location: string | null = response.headers.get("location");
      if (!location) {
        timeoutHandle.clearHeaderTimeout();
        return { response, timeoutHandle, finalUrl: current };
      }
      await response.body?.cancel().catch(() => undefined);
      try {
        current = new URL(location, current);
      } catch {
        timeoutHandle.clearHeaderTimeout();
        return { response, timeoutHandle, finalUrl: current };
      }
    }
    throw new Error("Too many redirects.");
  } catch (err) {
    timeoutHandle.cleanup();
    throw err;
  }
}

export async function edgeFetchUpstreamWithFinalUrl(
  target: URL,
  init: {
    method?: string;
    signal?: AbortSignal | null;
    timeoutMs?: number;
    headerTimeoutMs?: number;
    idleTimeoutMs?: number;
    env?: EdgeEnv;
    range?: string | null;
    ifRange?: string | null;
    maxRetries?: number;
    retryBaseMs?: number;
    maxRetryAfterMs?: number;
  } = {}
): Promise<{ response: Response; finalUrl: URL }> {
  const method = init.method ?? "GET";
  const headerTimeoutMs =
    init.headerTimeoutMs ??
    init.timeoutMs ??
    readEdgeTimeoutMs(init.env?.MEDIA_HEADER_TIMEOUT_MS, EDGE_UPSTREAM_TIMEOUT_MS);
  const idleTimeoutMs =
    init.idleTimeoutMs ??
    readEdgeTimeoutMs(init.env?.MEDIA_IDLE_TIMEOUT_MS, DEFAULT_STREAM_IDLE_TIMEOUT_MS);
  const maxRetries = Math.max(0, init.maxRetries ?? EDGE_MAX_RETRIES);
  const retryBaseMs = Math.max(1, init.retryBaseMs ?? EDGE_RETRY_BASE_MS);
  const maxRetryAfterMs = Math.max(retryBaseMs, init.maxRetryAfterMs ?? EDGE_MAX_RETRY_AFTER_MS);

  const finalize = (attempt: {
    response: Response;
    timeoutHandle: HeaderTimeoutHandle;
    finalUrl: URL;
  }): { response: Response; finalUrl: URL } => {
    if (method === "HEAD" || !attempt.response.body) {
      attempt.timeoutHandle.cleanup();
      return { response: attempt.response, finalUrl: attempt.finalUrl };
    }
    const wrapped = wrapResponseWithIdleTimeout(attempt.response, {
      idleTimeoutMs,
      onTimeout: (err) => {
        if (!attempt.timeoutHandle.controller.signal.aborted) {
          attempt.timeoutHandle.controller.abort(err);
        }
      },
      onComplete: () => {
        attempt.timeoutHandle.cleanup();
      },
    });
    return { response: wrapped, finalUrl: attempt.finalUrl };
  };

  let activeHeaders = withEdgeRangeHeaders(edgeUpstreamHeaders(target), init.range, init.ifRange);
  let current = await fetchRedirectSafe(target, {
    method,
    headers: activeHeaders,
    signal: init.signal,
    headerTimeoutMs,
  });
  if (current.response.ok) return finalize(current);

  if (current.response.status === 401 || current.response.status === 403) {
    current.timeoutHandle.cleanup();
    await current.response.body?.cancel().catch(() => undefined);
    try {
      activeHeaders = withEdgeRangeHeaders(edgePlainHeaders(), init.range, init.ifRange);
      const plain = await fetchRedirectSafe(target, {
        method,
        headers: activeHeaders,
        signal: init.signal,
        headerTimeoutMs,
      });
      if (plain.response.ok || !EDGE_RETRYABLE_STATUSES.has(plain.response.status)) {
        return finalize(plain);
      }
      current = plain;
    } catch {
      return finalize(current);
    }
  }

  for (
    let attempt = 1;
    attempt <= maxRetries && EDGE_RETRYABLE_STATUSES.has(current.response.status);
    attempt += 1
  ) {
    const delayMs = edgeRetryBackoffMs(attempt, current.response, retryBaseMs, maxRetryAfterMs);
    current.timeoutHandle.cleanup();
    await current.response.body?.cancel().catch(() => undefined);
    try {
      await edgeWaitWithSignal(delayMs, init.signal);
      current = await fetchRedirectSafe(target, {
        method,
        headers: activeHeaders,
        signal: init.signal,
        headerTimeoutMs,
      });
      if (current.response.ok) return finalize(current);
    } catch {
      return finalize(current);
    }
  }

  return finalize(current);
}

export async function edgeFetchUpstream(
  target: URL,
  init: Parameters<typeof edgeFetchUpstreamWithFinalUrl>[1] = {}
): Promise<Response> {
  const { response } = await edgeFetchUpstreamWithFinalUrl(target, init);
  return response;
}

export function edgeRewritePlaylist(text: string, base: URL): string {
  return rewritePlaylistText(text, base);
}

export function edgeDisguisedMediaType(body: ArrayBuffer): "video/mp2t" | "video/mp4" | null {
  const bytes = new Uint8Array(body);
  if (bytes.byteLength >= 376 && bytes[0] === 0x47 && bytes[188] === 0x47) {
    return "video/mp2t";
  }
  // Some CDNs prepend a small fake PNG/JPG header before MPEG-TS packets.
  const scanLimit = Math.min(1024, bytes.byteLength - 377);
  for (let offset = 1; offset <= scanLimit; offset += 1) {
    if (bytes[offset] === 0x47 && bytes[offset + 188] === 0x47 && bytes[offset + 376] === 0x47) {
      return "video/mp2t";
    }
  }
  if (bytes.byteLength >= 12) {
    const box = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    if (box === "ftyp" || box === "styp" || box === "moof" || box === "sidx" || box === "moov") {
      return "video/mp4";
    }
  }
  return null;
}

export function edgeJson(request: Request, env: EdgeEnv | undefined, status: number, body: unknown, cacheControl?: string): Response {
  const headers = edgeBaseHeaders(request, env);
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("cache-control", cacheControl ?? (status === 200 ? "private, max-age=240" : "no-store"));
  return new Response(JSON.stringify(body), { status, headers });
}
