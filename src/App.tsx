import { Component, useEffect, useState, type ReactNode } from "react";
import { HashRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import AndroidAppSheet from "@/components/AndroidAppSheet";
import AuthBootstrap from "@/components/AuthBootstrap";
import CloudSyncBootstrap from "@/components/CloudSyncBootstrap";
import AndroidRuntimeBridge from "@/components/AndroidRuntimeBridge";
import BackToTop from "@/components/BackToTop";
import BrandIntro from "@/components/BrandIntro";
import ContextualTip from "@/components/ContextualTip";
import FeatureTutorialHub from "@/components/FeatureTutorialHub";
import SpotlightTour from "@/components/SpotlightTour";
import Navbar from "@/components/Navbar";
import NotificationBootstrap from "@/components/NotificationBootstrap";
import OfflineIndicator from "@/components/OfflineIndicator";
import { AndroidInstallBanner } from "@/components/PWAInstallButton";
import LiquidGlassSystem from "@/components/LiquidGlassSystem";
import SceneBackdrop from "@/components/SceneBackdrop";
import CommandPalette from "@/components/CommandPalette";
import ScrollProgressBar from "@/components/ScrollProgressBar";
import ShortcutsModal from "@/components/ShortcutsModal";
import Toaster from "@/components/Toaster";
import usePalette from "@/lib/palette";
import useApiHealth from "@/server/health";
import { searchShows } from "@/server/allanime";

import AccountPage from "@/pages/AccountPage";
import AnimeDetailPage from "@/pages/AnimeDetail";
import BrowsePage from "@/pages/Browse";
import HistoryPage from "@/pages/HistoryPage";
import HomePage from "@/pages/Home";
import MyListPage from "@/pages/MyListPage";
import NotFoundPage from "@/pages/NotFound";
import SchedulePage from "@/pages/SchedulePage";
import SeasonsPage from "@/pages/SeasonsPage";
import SettingsPage from "@/pages/SettingsPage";
import StatsPage from "@/pages/StatsPage";
import WatchPage from "@/pages/Watch";
import WatchAnimePage from "@/pages/WatchAnime";

const SurpriseRoute = () => {
  const navigate = useNavigate();
  useEffect(() => {
    let alive = true;
    searchShows({ sortBy: "Random", types: "TV", limit: 1 })
      .then((p) => {
        if (!alive) return;
        const pick = p.shows[0];
        if (pick) navigate(`/anime/${pick._id}`, { replace: true });
        else navigate("/", { replace: true });
      })
      .catch(() => alive && navigate("/", { replace: true }));
    return () => {
      alive = false;
    };
  }, [navigate]);
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-4">
      <div className="h-10 w-10 animate-spin rounded-full border-2 border-white/20 border-t-white" />
      <p className="text-[14px] text-white/60">Finding something for you…</p>
    </div>
  );
};

class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (this.state.error) {
      return (
        <div className="flex min-h-screen flex-col items-center justify-center gap-4 px-6 text-center">
          <h1 className="text-3xl font-semibold tracking-[-0.02em] text-white">
            Something went wrong
          </h1>
          <p className="max-w-md text-[14px] text-white/60">
            {this.state.error.message || "An unexpected error occurred."} A reload usually fixes it.
          </p>
          <button
            onClick={() => window.location.reload()}
            className="rounded-full glass liquid-primary px-5 py-2.5 text-[13px] font-semibold text-[var(--ink)] transition hover:bg-white/15"
          >
            Reload
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

const titleFor = (p: string) => {
  if (p === "/") return "Zenkai — Stream Anime";
  if (p.startsWith("/browse")) return "Browse — Zenkai";
  if (p.startsWith("/anime")) return "Anime — Zenkai";
  if (p.startsWith("/watch")) return "Now Watching — Zenkai";
  if (p.startsWith("/play")) return "Classic Clips — Zenkai";
  if (p.startsWith("/mylist")) return "My List — Zenkai";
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
  if (pathname.startsWith("/watch/")) return <ContextualTip key="watch" tipId="watch" />;
  if (pathname.startsWith("/settings")) return <ContextualTip key="settings" tipId="settings" />;
  if (pathname.startsWith("/schedule")) return <ContextualTip key="schedule" tipId="schedule" />;
  if (pathname.startsWith("/seasons")) return <ContextualTip key="seasons" tipId="seasons" />;
  if (pathname.startsWith("/mylist")) return <ContextualTip key="mylist" tipId="mylist" />;
  if (pathname.startsWith("/anime/")) return <ContextualTip key="anime" tipId="anime" />;
  if (pathname.startsWith("/browse")) return <ContextualTip key="browse" tipId="browse" />;
  if (pathname.startsWith("/account")) return <ContextualTip key="account" tipId="account" />;
  if (pathname.startsWith("/history")) return <ContextualTip key="history" tipId="history" />;
  if (pathname.startsWith("/stats")) return <ContextualTip key="stats" tipId="stats" />;
  return null;
};

const AnimatedRoutes = () => {
  const location = useLocation();

  useEffect(() => {
    window.scrollTo(0, 0);
    document.title = titleFor(location.pathname);
  }, [location.pathname]);

  return (
    <div id="main" tabIndex={-1} key={location.pathname} className="zenkai-route-in">
      <Routes location={location}>
        <Route path="/" element={<HomePage />} />
        <Route path="/browse" element={<BrowsePage />} />
        <Route path="/schedule" element={<SchedulePage />} />
        <Route path="/seasons" element={<SeasonsPage />} />
        <Route path="/mylist" element={<MyListPage />} />
        <Route path="/stats" element={<StatsPage />} />
        <Route path="/history" element={<HistoryPage />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/account" element={<AccountPage />} />
        <Route path="/surprise" element={<SurpriseRoute />} />
        <Route path="/anime/:id" element={<AnimeDetailPage />} />
        <Route path="/watch/:id/:ep" element={<WatchAnimePage />} />
        <Route path="/play/:movieId" element={<WatchPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </div>
  );
};

const GlobalShortcuts = () => {
  const [open, setOpen] = useState(false);
  const setPaletteOpen = usePalette((s) => s.setOpen);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      const typing =
        target instanceof HTMLElement && (target.isContentEditable || target.matches("input, textarea, select"));
      if (e.key === "?" && !typing && !e.repeat) { e.preventDefault(); setOpen((o) => !o); }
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
  return <ShortcutsModal open={open} onClose={() => setOpen(false)} />;
};

const HealthBootstrap = () => {
  const runChecks = useApiHealth((s) => s.runChecks);
  useEffect(() => {
    void runChecks();
  }, [runChecks]);
  return null;
};

export default function App() {
  const [introDone, setIntroDone] = useState(false);

  return (
    <HashRouter>
      <BrandIntro onComplete={() => setIntroDone(true)} />
      <SpotlightTour ready={introDone} />
      <FeatureTutorialHub />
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
      <ErrorBoundary>
        <AuthBootstrap />
        <CloudSyncBootstrap />
        <HealthBootstrap />
        <NotificationBootstrap />
        <AndroidRuntimeBridge />
        <NavigationChrome />
        <AnimatedRoutes />
      </ErrorBoundary>
      <AndroidInstallBanner />
      <AndroidAppSheet />
      <OfflineIndicator />
      <Toaster />
      <BackToTop />
      <GlobalShortcuts />
      <CommandPalette />
    </HashRouter>
  );
}
