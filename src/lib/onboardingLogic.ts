// ─────────────────────────────────────────────────────────────
//  Spotlight Coach-Mark Tours, First-Visit Contextual Tooltips
//  & All-Feature Tutorial Catalog
//
//  Pure, unit-testable onboarding state & step definitions:
//  - Uses `has_seen_onboarding` in localStorage so the launch
//    spotlight tour runs only once (unless replayed from Settings
//    or the Feature Tutorial Hub).
//  - Provides live Driver.js Spotlight Coach-Mark tours for every
//    screen in Zenkai (11 screens total, <= 5 steps per screen).
//  - Stores per-tab contextual tooltip flags & per-screen tour
//    completion separately so every feature can be learned at the
//    user's own pace.
// ─────────────────────────────────────────────────────────────

export const ONBOARDING_FLAG_KEY = "has_seen_onboarding";
export const CONTEXTUAL_TIP_PREFIX = "zenkai.tip.";
export const SCREEN_TOUR_PREFIX = "zenkai.tour.";

export const SCREEN_TOUR_IDS = [
  "home",
  "browse",
  "schedule",
  "seasons",
  "mylist",
  "anime",
  "watch",
  "settings",
  "account",
  "history",
  "stats",
] as const;

export type ScreenTourId = (typeof SCREEN_TOUR_IDS)[number];
export type ContextualTipId = Exclude<ScreenTourId, "home">;
export type SpotlightStepId = string;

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

export type TutorialCategory =
  | "all"
  | "player"
  | "discovery"
  | "appearance"
  | "library"
  | "offline";

export interface FeatureTutorialModule {
  id: string;
  tourId: ScreenTourId;
  category: Exclude<TutorialCategory, "all">;
  title: string;
  subtitle: string;
  route: string;
  /** Optional section anchor on Settings or detail pages. */
  hash?: string;
  /** Concrete user-facing features explained in this tutorial module. */
  features: readonly string[];
  /** Key shortcuts or touch gestures highlighted as quick-reference tags. */
  shortcuts: readonly string[];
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
    title: "Account, Tutorials & Settings",
    description: "Sync your account, open the all-feature Tutorial Hub, or tweak Settings.",
    side: "bottom",
    align: "end",
  },
];

/** Complete per-screen Driver.js Spotlight Coach-Mark tours (every screen <= 5 steps). */
export const SCREEN_SPOTLIGHT_TOURS: Record<ScreenTourId, readonly SpotlightStepSpec[]> = {
  home: HOME_SPOTLIGHT_STEPS,
  watch: [
    {
      id: "watch-player",
      selector: '[data-tour="watch-player"]',
      title: "YouTube-Grade Video Player",
      description:
        "Double-tap ripples, chapters, slide-up fine scrub, Theater (T), Miniplayer (I), Ambient Mode, Stable Volume & right-click Stats for nerds.",
      side: "bottom",
      align: "center",
    },
    {
      id: "watch-transport",
      selector: '[data-tour="watch-transport"]',
      title: "Episodes, Servers & Landscape",
      description:
        "Jump episodes, switch direct ad-free servers, or lock full-screen landscape without losing your spot.",
      side: "top",
      align: "center",
    },
    {
      id: "watch-download",
      selector: '[data-tour="watch-download"]',
      title: "Turbo MP4 Downloads",
      description:
        "Save episodes offline with up to 32× parallel segments and matching .vtt subtitles.",
      side: "bottom",
      align: "end",
    },
    {
      id: "watch-options",
      selector: '[data-tour="watch-options"]',
      title: "SUB / DUB, Ad-Free & Cinema Modes",
      description:
        "Toggle SUB or DUB, Strict Ad-Free mode, Auto-next, Theater, Miniplayer, or Dim the lights.",
      side: "bottom",
      align: "end",
    },
  ],
  settings: [
    {
      id: "settings-subtitles",
      selector: "#subtitles",
      title: "Live Subtitle Studio",
      description:
        "Pick cinema presets, fonts, colors, drop shadows, and timing sync offset with an instant live preview.",
      side: "bottom",
      align: "center",
    },
    {
      id: "settings-playback",
      selector: "#playback",
      title: "Playback & Auto-Skip",
      description:
        "Set default quality, speed, seek step, SUB/DUB track, auto-skip Intro/Outro, and next-episode prefetch.",
      side: "bottom",
      align: "center",
    },
    {
      id: "settings-servers",
      selector: "#servers",
      title: "Own Player & Ad-Free Shield",
      description:
        "Force Zenkai's player across all servers, block third-party embeds, and race all direct engines in parallel.",
      side: "bottom",
      align: "center",
    },
    {
      id: "settings-notifications",
      selector: "#notifications",
      title: "Downloads & Episode Push Alerts",
      description:
        "Choose Turbo 32× downloads, enable 60-minute premiere heads-ups, and send a live test notification.",
      side: "bottom",
      align: "center",
    },
    {
      id: "settings-appearance",
      selector: "#appearance",
      title: "Liquid Glass & 5 Photo Wallpapers",
      description:
        "Adjust glass clarity, switch Dusk/gradient backdrops, upload up to 5 custom photos, or replay any tutorial.",
      side: "top",
      align: "center",
    },
  ],
  browse: [
    {
      id: "browse-search",
      selector: '[data-tour="browse-search"]',
      title: "Live Catalog Search",
      description: "Search thousands of anime by English or Japanese title — press ⌘K or / from anywhere.",
      side: "bottom",
      align: "start",
    },
    {
      id: "browse-filters",
      selector: '[data-tour="browse-filters"]',
      mobileSelector: '[data-tour="browse-filters-toggle"]',
      title: "Multi-Facet Filters",
      description: "Combine formats, genres, seasons, release years, and animation studios simultaneously.",
      side: "right",
      mobileSide: "bottom",
      align: "start",
    },
    {
      id: "browse-sorts",
      selector: '[data-tour="browse-sorts"]',
      title: "Sort & Layout Switch",
      description: "Sort by popularity, score, or release date, and flip between Grid posters and List view.",
      side: "bottom",
      align: "start",
    },
  ],
  schedule: [
    {
      id: "schedule-mode",
      selector: '[data-tour="schedule-mode"]',
      title: "Simulcast Week & Upcoming",
      description: "Switch between this week's live simulcast lineup and announced upcoming seasonal premieres.",
      side: "bottom",
      align: "end",
    },
    {
      id: "schedule-days",
      selector: '[data-tour="schedule-days"]',
      title: "7-Day Local Broadcast Clock",
      description: "Every episode airing time is automatically converted into your device's local timezone.",
      side: "bottom",
      align: "start",
    },
    {
      id: "schedule-filter",
      selector: '[data-tour="schedule-filter"]',
      title: "Following & Episode Bells",
      description: "Filter to shows you follow and tap any bell icon to trigger real episode drop reminders.",
      side: "bottom",
      align: "start",
    },
  ],
  seasons: [
    {
      id: "seasons-quick",
      selector: '[data-tour="seasons-quick"]',
      title: "Current & Upcoming Seasons",
      description: "Jump straight into this season's top shows or preview the next three announced anime seasons.",
      side: "bottom",
      align: "start",
    },
    {
      id: "seasons-picker",
      selector: '[data-tour="seasons-picker"]',
      title: "Seasonal Archive Picker",
      description: "Browse Winter, Spring, Summer, and Fall lineups all the way back to 2015.",
      side: "bottom",
      align: "start",
    },
    {
      id: "seasons-schedule",
      selector: '[data-tour="seasons-schedule"]',
      title: "Link to Airing Schedule",
      description: "Jump directly to upcoming release countdowns and set premiere reminders.",
      side: "bottom",
      align: "end",
    },
  ],
  mylist: [
    {
      id: "mylist-summary",
      selector: '[data-tour="mylist-summary"]',
      title: "Your Anime Snapshot",
      description: "Track total saved titles, watched episodes, completed series, and active shows at a glance.",
      side: "bottom",
      align: "center",
    },
    {
      id: "mylist-tabs",
      selector: '[data-tour="mylist-tabs"]',
      title: "Smart Status Shelves",
      description: "Organize every series into Watching, Plan, Done, Hold, or Dropped — synced with your account.",
      side: "bottom",
      align: "start",
    },
    {
      id: "mylist-following",
      selector: '[data-tour="mylist-following"]',
      title: "Personal Airing Timetable",
      description: "Jump straight to broadcast times for the shows you're currently watching.",
      side: "bottom",
      align: "end",
    },
  ],
  anime: [
    {
      id: "anime-actions",
      selector: '[data-tour="anime-actions"]',
      title: "Instant Play, Alerts & Downloads",
      description: "Start watching, toggle SUB/DUB, enable episode alerts, or open the fast MP4 downloader.",
      side: "bottom",
      align: "start",
    },
    {
      id: "anime-episodes",
      selector: '[data-tour="anime-episodes"]',
      title: "Episode Picker & Range Jump",
      description: "Switch SUB/DUB tracks, jump straight to any episode number, and see watched indicators.",
      side: "top",
      align: "center",
    },
    {
      id: "anime-tracking",
      selector: '[data-tour="anime-tracking"]',
      title: "Library Status & 10-Star Rating",
      description: "Add this series to your list, rate it 1–10, and keep watch progress synced everywhere.",
      side: "left",
      mobileSide: "top",
      align: "start",
    },
  ],
  account: [
    {
      id: "account-card",
      selector: '[data-tour="account-card"]',
      title: "Cross-Device Cloud Sync",
      description:
        "Sign in or create a Zenkai account to sync My List, Continue Watching, reminders, and appearance across Web & Android.",
      side: "bottom",
      align: "center",
    },
    {
      id: "nav-profile",
      selector: '[data-tour="nav-profile"]',
      title: "Quick Profile Switcher",
      description: "Open your profile menu anytime to access History, Stats, Tutorials, and Settings.",
      side: "bottom",
      align: "end",
    },
  ],
  history: [
    {
      id: "history-content",
      selector: '[data-tour="history-content"]',
      title: "Day-Grouped Watch History",
      description: "Every episode you stream is grouped by day so you can resume the exact episode in one tap.",
      side: "bottom",
      align: "center",
    },
    {
      id: "nav-notifications",
      selector: '[data-tour="nav-notifications"]',
      title: "Notification Center",
      description: "Check recent episode drops and airing reminders right from the top bar.",
      side: "bottom",
      align: "end",
    },
  ],
  stats: [
    {
      id: "stats-overview",
      selector: '[data-tour="stats-overview"]',
      title: "Watch Time & Achievements",
      description:
        "Unlock milestone badges, inspect 7-day watch streaks, top genres, and your highest-rated anime.",
      side: "bottom",
      align: "center",
    },
    {
      id: "stats-mylist",
      selector: '[data-tour="stats-mylist"]',
      title: "Manage Tracked Titles",
      description: "Head to My List to rate shows and update statuses that power these live charts.",
      side: "bottom",
      align: "end",
    },
  ],
};

/** Non-blocking contextual tooltips shown once per secondary tab/screen. */
export const CONTEXTUAL_TIPS: Record<ContextualTipId, ContextualTipSpec> = {
  watch: {
    id: "watch",
    title: "YouTube-Grade Player Ready",
    description:
      "Double-tap to seek, press T for Theater or I for Miniplayer, right-click for Stats for nerds.",
  },
  settings: {
    id: "settings",
    title: "Make Zenkai Yours",
    description: "Style live subtitles, alerts, Turbo downloads, and up to 5 custom photo wallpapers.",
  },
  schedule: {
    id: "schedule",
    title: "Episode Alerts",
    description: "Tap the bell on any airing show to get notified when new episodes drop.",
  },
  seasons: {
    id: "seasons",
    title: "Seasonal Archive & Premieres",
    description: "Jump between this season and upcoming releases, or browse back to 2015.",
  },
  mylist: {
    id: "mylist",
    title: "Your Synced Library",
    description: "Track Watching, Completed, and Plan lists — saved locally and synced when signed in.",
  },
  anime: {
    id: "anime",
    title: "Series Dossier",
    description: "Watch in SUB/DUB, download MP4s, rate 1–10, and inspect trailers, cast & themes.",
  },
  browse: {
    id: "browse",
    title: "Smart Filters",
    description: "Mix genres, formats, studios, and sorting to uncover your next favorite anime.",
  },
  account: {
    id: "account",
    title: "Cloud Account Sync",
    description: "Sign in to sync your list, history, ratings, and Liquid Glass theme across devices.",
  },
  history: {
    id: "history",
    title: "Instant Resume History",
    description: "Pick up any recent episode right where you left off in a single tap.",
  },
  stats: {
    id: "stats",
    title: "Stats & Achievements",
    description: "Every watched episode and rating unlocks badges and builds your personal charts.",
  },
};

/** Complete Interactive Feature Tutorial Hub covering every single feature in Zenkai. */
export const FEATURE_TUTORIAL_MODULES: readonly FeatureTutorialModule[] = [
  {
    id: "youtube-player",
    tourId: "watch",
    category: "player",
    title: "YouTube-Grade Video Player",
    subtitle: "Full cinema controls, gestures, chapters, Miniplayer & Stats for nerds",
    route: "/watch",
    features: [
      "Double-tap left/right ripples for cumulative seek + hold screen for instant 2× speed",
      "Slide-up on the timeline for 0.25× fine scrubbing & clickable chapter segments (Intro/Episode/Outro)",
      "Theater Mode (T), Floating in-page Miniplayer (I), Picture-in-Picture & Landscape rotation",
      "Ambient Mode live edge glow, Stable Volume compressor + 200% Audio Boost & Loop Video",
      "Right-click Context Menu: Copy URL at current timestamp (?t=), Loop & Stats for nerds",
      "Custom speed slider (0.25×–2.0×), Frame step (, / .), A-B Loop, Sleep Timer & Frame Screenshot",
    ],
    shortcuts: ["Space / K", "J / L", "T Theater", "I Miniplayer", "0–9 Jump", "Shift+N/P", ", / . Frame", "? Help"],
  },
  {
    id: "subtitles-audio",
    tourId: "settings",
    category: "player",
    title: "Subtitles & Audio Studio",
    subtitle: "Broadcast-grade styling, timing sync & local .vtt/.srt upload",
    route: "/settings",
    hash: "subtitles",
    features: [
      "5 one-tap cinema presets plus custom font, size, color, stroke edge & Liquid Glass backdrop",
      "Live timing sync offset (-5s to +5s) and instant caption resize (+ / - keys in player)",
      "Upload your own local .vtt or .srt subtitle files directly inside the player",
      "Seamless SUB ↔ DUB switching and server racing without losing your playback timestamp",
    ],
    shortcuts: ["C Captions", "+ / - Size", "S Skip Intro", "Live Preview"],
  },
  {
    id: "discovery-voice",
    tourId: "home",
    category: "discovery",
    title: "Home, Instant Search & Voice Search",
    subtitle: "Find any anime hands-free or jump anywhere with the Command Palette",
    route: "/",
    features: [
      "Instant title search plus hands-free Voice Search on Web and Android",
      "Global Command Palette (⌘K or /) to search anime and jump to any screen in milliseconds",
      "Continue Watching carousel that remembers your exact episode & timestamp automatically",
      "Curated Trending, Seasonal, Top Rated, and Surprise Me random anime discovery",
    ],
    shortcuts: ["⌘K / / Search", "Mic Voice Search", "? Shortcuts"],
  },
  {
    id: "browse-seasons-detail",
    tourId: "browse",
    category: "discovery",
    title: "Smart Browse, Seasons & Series Hub",
    subtitle: "Filter by genre, studio, year, format & explore full series dossiers",
    route: "/browse",
    features: [
      "Combine multi-genre, format (TV/Movie/OVA), season, release year & studio filters",
      "Switch cleanly between visual Poster Grid and detailed List views",
      "Explore current, upcoming, and archive anime seasons back to 2015 on the Seasons page",
      "Full Series pages with Trailers, Characters, Voice Actors, Theme Songs & Reviews",
    ],
    shortcuts: ["Grid / List", "Multi-Filter", "Seasons Archive"],
  },
  {
    id: "seasons-archive",
    tourId: "seasons",
    category: "discovery",
    title: "Seasonal Lineups & Upcoming Releases",
    subtitle: "Track what's airing now and preview upcoming anime seasons",
    route: "/seasons",
    features: [
      "One-tap quick pills for This Season and the next 3 upcoming seasonal lineups",
      "Instant year & season switcher covering a decade of anime releases",
      "Live countdown badges right on posters showing when the next episode premieres",
    ],
    shortcuts: ["Prev / Next Season", "Premiere Badges"],
  },
  {
    id: "schedule-notifications",
    tourId: "schedule",
    category: "discovery",
    title: "Airing Schedule & Episode Notifications",
    subtitle: "7-day local broadcast clock, bell alerts & system push reminders",
    route: "/schedule",
    features: [
      "Simulcast broadcast times converted automatically into your device's local timezone",
      "Tap the bell icon on any show for instant episode drop alerts & 60-minute heads-ups",
      "Filter the week to only shows you follow or switch to Upcoming seasonal premieres",
      "Notification Center in the navbar + real browser & Android native push notifications",
    ],
    shortcuts: ["← / → Days", "Following Filter", "Bell Reminders"],
  },
  {
    id: "appearance-wallpapers",
    tourId: "settings",
    category: "appearance",
    title: "Liquid Glass & 5 Custom Photo Wallpapers",
    subtitle: "Ultra Clear glass optics, Dusk preset & personal wallpaper gallery",
    route: "/settings",
    hash: "appearance",
    features: [
      "Ultra Clear Liquid Glass default with live Glass Tint slider and Specular Optics toggle",
      "Default Dusk ambiance plus curated gradient wallpapers accessible from the navbar droplet",
      "Upload and save up to 5 custom photo wallpapers from your phone or computer with dim slider",
      "Lite Glass mode for ultra-smooth 60fps scrolling on battery-saving devices",
    ],
    shortcuts: ["Up to 5 Photos", "Ultra Clear Glass", "Lite Mode"],
  },
  {
    id: "downloads-android",
    tourId: "settings",
    category: "offline",
    title: "Turbo MP4 Downloads & Android App",
    subtitle: "32× parallel segment engine, offline subtitles & Ad-Free Shield",
    route: "/settings",
    hash: "downloads",
    features: [
      "Turbo Download Engine pulls up to 32 parallel segments for blazing-fast MP4 saves",
      "Optional automatic .vtt subtitle bundling beside every downloaded episode",
      "Dedicated Android APK with native splash intro, Ad & Redirect Shield, and 1-tap updates",
      "Strict Ad-Free Mode & Universal Own Player block popups and third-party redirects",
    ],
    shortcuts: ["Turbo 32×", "MP4 + .VTT", "Android APK"],
  },
  {
    id: "library-account-sync",
    tourId: "mylist",
    category: "library",
    title: "My List & Cross-Device Cloud Sync",
    subtitle: "Organize every series, rate 1–10 & sync across Web and Android",
    route: "/mylist",
    features: [
      "Track Watching, Plan, Completed, On Hold, and Dropped shelves with instant counts",
      "Rate series 1–10 and jump directly to your personal Following broadcast schedule",
      "Optional Zenkai Cloud Account syncs lists, history, ratings & appearance across devices",
      "Export or import your full Zenkai settings backup as a single JSON file anytime",
    ],
    shortcuts: ["5 Shelves", "1–10 Rating", "Cloud Sync"],
  },
  {
    id: "account-profile",
    tourId: "account",
    category: "library",
    title: "Account & Cloud Preferences",
    subtitle: "Sign in, edit your profile & keep your anime world synced everywhere",
    route: "/account",
    features: [
      "Create an account or sign in anytime — guest mode always works with zero lock-in",
      "Automatically merges and syncs My List, Continue Watching, reminders & glass settings",
      "Update your display name or reset your password securely in one place",
    ],
    shortcuts: ["Guest or Cloud", "Auto-Merge Sync"],
  },
  {
    id: "history-stats",
    tourId: "stats",
    category: "library",
    title: "Watch History, Stats & Achievements",
    subtitle: "Day-grouped resume log, 7-day activity charts & milestone badges",
    route: "/stats",
    features: [
      "Day-grouped History page lets you resume any recently played episode in one tap",
      "Live Watch Stats track total hours watched, average score, status donut & top genres",
      "Unlock collectible Achievements as you watch episodes, finish series, and rate shows",
    ],
    shortcuts: ["7-Day Chart", "Achievements", "1-Tap Resume"],
  },
];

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

export function screenTourKey(tourId: ScreenTourId): string {
  return `${SCREEN_TOUR_PREFIX}${tourId}`;
}

export function hasCompletedScreenTour(
  tourId: ScreenTourId,
  storage?: StorageLike | null
): boolean {
  if (!storage) return false;
  try {
    if (tourId === "home" && hasSeenOnboarding(storage)) return true;
    return storage.getItem(screenTourKey(tourId)) === "true";
  } catch {
    return false;
  }
}

export function markScreenTourCompleted(
  tourId: ScreenTourId,
  storage?: StorageLike | null
): void {
  if (!storage) return;
  try {
    storage.setItem(screenTourKey(tourId), "true");
    if (tourId === "home") {
      setHasSeenOnboarding(true, storage);
    }
  } catch {
    /* ignore */
  }
}

export function getCompletedScreenTours(
  storage?: StorageLike | null
): ScreenTourId[] {
  return SCREEN_TOUR_IDS.filter((id) => hasCompletedScreenTour(id, storage));
}

export function getTutorialProgress(storage?: StorageLike | null): {
  completed: number;
  total: number;
  percent: number;
} {
  const total = SCREEN_TOUR_IDS.length;
  const completed = getCompletedScreenTours(storage).length;
  const percent = total > 0 ? Math.round((completed / total) * 100) : 0;
  return { completed, total, percent };
}

export function routeToScreenTourId(pathname: string): ScreenTourId | null {
  if (pathname === "/" || pathname === "") return "home";
  if (pathname.startsWith("/browse")) return "browse";
  if (pathname.startsWith("/schedule")) return "schedule";
  if (pathname.startsWith("/seasons")) return "seasons";
  if (pathname.startsWith("/mylist")) return "mylist";
  if (pathname.startsWith("/anime/")) return "anime";
  if (pathname.startsWith("/watch/")) return "watch";
  if (pathname.startsWith("/settings")) return "settings";
  if (pathname.startsWith("/account")) return "account";
  if (pathname.startsWith("/history")) return "history";
  if (pathname.startsWith("/stats")) return "stats";
  return null;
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
    for (const tourId of SCREEN_TOUR_IDS) {
      if (storage.removeItem) {
        storage.removeItem(screenTourKey(tourId));
      } else {
        storage.setItem(screenTourKey(tourId), "false");
      }
    }
  } catch {
    /* ignore */
  }
}
