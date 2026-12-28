// ─────────────────────────────────────────────────────────────
//  Device-Tiered Graphics & Liquid Glass Capability Resolver
//
//  Pure module (zero React dependency) so unit tests exercise
//  every device profile, Android WebView, override, and
//  accessibility combination deterministically.
// ─────────────────────────────────────────────────────────────

import { readDeviceProfile, type DeviceProfile } from "./downloadSpeed.js";
import { supportsBackdropRefraction } from "./liquidOptics.js";

export type GraphicsTier = "full" | "balanced" | "lite";
export type GraphicsTierPreference = "auto" | GraphicsTier;

export type OpticsInactiveReason =
  | "accessibility"
  | "lite-mode"
  | "tier-balanced"
  | "user-disabled"
  | "unsupported"
  | null;

export interface AccessibilitySignals {
  reducedTransparency: boolean;
  contrastMore: boolean;
  forcedColors: boolean;
  reducedMotion: boolean;
}

export interface WebGlGpuProfile {
  hasWebGl2: boolean;
  maxTextureSize: number;
  softwareRenderer: boolean;
  renderer?: string;
}

export {
  classifyMobileGpuRenderer,
  type MobileGpuClass,
  type MobileGpuClassification,
} from "./mobileGpuClassifier.js";

export interface AndroidNativeTelemetry {
  totalMemBytes?: number;
  totalMemGb?: number;
  /** Android API 29+ PowerManager thermal status (0=NONE .. 6=SHUTDOWN; >=3 SEVERE). */
  thermalStatus?: number;
  /** Android API 30+ PowerManager.getThermalHeadroom(10) (0.0..1.0+; lower/closer to 1.0 depends on API; note: Android returns 0.0 cool .. 1.0 severe throttling threshold, where >= 0.85 is hot and >= 1.0 is severe, OR remaining headroom when < 1.0). */
  thermalHeadroom?: number;
  /** Android API 31+ WindowManager.isCrossWindowBlurEnabled(). */
  crossWindowBlurEnabled?: boolean;
}

export interface GraphicsTierContext {
  device: DeviceProfile;
  accessibility: AccessibilitySignals;
  supportsRefraction: boolean;
  /** True when running inside Android System WebView (even outside Capacitor). */
  isAndroidWebView?: boolean;
  /** Optional WebGL GPU capability probe (software renderer / WebGL2 / texture size). */
  gpu?: WebGlGpuProfile | null;
  /** Optional display pixel ratio (e.g. 2x/3x Retina iOS/flagship displays). */
  devicePixelRatio?: number;
  /** True when the runtime long-task governor detected sustained main-thread jank. */
  runtimeDownshift?: boolean;
  /** Optional adaptive device governor level (thermal/battery/memory/dropped-frame pressure). */
  governorLevel?: "unrestricted" | "conserve" | "strict" | "critical";
  /** Optional native Android HW telemetry injected by MainActivity.java. */
  androidTelemetry?: AndroidNativeTelemetry | null;
}

export interface ResolveGraphicsInput {
  context: GraphicsTierContext;
  tierOverride: GraphicsTierPreference;
  /** Explicit legacy/player-settings liteGlass toggle. */
  liteGlassOverride: boolean;
  /** User's optical refraction toggle from glassPreferences. */
  opticsEnabled: boolean;
}

export interface ResolvedGraphicsState {
  /** Automatically detected tier for this hardware (before user overrides). */
  detectedTier: GraphicsTier;
  /** Effective graphics tier after applying explicit user choices. */
  tier: GraphicsTier;
  /** True when constrained lite tier is active (real blur preserved, heavy optics/samplers off). */
  liteActive: boolean;
  /** True when live SVG displacement filters and optics observers should run. */
  opticsActive: boolean;
  /** True when OS accessibility requires solid/non-transparent materials. */
  solidAccessibility: boolean;
  /** True when OS prefers reduced motion. */
  reducedMotion: boolean;
  /** Explains why optics are inactive, or null when active. */
  opticsInactiveReason: OpticsInactiveReason;
}

const VALID_TIER_PREFERENCES = new Set<string>(["auto", "full", "balanced", "lite"]);

export function isGraphicsTierPreference(value: unknown): value is GraphicsTierPreference {
  return typeof value === "string" && VALID_TIER_PREFERENCES.has(value);
}

/** Detect Android System WebView from the User-Agent string. */
export function detectAndroidWebView(userAgent = ""): boolean {
  if (!userAgent || !/Android/i.test(userAgent)) return false;
  return /;\s*wv\)/i.test(userAgent) || /Version\/\d+\.\d+.*Chrome/i.test(userAgent);
}

/** Safely read accessibility media queries in browser or Node environments. */
export function readAccessibilitySignals(): AccessibilitySignals {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return {
      reducedTransparency: false,
      contrastMore: false,
      forcedColors: false,
      reducedMotion: false,
    };
  }
  return {
    reducedTransparency: window.matchMedia("(prefers-reduced-transparency: reduce)").matches,
    contrastMore: window.matchMedia("(prefers-contrast: more)").matches,
    forcedColors: window.matchMedia("(forced-colors: active)").matches,
    reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  };
}

let cachedGpuProfile: WebGlGpuProfile | null | undefined;

/**
 * Lightweight one-shot WebGL capability probe.
 * Identifies WebGL2 support, max texture size, and software rasterizers
 * (SwiftShader / llvmpipe / Basic Render) without retaining a WebGL context.
 */
export function probeWebGlCapabilities(): WebGlGpuProfile | null {
  if (cachedGpuProfile !== undefined) return cachedGpuProfile;
  if (typeof document === "undefined") {
    cachedGpuProfile = null;
    return null;
  }
  try {
    const canvas = document.createElement("canvas");
    const gl2 = canvas.getContext("webgl2", { failIfMajorPerformanceCaveat: false }) as
      | WebGL2RenderingContext
      | null;
    const gl =
      gl2 ??
      (canvas.getContext("webgl", { failIfMajorPerformanceCaveat: false }) as
        | WebGLRenderingContext
        | null);
    if (!gl) {
      cachedGpuProfile = { hasWebGl2: false, maxTextureSize: 0, softwareRenderer: false };
      return cachedGpuProfile;
    }
    const maxTextureSize = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 0;
    let renderer = "";
    try {
      const ext = gl.getExtension("WEBGL_debug_renderer_info");
      if (ext) {
        renderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) ?? "");
      }
    } catch {
      // Extension blocked by privacy settings
    }
    const softwareRenderer = /swiftshader|llvmpipe|software|basic render|mesa offscreen/i.test(
      renderer
    );
    try {
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    } catch {
      // ignore cleanup error
    }
    cachedGpuProfile = {
      hasWebGl2: Boolean(gl2),
      maxTextureSize,
      softwareRenderer,
      renderer: renderer || undefined,
    };
    return cachedGpuProfile;
  } catch {
    cachedGpuProfile = null;
    return null;
  }
}

export const LONG_TASK_WINDOW_MS = 1_000;
export const LONG_TASK_THRESHOLD_COUNT = 4;

/** Pure helper: returns true when >= threshold long-task timestamps fall inside the trailing windowMs. */
export function evaluateLongTaskWindow(
  timestamps: readonly number[],
  nowMs: number,
  windowMs = LONG_TASK_WINDOW_MS,
  threshold = LONG_TASK_THRESHOLD_COUNT
): boolean {
  let count = 0;
  const cutoff = nowMs - windowMs;
  for (let i = timestamps.length - 1; i >= 0; i -= 1) {
    if (timestamps[i] >= cutoff) count += 1;
    else break;
  }
  return count >= threshold;
}

/**
 * Chrome 64+ safe PerformanceObserver ("longtask") governor.
 * Watches for sustained main-thread jank (>= 4 long tasks > 50ms within 1s)
 * and fires `onDownshift` once, then disconnects to incur zero ongoing overhead.
 */
export function startLongTaskGovernor(
  onDownshift: () => void,
  options: { windowMs?: number; threshold?: number } = {}
): () => void {
  if (typeof window === "undefined" || typeof PerformanceObserver === "undefined") {
    return () => {};
  }
  const windowMs = options.windowMs ?? LONG_TASK_WINDOW_MS;
  const threshold = options.threshold ?? LONG_TASK_THRESHOLD_COUNT;
  const timestamps: number[] = [];
  let triggered = false;
  let observer: PerformanceObserver | null = null;

  try {
    observer = new PerformanceObserver((list) => {
      if (triggered) return;
      const entries = list.getEntries();
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i];
        if (entry.duration > 50) {
          const ts = entry.startTime + entry.duration;
          timestamps.push(ts);
          if (timestamps.length > threshold * 4) {
            timestamps.splice(0, timestamps.length - threshold * 2);
          }
          if (evaluateLongTaskWindow(timestamps, ts, windowMs, threshold)) {
            triggered = true;
            observer?.disconnect();
            observer = null;
            onDownshift();
            return;
          }
        }
      }
    });
    observer.observe({ entryTypes: ["longtask"] });
  } catch {
    // Browsers without longtask support (Safari/Firefox) gracefully no-op
    observer = null;
  }

  return () => {
    triggered = true;
    try {
      observer?.disconnect();
    } catch {
      // ignore disconnect error
    }
    observer = null;
  };
}

/** Read optional native Android hardware telemetry injected by MainActivity.java. */
export function readAndroidNativeTelemetry(): AndroidNativeTelemetry | null {
  if (typeof window === "undefined") return null;
  const raw = (window as Window & { __ZENKAI_ANDROID_TELEMETRY__?: AndroidNativeTelemetry })
    .__ZENKAI_ANDROID_TELEMETRY__;
  if (!raw || typeof raw !== "object") return null;
  const totalMemBytes =
    typeof raw.totalMemBytes === "number" && Number.isFinite(raw.totalMemBytes)
      ? raw.totalMemBytes
      : undefined;
  const totalMemGb =
    typeof raw.totalMemGb === "number" && Number.isFinite(raw.totalMemGb)
      ? raw.totalMemGb
      : totalMemBytes !== undefined
        ? totalMemBytes / (1024 * 1024 * 1024)
        : undefined;
  return {
    totalMemBytes,
    totalMemGb,
    thermalStatus:
      typeof raw.thermalStatus === "number" && Number.isFinite(raw.thermalStatus)
        ? raw.thermalStatus
        : undefined,
    thermalHeadroom:
      typeof raw.thermalHeadroom === "number" && Number.isFinite(raw.thermalHeadroom) && raw.thermalHeadroom >= 0
        ? raw.thermalHeadroom
        : undefined,
    crossWindowBlurEnabled:
      typeof raw.crossWindowBlurEnabled === "boolean"
        ? raw.crossWindowBlurEnabled
        : undefined,
  };
}

/** Read current runtime device, WebView, refraction, GPU, and accessibility context. */
export function readGraphicsTierContext(
  accessibility: AccessibilitySignals = readAccessibilitySignals(),
  runtimeDownshift = false
): GraphicsTierContext {
  const device = readDeviceProfile();
  const ua = typeof navigator !== "undefined" && typeof navigator.userAgent === "string"
    ? navigator.userAgent
    : "";
  const dpr =
    typeof window !== "undefined" && typeof window.devicePixelRatio === "number"
      ? window.devicePixelRatio
      : undefined;
  return {
    device,
    accessibility,
    supportsRefraction: supportsBackdropRefraction(),
    isAndroidWebView: detectAndroidWebView(ua),
    gpu: probeWebGlCapabilities(),
    devicePixelRatio: dpr,
    runtimeDownshift,
    androidTelemetry: readAndroidNativeTelemetry(),
  };
}

function downshiftTier(tier: GraphicsTier): GraphicsTier {
  if (tier === "full") return "balanced";
  if (tier === "balanced") return "lite";
  return "lite";
}

/**
 * Multi-signal hardware graphics tier classifier:
 * - Native Android telemetry (`totalMemGb`, API 29+ `thermalStatus`, API 31+ `crossWindowBlurEnabled`)
 * - Mobile / Android where `deviceMemory` is reported (note: Android Chrome/WebView
 *   caps `navigator.deviceMemory` at 4 GB even on 6–12 GB phones):
 *     - `cores <= 2 || effectiveMemoryGb <= 2` or (`cores <= 4 && effectiveMemoryGb <= 3`) -> `lite`
 *       (still keeps real `backdrop-filter` Liquid Glass via sub-res chrome + pre-blurred Glass Window cards)
 *     - 4 GB+ Android / capable mobile -> `balanced` (real Liquid Glass, no SVG optics)
 * - Mobile where `deviceMemory` is NOT reported (`memoryGbKnown === false`, e.g. iOS Safari / WebKit):
 *     uses CPU cores, WebGL2 / texture size, and display DPR so modern iPhones/iPads classify
 *     as `balanced` instead of being misclassified as `lite`.
 * - Capable desktop Chromium -> `full` (real Liquid Glass + chrome-only live SVG optics)
 * - Desktop without SVG backdrop refraction -> `balanced`
 * - Runtime long-task jank (`runtimeDownshift`) or severe thermal throttling steps down smoothly.
 */
export function detectDeviceGraphicsTier(ctx: GraphicsTierContext): GraphicsTier {
  const isAndroidContainer = Boolean(ctx.device.isNativeAndroid || ctx.isAndroidWebView);
  const telemetry = ctx.androidTelemetry ?? null;
  const effectiveMemoryGb =
    typeof telemetry?.totalMemGb === "number" && telemetry.totalMemGb > 0
      ? telemetry.totalMemGb
      : ctx.device.memoryGb;
  const effectiveMemoryKnown =
    typeof telemetry?.totalMemGb === "number" && telemetry.totalMemGb > 0
      ? true
      : ctx.device.memoryGbKnown;

  let tier: GraphicsTier;

  if (isAndroidContainer || ctx.device.isMobile) {
    if (effectiveMemoryKnown === false) {
      const strongGpu = Boolean(
        ctx.gpu && !ctx.gpu.softwareRenderer && (ctx.gpu.hasWebGl2 || ctx.gpu.maxTextureSize >= 4096)
      );
      const retinaDisplay = typeof ctx.devicePixelRatio === "number" && ctx.devicePixelRatio >= 2;
      const capableCpu = ctx.device.cores >= 4;
      tier =
        !ctx.gpu?.softwareRenderer && capableCpu && (strongGpu || retinaDisplay || ctx.device.cores >= 6)
          ? "balanced"
          : "lite";
    } else if (ctx.device.cores <= 2 || effectiveMemoryGb <= 2) {
      tier = "lite";
    } else if (ctx.device.cores <= 4 && effectiveMemoryGb <= 3) {
      tier = "lite";
    } else if (telemetry && telemetry.crossWindowBlurEnabled === false) {
      tier = "lite";
    } else {
      tier = "balanced";
    }
  } else {
    tier = ctx.supportsRefraction ? "full" : "balanced";
  }

  // Android API 29+ thermal throttling: >= 3 (THERMAL_STATUS_SEVERE) forces lite;
  // == 2 (THERMAL_STATUS_MODERATE) steps down one tier.
  // Android API 30+ getThermalHeadroom(10): 1.0 = severe throttling threshold,
  // >= 0.95 forces lite, >= 0.80 steps down one tier.
  if (typeof telemetry?.thermalStatus === "number") {
    if (telemetry.thermalStatus >= 3) {
      return "lite";
    }
    if (telemetry.thermalStatus >= 2) {
      tier = downshiftTier(tier);
    }
  }
  if (typeof telemetry?.thermalHeadroom === "number" && telemetry.thermalHeadroom >= 0) {
    if (telemetry.thermalHeadroom >= 0.95) {
      return "lite";
    }
    if (telemetry.thermalHeadroom >= 0.80) {
      tier = downshiftTier(tier);
    }
  }

  if (ctx.governorLevel === "critical") {
    return "lite";
  }
  if (ctx.governorLevel === "strict" || ctx.runtimeDownshift) {
    return downshiftTier(tier);
  }
  if (ctx.governorLevel === "conserve" && tier === "full") {
    return "balanced";
  }
  return tier;
}

/**
 * Combine hardware detection, explicit user tier/liteGlass overrides,
 * optics preference, and system accessibility rules.
 *
 * Accessibility preferences (reduced-transparency, contrast: more, forced-colors)
 * always take precedence over graphics tiers for optics suppression.
 */
export function resolveGraphicsState(input: ResolveGraphicsInput): ResolvedGraphicsState {
  const { context, tierOverride, liteGlassOverride, opticsEnabled } = input;
  const detectedTier = detectDeviceGraphicsTier(context);
  const solidAccessibility =
    context.accessibility.reducedTransparency ||
    context.accessibility.contrastMore ||
    context.accessibility.forcedColors;

  let tier: GraphicsTier;
  if (liteGlassOverride) {
    tier = "lite";
  } else if (tierOverride === "auto") {
    tier = detectedTier;
  } else {
    tier = tierOverride;
  }

  const liteActive = tier === "lite";

  let opticsActive = false;
  let opticsInactiveReason: OpticsInactiveReason = null;

  if (solidAccessibility) {
    opticsInactiveReason = "accessibility";
  } else if (liteActive) {
    opticsInactiveReason = "lite-mode";
  } else if (tier !== "full") {
    opticsInactiveReason = "tier-balanced";
  } else if (!context.supportsRefraction) {
    opticsInactiveReason = "unsupported";
  } else if (!opticsEnabled) {
    opticsInactiveReason = "user-disabled";
  } else {
    opticsActive = true;
    opticsInactiveReason = null;
  }

  return {
    detectedTier,
    tier,
    liteActive,
    opticsActive,
    solidAccessibility,
    reducedMotion: context.accessibility.reducedMotion,
    opticsInactiveReason,
  };
}
