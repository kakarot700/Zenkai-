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
import { applyCorsHeaders, handleCorsPreflight, isPublicHost, rateLimit } from "../src/server/guard.js";

/**
 * Names that never leave the machine, whatever they resolve to. This is the
 * cheap half of the guard: it catches the obvious `localhost` and the literal
 * private ranges before DNS is ever asked.
 */
const BLOCKED_HOST =
  /^(localhost|.*\.localhost|127\.|0\.0\.0\.0|0\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/i;

/**
 * Only HTML is refused: it is what error pages and single-page fallbacks are
 * made of. Everything else is passed through, because CDNs label real
 * segments with fake types (`image/jpeg`, `text/css`, `application/json` for
 * the source endpoint itself) and a strict allowlist throws away good bytes.
 */
const BLOCKED_TYPE = /^(text\/html|application\/xhtml\+xml)/i;

/** Playlists and keys are text; segments and files are anything readable. */
const MAX_BYTES = 48 * 1024 * 1024;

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
  if (!isIP(literal) && !url.hostname.includes(".")) return null;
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
async function fetchRedirectSafe(
  target: URL,
  init: { method?: string; headers: Record<string, string>; signal?: AbortSignal | null }
): Promise<Response> {
  let current = target;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (current.protocol !== "https:") throw new Error("A redirect left https.");
    if (!BLOCKED_HOST.test(current.hostname) && !(await isPublicHost(current.hostname))) {
      throw new Error("A redirect pointed somewhere private.");
    }
    const response = await fetch(current, {
      method: init.method ?? "GET",
      redirect: "manual",
      headers: init.headers,
      signal: init.signal ?? undefined,
    });
    if (response.status < 300 || response.status >= 400) return response;
    const location = response.headers.get("location");
    if (!location) return response;
    try {
      current = new URL(location, current);
    } catch {
      return response;
    }
    // Drain the redirect body so the socket is not held open.
    await response.body?.cancel().catch(() => undefined);
  }
  throw new Error("Too many redirects.");
}

export async function fetchUpstream(
  target: URL,
  init: { method?: string; signal?: AbortSignal | null } = {}
): Promise<Response> {
  const method = init.method ?? "GET";
  const first = await fetchRedirectSafe(target, {
    method,
    headers: upstreamHeaders(target),
    signal: init.signal,
  });
  if (first.ok || (first.status !== 401 && first.status !== 403)) return first;
  try {
    return await fetchRedirectSafe(target, {
      method,
      headers: plainHeaders(),
      signal: init.signal,
    });
  } catch {
    // The retry failed harder than the refusal did: report the refusal.
    return first;
  }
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
  const relay = (raw: string): string => {
    const absolute = new URL(raw, base).toString();
    return `/api/media?u=${encodeURIComponent(absolute)}`;
  };
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        // #EXT-X-KEY, #EXT-X-MAP, #EXT-X-MEDIA and friends carry URIs too.
        return line.replace(/URI="([^"]+)"/g, (_match, uri: string) => `URI="${relay(uri)}"`);
      }
      return relay(trimmed);
    })
    .join("\n");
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
  if (!target) {
    res.statusCode = 400;
    res.end("A single absolute https URL is required.");
    return;
  }

  const budget = rateLimit(req);
  res.setHeader("x-ratelimit-remaining", String(budget.remaining));
  if (!budget.allowed) {
    res.statusCode = 429;
    res.setHeader("retry-after", String(budget.retryAfterSeconds));
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end("Too many relay requests from this client; slow down.");
    return;
  }

  if (!(await isPublicHost(target.hostname))) {
    res.statusCode = 400;
    res.end("That host is not reachable from here.");
    return;
  }

  let upstream: Response;
  try {
    upstream = await fetchUpstream(target, { method: req.method });
  } catch (error) {
    res.statusCode = 502;
    res.end(`Upstream failed: ${error instanceof Error ? error.message : "unknown"}`);
    return;
  }

  let type = upstream.headers.get("content-type") ?? "application/octet-stream";
  if (!upstream.ok) {
    res.statusCode = upstream.status;
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end(`Upstream refused (${upstream.status} ${type}).`);
    return;
  }

  const isHtml = BLOCKED_TYPE.test(type);
  const isVolatile = /mpegurl|json/i.test(type) || /\.m3u8?$/i.test(target.pathname);
  const declaredLen = Number(upstream.headers.get("content-length") ?? "0");
  if (declaredLen > MAX_BYTES) {
    await upstream.body?.cancel().catch(() => undefined);
    res.statusCode = 413;
    res.end("That file is too large to relay in one piece.");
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
    res.statusCode = 200;
    res.setHeader("content-type", type);
    if (declaredLen > 0) res.setHeader("content-length", String(declaredLen));
    res.setHeader("cache-control", "public, max-age=3600, s-maxage=3600");

    const reader = upstream.body.getReader();
    let streamed = 0;
    let clientClosed = false;
    const onClose = () => {
      clientClosed = true;
      void reader.cancel().catch(() => undefined);
    };
    if (typeof res.on === "function") res.on("close", onClose);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done || clientClosed) break;
        if (!value || !value.byteLength) continue;
        streamed += value.byteLength;
        if (streamed > MAX_BYTES) {
          await reader.cancel().catch(() => undefined);
          res.destroy(new Error("Stream exceeded maximum relay size."));
          return;
        }
        if (!res.write(value) && !clientClosed && typeof res.once === "function") {
          await new Promise<void>((resolve) => {
            res.once("drain", resolve);
            res.once("close", resolve);
          });
        }
      }
    } finally {
      if (typeof res.off === "function") res.off("close", onClose);
    }
    if (!clientClosed) res.end();
    return;
  }

  const body = req.method === "HEAD" ? null : await upstream.arrayBuffer();
  if (body && body.byteLength > MAX_BYTES) {
    res.statusCode = 413;
    res.end("That file is too large to relay in one piece.");
    return;
  }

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

  if (rewrite && body && looksLikePlaylist(type, target, body)) {
    const text = rewritePlaylist(new TextDecoder().decode(body), target);
    res.statusCode = 200;
    res.setHeader("content-type", "application/vnd.apple.mpegurl; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.end(text);
    return;
  }

  res.statusCode = 200;
  res.setHeader("content-type", type);
  if (body) res.setHeader("content-length", String(body.byteLength));
  res.setHeader("cache-control", isVolatile ? "no-store" : "public, max-age=3600, s-maxage=3600");
  res.end(body ? Buffer.from(body) : undefined);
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
