// ─────────────────────────────────────────────────────────────
//  Pure PWA & Android runtime logic — zero React / DOM coupling
//  so unit tests exercise every platform and install state.
// ─────────────────────────────────────────────────────────────

export type PlatformKind = "android" | "ios" | "desktop";

export type InstallActionMode =
  | "installed"
  | "native-prompt"
  | "android-manual"
  | "ios-manual"
  | "desktop-manual";

export interface RuntimeWindowLike {
  matchMedia?: (query: string) => { matches: boolean };
  navigator?: {
    userAgent?: string;
    maxTouchPoints?: number;
    standalone?: boolean;
  };
  document?: {
    referrer?: string;
  };
  Capacitor?: {
    isNativePlatform?: () => boolean;
    getPlatform?: () => string;
    platform?: string;
    Plugins?: Record<string, unknown>;
  };
}

export const INSTALL_BANNER_DISMISS_KEY = "otaku.androidBannerDismissedAt";
export const APK_DOWNLOADED_KEY = "zenkai.apkDownloadedAt";
export const INSTALL_BANNER_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

export const ANDROID_APK_COMMANDS = {
  sync: "npm run android:sync",
  apk: "npm run android:apk",
  open: "npm run android:open",
} as const;

export function detectPlatform(userAgent = "", maxTouchPoints = 0): PlatformKind {
  const ua = userAgent.toLowerCase();
  if (/android/.test(ua)) return "android";
  if (/iphone|ipad|ipod/.test(ua) || (/macintosh/.test(ua) && maxTouchPoints > 1)) {
    return "ios";
  }
  return "desktop";
}

export function isCapacitorAndroid(win?: RuntimeWindowLike | null): boolean {
  const cap = win?.Capacitor;
  if (!cap) return false;
  try {
    const hasNativeFn = typeof cap.isNativePlatform === "function";
    const native = hasNativeFn ? cap.isNativePlatform!() : null;
    if (native === false) return false;
    const platform =
      typeof cap.getPlatform === "function"
        ? cap.getPlatform()
        : typeof cap.platform === "string"
          ? cap.platform
          : "";
    if (native === true && platform === "android") return true;
    if (native === null && platform === "android") return true;
    const plugins = cap.Plugins;
    if (plugins && (Boolean(plugins.ZenkaiDownloader) || Boolean(plugins.ZenkaiUpdater))) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function isStandaloneDisplayMode(win?: RuntimeWindowLike | null): boolean {
  if (!win) return false;
  if (isCapacitorAndroid(win)) return true;
  if (win.navigator?.standalone === true) return true;
  if (win.document?.referrer?.startsWith("android-app://")) return true;
  try {
    if (win.matchMedia?.("(display-mode: standalone)").matches) return true;
    if (win.matchMedia?.("(display-mode: fullscreen)").matches) return true;
  } catch {
    // matchMedia unavailable in non-browser runtimes
  }
  return false;
}

export function getInstallActionMode(params: {
  isInstalled: boolean;
  hasDeferredPrompt: boolean;
  platform: PlatformKind;
}): InstallActionMode {
  if (params.isInstalled) return "installed";
  if (params.hasDeferredPrompt) return "native-prompt";
  if (params.platform === "android") return "android-manual";
  if (params.platform === "ios") return "ios-manual";
  return "desktop-manual";
}

export function shouldShowInstallBanner(params: {
  mode: InstallActionMode;
  dismissedAt: number | null;
  now?: number;
}): boolean {
  if (params.mode === "installed" || params.mode === "desktop-manual") return false;
  if (params.dismissedAt !== null && Number.isFinite(params.dismissedAt)) {
    const now = params.now ?? Date.now();
    if (now - params.dismissedAt < INSTALL_BANNER_COOLDOWN_MS) return false;
  }
  return true;
}

export function readDismissedTimestamp(storage?: Pick<Storage, "getItem"> | null): number | null {
  try {
    const raw = storage?.getItem(INSTALL_BANNER_DISMISS_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

export function writeDismissedTimestamp(
  timestamp: number,
  storage?: Pick<Storage, "setItem"> | null
): void {
  try {
    storage?.setItem(INSTALL_BANNER_DISMISS_KEY, String(timestamp));
  } catch {
    // Private browsing or blocked storage
  }
}

export function readApkDownloaded(storage?: Pick<Storage, "getItem"> | null): boolean {
  try {
    const raw = storage?.getItem(APK_DOWNLOADED_KEY);
    if (!raw) return false;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0;
  } catch {
    return false;
  }
}

export function writeApkDownloaded(
  timestamp = Date.now(),
  storage?: Pick<Storage, "setItem"> | null
): void {
  try {
    storage?.setItem(APK_DOWNLOADED_KEY, String(timestamp));
  } catch {
    // Private browsing or blocked storage
  }
}
