import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CONTEXTUAL_TIPS,
  HOME_SPOTLIGHT_STEPS,
  ONBOARDING_FLAG_KEY,
  hasSeenContextualTip,
  hasSeenOnboarding,
  markContextualTipSeen,
  resetAllOnboardingFlags,
  resolveSpotlightSteps,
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

describe("onboardingLogic (Spotlight Tour & Contextual Tips)", () => {
  it("keeps home spotlight steps concise (< 5 steps, short 2-line descriptions)", () => {
    assert.ok(HOME_SPOTLIGHT_STEPS.length >= 3 && HOME_SPOTLIGHT_STEPS.length < 5);
    for (const step of HOME_SPOTLIGHT_STEPS) {
      assert.ok(step.selector.startsWith("[data-tour="));
      assert.ok(step.title.length > 0);
      assert.ok(step.description.length > 0 && step.description.length <= 95);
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

  it("tracks contextual per-tab tooltips independently and resets all on Replay Tutorial", () => {
    const storage = createMemoryStorage();
    assert.equal(Object.keys(CONTEXTUAL_TIPS).length, 5);
    assert.equal(shouldShowContextualTip({ tipId: "watch", storage }), true);
    assert.equal(shouldShowContextualTip({ tipId: "watch", search: "?autostart=1", storage }), false);

    markContextualTipSeen("watch", storage);
    assert.equal(hasSeenContextualTip("watch", storage), true);
    assert.equal(shouldShowContextualTip({ tipId: "watch", storage }), false);
    assert.equal(shouldShowContextualTip({ tipId: "settings", storage }), true);

    setHasSeenOnboarding(true, storage);
    resetAllOnboardingFlags(storage);
    assert.equal(hasSeenOnboarding(storage), false);
    assert.equal(hasSeenContextualTip("watch", storage), false);
  });
});
