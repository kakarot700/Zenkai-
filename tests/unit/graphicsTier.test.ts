import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  detectAndroidWebView,
  detectDeviceGraphicsTier,
  isGraphicsTierPreference,
  resolveGraphicsState,
  type AccessibilitySignals,
  type GraphicsTierContext,
} from "../../src/lib/graphicsTier";
import { subscribeAccessibility } from "../../src/hooks/useGraphicsState";

const NO_A11Y: AccessibilitySignals = {
  reducedTransparency: false,
  contrastMore: false,
  forcedColors: false,
  reducedMotion: false,
};

function makeContext(overrides: Partial<GraphicsTierContext> = {}): GraphicsTierContext {
  return {
    device: {
      cores: 8,
      memoryGb: 8,
      isMobile: false,
      isNativeAndroid: false,
    },
    accessibility: NO_A11Y,
    supportsRefraction: true,
    isAndroidWebView: false,
    ...overrides,
  };
}

test("detectAndroidWebView identifies Android WebView user agents and ignores desktop/normal mobile Chrome", () => {
  assert.equal(
    detectAndroidWebView(
      "Mozilla/5.0 (Linux; Android 14; Pixel 7 Build/UP1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.122 Mobile Safari/537.36"
    ),
    true
  );
  assert.equal(
    detectAndroidWebView(
      "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.122 Mobile Safari/537.36"
    ),
    false
  );
  assert.equal(
    detectAndroidWebView(
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    ),
    false
  );
});

test("detectDeviceGraphicsTier classifies constrained Android/mobile as lite and flagship 8 GB+ Android as balanced", () => {
  // Flagship 8 GB / 8-core Capacitor Android -> balanced (CSS layered glass, optics off)
  assert.equal(
    detectDeviceGraphicsTier(
      makeContext({
        device: { cores: 8, memoryGb: 8, isMobile: true, isNativeAndroid: true },
      })
    ),
    "balanced"
  );

  // Flagship 8 GB / 8-core Android WebView -> balanced
  assert.equal(
    detectDeviceGraphicsTier(
      makeContext({
        device: { cores: 8, memoryGb: 8, isMobile: true, isNativeAndroid: false },
        isAndroidWebView: true,
      })
    ),
    "balanced"
  );

  // 2 GB / 4-core Capacitor Android -> lite
  assert.equal(
    detectDeviceGraphicsTier(
      makeContext({
        device: { cores: 4, memoryGb: 2, isMobile: true, isNativeAndroid: true },
      })
    ),
    "lite"
  );

  // 2 GB / 4-core Android WebView -> lite
  assert.equal(
    detectDeviceGraphicsTier(
      makeContext({
        device: { cores: 4, memoryGb: 2, isMobile: true, isNativeAndroid: false },
        isAndroidWebView: true,
      })
    ),
    "lite"
  );

  // Mid-range 4 GB / 4-core Android -> balanced (never downgraded to lite)
  assert.equal(
    detectDeviceGraphicsTier(
      makeContext({
        device: { cores: 4, memoryGb: 4, isMobile: true, isNativeAndroid: true },
        isAndroidWebView: true,
      })
    ),
    "balanced"
  );

  // 3 GB / 4-core constrained mobile -> lite
  assert.equal(
    detectDeviceGraphicsTier(
      makeContext({
        device: { cores: 4, memoryGb: 3, isMobile: true, isNativeAndroid: true },
      })
    ),
    "lite"
  );

  // <= 2 cores on mobile -> lite
  assert.equal(
    detectDeviceGraphicsTier(
      makeContext({
        device: { cores: 2, memoryGb: 4, isMobile: true, isNativeAndroid: false },
      })
    ),
    "lite"
  );

  // 4 GB / 8-core mid-range mobile -> balanced
  assert.equal(
    detectDeviceGraphicsTier(
      makeContext({
        device: { cores: 8, memoryGb: 4, isMobile: true, isNativeAndroid: false },
      })
    ),
    "balanced"
  );
});

test("liquid-glass.css restores original Liquid Glass tokens, mask-composite/border-area specular rim, and real blur without fake clear-lite/ultra-clear modes", () => {
  const css = readFileSync(new URL("../../src/liquid-glass.css", import.meta.url), "utf8");
  assert.ok(css.includes("--glass-fill: rgba(8, 18, 28, calc(0.208 + var(--liquid-tint) * 0.792));"));
  assert.ok(css.includes("background-clip: border-area;"));
  assert.ok(css.includes("-webkit-mask-composite: xor;"));
  assert.ok(css.includes("mask-composite: exclude;"));
  assert.ok(css.includes("saturate(1.35)"));
  assert.equal(css.includes("clear-lite"), false);
  assert.equal(css.includes("ultra-clear"), false);
  assert.equal(css.includes("Optical Crystal"), false);
});

test("detectDeviceGraphicsTier respects Android native telemetry (RAM, thermalStatus, crossWindowBlurEnabled)", () => {
  // 8 GB flagship Android stays balanced when cool & blur enabled
  assert.equal(
    detectDeviceGraphicsTier(
      makeContext({
        device: { cores: 8, memoryGb: 8, isMobile: true, isNativeAndroid: true },
        androidTelemetry: {
          totalMemBytes: 8 * 1024 ** 3,
          totalMemGb: 8,
          thermalStatus: 0,
          crossWindowBlurEnabled: true,
        },
      })
    ),
    "balanced"
  );

  // Android thermalStatus >= 3 (SEVERE) downgrades to lite
  assert.equal(
    detectDeviceGraphicsTier(
      makeContext({
        device: { cores: 8, memoryGb: 8, isMobile: true, isNativeAndroid: true },
        androidTelemetry: {
          totalMemBytes: 8 * 1024 ** 3,
          totalMemGb: 8,
          thermalStatus: 3,
          crossWindowBlurEnabled: true,
        },
      })
    ),
    "lite"
  );

  // Android crossWindowBlurEnabled === false downgrades to lite
  assert.equal(
    detectDeviceGraphicsTier(
      makeContext({
        device: { cores: 8, memoryGb: 8, isMobile: true, isNativeAndroid: true },
        androidTelemetry: {
          totalMemBytes: 8 * 1024 ** 3,
          totalMemGb: 8,
          thermalStatus: 0,
          crossWindowBlurEnabled: false,
        },
      })
    ),
    "lite"
  );

  // Exact ActivityManager RAM <= 3 GB overrides coarse navigator.deviceMemory
  assert.equal(
    detectDeviceGraphicsTier(
      makeContext({
        device: { cores: 4, memoryGb: 4, isMobile: true, isNativeAndroid: true },
        androidTelemetry: {
          totalMemBytes: 3 * 1024 ** 3,
          totalMemGb: 3,
          thermalStatus: 0,
          crossWindowBlurEnabled: true,
        },
      })
    ),
    "lite"
  );
});

test("detectDeviceGraphicsTier classifies capable mobile as balanced and capable desktop Chromium as full", () => {
  assert.equal(
    detectDeviceGraphicsTier(
      makeContext({
        device: { cores: 8, memoryGb: 8, isMobile: true, isNativeAndroid: false },
      })
    ),
    "balanced"
  );

  assert.equal(detectDeviceGraphicsTier(makeContext()), "full");

  assert.equal(
    detectDeviceGraphicsTier(makeContext({ supportsRefraction: false })),
    "balanced"
  );
});

test("resolveGraphicsState honors auto detection, explicit tier overrides, and liteGlass", () => {
  const lowEndAndroidCtx = makeContext({
    device: { cores: 4, memoryGb: 2, isMobile: true, isNativeAndroid: true },
  });
  const autoAndroid = resolveGraphicsState({
    context: lowEndAndroidCtx,
    tierOverride: "auto",
    liteGlassOverride: false,
    opticsEnabled: true,
  });
  assert.equal(autoAndroid.detectedTier, "lite");
  assert.equal(autoAndroid.tier, "lite");
  assert.equal(autoAndroid.liteActive, true);
  assert.equal(autoAndroid.opticsActive, false);
  assert.equal(autoAndroid.opticsInactiveReason, "lite-mode");

  // Desktop Chromium defaults to full with optics active
  const desktopCtx = makeContext();
  const autoDesktop = resolveGraphicsState({
    context: desktopCtx,
    tierOverride: "auto",
    liteGlassOverride: false,
    opticsEnabled: true,
  });
  assert.equal(autoDesktop.tier, "full");
  assert.equal(autoDesktop.liteActive, false);
  assert.equal(autoDesktop.opticsActive, true);
  assert.equal(autoDesktop.opticsInactiveReason, null);

  // Enabling liteGlass on desktop forces lite mode and disables optics
  const desktopLite = resolveGraphicsState({
    context: desktopCtx,
    tierOverride: "full",
    liteGlassOverride: true,
    opticsEnabled: true,
  });
  assert.equal(desktopLite.tier, "lite");
  assert.equal(desktopLite.liteActive, true);
  assert.equal(desktopLite.opticsActive, false);
  assert.equal(desktopLite.opticsInactiveReason, "lite-mode");

  // Explicit balanced override disables optics without enabling lite mode
  const desktopBalanced = resolveGraphicsState({
    context: desktopCtx,
    tierOverride: "balanced",
    liteGlassOverride: false,
    opticsEnabled: true,
  });
  assert.equal(desktopBalanced.tier, "balanced");
  assert.equal(desktopBalanced.liteActive, false);
  assert.equal(desktopBalanced.opticsActive, false);
  assert.equal(desktopBalanced.opticsInactiveReason, "tier-balanced");
});

test("accessibility preferences always override graphics tiers and disable optics", () => {
  for (const flag of ["reducedTransparency", "contrastMore", "forcedColors"] as const) {
    const resolved = resolveGraphicsState({
      context: makeContext({
        accessibility: { ...NO_A11Y, [flag]: true },
      }),
      tierOverride: "full",
      liteGlassOverride: false,
      opticsEnabled: true,
    });
    assert.equal(resolved.solidAccessibility, true);
    assert.equal(resolved.opticsActive, false);
    assert.equal(resolved.opticsInactiveReason, "accessibility");
  }
});

test("isGraphicsTierPreference validates allowed tier values", () => {
  assert.equal(isGraphicsTierPreference("auto"), true);
  assert.equal(isGraphicsTierPreference("full"), true);
  assert.equal(isGraphicsTierPreference("balanced"), true);
  assert.equal(isGraphicsTierPreference("lite"), true);
  assert.equal(isGraphicsTierPreference("ultra"), false);
  assert.equal(isGraphicsTierPreference(null), false);
});

test("subscribeAccessibility uses addEventListener when present and falls back to addListener/removeListener on Chrome 64-75 WebViews", (t) => {
  const originalWindow = (globalThis as Record<string, unknown>).window;
  t.after(() => {
    if (originalWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = originalWindow;
    }
  });

  // 1. Legacy MediaQueryList (Chrome 64-75 WebView): only addListener / removeListener exist
  let legacyAdded = 0;
  let legacyRemoved = 0;
  (globalThis as Record<string, unknown>).window = {
    matchMedia: () => ({
      matches: false,
      addListener: () => {
        legacyAdded += 1;
      },
      removeListener: () => {
        legacyRemoved += 1;
      },
    }),
  };

  const unsubLegacy = subscribeAccessibility(() => undefined);
  assert.equal(legacyAdded, 4);
  assert.equal(legacyRemoved, 0);
  unsubLegacy();
  assert.equal(legacyRemoved, 4);

  // 2. Modern MediaQueryList: prefers addEventListener / removeEventListener
  let modernAdded = 0;
  let modernRemoved = 0;
  (globalThis as Record<string, unknown>).window = {
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {
        modernAdded += 1;
      },
      removeEventListener: () => {
        modernRemoved += 1;
      },
      addListener: () => {
        throw new Error("should not call deprecated addListener when addEventListener exists");
      },
      removeListener: () => {
        throw new Error("should not call deprecated removeListener when removeEventListener exists");
      },
    }),
  };

  const unsubModern = subscribeAccessibility(() => undefined);
  assert.equal(modernAdded, 4);
  unsubModern();
  assert.equal(modernRemoved, 4);
});
