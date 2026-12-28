// ─────────────────────────────────────────────────────────────
//  Cloudflare Pages Function — Edge-Cached VTT Subtitle Translator
//
//  Caches translated subtitle tracks at the edge (`caches.default`)
//  keyed by `episodeId + targetLang`.
// ─────────────────────────────────────────────────────────────

import { edgeBaseHeaders, edgePreflight, type EdgeContext } from "./_shared";
import {
  buildSubtitleTranslateCacheKey,
  normalizeEpisodeCacheId,
  normalizeLangCode,
  sanitizeTranslatableCues,
  SUBTITLE_TRANSLATE_CACHE_CONTROL,
  translateSubtitleCues,
  type TranslateSubtitlesRequest,
} from "../../src/server/subtitleTranslate";

interface CfCacheStorage {
  default?: Cache;
}

interface TranslateEdgeEnv {
  TRANSLATE_API_URL?: string;
  TRANSLATE_API_KEY?: string;
}

export async function onRequestOptions(context: EdgeContext): Promise<Response> {
  return edgePreflight(context.request, context.env, "POST, OPTIONS");
}

export async function onRequestPost(context: EdgeContext): Promise<Response> {
  const { request, env } = context;
  const headers = edgeBaseHeaders(request, env);
  headers.set("content-type", "application/json; charset=utf-8");

  let body: Partial<TranslateSubtitlesRequest>;
  try {
    body = (await request.json()) as Partial<TranslateSubtitlesRequest>;
  } catch {
    headers.set("cache-control", "no-store");
    return new Response(JSON.stringify({ error: "Invalid JSON payload" }), {
      status: 400,
      headers,
    });
  }

  const episodeId = normalizeEpisodeCacheId(body.episodeId);
  const targetLang = normalizeLangCode(body.targetLang);
  const cues = sanitizeTranslatableCues(body.cues);

  if (!episodeId || !targetLang) {
    headers.set("cache-control", "no-store");
    return new Response(JSON.stringify({ error: "Missing valid episodeId or targetLang" }), {
      status: 400,
      headers,
    });
  }

  const cacheKey = buildSubtitleTranslateCacheKey(episodeId, targetLang);
  const edgeCache = (globalThis as unknown as { caches?: CfCacheStorage }).caches?.default;
  const cacheUrl = new URL(request.url);
  cacheUrl.pathname = `/api/translate-subtitles/${encodeURIComponent(cacheKey)}`;
  cacheUrl.search = "";
  const edgeCacheReq = new Request(cacheUrl.toString(), { method: "GET" });

  if (edgeCache) {
    try {
      const hit = await edgeCache.match(edgeCacheReq);
      if (hit) {
        const hitJson = (await hit.json()) as Record<string, unknown>;
        headers.set("cache-control", SUBTITLE_TRANSLATE_CACHE_CONTROL);
        headers.set("x-zenkai-cache", "HIT");
        return new Response(JSON.stringify({ ...hitJson, cached: true }), {
          status: 200,
          headers,
        });
      }
    } catch {
      /* ignore edge cache lookup errors */
    }
  }

  const translateEnv = env as unknown as TranslateEdgeEnv | undefined;
  const result = await translateSubtitleCues(
    {
      episodeId,
      targetLang,
      sourceLang: body.sourceLang,
      cues,
    },
    {
      TRANSLATE_API_URL: translateEnv?.TRANSLATE_API_URL,
      TRANSLATE_API_KEY: translateEnv?.TRANSLATE_API_KEY,
    }
  );

  headers.set(
    "cache-control",
    result.degraded ? "public, max-age=120, s-maxage=300" : SUBTITLE_TRANSLATE_CACHE_CONTROL
  );
  headers.set("x-zenkai-cache", "MISS");

  const response = new Response(JSON.stringify(result), { status: 200, headers });

  if (edgeCache && !result.degraded) {
    try {
      const write = edgeCache.put(edgeCacheReq, response.clone());
      if (typeof context.waitUntil === "function") {
        context.waitUntil(write);
      } else {
        await write;
      }
    } catch {
      /* ignore edge cache write errors */
    }
  }

  return response;
}
