import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import {
  ANDROID_APK_COMMANDS,
  APK_DOWNLOADED_KEY,
  INSTALL_BANNER_COOLDOWN_MS,
  INSTALL_BANNER_DISMISS_KEY,
  detectPlatform,
  getInstallActionMode,
  isCapacitorAndroid,
  isStandaloneDisplayMode,
  readApkDownloaded,
  readDismissedTimestamp,
  shouldShowInstallBanner,
  writeApkDownloaded,
  writeDismissedTimestamp,
} from "../../src/lib/pwa";

test("detectPlatform classifies Android, iOS, iPadOS, and desktop user agents", () => {
  assert.equal(
    detectPlatform("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0 Mobile"),
    "android"
  );
  assert.equal(
    detectPlatform("Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15"),
    "ios"
  );
  assert.equal(
    detectPlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15", 5),
    "ios"
  );
  assert.equal(
    detectPlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36", 0),
    "desktop"
  );
  assert.equal(
    detectPlatform("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"),
    "desktop"
  );
});

test("isCapacitorAndroid and isStandaloneDisplayMode detect installed Android runtimes", () => {
  assert.equal(isCapacitorAndroid(null), false);
  assert.equal(
    isCapacitorAndroid({
      Capacitor: { isNativePlatform: () => true, getPlatform: () => "android" },
    }),
    true
  );
  assert.equal(
    isCapacitorAndroid({
      Capacitor: { isNativePlatform: () => true, getPlatform: () => "ios" },
    }),
    false
  );

  assert.equal(
    isStandaloneDisplayMode({
      Capacitor: { isNativePlatform: () => true, getPlatform: () => "android" },
    }),
    true
  );
  assert.equal(
    isStandaloneDisplayMode({
      matchMedia: (q) => ({ matches: q === "(display-mode: standalone)" }),
    }),
    true
  );
  assert.equal(
    isStandaloneDisplayMode({
      document: { referrer: "android-app://app.otaku.anime/" },
    }),
    true
  );
  assert.equal(
    isStandaloneDisplayMode({
      navigator: { standalone: true },
    }),
    true
  );
  assert.equal(
    isStandaloneDisplayMode({
      matchMedia: () => ({ matches: false }),
      navigator: { standalone: false },
      document: { referrer: "https://example.com" },
    }),
    false
  );
});

test("getInstallActionMode maps runtime state to the right install affordance", () => {
  assert.equal(
    getInstallActionMode({ isInstalled: true, hasDeferredPrompt: true, platform: "android" }),
    "installed"
  );
  assert.equal(
    getInstallActionMode({ isInstalled: false, hasDeferredPrompt: true, platform: "desktop" }),
    "native-prompt"
  );
  assert.equal(
    getInstallActionMode({ isInstalled: false, hasDeferredPrompt: false, platform: "android" }),
    "android-manual"
  );
  assert.equal(
    getInstallActionMode({ isInstalled: false, hasDeferredPrompt: false, platform: "ios" }),
    "ios-manual"
  );
  assert.equal(
    getInstallActionMode({ isInstalled: false, hasDeferredPrompt: false, platform: "desktop" }),
    "desktop-manual"
  );
});

test("shouldShowInstallBanner respects installed state, platform, and dismissal cooldown", () => {
  const now = 1_750_000_000_000;
  assert.equal(shouldShowInstallBanner({ mode: "installed", dismissedAt: null, now }), false);
  assert.equal(shouldShowInstallBanner({ mode: "desktop-manual", dismissedAt: null, now }), false);
  assert.equal(shouldShowInstallBanner({ mode: "native-prompt", dismissedAt: null, now }), true);
  assert.equal(shouldShowInstallBanner({ mode: "android-manual", dismissedAt: null, now }), true);
  assert.equal(
    shouldShowInstallBanner({
      mode: "android-manual",
      dismissedAt: now - INSTALL_BANNER_COOLDOWN_MS + 1000,
      now,
    }),
    false
  );
  assert.equal(
    shouldShowInstallBanner({
      mode: "android-manual",
      dismissedAt: now - INSTALL_BANNER_COOLDOWN_MS - 1000,
      now,
    }),
    true
  );
});

test("dismissal storage helpers round-trip timestamps safely", () => {
  const map = new Map<string, string>();
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
  assert.equal(readDismissedTimestamp(storage), null);
  writeDismissedTimestamp(1234567890, storage);
  assert.equal(map.get(INSTALL_BANNER_DISMISS_KEY), "1234567890");
  assert.equal(readDismissedTimestamp(storage), 1234567890);

  assert.equal(readApkDownloaded(storage), false);
  writeApkDownloaded(1760000000000, storage);
  assert.equal(map.get(APK_DOWNLOADED_KEY), "1760000000000");
  assert.equal(readApkDownloaded(storage), true);
});

test("Web App Manifest meets Android PWA installability and shortcut standards", () => {
  const manifestPath = resolve(process.cwd(), "public/manifest.webmanifest");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    id: string;
    name: string;
    short_name: string;
    start_url: string;
    scope: string;
    display: string;
    icons: Array<{ src: string; sizes: string; purpose: string }>;
    shortcuts: Array<{ name: string; url: string }>;
  };

  assert.equal(manifest.id, "/");
  assert.equal(manifest.start_url, "/");
  assert.equal(manifest.scope, "/");
  assert.equal(manifest.display, "standalone");
  assert.ok(manifest.short_name.length > 0 && manifest.short_name.length <= 12);

  const any192 = manifest.icons.find((i) => i.sizes === "192x192" && i.purpose === "any");
  const any512 = manifest.icons.find((i) => i.sizes === "512x512" && i.purpose === "any");
  const mask512 = manifest.icons.find((i) => i.sizes === "512x512" && i.purpose === "maskable");
  assert.ok(any192, "192x192 any icon must be declared");
  assert.ok(any512, "512x512 any icon must be declared");
  assert.ok(mask512, "separate 512x512 maskable icon must be declared");
  assert.ok(manifest.shortcuts.length >= 3, "Android launcher shortcuts must be declared");
  assert.ok(ANDROID_APK_COMMANDS.apk.includes("android:apk"));
});

test("favicon reuses /icon-192.png and icon-maskable-512.png is an 8-bit PNG under 220 KiB", () => {
  const indexHtml = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
  assert.match(indexHtml, /<link\s+rel="icon"\s+type="image\/png"\s+href="\/icon-192\.png"\s*\/>/);

  const brandLogosSource = readFileSync(resolve(process.cwd(), "src/lib/brandLogos.ts"), "utf8");
  assert.match(brandLogosSource, /favicon:\s*"\/icon-192\.png"/);

  const maskablePng = readFileSync(resolve(process.cwd(), "public/icon-maskable-512.png"));
  // PNG signature + IHDR chunk: bytes 16..19 width, 20..23 height, byte 24 bit depth, byte 25 color type
  assert.equal(maskablePng.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(maskablePng.readUInt32BE(16), 512);
  assert.equal(maskablePng.readUInt32BE(20), 512);
  assert.equal(maskablePng[24], 8, "icon-maskable-512.png must use 8-bit color depth");
  assert.ok(
    maskablePng.length < 220 * 1024,
    `icon-maskable-512.png should be under 220 KiB, got ${maskablePng.length} bytes`
  );
});
