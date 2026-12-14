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

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const DIST = resolve(import.meta.dirname, "../dist");
const kb = (bytes) => `${(bytes / 1024).toFixed(1)} kB`;
const gz = (text) => {
  // Cheap estimate; the build already prints exact gzip sizes.
  return Math.round(Buffer.byteLength(text, "utf8") * 0.3);
};

const files = readdirSync(join(DIST, "assets")).map((name) => ({
  name,
  path: join(DIST, "assets", name),
  bytes: statSync(join(DIST, "assets", name)).size,
}));
const html = readFileSync(join(DIST, "index.html"), "utf8");
const entryName = files.find((file) => /^index-.*\.js$/.test(file.name))?.name;
const entry = files.find((file) => file.name === entryName);
const entrySource = entry ? readFileSync(entry.path, "utf8") : "";

/** The chunks the document asks for before anything is clicked. */
const preloaded = [...html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="([^"]+)"/g)].map(
  (match) => match[1]
);
const entryOnly = files.filter((file) => file.name.endsWith(".js") && !preloaded.some((href) => href.includes(file.name)));

console.log("\n── entry payload ──");
console.log(`index.html            ${kb(Buffer.byteLength(html))}`);
if (entry) console.log(`${entry.name.padEnd(22)}${kb(entry.bytes)}  (≈${kb(gz(entrySource))} gzipped)`);
const entryTotal = Buffer.byteLength(html) + (entry?.bytes ?? 0) + files.filter((f) => f.name.endsWith(".css")).reduce((sum, f) => sum + f.bytes, 0);
console.log(`total before first paint  ${kb(entryTotal)}`);

console.log("\n── fetched on demand ──");
for (const file of files.filter((item) => item.name.endsWith(".js") && !item.name.startsWith("index-"))) {
  console.log(`${file.name.padEnd(22)}${kb(file.bytes)}${preloaded.some((href) => href.includes(file.name)) ? "  (preloaded)" : ""}`);
}
for (const file of files.filter((item) => /\.(jpg|png|webp|svg)$/.test(item.name))) {
  console.log(`${file.name.padEnd(22)}${kb(file.bytes)}`);
}

const problems = [];
// 1. The lazy libraries must be *imported*, not contained. A library is
//    correctly split when the entry chunk has a dynamic `import("./hls-…")`
//    for it; it is inlined when the entry chunk carries the library's own
//    code. So: look for the dynamic import of the emitted chunk, and for a
//    payload large enough to be the library itself.
for (const [label, prefix, payloadNeedle] of [
  ["hls.js", "hls-", "manifestLoaded"],
  ["mux.js", "mux-", "mp4-generator"],
]) {
  const chunk = files.find((file) => file.name.startsWith(prefix) && file.name.endsWith(".js"));
  if (!chunk) {
    problems.push(`${label} was not emitted as a separate chunk`);
    continue;
  }
  const lazyImport = new RegExp(`import\\("\\./${chunk.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\)`);
  if (!lazyImport.test(entrySource)) {
    problems.push(`${label} is not behind a dynamic import in the entry chunk`);
  }
  if (entrySource.includes(payloadNeedle)) {
    problems.push(`${label}'s code (${payloadNeedle}) is in the entry chunk as well`);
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
if (Buffer.byteLength(html) > 64 * 1024) {
  problems.push(`index.html is ${kb(Buffer.byteLength(html))}, which means assets are being inlined`);
}
// 4. A lazy chunk should be a real file the browser fetches later.
if (!entryOnly.length) problems.push("no on-demand chunk was emitted — code splitting is off");

if (problems.length) {
  console.error("\n✗ bundle regressions:");
  for (const problem of problems) console.error(`  · ${problem}`);
  process.exit(1);
}

console.log("\n✓ the entry payload is a document plus one chunk; libraries and images load on demand");
