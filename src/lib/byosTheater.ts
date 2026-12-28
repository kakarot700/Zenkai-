// ─────────────────────────────────────────────────────────────
//  BYOS (Bring Your Own Stream / Local File) Theater Mode
//
//  Supports:
//   - Local video files (`.mp4`, `.mkv`, `.webm`, `.m4v`, `.mov`)
//     via `URL.createObjectURL` (unblocked by Phase 1 `isPlayableMediaUrl`)
//   - External direct / HLS URLs with strict SSRF validation and
//     optional `ref=` `/api/media` relay support
//   - External / local subtitle files (`.ass`, `.ssa`, `.srt`, `.vtt`)
//     strictly bounded to <= 12 MiB (`BYOS_MAX_SUBTITLE_BYTES`)
// ─────────────────────────────────────────────────────────────

import { apiUrl } from "@/lib/apiOrigin";
import { validateExternalAdapterUrl } from "@/lib/externalAdapters";
import { classifySourceQuality, type SourceQualityClassification } from "@/lib/sourceQuality";

export const BYOS_MAX_SUBTITLE_BYTES = 12 * 1024 * 1024; // 12 MiB

const VIDEO_EXTENSIONS = new Set([".mp4", ".mkv", ".webm", ".m4v", ".mov", ".m3u8"]);
const SUBTITLE_EXTENSIONS = new Set([".ass", ".ssa", ".srt", ".vtt"]);

export type ByosSubtitleFormat = "ass" | "srt" | "vtt";

export interface ByosValidationResult<T> {
  ok: boolean;
  value?: T;
  error?: string;
}

export interface ByosVideoSelection {
  kind: "local-file" | "external-url";
  url: string;
  label: string;
  filename?: string;
  isObjectUrl: boolean;
  useRelay: boolean;
  referer?: string | null;
  quality: SourceQualityClassification;
}

export interface ByosSubtitleSelection {
  format: ByosSubtitleFormat;
  filename: string;
  sizeBytes: number;
  url: string;
  isObjectUrl: boolean;
}

function getFileExtension(name: string): string {
  const clean = (name || "").trim().toLowerCase().split(/[?#]/)[0];
  const dot = clean.lastIndexOf(".");
  return dot >= 0 ? clean.slice(dot) : "";
}

/**
 * Validates a local video file for BYOS Theater playback.
 */
export function validateByosVideoFile(
  file: Pick<File, "name" | "size" | "type">
): ByosValidationResult<{ filename: string; extension: string; quality: SourceQualityClassification }> {
  if (!file || !file.name) {
    return { ok: false, error: "Please select a video file." };
  }
  if (file.size <= 0) {
    return { ok: false, error: "Selected video file is empty." };
  }
  const ext = getFileExtension(file.name);
  const mime = (file.type || "").toLowerCase();
  const isVideoMime = mime.startsWith("video/") || mime === "application/x-mpegurl" || mime === "application/vnd.apple.mpegurl";
  if (!VIDEO_EXTENSIONS.has(ext) && !isVideoMime) {
    return {
      ok: false,
      error: "Unsupported video format. Use .mp4, .mkv, .webm, .m4v, .mov, or .m3u8.",
    };
  }
  return {
    ok: true,
    value: {
      filename: file.name,
      extension: ext || ".mp4",
      quality: classifySourceQuality({ filename: file.name }),
    },
  };
}

/**
 * Validates a local subtitle file (`.ass`, `.ssa`, `.srt`, `.vtt`) up to 12 MiB.
 */
export function validateByosSubtitleFile(
  file: Pick<File, "name" | "size" | "type">
): ByosValidationResult<{ filename: string; format: ByosSubtitleFormat; sizeBytes: number }> {
  if (!file || !file.name) {
    return { ok: false, error: "Please select a subtitle file." };
  }
  if (file.size <= 0) {
    return { ok: false, error: "Subtitle file is empty." };
  }
  if (file.size > BYOS_MAX_SUBTITLE_BYTES) {
    const mb = (file.size / (1024 * 1024)).toFixed(1);
    return {
      ok: false,
      error: `Subtitle file is too large (${mb} MB). Maximum supported size is 12 MB.`,
    };
  }
  const ext = getFileExtension(file.name);
  if (!SUBTITLE_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      error: "Unsupported subtitle format. Use .ass, .ssa, .srt, or .vtt.",
    };
  }
  const format: ByosSubtitleFormat = ext === ".ass" || ext === ".ssa" ? "ass" : ext === ".srt" ? "srt" : "vtt";
  return {
    ok: true,
    value: {
      filename: file.name,
      format,
      sizeBytes: file.size,
    },
  };
}

/**
 * Builds an SSRF-validated `/api/media` relay URL with optional `ref=` header forwarding.
 */
export function buildByosRelayedUrl(streamUrl: string, referer?: string | null): string | null {
  const urlCheck = validateExternalAdapterUrl(streamUrl);
  if (!urlCheck.ok || !urlCheck.url) return null;

  const params = new URLSearchParams({ u: urlCheck.url });
  if (referer && referer.trim()) {
    const refCheck = validateExternalAdapterUrl(referer.trim());
    if (!refCheck.ok || !refCheck.url) return null;
    params.set("ref", refCheck.url);
  }
  return apiUrl(`/api/media?${params.toString()}`);
}

/**
 * Validates an external direct/HLS stream URL (and optional `ref=` referer) for BYOS Theater.
 */
export function validateByosStreamUrl(
  rawUrl: string,
  options?: { referer?: string | null; useRelay?: boolean; label?: string }
): ByosValidationResult<ByosVideoSelection> {
  const urlCheck = validateExternalAdapterUrl(rawUrl);
  if (!urlCheck.ok || !urlCheck.url) {
    return { ok: false, error: urlCheck.reason || "Invalid or unsafe stream URL." };
  }

  let validatedRef: string | null = null;
  if (options?.referer && options.referer.trim()) {
    const refCheck = validateExternalAdapterUrl(options.referer.trim());
    if (!refCheck.ok || !refCheck.url) {
      return { ok: false, error: `Invalid Referer URL: ${refCheck.reason || "blocked"}` };
    }
    validatedRef = refCheck.url;
  }

  const useRelay = Boolean(options?.useRelay);
  const playbackUrl = useRelay
    ? buildByosRelayedUrl(urlCheck.url, validatedRef) ?? urlCheck.url
    : urlCheck.url;

  const quality = classifySourceQuality({
    url: urlCheck.url,
    label: options?.label,
  });

  let hostLabel = "External Stream";
  try {
    hostLabel = new URL(urlCheck.url).hostname;
  } catch {
    /* ignore */
  }

  return {
    ok: true,
    value: {
      kind: "external-url",
      url: playbackUrl,
      label: options?.label?.trim() || `BYOS · ${hostLabel}`,
      isObjectUrl: false,
      useRelay,
      referer: validatedRef,
      quality,
    },
  };
}

/**
 * Creates a BYOS local video selection backed by `URL.createObjectURL`.
 */
export function createByosLocalVideoSelection(file: File): ByosValidationResult<ByosVideoSelection> {
  const check = validateByosVideoFile(file);
  if (!check.ok || !check.value) {
    return { ok: false, error: check.error };
  }
  const objectUrl = URL.createObjectURL(file);
  return {
    ok: true,
    value: {
      kind: "local-file",
      url: objectUrl,
      label: `Local · ${check.value.filename}`,
      filename: check.value.filename,
      isObjectUrl: true,
      useRelay: false,
      quality: check.value.quality,
    },
  };
}

/**
 * Creates a BYOS local subtitle selection backed by `URL.createObjectURL`.
 */
export function createByosLocalSubtitleSelection(
  file: File
): ByosValidationResult<ByosSubtitleSelection> {
  const check = validateByosSubtitleFile(file);
  if (!check.ok || !check.value) {
    return { ok: false, error: check.error };
  }
  const objectUrl = URL.createObjectURL(file);
  return {
    ok: true,
    value: {
      format: check.value.format,
      filename: check.value.filename,
      sizeBytes: check.value.sizeBytes,
      url: objectUrl,
      isObjectUrl: true,
    },
  };
}
