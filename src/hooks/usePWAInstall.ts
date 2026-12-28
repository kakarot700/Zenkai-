import { useCallback, useEffect, useState } from "react";
import { create } from "zustand";
import { subscribeMediaQuery } from "@/lib/browserCompat";
import {
  detectPlatform,
  getInstallActionMode,
  isCapacitorAndroid,
  isStandaloneDisplayMode,
  readApkDownloaded,
  readDismissedTimestamp,
  shouldShowInstallBanner,
  writeApkDownloaded,
  writeDismissedTimestamp,
  type InstallActionMode,
  type PlatformKind,
  type RuntimeWindowLike,
} from "@/lib/pwa";

export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

interface AndroidAppSheetState {
  open: boolean;
  deferredPrompt: BeforeInstallPromptEvent | null;
  isInstalled: boolean;
  hasDownloadedApk: boolean;
  dismissedAt: number | null;
  openSheet: () => void;
  closeSheet: () => void;
  setDeferredPrompt: (event: BeforeInstallPromptEvent | null) => void;
  setIsInstalled: (installed: boolean) => void;
  markApkDownloaded: () => void;
  dismissBanner: () => void;
}

const initialRuntime = (): {
  installed: boolean;
  dismissedAt: number | null;
  hasDownloadedApk: boolean;
} => {
  if (typeof window === "undefined") {
    return { installed: false, dismissedAt: null, hasDownloadedApk: false };
  }
  return {
    installed: isStandaloneDisplayMode(window as unknown as RuntimeWindowLike),
    dismissedAt: readDismissedTimestamp(window.localStorage),
    hasDownloadedApk: readApkDownloaded(window.localStorage),
  };
};

const boot = initialRuntime();

export const useAndroidAppStore = create<AndroidAppSheetState>((set) => ({
  open: false,
  deferredPrompt: null,
  isInstalled: boot.installed,
  hasDownloadedApk: boot.hasDownloadedApk,
  dismissedAt: boot.dismissedAt,
  openSheet: () => set({ open: true }),
  closeSheet: () => set({ open: false }),
  setDeferredPrompt: (deferredPrompt) => set({ deferredPrompt }),
  setIsInstalled: (isInstalled) => set({ isInstalled }),
  markApkDownloaded: () => {
    const now = Date.now();
    if (typeof window !== "undefined") {
      writeApkDownloaded(now, window.localStorage);
      writeDismissedTimestamp(now, window.localStorage);
    }
    set({ hasDownloadedApk: true, dismissedAt: now });
  },
  dismissBanner: () => {
    const now = Date.now();
    if (typeof window !== "undefined") {
      writeDismissedTimestamp(now, window.localStorage);
    }
    set({ dismissedAt: now });
  },
}));

/**
 * Listens once at the app root for Chromium/Android `beforeinstallprompt`,
 * `appinstalled`, and standalone display-mode transitions.
 */
export function usePWAInstallLifecycle(): void {
  const setDeferredPrompt = useAndroidAppStore((s) => s.setDeferredPrompt);
  const setIsInstalled = useAndroidAppStore((s) => s.setIsInstalled);

  useEffect(() => {
    const win = window as unknown as RuntimeWindowLike;
    setIsInstalled(isStandaloneDisplayMode(win));

    const handleBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      setDeferredPrompt(event as BeforeInstallPromptEvent);
    };

    const handleAppInstalled = () => {
      setIsInstalled(true);
      setDeferredPrompt(null);
    };

    const standaloneQuery = window.matchMedia("(display-mode: standalone)");
    const handleDisplayChange = () => {
      setIsInstalled(isStandaloneDisplayMode(win));
    };

    window.addEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
    window.addEventListener("appinstalled", handleAppInstalled);
    const unsubscribeDisplayChange = subscribeMediaQuery(standaloneQuery, handleDisplayChange);

    return () => {
      window.removeEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
      window.removeEventListener("appinstalled", handleAppInstalled);
      unsubscribeDisplayChange();
    };
  }, [setDeferredPrompt, setIsInstalled]);
}

export function usePWAInstall(): {
  isInstallable: boolean;
  isInstalled: boolean;
  hasDownloadedApk: boolean;
  isCapacitor: boolean;
  platform: PlatformKind;
  isIOS: boolean;
  isAndroid: boolean;
  actionMode: InstallActionMode;
  showBanner: boolean;
  install: () => Promise<boolean>;
  markApkDownloaded: () => void;
  dismissBanner: () => void;
  openSheet: () => void;
} {
  const deferredPrompt = useAndroidAppStore((s) => s.deferredPrompt);
  const isInstalled = useAndroidAppStore((s) => s.isInstalled);
  const hasDownloadedApk = useAndroidAppStore((s) => s.hasDownloadedApk);
  const dismissedAt = useAndroidAppStore((s) => s.dismissedAt);
  const setDeferredPrompt = useAndroidAppStore((s) => s.setDeferredPrompt);
  const setIsInstalled = useAndroidAppStore((s) => s.setIsInstalled);
  const markApkDownloaded = useAndroidAppStore((s) => s.markApkDownloaded);
  const dismissBanner = useAndroidAppStore((s) => s.dismissBanner);
  const openSheet = useAndroidAppStore((s) => s.openSheet);

  const [platform] = useState<PlatformKind>(() =>
    typeof navigator === "undefined"
      ? "desktop"
      : detectPlatform(navigator.userAgent, navigator.maxTouchPoints)
  );

  const [isCapacitor] = useState<boolean>(() =>
    typeof window === "undefined"
      ? false
      : isCapacitorAndroid(window as unknown as RuntimeWindowLike)
  );

  const actionMode = getInstallActionMode({
    isInstalled,
    hasDeferredPrompt: Boolean(deferredPrompt),
    platform,
  });

  const showBanner =
    !hasDownloadedApk &&
    shouldShowInstallBanner({
      mode: actionMode,
      dismissedAt,
    });

  const install = useCallback(async () => {
    if (!deferredPrompt) return false;
    await deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    if (outcome === "accepted") {
      setIsInstalled(true);
      setDeferredPrompt(null);
      return true;
    }
    return false;
  }, [deferredPrompt, setDeferredPrompt, setIsInstalled]);

  return {
    isInstallable: Boolean(deferredPrompt),
    isInstalled,
    hasDownloadedApk,
    isCapacitor,
    platform,
    isIOS: platform === "ios",
    isAndroid: platform === "android",
    actionMode,
    showBanner,
    install,
    markApkDownloaded,
    dismissBanner,
    openSheet,
  };
}
