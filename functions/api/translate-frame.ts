// ─────────────────────────────────────────────────────────────
//  Cloudflare Pages Function — Edge-Cached AI Sign Lens v2
//
//  Two-phase 64-bit dHash caching:
//  - GET  /api/translate-frame?hash=<dHash64>&lang=en (zero-upload probe)
//  - POST /api/translate-frame (runs OCR on miss)
//  - Zero 7-day empty cache poisoning: NEVER caches empty, fallback,
//    or error responses in `caches.default` or CDN `Cache-Control`.
// ─────────────────────────────────────────────────────────────

import {
  buildServerLookupKey,
  isCacheableTranslateFrameResult,
  sanitizeFrameHash,
  sanitizeImageDataUrl,
  sanitizeTargetLang,
  TRANSLATE_FRAME_HIT_CACHE_CONTROL,
  TRANSLATE_FRAME_NO_CACHE_CONTROL,
  translateFrameWithVision,
  type TranslateFramePayload,
} from "../../src/server/translateFrame";

interface TranslateFrameRequest {
  hash?: string;
  cacheKey?: string;
  targetLang?: string;
  episodeKey?: string;
  timestampSec?: number;
  imageDataUrl?: string;
}

interface CfCacheStorage {
  default?: Cache;
}

const BASE_CORS_HEADERS: Record<string, string> = {
  "Content-Type": "application/json; charset=utf-8",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function makeEdgeCacheRequest(requestUrl: string, hash: string, targetLang: string): Request {
  const cacheUrl = new URL(requestUrl);
  const lookupKey = buildServerLookupKey(hash, targetLang);
  cacheUrl.pathname = `/api/translate-frame/${encodeURIComponent(lookupKey)}`;
  cacheUrl.search = "";
  return new Request(cacheUrl.toString(), { method: "GET" });
}

export async function onRequestOptions(): Promise<Response> {
  return new Response(null, { status: 204, headers: BASE_CORS_HEADERS });
}

export async function onRequestGet(context: {
  request: Request;
  env?: Record<string, string | undefined>;
}): Promise<Response> {
  const url = new URL(context.request.url);
  const hash = sanitizeFrameHash(url.searchParams.get("hash") ?? url.searchParams.get("cacheKey"));
  const targetLang = sanitizeTargetLang(url.searchParams.get("lang"));

  if (!hash) {
    return new Response(JSON.stringify({ error: "Missing hash" }), {
      status: 400,
      headers: { ...BASE_CORS_HEADERS, "Cache-Control": TRANSLATE_FRAME_NO_CACHE_CONTROL },
    });
  }

  const edgeCache = (globalThis as unknown as { caches?: CfCacheStorage }).caches?.default;
  if (edgeCache) {
    try {
      const edgeCacheReq = makeEdgeCacheRequest(context.request.url, hash, targetLang);
      const hit = await edgeCache.match(edgeCacheReq);
      if (hit) {
        const hitJson = (await hit.json()) as TranslateFramePayload;
        if (isCacheableTranslateFrameResult(hitJson)) {
          return new Response(
            JSON.stringify({ ...hitJson, hit: true, cached: true, source: "edge-cache" }),
            {
              status: 200,
              headers: {
                ...BASE_CORS_HEADERS,
                "Cache-Control": TRANSLATE_FRAME_HIT_CACHE_CONTROL,
                "X-Zenkai-Cache": "HIT",
              },
            }
          );
        }
      }
    } catch {
      // Ignore edge cache lookup error
    }
  }

  return new Response(
    JSON.stringify({ hit: false, cached: false, hash, targetLang, overlays: [] }),
    {
      status: 200,
      headers: {
        ...BASE_CORS_HEADERS,
        "Cache-Control": TRANSLATE_FRAME_NO_CACHE_CONTROL,
        "X-Zenkai-Cache": "MISS",
      },
    }
  );
}

export async function onRequestPost(context: {
  request: Request;
  env?: Record<string, string | undefined>;
}): Promise<Response> {
  let body: TranslateFrameRequest;
  try {
    body = (await context.request.json()) as TranslateFrameRequest;
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON payload" }), {
      status: 400,
      headers: { ...BASE_CORS_HEADERS, "Cache-Control": TRANSLATE_FRAME_NO_CACHE_CONTROL },
    });
  }

  const hash = sanitizeFrameHash(body.hash ?? body.cacheKey);
  const cacheKey = sanitizeFrameHash(body.cacheKey ?? body.hash);
  const targetLang = sanitizeTargetLang(body.targetLang);
  if (!hash) {
    return new Response(JSON.stringify({ error: "Missing hash or cacheKey" }), {
      status: 400,
      headers: { ...BASE_CORS_HEADERS, "Cache-Control": TRANSLATE_FRAME_NO_CACHE_CONTROL },
    });
  }

  let validatedImageDataUrl: string | undefined;
  if (body.imageDataUrl !== undefined) {
    const cleanImage = sanitizeImageDataUrl(body.imageDataUrl);
    if (!cleanImage) {
      return new Response(JSON.stringify({ error: "Invalid imageDataUrl" }), {
        status: 400,
        headers: { ...BASE_CORS_HEADERS, "Cache-Control": TRANSLATE_FRAME_NO_CACHE_CONTROL },
      });
    }
    validatedImageDataUrl = cleanImage;
  }

  const edgeCache = (globalThis as unknown as { caches?: CfCacheStorage }).caches?.default;
  const edgeCacheReq = makeEdgeCacheRequest(context.request.url, hash, targetLang);

  if (edgeCache) {
    try {
      const hit = await edgeCache.match(edgeCacheReq);
      if (hit) {
        const hitJson = (await hit.json()) as TranslateFramePayload;
        if (isCacheableTranslateFrameResult(hitJson)) {
          return new Response(
            JSON.stringify({ ...hitJson, hit: true, cached: true, source: "edge-cache" }),
            {
              status: 200,
              headers: {
                ...BASE_CORS_HEADERS,
                "Cache-Control": TRANSLATE_FRAME_HIT_CACHE_CONTROL,
                "X-Zenkai-Cache": "HIT",
              },
            }
          );
        }
      }
    } catch {
      // Ignore edge cache lookup error and continue
    }
  }

  const payload = await translateFrameWithVision(
    {
      cacheKey,
      hash,
      targetLang,
      imageDataUrl: validatedImageDataUrl,
      episodeKey: typeof body.episodeKey === "string" ? body.episodeKey : undefined,
      timestampSec: typeof body.timestampSec === "number" ? body.timestampSec : undefined,
    },
    {
      VISION_OCR_API_URL: context.env?.VISION_OCR_API_URL,
      VISION_OCR_API_KEY: context.env?.VISION_OCR_API_KEY,
    }
  );

  const cacheable = isCacheableTranslateFrameResult(payload);
  const response = new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      ...BASE_CORS_HEADERS,
      "Cache-Control": cacheable
        ? TRANSLATE_FRAME_HIT_CACHE_CONTROL
        : TRANSLATE_FRAME_NO_CACHE_CONTROL,
      "X-Zenkai-Cache": "MISS",
    },
  });

  // Never poison the 7-day edge cache with empty/fallback/error responses!
  if (edgeCache && cacheable) {
    try {
      await edgeCache.put(edgeCacheReq, response.clone());
    } catch {
      // Ignore edge cache write error
    }
  }

  return response;
}
