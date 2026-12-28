// ─────────────────────────────────────────────────────────────
//  Post-build Android 7+ WebView & Safari 13+ compatibility audit.
//
//  Verifies that:
//   1. `capacitor.config.ts` declares `android.minWebViewVersion` matching
//      `build.target` and `build.cssTarget` in `vite.config.ts`.
//   2. Every client source file in `src/` (excluding `src/server/`) passes
//      AST-level runtime compatibility checks:
//      - no `Array.prototype.at(-1)`
//      - no unguarded `new ResizeObserver(...)`
//      - no direct `new AbortController(...)` outside `src/lib/browserCompat.ts`
//      - no direct `MediaQueryList.addEventListener("change", ...)` outside
//        `src/lib/browserCompat.ts`
//      - no direct `*.requestFullscreen()` / `*.exitFullscreen()` outside
//        `src/lib/landscape.ts`
//      - no direct `new AudioContext(...)` outside `src/lib/browserCompat.ts`
//      - no direct `*.setPointerCapture()` / `*.releasePointerCapture()` /
//        `*.hasPointerCapture()` outside `src/lib/browserCompat.ts`
//   3. Every emitted JS bundle in `dist/assets/` contains zero syntax features
//      above the configured WebView floor (no `?.`, `??`, `&&=`, `||=`, `??=`,
//      optional catch binding, class fields, private identifiers, static
//      blocks, or BigInt literals).
//   4. Every emitted CSS bundle in `dist/assets/` has zero `@layer` blocks,
//      zero `:is()`/`:where()` selectors, zero unguarded `oklch()`/`oklab()`,
//      zero unguarded `color-mix()` (or opaque `var(...)` fallbacks), zero
//      unexpanded `inset`/`inset-inline`/`inset-block`, `@supports not (...)`
//      fallbacks for `translate:`, `scale:`, `rotate:`, `aspect-ratio:`, and
//      `@container` blocks (with legacy Level 3 `@media` conditions), a `vh`/`vw`
//      fallback before every `dvh`/`svh`/`lvh`/`dvw`/`svw`/`lvw`, and a
//      preceding fallback declaration before every `min()`/`max()`/`clamp()` and `cqi`.
// ─────────────────────────────────────────────────────────────

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as acorn from "acorn";
import postcss from "postcss";
import ts from "typescript";

const ROOT = resolve(import.meta.dirname, "..");
const DIST_ASSETS = join(ROOT, "dist", "assets");
const SRC_DIR = join(ROOT, "src");

const MEDIA_QUERY_NAME_RE = /^(?:mq|mql|media|mediaQuery|.*Query|reducedTransparency)$/i;
const VIEWPORT_UNIT_RE = /\d+(?:\.\d+)?(?:d|s|l)(?:vh|vw)\b/;
const MATH_FN_RE = /\b(?:min|max|clamp)\(/i;
const CQI_UNIT_RE = /\d+(?:\.\d+)?cqi\b/i;
const MEDIA_LEVEL4_RANGE_RE = /[<>]=?|=/;
const CONTAINER_SIZE_FEATURE_RE = /\b(?:(?:min|max)-)?(?:inline|block)-size\b/i;

function walkFiles(dir, predicate, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walkFiles(full, predicate, out);
    } else if (predicate(full)) {
      out.push(full);
    }
  }
  return out;
}

function walkAcornAst(node, visit) {
  if (!node || typeof node !== "object") return;
  visit(node);
  for (const key of Object.keys(node)) {
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) walkAcornAst(item, visit);
    } else if (val && typeof val.type === "string") {
      walkAcornAst(val, visit);
    }
  }
}

function scriptKindFor(filePath) {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (filePath.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (filePath.endsWith(".js") || filePath.endsWith(".mjs")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function unwrapParens(node) {
  let cur = node;
  while (cur && ts.isParenthesizedExpression(cur)) {
    cur = cur.expression;
  }
  return cur;
}

function isMatchMediaCall(node) {
  const expr = unwrapParens(node);
  if (!expr || !ts.isCallExpression(expr)) return false;
  const callee = unwrapParens(expr.expression);
  if (ts.isIdentifier(callee) && callee.text === "matchMedia") return true;
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === "matchMedia") return true;
  return false;
}

function isCalleeNamed(expr, name) {
  const target = unwrapParens(expr);
  if (!target) return false;
  if (ts.isIdentifier(target) && target.text === name) return true;
  if (ts.isPropertyAccessExpression(target) && target.name.text === name) return true;
  return false;
}

function containsTypeofGuard(node, globalName) {
  let found = false;
  function visit(cur) {
    if (found || !cur) return;
    if (
      ts.isTypeOfExpression(cur) &&
      ts.isIdentifier(cur.expression) &&
      cur.expression.text === globalName
    ) {
      found = true;
      return;
    }
    ts.forEachChild(cur, visit);
  }
  visit(node);
  return found;
}

function hasResizeObserverGuard(newExpr) {
  let cur = newExpr;
  while (cur.parent) {
    const parent = cur.parent;
    if (ts.isIfStatement(parent) && parent.thenStatement === cur) {
      if (containsTypeofGuard(parent.expression, "ResizeObserver")) return true;
    }
    if (ts.isConditionalExpression(parent) && (parent.whenTrue === cur || parent.whenFalse === cur)) {
      if (containsTypeofGuard(parent.condition, "ResizeObserver")) return true;
    }
    if (ts.isBinaryExpression(parent) && parent.right === cur) {
      if (containsTypeofGuard(parent.left, "ResizeObserver")) return true;
    }
    if (ts.isBlock(parent) || ts.isSourceFile(parent)) {
      const idx = parent.statements.indexOf(cur);
      if (idx > 0) {
        for (let i = 0; i < idx; i += 1) {
          const stmt = parent.statements[i];
          if (ts.isIfStatement(stmt) && containsTypeofGuard(stmt.expression, "ResizeObserver")) {
            return true;
          }
        }
      }
    }
    cur = parent;
  }
  return false;
}

/**
 * Parses a client TS/TSX/JS/JSX source file with the TypeScript AST and returns
 * an array of compatibility diagnostic strings (`file:line ...`).
 */
export function auditClientSource(code, relPath) {
  const normalizedPath = relPath.replace(/\\/g, "/");
  if (normalizedPath.startsWith("src/server/") || normalizedPath === "src/lib/polyfills.ts") {
    return [];
  }

  const isBrowserCompat = normalizedPath === "src/lib/browserCompat.ts";
  const isLandscape = normalizedPath === "src/lib/landscape.ts";

  const sourceFile = ts.createSourceFile(
    normalizedPath,
    code,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(normalizedPath)
  );

  const lineOf = (node) =>
    sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;

  const matchMediaVars = new Set();
  const diagnostics = [];

  // First pass: collect variables initialized from matchMedia(...)
  function collectMediaVars(node) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      isMatchMediaCall(node.initializer)
    ) {
      matchMediaVars.add(node.name.text);
    }
    ts.forEachChild(node, collectMediaVars);
  }
  collectMediaVars(sourceFile);

  // Second pass: flag unguarded runtime API calls
  function visit(node) {
    // 1. Array.prototype.at(...) (any argument; requires Chrome 92+)
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "at" &&
      node.arguments.length === 1
    ) {
      diagnostics.push(
        `${normalizedPath}:${lineOf(node)} uses .at() (requires Chrome 92+)`
      );
    }

    // 1b. Unpolyfilled ES2019-ES2024 APIs (Chrome 64 floor)
    if (ts.isCallExpression(node)) {
      const callee = unwrapParens(node.expression);
      if (ts.isIdentifier(callee) && callee.text === "structuredClone") {
        diagnostics.push(
          `${normalizedPath}:${lineOf(node)} uses structuredClone() (requires Chrome 98+)`
        );
      } else if (ts.isPropertyAccessExpression(callee)) {
        const method = callee.name.text;
        const recv = unwrapParens(callee.expression);
        if (ts.isIdentifier(recv) && recv.text === "Object" && method === "hasOwn") {
          diagnostics.push(
            `${normalizedPath}:${lineOf(node)} uses Object.hasOwn() (requires Chrome 93+)`
          );
        } else if (ts.isIdentifier(recv) && recv.text === "Promise" && method === "any") {
          diagnostics.push(
            `${normalizedPath}:${lineOf(node)} uses Promise.any() (requires Chrome 85+)`
          );
        } else if (
          method === "findLast" ||
          method === "findLastIndex"
        ) {
          diagnostics.push(
            `${normalizedPath}:${lineOf(node)} uses Array.prototype.${method}() (requires Chrome 97+)`
          );
        } else if (
          method === "toSorted" ||
          method === "toReversed" ||
          method === "toSpliced"
        ) {
          diagnostics.push(
            `${normalizedPath}:${lineOf(node)} uses Array.prototype.${method}() (requires Chrome 110+)`
          );
        }
      }
    }

    // 2. new ResizeObserver(...) without typeof guard
    if (ts.isNewExpression(node) && isCalleeNamed(node.expression, "ResizeObserver")) {
      if (!hasResizeObserverGuard(node)) {
        diagnostics.push(
          `${normalizedPath}:${lineOf(node)} constructs ResizeObserver without a typeof feature guard`
        );
      }
    }

    // 3. new AbortController(...) outside src/lib/browserCompat.ts
    if (
      !isBrowserCompat &&
      ts.isNewExpression(node) &&
      isCalleeNamed(node.expression, "AbortController")
    ) {
      diagnostics.push(
        `${normalizedPath}:${lineOf(node)} constructs AbortController directly — use createAbortController() from src/lib/browserCompat.ts`
      );
    }

    // 4. new AudioContext(...) outside src/lib/browserCompat.ts
    if (
      !isBrowserCompat &&
      ts.isNewExpression(node) &&
      isCalleeNamed(node.expression, "AudioContext")
    ) {
      diagnostics.push(
        `${normalizedPath}:${lineOf(node)} constructs AudioContext directly — use getAudioContextConstructor() from src/lib/browserCompat.ts`
      );
    }

    // 5. Property-access method calls
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const receiver = unwrapParens(node.expression.expression);

      // 5a. MediaQueryList.addEventListener("change", ...)
      if (!isBrowserCompat && method === "addEventListener" && node.arguments.length >= 2) {
        const firstArg = unwrapParens(node.arguments[0]);
        if (firstArg && ts.isStringLiteralLike(firstArg) && firstArg.text === "change") {
          const isMqlReceiver =
            isMatchMediaCall(receiver) ||
            (ts.isIdentifier(receiver) &&
              (matchMediaVars.has(receiver.text) || MEDIA_QUERY_NAME_RE.test(receiver.text))) ||
            (ts.isPropertyAccessExpression(receiver) &&
              MEDIA_QUERY_NAME_RE.test(receiver.name.text));
          if (isMqlReceiver) {
            diagnostics.push(
              `${normalizedPath}:${lineOf(node)} calls MediaQueryList.addEventListener("change") directly — use subscribeMediaQuery() from src/lib/browserCompat.ts`
            );
          }
        }
      }

      // 5b. element.requestFullscreen() / document.exitFullscreen()
      if (!isLandscape && (method === "requestFullscreen" || method === "exitFullscreen")) {
        diagnostics.push(
          `${normalizedPath}:${lineOf(node)} calls ${method}() directly — use src/lib/landscape.ts helpers`
        );
      }

      // 5c. setPointerCapture / releasePointerCapture / hasPointerCapture
      if (
        !isBrowserCompat &&
        (method === "setPointerCapture" ||
          method === "releasePointerCapture" ||
          method === "hasPointerCapture")
      ) {
        diagnostics.push(
          `${normalizedPath}:${lineOf(node)} calls ${method}() directly — use safe pointer capture helpers from src/lib/browserCompat.ts`
        );
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return diagnostics;
}

function findFollowingSupportsFallback(node, expectedParamSubstring) {
  let cursor = node?.next();
  while (cursor && cursor.type === "atrule" && cursor.name === "supports") {
    if (cursor.params.includes(expectedParamSubstring)) return cursor;
    cursor = cursor.next();
  }
  return null;
}

function hasFollowingSupportsFallback(rule, expectedParamSubstring) {
  return Boolean(findFollowingSupportsFallback(rule, expectedParamSubstring));
}

/**
 * Audits a built CSS stylesheet string for WebView / Safari 13 compatibility
 * fallbacks and returns an array of diagnostic strings.
 */
export function auditCssBundle(css, fileLabel = "bundle.css") {
  const root = postcss.parse(css);
  const diagnostics = [];

  let layers = 0;
  let isWhere = 0;
  let unguardedOklch = 0;
  let unguardedColorMix = 0;
  let unexpandedInset = 0;
  let unexpandedLogicalSpacing = 0;
  let unguardedTranslate = 0;
  let unguardedScale = 0;
  let unguardedRotate = 0;
  let unguardedAspectRatio = 0;
  let unguardedViewportUnit = 0;
  let unguardedMathFn = 0;
  let unguardedCqi = 0;
  let unguardedContainer = 0;
  let invalidContainerFallbackMedia = 0;

  root.walkAtRules("layer", () => {
    layers += 1;
  });

  root.walkAtRules("container", (atRule) => {
    if (!atRule.nodes || atRule.nodes.length === 0) return;
    if (!hasFollowingSupportsFallback(atRule, "not (container-type:")) {
      unguardedContainer += 1;
      return;
    }
    const fallbackSupports = findFollowingSupportsFallback(atRule, "not (container-type:");
    fallbackSupports?.walkAtRules("media", (mediaRule) => {
      if (
        MEDIA_LEVEL4_RANGE_RE.test(mediaRule.params) ||
        CONTAINER_SIZE_FEATURE_RE.test(mediaRule.params)
      ) {
        invalidContainerFallbackMedia += 1;
      }
    });
  });

  root.walkRules((rule) => {
    if (/:(?:is|where)\(/.test(rule.selector)) {
      isWhere += 1;
    }
  });

  root.walkDecls((decl) => {
    const parentRule = decl.parent;
    const grandParent = parentRule?.parent;
    const inSupports = grandParent?.type === "atrule" && grandParent.name === "supports";

    if (/\bokl(?:ch|ab)\(/i.test(decl.value)) {
      if (!inSupports) {
        const prev = decl.prev();
        const hasFallback =
          prev?.type === "decl" &&
          prev.prop === decl.prop &&
          !/\bokl(?:ch|ab)\(/i.test(prev.value);
        if (!hasFallback || decl.prop.startsWith("--")) {
          unguardedOklch += 1;
        }
      }
    }

    if (decl.value.includes("color-mix(")) {
      if (inSupports && parentRule?.type === "rule") {
        const prev = grandParent.prev();
        const hasStaticPrev =
          prev?.type === "rule" &&
          prev.selector === parentRule.selector &&
          prev.nodes.some(
            (n) =>
              n.type === "decl" &&
              n.prop === decl.prop &&
              !/^var\(/i.test(n.value.trim()) &&
              !n.value.includes("color-mix(")
          );
        const hasOpaqueVarOverride =
          prev?.type === "rule" &&
          prev.selector === parentRule.selector &&
          prev.nodes.some(
            (n) => n.type === "decl" && n.prop === decl.prop && /^var\(/i.test(n.value.trim())
          );
        if (!hasStaticPrev || hasOpaqueVarOverride) {
          unguardedColorMix += 1;
        }
      } else {
        const prev = decl.prev();
        const hasFallback =
          prev?.type === "decl" &&
          prev.prop === decl.prop &&
          !prev.value.includes("color-mix(");
        if (!hasFallback) {
          unguardedColorMix += 1;
        }
      }
    }

    if (decl.prop === "inset" || decl.prop === "inset-inline" || decl.prop === "inset-block") {
      unexpandedInset += 1;
    }

    if (
      decl.prop === "margin-inline" ||
      decl.prop === "margin-block" ||
      decl.prop === "padding-inline" ||
      decl.prop === "padding-block"
    ) {
      unexpandedLogicalSpacing += 1;
    }

    if (decl.prop === "translate" && decl.value.trim() !== "none") {
      if (!hasFollowingSupportsFallback(parentRule, "not (translate:")) {
        unguardedTranslate += 1;
      }
    }

    if (decl.prop === "scale" && decl.value.trim() !== "none") {
      if (!hasFollowingSupportsFallback(parentRule, "not (scale:")) {
        unguardedScale += 1;
      }
    }

    if (decl.prop === "rotate" && decl.value.trim() !== "none") {
      if (!hasFollowingSupportsFallback(parentRule, "not (rotate:")) {
        unguardedRotate += 1;
      }
    }

    if (decl.prop === "aspect-ratio") {
      const val = decl.value.trim().toLowerCase();
      const isReset =
        val === "auto" ||
        val === "inherit" ||
        val === "initial" ||
        val === "unset" ||
        val === "revert";
      const inAspectSupports = inSupports && grandParent.params.includes("aspect-ratio");
      if (!isReset && !inAspectSupports && !hasFollowingSupportsFallback(parentRule, "not (aspect-ratio:")) {
        unguardedAspectRatio += 1;
      }
    }

    if (VIEWPORT_UNIT_RE.test(decl.value)) {
      const prev = decl.prev();
      const hasFallback =
        prev?.type === "decl" &&
        prev.prop === decl.prop &&
        !VIEWPORT_UNIT_RE.test(prev.value);
      if (!hasFallback) {
        unguardedViewportUnit += 1;
      }
    }

    if (!decl.prop.startsWith("--") && MATH_FN_RE.test(decl.value)) {
      let cursor = decl.prev();
      let hasFallback = false;
      while (cursor?.type === "decl" && cursor.prop === decl.prop) {
        if (!MATH_FN_RE.test(cursor.value)) {
          hasFallback = true;
          break;
        }
        cursor = cursor.prev();
      }
      if (!hasFallback) {
        unguardedMathFn += 1;
      }
    }

    if (!decl.prop.startsWith("--") && CQI_UNIT_RE.test(decl.value)) {
      let cursor = decl.prev();
      let hasFallback = false;
      while (cursor?.type === "decl" && cursor.prop === decl.prop) {
        if (!CQI_UNIT_RE.test(cursor.value)) {
          hasFallback = true;
          break;
        }
        cursor = cursor.prev();
      }
      if (!hasFallback) {
        unguardedCqi += 1;
      }
    }
  });

  if (layers > 0) diagnostics.push(`${fileLabel} still contains ${layers} @layer block(s)`);
  if (isWhere > 0) diagnostics.push(`${fileLabel} still contains ${isWhere} :is()/:where() selector(s)`);
  if (unguardedOklch > 0) diagnostics.push(`${fileLabel} contains ${unguardedOklch} unguarded oklch()/oklab() declaration(s)`);
  if (unguardedColorMix > 0) diagnostics.push(`${fileLabel} contains ${unguardedColorMix} color-mix() declaration(s) without a static fallback`);
  if (unexpandedInset > 0) diagnostics.push(`${fileLabel} contains ${unexpandedInset} unexpanded inset declaration(s)`);
  if (unexpandedLogicalSpacing > 0) diagnostics.push(`${fileLabel} contains ${unexpandedLogicalSpacing} unexpanded logical margin/padding declaration(s)`);
  if (unguardedTranslate > 0) diagnostics.push(`${fileLabel} contains ${unguardedTranslate} translate declaration(s) without a @supports not (translate: 0) fallback`);
  if (unguardedScale > 0) diagnostics.push(`${fileLabel} contains ${unguardedScale} scale declaration(s) without a @supports not (scale: 1) fallback`);
  if (unguardedRotate > 0) diagnostics.push(`${fileLabel} contains ${unguardedRotate} rotate declaration(s) without a @supports not (rotate: 0deg) fallback`);
  if (unguardedAspectRatio > 0) diagnostics.push(`${fileLabel} contains ${unguardedAspectRatio} aspect-ratio declaration(s) without a @supports not (aspect-ratio: ...) fallback`);
  if (unguardedViewportUnit > 0) diagnostics.push(`${fileLabel} contains ${unguardedViewportUnit} dvh/svh/lvh declaration(s) without a vh/vw fallback`);
  if (unguardedMathFn > 0) diagnostics.push(`${fileLabel} contains ${unguardedMathFn} min()/max()/clamp() declaration(s) without a preceding fallback`);
  if (unguardedCqi > 0) diagnostics.push(`${fileLabel} contains ${unguardedCqi} cqi declaration(s) without a static fallback`);
  if (unguardedContainer > 0) diagnostics.push(`${fileLabel} contains ${unguardedContainer} @container block(s) without a @supports not (container-type: ...) fallback`);
  if (invalidContainerFallbackMedia > 0) diagnostics.push(`${fileLabel} contains ${invalidContainerFallbackMedia} @container fallback @media block(s) using Level 4 range syntax or inline-size/block-size features`);

  return diagnostics;
}

export function auditCssString(css, label = "bundle.css") {
  return auditCssBundle(css, label);
}

function runCli() {
  const problems = [];

  // 1. Config alignment: capacitor.config.ts vs vite.config.ts
  const capConfig = readFileSync(join(ROOT, "capacitor.config.ts"), "utf8");
  const viteConfig = readFileSync(join(ROOT, "vite.config.ts"), "utf8");

  const capVersionMatch = /minWebViewVersion\s*:\s*(\d+)/.exec(capConfig);
  const viteVersionMatch = /ANDROID_MIN_WEBVIEW_VERSION\s*=\s*(\d+)/.exec(viteConfig);

  if (!capVersionMatch) {
    problems.push("capacitor.config.ts is missing an explicit android.minWebViewVersion");
  }
  if (!viteVersionMatch) {
    problems.push("vite.config.ts is missing ANDROID_MIN_WEBVIEW_VERSION");
  }
  if (capVersionMatch && viteVersionMatch && capVersionMatch[1] !== viteVersionMatch[1]) {
    problems.push(
      `capacitor.config.ts minWebViewVersion (${capVersionMatch[1]}) does not match vite.config.ts ANDROID_MIN_WEBVIEW_VERSION (${viteVersionMatch[1]})`
    );
  }
  if (!/target\s*:\s*BUILD_TARGETS/.test(viteConfig) || !/cssTarget\s*:\s*BUILD_TARGETS/.test(viteConfig)) {
    problems.push("vite.config.ts must configure both build.target and build.cssTarget using BUILD_TARGETS");
  }

  const minWebView = Number(capVersionMatch?.[1] ?? 64);

  // 2. Client source AST checks (excluding src/server/)
  const sourceFiles = walkFiles(SRC_DIR, (f) => /\.(?:ts|tsx|js|jsx)$/.test(f));
  for (const file of sourceFiles) {
    const rel = file.slice(ROOT.length + 1).replace(/\\/g, "/");
    if (rel.startsWith("src/server/")) continue;
    const content = readFileSync(file, "utf8");
    problems.push(...auditClientSource(content, rel));
  }

  // 3. Built JS bundles: zero syntax above Chrome 64 floor
  const distFiles = readdirSync(DIST_ASSETS);
  const jsFiles = distFiles.filter((f) => f.endsWith(".js"));
  if (jsFiles.length === 0) {
    problems.push("No JS bundles found in dist/assets — run `npm run build` first");
  }

  for (const file of jsFiles) {
    const code = readFileSync(join(DIST_ASSETS, file), "utf8");
    let ast;
    try {
      ast = acorn.parse(code, { ecmaVersion: 2022, sourceType: "module" });
    } catch (error) {
      problems.push(`dist/assets/${file} failed JS parsing: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }

    const forbidden = new Map();
    const record = (label) => forbidden.set(label, (forbidden.get(label) ?? 0) + 1);

    walkAcornAst(ast, (node) => {
      if (node.type === "ChainExpression") record("optional-chaining (?.)");
      if (node.type === "LogicalExpression" && node.operator === "??") record("nullish-coalescing (??)");
      if (node.type === "AssignmentExpression" && (node.operator === "&&=" || node.operator === "||=" || node.operator === "??=")) {
        record(`logical-assignment (${node.operator})`);
      }
      if (node.type === "CatchClause" && node.param === null) record("optional-catch-binding");
      if (node.type === "PropertyDefinition") record("class-field");
      if (node.type === "PrivateIdentifier") record("private-identifier");
      if (node.type === "StaticBlock") record("static-block");
      if (node.type === "Literal" && node.bigint) record("bigint-literal");
    });

    if (forbidden.size > 0) {
      const summary = [...forbidden.entries()].map(([k, count]) => `${k}×${count}`).join(", ");
      problems.push(`dist/assets/${file} contains syntax above Chrome ${minWebView}: ${summary}`);
    }
  }

  // 4. Built CSS bundles: verify compatibility transforms and fallbacks
  const cssFiles = distFiles.filter((f) => f.endsWith(".css"));
  if (cssFiles.length === 0) {
    problems.push("No CSS bundles found in dist/assets — run `npm run build` first");
  }

  for (const file of cssFiles) {
    const css = readFileSync(join(DIST_ASSETS, file), "utf8");
    problems.push(...auditCssBundle(css, `dist/assets/${file}`));
  }

  if (problems.length > 0) {
    console.error("\n✗ Android WebView compatibility audit failed:");
    for (const problem of problems) {
      console.error(`  · ${problem}`);
    }
    process.exit(1);
  }

  console.log(
    `\n✓ WebView compatibility audit passed (floor: Chrome ${minWebView}+, ${jsFiles.length} JS bundles, ${cssFiles.length} CSS bundles)`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli();
}
