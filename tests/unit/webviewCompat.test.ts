import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import postcss from "postcss";
import {
  convertOklchOrOklabToSrgb,
  expandIsWhereSelectors,
  resolveMathFunctionFallback,
  webviewCompatPostcss,
} from "../../scripts/postcss-webview-compat";
import { auditClientSource, auditCssBundle, auditCssString } from "../../scripts/compat-audit.mjs";
import {
  createAbortController,
  getAudioContextConstructor,
  safeHasPointerCapture,
  safeReleasePointerCapture,
  safeSetPointerCapture,
  subscribeMediaQuery,
} from "../../src/lib/browserCompat";
import capacitorConfig from "../../capacitor.config";
import { ANDROID_MIN_WEBVIEW_VERSION, BUILD_TARGETS } from "../../vite.config";

async function runCompat(css: string): Promise<string> {
  const result = await postcss([webviewCompatPostcss()]).process(css, { from: undefined });
  return result.css;
}

test("capacitor.config.ts android.minWebViewVersion matches vite.config.ts BUILD_TARGETS", () => {
  assert.equal(capacitorConfig.android?.minWebViewVersion, ANDROID_MIN_WEBVIEW_VERSION);
  assert.ok(
    BUILD_TARGETS.includes(`chrome${ANDROID_MIN_WEBVIEW_VERSION}`),
    `BUILD_TARGETS should include chrome${ANDROID_MIN_WEBVIEW_VERSION}`
  );
});

test("PostCSS compat plugin flattens @layer blocks and strips statement-only @layer declarations", async () => {
  const output = await runCompat(`
    @layer theme, base, components, utilities;
    @layer base { body { margin: 0; } }
    @layer components { .glass { position: relative; } }
    @layer utilities { .flex { display: flex; } }
  `);
  assert.equal(/@layer\b/.test(output), false);
  assert.ok(output.indexOf("body") < output.indexOf(".glass"));
  assert.ok(output.indexOf(".glass") < output.indexOf(".flex"));
});

test("PostCSS compat plugin expands :is() and :where() selectors including nested and chained forms", () => {
  assert.equal(
    expandIsWhereSelectors(":is(.glass, .card)::before"),
    ".glass::before, .card::before"
  );
  assert.equal(
    expandIsWhereSelectors(":where(select:is([multiple], [size])) optgroup"),
    "select[multiple] optgroup, select[size] optgroup"
  );
});

test("PostCSS compat plugin converts oklch() custom properties to sRGB with @supports upgrade", async () => {
  const srgb = convertOklchOrOklabToSrgb("oklch(82.8% 0.189 84.429)");
  assert.match(srgb, /^#[0-9a-f]{6}$/);

  const output = await runCompat(`
    :root { --color-amber-400: oklch(82.8% 0.189 84.429); }
  `);
  assert.match(output, /:root\s*\{\s*--color-amber-400:\s*#[0-9a-f]{6}/);
  assert.match(output, /@supports\s*\(color:\s*oklch\(0% 0 0\)\)/);
  assert.match(output, /oklch\(82\.8% 0\.189 84\.429\)/);
});

test("PostCSS compat plugin resolves static rgba() fallbacks for color-mix() rules", async () => {
  const output = await runCompat(`
    :root { --accent: #b6caff; }
    .watch-ep[data-watched="true"] { background: rgba(182, 202, 255, 0.15); background: var(--accent); }
    @supports (color: color-mix(in lab, red, red)) {
      .watch-ep[data-watched="true"] { background: color-mix(in srgb, var(--accent) 15%, transparent); }
    }
    .border-accent { border-color: var(--accent); }
    @supports (color: color-mix(in lab, red, red)) {
      .border-accent { border-color: color-mix(in oklab, var(--accent) 25%, transparent); }
    }
  `);
  assert.doesNotMatch(output, /\.watch-ep\[data-watched="true"\]\s*\{[^}]*background:\s*var\(--accent\)/);
  assert.match(output, /\.border-accent\s*\{\s*border-color:\s*rgba\(182,\s*202,\s*255,\s*0\.25\)/);
});

test("PostCSS compat plugin expands inset shorthands and adds translate and viewport unit fallbacks", async () => {
  const output = await runCompat(`
    .overlay { inset: 0 0 auto; }
    .bar { inset-inline: 12px; }
    .shift { --tw-translate-x: -50%; translate: var(--tw-translate-x)var(--tw-translate-y); }
    .modal { max-height: min(88dvh, 780px); }
    .hero { min-height: 78svh; }
  `);

  assert.doesNotMatch(output, /\binset(?:-inline|-block)?:/);
  assert.match(output, /top:\s*0;\s*right:\s*0;\s*bottom:\s*auto;\s*left:\s*0/);
  assert.match(output, /left:\s*12px;\s*right:\s*12px/);
  assert.match(
    output,
    /@supports not \(translate: 0\)\s*\{\s*\.shift\s*\{\s*transform:\s*translate\(var\(--tw-translate-x, 0\), var\(--tw-translate-y, 0\)\)/
  );
  assert.match(output, /max-height:\s*min\(88vh, 780px\);\s*max-height:\s*min\(88dvh, 780px\)/);
  assert.match(output, /min-height:\s*78vh;\s*min-height:\s*78svh/);
});

test("runtime source files avoid Array.prototype.at(-1) and guard ResizeObserver", () => {
  for (const rel of [
    "../../src/pages/AnimeDetail.tsx",
    "../../src/lib/transport.ts",
    "../../src/lib/themeSongs.ts",
  ]) {
    const src = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.equal(/\.at\(\s*-1\s*\)/.test(src), false, `${rel} should not use .at(-1)`);
  }

  for (const rel of [
    "../../src/lib/liquidOptics.ts",
    "../../src/components/ui.tsx",
    "../../src/components/OtakuPlayer.tsx",
  ]) {
    const src = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.match(src, /typeof\s+ResizeObserver\s*!==\s*["']undefined["']/, `${rel} should guard ResizeObserver`);
  }
});

test("subscribeMediaQuery supports modern addEventListener and legacy Safari 13 addListener", () => {
  const calls: string[] = [];
  const listener = () => {};

  const modernMq = {
    addEventListener(type: "change", fn: (event: MediaQueryListEvent) => void) {
      assert.equal(type, "change");
      assert.equal(fn, listener);
      calls.push("addEventListener");
    },
    removeEventListener(type: "change", fn: (event: MediaQueryListEvent) => void) {
      assert.equal(type, "change");
      assert.equal(fn, listener);
      calls.push("removeEventListener");
    },
  };
  const unsubModern = subscribeMediaQuery(modernMq, listener);
  unsubModern();
  assert.deepEqual(calls, ["addEventListener", "removeEventListener"]);

  const legacyCalls: string[] = [];
  const safari13Mq = {
    addListener(fn: (event: MediaQueryListEvent) => void) {
      assert.equal(fn, listener);
      legacyCalls.push("addListener");
    },
    removeListener(fn: (event: MediaQueryListEvent) => void) {
      assert.equal(fn, listener);
      legacyCalls.push("removeListener");
    },
  };
  const unsubLegacy = subscribeMediaQuery(safari13Mq, listener);
  unsubLegacy();
  assert.deepEqual(legacyCalls, ["addListener", "removeListener"]);

  // Null/unsupported objects return a safe no-op unsubscribe
  assert.doesNotThrow(() => {
    subscribeMediaQuery(null, listener)();
    subscribeMediaQuery({}, listener)();
  });
});

test("createAbortController preserves native AbortController and falls back when absent", () => {
  const nativeCtrl = createAbortController();
  assert.ok(nativeCtrl.signal, "native AbortController should expose a signal");
  assert.equal(nativeCtrl.signal.aborted, false);
  nativeCtrl.abort();
  assert.equal(nativeCtrl.signal.aborted, true);

  const original = globalThis.AbortController;
  try {
    // @ts-expect-error simulating Chrome 64-65 WebView without AbortController
    globalThis.AbortController = undefined;
    const fallbackCtrl = createAbortController();
    assert.equal(fallbackCtrl.signal, undefined);
    assert.doesNotThrow(() => fallbackCtrl.abort());
  } finally {
    globalThis.AbortController = original;
  }
});

test("getAudioContextConstructor resolves AudioContext, webkitAudioContext, or null", () => {
  const g = globalThis as unknown as { window?: Record<string, unknown> };
  const originalWindow = g.window;

  class MockAudioContext {}
  class MockWebkitAudioContext {}

  try {
    g.window = { AudioContext: MockAudioContext };
    assert.equal(getAudioContextConstructor(), MockAudioContext);

    g.window = { webkitAudioContext: MockWebkitAudioContext };
    assert.equal(getAudioContextConstructor(), MockWebkitAudioContext);

    g.window = {};
    assert.equal(getAudioContextConstructor(), null);

    g.window = undefined;
    assert.equal(getAudioContextConstructor(), null);
  } finally {
    g.window = originalWindow;
  }
});

test("pointer capture helpers guard missing methods and catch throwing implementations", () => {
  const captured = new Set<number>();
  const target = {
    setPointerCapture(id: number) {
      captured.add(id);
    },
    hasPointerCapture(id: number) {
      return captured.has(id);
    },
    releasePointerCapture(id: number) {
      captured.delete(id);
    },
  };

  assert.equal(safeSetPointerCapture(target, 7), true);
  assert.equal(safeHasPointerCapture(target, 7), true);
  safeReleasePointerCapture(target, 7);
  assert.equal(safeHasPointerCapture(target, 7), false);

  const throwingTarget = {
    setPointerCapture() {
      throw new Error("InvalidStateError");
    },
    hasPointerCapture() {
      throw new Error("InvalidStateError");
    },
    releasePointerCapture() {
      throw new Error("NotFoundError");
    },
  };

  assert.equal(safeSetPointerCapture(throwingTarget, 1), false);
  assert.equal(safeHasPointerCapture(throwingTarget, 1), false);
  assert.doesNotThrow(() => safeReleasePointerCapture(throwingTarget, 1));
  assert.equal(safeSetPointerCapture(null, 1), false);
  assert.doesNotThrow(() => safeReleasePointerCapture(undefined, 1));
});

test("PostCSS compat plugin emits @supports fallbacks for scale and rotate and composes transforms", async () => {
  const output = await runCompat(`
    .scale-110 { --tw-scale-x: 110%; --tw-scale-y: 110%; scale: var(--tw-scale-x)var(--tw-scale-y); }
    .scale-raw { scale: 1.08; }
    .-rotate-90 { rotate: -90deg; }
    .composed { translate: 10px 20px; rotate: 45deg; scale: 1.2; transform: skewX(5deg); }
  `);

  assert.match(
    output,
    /@supports not \(scale: 1\)\s*\{\s*\.scale-110\s*\{\s*transform:\s*scale\(1\.1\)/
  );
  assert.match(
    output,
    /@supports not \(scale: 1\)\s*\{\s*\.scale-raw\s*\{\s*transform:\s*scale\(1\.08\)/
  );
  assert.match(
    output,
    /@supports not \(rotate: 0deg\)\s*\{\s*\.-rotate-90\s*\{\s*transform:\s*rotate\(-90deg\)/
  );
  assert.match(
    output,
    /@supports not \(translate: 0\)\s*\{\s*\.composed\s*\{\s*transform:\s*translate\(10px, 20px\) rotate\(45deg\) scale\(1\.2\) skewX\(5deg\)/
  );
  assert.match(
    output,
    /@supports not \(scale: 1\)\s*\{\s*\.composed\s*\{\s*transform:\s*translate\(10px, 20px\) rotate\(45deg\) scale\(1\.2\) skewX\(5deg\)/
  );
  assert.match(
    output,
    /@supports not \(rotate: 0deg\)\s*\{\s*\.composed\s*\{\s*transform:\s*translate\(10px, 20px\) rotate\(45deg\) scale\(1\.2\) skewX\(5deg\)/
  );

  assert.deepEqual(auditCssBundle(output, "test.css"), []);
});

test("PostCSS compat plugin emits preceding fallbacks for min(), max(), and clamp()", async () => {
  assert.equal(resolveMathFunctionFallback("clamp(36px, 4.15vw, 60px)"), "4.15vw");
  assert.equal(resolveMathFunctionFallback("min(100%, 177.778vh - 19.5556rem)"), "100%");
  assert.equal(resolveMathFunctionFallback("max(12px, env(safe-area-inset-top, 0px))"), "12px");
  assert.equal(resolveMathFunctionFallback("min(88dvh, 780px)"), "88vh");

  const output = await runCompat(`
    .hero { font-size: clamp(36px, 4.15vw, 60px); }
    .safe { top: max(12px, env(safe-area-inset-top, 0px)); }
    .sheet { max-height: min(88dvh, 780px); }
    .card { width: min(360px, 100% - 36px); }
  `);

  assert.match(output, /font-size:\s*4\.15vw;\s*font-size:\s*clamp\(36px, 4\.15vw, 60px\)/);
  assert.match(output, /top:\s*12px;\s*top:\s*max\(12px, env\(safe-area-inset-top, 0px\)\)/);
  assert.match(
    output,
    /max-height:\s*88vh;\s*max-height:\s*min\(88vh, 780px\);\s*max-height:\s*min\(88dvh, 780px\)/
  );
  assert.match(output, /width:\s*360px;\s*width:\s*min\(360px, 100% - 36px\)/);
  assert.deepEqual(auditCssBundle(output, "test.css"), []);
});

test("AST and CSS compat audit rules catch unguarded client APIs and unfallbacked CSS", () => {
  const badClientCode = `
    export function bad(el: HTMLElement, mq: MediaQueryList) {
      const c = new AbortController();
      mq.addEventListener("change", () => {});
      el.requestFullscreen();
      document.exitFullscreen();
      const ctx = new AudioContext();
      el.setPointerCapture(1);
      return [c, ctx];
    }
  `;
  const problems = auditClientSource(badClientCode, "src/components/BadPlayer.tsx");
  assert.equal(problems.length, 6, `expected 6 diagnostics, got: ${problems.join("; ")}`);
  assert.ok(problems.some((p) => p.includes("src/components/BadPlayer.tsx:3") && p.includes("AbortController")));
  assert.ok(problems.some((p) => p.includes("src/components/BadPlayer.tsx:4") && p.includes("MediaQueryList")));
  assert.ok(problems.some((p) => p.includes("src/components/BadPlayer.tsx:5") && p.includes("requestFullscreen")));
  assert.ok(problems.some((p) => p.includes("src/components/BadPlayer.tsx:6") && p.includes("exitFullscreen")));
  assert.ok(problems.some((p) => p.includes("src/components/BadPlayer.tsx:7") && p.includes("AudioContext")));
  assert.ok(problems.some((p) => p.includes("src/components/BadPlayer.tsx:8") && p.includes("setPointerCapture")));

  // Server files are excluded from browser WebView AST checks
  assert.deepEqual(auditClientSource(badClientCode, "src/server/stream.ts"), []);

  // CSS audit catches unfallbacked scale, rotate, and min/max/clamp
  const cssProblems = auditCssBundle(
    `.a { scale: 1.1; } .b { rotate: 90deg; } .c { width: min(320px, 100%); }`,
    "dist/assets/bad.css"
  );
  assert.equal(cssProblems.length, 3, `expected 3 CSS diagnostics, got: ${cssProblems.join("; ")}`);
  assert.ok(cssProblems.some((p) => p.includes("scale")));
  assert.ok(cssProblems.some((p) => p.includes("rotate")));
  assert.ok(cssProblems.some((p) => p.includes("min()/max()/clamp()")));
});

test("PostCSS compat plugin expands logical margin/padding and adds aspect-ratio and cqi fallbacks", async () => {
  const output = await runCompat(`
    :root { --aspect-video: 16 / 9; }
    .stage { margin-inline: auto; margin-block: 8px 12px; padding-inline: 16px; padding-block: 4px 10px; }
    .video { aspect-ratio: var(--aspect-video); }
    .poster { aspect-ratio: 2 / 3; }
    .landscape { aspect-ratio: auto; }
    .sub { font-size: clamp(13px, 3.15cqi, 38px); }
    .fluid { font-size: 3.15cqi; }
  `);

  assert.doesNotMatch(output, /\b(?:margin|padding)-(?:inline|block):/);
  assert.match(output, /margin-left:\s*auto;\s*margin-right:\s*auto/);
  assert.match(output, /margin-top:\s*8px;\s*margin-bottom:\s*12px/);
  assert.match(output, /padding-left:\s*16px;\s*padding-right:\s*16px/);
  assert.match(output, /padding-top:\s*4px;\s*padding-bottom:\s*10px/);
  assert.match(output, /@supports not \(aspect-ratio: 1 \/ 1\)\s*\{\s*\.video\s*\{\s*padding-bottom:\s*56\.25%/);
  assert.match(output, /@supports not \(aspect-ratio: 1 \/ 1\)\s*\{\s*\.poster\s*\{\s*padding-bottom:\s*150%/);
  assert.doesNotMatch(output, /@supports not \(aspect-ratio: 1 \/ 1\)\s*\{\s*\.landscape/);
  assert.match(output, /font-size:\s*3\.15vw;\s*font-size:\s*clamp\(13px, 3\.15cqi, 38px\)/);
  assert.match(output, /font-size:\s*3\.15vw;\s*font-size:\s*3\.15cqi/);
});

test("auditCssString flags unexpanded logical spacing and unguarded aspect-ratio, min/max/clamp, and cqi", async () => {
  const badProblems = auditCssString(`
    .a { margin-inline: auto; padding-block: 8px; }
    .b { aspect-ratio: 16 / 9; }
    .c { width: min(360px, 100vw - 24px); }
    .d { top: max(10px, env(safe-area-inset-top, 0px)); }
    .e { font-size: clamp(13px, 3.15cqi, 38px); }
  `);

  assert.ok(badProblems.some((p: string) => p.includes("unexpanded logical margin/padding")));
  assert.ok(badProblems.some((p: string) => p.includes("aspect-ratio")));
  assert.ok(badProblems.some((p: string) => p.includes("min()/max()/clamp()")));
  assert.ok(badProblems.some((p: string) => p.includes("cqi")));

  const fixed = await runCompat(`
    .a { margin-inline: auto; padding-block: 8px; }
    .b { aspect-ratio: 16 / 9; }
    .c { width: min(360px, 100vw - 24px); }
    .d { top: max(10px, env(safe-area-inset-top, 0px)); }
    .e { font-size: clamp(13px, 3.15cqi, 38px); }
  `);

  assert.deepEqual(auditCssString(fixed), []);
});

test("PostCSS compat plugin emits @supports media fallbacks for @container range and legacy queries", async () => {
  const input = `
    @container (width >= 520px) {
      .ctrl-prev { display: flex; margin-inline: 4px; }
    }
    @container (width <= 459px) {
      .ctrl-compact { display: none; }
    }
    @container (inline-size >= 680px) {
      .ctrl-vol { display: inline-flex; }
    }
    @container (400px <= width <= 800px) {
      .ctrl-mid { gap: 8px; }
    }
    @container (min-width: 940px) {
      .ctrl-chapter { display: inline-flex; }
    }
    @container (max-inline-size: 640px) {
      .ctrl-narrow { padding-inline: 6px; }
    }
    @container player (width >= 1060px) {
      .ctrl-theater { display: flex; }
    }
    @container sidebar (min-width: 460px) {
      .ctrl-next { display: flex; }
    }
  `;

  const output = await runCompat(input);

  assert.match(
    output,
    /@supports not \(container-type: inline-size\)\s*\{\s*@media \(min-width: 520px\)\s*\{\s*\.ctrl-prev\s*\{\s*display:\s*flex;\s*margin-left:\s*4px;\s*margin-right:\s*4px/
  );
  assert.match(
    output,
    /@supports not \(container-type: inline-size\)\s*\{\s*@media \(max-width: 459px\)\s*\{\s*\.ctrl-compact\s*\{\s*display:\s*none/
  );
  assert.match(
    output,
    /@supports not \(container-type: inline-size\)\s*\{\s*@media \(min-width: 680px\)\s*\{\s*\.ctrl-vol\s*\{\s*display:\s*inline-flex/
  );
  assert.match(
    output,
    /@supports not \(container-type: inline-size\)\s*\{\s*@media \(min-width: 400px\) and \(max-width: 800px\)\s*\{\s*\.ctrl-mid\s*\{\s*gap:\s*8px/
  );
  assert.match(
    output,
    /@supports not \(container-type: inline-size\)\s*\{\s*@media \(min-width: 940px\)\s*\{\s*\.ctrl-chapter\s*\{\s*display:\s*inline-flex/
  );
  assert.match(
    output,
    /@supports not \(container-type: inline-size\)\s*\{\s*@media \(max-width: 640px\)\s*\{\s*\.ctrl-narrow\s*\{\s*padding-left:\s*6px;\s*padding-right:\s*6px/
  );
  // Optional container names (`player`, `sidebar`) must be stripped from emitted @media conditions
  assert.match(
    output,
    /@supports not \(container-type: inline-size\)\s*\{\s*@media \(min-width: 1060px\)\s*\{\s*\.ctrl-theater\s*\{\s*display:\s*flex/
  );
  assert.match(
    output,
    /@supports not \(container-type: inline-size\)\s*\{\s*@media \(min-width: 460px\)\s*\{\s*\.ctrl-next\s*\{\s*display:\s*flex/
  );
  assert.doesNotMatch(output, /@media\s+(?:player|sidebar)\b/);

  // Idempotency: running the plugin a second time must not duplicate @supports fallbacks
  const secondPass = await runCompat(output);
  assert.equal(secondPass, output);

  // Output satisfies auditCssString
  assert.deepEqual(auditCssString(output), []);
});

test("auditCssString flags unguarded @container blocks and invalid Level 4 or inline-size fallback @media rules", () => {
  const rawProblems = auditCssString(`
    @container (width >= 520px) {
      .btn { display: flex; }
    }
  `);
  assert.ok(
    rawProblems.some((p: string) => p.includes("@container")),
    `expected @container diagnostic, got: ${rawProblems.join("; ")}`
  );

  const rangeFallbackProblems = auditCssString(`
    @container (width >= 520px) {
      .btn { display: flex; }
    }
    @supports not (container-type: inline-size) {
      @media (width >= 520px) {
        .btn { display: flex; }
      }
    }
  `);
  assert.ok(
    rangeFallbackProblems.some((p: string) => p.includes("Level 4 range")),
    `expected Level 4 range diagnostic, got: ${rangeFallbackProblems.join("; ")}`
  );

  const inlineSizeFallbackProblems = auditCssString(`
    @container (inline-size >= 520px) {
      .btn { display: flex; }
    }
    @supports not (container-type: inline-size) {
      @media (min-inline-size: 520px) {
        .btn { display: flex; }
      }
    }
  `);
  assert.ok(
    inlineSizeFallbackProblems.some((p: string) => p.includes("inline-size")),
    `expected inline-size diagnostic, got: ${inlineSizeFallbackProblems.join("; ")}`
  );
});

