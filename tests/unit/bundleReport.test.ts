import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const SCRIPT = resolve("scripts/bundle-report.mjs");

async function createValidFixture(root: string): Promise<{ distDir: string; publicDir: string }> {
  const distDir = join(root, "dist");
  const assetsDir = join(distDir, "assets");
  const publicDir = join(root, "public");
  const downloadsDir = join(publicDir, "downloads");

  await mkdir(assetsDir, { recursive: true });
  await mkdir(downloadsDir, { recursive: true });

  await writeFile(join(distDir, "index.html"), "<!doctype html><html><body></body></html>");
  await writeFile(
    join(assetsDir, "index-abc.js"),
    'export async function load(){ await import("./hls-111.js"); }'
  );
  await writeFile(
    join(assetsDir, "remuxWorker-333.js"),
    'export async function start(){ await import("./mux-222.js"); }'
  );
  await writeFile(join(assetsDir, "hls-111.js"), "export const hls = 'manifestLoaded';");
  await writeFile(join(assetsDir, "mux-222.js"), "export const mux = 'mp4-generator';");
  await writeFile(
    join(assetsDir, "WatchAnime-444.js"),
    'export const loadSheet = () => import("./DownloadSheet-555.js"); export const loadAss = () => import("./assRenderer-666.js");'
  );
  await writeFile(
    join(assetsDir, "DownloadSheet-555.js"),
    'export default function DownloadSheet(){ return "Save the episode itself"; }'
  );
  await writeFile(
    join(assetsDir, "assRenderer-666.js"),
    'export const ass = "jassub-worker";'
  );
  await writeFile(join(assetsDir, "zenkai_logo_obsidian_1797161398315-aaa.webp"), Buffer.alloc(6 * 1024));
  await writeFile(join(assetsDir, "aot-bbb.webp"), Buffer.alloc(40 * 1024));

  await writeFile(join(downloadsDir, "zenkai-1.4.2.apk"), "apk");
  await writeFile(
    join(publicDir, "android-release.json"),
    JSON.stringify({ apkFileName: "zenkai-1.4.2.apk" })
  );

  return { distDir, publicDir };
}

function runBundleReport(distDir: string, publicDir: string) {
  return spawnSync(process.execPath, [SCRIPT, "--dist", distDir, "--public", publicDir], {
    encoding: "utf8",
  });
}

test("bundle-report passes when images, aistudio, and APK count stay within budget", async () => {
  const root = await mkdtemp(join(tmpdir(), "zenkai-bundle-ok-"));
  try {
    const { distDir, publicDir } = await createValidFixture(root);
    const result = runBundleReport(distDir, publicDir);
    assert.equal(result.status, 0, result.stderr);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bundle-report fails when an oversized brand logo or poster image is added", async () => {
  const root = await mkdtemp(join(tmpdir(), "zenkai-bundle-img-"));
  try {
    const { distDir, publicDir } = await createValidFixture(root);
    await writeFile(
      join(distDir, "assets", "zenkai_logo_obsidian_1797161398315-aaa.webp"),
      Buffer.alloc(35 * 1024)
    );
    await writeFile(join(distDir, "assets", "huge-poster.jpg"), Buffer.alloc(310 * 1024));

    const result = runBundleReport(distDir, publicDir);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /brand logo/);
    assert.match(result.stderr, /static image huge-poster\.jpg/);
    assert.match(result.stderr, /total static poster images/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bundle-report fails when extra APKs or aistudio scratch media exist", async () => {
  const root = await mkdtemp(join(tmpdir(), "zenkai-bundle-apk-"));
  try {
    const { distDir, publicDir } = await createValidFixture(root);
    await writeFile(join(publicDir, "downloads", "zenkai-1.4.1.apk"), "old apk");
    await mkdir(join(publicDir, "assets", "aistudio"), { recursive: true });
    await writeFile(join(publicDir, "assets", "aistudio", "scratch.mp4"), "junk");

    const result = runBundleReport(distDir, publicDir);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /public\/downloads\/ contains 2 APKs/);
    assert.match(result.stderr, /public\/assets\/aistudio must not exist/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bundle-report entryTotal includes preloaded vendor JS and only CSS linked in index.html", async () => {
  const root = await mkdtemp(join(tmpdir(), "zenkai-bundle-entry-"));
  try {
    const { distDir, publicDir } = await createValidFixture(root);
    const assetsDir = join(distDir, "assets");
    await writeFile(
      join(distDir, "index.html"),
      '<!doctype html><html><head><link rel="modulepreload" href="/assets/vendor-react-123.js"><link rel="stylesheet" href="/assets/index-111.css"><script type="module" src="/assets/index-abc.js"></script></head><body></body></html>'
    );
    await writeFile(join(assetsDir, "vendor-react-123.js"), "x".repeat(10 * 1024));
    await writeFile(join(assetsDir, "index-111.css"), "y".repeat(4 * 1024));
    await writeFile(join(assetsDir, "driver-999.css"), "z".repeat(20 * 1024));

    const { auditBundle } = await import(SCRIPT);
    const report = auditBundle({ distDir, publicDir });
    assert.equal(report.problems.length, 0);
    assert.deepEqual(
      report.preloadedJsFiles.map((f: { name: string }) => f.name),
      ["vendor-react-123.js"]
    );
    assert.deepEqual(
      report.entryCssFiles.map((f: { name: string }) => f.name),
      ["index-111.css"]
    );
    assert.ok(
      report.entryTotal < 20 * 1024,
      `expected lazy driver CSS to be excluded from entryTotal, got ${report.entryTotal}`
    );
    assert.ok(
      report.entryTotal >= 14 * 1024,
      `expected preloaded vendor JS + linked CSS in entryTotal, got ${report.entryTotal}`
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bundle-report fails when duplicate mux-*.js chunks or non-worker mux references exist", async () => {
  const root = await mkdtemp(join(tmpdir(), "zenkai-bundle-mux-"));
  try {
    const { distDir, publicDir } = await createValidFixture(root);
    const assetsDir = join(distDir, "assets");
    await writeFile(join(assetsDir, "mux-999.js"), "export const mux = 'mp4-generator';");
    await writeFile(
      join(assetsDir, "index-abc.js"),
      'export async function load(){ await import("./hls-111.js"); await import("./mux-222.js"); }'
    );

    const result = runBundleReport(distDir, publicDir);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /mux\.js was emitted as 2 duplicate chunks/);
    assert.match(result.stderr, /must only be referenced by remuxWorker-\*\.js/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bundle-report fails when WatchAnime statically imports DownloadSheet", async () => {
  const root = await mkdtemp(join(tmpdir(), "zenkai-bundle-watch-"));
  try {
    const { distDir, publicDir } = await createValidFixture(root);
    const assetsDir = join(distDir, "assets");
    await writeFile(
      join(assetsDir, "WatchAnime-444.js"),
      'import DownloadSheet from "./DownloadSheet-555.js"; export const ui = DownloadSheet;'
    );

    const result = runBundleReport(distDir, publicDir);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /WatchAnime-444\.js statically imports DownloadSheet-555\.js/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
