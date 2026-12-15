import test from "node:test";
import assert from "node:assert/strict";
import {
  GLASS_DEFAULTS,
  WALLPAPER_OPTIONS,
  isGlassWallpaper,
} from "../../src/lib/glassPreferences";

test("wallpaper catalog exposes Harmony, Prism, Obsidian, Tide, Dusk, and Sakura", () => {
  const ids = WALLPAPER_OPTIONS.map((w) => w.id);
  assert.deepEqual(ids, ["harmony", "prism", "obsidian", "tide", "dusk", "sakura"]);
  for (const option of WALLPAPER_OPTIONS) {
    assert.ok(option.label.length > 0);
    assert.ok(option.tagline.length > 0);
    assert.ok(option.swatch.includes("gradient"));
    assert.equal(isGlassWallpaper(option.id), true);
  }
});

test("isGlassWallpaper rejects unknown or malformed values", () => {
  assert.equal(isGlassWallpaper("unknown"), false);
  assert.equal(isGlassWallpaper(""), false);
  assert.equal(isGlassWallpaper(null), false);
  assert.equal(isGlassWallpaper(42), false);
  assert.equal(isGlassWallpaper(GLASS_DEFAULTS.wallpaper), true);
});

test("GLASS_DEFAULTS uses Ultra Clear (0% tint) and Dusk wallpaper", () => {
  assert.equal(GLASS_DEFAULTS.tint, 0);
  assert.equal(GLASS_DEFAULTS.wallpaper, "dusk");
  assert.equal(GLASS_DEFAULTS.optics, true);
  assert.equal(GLASS_DEFAULTS.customWallpaperActive, false);
  assert.equal(GLASS_DEFAULTS.customWallpaperId, null);
});
