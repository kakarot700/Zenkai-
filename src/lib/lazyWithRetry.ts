import { lazy, type ComponentType, type LazyExoticComponent } from "react";

export const CHUNK_RELOAD_STORAGE_KEY = "zenkai:chunk-reload-guard";
export const CHUNK_RELOAD_WINDOW_MS = 30_000;

export function isChunkLoadError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: unknown; message?: unknown };
  const name = typeof err.name === "string" ? err.name : "";
  const message = typeof err.message === "string" ? err.message : "";
  return (
    name === "ChunkLoadError" ||
    /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Loading chunk|Unable to preload CSS|Expected a JavaScript module script|strict MIME type checking/i.test(
      message
    )
  );
}

/**
 * Append a `?v=<ts>` cache-busting query parameter to a module URL.
 */
export function withCacheBustQuery(url: string, ts: number = Date.now()): string {
  if (!url) return url;
  try {
    const base = typeof window !== "undefined" ? window.location.origin : "https://zenkai.local";
    const parsed = new URL(url, base);
    parsed.searchParams.set("v", String(ts));
    return url.startsWith("http") ? parsed.toString() : `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    const sep = url.includes("?") ? "&" : "?";
    return `${url}${sep}v=${ts}`;
  }
}

/**
 * Extract a same-origin `.js` / `.mjs` module URL from a dynamic import error message if present.
 */
export function extractFailedModuleUrl(error: unknown): string | null {
  const message =
    error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string"
      ? (error as { message: string }).message
      : "";
  const match = message.match(/https?:\/\/[^\s"'()<>]+\.(?:m?js)(?:\?[^\s"'()<>]*)?/i);
  if (!match) return null;
  if (typeof window === "undefined") return match[0];
  try {
    const parsed = new URL(match[0]);
    return parsed.origin === window.location.origin ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export interface ChunkReloadEnv {
  location?: {
    href: string;
    hash: string;
    pathname: string;
    reload: () => void;
    replace?: (url: string) => void;
  };
  sessionStorage?: Pick<Storage, "getItem" | "setItem">;
  getVideoTime?: () => number | null;
  now?: () => number;
}

/**
 * Preserve the active `/watch` route + playback timestamp (if playing) into the
 * hash query string before performing a single sessionStorage-guarded reload.
 * Returns `true` if a reload was initiated, `false` if already attempted recently.
 */
export function attemptChunkReloadRecovery(env: ChunkReloadEnv = {}): boolean {
  const loc = env.location ?? (typeof window !== "undefined" ? window.location : undefined);
  const storage =
    env.sessionStorage ??
    (typeof sessionStorage !== "undefined" ? sessionStorage : undefined);
  const now = env.now ?? Date.now;
  if (!loc) return false;

  const currentRoute = loc.hash || loc.pathname || "/";
  const routeKey = currentRoute.split("?")[0] || "/";

  if (storage) {
    try {
      const raw = storage.getItem(CHUNK_RELOAD_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { route?: string; at?: number };
        if (
          parsed &&
          parsed.route === routeKey &&
          typeof parsed.at === "number" &&
          now() - parsed.at < CHUNK_RELOAD_WINDOW_MS
        ) {
          return false;
        }
      }
      storage.setItem(
        CHUNK_RELOAD_STORAGE_KEY,
        JSON.stringify({ route: routeKey, at: now() })
      );
    } catch {
      // If sessionStorage is blocked (e.g. strict privacy mode), avoid infinite reload loops.
      return false;
    }
  }

  // If on /watch, preserve the current <video> timestamp in the hash query `?t=<sec>`
  if (/#?\/watch\//i.test(currentRoute)) {
    let sec: number | null = null;
    if (env.getVideoTime) {
      sec = env.getVideoTime();
    } else if (typeof document !== "undefined") {
      const video = document.querySelector("video");
      if (video && Number.isFinite(video.currentTime) && video.currentTime > 1) {
        sec = Math.floor(video.currentTime);
      }
    }
    if (sec && sec > 1 && loc.hash) {
      const hashBody = loc.hash.startsWith("#") ? loc.hash.slice(1) : loc.hash;
      const qIdx = hashBody.indexOf("?");
      const pathPart = qIdx >= 0 ? hashBody.slice(0, qIdx) : hashBody;
      const params = new URLSearchParams(qIdx >= 0 ? hashBody.slice(qIdx + 1) : "");
      params.set("t", String(Math.floor(sec)));
      const nextHash = `#${pathPart}?${params.toString()}`;
      if (nextHash !== loc.hash) {
        try {
          loc.hash = nextHash;
        } catch {
          // ignore read-only location hash in restricted environments
        }
      }
    }
  }

  loc.reload();
  return true;
}

export interface RetryDynamicImportOptions {
  retries?: number;
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  bustImport?: (cacheBustedUrl: string) => Promise<unknown>;
  onExhaustedChunkError?: (error: unknown) => boolean;
  now?: () => number;
}

/**
 * Wraps a dynamic `import()` factory with 2 exponential-backoff retries
 * (including `?v=<ts>` cache-busting when a failed module URL is available),
 * followed by a single sessionStorage-guarded reload on persistent chunk errors.
 */
export async function retryDynamicImport<T>(
  importer: () => Promise<T>,
  options: RetryDynamicImportOptions = {}
): Promise<T> {
  const maxRetries = Math.max(0, options.retries ?? 2);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 250);
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => globalThis.setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const onExhausted = options.onExhaustedChunkError ?? (() => attemptChunkReloadRecovery());

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await importer();
    } catch (err) {
      lastError = err;
      if (!isChunkLoadError(err)) {
        throw err;
      }
      if (attempt < maxRetries) {
        const delay = baseDelayMs * Math.pow(2, attempt);
        if (delay > 0) await sleep(delay);

        // If the browser error exposed a same-origin module URL, attempt a cache-busted
        // import (`?v=<ts>`) so stale CDN/SW edges don't keep serving 404s.
        const failedUrl = extractFailedModuleUrl(err);
        if (failedUrl) {
          const bustedUrl = withCacheBustQuery(failedUrl, now());
          try {
            const bustLoader =
              options.bustImport ?? ((u: string) => import(/* @vite-ignore */ u));
            const mod = (await bustLoader(bustedUrl)) as T;
            if (mod && typeof mod === "object" && "default" in (mod as Record<string, unknown>)) {
              return mod;
            }
          } catch {
            // Fall through to the standard importer retry on next iteration.
          }
        }
      }
    }
  }

  if (isChunkLoadError(lastError) && onExhausted(lastError)) {
    // Keep Suspense pending while the browser reloads so ErrorBoundary never flashes.
    return new Promise<T>(() => undefined);
  }

  throw lastError;
}

export function lazyWithRetry<T extends ComponentType<any>>(
  importer: () => Promise<{ default: T }>,
  options?: RetryDynamicImportOptions
): LazyExoticComponent<T> {
  return lazy(() => retryDynamicImport(importer, options));
}
