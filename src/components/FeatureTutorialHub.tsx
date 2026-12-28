import { useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  BsArrowCounterclockwise,
  BsCheckCircleFill,
  BsCompass,
  BsPlayBtnFill,
  BsSearch,
  BsStars,
  BsX,
} from "react-icons/bs";
import useFocusTrap from "@/hooks/useFocusTrap";
import { useSpotlightTourStore } from "@/lib/spotlightTourStore";
import {
  FEATURE_TUTORIAL_MODULES,
  SCREEN_TOUR_IDS,
  getTutorialProgress,
  hasCompletedScreenTour,
  resetAllOnboardingFlags,
  type FeatureTutorialModule,
  type ScreenTourId,
  type TutorialCategory,
} from "@/lib/onboardingLogic";
import { getWatchProgress } from "@/server/stream";
import useToasts from "@/lib/toast";

const CATEGORIES: { id: TutorialCategory; label: string }[] = [
  { id: "all", label: "All features" },
  { id: "player", label: "Video Player" },
  { id: "discovery", label: "Discovery" },
  { id: "appearance", label: "Appearance" },
  { id: "library", label: "Library & Sync" },
  { id: "offline", label: "Downloads" },
];

const SCREEN_LABELS: Record<ScreenTourId, string> = {
  home: "Home",
  browse: "Browse",
  schedule: "Schedule",
  seasons: "Seasons",
  mylist: "My List",
  anime: "Series Page",
  watch: "Video Player",
  settings: "Settings",
  account: "Account",
  history: "History",
  stats: "Stats",
};

const DEMO_ANIME_ID = "al-16498";

/**
 * Interactive All-Feature Tutorial Hub.
 *
 * Lets users inspect every Zenkai capability (YouTube-grade video player,
 * Subtitle Studio, Voice Search, Schedule alerts, Turbo 32x Downloads,
 * Liquid Glass + 5 photo wallpapers, My List & Cloud Sync), track per-screen
 * walkthrough progress, and launch live Driver.js Spotlight tours on any screen.
 */
export default function FeatureTutorialHub() {
  const open = useSpotlightTourStore((s) => s.hubOpen);
  const setHubOpen = useSpotlightTourStore((s) => s.setHubOpen);
  const startScreenTour = useSpotlightTourStore((s) => s.startScreenTour);
  const completionVersion = useSpotlightTourStore((s) => s.completionVersion);
  const bumpCompletion = useSpotlightTourStore((s) => s.bumpCompletion);

  const navigate = useNavigate();
  const location = useLocation();
  const push = useToasts((s) => s.push);
  const trapRef = useFocusTrap<HTMLDivElement>(open);

  const [category, setCategory] = useState<TutorialCategory>("all");
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setHubOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setHubOpen]);

  const progress = useMemo(() => {
    void completionVersion;
    if (typeof window === "undefined") {
      return { completed: 0, total: SCREEN_TOUR_IDS.length, percent: 0 };
    }
    return getTutorialProgress(window.localStorage);
  }, [completionVersion, open]);

  const filteredModules = useMemo(() => {
    const q = query.trim().toLowerCase();
    return FEATURE_TUTORIAL_MODULES.filter((mod) => {
      if (category !== "all" && mod.category !== category) return false;
      if (!q) return true;
      return (
        mod.title.toLowerCase().includes(q) ||
        mod.subtitle.toLowerCase().includes(q) ||
        mod.features.some((f) => f.toLowerCase().includes(q)) ||
        mod.shortcuts.some((s) => s.toLowerCase().includes(q))
      );
    });
  }, [category, query]);

  if (!open) return null;

  const launchTourFor = (tourId: ScreenTourId, hash?: string) => {
    const recent = getWatchProgress()[0];
    const targetAnimeId = recent?.id ?? DEMO_ANIME_ID;
    const targetEp = recent?.ep ?? 1;
    const targetLang = recent?.lang ?? "sub";

    let targetPath: string;
    switch (tourId) {
      case "home":
        targetPath = "/";
        break;
      case "browse":
        targetPath = "/browse";
        break;
      case "schedule":
        targetPath = "/schedule";
        break;
      case "seasons":
        targetPath = "/seasons";
        break;
      case "mylist":
        targetPath = "/mylist";
        break;
      case "anime":
        targetPath = location.pathname.startsWith("/anime/")
          ? location.pathname
          : `/anime/${targetAnimeId}`;
        break;
      case "watch":
        targetPath = location.pathname.startsWith("/watch/")
          ? `${location.pathname}${location.search}`
          : `/watch/${targetAnimeId}/${targetEp}?lang=${targetLang}`;
        break;
      case "settings":
        targetPath = hash ? `/settings#${hash}` : "/settings";
        break;
      case "account":
        targetPath = "/account";
        break;
      case "history":
        targetPath = "/history";
        break;
      case "stats":
        targetPath = "/stats";
        break;
    }

    setHubOpen(false);
    startScreenTour(tourId);
    const currentFull = `${location.pathname}${location.search}${location.hash}`;
    if (currentFull !== targetPath) {
      navigate(targetPath);
    }
  };

  const launchModule = (mod: FeatureTutorialModule) => {
    launchTourFor(mod.tourId, mod.hash);
  };

  const handleResetProgress = () => {
    resetAllOnboardingFlags(window.localStorage);
    bumpCompletion();
    push("Tutorial progress reset", "info", {
      detail: "First-visit tips and screen tours are ready to replay.",
    });
  };

  return (
    <div
      data-testid="feature-tutorial-hub"
      className="liquid-dialog-backdrop fixed inset-0 z-[80] flex items-center justify-center p-3 sm:p-5"
      onClick={() => setHubOpen(false)}
    >
      <div
        ref={trapRef}
        role="dialog"
        aria-modal="true"
        aria-label="Interactive Feature Tutorials"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className="glass-strong liquid-light flex max-h-[min(88dvh,820px)] w-full max-w-[920px] flex-col overflow-hidden rounded-[26px] border border-white/15 shadow-[0_32px_90px_rgba(0,0,0,0.72)]"
      >
        {/* ── Header ── */}
        <div className="flex items-start justify-between gap-4 border-b border-white/[0.08] px-5 pb-4 pt-5 sm:px-6">
          <div className="min-w-0">
            <p className="inline-flex items-center gap-1.5 text-[10.5px] font-bold uppercase tracking-[0.18em] text-[var(--accent)]">
              <BsStars size={11} />
              Interactive Guide
            </p>
            <h2 className="mt-1 text-[20px] font-semibold tracking-[-0.025em] text-white sm:text-[24px]">
              Every Zenkai Feature
            </h2>
            <p className="mt-0.5 text-[12.5px] text-[var(--ink-soft)]">
              Explore every control, gesture, and shortcut — or launch a live Spotlight tour on any screen.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setHubOpen(false)}
            aria-label="Close feature tutorials"
            className="press flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/[0.08] text-white/80 transition hover:bg-white/16 hover:text-white"
          >
            <BsX size={20} />
          </button>
        </div>

        {/* ── Progress & Filters Bar ── */}
        <div className="space-y-3 border-b border-white/[0.07] bg-white/[0.02] px-5 py-3.5 sm:px-6">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex min-w-[200px] flex-1 items-center gap-3">
              <span className="tnum shrink-0 text-[12px] font-semibold text-white">
                {progress.completed} / {progress.total} tours explored
              </span>
              <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-white/10">
                <div
                  className="h-full w-full origin-left rounded-full bg-[var(--accent)] transition-transform duration-300 will-change-transform"
                  style={{ transform: `scaleX(${Math.max(0, Math.min(1, progress.percent / 100))})` }}
                />
              </div>
              <span className="tnum shrink-0 text-[11.5px] font-semibold text-[var(--ink-soft)]">
                {progress.percent}%
              </span>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => launchTourFor("home")}
                className="press inline-flex items-center gap-1.5 rounded-full bg-[var(--accent)]/20 px-3 py-1.5 text-[11.5px] font-semibold text-[#cfe3ff] ring-1 ring-[var(--accent)]/35 transition hover:bg-[var(--accent)]/32 hover:text-white"
              >
                <BsCompass size={11} />
                Home tour
              </button>
              <button
                type="button"
                onClick={handleResetProgress}
                className="press inline-flex items-center gap-1.5 rounded-full bg-white/[0.07] px-3 py-1.5 text-[11.5px] font-semibold text-[var(--ink-soft)] transition hover:bg-white/14 hover:text-white"
              >
                <BsArrowCounterclockwise size={11} />
                Reset
              </button>
            </div>
          </div>

          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
            <div className="no-scrollbar flex flex-1 gap-1.5 overflow-x-auto pb-0.5">
              {CATEGORIES.map((cat) => {
                const active = category === cat.id;
                return (
                  <button
                    key={cat.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setCategory(cat.id)}
                    className={`press shrink-0 rounded-full px-3 py-1.5 text-[11.5px] font-semibold transition ${
                      active
                        ? "bg-white text-[#0d1220]"
                        : "bg-white/[0.07] text-white/75 hover:bg-white/14 hover:text-white"
                    }`}
                  >
                    {cat.label}
                  </button>
                );
              })}
            </div>

            <label className="relative flex h-9 w-full shrink-0 items-center rounded-full bg-black/25 px-3 ring-1 ring-white/12 sm:w-48">
              <BsSearch size={12} className="mr-2 shrink-0 text-white/50" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Find a feature…"
                aria-label="Search features and tutorials"
                className="h-full min-w-0 flex-1 bg-transparent text-[12px] text-white placeholder-white/45 outline-none"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  aria-label="Clear search"
                  className="ml-1 text-white/60 hover:text-white"
                >
                  <BsX size={15} />
                </button>
              )}
            </label>
          </div>
        </div>

        {/* ── Scrollable Feature Modules Grid ── */}
        <div className="light-scroll flex-1 overflow-y-auto px-5 py-4 sm:px-6">
          {filteredModules.length === 0 ? (
            <div className="rounded-[20px] border border-white/[0.08] bg-white/[0.03] px-6 py-10 text-center">
              <p className="text-[14px] font-semibold text-white">No features matched “{query}”</p>
              <p className="mt-1 text-[12px] text-[var(--ink-soft)]">
                Try searching for Miniplayer, Subtitles, Wallpaper, Voice, Downloads, or Schedule.
              </p>
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  setCategory("all");
                }}
                className="press mt-4 rounded-full bg-white/12 px-4 py-1.5 text-[12px] font-semibold text-white hover:bg-white/20"
              >
                Show all features
              </button>
            </div>
          ) : (
            <div className="grid gap-3.5 md:grid-cols-2">
              {filteredModules.map((mod) => {
                const done =
                  typeof window !== "undefined" &&
                  hasCompletedScreenTour(mod.tourId, window.localStorage);
                return (
                  <article
                    key={mod.id}
                    data-testid={`tutorial-card-${mod.id}`}
                    className="flex flex-col rounded-[20px] border border-white/[0.1] bg-white/[0.04] p-4 transition hover:border-white/20 hover:bg-white/[0.06]"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <h3 className="text-[14.5px] font-semibold tracking-[-0.015em] text-white">
                          {mod.title}
                        </h3>
                        <p className="mt-0.5 text-[11.5px] leading-snug text-[var(--ink-soft)]">
                          {mod.subtitle}
                        </p>
                      </div>
                      {done && (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-400/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-200">
                          <BsCheckCircleFill size={10} />
                          Done
                        </span>
                      )}
                    </div>

                    <ul className="mt-3 flex-1 space-y-1.5 text-[12px] leading-snug text-white/80">
                      {mod.features.map((feat, idx) => (
                        <li key={idx} className="flex items-start gap-2">
                          <span
                            aria-hidden="true"
                            className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]"
                          />
                          <span>{feat}</span>
                        </li>
                      ))}
                    </ul>

                    {mod.shortcuts.length > 0 && (
                      <div className="mt-3 flex flex-wrap gap-1.5">
                        {mod.shortcuts.map((tag) => (
                          <span
                            key={tag}
                            className="rounded-md bg-white/[0.07] px-2 py-0.5 font-mono text-[10.5px] font-medium text-white/75"
                          >
                            {tag}
                          </span>
                        ))}
                      </div>
                    )}

                    <div className="mt-3.5 flex items-center justify-between border-t border-white/[0.07] pt-3">
                      <span className="text-[11px] font-medium text-white/45">
                        Screen: {SCREEN_LABELS[mod.tourId]}
                      </span>
                      <button
                        type="button"
                        data-testid={`launch-tour-${mod.id}`}
                        onClick={() => launchModule(mod)}
                        className="press inline-flex items-center gap-1.5 rounded-full bg-white px-3.5 py-1.5 text-[11.5px] font-bold text-[#0e1322] transition hover:bg-white/90"
                      >
                        <BsPlayBtnFill size={11} />
                        Launch live tour
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          {/* ── Quick-Launch Strip for All 11 Live Screen Tours ── */}
          <div className="mt-5 rounded-[18px] border border-white/[0.08] bg-white/[0.03] p-3.5">
            <p className="mb-2 text-[10.5px] font-bold uppercase tracking-[0.14em] text-white/50">
              Jump directly to any screen’s live Spotlight tour
            </p>
            <div className="flex flex-wrap gap-1.5">
              {SCREEN_TOUR_IDS.map((tourId) => {
                const done =
                  typeof window !== "undefined" &&
                  hasCompletedScreenTour(tourId, window.localStorage);
                return (
                  <button
                    key={tourId}
                    type="button"
                    data-testid={`quick-tour-${tourId}`}
                    onClick={() => launchTourFor(tourId)}
                    className={`press inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[11.5px] font-semibold transition ${
                      done
                        ? "bg-emerald-400/12 text-emerald-100 ring-1 ring-emerald-400/30 hover:bg-emerald-400/20"
                        : "bg-white/[0.07] text-white/80 hover:bg-white/15 hover:text-white"
                    }`}
                  >
                    {done && <BsCheckCircleFill size={10} className="text-emerald-300" />}
                    {SCREEN_LABELS[tourId]}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
