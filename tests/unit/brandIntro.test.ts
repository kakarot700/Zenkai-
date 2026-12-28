import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { evaluateIntroFrame, shouldPlayBrandIntro } from "../../src/lib/brandIntroLogic";
import { isCapacitorAndroid } from "../../src/lib/pwa";
import { disguisedMediaType } from "../../api/media";

test("BrandIntro plays on every Android cold launch even if WebView restored sessionStorage", () => {
  assert.equal(
    shouldPlayBrandIntro({
      forcePlay: false,
      isAndroidApp: true,
      pathname: "/",
      search: "",
      hash: "",
      reducedMotion: false,
      hasPlayedInMemory: false,
      seenInSessionStorage: true,
    }),
    true
  );

  // Never replays during internal navigation in the same Android process
  assert.equal(
    shouldPlayBrandIntro({
      forcePlay: false,
      isAndroidApp: true,
      pathname: "/",
      search: "",
      hash: "",
      reducedMotion: false,
      hasPlayedInMemory: true,
      seenInSessionStorage: true,
    }),
    false
  );
});

test("BrandIntro respects web sessionStorage, autostart=1, watch deep links, reduced motion, and forcePlay", () => {
  assert.equal(
    shouldPlayBrandIntro({
      forcePlay: false,
      isAndroidApp: false,
      pathname: "/",
      search: "",
      hash: "",
      reducedMotion: false,
      hasPlayedInMemory: false,
      seenInSessionStorage: false,
    }),
    true
  );

  assert.equal(
    shouldPlayBrandIntro({
      forcePlay: false,
      isAndroidApp: false,
      pathname: "/",
      search: "",
      hash: "",
      reducedMotion: false,
      hasPlayedInMemory: false,
      seenInSessionStorage: true,
    }),
    false
  );

  assert.equal(
    shouldPlayBrandIntro({
      forcePlay: false,
      isAndroidApp: true,
      pathname: "/",
      search: "?autostart=1",
      hash: "",
      reducedMotion: false,
      hasPlayedInMemory: false,
      seenInSessionStorage: false,
    }),
    false
  );

  assert.equal(
    shouldPlayBrandIntro({
      forcePlay: false,
      isAndroidApp: true,
      pathname: "/watch/123",
      search: "",
      hash: "",
      reducedMotion: false,
      hasPlayedInMemory: false,
      seenInSessionStorage: false,
    }),
    false
  );

  assert.equal(
    shouldPlayBrandIntro({
      forcePlay: false,
      isAndroidApp: true,
      pathname: "/",
      search: "",
      hash: "",
      reducedMotion: true,
      hasPlayedInMemory: false,
      seenInSessionStorage: false,
    }),
    false
  );

  // Settings "Replay launch intro" always plays
  assert.equal(
    shouldPlayBrandIntro({
      forcePlay: true,
      isAndroidApp: false,
      pathname: "/settings",
      search: "?autostart=1",
      hash: "",
      reducedMotion: true,
      hasPlayedInMemory: true,
      seenInSessionStorage: true,
    }),
    true
  );
});

test("evaluateIntroFrame produces smooth bounded cinema motion and corner glints", () => {
  const start = evaluateIntroFrame(0);
  const peak = evaluateIntroFrame(0.92);
  const mid = evaluateIntroFrame(1.38);
  const end = evaluateIntroFrame(2.6);

  assert.equal(start.reveal, 0);
  assert.ok(peak.reveal === 1);
  assert.ok(peak.topRightFlare > 0.85, "top-right flare peaks around 0.92s");
  assert.ok(mid.bottomLeftFlare > 0.85, "bottom-left flare peaks around 1.38s");
  assert.ok(peak.causticProgress > 0 && peak.causticProgress < 1);
  assert.ok(end.scale > start.scale && end.scale <= 1.06);
});

test("only the unified Obsidian 3D Liquid Chrome Z logo exists in public/logos and src/assets/images", () => {
  const publicLogos = fs.readdirSync(path.resolve("public/logos")).sort();
  assert.deepEqual(publicLogos, ["icon-obsidian.png"]);

  const assetImages = fs
    .readdirSync(path.resolve("src/assets/images"))
    .filter((f) => f.includes("zenkai_logo"));
  assert.deepEqual(assetImages, ["zenkai_logo_obsidian_1797161398315.webp"]);
});

test("isCapacitorAndroid handles standard Capacitor bridge and plugin fallback while honoring false", () => {
  assert.equal(
    isCapacitorAndroid({
      Capacitor: { isNativePlatform: () => true, getPlatform: () => "android" },
    }),
    true
  );
  assert.equal(
    isCapacitorAndroid({
      Capacitor: { platform: "android" },
    }),
    true
  );
  assert.equal(
    isCapacitorAndroid({
      Capacitor: { Plugins: { ZenkaiDownloader: {} } },
    }),
    true
  );
  assert.equal(
    isCapacitorAndroid({
      Capacitor: { isNativePlatform: () => false, getPlatform: () => "web" },
    }),
    false
  );
});

test("disguisedMediaType detects header-padded MPEG-TS segments while rejecting real HTML", () => {
  // Fake 16-byte header followed by 3 MPEG-TS packets (stride 188)
  const padded = new Uint8Array(16 + 188 * 3);
  padded[16] = 0x47;
  padded[16 + 188] = 0x47;
  padded[16 + 376] = 0x47;
  assert.equal(disguisedMediaType(padded.buffer), "video/mp2t");

  const realHtml = new TextEncoder().encode("<!doctype html><html><body>Error 404</body></html>");
  assert.equal(disguisedMediaType(realHtml.buffer), null);
});
