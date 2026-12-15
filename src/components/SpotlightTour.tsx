import { useEffect, useRef } from "react";
import { useLocation } from "react-router-dom";
import { create } from "zustand";
import { driver, type DriveStep, type Driver } from "driver.js";
import "driver.js/dist/driver.css";
import {
  HOME_SPOTLIGHT_STEPS,
  resolveSpotlightSteps,
  setHasSeenOnboarding,
  shouldLaunchSpotlightTour,
} from "@/lib/onboardingLogic";

interface SpotlightTourStore {
  replayToken: number;
  requestReplay: () => void;
}

export const useSpotlightTourStore = create<SpotlightTourStore>((set) => ({
  replayToken: 0,
  requestReplay: () => set((s) => ({ replayToken: s.replayToken + 1 })),
}));

interface SpotlightTourProps {
  /** Wait until the opening brand intro finishes before highlighting Home. */
  ready: boolean;
}

function isElementVisibleInLayout(selector: string): boolean {
  const el = document.querySelector(selector);
  if (!el || !(el instanceof HTMLElement)) return false;
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
    return false;
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 4 && rect.height > 4;
}

/**
 * Battle-tested Driver.js Spotlight / Coach Marks walkthrough.
 *
 * - Runs automatically once on first visit to Home after BrandIntro settles.
 * - Immediately sets `has_seen_onboarding = "true"` the moment the user taps
 *   "Skip", "Finish", close, or exits mid-tour.
 * - Replayable anytime via Settings -> "Replay Tutorial".
 */
export default function SpotlightTour({ ready }: SpotlightTourProps) {
  const { pathname, search } = useLocation();
  const replayToken = useSpotlightTourStore((s) => s.replayToken);
  const lastHandledReplayRef = useRef(0);
  const driverRef = useRef<Driver | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!ready) return;

    const isReplay = replayToken > lastHandledReplayRef.current;
    const isHome = pathname === "/" || pathname === "";
    if (!isHome) return;

    const shouldRun = shouldLaunchSpotlightTour({
      pathname,
      search: search || window.location.search,
      storage: window.localStorage,
      forceOpen: isReplay,
    });
    if (!shouldRun) return;

    if (isReplay) {
      lastHandledReplayRef.current = replayToken;
    }

    let cancelled = false;
    let rafId = 0;

    // Wait for layout coordinates to settle after mount/intro transition
    const timer = window.setTimeout(() => {
      rafId = window.requestAnimationFrame(() => {
        if (cancelled) return;

        const isMobile = window.innerWidth < 768;
        const resolved = resolveSpotlightSteps(
          HOME_SPOTLIGHT_STEPS,
          isMobile,
          isElementVisibleInLayout
        );
        if (resolved.length === 0) return;

        const steps: DriveStep[] = resolved.map((step) => ({
          element: step.selector,
          popover: {
            title: step.title,
            description: step.description,
            side: step.side,
            align: step.align,
          },
        }));

        driverRef.current?.destroy();

        const instance = driver({
          animate: true,
          smoothScroll: true,
          allowClose: true,
          overlayColor: "rgba(3, 7, 16, 0.78)",
          stagePadding: 10,
          stageRadius: 22,
          popoverOffset: 14,
          popoverClass: "zenkai-spotlight-popover",
          showProgress: true,
          progressText: "{{current}} of {{total}}",
          showButtons: ["previous", "next", "close"],
          prevBtnText: "Back",
          nextBtnText: "Next",
          doneBtnText: "Finish",
          steps,
          onPopoverRender: (popover, { driver: drv }) => {
            popover.wrapper.setAttribute("data-testid", "zenkai-spotlight-popover");
            // Always inject a clear "Skip" button into the footer when not on the last step
            if (!drv.isLastStep() && !popover.footer.querySelector(".zenkai-driver-skip")) {
              const skipBtn = document.createElement("button");
              skipBtn.type = "button";
              skipBtn.className = "zenkai-driver-skip";
              skipBtn.textContent = "Skip";
              skipBtn.setAttribute("data-testid", "zenkai-spotlight-skip");
              skipBtn.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                setHasSeenOnboarding(true, window.localStorage);
                drv.destroy();
              });
              popover.footerButtons.prepend(skipBtn);
            }
          },
          onDestroyStarted: () => {
            // Save completion IMMEDIATELY on Skip, Finish, Escape, or outside tap
            setHasSeenOnboarding(true, window.localStorage);
            instance.destroy();
          },
        });

        driverRef.current = instance;
        instance.drive();
      });
    }, isReplay ? 180 : 340);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (rafId) window.cancelAnimationFrame(rafId);
      if (driverRef.current?.isActive()) {
        driverRef.current.destroy();
      }
      driverRef.current = null;
    };
  }, [ready, pathname, search, replayToken]);

  return null;
}
