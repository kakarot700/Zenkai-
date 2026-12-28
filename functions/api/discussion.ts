// ─────────────────────────────────────────────────────────────
//  Cloudflare Pages Function — Spoiler-Gated Episode Discussion Pulse
//
//  Caches public read-only r/anime discussion threads + AniList
//  episode activity at the edge (`caches.default`) with timeouts
//  and graceful fallback when upstream APIs fail or rate-limit.
// ─────────────────────────────────────────────────────────────

import { edgeBaseHeaders, edgePreflight, type EdgeContext } from "./_shared";
import {
  DISCUSSION_CACHE_CONTROL,
  fetchEpisodeDiscussionPulse,
  parseEpisodeNumber,
  sanitizeDiscussionTitle,
} from "../../src/server/discussion";

interface CfCacheStorage {
  default?: Cache;
}

export async function onRequestOptions(context: EdgeContext): Promise<Response> {
  return edgePreflight(context.request, context.env, "GET, HEAD, OPTIONS");
}

export async function onRequestGet(context: EdgeContext): Promise<Response> {
  const { request, env } = context;
  const url = new URL(request.url);
  const title = sanitizeDiscussionTitle(url.searchParams.get("title"));
  const episode = parseEpisodeNumber(url.searchParams.get("ep"));
  const rawMal = Number(url.searchParams.get("malId") ?? "");
  const rawAnilist = Number(url.searchParams.get("anilistId") ?? "");
  const malId = Number.isFinite(rawMal) && rawMal > 0 ? Math.floor(rawMal) : null;
  const anilistId = Number.isFinite(rawAnilist) && rawAnilist > 0 ? Math.floor(rawAnilist) : null;

  const headers = edgeBaseHeaders(request, env);
  headers.set("content-type", "application/json; charset=utf-8");

  if (!title) {
    headers.set("cache-control", "no-store");
    return new Response(JSON.stringify({ error: "Missing required query parameter: title" }), {
      status: 400,
      headers,
    });
  }

  const edgeCache = (globalThis as unknown as { caches?: CfCacheStorage }).caches?.default;
  const cacheUrl = new URL(request.url);
  cacheUrl.pathname = "/api/discussion";
  cacheUrl.search = `?title=${encodeURIComponent(title.toLowerCase())}&ep=${episode}&mal=${
    malId ?? ""
  }&al=${anilistId ?? ""}`;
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

  const payload = await fetchEpisodeDiscussionPulse({
    title,
    episode,
    malId,
    anilistId,
  });

  headers.set(
    "cache-control",
    payload.degraded ? "public, max-age=60, s-maxage=120" : DISCUSSION_CACHE_CONTROL
  );
  headers.set("x-zenkai-cache", "MISS");

  const response = new Response(JSON.stringify(payload), { status: 200, headers });

  if (edgeCache && !payload.degraded) {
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
