import test from "node:test";
import assert from "node:assert/strict";
import {
  BUNDLED_ANDROID_VERSION,
  compareVersions,
  FALLBACK_ANDROID_RELEASE,
  formatApkSize,
  getOneClickApkDownloadUrl,
  isSafeApkDownloadUrl,
  isUpdateAvailable,
  parseReleaseManifest,
} from "../../src/lib/androidUpdater";

test("compareVersions compares semantic version strings accurately", () => {
  assert.equal(compareVersions("1.2.0", "1.1.9"), 1);
  assert.equal(compareVersions("1.1.0", "1.1.0"), 0);
  assert.equal(compareVersions("v1.0.9", "1.1.0"), -1);
  assert.equal(compareVersions("2.0", "1.9.9"), 1);
});

test("isUpdateAvailable prefers versionCode and falls back to versionName", () => {
  assert.equal(
    isUpdateAvailable(
      { versionCode: 2, versionName: "1.1.0" },
      { versionCode: 3, versionName: "1.1.0" }
    ),
    true
  );
  assert.equal(
    isUpdateAvailable(
      { versionCode: 2, versionName: "1.1.0" },
      { versionCode: 2, versionName: "1.2.0" }
    ),
    true
  );
  assert.equal(
    isUpdateAvailable(
      { versionCode: 4, versionName: "1.3.0" },
      { versionCode: 3, versionName: "1.2.0" }
    ),
    false
  );
});

test("isSafeApkDownloadUrl allows official Zenkai and legacy domains and blocks other hosts", () => {
  assert.equal(
    isSafeApkDownloadUrl("https://zenkai-roan.vercel.app/downloads/zenkai-2.0.0.apk"),
    true
  );
  assert.equal(
    isSafeApkDownloadUrl("https://zenkai.devs.surf/api/android-release?download=1"),
    true
  );
  assert.equal(
    isSafeApkDownloadUrl(
      "https://zenkai-roan.vercel.app/api/android-release?download=1"
    ),
    true
  );
  assert.equal(
    isSafeApkDownloadUrl("https://github.com/kakarot700/Zenkai-/releases/latest/download/zenkai-latest.apk"),
    false
  );
  assert.equal(
    isSafeApkDownloadUrl("https://zenkai.example.com/zenkai-latest.apk", "zenkai.example.com"),
    true
  );
  // Plain HTTP, localhost, and untrusted hosts must be rejected
  assert.equal(isSafeApkDownloadUrl("http://github.com/kakarot700/Ani-web/foo.apk"), false);
  assert.equal(isSafeApkDownloadUrl("https://localhost/zenkai.apk"), false);
  assert.equal(isSafeApkDownloadUrl("https://evil.example/malware.apk"), false);
  assert.equal(isSafeApkDownloadUrl("javascript:alert(1)"), false);
});

test("parseReleaseManifest sanitizes untrusted URLs and normalizes metadata", () => {
  const safe = parseReleaseManifest({
    versionName: "v2.0.0",
    versionCode: 10,
    apkFileName: "zenkai-2.0.0.apk",
    apkUrl: "https://zenkai-roan.vercel.app/downloads/zenkai-2.0.0.apk",
    sizeBytes: 15_728_640,
    source: "manifest",
  });
  assert.equal(safe.versionName, "2.0.0");
  assert.equal(safe.versionCode, 10);
  assert.equal(safe.apkFileName, "zenkai-2.0.0.apk");
  assert.equal(formatApkSize(safe.sizeBytes), "15.0 MB");
  assert.equal(getOneClickApkDownloadUrl(safe, false), "/api/android-release?download=1");
  assert.equal(getOneClickApkDownloadUrl(safe, true), safe.apkUrl);

  const untrusted = parseReleaseManifest({
    versionName: "9.9.9",
    apkUrl: "http://evil.com/fake.apk",
    apkFileName: "../../../etc/passwd",
  });
  assert.equal(
    untrusted.apkUrl,
    "https://zenkai-roan.vercel.app/downloads/zenkai-2.0.0.apk"
  );
  assert.equal(untrusted.apkFileName, "zenkai-2.0.0.apk");
});

test("the bundled Android build matches the Zenkai 2.0.0 identity and detects newer releases", () => {
  assert.equal(BUNDLED_ANDROID_VERSION.versionName, "2.0.0");
  assert.equal(BUNDLED_ANDROID_VERSION.versionCode, 10);
  assert.equal(BUNDLED_ANDROID_VERSION.packageName, "app.otaku.anime");
  assert.equal(FALLBACK_ANDROID_RELEASE.versionName, "2.0.0");
  assert.equal(FALLBACK_ANDROID_RELEASE.versionCode, 10);
  assert.equal(FALLBACK_ANDROID_RELEASE.apkFileName, "zenkai-2.0.0.apk");
  assert.equal(isUpdateAvailable(BUNDLED_ANDROID_VERSION, FALLBACK_ANDROID_RELEASE), false);
  assert.equal(
    isUpdateAvailable(BUNDLED_ANDROID_VERSION, { versionCode: 11, versionName: "2.0.1" }),
    true
  );
});

test("official APKs are hosted on Zenkai, not on GitHub", () => {
  assert.equal(
    FALLBACK_ANDROID_RELEASE.apkUrl,
    "https://zenkai-roan.vercel.app/downloads/zenkai-2.0.0.apk"
  );
  assert.equal(
    FALLBACK_ANDROID_RELEASE.releasePageUrl,
    "https://zenkai.devs.surf"
  );
  assert.equal(FALLBACK_ANDROID_RELEASE.versionName, "2.0.0");
  assert.equal(FALLBACK_ANDROID_RELEASE.versionCode, 10);
  assert.equal(FALLBACK_ANDROID_RELEASE.apkFileName, "zenkai-2.0.0.apk");
  assert.equal(
    isSafeApkDownloadUrl("https://zenkai.devs.surf/api/android-release?download=1"),
    true
  );
  assert.equal(
    isSafeApkDownloadUrl(
      "https://github.com/kakarot700/Zenkai-/releases/latest/download/zenkai-latest.apk"
    ),
    false
  );
});
