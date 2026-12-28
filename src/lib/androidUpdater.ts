// ─────────────────────────────────────────────────────────────
//  Zenkai Non-Play-Store Android APK Download & Self-Updater
//
//  Pure version comparison, release manifest validation, trusted
//  HTTPS APK URL checking, and Capacitor ZenkaiUpdater bridge.
// ─────────────────────────────────────────────────────────────

import { isCapacitorAndroid, type RuntimeWindowLike } from "./pwa";

export interface AndroidReleaseInfo {
  versionName: string;
  versionCode: number;
  apkFileName: string;
  apkUrl: string;
  downloadUrl: string;
  releasePageUrl: string;
  minAndroid: string;
  sizeBytes: number | null;
  publishedAt: string | null;
  notes: string[];
  source: "github" | "env" | "manifest";
}

export interface InstalledAndroidVersion {
  versionName: string;
  versionCode: number;
  packageName: string;
  apiLevel?: number;
}

export interface AndroidUpdateProgress {
  phase: "downloading" | "installing" | "error";
  progress: number;
  downloadedBytes: number;
  totalBytes: number;
}

export const BUNDLED_ANDROID_VERSION: InstalledAndroidVersion = {
  versionName: "2.0.0",
  versionCode: 10,
  packageName: "app.otaku.anime",
};

export const FALLBACK_ANDROID_RELEASE: AndroidReleaseInfo = {
  versionName: "2.0.0",
  versionCode: 10,
  apkFileName: "zenkai-2.0.0.apk",
  apkUrl: "https://zenkai-roan.vercel.app/downloads/zenkai-2.0.0.apk",
  downloadUrl: "/api/android-release?download=1",
  releasePageUrl: "https://zenkai.devs.surf",
  minAndroid: "7.0+",
  sizeBytes: null,
  publishedAt: null,
  notes: [
    "Zenkai 2.0.0 Android release (app.otaku.anime) — promotes all Zankai v2 upgrades back to main Zenkai.",
    "Includes native HyperRes-2x OES/Media3 ExoPlayer renderer, Z4KW on-demand weight cache, Android PiP hardening, Zero-Failure Perf Phases 0-2, and Cloudflare relay offload.",
    "Signed with the original Zenkai v3 release keystore; updates v1.4.2 and earlier in place.",
  ],
  source: "manifest",
};

const TRUSTED_APK_HOSTS = new Set([
  "zenkai.devs.surf",
  "zenkai-roan.vercel.app",
]);

/** Compare two semantic versions like "1.2.0" vs "1.1.9". Returns 1, 0, or -1. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const parse = (raw: string): number[] =>
    raw
      .trim()
      .replace(/^v/i, "")
      .split("-")[0]
      .split(".")
      .map((part) => {
        const n = Number.parseInt(part, 10);
        return Number.isFinite(n) && n >= 0 ? n : 0;
      });
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

/** True when the remote release is strictly newer than the installed Android build. */
export function isUpdateAvailable(
  installed: Pick<InstalledAndroidVersion, "versionCode" | "versionName">,
  remote: Pick<AndroidReleaseInfo, "versionCode" | "versionName">
): boolean {
  if (
    Number.isFinite(remote.versionCode) &&
    Number.isFinite(installed.versionCode) &&
    remote.versionCode > 0 &&
    installed.versionCode > 0
  ) {
    if (remote.versionCode !== installed.versionCode) {
      return remote.versionCode > installed.versionCode;
    }
  }
  return compareVersions(remote.versionName, installed.versionName) > 0;
}

/** Verify an APK download URL is HTTPS and hosted on a trusted release origin. */
export function isSafeApkDownloadUrl(raw: unknown, sameOriginHost?: string | null): boolean {
  if (typeof raw !== "string" || !raw.trim()) return false;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost")) return false;
  if (sameOriginHost && host === sameOriginHost.toLowerCase()) return true;
  if (TRUSTED_APK_HOSTS.has(host)) return true;
  for (const allowed of TRUSTED_APK_HOSTS) {
    if (host.endsWith(`.${allowed}`)) return true;
  }
  return false;
}

/** Normalize raw API or JSON manifest payload into a validated AndroidReleaseInfo. */
export function parseReleaseManifest(raw: unknown, sameOriginHost?: string | null): AndroidReleaseInfo {
  if (!raw || typeof raw !== "object") return FALLBACK_ANDROID_RELEASE;
  const obj = raw as Record<string, unknown>;
  const versionName =
    typeof obj.versionName === "string" && obj.versionName.trim()
      ? obj.versionName.trim().replace(/^v/i, "")
      : FALLBACK_ANDROID_RELEASE.versionName;
  const versionCode =
    typeof obj.versionCode === "number" && Number.isFinite(obj.versionCode) && obj.versionCode > 0
      ? Math.floor(obj.versionCode)
      : FALLBACK_ANDROID_RELEASE.versionCode;
  const apkUrl =
    typeof obj.apkUrl === "string" && isSafeApkDownloadUrl(obj.apkUrl, sameOriginHost)
      ? obj.apkUrl.trim()
      : FALLBACK_ANDROID_RELEASE.apkUrl;
  const releasePageUrl =
    typeof obj.releasePageUrl === "string" && isSafeApkDownloadUrl(obj.releasePageUrl, sameOriginHost)
      ? obj.releasePageUrl.trim()
      : FALLBACK_ANDROID_RELEASE.releasePageUrl;
  const apkFileName =
    typeof obj.apkFileName === "string" && /^[\w.-]+\.apk$/i.test(obj.apkFileName.trim())
      ? obj.apkFileName.trim()
      : FALLBACK_ANDROID_RELEASE.apkFileName;
  const sizeBytes =
    typeof obj.sizeBytes === "number" && Number.isFinite(obj.sizeBytes) && obj.sizeBytes > 0
      ? Math.floor(obj.sizeBytes)
      : null;
  const publishedAt =
    typeof obj.publishedAt === "string" && obj.publishedAt.trim() ? obj.publishedAt.trim() : null;
  const minAndroid =
    typeof obj.minAndroid === "string" && obj.minAndroid.trim() ? obj.minAndroid.trim() : "7.0+";
  const notes = Array.isArray(obj.notes)
    ? obj.notes
        .filter((n): n is string => typeof n === "string" && n.trim().length > 0)
        .slice(0, 6)
    : FALLBACK_ANDROID_RELEASE.notes;
  const source: AndroidReleaseInfo["source"] =
    obj.source === "github" || obj.source === "env" || obj.source === "manifest"
      ? obj.source
      : "manifest";

  return {
    versionName,
    versionCode,
    apkFileName,
    apkUrl,
    downloadUrl: "/api/android-release?download=1",
    releasePageUrl,
    minAndroid,
    sizeBytes,
    publishedAt,
    notes: notes.length > 0 ? notes : FALLBACK_ANDROID_RELEASE.notes,
    source,
  };
}

export function formatApkSize(bytes: number | null | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "~14 MB";
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(mb >= 10 ? 1 : 2)} MB`;
}

/** Direct 1-click APK download endpoint on web, or direct HTTPS asset URL inside native Android. */
export function getOneClickApkDownloadUrl(release: AndroidReleaseInfo, isNative = false): string {
  if (isNative) return release.apkUrl;
  return release.downloadUrl || "/api/android-release?download=1";
}

interface ZenkaiUpdaterNativePlugin {
  getAppVersion?: () => Promise<InstalledAndroidVersion>;
  canInstallPackages?: () => Promise<{ allowed: boolean }>;
  openInstallPermissionSettings?: () => Promise<void>;
  downloadAndInstall?: (opts: {
    url: string;
    versionName?: string;
  }) => Promise<{ status: "installing" | "permission_required"; bytes?: number }>;
  addListener?: (
    eventName: "updateProgress",
    listener: (data: AndroidUpdateProgress) => void
  ) => Promise<{ remove: () => Promise<void> }>;
}

interface UpdaterWindow extends RuntimeWindowLike {
  Capacitor?: RuntimeWindowLike["Capacitor"] & {
    Plugins?: {
      ZenkaiUpdater?: ZenkaiUpdaterNativePlugin;
    };
  };
}

function getNativeUpdaterPlugin(): ZenkaiUpdaterNativePlugin | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as UpdaterWindow;
  if (!isCapacitorAndroid(win)) return null;
  return win.Capacitor?.Plugins?.ZenkaiUpdater ?? null;
}

export async function getInstalledAndroidVersion(): Promise<InstalledAndroidVersion> {
  const plugin = getNativeUpdaterPlugin();
  if (plugin?.getAppVersion) {
    try {
      const info = await plugin.getAppVersion();
      if (info && typeof info.versionName === "string") {
        return {
          versionName: info.versionName,
          versionCode: Number(info.versionCode) || BUNDLED_ANDROID_VERSION.versionCode,
          packageName: info.packageName || BUNDLED_ANDROID_VERSION.packageName,
          apiLevel: info.apiLevel,
        };
      }
    } catch {
      // fall through to bundled metadata
    }
  }
  return BUNDLED_ANDROID_VERSION;
}

export async function fetchLatestAndroidRelease(
  signal?: AbortSignal
): Promise<AndroidReleaseInfo> {
  const host = typeof window !== "undefined" ? window.location.hostname : null;
  const nativeAndroid =
    typeof window !== "undefined" &&
    isCapacitorAndroid(window as unknown as RuntimeWindowLike);
  // Native Capacitor assets use a local WebView origin. Query the public
  // website so older installed APKs receive the current release metadata.
  const endpoints = nativeAndroid
    ? [
        "https://zenkai.devs.surf/api/android-release",
        "https://zenkai-roan.vercel.app/api/android-release",
      ]
    : ["/api/android-release", "/android-release.json"];

  for (const endpoint of endpoints) {
    try {
      const res = await fetch(endpoint, {
        signal,
        headers: { accept: "application/json" },
      });
      if (res.ok) {
        const data = await res.json();
        return parseReleaseManifest(data, host);
      }
    } catch {
      // Try the next metadata source before using the safe bundled fallback.
    }
  }
  return FALLBACK_ANDROID_RELEASE;
}

export async function subscribeAndroidUpdateProgress(
  onProgress: (event: AndroidUpdateProgress) => void
): Promise<() => void> {
  const plugin = getNativeUpdaterPlugin();
  if (!plugin?.addListener) return () => undefined;
  try {
    const handle = await plugin.addListener("updateProgress", onProgress);
    return () => {
      void handle.remove();
    };
  } catch {
    return () => undefined;
  }
}

export async function triggerNativeApkUpdate(
  release: AndroidReleaseInfo
): Promise<{ status: "installing" | "permission_required" | "browser_download" }> {
  const plugin = getNativeUpdaterPlugin();
  if (plugin?.downloadAndInstall && isSafeApkDownloadUrl(release.apkUrl)) {
    const result = await plugin.downloadAndInstall({
      url: release.apkUrl,
      versionName: release.versionName,
    });
    return { status: result.status };
  }

  // Fallback for mobile browsers: trigger direct 1-click APK download
  if (typeof document !== "undefined") {
    const a = document.createElement("a");
    a.href = getOneClickApkDownloadUrl(release, false);
    a.download = release.apkFileName;
    a.rel = "noopener noreferrer";
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
  return { status: "browser_download" };
}
