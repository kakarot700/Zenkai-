import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

interface SyncResult {
  status: number | null;
  error?: Error;
}

interface SyncOptions {
  root?: string;
  runSync?: () => SyncResult;
}

const EXCLUDED_WEB_DIRS = [
  ["downloads"],
  ["assets", "aistudio"],
  ["weights"],
] as const;

const EXCLUDED_WEB_FILES = [
  ["og.png"],
  ["icon-512.png"],
  ["icon-maskable-512.png"],
  ["apple-touch-icon.png"],
] as const;

const EXCLUDED_ASSET_FILE_PATTERNS = [
  /^jassub-worker-.*\.wasm$/,
  /^default-.*\.woff2$/,
] as const;

/**
 * Copy the website bundle into Android without copying non-app directories
 * (versioned APK downloads, scratch media under `assets/aistudio`), web-only
 * PWA/OpenGraph images, or heavy libass WASM/font blobs (`assRenderer.ts`
 * falls back cleanly to `parseAssFallbackCues` on Android).
 * Those paths are parked outside `dist/` during `cap sync android` and
 * restored immediately afterwards, even if the sync fails.
 */
export async function syncCapacitorWithoutBundledApks(options: SyncOptions = {}): Promise<void> {
  const root = resolve(options.root ?? process.cwd());
  const stagingRoot = join(root, ".capacitor-sync-staging");
  const nativeWebAssets = join(root, "android", "app", "src", "main", "assets", "public");

  await rm(stagingRoot, { recursive: true, force: true });
  await rm(nativeWebAssets, { recursive: true, force: true });

  const parkedEntries: Array<{ original: string; parked: string }> = [];
  const parkEntry = async (segments: readonly string[]): Promise<void> => {
    const original = join(root, "dist", ...segments);
    if (existsSync(original)) {
      const parked = join(stagingRoot, ...segments);
      await mkdir(dirname(parked), { recursive: true });
      await rename(original, parked);
      parkedEntries.push({ original, parked });
    }
  };

  try {
    for (const segments of EXCLUDED_WEB_DIRS) {
      await parkEntry(segments);
    }

    for (const segments of EXCLUDED_WEB_FILES) {
      await parkEntry(segments);
    }

    const distAssets = join(root, "dist", "assets");
    if (existsSync(distAssets)) {
      const entries = await readdir(distAssets, { withFileTypes: true });
      for (const entry of entries) {
        if (
          entry.isFile() &&
          EXCLUDED_ASSET_FILE_PATTERNS.some((pattern) => pattern.test(entry.name))
        ) {
          await parkEntry(["assets", entry.name]);
        }
      }
    }

    const result = options.runSync
      ? options.runSync()
      : spawnSync("npx", ["cap", "sync", "android"], {
          cwd: root,
          stdio: "inherit",
          shell: process.platform === "win32",
        });

    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(`Capacitor sync failed (exit code ${String(result.status)})`);
    }
  } finally {
    for (const { original, parked } of parkedEntries) {
      await rm(original, { recursive: true, force: true });
      await mkdir(dirname(original), { recursive: true });
      await rename(parked, original);
    }
    await rm(stagingRoot, { recursive: true, force: true });
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  syncCapacitorWithoutBundledApks().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
