// ─────────────────────────────────────────────────────────────
//  Native Android Downloads Bridge (ZenkaiDownloader)
//
//  Android's WebView silently ignores `blob:` and `data:` links in
//  `<a download>`, so assembled MP4 episodes, VTT subtitles, M4A themes,
//  screenshots, and settings exports never reach the phone's Downloads folder.
//
//  This bridge talks to `ZenkaiDownloaderPlugin.java`:
//   - `downloadUrlNative(...)`: enqueues HTTPS URLs in Android DownloadManager
//   - `saveBlobNative(...)`: streams in-memory Blobs in 512 KB base64 chunks
//     directly into Android's public Downloads folder (MediaStore on API 29+)
//     with minimal memory overhead and automatic cleanup on failure.
// ─────────────────────────────────────────────────────────────

import { isCapacitorAndroid, type RuntimeWindowLike } from "./pwa.js";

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
}

export interface DownloaderWindowLike extends RuntimeWindowLike {
  Capacitor?: RuntimeWindowLike["Capacitor"] & {
    Plugins?: {
      ZenkaiDownloader?: ZenkaiDownloaderPluginShape;
    };
  };
}

/** 2 MB raw binary chunk (~2.67 MB base64) — 4x fewer Capacitor bridge round trips. */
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
    if (!host || host === "localhost" || host === "127.0.0.1" || host === "::1") return false;
    return true;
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
  return plugin.downloadUrl({
    url,
    ...(filename ? { filename } : {}),
    ...(options.mimeType ? { mimeType: options.mimeType } : {}),
  });
}

/**
 * Streams an in-memory Blob (MP4, VTT, M4A, PNG, JSON) directly into Android's
 * public Downloads folder in bounded chunks so large episodes never exceed
 * WebView bridge limits.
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

  const started = await plugin.beginFile({ filename: safeName, mimeType });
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

      // Start reading & base64-encoding chunk N+1 immediately while Android
      // writes chunk N to flash storage in parallel.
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
    throw err;
  }
}
