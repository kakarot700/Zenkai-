// ─────────────────────────────────────────────────────────────
//  Native Android Zero-Copy Fullscreen Player Bridge (ZenkaiNativePlayer)
//
//  Opt-in fullscreen Media3 ExoPlayer + GLES 3.0 SurfaceTexture OES
//  HyperRes-2x player on Android (API 24+, pure Java, 0 .so).
//  Inline playback, Immersion Studio, and Watch Party stay on WebView.
// ─────────────────────────────────────────────────────────────

export interface NativeAndroidPlayerSupport {
  supported: boolean;
  apiLevel?: number;
  gles3?: boolean;
}

export interface NativeAndroidPlayerLaunchOptions {
  url: string;
  headers?: Record<string, string>;
  title?: string;
  startPositionSec?: number;
  preset?: string;
  weightsBaseUrl?: string;
}

export interface NativeAndroidPlayerResult {
  positionSec: number;
  durationSec: number;
  completed: boolean;
}

export interface ZenkaiNativePlayerPluginApi {
  isSupported(): Promise<NativeAndroidPlayerSupport>;
  play(options: NativeAndroidPlayerLaunchOptions): Promise<NativeAndroidPlayerResult>;
}

export interface NativeAndroidPlayerWindowLike {
  location?: { origin?: string };
  Capacitor?: {
    isNativePlatform?: () => boolean;
    getPlatform?: () => string;
    Plugins?: {
      ZenkaiNativePlayer?: ZenkaiNativePlayerPluginApi;
    };
  };
}

export function getNativeAndroidPlayerPlugin(
  winOverride?: NativeAndroidPlayerWindowLike
): ZenkaiNativePlayerPluginApi | null {
  const win =
    winOverride ??
    (typeof window !== "undefined"
      ? (window as unknown as NativeAndroidPlayerWindowLike)
      : undefined);
  const cap = win && win.Capacitor;
  if (!cap) return null;
  const isAndroid =
    typeof cap.getPlatform === "function"
      ? cap.getPlatform() === "android"
      : typeof cap.isNativePlatform === "function" && cap.isNativePlatform();
  if (!isAndroid) return null;
  const plugin = cap.Plugins && cap.Plugins.ZenkaiNativePlayer;
  return plugin && typeof plugin.play === "function" ? plugin : null;
}

export function isNativeAndroidPlayerSupported(
  winOverride?: NativeAndroidPlayerWindowLike
): boolean {
  return getNativeAndroidPlayerPlugin(winOverride) !== null;
}

export async function checkNativeAndroidPlayerSupported(
  winOverride?: NativeAndroidPlayerWindowLike
): Promise<NativeAndroidPlayerSupport> {
  const plugin = getNativeAndroidPlayerPlugin(winOverride);
  if (!plugin) {
    return { supported: false };
  }
  if (typeof plugin.isSupported !== "function") {
    return { supported: true };
  }
  try {
    const res = await plugin.isSupported();
    return {
      supported: Boolean(res && res.supported),
      apiLevel: typeof res?.apiLevel === "number" ? res.apiLevel : undefined,
      gles3: typeof res?.gles3 === "boolean" ? res.gles3 : undefined,
    };
  } catch {
    return { supported: false };
  }
}

export async function launchNativeAndroidPlayer(
  options: NativeAndroidPlayerLaunchOptions,
  winOverride?: NativeAndroidPlayerWindowLike
): Promise<NativeAndroidPlayerResult> {
  const plugin = getNativeAndroidPlayerPlugin(winOverride);
  if (!plugin) {
    throw new Error("Native Android zero-copy player is unavailable.");
  }
  const cleanUrl = typeof options.url === "string" ? options.url.trim() : "";
  if (!cleanUrl) {
    throw new Error("Missing stream URL for native Android player.");
  }

  const win =
    winOverride ??
    (typeof window !== "undefined"
      ? (window as unknown as NativeAndroidPlayerWindowLike)
      : undefined);
  const origin = win && win.location && typeof win.location.origin === "string"
    ? win.location.origin
    : "";
  const resolvedStreamUrl =
    cleanUrl.startsWith("/") && origin && /^https?:\/\//i.test(origin)
      ? `${origin.replace(/\/+$/, "")}${cleanUrl}`
      : cleanUrl;
  const resolvedWeightsBase =
    typeof options.weightsBaseUrl === "string" && options.weightsBaseUrl.trim()
      ? options.weightsBaseUrl.trim()
      : origin && /^https?:\/\//i.test(origin)
        ? `${origin.replace(/\/+$/, "")}/weights`
        : undefined;

  const safeStart =
    typeof options.startPositionSec === "number" &&
    Number.isFinite(options.startPositionSec) &&
    options.startPositionSec > 0
      ? options.startPositionSec
      : 0;

  const cleanPreset =
    typeof options.preset === "string" && options.preset.trim()
      ? options.preset.trim()
      : "off";

  const res = await plugin.play({
    url: resolvedStreamUrl,
    headers: options.headers,
    title: options.title,
    startPositionSec: safeStart,
    preset: cleanPreset,
    weightsBaseUrl: resolvedWeightsBase,
  });

  const pos =
    typeof res?.positionSec === "number" && Number.isFinite(res.positionSec) && res.positionSec > 0
      ? res.positionSec
      : 0;
  const dur =
    typeof res?.durationSec === "number" && Number.isFinite(res.durationSec) && res.durationSec > 0
      ? res.durationSec
      : 0;

  return {
    positionSec: pos,
    durationSec: dur,
    completed: Boolean(res?.completed),
  };
}
