import { useSyncExternalStore } from "react";
import { subscribeMediaQuery } from "@/lib/browserCompat";
import useGlassPreferences from "@/lib/glassPreferences";
import usePlayerSettings from "@/lib/playerSettings";
import {
  readAccessibilitySignals,
  readGraphicsTierContext,
  resolveGraphicsState,
  startLongTaskGovernor,
  type AccessibilitySignals,
  type ResolvedGraphicsState,
} from "@/lib/graphicsTier";

let runtimeDownshifted = false;
let stopGovernor: (() => void) | null = null;
const downshiftListeners = new Set<() => void>();

function subscribeRuntimeDownshift(onChange: () => void): () => void {
  downshiftListeners.add(onChange);
  if (!runtimeDownshifted && !stopGovernor) {
    stopGovernor = startLongTaskGovernor(() => {
      runtimeDownshifted = true;
      stopGovernor = null;
      downshiftListeners.forEach((listener) => listener());
    });
  }
  return () => {
    downshiftListeners.delete(onChange);
    if (downshiftListeners.size === 0 && stopGovernor) {
      stopGovernor();
      stopGovernor = null;
    }
  };
}

function getRuntimeDownshiftSnapshot(): boolean {
  return runtimeDownshifted;
}

const ACCESSIBILITY_QUERIES = [
  "(prefers-reduced-transparency: reduce)",
  "(prefers-contrast: more)",
  "(forced-colors: active)",
  "(prefers-reduced-motion: reduce)",
] as const;

let cachedMask = -1;
let cachedSignals: AccessibilitySignals = {
  reducedTransparency: false,
  contrastMore: false,
  forcedColors: false,
  reducedMotion: false,
};

function readStableAccessibilitySignals(): AccessibilitySignals {
  const next = readAccessibilitySignals();
  const mask =
    (next.reducedTransparency ? 1 : 0) |
    (next.contrastMore ? 2 : 0) |
    (next.forcedColors ? 4 : 0) |
    (next.reducedMotion ? 8 : 0);
  if (mask !== cachedMask) {
    cachedMask = mask;
    cachedSignals = next;
  }
  return cachedSignals;
}

const SERVER_SIGNALS: AccessibilitySignals = {
  reducedTransparency: false,
  contrastMore: false,
  forcedColors: false,
  reducedMotion: false,
};

export function subscribeAccessibility(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const unsubscribes = ACCESSIBILITY_QUERIES.map((q) =>
    subscribeMediaQuery(window.matchMedia(q), onChange)
  );
  return () => {
    unsubscribes.forEach((unsubscribe) => unsubscribe());
  };
}

export function useAccessibilitySignals(): AccessibilitySignals {
  return useSyncExternalStore(
    subscribeAccessibility,
    readStableAccessibilitySignals,
    () => SERVER_SIGNALS
  );
}

export function useResolvedGraphicsState(): ResolvedGraphicsState & {
  accessibility: AccessibilitySignals;
  supportsRefraction: boolean;
} {
  const optics = useGlassPreferences((s) => s.optics);
  const liteGlass = usePlayerSettings((s) => s.performance.liteGlass);
  const graphicsTier = usePlayerSettings((s) => s.performance.graphicsTier);
  const accessibility = useAccessibilitySignals();
  const runtimeDownshift = useSyncExternalStore(
    subscribeRuntimeDownshift,
    getRuntimeDownshiftSnapshot,
    () => false
  );

  const context = readGraphicsTierContext(accessibility, runtimeDownshift);
  const resolved = resolveGraphicsState({
    context,
    tierOverride: graphicsTier,
    liteGlassOverride: liteGlass,
    opticsEnabled: optics,
  });

  return {
    ...resolved,
    accessibility,
    supportsRefraction: context.supportsRefraction,
  };
}
