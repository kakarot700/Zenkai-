import { useEffect, useRef } from "react";
import { useLocation } from "react-router-dom";
import { create } from "zustand";
import { driver, type DriveStep, type Driver } from "driver.js";
import "driver.js/dist/driver.css";
import {
  SCREEN_SPOTLIGHT_TOURS,
  markContextualTipSeen,
  markScreenTourCompleted,
  resolveSpotlightSteps,
  routeToScreenTourId,
  setHasSeenOnboarding,
  shouldLaunchSpotlightTour,
  type ContextualTipId,
  type ScreenTourId,
} from "@/lib/onboardingLogic";

interface SpotlightTourStore {
  replayToken: number;
  requestReplay: () => void;
  pendingTour: { tourId: ScreenTourId; token: number } | null;
  activeTour: ScreenTourId | null;
  setActiveTour: (tourId: ScreenTourId | null) => void;
  startScreenTour: (tourId: ScreenTourId) => void;
  clearPendingTour: () => void;
  hubOpen: boolean;
  setHubOpen: (open: boolean) => void;
  completionVersion: number;
  bumpCompletion: () => void;
}

export const useSpotlightTourStore = create<SpotlightTourStore>((set) => ({
  replayToken: 0,
  requestReplay: () =>
    set((s) => ({
      replayToken: s.replayToken + 1,
      pendingTour: { tourId: "home", token: s.replayToken + 1 },
    })),
  pendingTour: null,
  activeTour: null,
  setActiveTour: (activeTour) => set({ activeTour }),
  startScreenTour: (tourId) => {
    if (typeof window !== "undefined" && tourId !== "home") {
      markContextualTipSeen(tourId as ContextualTipId, window.localStorage);
    }
    set((s) => ({
      replayToken: s.replayToken + 1,
      pendingTour: { tourId, token: s.replayToken + 1 },
      hubOpen: false,
    }));
  },
  clearPendingTour: () => set({ pendingTour: null }),
  hubOpen: false,
  setHubOpen: (hubOpen) => set({ hubOpen }),
  completionVersion: 0,
  bumpCompletion: () => set((s) => ({ completionVersion: s.completionVersion + 1 })),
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
 * Battle-tested Driver.js Spotlight / Coach Marks walkthrough across ALL Zenkai screens.
 *
 * - Runs automatically once on first visit to Home after BrandIntro settles.
 * - Launches on-demand for any of the 11 screens via Contextual Tips, Settings,
 *   or the All-Feature Tutorial Hub.
 * - Immediately saves completion the moment the user taps "Skip", "Finish",
 *   close, or exits mid-tour.
 */
export default function SpotlightTour({ ready }: SpotlightTourProps) {
  const { pathname, search } = useLocation();
  const pendingTour = useSpotlightTourStore((s) => s.pendingTour);
  const setActiveTour = useSpotlightTourStore((s) => s.setActiveTour);
  const bumpCompletion = useSpotlightTourStore((s) => s.bumpCompletion);
  const lastHandledTokenRef = useRef(0);
  const driverRef = useRef<Driver | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!ready) return;

    const currentRouteTour = routeToScreenTourId(pathname);
    if (!currentRouteTour) return;

    const matchesPending =
      Boolean(pendingTour) &&
      pendingTour!.tourId === currentRouteTour &&
      pendingTour!.token > lastHandledTokenRef.current;

    const autoHomeLaunch =
      !matchesPending &&
      currentRouteTour === "home" &&
      shouldLaunchSpotlightTour({
        pathname,
        search: search || window.location.search,
        storage: window.localStorage,
        forceOpen: false,
      });

    if (!matchesPending && !autoHomeLaunch) return;

    const activeTourId: ScreenTourId = matchesPending ? pendingTour!.tourId : "home";
    const activeToken = matchesPending && pendingTour ? pendingTour.token : null;

    let cancelled = false;
    let rafId = 0;
    let retryTimer = 0;

    const launchWithRetries = (attempt: number) => {
      rafId = window.requestAnimationFrame(() => {
        if (cancelled) return;

        const isMobile = window.innerWidth < 768;
        const specSteps = SCREEN_SPOTLIGHT_TOURS[activeTourId];
        const resolved = resolveSpotlightSteps(
          specSteps,
          isMobile,
          isElementVisibleInLayout
        );

        // Async pages (AnimeDetail, WatchAnime) may still be hydrating targets.
        if (resolved.length === 0 && attempt < 4) {
          retryTimer = window.setTimeout(() => launchWithRetries(attempt + 1), 320);
          return;
        }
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

        const finalize = () => {
          setActiveTour(null);
          markScreenTourCompleted(activeTourId, window.localStorage);
          if (activeTourId === "home") {
            setHasSeenOnboarding(true, window.localStorage);
          }
          bumpCompletion();
        };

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
            popover.wrapper.setAttribute("data-tour-screen", activeTourId);
            if (!drv.isLastStep() && !popover.footer.querySelector(".zenkai-driver-skip")) {
              const skipBtn = document.createElement("button");
              skipBtn.type = "button";
              skipBtn.className = "zenkai-driver-skip";
              skipBtn.textContent = "Skip";
              skipBtn.setAttribute("data-testid", "zenkai-spotlight-skip");
              skipBtn.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                finalize();
                drv.destroy();
              });
              popover.footerButtons.prepend(skipBtn);
            }
          },
          onDestroyStarted: () => {
            finalize();
            instance.destroy();
          },
        });

        if (activeToken !== null) {
          lastHandledTokenRef.current = activeToken;
        }
        setActiveTour(activeTourId);
        driverRef.current = instance;
        instance.drive();
      });
    };

    const timer = window.setTimeout(
      () => launchWithRetries(0),
      matchesPending ? 220 : 340
    );

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (retryTimer) window.clearTimeout(retryTimer);
      if (rafId) window.cancelAnimationFrame(rafId);
      setActiveTour(null);
      if (driverRef.current?.isActive()) {
        driverRef.current.destroy();
      }
      driverRef.current = null;
    };
  }, [ready, pathname, pendingTour, setActiveTour, bumpCompletion]);

  return null;
}
