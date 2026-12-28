import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncCapacitorWithoutBundledApks } from "../../scripts/sync-capacitor";

test("Capacitor sync excludes APK downloads, aistudio media, web-only PNGs, and jassub WASM/font blobs from Android and restores them", async () => {
  const root = await mkdtemp(join(tmpdir(), "zenkai-cap-sync-"));
  const distRoot = join(root, "dist");
  const webDownloads = join(distRoot, "downloads");
  const webWeights = join(distRoot, "weights");
  const webAssets = join(distRoot, "assets");
  const webAiStudio = join(webAssets, "aistudio");
  const nativeAssets = join(root, "android", "app", "src", "main", "assets", "public");
  const nativeDownloads = join(nativeAssets, "downloads");
  const nativeAiStudio = join(nativeAssets, "assets", "aistudio");
  const webOnlyFiles = [
    ["og.png", "og-image-bytes"],
    ["icon-512.png", "icon-512-bytes"],
    ["icon-maskable-512.png", "icon-maskable-512-bytes"],
    ["apple-touch-icon.png", "apple-touch-icon-bytes"],
  ] as const;
  const jassubAssets = [
    ["jassub-worker-abc123.wasm", "wasm-bytes"],
    ["default-xyz789.woff2", "font-bytes"],
  ] as const;
  try {
    await mkdir(webDownloads, { recursive: true });
    await writeFile(join(webDownloads, "zenkai-2.2.0.apk"), "website apk");
    await mkdir(webWeights, { recursive: true });
    await writeFile(join(webWeights, "hyperres-repvgg-8ch.z4kw.bin"), "z4kw-bytes");
    await mkdir(webAiStudio, { recursive: true });
    await writeFile(join(webAiStudio, "scratch.mp4"), "scratch video");
    for (const [name, content] of webOnlyFiles) {
      await writeFile(join(distRoot, name), content);
    }
    for (const [name, content] of jassubAssets) {
      await writeFile(join(webAssets, name), content);
    }
    await writeFile(join(distRoot, "icon-192.png"), "keep-app-icon");
    await writeFile(join(webAssets, "index-main.js"), "keep-app-bundle");

    await mkdir(nativeDownloads, { recursive: true });
    await writeFile(join(nativeDownloads, "zenkai-old.apk"), "stale embedded apk");
    await mkdir(nativeAiStudio, { recursive: true });
    await writeFile(join(nativeAiStudio, "stale.jpg"), "stale scratch");
    await writeFile(join(nativeAssets, "assets", "old-hashed-bundle.js"), "stale bundle");

    await syncCapacitorWithoutBundledApks({
      root,
      runSync: () => {
        assert.equal(existsSync(webDownloads), false);
        assert.equal(existsSync(webWeights), false);
        assert.equal(existsSync(webAiStudio), false);
        assert.equal(existsSync(nativeAssets), false);
        for (const [name] of webOnlyFiles) {
          assert.equal(existsSync(join(distRoot, name)), false);
        }
        for (const [name] of jassubAssets) {
          assert.equal(existsSync(join(webAssets, name)), false);
        }
        // Non-excluded assets remain available for Capacitor sync
        assert.equal(existsSync(join(distRoot, "icon-192.png")), true);
        assert.equal(existsSync(join(webAssets, "index-main.js")), true);
        return { status: 0 };
      },
    });

    assert.equal(await readFile(join(webDownloads, "zenkai-2.2.0.apk"), "utf8"), "website apk");
    assert.equal(await readFile(join(webWeights, "hyperres-repvgg-8ch.z4kw.bin"), "utf8"), "z4kw-bytes");
    assert.equal(await readFile(join(webAiStudio, "scratch.mp4"), "utf8"), "scratch video");
    for (const [name, content] of webOnlyFiles) {
      assert.equal(await readFile(join(distRoot, name), "utf8"), content);
    }
    for (const [name, content] of jassubAssets) {
      assert.equal(await readFile(join(webAssets, name), "utf8"), content);
    }
    assert.equal(existsSync(nativeAssets), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Capacitor sync restores all excluded web directories, PNGs, and jassub blobs when the sync command fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "zenkai-cap-sync-fail-"));
  const distRoot = join(root, "dist");
  const webDownloads = join(distRoot, "downloads");
  const webAssets = join(distRoot, "assets");
  const webAiStudio = join(webAssets, "aistudio");
  const webOnlyFiles = [
    ["og.png", "keep-og"],
    ["icon-512.png", "keep-512"],
    ["icon-maskable-512.png", "keep-maskable"],
    ["apple-touch-icon.png", "keep-apple"],
  ] as const;
  const jassubAssets = [
    ["jassub-worker-deadbeef.wasm", "keep-wasm"],
    ["default-cafebabe.woff2", "keep-font"],
  ] as const;
  try {
    await mkdir(webDownloads, { recursive: true });
    await writeFile(join(webDownloads, "keep.apk"), "keep me");
    await mkdir(webAiStudio, { recursive: true });
    await writeFile(join(webAiStudio, "keep.jpg"), "keep scratch");
    for (const [name, content] of webOnlyFiles) {
      await writeFile(join(distRoot, name), content);
    }
    for (const [name, content] of jassubAssets) {
      await writeFile(join(webAssets, name), content);
    }
    await assert.rejects(
      syncCapacitorWithoutBundledApks({ root, runSync: () => ({ status: 1 }) }),
      /Capacitor sync failed/
    );
    assert.equal(await readFile(join(webDownloads, "keep.apk"), "utf8"), "keep me");
    assert.equal(await readFile(join(webAiStudio, "keep.jpg"), "utf8"), "keep scratch");
    for (const [name, content] of webOnlyFiles) {
      assert.equal(await readFile(join(distRoot, name), "utf8"), content);
    }
    for (const [name, content] of jassubAssets) {
      assert.equal(await readFile(join(webAssets, name), "utf8"), content);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
