// ─────────────────────────────────────────────────────────────
//  Android Native Polish Web Bridge
//
//  Bridges the web layer to `ZenkaiNativePolishPlugin`:
//  - Home Screen Widget mirror sync (Continue Watching / Airing Today)
//  - Dynamic App Shortcuts (Resume Last Show, Search, Offline Vault)
//  - Open in External Player (MPV / VLC / MX) via ACTION_VIEW video/*
//  - Deep-link handoff from widget/shortcut launches
//
//  Gracefully no-ops / stays hidden on non-Android web browsers.
// ─────────────────────────────────────────────────────────────

import { isCapacitorAndroid, type RuntimeWindowLike } from "@/lib/pwa";
import { apiUrl } from "@/lib/apiOrigin";

export interface AndroidWidgetEntry {
  title: string;
  subtitle: string;
  route: string;
}

export type ExternalPlayerPackage =
  | "is.xyz.mpv"
  | "org.videolan.vlc"
  | "com.mxtech.videoplayer.pro"
  | "com.mxtech.videoplayer.ad"
  | "";

export interface ExternalPlayerLaunchInput {
  url: string;
  title: string;
  subtitleUrl?: string | null;
  preferredPackage?: ExternalPlayerPackage;
  /** Current playback position in milliseconds to pass to VLC / MX Player. */
  positionMs?: number;
  /** Request VLC / MX Player to return final playback position when closed. */
  returnResult?: boolean;
}

interface ZenkaiNativePolishPluginLike {
  syncWidgetState?: (payload: {
    continueWatching: AndroidWidgetEntry[];
    airingToday: AndroidWidgetEntry[];
  }) => Promise<{ synced?: boolean }>;
  syncShortcuts?: (payload: {
    resumeTitle: string;
    resumeRoute: string;
  }) => Promise<{ updated?: boolean }>;
  consumePendingDeepLink?: () => Promise<{ route?: string }>;
  openExternalPlayer?: (
    payload: ExternalPlayerLaunchInput
  ) => Promise<{
    launched?: boolean;
    package?: string;
    chooser?: boolean;
    returnedPositionMs?: number;
  }>;
}

interface NativePolishWindow extends RuntimeWindowLike {
  __ZENKAI_LOCAL_PROXY__?: {
    baseUrl?: string;
    token?: string;
  };
  Capacitor?: RuntimeWindowLike["Capacitor"] & {
    Plugins?: {
      ZenkaiNativePolish?: ZenkaiNativePolishPluginLike;
    };
  };
}

/**
 * Resolve a stream URL (including relative `/api/media?...` paths) to an absolute
 * HTTP/HTTPS URL (preferring the on-device loopback media proxy when available)
 * so external Android players (VLC / MX Pro / MPV) can play it directly.
 */
export function resolveExternalPlayerStreamUrl(
  rawUrl: string,
  winOverride?: RuntimeWindowLike
): string {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
    return trimmed;
  }
  const win =
    winOverride ??
    (typeof window !== "undefined" ? (window as unknown as RuntimeWindowLike) : undefined);
  const typed = win as NativePolishWindow | undefined;
  const localProxy = typed?.__ZENKAI_LOCAL_PROXY__;
  if (trimmed.startsWith("/api/media") && localProxy?.baseUrl) {
    const base = localProxy.baseUrl.replace(/\/+$/, "");
    const sep = trimmed.includes("?") ? "&" : "?";
    const tokenSuffix = localProxy.token
      ? `${sep}token=${encodeURIComponent(localProxy.token)}`
      : "";
    return `${base}${trimmed}${tokenSuffix}`;
  }
  if (trimmed.startsWith("/")) {
    const resolved = apiUrl(trimmed);
    if (resolved.startsWith("https://") || resolved.startsWith("http://")) {
      return resolved;
    }
    if (typeof window !== "undefined" && window.location?.origin) {
      return `${window.location.origin}${trimmed}`;
    }
  }
  return trimmed;
}

function getPlugin(winOverride?: RuntimeWindowLike): ZenkaiNativePolishPluginLike | null {
  const win =
    winOverride ?? (typeof window !== "undefined" ? (window as unknown as RuntimeWindowLike) : undefined);
  if (!win || !isCapacitorAndroid(win)) return null;
  const typed = win as NativePolishWindow;
  return typed.Capacitor?.Plugins?.ZenkaiNativePolish ?? null;
}

export function isExternalPlayerSupported(winOverride?: RuntimeWindowLike): boolean {
  return Boolean(getPlugin(winOverride)?.openExternalPlayer);
}

export async function syncAndroidWidgetAndShortcuts(
  continueWatching: AndroidWidgetEntry[],
  airingToday: AndroidWidgetEntry[] = [],
  winOverride?: RuntimeWindowLike
): Promise<boolean> {
  const plugin = getPlugin(winOverride);
  if (!plugin?.syncWidgetState) return false;
  try {
    const res = await plugin.syncWidgetState({
      continueWatching: continueWatching.slice(0, 4),
      airingToday: airingToday.slice(0, 4),
    });
    return Boolean(res?.synced);
  } catch {
    return false;
  }
}

export async function consumeAndroidPendingDeepLink(
  winOverride?: RuntimeWindowLike
): Promise<string | null> {
  const plugin = getPlugin(winOverride);
  if (!plugin?.consumePendingDeepLink) return null;
  try {
    const res = await plugin.consumePendingDeepLink();
    const route = typeof res?.route === "string" ? res.route.trim() : "";
    return route.startsWith("/") && !route.startsWith("//") ? route : null;
  } catch {
    return null;
  }
}

export async function openInExternalAndroidPlayer(
  input: ExternalPlayerLaunchInput,
  winOverride?: RuntimeWindowLike
): Promise<{ ok: boolean; reason?: string; returnedPositionMs?: number; package?: string }> {
  const plugin = getPlugin(winOverride);
  if (!plugin?.openExternalPlayer) {
    return { ok: false, reason: "External player launch is only available on the Android app." };
  }
  const cleanUrl = resolveExternalPlayerStreamUrl(input.url, winOverride);
  if (!cleanUrl.startsWith("https://") && !cleanUrl.startsWith("http://")) {
    return { ok: false, reason: "Stream URL must be an HTTP/HTTPS URL." };
  }
  const cleanSubtitleUrl = input.subtitleUrl
    ? resolveExternalPlayerStreamUrl(input.subtitleUrl, winOverride)
    : "";
  const safePositionMs =
    typeof input.positionMs === "number" && Number.isFinite(input.positionMs) && input.positionMs > 0
      ? Math.floor(input.positionMs)
      : 0;
  try {
    const res = await plugin.openExternalPlayer({
      url: cleanUrl,
      title: input.title || "Zenkai Episode",
      subtitleUrl: cleanSubtitleUrl,
      preferredPackage: input.preferredPackage || "",
      positionMs: safePositionMs,
      returnResult: input.returnResult !== false,
    });
    const returnedPositionMs =
      typeof res?.returnedPositionMs === "number" &&
      Number.isFinite(res.returnedPositionMs) &&
      res.returnedPositionMs > 0
        ? Math.floor(res.returnedPositionMs)
        : undefined;
    return {
      ok: Boolean(res?.launched),
      returnedPositionMs,
      package: res?.package,
    };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error && err.message ? err.message : "Could not launch external player.",
    };
  }
}
