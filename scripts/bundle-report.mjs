// ─────────────────────────────────────────────────────────────
//  What a visitor actually downloads, and what they do not.
//
//  The point of this script is a number a review can compare. The build used
//  to emit one 3.19 MB HTML file: five posters as base64 plus `hls.js` and
//  `mux.js` — both documented as "loaded on demand" — inlined into the first
//  payload. Nothing failed; the app was just slow on exactly the phones the
//  download sheet spends pages trying to help.
//
//  So: print the entry payload, then *assert* that the lazy libraries are not
//  in it and that the images are not data URIs. A regression here is silent
//  everywhere else.
// ─────────────────────────────────────────────────────────────

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const DEFAULT_ROOT = resolve(import.meta.dirname, "..");

export const BUNDLE_BUDGETS = {
  maxHtmlBytes: 64 * 1024,
  maxEntryRawBytes: 784 * 1024,
  maxEntryGzipBytes: 180 * 1024,
  maxBrandLogoBytes: 30 * 1024,
  maxStaticImageBytes: 100 * 1024,
  maxFallbackPostersTotalBytes: 300 * 1024,
  maxPublicDownloadApks: 1,
};

const kb = (bytes) => `${(bytes / 1024).toFixed(1)} kB`;
const gz = (bufOrText) => {
  const buf = typeof bufOrText === "string" ? Buffer.from(bufOrText, "utf8") : bufOrText;
  return gzipSync(buf, { level: 9 }).byteLength;
};

export function auditBundle({
  distDir = resolve(DEFAULT_ROOT, "dist"),
  publicDir = resolve(DEFAULT_ROOT, "public"),
  budgets = BUNDLE_BUDGETS,
} = {}) {
  const assetsDir = join(distDir, "assets");
  const files = readdirSync(assetsDir)
    .map((name) => {
      const fullPath = join(assetsDir, name);
      const stat = statSync(fullPath);
      return { name, path: fullPath, bytes: stat.size, isFile: stat.isFile() };
    })
    .filter((entry) => entry.isFile);

  const html = readFileSync(join(distDir, "index.html"), "utf8");
  const entryHref = html.match(/<script[^>]+type="module"[^>]+src="([^"]+)"/)?.[1];
  const entryName =
    (entryHref
      ? files.find((file) => entryHref.endsWith(`/assets/${file.name}`) || entryHref.endsWith(file.name))?.name
      : undefined) ?? files.find((file) => /^index-.*\.js$/.test(file.name))?.name;
  const entry = files.find((file) => file.name === entryName);
  const entrySource = entry ? readFileSync(entry.path, "utf8") : "";

  /** The chunks and stylesheets the document asks for before anything is clicked. */
  const preloaded = [...html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="([^"]+)"/g)].map(
    (match) => match[1]
  );
  const linkedCss = [...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/g)].map(
    (match) => match[1]
  );
  const preloadedJsFiles = files.filter(
    (file) =>
      file.name.endsWith(".js") &&
      file.name !== entryName &&
      preloaded.some((href) => href.includes(file.name))
  );
  const entryCssFiles = files.filter(
    (file) => file.name.endsWith(".css") && linkedCss.some((href) => href.includes(file.name))
  );
  const entryTotal =
    Buffer.byteLength(html) +
    (entry?.bytes ?? 0) +
    preloadedJsFiles.reduce((sum, file) => sum + file.bytes, 0) +
    entryCssFiles.reduce((sum, file) => sum + file.bytes, 0);
  const entryGzipTotal =
    gz(html) +
    (entry ? gz(readFileSync(entry.path)) : 0) +
    preloadedJsFiles.reduce((sum, file) => sum + gz(readFileSync(file.path)), 0) +
    entryCssFiles.reduce((sum, file) => sum + gz(readFileSync(file.path)), 0);

  const entryOnly = files.filter(
    (file) =>
      file.name.endsWith(".js") &&
      file.name !== entryName &&
      !preloaded.some((href) => href.includes(file.name))
  );

  const jsChunks = files
    .filter((file) => file.name.endsWith(".js"))
    .map((file) => ({
      ...file,
      source: readFileSync(file.path, "utf8"),
    }));

  const problems = [];
  // 1. The lazy libraries must be *imported*, not contained in the entry chunk.
  //    A library is correctly split when an emitted chunk dynamically imports
  //    `./<chunk.name>` and the entry chunk does not carry the library's code.
  for (const [label, prefix, payloadNeedle] of [
    ["hls.js", "hls-", "manifestLoaded"],
    ["mux.js", "mux-", "mp4-generator"],
    ["assRenderer", "assRenderer-", "jassub-worker"],
  ]) {
    const matchingChunks = files.filter((file) => file.name.startsWith(prefix) && file.name.endsWith(".js"));
    if (matchingChunks.length === 0) {
      problems.push(`${label} was not emitted as a separate chunk`);
      continue;
    }
    if (label === "mux.js" && matchingChunks.length > 1) {
      problems.push(
        `mux.js was emitted as ${matchingChunks.length} duplicate chunks (${matchingChunks.map((f) => f.name).join(", ")}); expected exactly 1 worker-owned chunk`
      );
    }
    const chunk = matchingChunks[0];
    const escapedName = chunk.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const lazyImport = new RegExp(`import\\("\\./${escapedName}"\\)`);
    const dynamicImporters = jsChunks.filter(
      (candidate) => candidate.name !== chunk.name && lazyImport.test(candidate.source)
    );
    if (!dynamicImporters.length) {
      problems.push(`${label} is not behind a dynamic import in any emitted chunk`);
    }
    if (label === "mux.js") {
      const nonWorkerReferrers = jsChunks.filter(
        (candidate) =>
          candidate.name !== chunk.name &&
          !/^remuxWorker-.*\.js$/.test(candidate.name) &&
          candidate.source.includes(chunk.name)
      );
      if (nonWorkerReferrers.length > 0) {
        problems.push(
          `mux.js (${chunk.name}) must only be referenced by remuxWorker-*.js, but is referenced by ${nonWorkerReferrers.map((f) => f.name).join(", ")}`
        );
      }
    }
    if (entrySource.includes(payloadNeedle)) {
      problems.push(`${label}'s code (${payloadNeedle}) is in the entry chunk as well`);
    }
  }

  // 1b. WatchAnime must lazy-load DownloadSheet instead of statically importing or inlining it.
  const watchAnimeChunk = jsChunks.find((file) => /^WatchAnime-.*\.js$/.test(file.name));
  if (watchAnimeChunk) {
    const downloadSheetChunk = jsChunks.find((file) => /^DownloadSheet-.*\.js$/.test(file.name));
    if (!downloadSheetChunk) {
      problems.push("DownloadSheet was not emitted as a separate lazy chunk for WatchAnime");
    } else {
      const escapedSheet = downloadSheetChunk.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const staticImportRe = new RegExp(`(?:from|import)\\s*["']\\./${escapedSheet}["']`);
      const dynamicImportRe = new RegExp(`import\\("\\./${escapedSheet}"\\)`);
      if (staticImportRe.test(watchAnimeChunk.source)) {
        problems.push(
          `${watchAnimeChunk.name} statically imports ${downloadSheetChunk.name}; DownloadSheet must be lazy-loaded`
        );
      }
      if (!dynamicImportRe.test(watchAnimeChunk.source)) {
        problems.push(
          `${watchAnimeChunk.name} does not dynamically import ${downloadSheetChunk.name}`
        );
      }
    }
    if (watchAnimeChunk.source.includes("Save the episode itself")) {
      problems.push(`${watchAnimeChunk.name} bundles DownloadSheet UI code instead of lazy-loading it`);
    }
  }

  // 2. Photographs must be files, not base64 in the document or the JS. The
  //    favicon and the web-app manifest are legitimately inline in index.html;
  //    anything counted here is an inlined image asset.
  //    A *payload* is a base64 body, not the `data:image/` scheme check that the
  //    URL validator legitimately performs.
  const inlineImages = (entrySource.match(/data:image\/[a-z+]+;base64,[A-Za-z0-9+/=]{256,}/g) ?? [])
    .length;
  if (inlineImages > 0) problems.push(`${inlineImages} images are inlined as data: URIs in the entry chunk`);

  // 3. The document itself should be a document, not a bundle.
  if (Buffer.byteLength(html) > budgets.maxHtmlBytes) {
    problems.push(`index.html is ${kb(Buffer.byteLength(html))}, which means assets are being inlined`);
  }

  // 3b. Entry payload before first paint budgets (raw and exact gzip).
  const maxEntryRawBytes = budgets.maxEntryRawBytes ?? BUNDLE_BUDGETS.maxEntryRawBytes;
  const maxEntryGzipBytes = budgets.maxEntryGzipBytes ?? BUNDLE_BUDGETS.maxEntryGzipBytes;
  if (entryTotal > maxEntryRawBytes) {
    problems.push(
      `entry payload before first paint is ${kb(entryTotal)} raw (budget: ${kb(maxEntryRawBytes)})`
    );
  }
  if (entryGzipTotal > maxEntryGzipBytes) {
    problems.push(
      `entry payload before first paint is ${kb(entryGzipTotal)} gzipped (budget: ${kb(maxEntryGzipBytes)})`
    );
  }

  // 4. A lazy chunk should be a real file the browser fetches later.
  if (!entryOnly.length) problems.push("no on-demand chunk was emitted — code splitting is off");

  // 5. Reject unreferenced AI Studio scratch media in both public/ and dist/.
  for (const [label, dir] of [
    ["public/assets/aistudio", join(publicDir, "assets", "aistudio")],
    ["dist/assets/aistudio", join(distDir, "assets", "aistudio")],
  ]) {
    if (existsSync(dir)) {
      problems.push(`${label} must not exist (dead scratch media bloats web and APK bundles)`);
    }
  }

  // 6. Static raster image budgets (brand logo and fallback posters).
  const rasterImages = files.filter((file) => /\.(jpg|jpeg|png|webp)$/i.test(file.name));
  let fallbackPostersBytes = 0;
  for (const image of rasterImages) {
    if (/zenkai_logo/i.test(image.name)) {
      if (image.bytes > budgets.maxBrandLogoBytes) {
        problems.push(
          `brand logo ${image.name} is ${kb(image.bytes)} (budget: ${kb(budgets.maxBrandLogoBytes)})`
        );
      }
    } else {
      fallbackPostersBytes += image.bytes;
    }
    if (image.bytes > budgets.maxStaticImageBytes) {
      problems.push(
        `static image ${image.name} is ${kb(image.bytes)} (budget: ${kb(budgets.maxStaticImageBytes)})`
      );
    }
  }
  if (fallbackPostersBytes > budgets.maxFallbackPostersTotalBytes) {
    problems.push(
      `total static poster images are ${kb(fallbackPostersBytes)} (budget: ${kb(budgets.maxFallbackPostersTotalBytes)})`
    );
  }

  // 7. public/downloads/ must keep only the single active release APK.
  const downloadsDir = join(publicDir, "downloads");
  const apkFiles = existsSync(downloadsDir)
    ? readdirSync(downloadsDir)
        .filter((name) => name.toLowerCase().endsWith(".apk"))
        .sort()
    : [];
  if (apkFiles.length > budgets.maxPublicDownloadApks) {
    problems.push(
      `public/downloads/ contains ${apkFiles.length} APKs (${apkFiles.join(", ")}); max allowed is ${budgets.maxPublicDownloadApks}`
    );
  }
  const manifestPath = join(publicDir, "android-release.json");
  if (existsSync(manifestPath) && apkFiles.length === 1) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (typeof manifest.apkFileName === "string" && apkFiles[0] !== manifest.apkFileName) {
        problems.push(
          `public/downloads/${apkFiles[0]} does not match public/android-release.json (${manifest.apkFileName})`
        );
      }
    } catch {
      problems.push("public/android-release.json is not valid JSON");
    }
  }

  return {
    files,
    html,
    entry,
    entryName,
    entrySource,
    preloaded,
    preloadedJsFiles,
    entryCssFiles,
    entryTotal,
    entryGzipTotal,
    apkFiles,
    fallbackPostersBytes,
    problems,
  };
}

function parseCliArgs(argv) {
  let distDir = resolve(DEFAULT_ROOT, "dist");
  let publicDir = resolve(DEFAULT_ROOT, "public");
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--dist" && argv[i + 1]) {
      distDir = resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === "--public" && argv[i + 1]) {
      publicDir = resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { distDir, publicDir };
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  const { distDir, publicDir } = parseCliArgs(process.argv.slice(2));
  const {
    files,
    html,
    entry,
    entryName,
    entrySource,
    preloaded,
    preloadedJsFiles,
    entryCssFiles,
    entryTotal,
    entryGzipTotal,
    apkFiles,
    fallbackPostersBytes,
    problems,
  } = auditBundle({ distDir, publicDir });

  console.log("\n── entry payload ──");
  console.log(`index.html            ${kb(Buffer.byteLength(html))}  (${kb(gz(html))} gzipped)`);
  if (entry) console.log(`${entry.name.padEnd(22)}${kb(entry.bytes)}  (${kb(gz(entrySource))} gzipped)`);
  for (const file of preloadedJsFiles) {
    console.log(`${file.name.padEnd(22)}${kb(file.bytes)}  (preloaded, ${kb(gz(readFileSync(file.path)))} gzipped)`);
  }
  for (const file of entryCssFiles) {
    console.log(`${file.name.padEnd(22)}${kb(file.bytes)}  (stylesheet, ${kb(gz(readFileSync(file.path)))} gzipped)`);
  }
  console.log(
    `total before first paint  ${kb(entryTotal)} raw / ${kb(entryGzipTotal)} gzipped (budget: ${kb(BUNDLE_BUDGETS.maxEntryRawBytes)} raw / ${kb(BUNDLE_BUDGETS.maxEntryGzipBytes)} gzipped)`
  );

  console.log("\n── fetched on demand ──");
  for (const file of files.filter((item) => item.name.endsWith(".js") && item.name !== entryName)) {
    console.log(
      `${file.name.padEnd(22)}${kb(file.bytes)}${preloaded.some((href) => href.includes(file.name)) ? "  (preloaded)" : ""}`
    );
  }
  for (const file of files.filter((item) => /\.(jpg|jpeg|png|webp|svg)$/i.test(item.name))) {
    console.log(`${file.name.padEnd(22)}${kb(file.bytes)}`);
  }

  console.log("\n── asset & APK budgets ──");
  console.log(
    `static posters total  ${kb(fallbackPostersBytes)} / ${kb(BUNDLE_BUDGETS.maxFallbackPostersTotalBytes)}`
  );
  console.log(
    `public/downloads APKs ${apkFiles.length} / ${BUNDLE_BUDGETS.maxPublicDownloadApks}${apkFiles.length ? ` (${apkFiles.join(", ")})` : ""}`
  );

  if (problems.length) {
    console.error("\n✗ bundle regressions:");
    for (const problem of problems) console.error(`  · ${problem}`);
    process.exit(1);
  }

  console.log("\n✓ the entry payload is a document plus one chunk; libraries, images, and APK budgets pass");
}
