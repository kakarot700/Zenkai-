import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MAX_CUSTOM_WALLPAPERS,
  canAddCustomWallpaper,
  computeWallpaperDimensions,
  isSupportedWallpaperMime,
  remainingWallpaperSlots,
  resolveActiveWallpaper,
  sanitizeWallpaperLabel,
  type CustomWallpaperItem,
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

  it("enforces the 5-photo custom wallpaper cap and resolves active selections", () => {
    assert.equal(MAX_CUSTOM_WALLPAPERS, 5);
    assert.equal(canAddCustomWallpaper(0), true);
    assert.equal(canAddCustomWallpaper(4), true);
    assert.equal(canAddCustomWallpaper(5), false);
    assert.equal(canAddCustomWallpaper(6), false);

    assert.equal(remainingWallpaperSlots(0), 5);
    assert.equal(remainingWallpaperSlots(3), 2);
    assert.equal(remainingWallpaperSlots(5), 0);
    assert.equal(remainingWallpaperSlots(9), 0);

    const photos: CustomWallpaperItem[] = [
      { id: "wp-1", url: "blob:1", label: "First", createdAt: 100, isObjectUrl: true },
      { id: "wp-2", url: "blob:2", label: "Second", createdAt: 200, isObjectUrl: true },
    ];
    assert.equal(resolveActiveWallpaper([], "wp-1"), null);
    assert.equal(resolveActiveWallpaper(photos, "wp-2")?.id, "wp-2");
    assert.equal(resolveActiveWallpaper(photos, "missing")?.id, "wp-1");
    assert.equal(resolveActiveWallpaper(photos, null)?.id, "wp-1");
  });
});
