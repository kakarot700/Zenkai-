// ─────────────────────────────────────────────────────────────
//  Shared HLS Master Manifest & Quality Cache
//
//  Bridges `/api/source` pre-flight probes, `NativePlayer` HLS.js
//  parsing, and `DownloadSheet` / `probeMedia` so quality options
//  render in 0ms without duplicate master `.m3u8` round-trips.
// ─────────────────────────────────────────────────────────────

import { BoundedTtlCache } from "./boundedCache.js";
import { isMaster, parseMaster, type Variant } from "./hls.js";

export const MASTER_MANIFEST_CACHE_TTL_MS = 45 * 60_000;
const MASTER_MANIFEST_CACHE_MAX = 32;

export interface CachedMasterManifest {
  variants: Variant[];
  duration: number | null;
  updatedAt: number;
}

export interface PlayerQualityLevel {
  index: number;
  height: number;
  bitrate: number;
  label: string;
}

export interface DownloadQualityOption {
  height: number | null;
  label: string;
  url: string;
  bandwidth: number;
}

const masterManifestCache = new BoundedTtlCache<string, CachedMasterManifest>(
  MASTER_MANIFEST_CACHE_MAX,
  MASTER_MANIFEST_CACHE_TTL_MS
);

function normalizeCacheKey(playlistUrl: string): string {
  return playlistUrl.trim();
}

export function normalizeVariants(variants: readonly Variant[]): Variant[] {
  const cleaned: Variant[] = [];
  for (const v of variants) {
    if (!v || typeof v.url !== "string" || !v.url.trim()) continue;
    const height =
      typeof v.height === "number" && Number.isFinite(v.height) && v.height > 0
        ? Math.round(v.height)
        : null;
    const bandwidth =
      typeof v.bandwidth === "number" && Number.isFinite(v.bandwidth) && v.bandwidth > 0
        ? Math.round(v.bandwidth)
        : 0;
    cleaned.push({ url: v.url.trim(), bandwidth, height });
  }
  return cleaned.sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || b.bandwidth - a.bandwidth);
}

export function extractMasterVariants(text: string, baseUrl: string): Variant[] {
  if (!text || !isMaster(text)) return [];
  return normalizeVariants(parseMaster(text, baseUrl));
}

export function formatVariantQualityLabel(variant: Pick<Variant, "height" | "bandwidth">): string {
  if (variant.height) return `${variant.height}p`;
  if (variant.bandwidth) return `${Math.max(1, Math.round(variant.bandwidth / 1000))} kbps`;
  return "Auto";
}

/** Deduplicated download quality options, highest resolution first. */
export function variantsToDownloadQualities(variants: readonly Variant[]): DownloadQualityOption[] {
  const sorted = normalizeVariants(variants);
  const seen = new Set<string>();
  const qualities: DownloadQualityOption[] = [];
  for (const variant of sorted) {
    const label = formatVariantQualityLabel(variant);
    if (seen.has(label)) continue;
    seen.add(label);
    qualities.push({
      height: variant.height,
      label,
      url: variant.url,
      bandwidth: variant.bandwidth,
    });
  }
  return qualities;
}

/** Deduplicated player quality levels, highest resolution first. */
export function variantsToPlayerLevels(variants: readonly Variant[]): PlayerQualityLevel[] {
  const sorted = normalizeVariants(variants);
  const dedup = new Map<string, PlayerQualityLevel>();
  sorted.forEach((v, idx) => {
    const height = v.height ?? 0;
    const label = formatVariantQualityLabel(v);
    const key = height > 0 ? `h:${height}` : `l:${label}`;
    const prev = dedup.get(key);
    if (!prev || v.bandwidth > prev.bitrate) {
      dedup.set(key, {
        index: idx,
        height,
        bitrate: v.bandwidth,
        label,
      });
    }
  });
  return [...dedup.values()].sort((a, b) => b.height - a.height || b.bitrate - a.bitrate);
}

export function getCachedMasterManifest(
  playlistUrl: string | null | undefined,
  now = Date.now()
): CachedMasterManifest | null {
  if (!playlistUrl) return null;
  const key = normalizeCacheKey(playlistUrl);
  if (!key) return null;
  return masterManifestCache.get(key, now) ?? null;
}

export function setCachedMasterManifest(
  playlistUrl: string | null | undefined,
  variants: readonly Variant[],
  options: { duration?: number | null; now?: number } = {}
): CachedMasterManifest | null {
  if (!playlistUrl) return null;
  const key = normalizeCacheKey(playlistUrl);
  if (!key) return null;
  const normalized = normalizeVariants(variants);
  if (!normalized.length) return null;
  const now = options.now ?? Date.now();
  const prev = masterManifestCache.get(key, now);
  const duration =
    typeof options.duration === "number" && Number.isFinite(options.duration) && options.duration > 1
      ? options.duration
      : prev?.duration ?? null;
  const entry: CachedMasterManifest = {
    variants: normalized,
    duration,
    updatedAt: now,
  };
  masterManifestCache.set(key, entry, now);
  return entry;
}

export function setCachedPlaylistDuration(
  playlistUrl: string | null | undefined,
  durationSeconds: number,
  now = Date.now()
): void {
  if (!playlistUrl) return;
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 1) return;
  const key = normalizeCacheKey(playlistUrl);
  if (!key) return;
  const prev = masterManifestCache.get(key, now);
  if (!prev) return;
  masterManifestCache.set(
    key,
    {
      variants: prev.variants,
      duration: durationSeconds,
      updatedAt: now,
    },
    now
  );
}

/**
 * Unwraps `/api/media?...&u=<encoded>` relay URLs back to the underlying media
 * playlist URL so DownloadSheet / episodeDownload never double-proxy URLs.
 */
export function unwrapRelayedPlaylistUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed || !/\/api\/media\b/i.test(trimmed)) return trimmed;
  try {
    const parsed = new URL(trimmed, "https://zenkai.local");
    const inner = parsed.searchParams.get("u");
    if (inner && /^https?:\/\//i.test(inner)) {
      return inner.trim();
    }
  } catch {
    // Keep original if URL parsing fails
  }
  return trimmed;
}

export interface ActivePlayerLevelLike {
  url?: string | string[];
  height?: number | null;
  bitrate?: number | null;
}

/**
 * Synchronously seeds `masterManifestCache` from `NativePlayer`'s live `hls.levels`
 * and `<video>` metadata (including single-rendition streams) so opening
 * `DownloadSheet` renders quality options in 0ms without re-probing.
 */
export function seedActivePlayerManifest(input: {
  playlistUrl: string | null | undefined;
  levels?: readonly ActivePlayerLevelLike[] | null;
  videoHeight?: number | null;
  duration?: number | null;
  now?: number;
}): CachedMasterManifest | null {
  const playlistUrl = input.playlistUrl ? normalizeCacheKey(input.playlistUrl) : "";
  if (!playlistUrl) return null;

  const fallbackHeight =
    typeof input.videoHeight === "number" && Number.isFinite(input.videoHeight) && input.videoHeight > 0
      ? Math.round(input.videoHeight)
      : null;

  const extracted: Variant[] = [];
  const rawLevels = input.levels ?? [];
  for (let i = 0; i < rawLevels.length; i += 1) {
    const lvl = rawLevels[i];
    if (!lvl) continue;
    const rawUrl = Array.isArray(lvl.url) ? lvl.url[0] : lvl.url;
    const resolvedUrl =
      typeof rawUrl === "string" && rawUrl.trim()
        ? unwrapRelayedPlaylistUrl(rawUrl)
        : rawLevels.length === 1
          ? unwrapRelayedPlaylistUrl(playlistUrl)
          : "";
    if (!resolvedUrl) continue;
    const h =
      typeof lvl.height === "number" && Number.isFinite(lvl.height) && lvl.height > 0
        ? Math.round(lvl.height)
        : rawLevels.length === 1
          ? fallbackHeight
          : null;
    const bw =
      typeof lvl.bitrate === "number" && Number.isFinite(lvl.bitrate) && lvl.bitrate > 0
        ? Math.round(lvl.bitrate)
        : 0;
    extracted.push({ url: resolvedUrl, height: h, bandwidth: bw });
  }

  // Single-rendition / native HLS fallback when hls.levels is empty or single level had no URL
  if (extracted.length === 0 && fallbackHeight) {
    extracted.push({
      url: unwrapRelayedPlaylistUrl(playlistUrl),
      height: fallbackHeight,
      bandwidth: 0,
    });
  }

  if (extracted.length === 0) {
    if (typeof input.duration === "number" && Number.isFinite(input.duration) && input.duration > 1) {
      setCachedPlaylistDuration(playlistUrl, input.duration, input.now);
    }
    return getCachedMasterManifest(playlistUrl, input.now);
  }

  return setCachedMasterManifest(playlistUrl, extracted, {
    duration: input.duration,
    now: input.now,
  });
}

export function clearMasterManifestCache(): void {
  masterManifestCache.clear();
}
