// ─────────────────────────────────────────────────────────────
//  Vercel Serverless Endpoint: /api/translate
//
//  Consolidated translation router serving both:
//    - /api/translate-frame      (rewritten to /api/translate?target=frame)
//    - /api/translate-subtitles  (rewritten to /api/translate?target=subtitles)
// ─────────────────────────────────────────────────────────────

import type { IncomingMessage, ServerResponse } from "node:http";
import { corsFor, handleCorsPreflight } from "../src/server/guard.js";
import {
  normalizeEpisodeCacheId,
  normalizeLangCode,
  sanitizeTranslatableCues,
  SUBTITLE_TRANSLATE_CACHE_CONTROL,
  translateSubtitleCues,
  type TranslateSubtitlesRequest,
} from "../src/server/subtitleTranslate.js";
import {
  getMemoryCachedFrame,
  isCacheableTranslateFrameResult,
  putMemoryCachedFrame,
  sanitizeFrameHash,
  sanitizeImageDataUrl,
  sanitizeTargetLang,
  TRANSLATE_FRAME_HIT_CACHE_CONTROL,
  TRANSLATE_FRAME_NO_CACHE_CONTROL,
  translateFrameWithVision,
  type TranslateFramePayload,
} from "../src/server/translateFrame.js";

type TranslateTarget = "frame" | "subtitles";

interface TranslateFrameRequestBody {
  hash?: string;
  cacheKey?: string;
  targetLang?: string;
  episodeKey?: string;
  timestampSec?: number;
  imageDataUrl?: string;
}

function resolveTranslateTarget(url: URL): TranslateTarget | null {
  if (url.pathname === "/api/translate-frame") return "frame";
  if (url.pathname === "/api/translate-subtitles") return "subtitles";
  const raw = (url.searchParams.get("target") ?? "").trim().toLowerCase();
  if (raw === "frame" || raw === "subtitles") return raw;
  return null;
}

async function readFrameJsonBody(req: IncomingMessage): Promise<TranslateFrameRequestBody | null> {
  return await new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const MAX_BYTES = 2 * 1024 * 1024;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total <= MAX_BYTES) chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? (JSON.parse(raw) as TranslateFrameRequestBody) : null);
      } catch {
        resolve(null);
      }
    });
    req.on("error", () => resolve(null));
  });
}

async function readSubtitleJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  const maxBytes = 512 * 1024;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error("Payload too large");
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function handleTranslateFrame(
  req: IncomingMessage,
  res: ServerResponse,
  parsedUrl: URL
): Promise<void> {
  if (handleCorsPreflight(req, res, "GET, POST, OPTIONS")) return;

  const baseHeaders: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": corsFor(req),
    vary: "Origin",
    "x-content-type-options": "nosniff",
  };

  if (req.method === "GET") {
    const hash = sanitizeFrameHash(
      parsedUrl.searchParams.get("hash") ?? parsedUrl.searchParams.get("cacheKey")
    );
    const targetLang = sanitizeTargetLang(parsedUrl.searchParams.get("lang"));
    if (!hash) {
      res.writeHead(400, { ...baseHeaders, "cache-control": TRANSLATE_FRAME_NO_CACHE_CONTROL });
      res.end(JSON.stringify({ error: "Missing required query parameter: hash" }));
      return;
    }

    const hit = getMemoryCachedFrame(hash, targetLang);
    if (hit) {
      res.writeHead(200, {
        ...baseHeaders,
        "cache-control": TRANSLATE_FRAME_HIT_CACHE_CONTROL,
        "x-zenkai-cache": "HIT",
      });
      res.end(JSON.stringify(hit));
      return;
    }

    res.writeHead(200, {
      ...baseHeaders,
      "cache-control": TRANSLATE_FRAME_NO_CACHE_CONTROL,
      "x-zenkai-cache": "MISS",
    });
    res.end(JSON.stringify({ hit: false, cached: false, hash, targetLang, overlays: [] }));
    return;
  }

  if (req.method !== "POST") {
    res.writeHead(405, {
      ...baseHeaders,
      allow: "GET, POST, OPTIONS",
      "cache-control": TRANSLATE_FRAME_NO_CACHE_CONTROL,
    });
    res.end(JSON.stringify({ error: "Method not allowed" }));
    return;
  }

  const body = await readFrameJsonBody(req);
  if (!body) {
    res.writeHead(400, { ...baseHeaders, "cache-control": TRANSLATE_FRAME_NO_CACHE_CONTROL });
    res.end(JSON.stringify({ error: "Invalid JSON payload" }));
    return;
  }

  const hash = sanitizeFrameHash(body.hash ?? body.cacheKey);
  const cacheKey = sanitizeFrameHash(body.cacheKey ?? body.hash);
  const targetLang = sanitizeTargetLang(body.targetLang);

  if (!hash) {
    res.writeHead(400, { ...baseHeaders, "cache-control": TRANSLATE_FRAME_NO_CACHE_CONTROL });
    res.end(JSON.stringify({ error: "Missing hash or cacheKey" }));
    return;
  }

  let validatedImageDataUrl: string | undefined;
  if (body.imageDataUrl !== undefined) {
    const cleanImage = sanitizeImageDataUrl(body.imageDataUrl);
    if (!cleanImage) {
      res.writeHead(400, { ...baseHeaders, "cache-control": TRANSLATE_FRAME_NO_CACHE_CONTROL });
      res.end(JSON.stringify({ error: "Invalid imageDataUrl" }));
      return;
    }
    validatedImageDataUrl = cleanImage;
  }

  const hit = getMemoryCachedFrame(hash, targetLang);
  if (hit) {
    res.writeHead(200, {
      ...baseHeaders,
      "cache-control": TRANSLATE_FRAME_HIT_CACHE_CONTROL,
      "x-zenkai-cache": "HIT",
    });
    res.end(JSON.stringify(hit));
    return;
  }

  const payload: TranslateFramePayload = await translateFrameWithVision(
    {
      cacheKey,
      hash,
      targetLang,
      imageDataUrl: validatedImageDataUrl,
      episodeKey: typeof body.episodeKey === "string" ? body.episodeKey : undefined,
      timestampSec: typeof body.timestampSec === "number" ? body.timestampSec : undefined,
    },
    {
      VISION_OCR_API_URL: process.env.VISION_OCR_API_URL,
      VISION_OCR_API_KEY: process.env.VISION_OCR_API_KEY,
    }
  );

  const cacheable = isCacheableTranslateFrameResult(payload);
  if (cacheable) {
    putMemoryCachedFrame(hash, targetLang, payload);
  }

  res.writeHead(200, {
    ...baseHeaders,
    "cache-control": cacheable
      ? TRANSLATE_FRAME_HIT_CACHE_CONTROL
      : TRANSLATE_FRAME_NO_CACHE_CONTROL,
    "x-zenkai-cache": "MISS",
  });
  res.end(JSON.stringify(payload));
}

async function handleTranslateSubtitles(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  if (handleCorsPreflight(req, res, "POST, OPTIONS")) return;

  const baseHeaders: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": corsFor(req),
    vary: "Origin",
    "x-content-type-options": "nosniff",
  };

  if (req.method !== "POST") {
    res.writeHead(405, { ...baseHeaders, allow: "POST, OPTIONS", "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "Method not allowed" }));
    return;
  }

  let body: Partial<TranslateSubtitlesRequest>;
  try {
    body = (await readSubtitleJsonBody(req)) as Partial<TranslateSubtitlesRequest>;
  } catch {
    res.writeHead(400, { ...baseHeaders, "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "Invalid JSON payload" }));
    return;
  }

  const episodeId = normalizeEpisodeCacheId(body.episodeId);
  const targetLang = normalizeLangCode(body.targetLang);
  const cues = sanitizeTranslatableCues(body.cues);

  if (!episodeId || !targetLang) {
    res.writeHead(400, { ...baseHeaders, "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "Missing valid episodeId or targetLang" }));
    return;
  }

  const result = await translateSubtitleCues(
    {
      episodeId,
      targetLang,
      sourceLang: body.sourceLang,
      cues,
    },
    {
      TRANSLATE_API_URL: process.env.TRANSLATE_API_URL,
      TRANSLATE_API_KEY: process.env.TRANSLATE_API_KEY,
    }
  );

  res.writeHead(200, {
    ...baseHeaders,
    "cache-control": result.degraded
      ? "public, max-age=120, s-maxage=300"
      : SUBTITLE_TRANSLATE_CACHE_CONTROL,
  });
  res.end(JSON.stringify(result));
}

export default async function handler(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const parsedUrl = new URL(req.url ?? "/api/translate", "https://zenkai.local");
  const target = resolveTranslateTarget(parsedUrl);

  if (target === "frame") {
    await handleTranslateFrame(req, res, parsedUrl);
    return;
  }

  if (target === "subtitles") {
    await handleTranslateSubtitles(req, res);
    return;
  }

  if (handleCorsPreflight(req, res, "GET, POST, OPTIONS")) return;

  res.writeHead(400, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "access-control-allow-origin": corsFor(req),
    vary: "Origin",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify({ error: "Unsupported translate target" }));
}
