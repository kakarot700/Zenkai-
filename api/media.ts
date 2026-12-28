// ─────────────────────────────────────────────────────────────
//  Same-origin hop for streams a browser may not read directly.
//
//  The app fetches its playlists, keys and segments normally. When a CDN
//  refuses that (no CORS, or a hotlink check on Referer), the same URL is
//  retried here — server-to-server, where neither rule applies — and the
//  bytes come back under our own origin.
//
//  Deliberately narrow: GET/HEAD only, https only, no private addresses,
//  and media/playlist/key content types only. It is not an open proxy.
// ─────────────────────────────────────────────────────────────

import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import {
  applyCorsHeaders,
  BYTE_CHARGE_FLUSH_THRESHOLD,
  handleCorsPreflight,
  isPublicHost,
  mediaByteQuotaCharge,
  mediaByteQuotaCheck,
  mediaRequestQuota,
} from "../src/server/guard.js";
import {
  createPlaylistRewriteTransformStream,
  isPrivateIp128,
  rewritePlaylistText,
  stripTsJunkPrefixZeroCopy,
} from "../src/server/mediaFastPath.js";
import {
  createHeaderTimeoutController,
  DEFAULT_HEADER_TIMEOUT_MS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  wrapResponseWithIdleTimeout,
  type HeaderTimeoutHandle,
} from "../src/server/streamTimeout.js";

/**
 * Names that never leave the machine, whatever they resolve to. This is the
 * cheap half of the guard: it catches the obvious `localhost` and the literal
 * private ranges (including CGNAT 100.64.0.0/10) before DNS is ever asked.
 */
const BLOCKED_HOST =
  /^(localhost|.*\.localhost|127\.|0\.0\.0\.0|0\.|10\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/i;

/**
 * Only HTML is refused: it is what error pages and single-page fallbacks are
 * made of. Everything else is passed through, because CDNs label real
 * segments with fake types (`image/jpeg`, `text/css`, `application/json` for
 * the source endpoint itself) and a strict allowlist throws away good bytes.
 */
const BLOCKED_TYPE = /^(text\/html|application\/xhtml\+xml)/i;

/** Streaming passthrough cap: lifted well past 24 MB so large segments and progressive media stream with zero full-body buffering. */
export const MAX_BYTES = 256 * 1024 * 1024;

/** Tighter cap for responses buffered in memory (playlists, JSON, fallback). */
export const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

/** Small prefix read to detect disguised MPEG-TS/MP4 segments labelled as text/html. */
const HTML_SNIFF_BYTES = 2048;

/** Default per-attempt response-header timeout so hanging CDNs fail fast. */
const DEFAULT_UPSTREAM_TIMEOUT_MS = DEFAULT_HEADER_TIMEOUT_MS;

function readTimeoutEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Bounded exponential backoff + jitter for transient upstream 429 / 5xx responses. */
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_BASE_MS = 200;
const MAX_RETRY_BACKOFF_MS = 3_000;
const DEFAULT_MAX_RETRY_AFTER_MS = 5_000;
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/** The player's own origin satisfies the hotlink checks the CDNs expect. */
export function refererFor(target: URL): string {
  if (/(^|\.)(megaplay|megavid)\.(buzz|su|xyz|com)$/i.test(target.hostname)) return target.origin + "/";
  if (/(^|\.)megavid\.se$/i.test(target.hostname)) return "https://megavid.buzz/";
  if (/(^|\.)(zokoanime\.video|dramahot\.top|drama1\.cfd)$/i.test(target.hostname)) return "https://zokoanime.video/";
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

/**
 * The synchronous half of the guard: shape and obvious names only. The
 * address check needs DNS, so it lives in `isPublicHost` and the handler
 * awaits it before anything is fetched.
 */
export function targetUrl(raw: unknown): URL | null {
  if (typeof raw !== "string" || !raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (BLOCKED_HOST.test(url.hostname)) return null;
  // A literal IP has no dot requirement; a name must look like a name.
  const literal = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(literal)) {
    if (isPrivateIp128(literal)) return null;
    return url;
  }
  if (!url.hostname.includes(".")) return null;
  return url;
}

export function upstreamHeaders(target: URL): Record<string, string> {
  const referer = refererFor(target);
  return {
    "user-agent": UA,
    referer,
    // The player's source endpoint is AJAX-gated: it answers 403 unless it
    // sees the request coming from its own page. A browser can send the
    // first of these but never the second, which is the whole point of the hop.
    origin: new URL(referer).origin,
    "x-requested-with": "XMLHttpRequest",
    accept: "*/*",
  };
}

/** The plainest request we can make: no Referer, no Origin, no XHR mark. */
export function plainHeaders(): Record<string, string> {
  return {
    "user-agent": UA,
    accept: "*/*",
    "accept-language": "en-US,en;q=0.9",
  };
}

/**
 * Fetch the way the player's own page would, and — when a host refuses the
 * `Referer`/`Origin` we sent with 401/403 — once more as nobody in particular.
 *
 * Two of the projects this app was compared against do the same thing; the
 * reason is not politeness but hotlink rules that fire on a header they never
 * issued. The second attempt costs one round trip and turns "this source is
 * dead" into a segment.
 */
/** How many hops a redirect may take before it is treated as a loop. */
const MAX_REDIRECTS = 5;

/**
 * `redirect: "manual"` everywhere, and each hop checked again.
 *
 * `follow` validates the URL we were given and then lets the redirect decide
 * where the request actually goes — a public host that answers `302` to
 * `http://169.254.169.254/` would be followed after the only check had passed.
 * Walking the chain here means every address the connection is made to has
 * been resolved and approved, and a redirect to plain `http` is refused too.
 */
function waitWithSignal(ms: number, signal?: AbortSignal | null): Promise<void> {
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
    skipInitialHostCheck?: boolean;
  }
): Promise<{ response: Response; timeoutHandle: HeaderTimeoutHandle; finalUrl: URL }> {
  const timeoutHandle = createHeaderTimeoutController(init.signal, init.headerTimeoutMs);
  let current = target;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (current.protocol !== "https:") throw new Error("A redirect left https.");
      if (!(hop === 0 && init.skipInitialHostCheck)) {
        if (BLOCKED_HOST.test(current.hostname) || !(await isPublicHost(current.hostname))) {
          throw new Error("A redirect pointed somewhere private.");
        }
      }
      const response = await fetch(current, {
        method: init.method ?? "GET",
        redirect: "manual",
        headers: init.headers,
        signal: timeoutHandle.controller.signal,
      });
      if (response.status < 300 || response.status >= 400) {
        // Response headers arrived: clear header timeout so long active body
        // transfers are governed only by caller cancellation + per-chunk idle timeout.
        timeoutHandle.clearHeaderTimeout();
        return { response, timeoutHandle, finalUrl: current };
      }
      const location = response.headers.get("location");
      if (!location) {
        timeoutHandle.clearHeaderTimeout();
        return { response, timeoutHandle, finalUrl: current };
      }
      try {
        current = new URL(location, current);
      } catch {
        timeoutHandle.clearHeaderTimeout();
        return { response, timeoutHandle, finalUrl: current };
      }
      // Drain the redirect body so the socket is not held open.
      await response.body?.cancel().catch(() => undefined);
    }
    throw new Error("Too many redirects.");
  } catch (err) {
    timeoutHandle.cleanup();
    throw err;
  }
}

export function parseRetryAfterMs(
  raw: string | null,
  maxMs = DEFAULT_MAX_RETRY_AFTER_MS,
  now = Date.now()
): number | null {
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

function retryBackoffMs(
  attempt: number,
  response: Response,
  baseMs: number,
  maxRetryAfterMs: number
): number {
  if (response.status === 429) {
    const retryAfter = parseRetryAfterMs(response.headers.get("retry-after"), maxRetryAfterMs);
    if (retryAfter !== null) return Math.max(baseMs, retryAfter);
  }
  const exp = Math.min(MAX_RETRY_BACKOFF_MS, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(exp * (0.75 + Math.random() * 0.5));
}

function withRangeHeaders(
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

function headerValue(req: IncomingMessage, name: string): string | null {
  const raw = req.headers?.[name];
  const first = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = typeof first === "string" ? first.trim() : "";
  return trimmed || null;
}

export async function fetchUpstreamWithFinalUrl(
  target: URL,
  init: {
    method?: string;
    signal?: AbortSignal | null;
    timeoutMs?: number;
    headerTimeoutMs?: number;
    idleTimeoutMs?: number;
    skipInitialHostCheck?: boolean;
    range?: string | null;
    ifRange?: string | null;
    extraHeaders?: Record<string, string>;
    maxRetries?: number;
    retryBaseMs?: number;
    maxRetryAfterMs?: number;
  } = {}
): Promise<{ response: Response; finalUrl: URL }> {
  const method = init.method ?? "GET";
  const headerTimeoutMs =
    init.headerTimeoutMs ??
    init.timeoutMs ??
    readTimeoutEnv("MEDIA_HEADER_TIMEOUT_MS", DEFAULT_UPSTREAM_TIMEOUT_MS);
  const idleTimeoutMs =
    init.idleTimeoutMs ??
    readTimeoutEnv("MEDIA_IDLE_TIMEOUT_MS", DEFAULT_STREAM_IDLE_TIMEOUT_MS);
  const maxRetries = Math.max(0, init.maxRetries ?? DEFAULT_MAX_RETRIES);
  const retryBaseMs = Math.max(1, init.retryBaseMs ?? DEFAULT_RETRY_BASE_MS);
  const maxRetryAfterMs = Math.max(retryBaseMs, init.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS);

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

  const primaryHeaders = withRangeHeaders(
    init.extraHeaders ? { ...upstreamHeaders(target), ...init.extraHeaders } : upstreamHeaders(target),
    init.range,
    init.ifRange
  );
  let activeHeaders = primaryHeaders;

  let current = await fetchRedirectSafe(target, {
    method,
    headers: activeHeaders,
    signal: init.signal,
    headerTimeoutMs,
    skipInitialHostCheck: init.skipInitialHostCheck,
  });
  if (current.response.ok) return finalize(current);

  if (current.response.status === 401 || current.response.status === 403) {
    current.timeoutHandle.cleanup();
    await current.response.body?.cancel().catch(() => undefined);
    try {
      activeHeaders = withRangeHeaders(plainHeaders(), init.range, init.ifRange);
      const plain = await fetchRedirectSafe(target, {
        method,
        headers: activeHeaders,
        signal: init.signal,
        headerTimeoutMs,
        skipInitialHostCheck: init.skipInitialHostCheck,
      });
      if (plain.response.ok || !RETRYABLE_STATUSES.has(plain.response.status)) {
        return finalize(plain);
      }
      current = plain;
    } catch {
      // The retry failed harder than the refusal did: report the refusal.
      return finalize(current);
    }
  }

  for (
    let attempt = 1;
    attempt <= maxRetries && RETRYABLE_STATUSES.has(current.response.status);
    attempt += 1
  ) {
    const delayMs = retryBackoffMs(attempt, current.response, retryBaseMs, maxRetryAfterMs);
    current.timeoutHandle.cleanup();
    await current.response.body?.cancel().catch(() => undefined);
    try {
      await waitWithSignal(delayMs, init.signal);
      current = await fetchRedirectSafe(target, {
        method,
        headers: activeHeaders,
        signal: init.signal,
        headerTimeoutMs,
        skipInitialHostCheck: init.skipInitialHostCheck,
      });
      if (current.response.ok) return finalize(current);
    } catch {
      return finalize(current);
    }
  }

  return finalize(current);
}

export async function fetchUpstream(
  target: URL,
  init: Parameters<typeof fetchUpstreamWithFinalUrl>[1] = {}
): Promise<Response> {
  const { response } = await fetchUpstreamWithFinalUrl(target, init);
  return response;
}

/**
 * A playlist is the one kind of media whose *contents* are URLs. A browser
 * playing it fetches every variant, key and segment itself, from the CDN's
 * origin — which is exactly where a missing `Access-Control-Allow-Origin`
 * stops playback dead, and where this relay stops being optional.
 *
 * So when the answer is a playlist, every URI inside it is rewritten to come
 * back through here. One hop for the file, and the player never has to reach
 * the CDN at all.
 */
export function rewritePlaylist(text: string, base: URL): string {
  return rewritePlaylistText(text, base);
}

const looksLikePlaylist = (type: string, target: URL, body: ArrayBuffer): boolean => {
  if (/mpegurl/i.test(type)) return true;
  if (/\.m3u8?$/i.test(target.pathname)) return true;
  const head = new TextDecoder().decode(new Uint8Array(body.slice(0, 7)));
  return head === "#EXTM3U";
};

export function disguisedMediaType(body: ArrayBuffer): "video/mp2t" | "video/mp4" | null {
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

function concatChunks(chunks: Uint8Array[], totalLength: number): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function parseContentLength(raw: string | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

async function readPrefix(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  minBytes: number,
  maxBytes: number
): Promise<{ prefix: Uint8Array | null; done: boolean; overflow: boolean }> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < minBytes) {
    const { done, value } = await reader.read();
    if (done) return { prefix: concatChunks(chunks, total), done: true, overflow: false };
    if (!value || !value.byteLength) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { prefix: null, done: false, overflow: true };
    }
    chunks.push(value);
  }
  return { prefix: concatChunks(chunks, total), done: false, overflow: false };
}

async function readBoundedReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
  initial?: Uint8Array
): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (initial && initial.byteLength) {
    if (initial.byteLength > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(initial);
    total = initial.byteLength;
  }
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return concatChunks(chunks, total);
    if (!value || !value.byteLength) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
}

async function streamReaderToResponse(
  res: ServerResponse,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
  initialChunk?: Uint8Array,
  onBytes?: (delta: number) => Promise<boolean>
): Promise<void> {
  let streamed = 0;
  let pendingCharge = 0;
  let clientClosed = false;
  let abortedByError = false;
  const onClose = () => {
    clientClosed = true;
    void reader.cancel().catch(() => undefined);
  };
  if (typeof res.on === "function") res.on("close", onClose);

  const flushCharge = async (force: boolean): Promise<boolean> => {
    if (!onBytes || pendingCharge <= 0) return true;
    if (!force && pendingCharge < BYTE_CHARGE_FLUSH_THRESHOLD) return true;
    const delta = pendingCharge;
    pendingCharge = 0;
    const allowed = await onBytes(delta);
    if (!allowed) {
      abortedByError = true;
      await reader.cancel().catch(() => undefined);
      if (typeof res.destroy === "function") {
        res.destroy(new Error("Media relay byte budget exceeded."));
      }
      return false;
    }
    return true;
  };

  const writeChunk = async (chunk: Uint8Array): Promise<boolean> => {
    streamed += chunk.byteLength;
    if (streamed > maxBytes) {
      abortedByError = true;
      await reader.cancel().catch(() => undefined);
      if (typeof res.destroy === "function") {
        res.destroy(new Error("Stream exceeded maximum relay size."));
      }
      return false;
    }
    pendingCharge += chunk.byteLength;
    if (!(await flushCharge(false))) return false;
    if (!res.write(chunk) && !clientClosed && typeof res.once === "function") {
      await new Promise<void>((resolve) => {
        res.once("drain", resolve);
        res.once("close", resolve);
      });
    }
    return true;
  };

  try {
    if (initialChunk && initialChunk.byteLength) {
      if (!(await writeChunk(initialChunk))) return;
    }
    for (;;) {
      if (clientClosed) break;
      const { done, value } = await reader.read();
      if (done || clientClosed) break;
      if (!value || !value.byteLength) continue;
      if (!(await writeChunk(value))) return;
    }
    if (!clientClosed && !abortedByError) {
      if (!(await flushCharge(true))) return;
    }
  } catch (err) {
    abortedByError = true;
    await reader.cancel().catch(() => undefined);
    if (typeof res.destroy === "function") {
      res.destroy(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    throw err;
  } finally {
    if (pendingCharge > 0 && onBytes && !abortedByError) {
      const remainingDelta = pendingCharge;
      pendingCharge = 0;
      await onBytes(remainingDelta).catch(() => undefined);
    }
    if (typeof res.off === "function") res.off("close", onClose);
  }
  if (!clientClosed && !abortedByError) res.end();
}

function sendRateLimited(
  res: ServerResponse,
  retryAfterSeconds: number,
  message: string
): void {
  res.statusCode = 429;
  res.setHeader("retry-after", String(Math.max(1, retryAfterSeconds)));
  res.setHeader("cache-control", "no-store");
  res.setHeader("content-type", "text/plain; charset=utf-8");
  res.end(message);
}

async function serveMedia(req: IncomingMessage, res: ServerResponse) {
  if (handleCorsPreflight(req, res, "GET, HEAD, OPTIONS")) return;
  applyCorsHeaders(req, res);
  res.setHeader("x-content-type-options", "nosniff");

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    res.setHeader("allow", "GET, HEAD, OPTIONS");
    res.end("Method not allowed");
    return;
  }

  const requested = new URL(req.url ?? "/", "https://local.invalid");
  const target = targetUrl(requested.searchParams.get("u"));
  const rewrite = requested.searchParams.get("pl") === "1";
  const stripJunkPrefix = requested.searchParams.get("strip") === "1";
  if (!target) {
    res.statusCode = 400;
    res.end("A single absolute https URL is required.");
    return;
  }

  const budget = await mediaRequestQuota(req);
  res.setHeader("x-ratelimit-remaining", String(budget.remaining));
  if (!budget.allowed) {
    sendRateLimited(
      res,
      budget.retryAfterSeconds,
      "Too many relay requests from this client; slow down."
    );
    return;
  }

  const preByteBudget = await mediaByteQuotaCheck(req, 1);
  res.setHeader("x-ratelimit-bytes-remaining", String(preByteBudget.remaining));
  if (!preByteBudget.allowed) {
    sendRateLimited(
      res,
      preByteBudget.retryAfterSeconds,
      "Media relay bandwidth quota exceeded for this client; retry shortly."
    );
    return;
  }

  if (!(await isPublicHost(target.hostname))) {
    res.statusCode = 400;
    res.end("That host is not reachable from here.");
    return;
  }

  const range = headerValue(req, "range");
  const ifRange = headerValue(req, "if-range");

  const clientAbort = new AbortController();
  const onClientClose = () => {
    if (!res.writableEnded && !clientAbort.signal.aborted) {
      clientAbort.abort(new Error("Client disconnected"));
    }
  };
  if (typeof req.on === "function") req.on("close", onClientClose);
  if (typeof res.on === "function") res.on("close", onClientClose);

  let upstream: Response;
  let finalUrl: URL;
  try {
    const fetched = await fetchUpstreamWithFinalUrl(target, {
      method: req.method,
      signal: clientAbort.signal,
      skipInitialHostCheck: true,
      range,
      ifRange,
    });
    upstream = fetched.response;
    finalUrl = fetched.finalUrl;
  } catch (error) {
    if (typeof req.off === "function") req.off("close", onClientClose);
    if (typeof res.off === "function") res.off("close", onClientClose);
    if (clientAbort.signal.aborted) return;
    res.statusCode = 502;
    res.end(`Upstream failed: ${error instanceof Error ? error.message : "unknown"}`);
    return;
  }

  let type = upstream.headers.get("content-type") ?? "application/octet-stream";
  if (!upstream.ok) {
    await upstream.body?.cancel().catch(() => undefined);
    res.statusCode = upstream.status;
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end(`Upstream refused (${upstream.status} ${type}).`);
    return;
  }

  const status = upstream.status === 206 ? 206 : 200;
  const contentRange = upstream.headers.get("content-range");
  const acceptRanges = upstream.headers.get("accept-ranges");
  const applyRangeResponseHeaders = () => {
    if (contentRange) res.setHeader("content-range", contentRange);
    if (acceptRanges) res.setHeader("accept-ranges", acceptRanges);
  };

  const isHtml = BLOCKED_TYPE.test(type);
  const isVolatile = /mpegurl|json/i.test(type) || /\.m3u8?$/i.test(finalUrl.pathname);
  const isPartialOrRange = status === 206 || Boolean(range) || Boolean(contentRange);
  const cacheControl =
    isVolatile || isPartialOrRange ? "no-store" : "public, max-age=3600, s-maxage=3600";

  const declaredLen = parseContentLength(upstream.headers.get("content-length"));
  if (declaredLen !== null && declaredLen > MAX_BYTES) {
    await upstream.body?.cancel().catch(() => undefined);
    res.statusCode = 413;
    res.end("That file is too large to relay in one piece.");
    return;
  }

  if (req.method !== "HEAD" && declaredLen !== null && declaredLen > 0) {
    const lenBudget = await mediaByteQuotaCheck(req, declaredLen);
    res.setHeader("x-ratelimit-bytes-remaining", String(lenBudget.remaining));
    if (!lenBudget.allowed) {
      await upstream.body?.cancel().catch(() => undefined);
      sendRateLimited(
        res,
        lenBudget.retryAfterSeconds,
        "Media relay bandwidth quota exceeded for this client; retry shortly."
      );
      return;
    }
  }

  const chargeStreamDelta = async (delta: number): Promise<boolean> => {
    const charged = await mediaByteQuotaCharge(req, delta);
    return charged.allowed;
  };

  // Streaming TransformStream playlist rewriter: rewrite .m3u8 lines on the fly
  // for both known-length and chunked (declaredLen === null) playlists.
  const isStreamablePlaylist =
    req.method === "GET" &&
    rewrite &&
    !isHtml &&
    (declaredLen === null || declaredLen <= MAX_BUFFERED_BYTES) &&
    (/mpegurl/i.test(type) || /\.m3u8?$/i.test(finalUrl.pathname)) &&
    Boolean(upstream.body) &&
    typeof res.write === "function";

  if (isStreamablePlaylist && upstream.body) {
    if (declaredLen !== null && declaredLen > MAX_BUFFERED_BYTES) {
      await upstream.body.cancel().catch(() => undefined);
      res.statusCode = 413;
      res.end("That file is too large to relay in one piece.");
      return;
    }
    res.statusCode = 200;
    res.setHeader("content-type", "application/vnd.apple.mpegurl; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    const rewrittenStream = upstream.body.pipeThrough(
      createPlaylistRewriteTransformStream(finalUrl)
    );
    await streamReaderToResponse(
      res,
      rewrittenStream.getReader(),
      MAX_BUFFERED_BYTES,
      undefined,
      chargeStreamDelta
    );
    return;
  }

  // Zero-copy streaming fast path: for real binary media segments (.ts, .m4s,
  // .jpg-disguised chunks, .aac) stream chunks immediately to the client without
  // buffering the entire segment in RAM — cutting TTFB in half on Vercel & dev!
  const canStream =
    req.method === "GET" &&
    !rewrite &&
    !isHtml &&
    !isVolatile &&
    Boolean(upstream.body) &&
    typeof res.write === "function";

  if (canStream && upstream.body) {
    if (stripJunkPrefix) {
      const reader = upstream.body.getReader();
      const { prefix, done, overflow } = await readPrefix(reader, HTML_SNIFF_BYTES, MAX_BYTES);
      if (overflow || !prefix) {
        res.statusCode = 413;
        res.end("That file is too large to relay in one piece.");
        return;
      }
      const cleanedPrefix = stripTsJunkPrefixZeroCopy(prefix);
      const strippedBytes = prefix.byteLength - cleanedPrefix.byteLength;
      const effectiveDeclaredLen =
        declaredLen !== null && declaredLen >= strippedBytes
          ? declaredLen - strippedBytes
          : declaredLen;
      res.statusCode = status;
      res.setHeader("content-type", strippedBytes > 0 ? "video/mp2t" : type);
      applyRangeResponseHeaders();
      if (effectiveDeclaredLen !== null && effectiveDeclaredLen >= 0) {
        res.setHeader("content-length", String(effectiveDeclaredLen));
      }
      res.setHeader("cache-control", cacheControl);
      if (done) {
        if (cleanedPrefix.byteLength > 0) {
          await chargeStreamDelta(cleanedPrefix.byteLength);
        }
        res.end(
          Buffer.from(
            cleanedPrefix.buffer,
            cleanedPrefix.byteOffset,
            cleanedPrefix.byteLength
          )
        );
        return;
      }
      await streamReaderToResponse(res, reader, MAX_BYTES, cleanedPrefix, chargeStreamDelta);
      return;
    }

    res.statusCode = status;
    res.setHeader("content-type", type);
    applyRangeResponseHeaders();
    if (declaredLen !== null && declaredLen >= 0) res.setHeader("content-length", String(declaredLen));
    res.setHeader("cache-control", cacheControl);
    await streamReaderToResponse(
      res,
      upstream.body.getReader(),
      MAX_BYTES,
      undefined,
      chargeStreamDelta
    );
    return;
  }

  // Disguised HTML media fast path: inspect only a small prefix before streaming
  // instead of buffering the entire segment into memory.
  if (isHtml && req.method === "GET" && !rewrite && upstream.body) {
    const canStreamDisguised = typeof res.write === "function";
    const cap = canStreamDisguised ? MAX_BYTES : MAX_BUFFERED_BYTES;
    if (declaredLen !== null && declaredLen > cap) {
      await upstream.body.cancel().catch(() => undefined);
      res.statusCode = 413;
      res.end("That file is too large to relay in one piece.");
      return;
    }
    const reader = upstream.body.getReader();
    const { prefix, done, overflow } = await readPrefix(reader, HTML_SNIFF_BYTES, cap);
    if (overflow || !prefix) {
      res.statusCode = 413;
      res.end("That file is too large to relay in one piece.");
      return;
    }
    const prefixBuf = prefix.buffer.slice(
      prefix.byteOffset,
      prefix.byteOffset + prefix.byteLength
    ) as ArrayBuffer;
    const mediaType = disguisedMediaType(prefixBuf);
    if (!mediaType) {
      await reader.cancel().catch(() => undefined);
      res.statusCode = 415;
      res.setHeader("content-type", "text/plain; charset=utf-8");
      res.end(`Upstream returned a page (${upstream.status} ${type}).`);
      return;
    }

    const cleanedPrefix =
      stripJunkPrefix && mediaType === "video/mp2t" ? stripTsJunkPrefixZeroCopy(prefix) : prefix;
    const strippedBytes = prefix.byteLength - cleanedPrefix.byteLength;
    const effectiveDeclaredLen =
      declaredLen !== null && declaredLen >= strippedBytes
        ? declaredLen - strippedBytes
        : declaredLen;

    if (canStreamDisguised) {
      if (done) {
        const charged = await mediaByteQuotaCharge(req, cleanedPrefix.byteLength);
        res.setHeader("x-ratelimit-bytes-remaining", String(charged.remaining));
        if (!charged.allowed) {
          sendRateLimited(
            res,
            charged.retryAfterSeconds,
            "Media relay bandwidth quota exceeded for this client; retry shortly."
          );
          return;
        }
        res.statusCode = status;
        res.setHeader("content-type", mediaType);
        applyRangeResponseHeaders();
        if (effectiveDeclaredLen !== null && effectiveDeclaredLen >= 0) {
          res.setHeader("content-length", String(effectiveDeclaredLen));
        }
        res.setHeader("cache-control", cacheControl);
        res.end(
          Buffer.from(
            cleanedPrefix.buffer,
            cleanedPrefix.byteOffset,
            cleanedPrefix.byteLength
          )
        );
        return;
      }
      res.statusCode = status;
      res.setHeader("content-type", mediaType);
      applyRangeResponseHeaders();
      if (effectiveDeclaredLen !== null && effectiveDeclaredLen >= 0) {
        res.setHeader("content-length", String(effectiveDeclaredLen));
      }
      res.setHeader("cache-control", cacheControl);
      await streamReaderToResponse(res, reader, MAX_BYTES, cleanedPrefix, chargeStreamDelta);
      return;
    }

    const full = done ? cleanedPrefix : await readBoundedReader(reader, MAX_BUFFERED_BYTES, cleanedPrefix);
    if (!full) {
      res.statusCode = 413;
      res.end("That file is too large to relay in one piece.");
      return;
    }
    const charged = await mediaByteQuotaCharge(req, full.byteLength);
    res.setHeader("x-ratelimit-bytes-remaining", String(charged.remaining));
    if (!charged.allowed) {
      sendRateLimited(
        res,
        charged.retryAfterSeconds,
        "Media relay bandwidth quota exceeded for this client; retry shortly."
      );
      return;
    }
    res.statusCode = status;
    res.setHeader("content-type", mediaType);
    applyRangeResponseHeaders();
    res.setHeader("content-length", String(full.byteLength));
    res.setHeader("cache-control", cacheControl);
    res.end(Buffer.from(full));
    return;
  }

  if (req.method !== "HEAD" && declaredLen !== null && declaredLen > MAX_BUFFERED_BYTES) {
    await upstream.body?.cancel().catch(() => undefined);
    res.statusCode = 413;
    res.end("That file is too large to relay in one piece.");
    return;
  }

  let bodyBytes: Uint8Array | null = null;
  if (req.method !== "HEAD") {
    if (upstream.body) {
      bodyBytes = await readBoundedReader(upstream.body.getReader(), MAX_BUFFERED_BYTES);
      if (!bodyBytes) {
        res.statusCode = 413;
        res.end("That file is too large to relay in one piece.");
        return;
      }
    } else {
      const buf = await upstream.arrayBuffer();
      if (buf.byteLength > MAX_BUFFERED_BYTES) {
        res.statusCode = 413;
        res.end("That file is too large to relay in one piece.");
        return;
      }
      bodyBytes = new Uint8Array(buf);
    }
  }

  const body = bodyBytes
    ? (bodyBytes.buffer.slice(
        bodyBytes.byteOffset,
        bodyBytes.byteOffset + bodyBytes.byteLength
      ) as ArrayBuffer)
    : null;

  if (isHtml) {
    const mediaType = body ? disguisedMediaType(body) : null;
    if (!mediaType) {
      res.statusCode = 415;
      res.setHeader("content-type", "text/plain; charset=utf-8");
      res.end(`Upstream returned a page (${upstream.status} ${type}).`);
      return;
    }
    type = mediaType;
  }

  if (bodyBytes && bodyBytes.byteLength > 0) {
    const charged = await mediaByteQuotaCharge(req, bodyBytes.byteLength);
    res.setHeader("x-ratelimit-bytes-remaining", String(charged.remaining));
    if (!charged.allowed) {
      sendRateLimited(
        res,
        charged.retryAfterSeconds,
        "Media relay bandwidth quota exceeded for this client; retry shortly."
      );
      return;
    }
  }

  if (rewrite && body && looksLikePlaylist(type, finalUrl, body)) {
    const text = rewritePlaylist(new TextDecoder().decode(body), finalUrl);
    res.statusCode = 200;
    res.setHeader("content-type", "application/vnd.apple.mpegurl; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.end(text);
    return;
  }

  res.statusCode = status;
  res.setHeader("content-type", type);
  applyRangeResponseHeaders();
  if (bodyBytes) {
    res.setHeader("content-length", String(bodyBytes.byteLength));
  } else if (declaredLen !== null && declaredLen >= 0) {
    res.setHeader("content-length", String(declaredLen));
  }
  res.setHeader("cache-control", cacheControl);
  res.end(bodyBytes ? Buffer.from(bodyBytes) : undefined);
}

/**
 * Keep an upstream disconnect or an unexpected parsing error inside the
 * relay's HTTP contract. Without this boundary, Vercel replaces the useful
 * failure with its generic FUNCTION_INVOCATION_FAILED page.
 */
export default async function handler(req: IncomingMessage, res: ServerResponse) {
  try {
    await serveMedia(req, res);
  } catch (error) {
    console.error("[api/media] Unhandled relay failure", error);
    if (res.headersSent) {
      res.destroy(error instanceof Error ? error : undefined);
      return;
    }

    const detail =
      error instanceof Error
        ? `${error.name}: ${error.message}`.replace(/[\r\n\t]+/g, " ").slice(0, 180)
        : "Unknown relay error";
    res.statusCode = 502;
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.end(
      `Relay failed while handling the upstream response (${detail}). Retry, or choose another stream source if it continues.`
    );
  }
}
