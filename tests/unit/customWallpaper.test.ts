import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeWallpaperDimensions,
  isSupportedWallpaperMime,
  sanitizeWallpaperLabel,
} from "../../src/lib/customWallpaper";

describe("customWallpaper helpers", () => {
  it("accepts standard browser image MIME types and rejects non-images", () => {
    assert.equal(isSupportedWallpaperMime("image/jpeg"), true);
    assert.equal(isSupportedWallpaperMime("image/png"), true);
    assert.equal(isSupportedWallpaperMime("image/webp"), true);
    assert.equal(isSupportedWallpaperMime("image/avif"), true);
    assert.equal(isSupportedWallpaperMime("image/heic"), true);
    assert.equal(isSupportedWallpaperMime("application/pdf"), false);
    assert.equal(isSupportedWallpaperMime("video/mp4"), false);
    assert.equal(isSupportedWallpaperMime(""), false);
  });

  it("preserves small images and scales oversized images proportionally", () => {
    assert.deepEqual(computeWallpaperDimensions(1280, 720, 1920), {
      width: 1280,
      height: 720,
    });
    assert.deepEqual(computeWallpaperDimensions(3840, 2160, 1920), {
      width: 1920,
      height: 1080,
    });
    assert.deepEqual(computeWallpaperDimensions(2000, 4000, 1920), {
      width: 960,
      height: 1920,
    });
    assert.deepEqual(computeWallpaperDimensions(0, -10, 1920), {
      width: 1,
      height: 1,
    });
  });

  it("sanitizes photo filenames into compact readable labels", () => {
    assert.equal(sanitizeWallpaperLabel("sunset-sky.jpg"), "sunset sky");
    assert.equal(sanitizeWallpaperLabel("   my   anime  poster.PNG  "), "my anime poster");
    assert.equal(sanitizeWallpaperLabel(""), "Custom photo");
    assert.ok(sanitizeWallpaperLabel("a".repeat(120) + ".webp").length <= 48);
  });
});
