// ─────────────────────────────────────────────────────────────
//  Custom Photo Wallpaper Gallery Storage (up to 5 photos)
//
//  Lets users save up to 5 photos from their phone (Android WebView)
//  or desktop browser and switch between them instantly as the live
//  main-page wallpaper behind Zenkai's Liquid Glass surfaces.
//  Images are automatically resized to <= 1920px and JPEG-compressed
//  so decoding stays instant and scrolling remains 60fps.
// ─────────────────────────────────────────────────────────────

export const MAX_CUSTOM_WALLPAPERS = 5;
export const MAX_WALLPAPER_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB input guard
export const MAX_WALLPAPER_EDGE_PX = 1920;

const DB_NAME = "zenkai-custom-wallpaper-v2";
const STORE_NAME = "wallpapers";
const LEGACY_DB_NAME = "zenkai-custom-wallpaper-v1";
const LEGACY_RECORD_KEY = "main-wallpaper";
const LS_GALLERY_KEY = "zenkai.customWallpapers.v2";
const LS_LEGACY_KEY = "zenkai.customWallpaperDataUrl";

const ALLOWED_IMAGE_MIME_RE = /^image\/(jpeg|jpg|png|webp|gif|avif|bmp|heic|heif)$/i;

export interface CustomWallpaperItem {
  id: string;
  label: string;
  url: string;
  createdAt: number;
  isObjectUrl: boolean;
}

interface StoredWallpaperRecord {
  id: string;
  label: string;
  blob: Blob;
  createdAt: number;
}

interface FallbackWallpaperRecord {
  id: string;
  label: string;
  dataUrl: string;
  createdAt: number;
}

export function isSupportedWallpaperMime(
  mime: string | null | undefined,
  filename = ""
): boolean {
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

export function canAddCustomWallpaper(currentCount: number, max = MAX_CUSTOM_WALLPAPERS): boolean {
  return Number.isFinite(currentCount) && currentCount >= 0 && currentCount < max;
}

export function remainingWallpaperSlots(currentCount: number, max = MAX_CUSTOM_WALLPAPERS): number {
  if (!Number.isFinite(currentCount) || currentCount <= 0) return max;
  return Math.max(0, max - Math.floor(currentCount));
}

export function resolveActiveWallpaper<T extends { id: string }>(
  items: readonly T[],
  activeId: string | null | undefined
): T | null {
  if (!items.length) return null;
  if (activeId) {
    const exact = items.find((item) => item.id === activeId);
    if (exact) return exact;
  }
  return items[0] ?? null;
}

type GalleryListener = (items: CustomWallpaperItem[]) => void;
type UrlListener = (url: string | null) => void;

const galleryListeners = new Set<GalleryListener>();
const urlListeners = new Set<UrlListener>();
let currentItems: CustomWallpaperItem[] = [];
let hasLoadedOnce = false;
let loadPromise: Promise<CustomWallpaperItem[]> | null = null;

function revokeObjectUrls(items: readonly CustomWallpaperItem[], keepUrls: Set<string>) {
  for (const item of items) {
    if (item.isObjectUrl && item.url && !keepUrls.has(item.url)) {
      try {
        URL.revokeObjectURL(item.url);
      } catch {
        // ignore revoke errors
      }
    }
  }
}

function notifyAll(nextItems: CustomWallpaperItem[]) {
  const keepUrls = new Set(nextItems.map((item) => item.url));
  revokeObjectUrls(currentItems, keepUrls);
  currentItems = nextItems;
  hasLoadedOnce = true;
  galleryListeners.forEach((fn) => fn(currentItems));
  const primaryUrl = currentItems[0]?.url ?? null;
  urlListeners.forEach((fn) => fn(primaryUrl));
}

export function getCachedCustomWallpapers(): CustomWallpaperItem[] {
  return currentItems;
}

export function getCachedCustomWallpaperUrl(activeId?: string | null): string | null {
  return resolveActiveWallpaper(currentItems, activeId)?.url ?? null;
}

export function subscribeCustomWallpapers(listener: GalleryListener): () => void {
  galleryListeners.add(listener);
  return () => {
    galleryListeners.delete(listener);
  };
}

export function subscribeCustomWallpaper(listener: UrlListener): () => void {
  urlListeners.add(listener);
  return () => {
    urlListeners.delete(listener);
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
          db.createObjectStore(STORE_NAME, { keyPath: "id" });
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

async function readLegacyIdbBlob(): Promise<Blob | null> {
  if (typeof indexedDB === "undefined") return null;
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(LEGACY_DB_NAME, 1);
      req.onupgradeneeded = () => {
        // Brand-new DB, nothing legacy to migrate
      };
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.close();
          resolve(null);
          return;
        }
        try {
          const tx = db.transaction(STORE_NAME, "readonly");
          const getReq = tx.objectStore(STORE_NAME).get(LEGACY_RECORD_KEY);
          getReq.onsuccess = () => {
            const val = getReq.result;
            db.close();
            resolve(val instanceof Blob && val.size > 0 ? val : null);
          };
          getReq.onerror = () => {
            db.close();
            resolve(null);
          };
        } catch {
          db.close();
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function clearLegacyIdb(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  try {
    indexedDB.deleteDatabase(LEGACY_DB_NAME);
  } catch {
    // ignore
  }
}

async function idbGetAll(): Promise<StoredWallpaperRecord[] | null> {
  const db = await openWallpaperDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const raw = Array.isArray(req.result) ? req.result : [];
        const valid = raw
          .filter(
            (r): r is StoredWallpaperRecord =>
              Boolean(
                r &&
                  typeof r.id === "string" &&
                  typeof r.label === "string" &&
                  r.blob instanceof Blob &&
                  r.blob.size > 0
              )
          )
          .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
          .slice(0, MAX_CUSTOM_WALLPAPERS);
        resolve(valid);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbPutRecord(record: StoredWallpaperRecord): Promise<boolean> {
  const db = await openWallpaperDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

async function idbDeleteRecord(id: string): Promise<void> {
  const db = await openWallpaperDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function idbClearAll(): Promise<void> {
  const db = await openWallpaperDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

function readLocalFallbackList(): FallbackWallpaperRecord[] {
  try {
    const raw = window.localStorage.getItem(LS_GALLERY_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed
          .filter(
            (r): r is FallbackWallpaperRecord =>
              Boolean(
                r &&
                  typeof r.id === "string" &&
                  typeof r.label === "string" &&
                  typeof r.dataUrl === "string" &&
                  r.dataUrl.startsWith("data:image/")
              )
          )
          .slice(0, MAX_CUSTOM_WALLPAPERS);
      }
    }
    const legacy = window.localStorage.getItem(LS_LEGACY_KEY);
    if (legacy && legacy.startsWith("data:image/")) {
      return [
        {
          id: "legacy-1",
          label: "Custom photo",
          dataUrl: legacy,
          createdAt: Date.now(),
        },
      ];
    }
    return [];
  } catch {
    return [];
  }
}

function writeLocalFallbackList(records: FallbackWallpaperRecord[]): void {
  try {
    window.localStorage.removeItem(LS_LEGACY_KEY);
    if (!records.length) {
      window.localStorage.removeItem(LS_GALLERY_KEY);
      return;
    }
    const serialized = JSON.stringify(records.slice(0, MAX_CUSTOM_WALLPAPERS));
    if (serialized.length <= 3_800_000) {
      window.localStorage.setItem(LS_GALLERY_KEY, serialized);
    }
  } catch {
    // Quota or private browsing — IndexedDB holds the primary gallery
  }
}

function makeWallpaperId(): string {
  return `wp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export async function loadCustomWallpapers(): Promise<CustomWallpaperItem[]> {
  if (hasLoadedOnce) return currentItems;
  if (loadPromise) return loadPromise;

  loadPromise = (async () => {
    try {
      const idbRecords = await idbGetAll();
      if (idbRecords && idbRecords.length > 0) {
        const items: CustomWallpaperItem[] = idbRecords.map((rec) => ({
          id: rec.id,
          label: rec.label,
          url: URL.createObjectURL(rec.blob),
          createdAt: rec.createdAt,
          isObjectUrl: true,
        }));
        notifyAll(items);
        return items;
      }

      // Migrate single v1 IndexedDB photo seamlessly if present
      const legacyBlob = await readLegacyIdbBlob();
      if (legacyBlob) {
        const migrated: StoredWallpaperRecord = {
          id: "migrated-1",
          label: "Custom photo",
          blob: legacyBlob,
          createdAt: Date.now(),
        };
        const saved = await idbPutRecord(migrated);
        if (saved) {
          void clearLegacyIdb();
          const item: CustomWallpaperItem = {
            id: migrated.id,
            label: migrated.label,
            url: URL.createObjectURL(migrated.blob),
            createdAt: migrated.createdAt,
            isObjectUrl: true,
          };
          notifyAll([item]);
          return [item];
        }
      }

      const fallback = readLocalFallbackList();
      if (fallback.length > 0) {
        const items: CustomWallpaperItem[] = fallback.map((rec) => ({
          id: rec.id,
          label: rec.label,
          url: rec.dataUrl,
          createdAt: rec.createdAt,
          isObjectUrl: false,
        }));
        notifyAll(items);
        return items;
      }

      notifyAll([]);
      return [];
    } finally {
      loadPromise = null;
    }
  })();

  return loadPromise;
}

export async function loadCustomWallpaper(activeId?: string | null): Promise<string | null> {
  const items = await loadCustomWallpapers();
  return resolveActiveWallpaper(items, activeId)?.url ?? null;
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
      el.onerror = () =>
        reject(new Error("Couldn't decode that photo. Try a PNG, JPEG, or WebP image."));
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

export async function saveCustomWallpaperFile(file: File): Promise<CustomWallpaperItem> {
  if (!isSupportedWallpaperMime(file.type, file.name)) {
    throw new Error("Please choose a PNG, JPEG, WebP, or GIF photo.");
  }
  if (file.size <= 0) {
    throw new Error("That file appears to be empty.");
  }
  if (file.size > MAX_WALLPAPER_UPLOAD_BYTES) {
    throw new Error("Photo is too large (max 25 MB).");
  }

  const existing = await loadCustomWallpapers();
  if (!canAddCustomWallpaper(existing.length, MAX_CUSTOM_WALLPAPERS)) {
    throw new Error(
      `You can save up to ${MAX_CUSTOM_WALLPAPERS} custom wallpapers. Remove one to add another.`
    );
  }

  const optimized = await optimizeWallpaperFile(file);
  const id = makeWallpaperId();
  const label = sanitizeWallpaperLabel(file.name);
  const createdAt = Date.now();

  const storedInIdb = await idbPutRecord({
    id,
    label,
    blob: optimized,
    createdAt,
  });

  let nextItem: CustomWallpaperItem;
  if (storedInIdb) {
    nextItem = {
      id,
      label,
      url: URL.createObjectURL(optimized),
      createdAt,
      isObjectUrl: true,
    };
  } else {
    const dataUrl = await blobToDataUrl(optimized);
    if (!dataUrl.startsWith("data:image/")) {
      throw new Error("Could not save photo on this device.");
    }
    const prevFallback = readLocalFallbackList();
    writeLocalFallbackList([
      ...prevFallback,
      { id, label, dataUrl, createdAt },
    ]);
    nextItem = {
      id,
      label,
      url: dataUrl,
      createdAt,
      isObjectUrl: false,
    };
  }

  notifyAll([...currentItems, nextItem]);
  return nextItem;
}

export async function removeCustomWallpaper(id: string): Promise<CustomWallpaperItem[]> {
  await idbDeleteRecord(id);
  const fallback = readLocalFallbackList().filter((rec) => rec.id !== id);
  writeLocalFallbackList(fallback);
  const next = currentItems.filter((item) => item.id !== id);
  notifyAll(next);
  return next;
}

export async function clearCustomWallpaper(): Promise<void> {
  await idbClearAll();
  void clearLegacyIdb();
  writeLocalFallbackList([]);
  notifyAll([]);
}
