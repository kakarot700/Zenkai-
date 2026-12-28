// ─────────────────────────────────────────────────────────────
//  Native Android Downloads Bridge (ZenkaiDownloader)
//
//  Phase 3:
//   - `startNativeEpisodeDownload(...)` / `pauseNativeDownload(...)` /
//     `resumeNativeDownload(...)` / `cancelNativeDownload(...)` /
//     `getNativeDownloadStatus(...)` / `listNativeDownloads(...)` /
//     `subscribeNativeDownloadEvents(...)`:
//     100% native OkHttp + ForegroundService (`dataSync`) + WorkManager +
//     on-disk remuxing directly into Android Downloads with zero Base64
//     bridge overhead, no 512 MB cap, and WebView-detached persistence.
//   - `downloadUrlNative(...)`: enqueues HTTPS URLs in Android DownloadManager.
//   - `saveBlobNative(...)`: kept for small non-episode assets (subtitles,
//     screenshots, settings exports).
// ─────────────────────────────────────────────────────────────

import { DEFAULT_PRODUCTION_API_ORIGIN, resolveApiBase } from "./apiOrigin.js";
import { normalizeListenerRegistration } from "./capacitorListener.js";
import { isCapacitorAndroid, type RuntimeWindowLike } from "./pwa.js";

export type NativeDownloadStage =
  | "resolving"
  | "preparing"
  | "downloading"
  | "paused"
  | "saving"
  | "completed"
  | "failed"
  | "cancelled";

export interface NativeBackupSource {
  sourceId: string;
  label: string;
  playlist: string;
}

export interface NativeEpisodeDownloadRequest {
  jobId?: string;
  title: string;
  ep: number;
  lang: "sub" | "dub";
  routePath?: string | null;
  filename: string;
  mimeType?: string;
  url?: string | null;
  mediaUrl?: string | null;
  playlistUrl?: string | null;
  sourceId?: string | null;
  quality?: number | null;
  maxHeight?: number;
  clipStartSec?: number | null;
  clipEndSec?: number | null;
  subtitleUrl?: string | null;
  speedMode?: "turbo" | "balanced" | "saver";
  apiBaseUrl?: string | null;
  malId?: number | null;
  aniListId?: number | null;
  headers?: Record<string, string>;
  backups?: NativeBackupSource[];
}

export interface NativeDownloadSnapshot {
  jobId: string;
  title: string;
  ep: number;
  lang: "sub" | "dub";
  routePath?: string | null;
  filename: string;
  stage: NativeDownloadStage;
  pauseReason?: string | null;
  percent: number;
  done?: number;
  total?: number;
  bytes?: number;
  totalBytes?: number;
  speed?: number | null;
  eta?: number | null;
  quality?: number | null;
  uri?: string | null;
  error?: string | null;
  updatedAt?: number;
}

export interface NativeDownloadEvent extends NativeDownloadSnapshot {
  type: "progress" | "state" | "complete" | "error";
}

export interface NativeListenerHandle {
  remove: () => Promise<void> | void;
}

export interface ZenkaiDownloaderPluginShape {
  downloadUrl?: (options: {
    url: string;
    filename?: string;
    mimeType?: string;
  }) => Promise<{ status: string; downloadId?: number; filename?: string }>;
  beginFile?: (options: {
    filename: string;
    mimeType: string;
  }) => Promise<{ sessionId: string; filename: string }>;
  appendChunk?: (options: {
    sessionId: string;
    chunk: string;
  }) => Promise<{ writtenBytes?: number }>;
  finishFile?: (options: {
    sessionId: string;
  }) => Promise<{ saved: boolean; filename: string; uri?: string }>;
  abortFile?: (options: { sessionId: string }) => Promise<void>;
  startNativeDownload?: (
    options: NativeEpisodeDownloadRequest
  ) => Promise<NativeDownloadSnapshot>;
  pauseDownload?: (options: { jobId: string }) => Promise<{ ok: boolean }>;
  resumeDownload?: (options: { jobId: string }) => Promise<{ ok: boolean }>;
  cancelDownload?: (options: { jobId: string }) => Promise<{ ok: boolean }>;
  getDownloadStatus?: (options: {
    jobId: string;
  }) => Promise<{ found: boolean; job?: NativeDownloadSnapshot }>;
  listDownloads?: () => Promise<{ downloads?: NativeDownloadSnapshot[] }>;
  addListener?: (
    eventName: "downloadEvent",
    listenerFunc: (event: NativeDownloadEvent) => void
  ) => Promise<NativeListenerHandle> | NativeListenerHandle;
}

export interface DownloaderWindowLike extends RuntimeWindowLike {
  Capacitor?: RuntimeWindowLike["Capacitor"] & {
    Plugins?: {
      ZenkaiDownloader?: ZenkaiDownloaderPluginShape;
    };
  };
}

/** 2 MB raw binary chunk (~2.67 MB base64) — used only for small non-episode assets. */
export const NATIVE_DOWNLOAD_CHUNK_BYTES = 2 * 1024 * 1024;

export function getNativeDownloaderPlugin(
  win: DownloaderWindowLike | null | undefined = typeof window !== "undefined"
    ? (window as unknown as DownloaderWindowLike)
    : undefined
): ZenkaiDownloaderPluginShape | null {
  if (!win || !isCapacitorAndroid(win)) return null;
  return win.Capacitor?.Plugins?.ZenkaiDownloader ?? null;
}

export function isNativeDownloaderAvailable(
  win: DownloaderWindowLike | null | undefined = typeof window !== "undefined"
    ? (window as unknown as DownloaderWindowLike)
    : undefined
): boolean {
  const plugin = getNativeDownloaderPlugin(win);
  return Boolean(
    plugin &&
      typeof plugin.beginFile === "function" &&
      typeof plugin.appendChunk === "function" &&
      typeof plugin.finishFile === "function"
  );
}

/**
 * True when the Phase 3 100% native Android episode download engine
 * (`startNativeDownload` + lifecycle controls) is available on this device.
 */
export function isNativeEpisodeEngineAvailable(
  win: DownloaderWindowLike | null | undefined = typeof window !== "undefined"
    ? (window as unknown as DownloaderWindowLike)
    : undefined
): boolean {
  const plugin = getNativeDownloaderPlugin(win);
  return Boolean(
    plugin &&
      typeof plugin.startNativeDownload === "function" &&
      typeof plugin.pauseDownload === "function" &&
      typeof plugin.resumeDownload === "function" &&
      typeof plugin.cancelDownload === "function"
  );
}

export function sanitizeDownloadFilename(raw: string, fallback = "zenkai-download.bin"): string {
  const leaf = raw.replace(/^.*[/\\]/, "");
  const cleaned = leaf
    .replace(/\.\.+/g, ".")
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[. ]+|[. ]+$/g, "")
    .slice(0, 140);
  return cleaned || fallback;
}

export function isValidNativeDownloadUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host === "127.0.0.1" ||
      host.startsWith("127.") ||
      host === "::1" ||
      host === "[::1]" ||
      host === "0.0.0.0" ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      host.startsWith("169.254.") ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    ) {
      return false;
    }
    return host.includes(".");
  } catch {
    return false;
  }
}

export function uint8ToBase64(bytes: Uint8Array): string {
  const BufferCtor = (globalThis as unknown as { Buffer?: typeof Buffer }).Buffer;
  if (typeof BufferCtor?.from === "function") {
    return BufferCtor.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export interface NativeSaveResult {
  saved: boolean;
  filename: string;
  uri?: string;
}

export function toNativeError(error: unknown, fallback: string): Error {
  if (error instanceof Error) {
    return error.message.trim() ? error : new Error(fallback);
  }
  if (typeof error === "string" && error.trim()) {
    return new Error(error.trim());
  }
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof (error as { message?: unknown }).message === "string" &&
    (error as { message: string }).message.trim()
  ) {
    return new Error((error as { message: string }).message.trim());
  }
  return new Error(fallback);
}

export interface BuildNativePayloadInput {
  jobId?: string;
  title: string;
  ep: number;
  lang: "sub" | "dub";
  routePath?: string | null;
  filename: string;
  mediaUrl?: string | null;
  playlistUrl?: string | null;
  sourceId?: string | null;
  quality?: number | null;
  maxHeight?: number;
  range?: { start: number; end: number } | null;
  subtitleUrl?: string | null;
  speedMode?: "turbo" | "balanced" | "saver";
  ids?: { malId: number | null; aniListId: number | null };
  backups?: Array<{ sourceId: string; label?: string; playlist: string }>;
  apiBaseUrl?: string | null;
  win?: DownloaderWindowLike | null;
}

/**
 * Validates and serializes episode download metadata, hot backups, and
 * `/api/source` race info for the native Android download engine.
 */
export function buildNativeDownloadPayload(
  input: BuildNativePayloadInput
): NativeEpisodeDownloadRequest {
  const primaryMedia = input.mediaUrl && isValidNativeDownloadUrl(input.mediaUrl) ? input.mediaUrl : null;
  const primaryPlaylist =
    input.playlistUrl && isValidNativeDownloadUrl(input.playlistUrl) ? input.playlistUrl : null;
  const primaryUrl = primaryMedia ?? primaryPlaylist;
  if (!primaryUrl) {
    throw new Error("Only public HTTPS download URLs are permitted.");
  }

  const validBackups: NativeBackupSource[] = (input.backups ?? [])
    .filter((b) => Boolean(b && b.playlist && isValidNativeDownloadUrl(b.playlist)))
    .map((b) => ({
      sourceId: b.sourceId,
      label: b.label || b.sourceId,
      playlist: b.playlist,
    }));

  const resolvedApi =
    (input.apiBaseUrl && isValidNativeDownloadUrl(input.apiBaseUrl) ? input.apiBaseUrl : null) ??
    (resolveApiBase(input.win) || DEFAULT_PRODUCTION_API_ORIGIN);

  const safeSubtitle =
    input.subtitleUrl && isValidNativeDownloadUrl(input.subtitleUrl) ? input.subtitleUrl : null;

  return {
    ...(input.jobId ? { jobId: input.jobId } : {}),
    title: input.title,
    ep: input.ep,
    lang: input.lang,
    routePath: input.routePath ?? null,
    filename: sanitizeDownloadFilename(input.filename, "zenkai-episode.mp4"),
    mimeType: "video/mp4",
    url: primaryUrl,
    mediaUrl: primaryMedia,
    playlistUrl: primaryPlaylist,
    sourceId: input.sourceId ?? null,
    quality: input.quality ?? 0,
    maxHeight: input.maxHeight ?? 1080,
    clipStartSec: input.range ? input.range.start : -1,
    clipEndSec: input.range ? input.range.end : -1,
    subtitleUrl: safeSubtitle,
    speedMode: input.speedMode ?? "balanced",
    apiBaseUrl: resolvedApi,
    malId: input.ids?.malId ?? 0,
    aniListId: input.ids?.aniListId ?? 0,
    backups: validBackups,
  };
}

export async function startNativeEpisodeDownload(
  request: NativeEpisodeDownloadRequest,
  win?: DownloaderWindowLike | null
): Promise<NativeDownloadSnapshot | null> {
  const plugin = getNativeDownloaderPlugin(win);
  if (!plugin?.startNativeDownload) return null;
  try {
    return await plugin.startNativeDownload(request);
  } catch (err) {
    throw toNativeError(err, "Could not start native Android download.");
  }
}

export async function pauseNativeDownload(
  jobId: string,
  win?: DownloaderWindowLike | null
): Promise<boolean> {
  const plugin = getNativeDownloaderPlugin(win);
  if (!plugin?.pauseDownload || !jobId) return false;
  try {
    const res = await plugin.pauseDownload({ jobId });
    return Boolean(res?.ok);
  } catch {
    return false;
  }
}

export async function resumeNativeDownload(
  jobId: string,
  win?: DownloaderWindowLike | null
): Promise<boolean> {
  const plugin = getNativeDownloaderPlugin(win);
  if (!plugin?.resumeDownload || !jobId) return false;
  try {
    const res = await plugin.resumeDownload({ jobId });
    return Boolean(res?.ok);
  } catch {
    return false;
  }
}

export async function cancelNativeDownload(
  jobId: string,
  win?: DownloaderWindowLike | null
): Promise<boolean> {
  const plugin = getNativeDownloaderPlugin(win);
  if (!plugin?.cancelDownload || !jobId) return false;
  try {
    const res = await plugin.cancelDownload({ jobId });
    return Boolean(res?.ok);
  } catch {
    return false;
  }
}

export async function getNativeDownloadStatus(
  jobId: string,
  win?: DownloaderWindowLike | null
): Promise<NativeDownloadSnapshot | null> {
  const plugin = getNativeDownloaderPlugin(win);
  if (!plugin?.getDownloadStatus || !jobId) return null;
  try {
    const res = await plugin.getDownloadStatus({ jobId });
    return res?.found && res.job ? res.job : null;
  } catch {
    return null;
  }
}

export async function listNativeDownloads(
  win?: DownloaderWindowLike | null
): Promise<NativeDownloadSnapshot[]> {
  const plugin = getNativeDownloaderPlugin(win);
  if (!plugin?.listDownloads) return [];
  try {
    const res = await plugin.listDownloads();
    return Array.isArray(res?.downloads) ? res.downloads : [];
  } catch {
    return [];
  }
}

export async function subscribeNativeDownloadEvents(
  listener: (event: NativeDownloadEvent) => void,
  win?: DownloaderWindowLike | null
): Promise<() => void> {
  const plugin = getNativeDownloaderPlugin(win);
  if (!plugin?.addListener) {
    return () => undefined;
  }
  try {
    const handle = await normalizeListenerRegistration(
      plugin.addListener("downloadEvent", listener)
    );
    return () => {
      try {
        void handle?.remove?.();
      } catch {
        /* ignore */
      }
    };
  } catch {
    return () => undefined;
  }
}

/**
 * Enqueues a remote HTTPS file (e.g. `/api/episode?...` or `/api/theme-download?...`)
 * directly into Android's system DownloadManager.
 */
export async function downloadUrlNative(
  url: string,
  options: {
    filename?: string;
    mimeType?: string;
    win?: DownloaderWindowLike | null;
  } = {}
): Promise<{ status: string; downloadId?: number; filename?: string } | null> {
  const plugin = getNativeDownloaderPlugin(options.win);
  if (!plugin?.downloadUrl) return null;
  if (!isValidNativeDownloadUrl(url)) {
    throw new Error("Only public HTTPS URLs can be downloaded.");
  }
  const filename = options.filename ? sanitizeDownloadFilename(options.filename) : undefined;
  try {
    return await plugin.downloadUrl({
      url,
      ...(filename ? { filename } : {}),
      ...(options.mimeType ? { mimeType: options.mimeType } : {}),
    });
  } catch (err) {
    throw toNativeError(err, "Could not start Android download.");
  }
}

/**
 * Streams a small in-memory Blob (VTT subtitles, PNG screenshots, JSON exports)
 * into Android's public Downloads folder. Episode downloads on Android use
 * `startNativeEpisodeDownload(...)` instead to bypass the WebView bridge.
 */
export async function saveBlobNative(
  blob: Blob,
  filename: string,
  options: {
    mimeType?: string;
    chunkBytes?: number;
    onProgress?: (percent: number) => void;
    win?: DownloaderWindowLike | null;
  } = {}
): Promise<NativeSaveResult | null> {
  const plugin = getNativeDownloaderPlugin(options.win);
  if (!plugin?.beginFile || !plugin.appendChunk || !plugin.finishFile) {
    return null;
  }

  const safeName = sanitizeDownloadFilename(filename, "zenkai-file.mp4");
  const mimeType = options.mimeType || blob.type || "application/octet-stream";
  const chunkSize = Math.max(64 * 1024, options.chunkBytes ?? NATIVE_DOWNLOAD_CHUNK_BYTES);

  let started: { sessionId: string; filename: string };
  try {
    started = await plugin.beginFile({ filename: safeName, mimeType });
  } catch (err) {
    throw toNativeError(err, "Could not save file to Android Downloads.");
  }
  const sessionId = started.sessionId;
  if (!sessionId) {
    throw new Error("Android downloader did not return a valid session.");
  }

  try {
    const total = blob.size;
    const readChunk = async (start: number, end: number): Promise<string> => {
      const buffer = await blob.slice(start, end).arrayBuffer();
      return uint8ToBase64(new Uint8Array(buffer));
    };

    let offset = 0;
    let nextEnd = Math.min(chunkSize, total);
    let pendingEncoded: Promise<string> | null =
      total > 0 ? readChunk(0, nextEnd) : null;

    while (pendingEncoded !== null) {
      const base64 = await pendingEncoded;
      const currentEnd = nextEnd;
      offset = currentEnd;

      if (offset < total) {
        nextEnd = Math.min(offset + chunkSize, total);
        pendingEncoded = readChunk(offset, nextEnd);
      } else {
        pendingEncoded = null;
      }

      await plugin.appendChunk({ sessionId, chunk: base64 });
      if (total > 0) {
        options.onProgress?.(Math.min(100, Math.round((offset / total) * 100)));
      }
    }
    const finished = await plugin.finishFile({ sessionId });
    options.onProgress?.(100);
    return {
      saved: Boolean(finished?.saved),
      filename: finished?.filename || started.filename || safeName,
      uri: finished?.uri,
    };
  } catch (err) {
    try {
      await plugin.abortFile?.({ sessionId });
    } catch {
      // ignore abort cleanup failure
    }
    throw toNativeError(err, "Could not save file to Android Downloads.");
  }
}
