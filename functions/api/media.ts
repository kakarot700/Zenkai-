// ─────────────────────────────────────────────────────────────
//  Cloudflare Pages Zero-Copy HTTP/3 Streaming Media Relay (/api/media)
//
//  Streams HLS segments directly from upstream CDN to client over HTTP/3 with
//  zero RAM buffering and optional Cloudflare Edge Cache (`caches.default`)
//  for immutable media segments, delivering maximum download speed worldwide.
// ─────────────────────────────────────────────────────────────

import {
  edgeBaseHeaders,
  edgeDisguisedMediaType,
  edgeFetchUpstream,
  edgePreflight,
  edgeRewritePlaylist,
  edgeTargetUrl,
  type EdgeContext,
} from "./_shared";

const BLOCKED_TYPE = /^(text\/html|application\/xhtml\+xml)/i;
const MAX_BYTES = 48 * 1024 * 1024;

function looksLikePlaylist(type: string, target: URL, body: ArrayBuffer): boolean {
  if (/mpegurl/i.test(type)) return true;
  if (/\.m3u8?$/i.test(target.pathname)) return true;
  const head = new TextDecoder().decode(new Uint8Array(body.slice(0, 7)));
  return head === "#EXTM3U";
}

export async function onRequest(context: EdgeContext): Promise<Response> {
  const { request, env } = context;
  if (request.method === "OPTIONS") {
    return edgePreflight(request, env, "GET, HEAD, OPTIONS");
  }
  const headers = edgeBaseHeaders(request, env);

  if (request.method !== "GET" && request.method !== "HEAD") {
    headers.set("allow", "GET, HEAD, OPTIONS");
    return new Response("Method not allowed", { status: 405, headers });
  }

  const reqUrl = new URL(request.url);
  const target = edgeTargetUrl(reqUrl.searchParams.get("u"));
  const rewrite = reqUrl.searchParams.get("pl") === "1";
  if (!target) {
    return new Response("A single absolute https URL is required.", { status: 400, headers });
  }

  const isLikelySegment =
    request.method === "GET" &&
    !rewrite &&
    !/\.m3u8?$/i.test(target.pathname) &&
    !/\/getSources/i.test(target.pathname);

  // Check Cloudflare Edge Cache for immutable binary segments (0ms global hit!)
  const cfCaches = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
  const cacheKey = isLikelySegment ? new Request(reqUrl.toString(), { method: "GET" }) : null;
  if (cfCaches && cacheKey) {
    try {
      const cached = await cfCaches.match(cacheKey);
      if (cached) {
        const hitHeaders = new Headers(cached.headers);
        hitHeaders.set("access-control-allow-origin", headers.get("access-control-allow-origin") ?? "*");
        hitHeaders.set("x-edge-cache", "HIT");
        return new Response(cached.body, { status: cached.status, headers: hitHeaders });
      }
    } catch {
      // Cache API unavailable outside CF runtime
    }
  }

  let upstream: Response;
  try {
    upstream = await edgeFetchUpstream(target, { method: request.method });
  } catch (error) {
    return new Response(
      `Upstream failed: ${error instanceof Error ? error.message : "unknown"}`,
      { status: 502, headers }
    );
  }

  let type = upstream.headers.get("content-type") ?? "application/octet-stream";
  if (!upstream.ok) {
    headers.set("content-type", "text/plain; charset=utf-8");
    return new Response(`Upstream refused (${upstream.status} ${type}).`, {
      status: upstream.status,
      headers,
    });
  }

  const declaredLen = Number(upstream.headers.get("content-length") ?? "0");
  if (declaredLen > MAX_BYTES) {
    await upstream.body?.cancel().catch(() => undefined);
    return new Response("That file is too large to relay in one piece.", { status: 413, headers });
  }

  const isHtml = BLOCKED_TYPE.test(type);
  const isVolatile = /mpegurl|json/i.test(type) || /\.m3u8?$/i.test(target.pathname);

  // Zero-copy streaming fast path for real media segments (0ms buffer overhead!)
  if (request.method === "GET" && !rewrite && !isHtml && !isVolatile && upstream.body) {
    headers.set("content-type", type);
    if (declaredLen > 0) headers.set("content-length", String(declaredLen));
    headers.set("cache-control", "public, max-age=3600, s-maxage=3600");

    const response = new Response(upstream.body, { status: 200, headers });
    if (cfCaches && cacheKey && declaredLen > 0 && declaredLen <= 12 * 1024 * 1024) {
      const toCache = response.clone();
      const save = cfCaches.put(cacheKey, toCache).catch(() => undefined);
      context.waitUntil?.(save);
    }
    return response;
  }

  const body = request.method === "HEAD" ? null : await upstream.arrayBuffer();
  if (body && body.byteLength > MAX_BYTES) {
    return new Response("That file is too large to relay in one piece.", { status: 413, headers });
  }

  if (isHtml) {
    const mediaType = body ? edgeDisguisedMediaType(body) : null;
    if (!mediaType) {
      headers.set("content-type", "text/plain; charset=utf-8");
      return new Response(`Upstream returned a page (${upstream.status} ${type}).`, {
        status: 415,
        headers,
      });
    }
    type = mediaType;
  }

  if (rewrite && body && looksLikePlaylist(type, target, body)) {
    const text = edgeRewritePlaylist(new TextDecoder().decode(body), target);
    headers.set("content-type", "application/vnd.apple.mpegurl; charset=utf-8");
    headers.set("cache-control", "no-store");
    return new Response(text, { status: 200, headers });
  }

  headers.set("content-type", type);
  if (body) headers.set("content-length", String(body.byteLength));
  headers.set("cache-control", isVolatile ? "no-store" : "public, max-age=3600, s-maxage=3600");
  return new Response(body, { status: 200, headers });
}
