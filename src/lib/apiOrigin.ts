// ─────────────────────────────────────────────────────────────
//  Centralized API Origin Resolver
//
//  On the web (Vercel, Cloudflare Pages, local Vite dev), `/api/*` lives on
//  the same origin as the page so relative paths work directly.
//
//  Inside the installed Capacitor Android APK, the web bundle is served from
//  local static assets at `https://localhost`, where no serverless backend
//  exists. Routing `/api/*` requests to Zenkai's hosted API origin restores
//  Own Player stream racing, HLS relaying, subtitles, theme songs, and MP4
//  downloads seamlessly inside the Android app.
// ─────────────────────────────────────────────────────────────

import { isCapacitorAndroid, type RuntimeWindowLike } from "./pwa.js";

export const DEFAULT_PRODUCTION_API_ORIGIN = "https://zenkai.devs.surf";

export interface LocalProxyConfig {
  baseUrl?: string;
  token?: string;
}

export interface ApiOriginWindowLike extends RuntimeWindowLike {
  location?: {
    origin?: string;
    hostname?: string;
    protocol?: string;
  };
  __ZENKAI_LOCAL_PROXY__?: LocalProxyConfig;
  ZenkaiPipBridge?: {
    getLocalProxyConfig?: () => string;
  };
}

function readConfiguredApiOrigin(): string | undefined {
  // Access `import.meta.env.VITE_*` directly so Vite performs static build-time replacement.
  const raw =
    typeof import.meta.env !== "undefined"
      ? (import.meta.env.VITE_API_ORIGIN as string | undefined)
      : undefined;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function readConfiguredMediaRelayOrigin(): string | undefined {
  // Access `import.meta.env.VITE_*` directly so Vite performs static build-time replacement.
  const raw =
    typeof import.meta.env !== "undefined"
      ? (import.meta.env.VITE_MEDIA_RELAY_ORIGIN as string | undefined)
      : undefined;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function normalizeOptionalHttpsOrigin(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:") {
      return parsed.origin;
    }
  } catch {
    // Invalid URL — ignore override
  }
  return null;
}

function normalizeHttpsOrigin(raw: string | undefined): string {
  return normalizeOptionalHttpsOrigin(raw) ?? DEFAULT_PRODUCTION_API_ORIGIN;
}

function isLocalCapacitorOrigin(loc: ApiOriginWindowLike["location"]): boolean {
  if (!loc) return true;
  const protocol = (loc.protocol ?? "").toLowerCase();
  const hostname = (loc.hostname ?? "").toLowerCase();
  if (protocol === "capacitor:" || protocol === "ionic:" || protocol === "file:") {
    return true;
  }
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "";
}

/**
 * Returns `""` on the web (keeping relative `/api/...` paths) or the hosted
 * HTTPS API origin when running inside the bundled Capacitor Android APK.
 */
export function resolveApiBase(
  win: ApiOriginWindowLike | null | undefined = typeof window !== "undefined"
    ? (window as unknown as ApiOriginWindowLike)
    : undefined,
  envOrigin: string | undefined = readConfiguredApiOrigin()
): string {
  if (!win || !isCapacitorAndroid(win)) return "";
  if (!isLocalCapacitorOrigin(win.location)) return "";
  return normalizeHttpsOrigin(envOrigin);
}

/**
 * Resolves a backend API path (such as `/api/source?...` or `/api/media?...`)
 * to a relative path on the web and an absolute HTTPS URL inside the Capacitor
 * Android APK.
 */
export function apiUrl(
  path: string,
  win: ApiOriginWindowLike | null | undefined = typeof window !== "undefined"
    ? (window as unknown as ApiOriginWindowLike)
    : undefined,
  envOrigin: string | undefined = readConfiguredApiOrigin()
): string {
  if (!path || !path.startsWith("/")) return path;
  const base = resolveApiBase(win, envOrigin);
  return base ? `${base}${path}` : path;
}

/**
 * True when API requests are being sent cross-origin (e.g. Capacitor Android
 * calling the hosted API), so `fetch` should use `credentials: "omit"`.
 */
export function isCrossOriginApi(
  win: ApiOriginWindowLike | null | undefined = typeof window !== "undefined"
    ? (window as unknown as ApiOriginWindowLike)
    : undefined,
  envOrigin: string | undefined = readConfiguredApiOrigin()
): boolean {
  return resolveApiBase(win, envOrigin).length > 0;
}

/**
 * Returns the Android localhost OkHttp proxy configuration when running inside
 * the Capacitor Android WebView and `LocalMediaProxyServer` is active.
 */
export function getLocalMediaProxyConfig(
  win: ApiOriginWindowLike | null | undefined = typeof window !== "undefined"
    ? (window as unknown as ApiOriginWindowLike)
    : undefined
): { baseUrl: string; token: string } | null {
  if (!win || !isCapacitorAndroid(win)) return null;
  const injected = win.__ZENKAI_LOCAL_PROXY__;
  if (
    injected &&
    typeof injected.baseUrl === "string" &&
    injected.baseUrl.startsWith("http://127.0.0.1:") &&
    typeof injected.token === "string" &&
    injected.token.length >= 16
  ) {
    return { baseUrl: injected.baseUrl, token: injected.token };
  }
  try {
    const raw = win.ZenkaiPipBridge?.getLocalProxyConfig?.();
    if (raw) {
      const parsed = JSON.parse(raw) as LocalProxyConfig;
      if (
        typeof parsed.baseUrl === "string" &&
        parsed.baseUrl.startsWith("http://127.0.0.1:") &&
        typeof parsed.token === "string" &&
        parsed.token.length >= 16
      ) {
        return { baseUrl: parsed.baseUrl, token: parsed.token };
      }
    }
  } catch {
    // Ignore bridge parse errors and fall back to hosted relay
  }
  return null;
}

/**
 * Returns the base origin for media relay endpoints (`/api/media`, `/api/episode`).
 * When `VITE_MEDIA_RELAY_ORIGIN` is configured to a valid HTTPS origin (e.g. a
 * Cloudflare Pages/Workers deployment), routes media relay traffic there
 * independently of `VITE_API_ORIGIN`; otherwise falls back to `resolveApiBase`.
 */
export function resolveMediaRelayBase(
  win: ApiOriginWindowLike | null | undefined = typeof window !== "undefined"
    ? (window as unknown as ApiOriginWindowLike)
    : undefined,
  envMediaRelayOrigin: string | undefined = readConfiguredMediaRelayOrigin(),
  envApiOrigin: string | undefined = readConfiguredApiOrigin()
): string {
  const relayOverride = normalizeOptionalHttpsOrigin(envMediaRelayOrigin);
  if (relayOverride) return relayOverride;
  return resolveApiBase(win, envApiOrigin);
}

/**
 * Resolves a media relay API path (e.g. `/api/media?...` or `/api/episode?...`)
 * honoring `VITE_MEDIA_RELAY_ORIGIN` when configured, otherwise `apiUrl(...)`.
 */
export function mediaRelayApiUrl(
  path: string,
  win: ApiOriginWindowLike | null | undefined = typeof window !== "undefined"
    ? (window as unknown as ApiOriginWindowLike)
    : undefined,
  envMediaRelayOrigin: string | undefined = readConfiguredMediaRelayOrigin(),
  envApiOrigin: string | undefined = readConfiguredApiOrigin()
): string {
  if (!path || !path.startsWith("/")) return path;
  const base = resolveMediaRelayBase(win, envMediaRelayOrigin, envApiOrigin);
  return base ? `${base}${path}` : path;
}

/**
 * True when media relay requests are sent cross-origin (either because
 * `VITE_MEDIA_RELAY_ORIGIN` points to a different origin or because Capacitor
 * Android is calling the hosted API), so `fetch` should use `credentials: "omit"`.
 */
export function isCrossOriginMediaRelay(
  win: ApiOriginWindowLike | null | undefined = typeof window !== "undefined"
    ? (window as unknown as ApiOriginWindowLike)
    : undefined,
  envMediaRelayOrigin: string | undefined = readConfiguredMediaRelayOrigin(),
  envApiOrigin: string | undefined = readConfiguredApiOrigin()
): boolean {
  const base = resolveMediaRelayBase(win, envMediaRelayOrigin, envApiOrigin);
  if (!base) return false;
  const currentOrigin = win?.location?.origin;
  if (currentOrigin && currentOrigin === base) return false;
  return true;
}

/**
 * Resolves a media relay URL for an upstream HTTPS manifest or segment.
 * Precedence:
 *   1. Capacitor Android `LocalMediaProxyServer` (`http://127.0.0.1:<port>/media?token=...`)
 *   2. Optional `VITE_MEDIA_RELAY_ORIGIN` (e.g. Cloudflare Pages/Workers offload)
 *   3. Standard `apiUrl("/api/media?...")` (same-origin on web, `VITE_API_ORIGIN` on Android)
 */
export function resolveMediaRelayUrl(
  targetUrl: string,
  options: {
    playlist?: boolean;
    win?: ApiOriginWindowLike | null;
    envOrigin?: string;
    mediaRelayOrigin?: string;
  } = {}
): string {
  const win =
    options.win !== undefined
      ? options.win
      : typeof window !== "undefined"
        ? (window as unknown as ApiOriginWindowLike)
        : undefined;
  const isPlaylist = Boolean(options.playlist);
  const encoded = encodeURIComponent(targetUrl);
  const local = getLocalMediaProxyConfig(win);
  if (local && /^https:\/\//i.test(targetUrl)) {
    const plPart = isPlaylist ? "&pl=1" : "";
    return `${local.baseUrl}/media?token=${encodeURIComponent(local.token)}${plPart}&u=${encoded}`;
  }
  const path = isPlaylist ? `/api/media?pl=1&u=${encoded}` : `/api/media?u=${encoded}`;
  return mediaRelayApiUrl(path, win, options.mediaRelayOrigin, options.envOrigin);
}
