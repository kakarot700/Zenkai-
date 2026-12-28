// ─────────────────────────────────────────────────────────────
//  Wave 2B Track 3 — Smart Canon / Filler / Arc Navigator &
//  "Skip Filler" Auto-Router
//
//  Self-contained, typed episode & story-arc classification engine:
//   - Classifies episodes as `canon`, `mixed`, `filler`, `anime-canon`, or `recap`.
//   - Computes arc progress, episode ranges, and filler percentages.
//   - Computes the next canon/watchable episode cleanly while honoring user
//     policy toggles (`skipFiller`, `includeMixed`, `includeAnimeCanon`,
//     `includeRecap`) and end-of-series / all-remaining-filler edge cases.
//   - Generates clear filler-skip advisories (e.g.
//     "Skipping Filler Episodes 136–219 → Jumping to Ep 220").
// ─────────────────────────────────────────────────────────────

export type EpisodeCanonType = "canon" | "mixed" | "filler" | "anime-canon" | "recap";

export interface EpisodeCanonEntry {
  episode: number;
  type: EpisodeCanonType;
  title?: string;
  arcId?: string;
  notes?: string;
}

export interface StoryArc {
  id: string;
  name: string;
  startEpisode: number;
  endEpisode: number;
  /** Default classification for episodes in this arc if not individually listed. */
  defaultType?: EpisodeCanonType;
  summary?: string;
}

export interface SeriesCanonGuide {
  seriesId: string;
  seriesTitle: string;
  totalEpisodes: number;
  arcs: StoryArc[];
  episodes: EpisodeCanonEntry[];
}

export interface CanonRouterPreferences {
  /** When true, skip `filler` episodes (default: true). */
  skipFiller: boolean;
  /** When true, keep `mixed` (manga canon + filler) episodes (default: true). */
  includeMixed: boolean;
  /** When true, keep `anime-canon` episodes (default: true). */
  includeAnimeCanon: boolean;
  /** When true, keep `recap` episodes (default: false). */
  includeRecap: boolean;
}

export const DEFAULT_CANON_ROUTER_PREFERENCES: Readonly<CanonRouterPreferences> = {
  skipFiller: true,
  includeMixed: true,
  includeAnimeCanon: true,
  includeRecap: false,
};

export interface EpisodeClassification {
  episode: number;
  type: EpisodeCanonType;
  title?: string;
  notes?: string;
  watchable: boolean;
  arc: {
    id: string;
    name: string;
    startEpisode: number;
    endEpisode: number;
    episodeInArc: number;
    arcTotalEpisodes: number;
    arcProgressPercent: number;
    arcFillerPercent: number;
  } | null;
}

export type NextCanonRouteReason =
  | "next-sequential"
  | "skipped-filler"
  | "end-of-series"
  | "all-remaining-filler";

export interface NextCanonRouteResult {
  fromEpisode: number;
  nextEpisode: number | null;
  nextEpisodeType: EpisodeCanonType | null;
  skippedEpisodes: number[];
  skippedCount: number;
  reason: NextCanonRouteReason;
  advisory: string | null;
}

export interface ArcNavigationSummary {
  id: string;
  name: string;
  startEpisode: number;
  endEpisode: number;
  totalEpisodes: number;
  counts: Record<EpisodeCanonType, number>;
  fillerPercent: number;
  canonPercent: number;
  firstWatchableEpisode: number | null;
  status: "completed" | "current" | "upcoming";
  progressPercent: number;
}

function resolvePreferences(
  prefs?: Partial<CanonRouterPreferences>
): CanonRouterPreferences {
  return {
    skipFiller: prefs?.skipFiller ?? DEFAULT_CANON_ROUTER_PREFERENCES.skipFiller,
    includeMixed: prefs?.includeMixed ?? DEFAULT_CANON_ROUTER_PREFERENCES.includeMixed,
    includeAnimeCanon:
      prefs?.includeAnimeCanon ?? DEFAULT_CANON_ROUTER_PREFERENCES.includeAnimeCanon,
    includeRecap: prefs?.includeRecap ?? DEFAULT_CANON_ROUTER_PREFERENCES.includeRecap,
  };
}

/**
 * Return whether an episode classification should be watched under the given preferences.
 */
export function isEpisodeWatchable(
  type: EpisodeCanonType,
  preferences?: Partial<CanonRouterPreferences>
): boolean {
  const prefs = resolvePreferences(preferences);
  if (!prefs.skipFiller) return true;

  switch (type) {
    case "canon":
      return true;
    case "mixed":
      return prefs.includeMixed;
    case "anime-canon":
      return prefs.includeAnimeCanon;
    case "recap":
      return prefs.includeRecap;
    case "filler":
      return false;
  }
}

/**
 * Normalize a series canon guide: sorts arcs by `startEpisode`, deduplicates
 * episode entries (later entry wins), and fills missing episode numbers up to
 * `totalEpisodes` using the enclosing arc's `defaultType` (or `"canon"`).
 */
export function normalizeSeriesCanonGuide(guide: SeriesCanonGuide): SeriesCanonGuide {
  const arcs = [...guide.arcs].sort((a, b) => a.startEpisode - b.startEpisode);

  const explicitMap = new Map<number, EpisodeCanonEntry>();
  let maxEpisode = Math.max(0, Math.floor(guide.totalEpisodes));

  for (let i = 0; i < arcs.length; i += 1) {
    if (arcs[i].endEpisode > maxEpisode) maxEpisode = arcs[i].endEpisode;
  }
  for (let i = 0; i < guide.episodes.length; i += 1) {
    const entry = guide.episodes[i];
    if (!Number.isFinite(entry.episode) || entry.episode < 1) continue;
    const epNum = Math.floor(entry.episode);
    explicitMap.set(epNum, { ...entry, episode: epNum });
    if (epNum > maxEpisode) maxEpisode = epNum;
  }

  const findArc = (ep: number): StoryArc | undefined => {
    for (let i = 0; i < arcs.length; i += 1) {
      if (ep >= arcs[i].startEpisode && ep <= arcs[i].endEpisode) {
        return arcs[i];
      }
    }
    return undefined;
  };

  const normalizedEpisodes: EpisodeCanonEntry[] = [];
  for (let ep = 1; ep <= maxEpisode; ep += 1) {
    const explicit = explicitMap.get(ep);
    const arc = findArc(ep);
    if (explicit) {
      normalizedEpisodes.push({
        ...explicit,
        arcId: explicit.arcId ?? arc?.id,
      });
    } else {
      normalizedEpisodes.push({
        episode: ep,
        type: arc?.defaultType ?? "canon",
        arcId: arc?.id,
      });
    }
  }

  return {
    seriesId: guide.seriesId,
    seriesTitle: guide.seriesTitle,
    totalEpisodes: maxEpisode,
    arcs,
    episodes: normalizedEpisodes,
  };
}

/**
 * Convenience builder to construct a normalized `SeriesCanonGuide` from compact
 * arc definitions and optional filler/mixed/anime-canon/recap ranges.
 */
export function createSeriesCanonGuide(input: {
  seriesId: string;
  seriesTitle: string;
  totalEpisodes: number;
  arcs: StoryArc[];
  episodes?: EpisodeCanonEntry[];
  ranges?: Array<{ start: number; end: number; type: EpisodeCanonType }>;
}): SeriesCanonGuide {
  const expanded: EpisodeCanonEntry[] = [];
  const ranges = input.ranges ?? [];
  for (let r = 0; r < ranges.length; r += 1) {
    const range = ranges[r];
    for (let ep = range.start; ep <= range.end; ep += 1) {
      expanded.push({ episode: ep, type: range.type });
    }
  }
  if (input.episodes) {
    for (let i = 0; i < input.episodes.length; i += 1) {
      expanded.push(input.episodes[i]);
    }
  }
  return normalizeSeriesCanonGuide({
    seriesId: input.seriesId,
    seriesTitle: input.seriesTitle,
    totalEpisodes: input.totalEpisodes,
    arcs: input.arcs,
    episodes: expanded,
  });
}

function computeArcFillerPercent(
  normalized: SeriesCanonGuide,
  arc: StoryArc
): number {
  let total = 0;
  let filler = 0;
  for (let i = 0; i < normalized.episodes.length; i += 1) {
    const ep = normalized.episodes[i];
    if (ep.episode >= arc.startEpisode && ep.episode <= arc.endEpisode) {
      total += 1;
      if (ep.type === "filler" || ep.type === "recap") {
        filler += 1;
      }
    }
  }
  if (total === 0) return 0;
  return Math.round((filler / total) * 100);
}

/**
 * Classify a specific episode and return its enclosing story arc, arc progress,
 * and arc filler percentage.
 */
export function classifyEpisode(
  guide: SeriesCanonGuide,
  episodeNumber: number,
  preferences?: Partial<CanonRouterPreferences>
): EpisodeClassification | null {
  if (!Number.isFinite(episodeNumber) || episodeNumber < 1) return null;
  const epNum = Math.floor(episodeNumber);
  const normalized = normalizeSeriesCanonGuide(guide);
  if (epNum > normalized.totalEpisodes) return null;

  const entry = normalized.episodes[epNum - 1];
  if (!entry) return null;

  let arc: StoryArc | null = null;
  for (let i = 0; i < normalized.arcs.length; i += 1) {
    const candidate = normalized.arcs[i];
    if (
      (entry.arcId && candidate.id === entry.arcId) ||
      (epNum >= candidate.startEpisode && epNum <= candidate.endEpisode)
    ) {
      arc = candidate;
      break;
    }
  }

  const arcMeta = arc
    ? (() => {
        const arcTotalEpisodes = Math.max(1, arc.endEpisode - arc.startEpisode + 1);
        const episodeInArc = Math.max(1, Math.min(arcTotalEpisodes, epNum - arc.startEpisode + 1));
        const arcProgressPercent = Math.round((episodeInArc / arcTotalEpisodes) * 100);
        const arcFillerPercent = computeArcFillerPercent(normalized, arc);
        return {
          id: arc.id,
          name: arc.name,
          startEpisode: arc.startEpisode,
          endEpisode: arc.endEpisode,
          episodeInArc,
          arcTotalEpisodes,
          arcProgressPercent,
          arcFillerPercent,
        };
      })()
    : null;

  return {
    episode: entry.episode,
    type: entry.type,
    title: entry.title,
    notes: entry.notes,
    watchable: isEpisodeWatchable(entry.type, preferences),
    arc: arcMeta,
  };
}

/**
 * Format a concise human-readable filler-skip advisory such as:
 *  - `"Skipping Filler Episodes 136–219 → Jumping to Ep 220"`
 *  - `"Skipping Filler Episode 14 → Jumping to Ep 15"`
 */
export function formatFillerSkipAdvisory(
  skippedEpisodes: readonly number[],
  targetEpisode: number | null
): string | null {
  if (skippedEpisodes.length === 0) return null;

  const sorted = [...skippedEpisodes].sort((a, b) => a - b);
  const ranges: Array<[number, number]> = [];
  let rangeStart = sorted[0];
  let rangeEnd = sorted[0];

  for (let i = 1; i < sorted.length; i += 1) {
    const ep = sorted[i];
    if (ep === rangeEnd + 1) {
      rangeEnd = ep;
    } else {
      ranges.push([rangeStart, rangeEnd]);
      rangeStart = ep;
      rangeEnd = ep;
    }
  }
  ranges.push([rangeStart, rangeEnd]);

  const formattedRanges = ranges
    .map(([start, end]) => (start === end ? `${start}` : `${start}–${end}`))
    .join(", ");

  const noun = sorted.length === 1 ? "Episode" : "Episodes";

  if (targetEpisode === null) {
    return `Remaining ${noun} ${formattedRanges} are filler — series canon complete`;
  }

  return `Skipping Filler ${noun} ${formattedRanges} → Jumping to Ep ${targetEpisode}`;
}

/**
 * Compute the next watchable/canon episode after `currentEpisode`, honoring
 * user preferences (`skipFiller`, `includeMixed`, `includeAnimeCanon`,
 * `includeRecap`) and handling end-of-series & all-remaining-filler cleanly.
 */
export function computeNextCanonEpisode(
  guide: SeriesCanonGuide,
  currentEpisode: number,
  preferences?: Partial<CanonRouterPreferences>
): NextCanonRouteResult {
  const normalized = normalizeSeriesCanonGuide(guide);
  const fromEp = Number.isFinite(currentEpisode) ? Math.max(0, Math.floor(currentEpisode)) : 0;

  if (fromEp >= normalized.totalEpisodes || normalized.totalEpisodes === 0) {
    return {
      fromEpisode: fromEp,
      nextEpisode: null,
      nextEpisodeType: null,
      skippedEpisodes: [],
      skippedCount: 0,
      reason: "end-of-series",
      advisory: null,
    };
  }

  const skipped: number[] = [];

  for (let ep = fromEp + 1; ep <= normalized.totalEpisodes; ep += 1) {
    const entry = normalized.episodes[ep - 1];
    if (!entry) continue;

    if (isEpisodeWatchable(entry.type, preferences)) {
      const reason: NextCanonRouteReason =
        skipped.length > 0 ? "skipped-filler" : "next-sequential";
      return {
        fromEpisode: fromEp,
        nextEpisode: entry.episode,
        nextEpisodeType: entry.type,
        skippedEpisodes: skipped,
        skippedCount: skipped.length,
        reason,
        advisory: skipped.length > 0 ? formatFillerSkipAdvisory(skipped, entry.episode) : null,
      };
    }

    skipped.push(entry.episode);
  }

  return {
    fromEpisode: fromEp,
    nextEpisode: null,
    nextEpisodeType: null,
    skippedEpisodes: skipped,
    skippedCount: skipped.length,
    reason: "all-remaining-filler",
    advisory: formatFillerSkipAdvisory(skipped, null),
  };
}

/**
 * Build arc-by-arc navigation summaries with episode ranges, canon/filler
 * breakdown, first watchable episode in each arc, and progress relative to
 * `currentEpisode`.
 */
export function getArcNavigationSummaries(
  guide: SeriesCanonGuide,
  currentEpisode = 0,
  preferences?: Partial<CanonRouterPreferences>
): ArcNavigationSummary[] {
  const normalized = normalizeSeriesCanonGuide(guide);
  const cur = Number.isFinite(currentEpisode) ? Math.max(0, Math.floor(currentEpisode)) : 0;

  return normalized.arcs.map((arc) => {
    const counts: Record<EpisodeCanonType, number> = {
      canon: 0,
      mixed: 0,
      filler: 0,
      "anime-canon": 0,
      recap: 0,
    };
    let firstWatchableEpisode: number | null = null;
    let total = 0;

    for (let ep = arc.startEpisode; ep <= arc.endEpisode; ep += 1) {
      const entry = normalized.episodes[ep - 1];
      if (!entry) continue;
      total += 1;
      counts[entry.type] += 1;
      if (firstWatchableEpisode === null && isEpisodeWatchable(entry.type, preferences)) {
        firstWatchableEpisode = entry.episode;
      }
    }

    const fillerTotal = counts.filler + counts.recap;
    const canonTotal = total - fillerTotal;
    const fillerPercent = total > 0 ? Math.round((fillerTotal / total) * 100) : 0;
    const canonPercent = total > 0 ? Math.round((canonTotal / total) * 100) : 0;

    let status: "completed" | "current" | "upcoming" = "upcoming";
    let progressPercent = 0;
    if (cur >= arc.endEpisode && total > 0) {
      status = "completed";
      progressPercent = 100;
    } else if (cur >= arc.startEpisode && cur <= arc.endEpisode && total > 0) {
      status = "current";
      progressPercent = Math.round(((cur - arc.startEpisode + 1) / total) * 100);
    }

    return {
      id: arc.id,
      name: arc.name,
      startEpisode: arc.startEpisode,
      endEpisode: arc.endEpisode,
      totalEpisodes: total,
      counts,
      fillerPercent,
      canonPercent,
      firstWatchableEpisode,
      status,
      progressPercent,
    };
  });
}

// ── Phase 5: Unified Canon Router for Live Episode Lists ─────

export interface EpisodeMetadataInput {
  id: string;
  number: number;
  title?: string | null;
  isFiller?: boolean;
  isRecap?: boolean;
  canonType?: EpisodeCanonType;
}

export interface UnifiedCanonNextResult<T extends EpisodeMetadataInput = EpisodeMetadataInput> {
  fromEpisode: number;
  nextEpisode: T | null;
  nextEpisodeType: EpisodeCanonType | null;
  skippedEpisodes: number[];
  skippedCount: number;
  reason: NextCanonRouteReason | "single-episode-movie";
  advisory: string | null;
}

const RECAP_TITLE_RE = /\b(recap|summary|omnibus|digest|special\s+episode|total\s+recap)\b/i;
const MIXED_CANON_TITLE_RE = /\b(mixed\s+canon|semi[- ]?filler)\b/i;

/**
 * Classify a live episode entry from provider metadata (`isFiller`, `isRecap`,
 * explicit `canonType`, or title heuristics) when no curated `SeriesCanonGuide`
 * is available.
 */
export function classifyEpisodeFromMetadata(ep: EpisodeMetadataInput): EpisodeCanonType {
  if (ep.canonType) return ep.canonType;
  if (ep.isRecap) return "recap";
  const title = typeof ep.title === "string" ? ep.title : "";
  if (title && RECAP_TITLE_RE.test(title)) {
    return "recap";
  }
  if (ep.isFiller) {
    if (title && MIXED_CANON_TITLE_RE.test(title)) {
      return "mixed";
    }
    return "filler";
  }
  return "canon";
}

/**
 * Unified canon next-episode router for WatchAnime.
 *
 * Works with live episode lists (including single-episode movies, final episodes,
 * filler/recap/mixed-canon sequences, and all-remaining-filler tails) and an
 * optional curated `SeriesCanonGuide`. Never dead-ends: when all remaining
 * episodes are filler, returns `reason: "all-remaining-filler"` with a clear
 * advisory so the UI can surface completion state cleanly.
 */
export function resolveUnifiedCanonNext<T extends EpisodeMetadataInput>(
  episodes: readonly T[],
  currentEpisodeNumber: number,
  preferences?: Partial<CanonRouterPreferences>,
  guide?: SeriesCanonGuide | null
): UnifiedCanonNextResult<T> {
  const fromEp = Number.isFinite(currentEpisodeNumber) ? Math.max(0, Math.floor(currentEpisodeNumber)) : 0;

  if (episodes.length === 0) {
    return {
      fromEpisode: fromEp,
      nextEpisode: null,
      nextEpisodeType: null,
      skippedEpisodes: [],
      skippedCount: 0,
      reason: "end-of-series",
      advisory: null,
    };
  }

  // Single-episode movies / OVAs
  if (episodes.length === 1 && episodes[0].number === fromEp) {
    return {
      fromEpisode: fromEp,
      nextEpisode: null,
      nextEpisodeType: null,
      skippedEpisodes: [],
      skippedCount: 0,
      reason: "single-episode-movie",
      advisory: null,
    };
  }

  // Sort by episode number defensively without mutating caller array
  const sorted = [...episodes].sort((a, b) => a.number - b.number);
  const currentIdx = sorted.findIndex((e) => e.number === fromEp);
  const startIdx = currentIdx >= 0 ? currentIdx + 1 : sorted.findIndex((e) => e.number > fromEp);

  if (startIdx < 0 || startIdx >= sorted.length) {
    return {
      fromEpisode: fromEp,
      nextEpisode: null,
      nextEpisodeType: null,
      skippedEpisodes: [],
      skippedCount: 0,
      reason: "end-of-series",
      advisory: null,
    };
  }

  const normalizedGuide = guide ? normalizeSeriesCanonGuide(guide) : null;
  const skipped: number[] = [];

  for (let i = startIdx; i < sorted.length; i += 1) {
    const candidate = sorted[i];
    let epType: EpisodeCanonType = classifyEpisodeFromMetadata(candidate);
    if (normalizedGuide && candidate.number >= 1 && candidate.number <= normalizedGuide.totalEpisodes) {
      const guideEntry = normalizedGuide.episodes[candidate.number - 1];
      if (guideEntry) {
        epType = guideEntry.type;
      }
    }

    if (isEpisodeWatchable(epType, preferences)) {
      const reason: NextCanonRouteReason =
        skipped.length > 0 ? "skipped-filler" : "next-sequential";
      return {
        fromEpisode: fromEp,
        nextEpisode: candidate,
        nextEpisodeType: epType,
        skippedEpisodes: skipped,
        skippedCount: skipped.length,
        reason,
        advisory: skipped.length > 0 ? formatFillerSkipAdvisory(skipped, candidate.number) : null,
      };
    }

    skipped.push(candidate.number);
  }

  return {
    fromEpisode: fromEp,
    nextEpisode: null,
    nextEpisodeType: null,
    skippedEpisodes: skipped,
    skippedCount: skipped.length,
    reason: "all-remaining-filler",
    advisory: formatFillerSkipAdvisory(skipped, null),
  };
}
