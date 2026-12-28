// ─────────────────────────────────────────────────────────────
//  Vercel compiles each TypeScript function to JavaScript and runs it under
//  Node ESM. Unlike Vite/tsx, Node ESM does not resolve extensionless relative
//  imports. A function with `import "./guard"` can therefore fail at module
//  load time—before its handler or error boundary runs—with
//  FUNCTION_INVOCATION_FAILED. Walk the complete runtime graph so this class
//  of deployment-only failure stays covered by the ordinary test suite.
// ─────────────────────────────────────────────────────────────

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");
const ENTRIES = [
  "api/episode.ts",
  "api/health.ts",
  "api/media.ts",
  "api/source.ts",
  "api/android-release.ts",
  "api/themes.ts",
  "api/oauth.ts",
  "api/translate.ts",
  "api/util.ts",
];

/** `import … from "x"`, `import "x"`, `export … from "x"`, `import("x")`. */
function specifiers(source: string): { spec: string; typeOnly: boolean }[] {
  const found: { spec: string; typeOnly: boolean }[] = [];
  const patterns = [
    // `import type { X } from "y"` and `export type { X } from "y"` are erased.
    /^\s*(?:import|export)\s+type\s[^;]*?from\s+["']([^"']+)["']/gm,
    /^\s*import\s+[^;]*?from\s+["']([^"']+)["']/gm,
    /^\s*import\s+["']([^"']+)["']/gm,
    /^\s*export\s+[^;]*?from\s+["']([^"']+)["']/gm,
    /import\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const typeOnly = /^\s*(?:import|export)\s+type\s/.test(match[0]);
      found.push({ spec: match[1], typeOnly });
    }
  }
  return found;
}

/** Resolve a specifier to its TS source, including TS's `.js` substitution. */
function resolveRelative(from: string, spec: string): string | null {
  const base = resolve(dirname(from), spec);
  const sourceBase = base.replace(/\.js$/i, "");
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${sourceBase}.ts`,
    `${sourceBase}.tsx`,
    resolve(base, "index.ts"),
    resolve(sourceBase, "index.ts"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

test("Vercel function runtime imports resolve without aliases or extensionless Node ESM paths", () => {
  const problems: string[] = [];
  const visited = new Set<string>();

  const walk = (file: string, trail: string[]): void => {
    if (visited.has(file)) return;
    visited.add(file);
    const source = readFileSync(file, "utf8");
    for (const { spec, typeOnly } of specifiers(source)) {
      if (typeOnly || spec.startsWith("node:")) continue;
      if (!spec.startsWith(".") && !spec.startsWith("/")) {
        // A bare specifier is a package, plus — and this is the trap — `@/…`.
        if (spec.startsWith("@/")) {
          problems.push(`${[...trail, file].map((item) => item.replace(`${ROOT}/`, "")).join(" → ")} imports alias "${spec}"`);
        }
        continue;
      }

      if (!spec.endsWith(".js")) {
        problems.push(
          `${file.replace(`${ROOT}/`, "")} imports "${spec}" without the .js extension required by Node ESM`
        );
      }
      const target = resolveRelative(file, spec);
      if (!target) {
        problems.push(`${file.replace(`${ROOT}/`, "")} imports "${spec}", which does not exist`);
        continue;
      }
      walk(target, [...trail, file]);
    }
  };

  for (const entry of ENTRIES) walk(resolve(ROOT, entry), []);
  assert.deepEqual(problems, [], `invalid Vercel function imports:\n${problems.join("\n")}`);
  assert.ok(visited.size >= 10, `walked ${visited.size} files — the runtime graph is real`);
});
