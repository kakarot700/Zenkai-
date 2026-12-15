// ─────────────────────────────────────────────────────────────
//  Spotlight Coach-Mark Tour & First-Visit Contextual Tooltips
//
//  Pure, unit-testable onboarding state & step definitions:
//  - Uses `has_seen_onboarding` in localStorage so the launch
//    spotlight tour runs only once (unless replayed from Settings).
//  - Keeps launch walkthrough under 5 steps per screen with crisp
//    <= 2-line tooltip descriptions and an always-visible Skip action.
//  - Stores per-tab contextual tooltip flags separately so secondary
//    features explain themselves only on first visit to that screen.
// ─────────────────────────────────────────────────────────────

export const ONBOARDING_FLAG_KEY = "has_seen_onboarding";
export const CONTEXTUAL_TIP_PREFIX = "zenkai.tip.";

export type SpotlightStepId = "search" | "navigation" | "appearance" | "controls";
export type ContextualTipId = "watch" | "settings" | "schedule" | "mylist" | "browse";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface SpotlightStepSpec {
  id: SpotlightStepId;
  /** CSS selector targeted on desktop / default viewports. */
  selector: string;
  /** Optional alternate selector for mobile viewports (< 768px). */
  mobileSelector?: string;
  title: string;
  /** Short copy kept under two concise lines for a clean coach-mark card. */
  description: string;
  side: "top" | "bottom" | "left" | "right";
  mobileSide?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
}

export interface ContextualTipSpec {
  id: ContextualTipId;
  title: string;
  description: string;
}

/** 4 focused Spotlight Coach Marks on the Home screen (< 5 steps). */
export const HOME_SPOTLIGHT_STEPS: readonly SpotlightStepSpec[] = [
  {
    id: "search",
    selector: '[data-tour="home-search"]',
    title: "Instant & Voice Search",
    description: "Type any anime title or tap the mic for hands-free voice search.",
    side: "bottom",
    align: "center",
  },
  {
    id: "navigation",
    selector: '[data-tour="nav-sections"]',
    mobileSelector: '[data-tour="mobile-dock"]',
    title: "Explore & Track",
    description: "Jump between Browse, airing Schedule, Seasons, and your Library.",
    side: "bottom",
    mobileSide: "top",
    align: "center",
  },
  {
    id: "appearance",
    selector: '[data-tour="nav-appearance"]',
    title: "Liquid Glass & 5 Wallpapers",
    description: "Tune glass clarity or upload up to 5 custom photo wallpapers.",
    side: "bottom",
    align: "end",
  },
  {
    id: "controls",
    selector: '[data-tour="nav-profile"]',
    title: "Settings & Replay Tutorial",
    description: "Open Subtitle Studio, alerts, backups, or replay this guide anytime.",
    side: "bottom",
    align: "end",
  },
];

/** Non-blocking contextual tooltips shown once per secondary tab/screen. */
export const CONTEXTUAL_TIPS: Record<ContextualTipId, ContextualTipSpec> = {
  watch: {
    id: "watch",
    title: "Seamless Playback",
    description: "Switch servers or SUB / DUB anytime — your playback spot stays synced.",
  },
  settings: {
    id: "settings",
    title: "Make Zenkai Yours",
    description: "Style live subtitles, alerts, and up to 5 custom photo wallpapers.",
  },
  schedule: {
    id: "schedule",
    title: "Episode Alerts",
    description: "Tap the bell on any airing show to get notified when episodes drop.",
  },
  mylist: {
    id: "mylist",
    title: "Private Local Library",
    description: "Track Watching, Completed, and Plan lists — saved right on this device.",
  },
  browse: {
    id: "browse",
    title: "Smart Filters",
    description: "Mix genres, formats, and sorting to uncover your next favorite anime.",
  },
};

export function hasSeenOnboarding(storage?: StorageLike | null): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(ONBOARDING_FLAG_KEY) === "true";
  } catch {
    return false;
  }
}

export function setHasSeenOnboarding(seen: boolean, storage?: StorageLike | null): void {
  if (!storage) return;
  try {
    storage.setItem(ONBOARDING_FLAG_KEY, seen ? "true" : "false");
  } catch {
    /* ignore storage quota or private-mode errors */
  }
}

export function isAutostartSearch(search = ""): boolean {
  if (!search) return false;
  try {
    const query = search.startsWith("?") ? search : `?${search}`;
    return new URLSearchParams(query).get("autostart") === "1";
  } catch {
    return false;
  }
}

export function shouldLaunchSpotlightTour(params: {
  pathname: string;
  search?: string;
  storage?: StorageLike | null;
  forceOpen?: boolean;
}): boolean {
  if (params.forceOpen) return true;
  if (params.pathname !== "/" && params.pathname !== "") return false;
  if (isAutostartSearch(params.search)) return false;
  return !hasSeenOnboarding(params.storage);
}

export interface ResolvedSpotlightStep {
  id: SpotlightStepId;
  selector: string;
  title: string;
  description: string;
  side: "top" | "bottom" | "left" | "right";
  align: "start" | "center" | "end";
}

/**
 * Picks responsive selectors (mobile vs desktop) and filters to targets
 * currently rendered in the layout so coach marks never point at hidden nodes.
 */
export function resolveSpotlightSteps(
  steps: readonly SpotlightStepSpec[],
  isMobile: boolean,
  isSelectorVisible: (selector: string) => boolean
): ResolvedSpotlightStep[] {
  const resolved: ResolvedSpotlightStep[] = [];
  for (const step of steps) {
    const primary = isMobile && step.mobileSelector ? step.mobileSelector : step.selector;
    const fallback = isMobile && step.mobileSelector ? step.selector : null;
    const selector = isSelectorVisible(primary)
      ? primary
      : fallback && isSelectorVisible(fallback)
        ? fallback
        : null;
    if (!selector) continue;
    resolved.push({
      id: step.id,
      selector,
      title: step.title,
      description: step.description,
      side: isMobile && step.mobileSide ? step.mobileSide : step.side,
      align: step.align ?? "center",
    });
  }
  return resolved;
}

export function contextualTipKey(tipId: ContextualTipId): string {
  return `${CONTEXTUAL_TIP_PREFIX}${tipId}`;
}

export function hasSeenContextualTip(
  tipId: ContextualTipId,
  storage?: StorageLike | null
): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(contextualTipKey(tipId)) === "true";
  } catch {
    return false;
  }
}

export function markContextualTipSeen(
  tipId: ContextualTipId,
  storage?: StorageLike | null
): void {
  if (!storage) return;
  try {
    storage.setItem(contextualTipKey(tipId), "true");
  } catch {
    /* ignore */
  }
}

export function shouldShowContextualTip(params: {
  tipId: ContextualTipId;
  search?: string;
  storage?: StorageLike | null;
}): boolean {
  if (isAutostartSearch(params.search)) return false;
  return !hasSeenContextualTip(params.tipId, params.storage);
}

export function resetAllOnboardingFlags(storage?: StorageLike | null): void {
  if (!storage) return;
  try {
    storage.setItem(ONBOARDING_FLAG_KEY, "false");
    for (const tipId of Object.keys(CONTEXTUAL_TIPS) as ContextualTipId[]) {
      if (storage.removeItem) {
        storage.removeItem(contextualTipKey(tipId));
      } else {
        storage.setItem(contextualTipKey(tipId), "false");
      }
    }
  } catch {
    /* ignore */
  }
}
