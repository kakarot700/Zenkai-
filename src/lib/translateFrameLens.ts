// ─────────────────────────────────────────────────────────────
//  Wave 3 — Edge-Cached "Translate Frame" AI Sign Lens
//
//  Captures a downscaled JPEG frame from the active `<video>`
//  element (gracefully handling CORS-tainted streams), computes
//  a deterministic perceptual/hex cache key, and queries the
//  edge-cached `/api/translate-frame` endpoint with local LRU
//  caching so repeated pauses on the same sign are 0ms instant.
// ─────────────────────────────────────────────────────────────

import { apiUrl } from "@/lib/apiOrigin";
import { createAbortController } from "@/lib/browserCompat";

export interface TranslatedSignOverlay {
  id: string;
  originalText: string;
  translatedText: string;
  reading?: string;
  /** Normalized bounding box (0..1) relative to the video frame. */
  box: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  confidence: number;
}

export interface TranslateFrameResult {
  cacheKey: string;
  cached: boolean;
  degraded?: boolean;
  source: "local-cache" | "edge-cache" | "vision-api" | "fallback";
  targetLang: string;
  overlays: TranslatedSignOverlay[];
  notice?: string;
}

export interface SignLensStatusSummary {
  degraded: boolean;
  headline: string;
  detail: string | null;
  sourceLabel: string;
}

export function getSignLensStatusSummary(result: TranslateFrameResult): SignLensStatusSummary {
  const isDegraded = Boolean(result.degraded || result.source === "fallback");
  if (isDegraded) {
    return {
      degraded: true,
      headline: "Live Vision OCR unavailable",
      detail:
        result.notice?.trim() ||
        "Live Vision OCR is not configured on this server. Configure a Vision OCR provider to translate on-screen signs.",
      sourceLabel: "Unconfigured / fallback",
    };
  }
  const sourceLabel =
    result.source === "local-cache"
      ? "Local cache"
      : result.source === "edge-cache"
        ? "Edge cache"
        : "Vision OCR";
  if (result.overlays.length === 0) {
    return {
      degraded: false,
      headline: "No signs detected",
      detail: result.notice?.trim() || "No on-screen signs were detected in this frame.",
      sourceLabel,
    };
  }
  return {
    degraded: false,
    headline: `${result.overlays.length} sign(s) detected`,
    detail: result.notice?.trim() || null,
    sourceLabel,
  };
}

export interface CaptureFrameOptions {
  maxWidth?: number;
  quality?: number;
}

export interface CapturedVideoFrame {
  dataUrl: string;
  width: number;
  height: number;
  cacheKey: string;
  /** 64-bit perceptual difference hash (16 lowercase hex chars). */
  dHash64: string;
}

const LOCAL_CACHE_LIMIT = 24;
const localFrameCache = new Map<string, TranslateFrameResult>();

/** Fast deterministic FNV-1a 32-bit hex hash (Chrome 64+ / Node safe, zero deps). */
export function hashFrameSignature(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * Computes a 64-bit perceptual difference hash (`dHash`) from a `9×8` RGBA
 * pixel buffer (8 rows × 8 horizontal adjacent-pixel luminance comparisons).
 * Returns a 16-character lowercase hex string (Chrome 64+ safe — no BigInt).
 */
export function computeFrameDHash64FromRgba(rgba: Uint8ClampedArray | Uint8Array): string {
  if (!rgba || rgba.length < 9 * 8 * 4) {
    return "0000000000000000";
  }
  let hi = 0;
  let lo = 0;
  let bitIdx = 0;
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 8; x += 1) {
      const idxA = (y * 9 + x) * 4;
      const idxB = (y * 9 + x + 1) * 4;
      const lumaA = rgba[idxA] * 77 + rgba[idxA + 1] * 150 + rgba[idxA + 2] * 29;
      const lumaB = rgba[idxB] * 77 + rgba[idxB + 1] * 150 + rgba[idxB + 2] * 29;
      if (lumaA > lumaB) {
        if (bitIdx < 32) {
          hi = (hi | (1 << (31 - bitIdx))) >>> 0;
        } else {
          lo = (lo | (1 << (63 - bitIdx))) >>> 0;
        }
      }
      bitIdx += 1;
    }
  }
  return `${hi.toString(16).padStart(8, "0")}${lo.toString(16).padStart(8, "0")}`;
}

export function computeDHashHammingDistance(hashA: string, hashB: string): number {
  if (hashA.length !== 16 || hashB.length !== 16) return 64;
  let dist = 0;
  for (let i = 0; i < 16; i += 1) {
    let x = (parseInt(hashA[i], 16) ^ parseInt(hashB[i], 16)) & 0xf;
    while (x) {
      dist += x & 1;
      x >>>= 1;
    }
  }
  return dist;
}

export function buildFrameCacheKey(params: {
  episodeKey?: string;
  timestampSec: number;
  targetLang: string;
  frameSignature: string;
}): string {
  const bucketSec = Math.max(0, Math.round(params.timestampSec));
  const ep = (params.episodeKey || "frame").replace(/[^a-zA-Z0-9:_-]/g, "_").slice(0, 64);
  const lang = (params.targetLang || "en").toLowerCase().replace(/[^a-z-]/g, "");
  return `lens:${ep}:${bucketSec}:${lang}:${params.frameSignature}`;
}

export function captureVideoFrameForLens(
  video: HTMLVideoElement | null,
  options: CaptureFrameOptions = {}
): { frame: CapturedVideoFrame | null; tainted: boolean; error?: string } {
  if (!video || typeof document === "undefined") {
    return { frame: null, tainted: false, error: "No active video frame available." };
  }
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh || video.readyState < 2) {
    return { frame: null, tainted: false, error: "Video frame is not ready yet." };
  }

  const maxWidth = Math.max(160, Math.min(960, options.maxWidth ?? 640));
  const scale = vw > maxWidth ? maxWidth / vw : 1;
  const width = Math.max(1, Math.round(vw * scale));
  const height = Math.max(1, Math.round(vh * scale));

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return { frame: null, tainted: false, error: "Canvas 2D context unavailable." };
  }

  try {
    ctx.drawImage(video, 0, 0, width, height);
    const dataUrl = canvas.toDataURL("image/jpeg", options.quality ?? 0.72);

    // Compute 64-bit perceptual dHash on a 9×8 grayscale downsample
    let dHash64 = "";
    try {
      const hashCanvas = document.createElement("canvas");
      hashCanvas.width = 9;
      hashCanvas.height = 8;
      const hashCtx = hashCanvas.getContext("2d");
      if (hashCtx) {
        hashCtx.drawImage(canvas, 0, 0, 9, 8);
        const imgData = hashCtx.getImageData(0, 0, 9, 8);
        dHash64 = computeFrameDHash64FromRgba(imgData.data);
      }
      hashCanvas.width = 0;
      hashCanvas.height = 0;
    } catch {
      dHash64 = "";
    }

    const fallbackSig = hashFrameSignature(`${width}x${height}:${dataUrl.slice(-256)}:${dataUrl.length}`);
    const finalHash = dHash64 || `${fallbackSig}${fallbackSig}`;
    canvas.width = 0;
    canvas.height = 0;
    return {
      frame: {
        dataUrl,
        width,
        height,
        cacheKey: finalHash,
        dHash64: finalHash,
      },
      tainted: false,
    };
  } catch {
    canvas.width = 0;
    canvas.height = 0;
    return {
      frame: null,
      tainted: true,
      error: "Cross-origin stream prevents direct frame capture. Switch to a relayed server to use Sign Lens.",
    };
  }
}

export function clearTranslateFrameCache(): void {
  localFrameCache.clear();
}

export async function translateVideoFrame(params: {
  dataUrl: string;
  cacheKey: string;
  dHash64?: string;
  targetLang?: string;
  episodeKey?: string;
  timestampSec?: number;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}): Promise<TranslateFrameResult> {
  const targetLang = params.targetLang || "en";
  const frameHash = (params.dHash64 || params.cacheKey || "").trim();
  const fullKey = buildFrameCacheKey({
    episodeKey: params.episodeKey,
    timestampSec: params.timestampSec ?? 0,
    targetLang,
    frameSignature: frameHash,
  });

  const cached = localFrameCache.get(fullKey);
  if (cached && !cached.degraded && cached.overlays.length > 0) {
    return { ...cached, cached: true, degraded: false, source: "local-cache" };
  }

  const fetchImpl = params.fetchFn ?? (typeof fetch === "function" ? fetch : null);
  if (!fetchImpl) {
    return {
      cacheKey: fullKey,
      cached: false,
      degraded: true,
      source: "fallback",
      targetLang,
      overlays: [],
      notice: "Network unavailable for AI Sign Lens.",
    };
  }

  const controller = createAbortController();
  const timeout = setTimeout(() => controller.abort(), params.timeoutMs ?? 8_000);

  try {
    // Phase 1: Zero-upload GET probe by 64-bit dHash (avoids uploading base64 on cache hit)
    if (params.dHash64) {
      const probeUrl = apiUrl(
        `/api/translate-frame?hash=${encodeURIComponent(frameHash)}&lang=${encodeURIComponent(targetLang)}`
      );
      try {
        const probeRes = await fetchImpl(probeUrl, {
          method: "GET",
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
        if (probeRes.ok) {
          const probePayload = (await probeRes.json()) as Partial<TranslateFrameResult> & {
            hit?: boolean;
          };
          if (
            (probePayload.hit || probePayload.cached) &&
            Array.isArray(probePayload.overlays) &&
            probePayload.overlays.length > 0
          ) {
            const hitResult: TranslateFrameResult = {
              cacheKey: fullKey,
              cached: true,
              degraded: false,
              source: "edge-cache",
              targetLang,
              overlays: probePayload.overlays,
              notice: typeof probePayload.notice === "string" ? probePayload.notice : undefined,
            };
            if (localFrameCache.size >= LOCAL_CACHE_LIMIT) {
              const oldestKey = localFrameCache.keys().next().value;
              if (oldestKey !== undefined) localFrameCache.delete(oldestKey);
            }
            localFrameCache.set(fullKey, hitResult);
            return hitResult;
          }
        }
      } catch {
        // Fall through to POST on probe error (unless already aborted)
        if (controller.signal?.aborted) {
          throw new Error("aborted");
        }
      }
    }

    // Phase 2: Cache miss — POST the captured frame image
    const res = await fetchImpl(apiUrl("/api/translate-frame"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        hash: frameHash,
        cacheKey: fullKey,
        targetLang,
        episodeKey: params.episodeKey,
        timestampSec: params.timestampSec ?? 0,
        imageDataUrl: params.dataUrl,
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      return {
        cacheKey: fullKey,
        cached: false,
        degraded: true,
        source: "fallback",
        targetLang,
        overlays: [],
        notice: `Sign Lens service returned HTTP ${res.status}.`,
      };
    }

    const payload = (await res.json()) as Partial<TranslateFrameResult>;
    const overlays = Array.isArray(payload.overlays) ? payload.overlays : [];
    const source = payload.source ?? (payload.cached ? "edge-cache" : "vision-api");
    const degraded =
      typeof payload.degraded === "boolean" ? payload.degraded : source === "fallback";
    const result: TranslateFrameResult = {
      cacheKey: fullKey,
      cached: Boolean(payload.cached),
      degraded,
      source,
      targetLang,
      overlays,
      notice: typeof payload.notice === "string" ? payload.notice : undefined,
    };

    // Never poison local cache with empty/fallback/degraded OCR results
    if (!degraded && overlays.length > 0 && result.source !== "fallback") {
      if (localFrameCache.size >= LOCAL_CACHE_LIMIT) {
        const oldestKey = localFrameCache.keys().next().value;
        if (oldestKey !== undefined) localFrameCache.delete(oldestKey);
      }
      localFrameCache.set(fullKey, result);
    }
    return result;
  } catch {
    return {
      cacheKey: fullKey,
      cached: false,
      degraded: true,
      source: "fallback",
      targetLang,
      overlays: [],
      notice: "Sign Lens timed out or is offline. Try again when connected.",
    };
  } finally {
    clearTimeout(timeout);
  }
}
