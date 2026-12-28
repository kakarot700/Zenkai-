// ─────────────────────────────────────────────────────────────
//  Cloudflare Pages Zero-Copy HTTP/3 Streaming Media Relay (/api/media)
//
//  Streams HLS segments directly from upstream CDN to client over HTTP/3 with
//  zero RAM buffering and optional Cloudflare Edge Cache (`caches.default`)
//  for immutable media segments, delivering maximum download speed worldwide.
// ─────────────────────────────────────────────────────────────

import {
  edgeBaseHeaders,
  edgeCallerKey,
  edgeDisguisedMediaType,
  edgeFetchUpstreamWithFinalUrl,
  edgePreflight,
  edgeRewritePlaylist,
  edgeTargetUrl,
  type EdgeContext,
} from "./_shared";
import {
  BYTE_CHARGE_FLUSH_THRESHOLD,
  chargeMediaByteQuota,
  checkMediaByteQuota,
  consumeMediaRequestQuota,
} from "../../src/server/mediaQuota";
import {
  createPlaylistRewriteTransformStream,
  stripTsJunkPrefixZeroCopy,
} from "../../src/server/mediaFastPath";

const BLOCKED_TYPE = /^(text\/html|application\/xhtml\+xml)/i;
export const EDGE_MAX_BYTES = 256 * 1024 * 1024;
export const EDGE_MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const HTML_SNIFF_BYTES = 2048;

function parseContentLength(raw: string | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function createBoundedStream(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  onBytes?: (delta: number) => Promise<boolean>
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let streamed = 0;
  let pendingCharge = 0;

  const flushCharge = async (force: boolean): Promise<boolean> => {
    if (!onBytes || pendingCharge <= 0) return true;
    if (!force && pendingCharge < BYTE_CHARGE_FLUSH_THRESHOLD) return true;
    const delta = pendingCharge;
    pendingCharge = 0;
    return onBytes(delta);
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        const ok = await flushCharge(true);
        if (!ok) {
          controller.error(new Error("Media relay byte budget exceeded."));
          return;
        }
        controller.close();
        return;
      }
      if (!value || !value.byteLength) return;
      streamed += value.byteLength;
      if (streamed > maxBytes) {
        await reader.cancel().catch(() => undefined);
        controller.error(new Error("Stream exceeded maximum relay size."));
        return;
      }
      pendingCharge += value.byteLength;
      if (!(await flushCharge(false))) {
        await reader.cancel().catch(() => undefined);
        controller.error(new Error("Media relay byte budget exceeded."));
        return;
      }
      controller.enqueue(value);
    },
    cancel() {
      if (pendingCharge > 0 && onBytes) {
        const delta = pendingCharge;
        pendingCharge = 0;
        void onBytes(delta).catch(() => undefined);
      }
      return reader.cancel().catch(() => undefined);
    },
  });
}

function edgeRateLimited(headers: Headers, retryAfterSeconds: number, message: string): Response {
  headers.set("retry-after", String(Math.max(1, retryAfterSeconds)));
  headers.set("cache-control", "no-store");
  headers.set("content-type", "text/plain; charset=utf-8");
  return new Response(message, { status: 429, headers });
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

async function readBoundedBody(
  body: ReadableStream<Uint8Array>,
  maxBytes: number
): Promise<Uint8Array | null> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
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
  const stripJunkPrefix = reqUrl.searchParams.get("strip") === "1";
  if (!target) {
    return new Response("A single absolute https URL is required.", { status: 400, headers });
  }

  const quotaHooks = context.waitUntil ? { waitUntil: context.waitUntil } : undefined;
  const callerKey = edgeCallerKey(request);
  const reqBudget = await consumeMediaRequestQuota(callerKey, { env, hooks: quotaHooks });
  headers.set("x-ratelimit-remaining", String(reqBudget.remaining));
  if (!reqBudget.allowed) {
    return edgeRateLimited(
      headers,
      reqBudget.retryAfterSeconds,
      "Too many relay requests from this client; slow down."
    );
  }

  const preByteBudget = await checkMediaByteQuota(callerKey, 1, { env });
  headers.set("x-ratelimit-bytes-remaining", String(preByteBudget.remaining));
  if (!preByteBudget.allowed) {
    return edgeRateLimited(
      headers,
      preByteBudget.retryAfterSeconds,
      "Media relay bandwidth quota exceeded for this client; retry shortly."
    );
  }

  const range = request.headers.get("range")?.trim() || null;
  const ifRange = request.headers.get("if-range")?.trim() || null;

  const isLikelySegment =
    request.method === "GET" &&
    !rewrite &&
    !range &&
    !/\.m3u8?$/i.test(target.pathname) &&
    !/\/getSources/i.test(target.pathname);

  // Check Cloudflare Edge Cache for immutable binary segments (0ms global hit!)
  const cfCaches = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
  const cacheKey = isLikelySegment ? new Request(reqUrl.toString(), { method: "GET" }) : null;
  if (cfCaches && cacheKey) {
    try {
      const cached = await cfCaches.match(cacheKey);
      if (cached) {
        const cachedLen = parseContentLength(cached.headers.get("content-length"));
        if (cachedLen !== null && cachedLen > 0) {
          const charged = await chargeMediaByteQuota(callerKey, cachedLen, { env, hooks: quotaHooks });
          headers.set("x-ratelimit-bytes-remaining", String(charged.remaining));
          if (!charged.allowed) {
            await cached.body?.cancel().catch(() => undefined);
            return edgeRateLimited(
              headers,
              charged.retryAfterSeconds,
              "Media relay bandwidth quota exceeded for this client; retry shortly."
            );
          }
        }
        const hitHeaders = new Headers(cached.headers);
        hitHeaders.set("access-control-allow-origin", headers.get("access-control-allow-origin") ?? "*");
        hitHeaders.set("x-ratelimit-remaining", headers.get("x-ratelimit-remaining") ?? "");
        hitHeaders.set("x-ratelimit-bytes-remaining", headers.get("x-ratelimit-bytes-remaining") ?? "");
        hitHeaders.set("x-edge-cache", "HIT");
        return new Response(cached.body, { status: cached.status, headers: hitHeaders });
      }
    } catch {
      // Cache API unavailable outside CF runtime
    }
  }

  let upstream: Response;
  let finalUrl: URL;
  try {
    const fetched = await edgeFetchUpstreamWithFinalUrl(target, {
      method: request.method,
      signal: request.signal,
      env,
      range,
      ifRange,
    });
    upstream = fetched.response;
    finalUrl = fetched.finalUrl;
  } catch (error) {
    return new Response(
      `Upstream failed: ${error instanceof Error ? error.message : "unknown"}`,
      { status: 502, headers }
    );
  }

  let type = upstream.headers.get("content-type") ?? "application/octet-stream";
  if (!upstream.ok) {
    await upstream.body?.cancel().catch(() => undefined);
    headers.set("content-type", "text/plain; charset=utf-8");
    return new Response(`Upstream refused (${upstream.status} ${type}).`, {
      status: upstream.status,
      headers,
    });
  }

  const status = upstream.status === 206 ? 206 : 200;
  const contentRange = upstream.headers.get("content-range");
  const acceptRanges = upstream.headers.get("accept-ranges");
  if (contentRange) headers.set("content-range", contentRange);
  if (acceptRanges) headers.set("accept-ranges", acceptRanges);

  const declaredLen = parseContentLength(upstream.headers.get("content-length"));
  if (declaredLen !== null && declaredLen > EDGE_MAX_BYTES) {
    await upstream.body?.cancel().catch(() => undefined);
    return new Response("That file is too large to relay in one piece.", { status: 413, headers });
  }

  if (request.method !== "HEAD" && declaredLen !== null && declaredLen > 0) {
    const lenBudget = await checkMediaByteQuota(callerKey, declaredLen, { env });
    headers.set("x-ratelimit-bytes-remaining", String(lenBudget.remaining));
    if (!lenBudget.allowed) {
      await upstream.body?.cancel().catch(() => undefined);
      return edgeRateLimited(
        headers,
        lenBudget.retryAfterSeconds,
        "Media relay bandwidth quota exceeded for this client; retry shortly."
      );
    }
  }

  const chargeStreamDelta = async (delta: number): Promise<boolean> => {
    const charged = await chargeMediaByteQuota(callerKey, delta, { env, hooks: quotaHooks });
    return charged.allowed;
  };

  const isHtml = BLOCKED_TYPE.test(type);
  const isVolatile = /mpegurl|json/i.test(type) || /\.m3u8?$/i.test(finalUrl.pathname);
  const isPartialOrRange = status === 206 || Boolean(range) || Boolean(contentRange);
  const cacheControl =
    isVolatile || isPartialOrRange ? "no-store" : "public, max-age=3600, s-maxage=3600";

  // Streaming TransformStream playlist rewriter for known-length .m3u8 manifests within cap.
  if (
    request.method === "GET" &&
    rewrite &&
    !isHtml &&
    declaredLen !== null &&
    declaredLen <= EDGE_MAX_BUFFERED_BYTES &&
    (/mpegurl/i.test(type) || /\.m3u8?$/i.test(finalUrl.pathname)) &&
    upstream.body
  ) {
    if (declaredLen !== null && declaredLen > EDGE_MAX_BUFFERED_BYTES) {
      await upstream.body.cancel().catch(() => undefined);
      return new Response("That file is too large to relay in one piece.", { status: 413, headers });
    }
    headers.set("content-type", "application/vnd.apple.mpegurl; charset=utf-8");
    headers.set("cache-control", "no-store");
    const boundedPlaylist = createBoundedStream(
      upstream.body,
      EDGE_MAX_BUFFERED_BYTES,
      chargeStreamDelta
    );
    const rewrittenStream = boundedPlaylist.pipeThrough(
      createPlaylistRewriteTransformStream(finalUrl)
    );
    return new Response(rewrittenStream, { status: 200, headers });
  }

  // Zero-copy streaming fast path for real media segments (0ms buffer overhead!)
  if (request.method === "GET" && !rewrite && !isHtml && !isVolatile && upstream.body) {
    if (stripJunkPrefix) {
      const reader = upstream.body.getReader();
      const { prefix, done, overflow } = await readPrefix(reader, HTML_SNIFF_BYTES, EDGE_MAX_BYTES);
      if (overflow || !prefix) {
        return new Response("That file is too large to relay in one piece.", { status: 413, headers });
      }
      const cleanedPrefix = stripTsJunkPrefixZeroCopy(prefix);
      const strippedBytes = prefix.byteLength - cleanedPrefix.byteLength;
      const effectiveDeclaredLen =
        declaredLen !== null && declaredLen >= strippedBytes
          ? declaredLen - strippedBytes
          : declaredLen;
      headers.set("content-type", strippedBytes > 0 ? "video/mp2t" : type);
      if (effectiveDeclaredLen !== null && effectiveDeclaredLen >= 0) {
        headers.set("content-length", String(effectiveDeclaredLen));
      }
      headers.set("cache-control", cacheControl);
      if (done) {
        if (cleanedPrefix.byteLength > 0) {
          await chargeStreamDelta(cleanedPrefix.byteLength);
        }
        const outBuf = cleanedPrefix.buffer.slice(
          cleanedPrefix.byteOffset,
          cleanedPrefix.byteOffset + cleanedPrefix.byteLength
        ) as ArrayBuffer;
        return new Response(outBuf, { status, headers });
      }
      let sentPrefix = false;
      const strippedStream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (!sentPrefix) {
            sentPrefix = true;
            if (cleanedPrefix.byteLength > 0) {
              controller.enqueue(cleanedPrefix);
              return;
            }
          }
          const { done: d, value } = await reader.read();
          if (d) {
            controller.close();
            return;
          }
          if (value && value.byteLength) controller.enqueue(value);
        },
        cancel() {
          return reader.cancel().catch(() => undefined);
        },
      });
      const boundedStripped = createBoundedStream(strippedStream, EDGE_MAX_BYTES, chargeStreamDelta);
      return new Response(boundedStripped, { status, headers });
    }

    headers.set("content-type", type);
    if (declaredLen !== null && declaredLen >= 0) headers.set("content-length", String(declaredLen));
    headers.set("cache-control", cacheControl);

    const boundedBody = createBoundedStream(upstream.body, EDGE_MAX_BYTES, chargeStreamDelta);
    const response = new Response(boundedBody, { status, headers });
    if (
      status === 200 &&
      !isPartialOrRange &&
      cfCaches &&
      cacheKey &&
      declaredLen !== null &&
      declaredLen > 0 &&
      declaredLen <= 12 * 1024 * 1024
    ) {
      const toCache = response.clone();
      const save = cfCaches.put(cacheKey, toCache).catch(() => undefined);
      context.waitUntil?.(save);
    }
    return response;
  }

  // Disguised HTML media fast path: sniff only a small prefix and stream the rest.
  if (isHtml && request.method === "GET" && !rewrite && upstream.body) {
    const reader = upstream.body.getReader();
    const { prefix, done, overflow } = await readPrefix(reader, HTML_SNIFF_BYTES, EDGE_MAX_BYTES);
    if (overflow || !prefix) {
      return new Response("That file is too large to relay in one piece.", { status: 413, headers });
    }
    const prefixBuf = prefix.buffer.slice(
      prefix.byteOffset,
      prefix.byteOffset + prefix.byteLength
    ) as ArrayBuffer;
    const mediaType = edgeDisguisedMediaType(prefixBuf);
    if (!mediaType) {
      await reader.cancel().catch(() => undefined);
      headers.set("content-type", "text/plain; charset=utf-8");
      return new Response(`Upstream returned a page (${upstream.status} ${type}).`, {
        status: 415,
        headers,
      });
    }

    const cleanedPrefix =
      stripJunkPrefix && mediaType === "video/mp2t" ? stripTsJunkPrefixZeroCopy(prefix) : prefix;
    const strippedBytes = prefix.byteLength - cleanedPrefix.byteLength;
    const effectiveDeclaredLen =
      declaredLen !== null && declaredLen >= strippedBytes
        ? declaredLen - strippedBytes
        : declaredLen;

    if (done) {
      const charged = await chargeMediaByteQuota(callerKey, cleanedPrefix.byteLength, { env });
      headers.set("x-ratelimit-bytes-remaining", String(charged.remaining));
      if (!charged.allowed) {
        return edgeRateLimited(
          headers,
          charged.retryAfterSeconds,
          "Media relay bandwidth quota exceeded for this client; retry shortly."
        );
      }
      headers.set("content-type", mediaType);
      if (effectiveDeclaredLen !== null && effectiveDeclaredLen >= 0) {
        headers.set("content-length", String(effectiveDeclaredLen));
      }
      headers.set("cache-control", cacheControl);
      const outBuf = cleanedPrefix.buffer.slice(
        cleanedPrefix.byteOffset,
        cleanedPrefix.byteOffset + cleanedPrefix.byteLength
      ) as ArrayBuffer;
      return new Response(outBuf, { status, headers });
    }

    headers.set("content-type", mediaType);
    if (effectiveDeclaredLen !== null && effectiveDeclaredLen >= 0) {
      headers.set("content-length", String(effectiveDeclaredLen));
    }
    headers.set("cache-control", cacheControl);

    let streamed = cleanedPrefix.byteLength;
    let pendingCharge = cleanedPrefix.byteLength;
    const flushDisguisedCharge = async (force: boolean): Promise<boolean> => {
      if (pendingCharge <= 0) return true;
      if (!force && pendingCharge < BYTE_CHARGE_FLUSH_THRESHOLD) return true;
      const delta = pendingCharge;
      pendingCharge = 0;
      return chargeStreamDelta(delta);
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (cleanedPrefix.byteLength) controller.enqueue(cleanedPrefix);
      },
      async pull(controller) {
        if (!(await flushDisguisedCharge(false))) {
          await reader.cancel().catch(() => undefined);
          controller.error(new Error("Media relay byte budget exceeded."));
          return;
        }
        const { done: chunkDone, value } = await reader.read();
        if (chunkDone) {
          if (!(await flushDisguisedCharge(true))) {
            controller.error(new Error("Media relay byte budget exceeded."));
            return;
          }
          controller.close();
          return;
        }
        if (!value || !value.byteLength) return;
        streamed += value.byteLength;
        if (streamed > EDGE_MAX_BYTES) {
          await reader.cancel().catch(() => undefined);
          controller.error(new Error("Stream exceeded maximum relay size."));
          return;
        }
        pendingCharge += value.byteLength;
        if (!(await flushDisguisedCharge(false))) {
          await reader.cancel().catch(() => undefined);
          controller.error(new Error("Media relay byte budget exceeded."));
          return;
        }
        controller.enqueue(value);
      },
      cancel() {
        if (pendingCharge > 0) {
          const delta = pendingCharge;
          pendingCharge = 0;
          void chargeStreamDelta(delta).catch(() => undefined);
        }
        return reader.cancel().catch(() => undefined);
      },
    });
    return new Response(stream, { status, headers });
  }

  if (request.method !== "HEAD" && declaredLen !== null && declaredLen > EDGE_MAX_BUFFERED_BYTES) {
    await upstream.body?.cancel().catch(() => undefined);
    return new Response("That file is too large to relay in one piece.", { status: 413, headers });
  }

  let bodyBytes: Uint8Array | null = null;
  if (request.method !== "HEAD") {
    if (upstream.body) {
      bodyBytes = await readBoundedBody(upstream.body, EDGE_MAX_BUFFERED_BYTES);
      if (!bodyBytes) {
        return new Response("That file is too large to relay in one piece.", { status: 413, headers });
      }
    } else {
      const buf = await upstream.arrayBuffer();
      if (buf.byteLength > EDGE_MAX_BUFFERED_BYTES) {
        return new Response("That file is too large to relay in one piece.", { status: 413, headers });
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

  if (bodyBytes && bodyBytes.byteLength > 0) {
    const charged = await chargeMediaByteQuota(callerKey, bodyBytes.byteLength, { env });
    headers.set("x-ratelimit-bytes-remaining", String(charged.remaining));
    if (!charged.allowed) {
      return edgeRateLimited(
        headers,
        charged.retryAfterSeconds,
        "Media relay bandwidth quota exceeded for this client; retry shortly."
      );
    }
  }

  if (rewrite && body && looksLikePlaylist(type, finalUrl, body)) {
    const text = edgeRewritePlaylist(new TextDecoder().decode(body), finalUrl);
    headers.set("content-type", "application/vnd.apple.mpegurl; charset=utf-8");
    headers.set("cache-control", "no-store");
    return new Response(text, { status: 200, headers });
  }

  headers.set("content-type", type);
  if (body) {
    headers.set("content-length", String(body.byteLength));
  } else if (declaredLen !== null && declaredLen >= 0) {
    headers.set("content-length", String(declaredLen));
  }
  headers.set("cache-control", cacheControl);
  return new Response(body, { status, headers });
}
