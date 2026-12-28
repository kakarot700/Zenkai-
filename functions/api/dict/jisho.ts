// ─────────────────────────────────────────────────────────────
//  Cloudflare Pages Function — /api/dict/jisho Proxy
// ─────────────────────────────────────────────────────────────

import { edgeBaseHeaders, edgePreflight, type EdgeContext } from "../_shared";
import {
  checkJishoRateLimit,
  JISHO_CACHE_CONTROL,
  queryJishoUpstream,
  sanitizeJishoKeyword,
} from "../../../src/server/jishoProxy";

interface CfCacheStorage {
  default?: Cache;
}

export async function onRequestOptions(context: EdgeContext): Promise<Response> {
  return edgePreflight(context.request, context.env, "GET, HEAD, OPTIONS");
}

export async function onRequestGet(context: EdgeContext): Promise<Response> {
  const { request, env } = context;
  const url = new URL(request.url);
  const keyword = sanitizeJishoKeyword(
    url.searchParams.get("keyword") ?? url.searchParams.get("q")
  );
  const headers = edgeBaseHeaders(request, env);
  headers.set("content-type", "application/json; charset=utf-8");

  if (!keyword) {
    headers.set("cache-control", "no-store");
    return new Response(JSON.stringify({ error: "Missing required query parameter: keyword" }), {
      status: 400,
      headers,
    });
  }

  const edgeCache = (globalThis as unknown as { caches?: CfCacheStorage }).caches?.default;
  const cacheUrl = new URL(request.url);
  cacheUrl.pathname = "/api/dict/jisho";
  cacheUrl.search = `?keyword=${encodeURIComponent(keyword)}`;
  const cacheKeyReq = new Request(cacheUrl.toString(), { method: "GET" });

  if (edgeCache) {
    try {
      const hit = await edgeCache.match(cacheKeyReq);
      if (hit) {
        const hitHeaders = new Headers(hit.headers);
        hitHeaders.set("x-zenkai-cache", "HIT");
        return new Response(hit.body, { status: hit.status, headers: hitHeaders });
      }
    } catch {
      /* ignore edge cache read failures */
    }
  }

  const ip =
    request.headers.get("cf-connecting-ip") ||
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "anon";
  if (!checkJishoRateLimit(ip)) {
    headers.set("cache-control", "no-store");
    headers.set("retry-after", "30");
    return new Response(
      JSON.stringify({
        keyword,
        entries: [],
        rateLimited: true,
        degraded: true,
        notice: "Rate limit exceeded. Please wait briefly before looking up more terms.",
      }),
      { status: 429, headers }
    );
  }

  const result = await queryJishoUpstream(keyword);
  const cacheable = !result.degraded && !result.rateLimited && result.entries.length > 0;
  headers.set("cache-control", cacheable ? JISHO_CACHE_CONTROL : "no-store");
  headers.set("x-zenkai-cache", "MISS");

  const response = new Response(JSON.stringify(result), {
    status: result.rateLimited ? 429 : 200,
    headers,
  });

  if (edgeCache && cacheable) {
    try {
      const write = edgeCache.put(cacheKeyReq, response.clone());
      if (typeof context.waitUntil === "function") {
        context.waitUntil(write);
      } else {
        await write;
      }
    } catch {
      /* ignore edge cache write failures */
    }
  }

  return response;
}
