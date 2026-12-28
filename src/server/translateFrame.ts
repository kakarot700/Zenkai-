// ─────────────────────────────────────────────────────────────
//  Shared Sign Lens v2 Server Logic (Vercel + Cloudflare Pages)
//
//  - Two-phase caching:
//      GET  /api/translate-frame?hash=<dHash64>&lang=en
//      POST /api/translate-frame { hash, cacheKey, targetLang, imageDataUrl }
//  - Zero empty-cache poisoning: NEVER caches empty, fallback, or
//    error responses (`overlays.length === 0` -> `no-store`).
// ─────────────────────────────────────────────────────────────

export interface TranslateFrameOverlay {
  id: string;
  originalText: string;
  translatedText: string;
  reading?: string;
  box: { x: number; y: number; width: number; height: number };
  confidence: number;
}

export interface TranslateFramePayload {
  cacheKey: string;
  hash: string;
  cached: boolean;
  hit?: boolean;
  degraded?: boolean;
  source: "edge-cache" | "vision-api" | "fallback";
  targetLang: string;
  overlays: TranslateFrameOverlay[];
  notice?: string;
}

export interface TranslateFrameEnv {
  VISION_OCR_API_URL?: string;
  VISION_OCR_API_KEY?: string;
}

export const TRANSLATE_FRAME_HIT_CACHE_CONTROL = "public, max-age=86400, s-maxage=604800";
export const TRANSLATE_FRAME_NO_CACHE_CONTROL = "no-store, max-age=0";

const MAX_MEMORY_ENTRIES = 128;
const MAX_IMAGE_DATA_URL_CHARS = 2 * 1024 * 1024;
const IMAGE_DATA_URL_RE = /^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i;
const memoryCache = new Map<string, TranslateFramePayload>();

export function sanitizeFrameHash(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/[^a-zA-Z0-9:_-]/g, "").slice(0, 160);
}

export function sanitizeTargetLang(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "en";
  const clean = raw.trim().toLowerCase().replace(/[^a-z-]/g, "").slice(0, 12);
  return clean || "en";
}

export function sanitizeImageDataUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_IMAGE_DATA_URL_CHARS) return null;
  if (!IMAGE_DATA_URL_RE.test(trimmed)) return null;
  return trimmed;
}

/**
 * Only verified non-empty vision translations are eligible for 7-day edge/memory
 * caching. Empty, fallback, degraded, or error responses are NEVER cached.
 */
export function isCacheableTranslateFrameResult(payload: TranslateFramePayload): boolean {
  return (
    payload.source === "vision-api" &&
    !payload.degraded &&
    Array.isArray(payload.overlays) &&
    payload.overlays.length > 0
  );
}

export function buildServerLookupKey(hash: string, targetLang: string): string {
  return `${sanitizeTargetLang(targetLang)}:${sanitizeFrameHash(hash)}`;
}

export function getMemoryCachedFrame(hash: string, targetLang: string): TranslateFramePayload | null {
  const key = buildServerLookupKey(hash, targetLang);
  const hit = memoryCache.get(key);
  if (!hit || !isCacheableTranslateFrameResult(hit)) return null;
  return { ...hit, cached: true, hit: true, degraded: false, source: "edge-cache" };
}

export function putMemoryCachedFrame(hash: string, targetLang: string, payload: TranslateFramePayload): boolean {
  if (!isCacheableTranslateFrameResult(payload)) {
    return false;
  }
  const key = buildServerLookupKey(hash, targetLang);
  if (memoryCache.size >= MAX_MEMORY_ENTRIES) {
    const oldest = memoryCache.keys().next().value;
    if (oldest !== undefined) memoryCache.delete(oldest);
  }
  memoryCache.set(key, payload);
  return true;
}

export function clearMemoryCachedFrames(): void {
  memoryCache.clear();
}

export function buildUncachedFallbackPayload(params: {
  cacheKey: string;
  hash: string;
  targetLang: string;
  notice?: string;
}): TranslateFramePayload {
  return {
    cacheKey: params.cacheKey,
    hash: params.hash,
    cached: false,
    hit: false,
    degraded: true,
    source: "fallback",
    targetLang: params.targetLang,
    overlays: [],
    notice:
      params.notice ??
      "Frame captured & 64-bit dHash ready. Live Vision OCR is not configured on this server (set VISION_OCR_API_URL to enable).",
  };
}

function sanitizeOverlays(raw: unknown): TranslateFrameOverlay[] {
  if (!Array.isArray(raw)) return [];
  const out: TranslateFrameOverlay[] = [];
  for (let i = 0; i < raw.length && out.length < 32; i += 1) {
    const item = raw[i] as Partial<TranslateFrameOverlay> | null;
    if (!item || typeof item !== "object") continue;
    const translatedText = typeof item.translatedText === "string" ? item.translatedText.trim() : "";
    const originalText = typeof item.originalText === "string" ? item.originalText.trim() : "";
    if (!translatedText && !originalText) continue;
    const box = item.box;
    const x = Number(box?.x);
    const y = Number(box?.y);
    const width = Number(box?.width);
    const height = Number(box?.height);
    const confidence = Number(item.confidence);
    out.push({
      id:
        typeof item.id === "string" && item.id.trim()
          ? item.id.trim().slice(0, 64)
          : `ov-${i + 1}`,
      originalText: originalText.slice(0, 200),
      translatedText: (translatedText || originalText).slice(0, 200),
      ...(typeof item.reading === "string" && item.reading.trim()
        ? { reading: item.reading.trim().slice(0, 200) }
        : {}),
      box: {
        x: Number.isFinite(x) ? Math.max(0, Math.min(1, x)) : 0.1,
        y: Number.isFinite(y) ? Math.max(0, Math.min(1, y)) : 0.1,
        width: Number.isFinite(width) ? Math.max(0.02, Math.min(1, width)) : 0.25,
        height: Number.isFinite(height) ? Math.max(0.02, Math.min(1, height)) : 0.1,
      },
      confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0.8,
    });
  }
  return out;
}

export async function translateFrameWithVision(
  params: {
    cacheKey: string;
    hash: string;
    targetLang: string;
    imageDataUrl?: string | null;
    episodeKey?: string;
    timestampSec?: number;
  },
  env?: TranslateFrameEnv,
  fetchImpl: typeof fetch = fetch
): Promise<TranslateFramePayload> {
  const endpoint = (env?.VISION_OCR_API_URL ?? "").trim();
  if (!endpoint) {
    return buildUncachedFallbackPayload({
      cacheKey: params.cacheKey,
      hash: params.hash,
      targetLang: params.targetLang,
    });
  }

  const cleanImage = sanitizeImageDataUrl(params.imageDataUrl);
  if (!cleanImage) {
    return buildUncachedFallbackPayload({
      cacheKey: params.cacheKey,
      hash: params.hash,
      targetLang: params.targetLang,
      notice: "Missing or invalid frame image data for Vision OCR.",
    });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);

  try {
    const apiKey = (env?.VISION_OCR_API_KEY ?? "").trim();
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
    };
    if (apiKey) {
      headers.authorization = `Bearer ${apiKey}`;
    }

    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        hash: params.hash,
        cacheKey: params.cacheKey,
        targetLang: params.targetLang,
        imageDataUrl: cleanImage,
        ...(params.episodeKey ? { episodeKey: params.episodeKey } : {}),
        ...(typeof params.timestampSec === "number" && Number.isFinite(params.timestampSec)
          ? { timestampSec: params.timestampSec }
          : {}),
      }),
    });

    if (!res.ok) {
      return buildUncachedFallbackPayload({
        cacheKey: params.cacheKey,
        hash: params.hash,
        targetLang: params.targetLang,
        notice: `Vision OCR provider returned HTTP ${res.status}.`,
      });
    }

    const data = (await res.json()) as { overlays?: unknown; notice?: unknown };
    const overlays = sanitizeOverlays(data?.overlays);
    return {
      cacheKey: params.cacheKey,
      hash: params.hash,
      cached: false,
      hit: false,
      degraded: false,
      source: "vision-api",
      targetLang: params.targetLang,
      overlays,
      ...(typeof data?.notice === "string" && data.notice.trim()
        ? { notice: data.notice.trim() }
        : overlays.length === 0
          ? { notice: "No on-screen signs were detected in this frame." }
          : {}),
    };
  } catch {
    return buildUncachedFallbackPayload({
      cacheKey: params.cacheKey,
      hash: params.hash,
      targetLang: params.targetLang,
      notice: "Vision OCR provider is temporarily unavailable.",
    });
  } finally {
    clearTimeout(timer);
  }
}
