// ─────────────────────────────────────────────────────────────
//  Custom Photo Wallpaper Storage (IndexedDB + localStorage fallback)
//
//  Lets users pick any photo on their phone (Android WebView) or
//  desktop browser and use it as the live main-page wallpaper behind
//  Zenkai's Liquid Glass surfaces. Images are automatically resized
//  to <= 1920px and JPEG-compressed so decoding stays instant and
//  scrolling remains 60fps.
// ─────────────────────────────────────────────────────────────

export const MAX_WALLPAPER_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB input guard
export const MAX_WALLPAPER_EDGE_PX = 1920;

const DB_NAME = "zenkai-custom-wallpaper-v1";
const STORE_NAME = "wallpapers";
const RECORD_KEY = "main-wallpaper";
const LS_FALLBACK_KEY = "zenkai.customWallpaperDataUrl";

const ALLOWED_IMAGE_MIME_RE = /^image\/(jpeg|jpg|png|webp|gif|avif|bmp|heic|heif)$/i;

export function isSupportedWallpaperMime(mime: string | null | undefined, filename = ""): boolean {
  if (mime && ALLOWED_IMAGE_MIME_RE.test(mime.trim())) return true;
  if (!mime && /\.(jpe?g|png|webp|gif|avif|bmp|heic|heif)$/i.test(filename.trim())) return true;
  return false;
}

export function computeWallpaperDimensions(
  srcWidth: number,
  srcHeight: number,
  maxEdge = MAX_WALLPAPER_EDGE_PX
): { width: number; height: number } {
  const w = Math.max(1, Math.round(srcWidth));
  const h = Math.max(1, Math.round(srcHeight));
  const limit = Math.max(320, Math.round(maxEdge));
  const longest = Math.max(w, h);
  if (longest <= limit) return { width: w, height: h };
  const scale = limit / longest;
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
  };
}

export function sanitizeWallpaperLabel(raw: string | null | undefined): string {
  const cleaned = (raw ?? "")
    .trim()
    .replace(/^.*[/\\]/, "")
    .replace(/\.[a-z0-9]{2,5}$/i, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 48);
  return cleaned || "Custom photo";
}

type Listener = (url: string | null) => void;
const listeners = new Set<Listener>();
let currentUrl: string | null = null;
let currentIsObjectUrl = false;
let loadPromise: Promise<string | null> | null = null;

function notify(nextUrl: string | null, isObjectUrl: boolean) {
  if (currentIsObjectUrl && currentUrl && currentUrl !== nextUrl) {
    try {
      URL.revokeObjectURL(currentUrl);
    } catch {
      // ignore revoke errors
    }
  }
  currentUrl = nextUrl;
  currentIsObjectUrl = isObjectUrl;
  listeners.forEach((fn) => fn(currentUrl));
}

export function getCachedCustomWallpaperUrl(): string | null {
  return currentUrl;
}

export function subscribeCustomWallpaper(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function openWallpaperDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbGetBlob(): Promise<Blob | null> {
  const db = await openWallpaperDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(RECORD_KEY);
      req.onsuccess = () => {
        const val = req.result;
        resolve(val instanceof Blob ? val : null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbPutBlob(blob: Blob): Promise<boolean> {
  const db = await openWallpaperDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(blob, RECORD_KEY);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

async function idbDeleteBlob(): Promise<void> {
  const db = await openWallpaperDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(RECORD_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

function readLocalFallback(): string | null {
  try {
    const val = window.localStorage.getItem(LS_FALLBACK_KEY);
    return val && val.startsWith("data:image/") ? val : null;
  } catch {
    return null;
  }
}

function writeLocalFallback(dataUrl: string | null): void {
  try {
    if (!dataUrl) {
      window.localStorage.removeItem(LS_FALLBACK_KEY);
    } else if (dataUrl.length <= 2_800_000) {
      window.localStorage.setItem(LS_FALLBACK_KEY, dataUrl);
    }
  } catch {
    // Quota or private browsing — IndexedDB holds the primary copy
  }
}

export async function loadCustomWallpaper(): Promise<string | null> {
  if (currentUrl) return currentUrl;
  if (loadPromise) return loadPromise;

  loadPromise = (async () => {
    try {
      const blob = await idbGetBlob();
      if (blob && blob.size > 0) {
        const url = URL.createObjectURL(blob);
        notify(url, true);
        return url;
      }
      const fallback = readLocalFallback();
      if (fallback) {
        notify(fallback, false);
        return fallback;
      }
      notify(null, false);
      return null;
    } finally {
      loadPromise = null;
    }
  })();

  return loadPromise;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(new Error("Could not read image data."));
    reader.readAsDataURL(blob);
  });
}

async function optimizeWallpaperFile(file: File): Promise<Blob> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.decoding = "async";
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Couldn't decode that photo. Try a PNG, JPEG, or WebP image."));
      el.src = objectUrl;
    });
    const { width, height } = computeWallpaperDimensions(
      img.naturalWidth || 1280,
      img.naturalHeight || 720,
      MAX_WALLPAPER_EDGE_PX
    );
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return file;
    ctx.drawImage(img, 0, 0, width, height);
    const encoded = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((b) => resolve(b), "image/jpeg", 0.86);
    });
    return encoded && encoded.size > 0 ? encoded : file;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function saveCustomWallpaperFile(file: File): Promise<{ url: string; label: string }> {
  if (!isSupportedWallpaperMime(file.type, file.name)) {
    throw new Error("Please choose a PNG, JPEG, WebP, or GIF photo.");
  }
  if (file.size <= 0) {
    throw new Error("That file appears to be empty.");
  }
  if (file.size > MAX_WALLPAPER_UPLOAD_BYTES) {
    throw new Error("Photo is too large (max 25 MB).");
  }

  const optimized = await optimizeWallpaperFile(file);
  const storedInIdb = await idbPutBlob(optimized);
  let url: string;
  if (storedInIdb) {
    writeLocalFallback(null);
    url = URL.createObjectURL(optimized);
    notify(url, true);
  } else {
    const dataUrl = await blobToDataUrl(optimized);
    if (!dataUrl.startsWith("data:image/")) {
      throw new Error("Could not save photo on this device.");
    }
    writeLocalFallback(dataUrl);
    url = dataUrl;
    notify(url, false);
  }
  return { url, label: sanitizeWallpaperLabel(file.name) };
}

export async function clearCustomWallpaper(): Promise<void> {
  await idbDeleteBlob();
  writeLocalFallback(null);
  notify(null, false);
}
