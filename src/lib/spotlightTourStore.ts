import { create } from "zustand";
import type {
  ContextualTipId,
  ScreenTourId,
} from "@/lib/onboardingLogic";

export interface SpotlightTourStore {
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
      void import("@/lib/onboardingLogic").then(({ markContextualTipSeen }) => {
        markContextualTipSeen(tourId as ContextualTipId, window.localStorage);
      });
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
