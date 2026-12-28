// ─────────────────────────────────────────────────────────────
//  Saving media to the device.
//
//  Two different things are called "download" on streaming sites,
//  and they behave nothing alike:
//
//  1. A URL the browser may READ (same-origin, or a host that sends
//     CORS headers). fetch() → Blob → object URL → real file on disk.
//  2. An HTML player page on someone else's origin — every entry in
//     server/stream.ts is this. `fetch` cannot read it, and an <a
//     download> pointing at a cross-origin URL is ignored by browser
//     download managers: the click simply navigates. That navigation
//     is why a "download" link can land the viewer on a watch page.
//
//  So the UI asks canSaveDirectly() first and offers a plain host
//  link when the answer is no, instead of pretending to save.
// ─────────────────────────────────────────────────────────────

import {
  isNativeDownloaderAvailable,
  saveBlobNative,
  toNativeError,
} from "./androidDownloader.js";

/** Hosts that serve media as a file with permissive CORS. */
const OPEN_FILE_HOSTS = new Set([
  "raw.githubusercontent.com",
  "objects.githubusercontent.com",
  "cdn.jsdelivr.net",
]);

const MEDIA_EXT = /\.(mp4|m4v|webm|mkv|mov|m4a|mp3|ogg|opus|vtt|srt)$/i;

/** True when this URL can be fetched and written to disk as a file.
 *  Conservative on purpose: a media extension does not imply CORS. */
export function canSaveDirectly(url: string | null | undefined): boolean {
  if (!url) return false;
  let parsed: URL;
  try {
    parsed = new URL(url, typeof location === "undefined" ? "https://local.invalid" : location.href);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  const sameOrigin =
    typeof location !== "undefined" && parsed.origin === location.origin;
  if (sameOrigin) return true;
  return OPEN_FILE_HOSTS.has(parsed.hostname.replace(/^www\./, ""));
}

/** `megaplay.buzz` — the name a viewer recognises in a link list. */
export function hostLabel(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/** The file extension to save under, defaulting to .mp4. */
function extensionFor(url: string | null | undefined, fallback = "mp4"): string {
  if (!url) return fallback;
  try {
    const match = new URL(url).pathname.match(MEDIA_EXT);
    return match ? match[1].toLowerCase() : fallback;
  } catch {
    return fallback;
  }
}

/**
 * The name before the extension: `Zenkai - <Title> - E03 (SUB)`.
 * Reserved characters removed, runs of whitespace collapsed, no trailing
 * dots/spaces (Windows rejects those), and bounded length.
 */
export function fileStem(
  title: string,
  options: { ep?: number | string | null; lang?: string | null } = {}
): string {
  const { ep, lang } = options;
  const cleaned =
    title
      .normalize("NFKC")
      .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[. ]+$/, "")
      .slice(0, 77)
      .replace(/[. ]+$/, "") || "Episode";

  const number = ep === null || ep === undefined || ep === "" ? "" : String(ep);
  const episode = number ? ` - E${number.padStart(2, "0")}` : "";
  const audio = lang ? ` (${String(lang).toUpperCase()})` : "";
  return `Zenkai - ${cleaned}${episode}${audio}`;
}

/** The full filename, extension included. */
export function downloadName(
  title: string,
  options: {
    ep?: number | string | null;
    lang?: string | null;
    url?: string | null;
    ext?: string;
  } = {}
): string {
  return `${fileStem(title, options)}.${options.ext ?? extensionFor(options.url)}`;
}

/** Nothing the contact sheet can do for a link it may not read. */
export const CROSS_ORIGIN_MESSAGE =
  "This host streams inside its own page, so the file can't be saved from here.";

export type SaveStage = "starting" | "saving" | "done";

/**
 * Fetch `url` with progress and hand it to the browser's download
 * manager as a file. Throws when the host refuses a cross-origin
 * read, so callers can fall back to opening the page.
 */
export async function saveUrl(
  url: string,
  filename: string,
  onProgress?: (percent: number | null, stage: SaveStage) => void
): Promise<void> {
  if (!canSaveDirectly(url)) throw new Error(CROSS_ORIGIN_MESSAGE);
  onProgress?.(null, "starting");

  const response = await fetch(url, { credentials: "omit" });
  if (!response.ok) throw new Error("The host refused the download.");
  const total = Number(response.headers.get("content-length")) || 0;
  const type = response.headers.get("content-type") ?? "application/octet-stream";

  const chunks: BlobPart[] = [];
  if (response.body && total > 0) {
    const reader = response.body.getReader();
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        received += value.byteLength;
        onProgress?.(Math.min(100, Math.round((received / total) * 100)), "saving");
      }
    }
  } else {
    // No readable stream or unknown size: a single blob, no progress.
    const blob = await response.blob();
    onProgress?.(100, "saving");
    await saveBlobAsync(blob, filename);
    onProgress?.(100, "done");
    return;
  }

  const blob = new Blob(chunks, { type });
  await saveBlobAsync(blob, filename);
  onProgress?.(100, "done");
}

/** Hand a finished blob to the browser's download manager (or Android Downloads in the APK). */
export function saveBlob(
  blob: Blob,
  filename: string,
  onError?: (error: Error) => void
) {
  if (isNativeDownloaderAvailable()) {
    void saveBlobNative(blob, filename).catch((error: unknown) => {
      const normalized = toNativeError(error, "Could not save file to Android Downloads.");
      if (onError) {
        onError(normalized);
      } else {
        console.error("[Zenkai] Native download failed:", normalized.message);
      }
    });
    return "";
  }
  const href = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = filename;
  anchor.rel = "noopener";
  // Not `display: none`: some mobile engines ignore a click on an element
  // that was never laid out. Park it off-screen instead.
  anchor.style.position = "fixed";
  anchor.style.top = "-1000px";
  anchor.style.opacity = "0";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // The download manager keeps reading the blob after the click.
  window.setTimeout(() => URL.revokeObjectURL(href), 120_000);
  return href;
}

export interface SaveOutcome {
  via: "share" | "download" | "native";
}

/**
 * Awaitable file saver: writes directly to Android's Downloads folder inside
 * the native APK (so callers get real errors and completion feedback), and
 * uses the browser's download manager on web.
 */
export async function saveBlobAsync(
  blob: Blob,
  filename: string,
  onProgress?: (percent: number) => void
): Promise<SaveOutcome> {
  if (isNativeDownloaderAvailable()) {
    const res = await saveBlobNative(blob, filename, { onProgress });
    if (res?.saved) {
      return { via: "native" };
    }
    throw new Error("Could not save file to Android Downloads.");
  }
  saveBlob(blob, filename);
  return { via: "download" };
}

type SharableNavigator = Navigator & {
  canShare?: (data?: { files?: File[] }) => boolean;
  share?: (data: { files?: File[]; title?: string; text?: string }) => Promise<void>;
};

/**
 * Save a finished file **from a tap**.
 *
 * An automatic click after a long download has no user activation left, so
 * mobile engines and in-app browsers quietly drop it — the progress finishes
 * and nothing appears. Called from a press instead, the share sheet ("Save to
 * Files" / "Download") is tried first, then native Android Downloads or the
 * browser download manager.
 */
export async function saveWithGesture(blob: Blob, filename: string): Promise<SaveOutcome> {
  const nav = navigator as SharableNavigator;
  const file = typeof File === "function" ? new File([blob], filename, { type: blob.type }) : null;
  if (file && nav.share && nav.canShare?.({ files: [file] })) {
    try {
      await nav.share({ files: [file], title: filename });
      return { via: "share" };
    } catch (error) {
      // A cancelled share sheet is a decision, not a failure.
      if (error instanceof DOMException && error.name === "AbortError") throw error;
      /* otherwise fall through to native Downloads or the browser manager */
    }
  }
  return saveBlobAsync(blob, filename);
}

/** Keep a blob reachable as a real link (long-press → "Save link" works). */
export function objectUrl(blob: Blob): string {
  return URL.createObjectURL(blob);
}
