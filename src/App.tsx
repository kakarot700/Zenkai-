import { Suspense, useEffect, useRef, useState } from "react";
import { HashRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import BackToTop from "@/components/BackToTop";
import ErrorBoundary from "@/components/ErrorBoundary";
import Navbar from "@/components/Navbar";
import OfflineIndicator from "@/components/OfflineIndicator";
import { AndroidInstallBanner } from "@/components/PWAInstallButton";
import LiquidGlassSystem from "@/components/LiquidGlassSystem";
import SceneBackdrop from "@/components/SceneBackdrop";
import ScrollProgressBar from "@/components/ScrollProgressBar";
import Toaster from "@/components/Toaster";
import { useAndroidAppStore } from "@/hooks/usePWAInstall";
import { notifyAndroidVideoPlaybackActive } from "@/lib/androidNativeBridge";
import {
  isAndroidPipEligibleRoute,
  syncAndroidPipState,
} from "@/lib/androidPipBridge";
import { INTRO_STORAGE_KEY, shouldPlayBrandIntro } from "@/lib/brandIntroLogic";
import { createAbortController } from "@/lib/browserCompat";
import { useDownloadStore } from "@/lib/downloadStore";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import usePalette from "@/lib/palette";
import { isCapacitorAndroid, type RuntimeWindowLike } from "@/lib/pwa";
import { useSpotlightTourStore } from "@/lib/spotlightTourStore";

const HomePage = lazyWithRetry(() => import("@/pages/Home"));

const BrandIntro = lazyWithRetry(() => import("@/components/BrandIntro"));
const ContextualTip = lazyWithRetry(() => import("@/components/ContextualTip"));
const DeferredBootstraps = lazyWithRetry(() => import("@/components/DeferredBootstraps"));
const SpotlightTour = lazyWithRetry(() => import("@/components/SpotlightTour"));

const AccountPage = lazyWithRetry(() => import("@/pages/AccountPage"));
const AnimeDetailPage = lazyWithRetry(() => import("@/pages/AnimeDetail"));
const BrowsePage = lazyWithRetry(() => import("@/pages/Browse"));
const DownloadsPage = lazyWithRetry(() => import("@/pages/DownloadsPage"));
const HistoryPage = lazyWithRetry(() => import("@/pages/HistoryPage"));
const MyListPage = lazyWithRetry(() => import("@/pages/MyListPage"));
const NotFoundPage = lazyWithRetry(() => import("@/pages/NotFound"));
const SchedulePage = lazyWithRetry(() => import("@/pages/SchedulePage"));
const SeasonsPage = lazyWithRetry(() => import("@/pages/SeasonsPage"));
const SettingsPage = lazyWithRetry(() => import("@/pages/SettingsPage"));
const StatsPage = lazyWithRetry(() => import("@/pages/StatsPage"));
const WatchPage = lazyWithRetry(() => import("@/pages/Watch"));
const WatchAnimePage = lazyWithRetry(() => import("@/pages/WatchAnime"));

const FeatureTutorialHub = lazyWithRetry(() => import("@/components/FeatureTutorialHub"));
const CommandPalette = lazyWithRetry(() => import("@/components/CommandPalette"));
const DownloadMiniBar = lazyWithRetry(() => import("@/components/DownloadMiniBar"));
const ShortcutsModal = lazyWithRetry(() => import("@/components/ShortcutsModal"));
const AndroidAppSheet = lazyWithRetry(() => import("@/components/AndroidAppSheet"));

const RouteFallback = () => (
  <div
    role="status"
    aria-label="Loading page"
    className="flex min-h-[60vh] flex-col items-center justify-center gap-3"
  >
    <div className="h-8 w-8 animate-spin rounded-full border-2 border-white/20 border-t-white" />
  </div>
);

const SurpriseRoute = () => {
  const navigate = useNavigate();
  const location = useLocation();
  useEffect(() => {
    let alive = true;
    const controller = createAbortController();
    import("@/server/allanime")
      .then(({ searchShows }) =>
        searchShows({ sortBy: "Random", types: "TV", limit: 1 }, { signal: controller.signal })
      )
      .then((p) => {
        if (!alive) return;
        const pick = p.shows[0];
        if (pick) navigate(`/anime/${pick._id}`, { replace: true });
        else navigate("/", { replace: true });
      })
      .catch(() => alive && navigate("/", { replace: true }));
    return () => {
      alive = false;
      controller.abort();
    };
  }, [navigate, location.key]);
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-4">
      <div className="h-10 w-10 animate-spin rounded-full border-2 border-white/20 border-t-white" />
      <p className="text-[14px] text-white/60">Finding something for you…</p>
    </div>
  );
};

const titleFor = (p: string) => {
  if (p === "/") return "Zenkai — Stream Anime";
  if (p.startsWith("/browse")) return "Browse — Zenkai";
  if (p.startsWith("/anime")) return "Anime — Zenkai";
  if (p.startsWith("/watch")) return "Now Watching — Zenkai";
  if (p.startsWith("/play")) return "Classic Clips — Zenkai";
  if (p.startsWith("/mylist")) return "My List — Zenkai";
  if (p.startsWith("/downloads")) return "Offline Vault — Zenkai";
  if (p.startsWith("/stats")) return "Stats — Zenkai";
  if (p.startsWith("/history")) return "History — Zenkai";
  if (p.startsWith("/schedule")) return "Schedule — Zenkai";
  if (p.startsWith("/seasons")) return "Seasons — Zenkai";
  if (p.startsWith("/settings")) return "Settings — Zenkai";
  if (p.startsWith("/account")) return "Account — Zenkai";
  if (p.startsWith("/surprise")) return "Surprise — Zenkai";
  return "Zenkai";
};

// Navigation is its own persistent floating layer. Route animations must not
// remount the selected lens, steal keyboard focus, or transform fixed chrome.
const NavigationChrome = () => {
  const { pathname } = useLocation();
  return /^\/(watch|play)(\/|$)/.test(pathname) ? null : <Navbar />;
};

const RouteContextualTip = ({ ready }: { ready: boolean }) => {
  const { pathname } = useLocation();
  if (!ready) return null;
  let tipId:
    | "watch"
    | "settings"
    | "schedule"
    | "seasons"
    | "mylist"
    | "anime"
    | "browse"
    | "account"
    | "history"
    | "stats"
    | null = null;
  if (pathname.startsWith("/watch/")) tipId = "watch";
  else if (pathname.startsWith("/settings")) tipId = "settings";
  else if (pathname.startsWith("/schedule")) tipId = "schedule";
  else if (pathname.startsWith("/seasons")) tipId = "seasons";
  else if (pathname.startsWith("/mylist")) tipId = "mylist";
  else if (pathname.startsWith("/anime/")) tipId = "anime";
  else if (pathname.startsWith("/browse")) tipId = "browse";
  else if (pathname.startsWith("/account")) tipId = "account";
  else if (pathname.startsWith("/history")) tipId = "history";
  else if (pathname.startsWith("/stats")) tipId = "stats";
  if (!tipId) return null;
  return (
    <Suspense fallback={null}>
      <ContextualTip key={tipId} tipId={tipId} />
    </Suspense>
  );
};

const AnimatedRoutes = () => {
  const location = useLocation();
  const initialPathRef = useRef(location.pathname);
  const surpriseVisitRef = useRef(0);
  const lastLocationRef = useRef(location);
  if (location !== lastLocationRef.current) {
    lastLocationRef.current = location;
    if (location.pathname === "/surprise") {
      surpriseVisitRef.current += 1;
    }
  }
  const [hasNavigated, setHasNavigated] = useState(false);

  useEffect(() => {
    window.scrollTo(0, 0);
    document.title = titleFor(location.pathname);
    if (!isAndroidPipEligibleRoute(location.pathname)) {
      syncAndroidPipState(false, false);
      notifyAndroidVideoPlaybackActive(false);
    }
    if (location.pathname !== initialPathRef.current) {
      setHasNavigated(true);
    }
  }, [location.pathname]);

  return (
    <div id="main" tabIndex={-1} className={hasNavigated ? "zenkai-route-in" : undefined}>
      <ErrorBoundary variant="route" name="route" resetKey={location.pathname}>
        {location.pathname === "/surprise" ? (
          <SurpriseRoute key={surpriseVisitRef.current} />
        ) : (
          <Suspense fallback={<RouteFallback />}>
            <Routes location={location}>
              <Route path="/" element={<HomePage />} />
              <Route path="/browse" element={<BrowsePage />} />
              <Route path="/schedule" element={<SchedulePage />} />
              <Route path="/seasons" element={<SeasonsPage />} />
              <Route path="/mylist" element={<MyListPage />} />
              <Route path="/downloads" element={<DownloadsPage />} />
              <Route path="/stats" element={<StatsPage />} />
              <Route path="/history" element={<HistoryPage />} />
              <Route path="/settings" element={<SettingsPage />} />
              <Route path="/account" element={<AccountPage />} />
              <Route path="/anime/:id" element={<AnimeDetailPage />} />
              <Route path="/watch/:id/:ep" element={<WatchAnimePage />} />
              <Route path="/play/:movieId" element={<WatchPage />} />
              <Route path="*" element={<NotFoundPage />} />
            </Routes>
          </Suspense>
        )}
      </ErrorBoundary>
    </div>
  );
};

const GlobalShortcuts = () => {
  const [open, setOpen] = useState(false);
  const [everOpened, setEverOpened] = useState(false);
  const setPaletteOpen = usePalette((s) => s.setOpen);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      const typing =
        target instanceof HTMLElement && (target.isContentEditable || target.matches("input, textarea, select"));
      if (e.key === "?" && !typing && !e.repeat) {
        e.preventDefault();
        setEverOpened(true);
        setOpen((o) => !o);
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen(true);
      }
      if (e.key === "/" && !typing) {
        e.preventDefault();
        setPaletteOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setPaletteOpen]);
  if (!open && !everOpened) return null;
  return (
    <Suspense fallback={null}>
      <ShortcutsModal open={open} onClose={() => setOpen(false)} />
    </Suspense>
  );
};

const FeatureTutorialHubHost = () => {
  const open = useSpotlightTourStore((s) => s.hubOpen);
  const [everOpened, setEverOpened] = useState(false);
  useEffect(() => {
    if (open) setEverOpened(true);
  }, [open]);
  if (!open && !everOpened) return null;
  return (
    <Suspense fallback={null}>
      <FeatureTutorialHub />
    </Suspense>
  );
};

const CommandPaletteHost = () => {
  const open = usePalette((s) => s.open);
  const [everOpened, setEverOpened] = useState(false);
  useEffect(() => {
    if (open) setEverOpened(true);
  }, [open]);
  if (!open && !everOpened) return null;
  return (
    <Suspense fallback={null}>
      <CommandPalette />
    </Suspense>
  );
};

const AndroidAppSheetHost = () => {
  const open = useAndroidAppStore((s) => s.open);
  const [everOpened, setEverOpened] = useState(false);
  useEffect(() => {
    if (open) setEverOpened(true);
  }, [open]);
  if (!open && !everOpened) return null;
  return (
    <Suspense fallback={null}>
      <AndroidAppSheet />
    </Suspense>
  );
};

const DownloadMiniBarHost = () => {
  const visible = useDownloadStore((s) => !s.sheetOpen && Boolean(s.active || s.ready));
  if (!visible) return null;
  return (
    <Suspense fallback={null}>
      <DownloadMiniBar />
    </Suspense>
  );
};

const BrandIntroHost = ({ onComplete }: { onComplete: () => void }) => {
  const { pathname } = useLocation();
  const [needsIntro] = useState(() => {
    if (typeof window === "undefined") return false;
    const androidApp = isCapacitorAndroid(window as unknown as RuntimeWindowLike);
    let seenInSessionStorage = false;
    try {
      seenInSessionStorage = sessionStorage.getItem(INTRO_STORAGE_KEY) === "1";
    } catch {
      seenInSessionStorage = false;
    }
    return shouldPlayBrandIntro({
      forcePlay: false,
      isAndroidApp: androidApp,
      pathname,
      search: window.location.search,
      hash: window.location.hash,
      reducedMotion: Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches),
      hasPlayedInMemory: false,
      seenInSessionStorage,
    });
  });

  useEffect(() => {
    if (!needsIntro) onComplete();
  }, [needsIntro, onComplete]);

  if (!needsIntro) return null;
  return (
    <Suspense fallback={null}>
      <BrandIntro onComplete={onComplete} />
    </Suspense>
  );
};

const DeferredBootstrapsHost = () => {
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const mount = () => {
      if (!cancelled) setMounted(true);
    };
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof w.requestIdleCallback === "function") {
      const id = w.requestIdleCallback(mount, { timeout: 600 });
      return () => {
        cancelled = true;
        w.cancelIdleCallback?.(id);
      };
    }
    const timer = window.setTimeout(mount, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);

  if (!mounted) return null;
  return (
    <Suspense fallback={null}>
      <DeferredBootstraps />
    </Suspense>
  );
};

export default function App() {
  const [introDone, setIntroDone] = useState(false);

  return (
    <HashRouter>
      <ErrorBoundary>
        <BrandIntroHost onComplete={() => setIntroDone(true)} />
        {introDone && (
          <Suspense fallback={null}>
            <SpotlightTour ready={introDone} />
          </Suspense>
        )}
        <ErrorBoundary variant="sheet" name="Feature tutorial">
          <FeatureTutorialHubHost />
        </ErrorBoundary>
        <RouteContextualTip ready={introDone} />
        <LiquidGlassSystem />
        <SceneBackdrop />
        <div className="grain" aria-hidden="true" />
        <a href="#main" className="skip-link" onClick={(e) => {
          e.preventDefault();
          const main = document.getElementById("main");
          main?.focus();
          main?.scrollIntoView({ block: "start" });
        }}>
          Skip to content
        </a>
        <ScrollProgressBar />
        <DeferredBootstrapsHost />
        <NavigationChrome />
        <AnimatedRoutes />
        <AndroidInstallBanner />
        <ErrorBoundary variant="sheet" name="Android app sheet">
          <AndroidAppSheetHost />
        </ErrorBoundary>
        <OfflineIndicator />
        <ErrorBoundary variant="sheet" name="Download bar">
          <DownloadMiniBarHost />
        </ErrorBoundary>
        <Toaster />
        <BackToTop />
        <ErrorBoundary variant="sheet" name="Shortcuts">
          <GlobalShortcuts />
        </ErrorBoundary>
        <ErrorBoundary variant="sheet" name="Command palette">
          <CommandPaletteHost />
        </ErrorBoundary>
      </ErrorBoundary>
    </HashRouter>
  );
}
