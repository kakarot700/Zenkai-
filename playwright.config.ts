import { defineConfig } from "@playwright/test";
import { existsSync } from "node:fs";

/**
 * The suite intercepts every request, so it needs real bytes on disk but no
 * server: `tests/browser/app.ts` fulfils `https://otaku.test/` from
 * `dist/index.html`. That only works if `dist` exists, which is the trap — an
 * empty `dist` made every test fail with a file-not-found from the fixture,
 * not from the app. So build first, and say so when it is missing.
 */
const HAS_DIST = existsSync("dist/index.html");

export default defineConfig({
  testDir: "tests/browser",
  // A cancelled keypress or a lost listener is timing-sensitive; one retry on
  // CI separates a flake from a regression.
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  expect: { timeout: 7_000 },
  fullyParallel: true,
  workers: 2,
  timeout: 30_000,
  use: {
    baseURL: "https://otaku.test",
    viewport: { width: 1180, height: 800 },
    reducedMotion: "reduce",
    timezoneId: "UTC",
    launchOptions: { executablePath: process.env.CHROMIUM_PATH },
  },
  // There is no web server to wait for: the fixture owns the origin. This
  // guard replaces the wait, so a stale checkout fails with one clear message.
  globalSetup: HAS_DIST ? undefined : "./tests/browser/missing-build.ts",
});
