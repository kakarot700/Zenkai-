import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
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

/**
 * Copy the website bundle into Android without copying versioned APK downloads.
 * Those files must remain in the website build, but embedding old APKs inside
 * every Android APK wastes tens of megabytes and serves no native-app purpose.
 */
export async function syncCapacitorWithoutBundledApks(options: SyncOptions = {}): Promise<void> {
  const root = resolve(options.root ?? process.cwd());
  const webDownloads = join(root, "dist", "downloads");
  const parkedDownloads = join(root, ".capacitor-downloads-staging");
  const nativeWebAssets = join(root, "android", "app", "src", "main", "assets", "public");

  await rm(parkedDownloads, { recursive: true, force: true });
  await rm(nativeWebAssets, { recursive: true, force: true });

  let parked = false;
  try {
    if (existsSync(webDownloads)) {
      await rename(webDownloads, parkedDownloads);
      parked = true;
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
    if (parked) {
      await rm(webDownloads, { recursive: true, force: true });
      await mkdir(dirname(webDownloads), { recursive: true });
      await rename(parkedDownloads, webDownloads);
    }
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  syncCapacitorWithoutBundledApks().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
