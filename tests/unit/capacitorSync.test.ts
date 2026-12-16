import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncCapacitorWithoutBundledApks } from "../../scripts/sync-capacitor";

test("Capacitor sync excludes APK downloads from the Android package and restores the web downloads", async () => {
  const root = await mkdtemp(join(tmpdir(), "zenkai-cap-sync-"));
  const webDownloads = join(root, "dist", "downloads");
  const nativeAssets = join(root, "android", "app", "src", "main", "assets", "public");
  const nativeDownloads = join(nativeAssets, "downloads");
  try {
    await mkdir(webDownloads, { recursive: true });
    await writeFile(join(webDownloads, "zenkai-1.4.0.apk"), "website apk");
    await mkdir(nativeDownloads, { recursive: true });
    await writeFile(join(nativeDownloads, "zenkai-old.apk"), "stale embedded apk");
    await mkdir(join(nativeAssets, "assets"), { recursive: true });
    await writeFile(join(nativeAssets, "assets", "old-hashed-bundle.js"), "stale bundle");

    await syncCapacitorWithoutBundledApks({
      root,
      runSync: () => {
        assert.equal(existsSync(webDownloads), false);
        assert.equal(existsSync(nativeAssets), false);
        return { status: 0 };
      },
    });

    assert.equal(await readFile(join(webDownloads, "zenkai-1.4.0.apk"), "utf8"), "website apk");
    assert.equal(existsSync(nativeAssets), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Capacitor sync restores website downloads when the sync command fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "zenkai-cap-sync-fail-"));
  const webDownloads = join(root, "dist", "downloads");
  try {
    await mkdir(webDownloads, { recursive: true });
    await writeFile(join(webDownloads, "keep.apk"), "keep me");
    await assert.rejects(
      syncCapacitorWithoutBundledApks({ root, runSync: () => ({ status: 1 }) }),
      /Capacitor sync failed/
    );
    assert.equal(await readFile(join(webDownloads, "keep.apk"), "utf8"), "keep me");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
