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

export const DEFAULT_PRODUCTION_API_ORIGIN = "https://zenkai-roan.vercel.app";

export interface ApiOriginWindowLike extends RuntimeWindowLike {
  location?: {
    origin?: string;
    hostname?: string;
    protocol?: string;
  };
}

function readConfiguredApiOrigin(): string | undefined {
  try {
    const meta = import.meta as unknown as { env?: Record<string, string | undefined> };
    const raw = meta?.env?.VITE_API_ORIGIN;
    return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
  } catch {
    return undefined;
  }
}

function normalizeHttpsOrigin(raw: string | undefined): string {
  if (!raw) return DEFAULT_PRODUCTION_API_ORIGIN;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:") {
      return parsed.origin;
    }
  } catch {
    // Fall back to default production origin
  }
  return DEFAULT_PRODUCTION_API_ORIGIN;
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
