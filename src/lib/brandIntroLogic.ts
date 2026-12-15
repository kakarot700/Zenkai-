// ─────────────────────────────────────────────────────────────
//  Pure launch-intro gating & choreography helpers
//  Decoupled from React/DOM so every web + Android cold-launch
//  condition is unit-tested deterministically.
// ─────────────────────────────────────────────────────────────

export const INTRO_STORAGE_KEY = "zenkai-intro-seen-v2";

export interface IntroGateParams {
  forcePlay: boolean;
  isAndroidApp: boolean;
  pathname: string;
  search: string;
  hash: string;
  reducedMotion: boolean;
  hasPlayedInMemory: boolean;
  seenInSessionStorage: boolean;
}

/**
 * Determines whether the theatrical Zenkai launch opening screen should play.
 *
 * - Inside the Android APK, uses an in-memory per-process flag so EVERY cold
 *   app launch plays the opening animation (even if Android WebView restores
 *   sessionStorage), while internal route changes never replay it.
 * - On the web, plays once per browser session unless bypassed by `?autostart=1`,
 *   direct `/watch` deep links, or `prefers-reduced-motion: reduce`.
 */
export function shouldPlayBrandIntro(params: IntroGateParams): boolean {
  if (params.forcePlay) return true;
  if (params.search.includes("autostart=1") || params.hash.includes("autostart=1")) {
    return false;
  }
  if (/^\/(watch|play)(\/|$)/.test(params.pathname)) {
    return false;
  }
  if (params.reducedMotion) {
    return false;
  }
  if (params.isAndroidApp) {
    return !params.hasPlayedInMemory;
  }
  return !params.hasPlayedInMemory && !params.seenInSessionStorage;
}

export interface IntroTimelineState {
  /** 0..1 smooth emergence curve for the 3D Z emblem */
  reveal: number;
  /** Gentle cinematic push-in scale */
  scale: number;
  /** Orbiting key-light angle in radians */
  orbitAngle: number;
  /** 0..1 specular diagonal caustic progress (-1 when idle) */
  causticProgress: number;
  /** 0..1 intensity of the top-right diamond corner star flare */
  topRightFlare: number;
  /** 0..1 intensity of the bottom-left diamond corner star flare */
  bottomLeftFlare: number;
  /** 0..1 ambient dual-rim aura intensity */
  auraIntensity: number;
}

const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));
const easeOutCubic = (t: number): number => 1 - Math.pow(1 - clamp01(t), 3);
const smoothBell = (t: number, center: number, halfWidth: number): number => {
  const d = Math.abs(t - center) / halfWidth;
  if (d >= 1) return 0;
  return Math.pow(Math.cos((d * Math.PI) / 2), 2);
};

/**
 * Pure frame evaluator for the 2.75s theatrical opening choreography.
 */
export function evaluateIntroFrame(tSec: number): IntroTimelineState {
  const t = Math.max(0, tSec);
  const reveal = easeOutCubic(t / 0.62);
  // Subtle cinematic push-in: 0.88 -> 1.0 during reveal, then slow 1.0 -> 1.05 drift
  const scale = 0.88 + 0.12 * reveal + Math.min(0.055, t * 0.019);
  // Slow studio key-light orbit around the chrome Z
  const orbitAngle = t * 1.15 - 0.55;
  // Two graceful specular caustic sweeps across the facets
  const sweep1 = t >= 0.32 && t <= 1.52 ? (t - 0.32) / 1.2 : -1;
  const sweep2 = t >= 1.72 && t <= 2.72 ? (t - 1.72) / 1.0 : -1;
  const causticProgress = sweep1 >= 0 ? sweep1 : sweep2;

  // Anamorphic 4-point corner star glints synchronized with the orbiting light
  const topRightFlare =
    Math.max(
      smoothBell(t, 0.92, 0.52),
      smoothBell(t, 2.15, 0.55) * 0.88
    ) * reveal;
  const bottomLeftFlare =
    Math.max(
      smoothBell(t, 1.38, 0.55) * 0.92,
      smoothBell(t, 2.48, 0.45) * 0.7
    ) * reveal;

  const auraIntensity = reveal * (0.78 + 0.22 * Math.sin(t * 2.1));

  return {
    reveal,
    scale,
    orbitAngle,
    causticProgress,
    topRightFlare,
    bottomLeftFlare,
    auraIntensity,
  };
}
