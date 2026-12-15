import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CONTEXTUAL_TIPS,
  FEATURE_TUTORIAL_MODULES,
  HOME_SPOTLIGHT_STEPS,
  ONBOARDING_FLAG_KEY,
  SCREEN_SPOTLIGHT_TOURS,
  SCREEN_TOUR_IDS,
  getCompletedScreenTours,
  getTutorialProgress,
  hasCompletedScreenTour,
  hasSeenContextualTip,
  hasSeenOnboarding,
  markContextualTipSeen,
  markScreenTourCompleted,
  resetAllOnboardingFlags,
  resolveSpotlightSteps,
  routeToScreenTourId,
  setHasSeenOnboarding,
  shouldLaunchSpotlightTour,
  shouldShowContextualTip,
} from "../../src/lib/onboardingLogic";

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

describe("onboardingLogic (All-Feature Spotlight Tours & Contextual Tips)", () => {
  it("keeps home spotlight steps concise (< 5 steps, short 2-line descriptions)", () => {
    assert.ok(HOME_SPOTLIGHT_STEPS.length >= 3 && HOME_SPOTLIGHT_STEPS.length < 5);
    for (const step of HOME_SPOTLIGHT_STEPS) {
      assert.ok(step.selector.startsWith("[data-tour="));
      assert.ok(step.title.length > 0);
      assert.ok(step.description.length > 0 && step.description.length <= 95);
    }
  });

  it("defines valid Spotlight Coach Marks (2-5 steps each) for every single screen", () => {
    assert.equal(SCREEN_TOUR_IDS.length, 11);
    for (const tourId of SCREEN_TOUR_IDS) {
      const steps = SCREEN_SPOTLIGHT_TOURS[tourId];
      assert.ok(steps.length >= 2 && steps.length <= 5, `Tour ${tourId} must have 2-5 steps`);
      for (const step of steps) {
        assert.ok(step.title.trim().length > 0);
        assert.ok(step.description.trim().length > 0);
        assert.ok(step.selector.trim().length > 0);
      }
    }
  });

  it("maps every app route to its corresponding screen tour ID", () => {
    assert.equal(routeToScreenTourId("/"), "home");
    assert.equal(routeToScreenTourId("/browse"), "browse");
    assert.equal(routeToScreenTourId("/schedule"), "schedule");
    assert.equal(routeToScreenTourId("/seasons"), "seasons");
    assert.equal(routeToScreenTourId("/mylist"), "mylist");
    assert.equal(routeToScreenTourId("/anime/al-16498"), "anime");
    assert.equal(routeToScreenTourId("/watch/al-16498/1"), "watch");
    assert.equal(routeToScreenTourId("/settings"), "settings");
    assert.equal(routeToScreenTourId("/account"), "account");
    assert.equal(routeToScreenTourId("/history"), "history");
    assert.equal(routeToScreenTourId("/stats"), "stats");
    assert.equal(routeToScreenTourId("/unknown"), null);
  });

  it("provides comprehensive tutorial modules covering all YouTube player & app features", () => {
    assert.ok(FEATURE_TUTORIAL_MODULES.length >= 10);
    const allText = FEATURE_TUTORIAL_MODULES.flatMap((m) => [
      m.title,
      m.subtitle,
      ...m.features,
      ...m.shortcuts,
    ])
      .join(" ")
      .toLowerCase();

    for (const keyword of [
      "miniplayer",
      "theater",
      "ambient",
      "stable volume",
      "stats for nerds",
      "fine scrubbing",
      "chapters",
      "voice search",
      "subtitle",
      "wallpaper",
      "turbo",
      "cloud sync",
      "schedule",
    ]) {
      assert.ok(allText.includes(keyword), `Expected tutorial catalog to cover "${keyword}"`);
    }
  });

  it("persists has_seen_onboarding immediately and only launches once on Home", () => {
    const storage = createMemoryStorage();
    assert.equal(ONBOARDING_FLAG_KEY, "has_seen_onboarding");
    assert.equal(hasSeenOnboarding(storage), false);
    assert.equal(shouldLaunchSpotlightTour({ pathname: "/", search: "", storage }), true);
    assert.equal(shouldLaunchSpotlightTour({ pathname: "/browse", search: "", storage }), false);
    assert.equal(shouldLaunchSpotlightTour({ pathname: "/", search: "?autostart=1", storage }), false);

    setHasSeenOnboarding(true, storage);
    assert.equal(storage.map.get("has_seen_onboarding"), "true");
    assert.equal(hasSeenOnboarding(storage), true);
    assert.equal(shouldLaunchSpotlightTour({ pathname: "/", search: "", storage }), false);
    assert.equal(
      shouldLaunchSpotlightTour({ pathname: "/", search: "", storage, forceOpen: true }),
      true
    );
  });

  it("resolves mobile vs desktop spotlight selectors and skips hidden elements", () => {
    const desktopVisible = new Set([
      '[data-tour="home-search"]',
      '[data-tour="nav-sections"]',
      '[data-tour="nav-appearance"]',
      '[data-tour="nav-profile"]',
    ]);
    const desktopSteps = resolveSpotlightSteps(HOME_SPOTLIGHT_STEPS, false, (s) =>
      desktopVisible.has(s)
    );
    assert.equal(desktopSteps.length, 4);
    assert.equal(desktopSteps[1].selector, '[data-tour="nav-sections"]');
    assert.equal(desktopSteps[1].side, "bottom");

    const mobileVisible = new Set([
      '[data-tour="home-search"]',
      '[data-tour="mobile-dock"]',
      '[data-tour="nav-appearance"]',
      '[data-tour="nav-profile"]',
    ]);
    const mobileSteps = resolveSpotlightSteps(HOME_SPOTLIGHT_STEPS, true, (s) =>
      mobileVisible.has(s)
    );
    assert.equal(mobileSteps.length, 4);
    assert.equal(mobileSteps[1].selector, '[data-tour="mobile-dock"]');
    assert.equal(mobileSteps[1].side, "top");
  });

  it("tracks per-screen tours, contextual tips, and progress, and resets cleanly", () => {
    const storage = createMemoryStorage();
    assert.equal(Object.keys(CONTEXTUAL_TIPS).length, 10);
    assert.equal(shouldShowContextualTip({ tipId: "watch", storage }), true);
    assert.equal(shouldShowContextualTip({ tipId: "watch", search: "?autostart=1", storage }), false);

    assert.deepEqual(getTutorialProgress(storage), { completed: 0, total: 11, percent: 0 });
    markScreenTourCompleted("watch", storage);
    markScreenTourCompleted("home", storage);
    assert.equal(hasCompletedScreenTour("watch", storage), true);
    assert.equal(hasCompletedScreenTour("home", storage), true);
    assert.equal(hasSeenOnboarding(storage), true);
    assert.deepEqual(getCompletedScreenTours(storage), ["home", "watch"]);
    assert.equal(getTutorialProgress(storage).completed, 2);

    markContextualTipSeen("watch", storage);
    assert.equal(hasSeenContextualTip("watch", storage), true);
    assert.equal(shouldShowContextualTip({ tipId: "watch", storage }), false);
    assert.equal(shouldShowContextualTip({ tipId: "settings", storage }), true);

    resetAllOnboardingFlags(storage);
    assert.equal(hasSeenOnboarding(storage), false);
    assert.equal(hasSeenContextualTip("watch", storage), false);
    assert.equal(hasCompletedScreenTour("watch", storage), false);
    assert.equal(getTutorialProgress(storage).completed, 0);
  });
});
