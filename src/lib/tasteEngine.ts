// ─────────────────────────────────────────────────────────────
//  Taste-Aware Discovery Engine
//
//  Computes local genre/studio/score affinity profiles from the user's
//  My List, derives dynamic "Because You Loved" seed shows, provides
//  Vibe/Mood presets, smart negative/quick filters, and Taste Match %
//  scoring for anime cards.
// ─────────────────────────────────────────────────────────────

import { canonicalId } from "@/lib/catalogIds";
import { getEntry, listIds, type ListEntry } from "@/lib/userlist";

export interface TasteShowLike {
  _id: string;
  name: string;
  aniListId?: number | null;
  malId?: number | null;
  genres?: readonly string[] | null;
  studios?: readonly string[] | null;
  score?: number | null;
  status?: string | null;
  episodeCount?: number | null;
  type?: string | null;
  thumbnail?: string | null;
}

export interface TasteProfile {
  genreWeights: Record<string, number>;
  studioWeights: Record<string, number>;
  topGenres: string[];
  topStudios: string[];
  avgUserRating: number | null;
  sampleSize: number;
}

export interface TasteMatchResult {
  percent: number;
  reasons: string[];
}

export interface SmartFilterState {
  hideInMyList: boolean;
  completedOnly: boolean;
  shortBingeOnly: boolean;
}

export const DEFAULT_SMART_FILTERS: SmartFilterState = {
  hideInMyList: false,
  completedOnly: false,
  shortBingeOnly: false,
};

export type VibeId =
  | "cozy-comfort"
  | "sakuga-hype"
  | "mind-bending"
  | "emotional"
  | "binge-ready";

export interface VibePreset {
  id: VibeId;
  label: string;
  shortLabel: string;
  tagline: string;
  genres: readonly string[];
  sortBy: string;
  maxEpisodes?: number;
  completedOnly?: boolean;
}

export const VIBES: readonly VibePreset[] = [
  {
    id: "cozy-comfort",
    label: "Cozy 12-Ep Comfort",
    shortLabel: "Cozy Comfort",
    tagline: "Warm slice-of-life & comedy you can finish in a weekend",
    genres: ["Slice of Life", "Comedy"],
    sortBy: "Top",
    maxEpisodes: 13,
    completedOnly: true,
  },
  {
    id: "sakuga-hype",
    label: "Peak Sakuga Hype",
    shortLabel: "Sakuga Hype",
    tagline: "High-octane action & spectacle",
    genres: ["Action", "Adventure"],
    sortBy: "Popular",
  },
  {
    id: "mind-bending",
    label: "Mind-Bending Thriller",
    shortLabel: "Mind-Bending",
    tagline: "Twists, suspense & psychological depth",
    genres: ["Psychological", "Mystery", "Thriller", "Sci-Fi"],
    sortBy: "Top",
  },
  {
    id: "emotional",
    label: "Emotional & Deep",
    shortLabel: "Emotional",
    tagline: "Heartfelt drama & romance that lingers",
    genres: ["Drama", "Romance"],
    sortBy: "Top",
  },
  {
    id: "binge-ready",
    label: "Finished & Binge-Ready",
    shortLabel: "Binge-Ready",
    tagline: "Completed series ready to watch start to finish",
    genres: [],
    sortBy: "Top",
    completedOnly: true,
  },
] as const;

export function getVibePreset(id: VibeId | null): VibePreset | null {
  if (!id) return null;
  for (let i = 0; i < VIBES.length; i += 1) {
    if (VIBES[i].id === id) return VIBES[i];
  }
  return null;
}

function entrySignalWeight(entry: ListEntry): number {
  let weight = 0;
  if (entry.status === "completed") weight += 1.4;
  else if (entry.status === "watching") weight += 1.1;
  else if (entry.status === "hold") weight += 0.4;
  else if (entry.status === "plan") weight += 0.35;
  else if (entry.status === "dropped") weight -= 1.2;

  if (typeof entry.rating === "number") {
    if (entry.rating >= 9) weight += 2.2;
    else if (entry.rating >= 8) weight += 1.5;
    else if (entry.rating >= 7) weight += 0.8;
    else if (entry.rating <= 4) weight -= 1.6;
    else if (entry.rating <= 5) weight -= 0.6;
  }

  if (typeof entry.rewatchCount === "number" && entry.rewatchCount > 0) {
    weight += Math.min(1.5, entry.rewatchCount * 0.5);
  }

  return weight;
}

export function buildTasteProfile(
  entries: Record<string, ListEntry>,
  shows: Map<string, TasteShowLike>
): TasteProfile {
  const ids = listIds(entries);
  const genreWeights: Record<string, number> = {};
  const studioWeights: Record<string, number> = {};
  let ratingSum = 0;
  let ratedCount = 0;
  let sampleSize = 0;

  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i];
    const entry = getEntry(entries, id);
    if (!entry) continue;

    if (typeof entry.rating === "number") {
      ratingSum += entry.rating;
      ratedCount += 1;
    }

    const show = shows.get(id);
    if (!show) continue;

    const genres = show.genres ?? [];
    const studios = show.studios ?? [];
    if (genres.length === 0 && studios.length === 0) continue;

    sampleSize += 1;
    const weight = entrySignalWeight(entry);

    for (let g = 0; g < genres.length; g += 1) {
      const key = genres[g].trim();
      if (!key) continue;
      genreWeights[key] = (genreWeights[key] ?? 0) + weight;
    }

    for (let s = 0; s < studios.length; s += 1) {
      const key = studios[s].trim();
      if (!key) continue;
      studioWeights[key] = (studioWeights[key] ?? 0) + weight;
    }
  }

  const topGenres = Object.entries(genreWeights)
    .filter(([, w]) => w > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([g]) => g);

  const topStudios = Object.entries(studioWeights)
    .filter(([, w]) => w > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([s]) => s);

  return {
    genreWeights,
    studioWeights,
    topGenres,
    topStudios,
    avgUserRating: ratedCount > 0 ? ratingSum / ratedCount : null,
    sampleSize,
  };
}

export function computeTasteMatch(
  show: TasteShowLike,
  profile: TasteProfile
): TasteMatchResult | null {
  if (profile.sampleSize === 0) return null;

  const genres = show.genres ?? [];
  const studios = show.studios ?? [];
  const maxGenreWeight = Math.max(1, ...Object.values(profile.genreWeights).map(Math.abs));
  const maxStudioWeight = Math.max(1, ...Object.values(profile.studioWeights).map(Math.abs));

  const reasons: string[] = [];
  let rawScore = 0.62;
  let matchedSignal = false;

  if (genres.length > 0) {
    let genreAcc = 0;
    let positiveHits = 0;
    for (let i = 0; i < genres.length; i += 1) {
      const g = genres[i];
      const w = profile.genreWeights[g];
      if (typeof w === "number" && w !== 0) {
        matchedSignal = true;
        genreAcc += w / maxGenreWeight;
        if (w > 0 && positiveHits < 2) {
          reasons.push(g);
          positiveHits += 1;
        }
      }
    }
    const normalizedGenre = Math.max(-0.25, Math.min(0.28, (genreAcc / Math.min(3, genres.length)) * 0.28));
    rawScore += normalizedGenre;
  }

  if (studios.length > 0) {
    for (let i = 0; i < studios.length; i += 1) {
      const studio = studios[i];
      const w = profile.studioWeights[studio];
      if (typeof w === "number" && w > 0) {
        matchedSignal = true;
        rawScore += Math.min(0.12, (w / maxStudioWeight) * 0.12);
        reasons.push(studio);
        break;
      }
    }
  }

  if (typeof show.score === "number" && show.score > 0) {
    const qualityBoost = ((Math.min(10, Math.max(5, show.score)) - 7) / 3) * 0.08;
    rawScore += qualityBoost;
    if (!matchedSignal && show.score >= 8.0 && profile.topGenres.length > 0) {
      matchedSignal = true;
    }
  }

  if (!matchedSignal) return null;

  const percent = Math.round(Math.min(99, Math.max(52, rawScore * 100)));
  return { percent, reasons };
}

export function isShowInMyList(
  show: Pick<TasteShowLike, "_id" | "aniListId">,
  entries: Record<string, ListEntry>
): boolean {
  if (getEntry(entries, show._id)) return true;
  if (show.aniListId) {
    if (getEntry(entries, `al-${show.aniListId}`)) return true;
    if (getEntry(entries, String(show.aniListId))) return true;
  }
  const cid = canonicalId(show._id);
  return Boolean(entries[cid]);
}

export function isShowCompletedAiring(status: string | null | undefined): boolean {
  if (!status) return false;
  return /finish|complete/i.test(status) && !/not yet|upcoming|airing|releas|ongoing/i.test(status);
}

export function applySmartFilters<T extends TasteShowLike>(
  shows: readonly T[],
  filters: SmartFilterState,
  entries: Record<string, ListEntry>
): T[] {
  if (!filters.hideInMyList && !filters.completedOnly && !filters.shortBingeOnly) {
    return [...shows];
  }
  return shows.filter((show) => {
    if (filters.hideInMyList && isShowInMyList(show, entries)) {
      return false;
    }
    if (filters.completedOnly && !isShowCompletedAiring(show.status)) {
      return false;
    }
    if (filters.shortBingeOnly) {
      if (typeof show.episodeCount !== "number" || show.episodeCount <= 0 || show.episodeCount > 13) {
        return false;
      }
    }
    return true;
  });
}

export function filterShowsByVibe<T extends TasteShowLike>(
  shows: readonly T[],
  vibeId: VibeId | null
): T[] {
  const vibe = getVibePreset(vibeId);
  if (!vibe) return [...shows];

  return shows.filter((show) => {
    if (vibe.completedOnly && show.status && !isShowCompletedAiring(show.status)) {
      return false;
    }
    if (
      typeof vibe.maxEpisodes === "number" &&
      typeof show.episodeCount === "number" &&
      show.episodeCount > vibe.maxEpisodes
    ) {
      return false;
    }
    if (vibe.genres.length > 0 && show.genres && show.genres.length > 0) {
      const lowerSet = new Set(show.genres.map((g) => g.toLowerCase()));
      const hasGenre = vibe.genres.some((g) => lowerSet.has(g.toLowerCase()));
      if (!hasGenre) return false;
    }
    return true;
  });
}

export interface SeedShowCandidate<T extends TasteShowLike = TasteShowLike> {
  id: string;
  show: T;
  rating: number | null;
  priority: number;
}

export function getTopSeedShows<T extends TasteShowLike>(
  entries: Record<string, ListEntry>,
  shows: Map<string, T>,
  limit = 2
): SeedShowCandidate<T>[] {
  const ids = listIds(entries);
  const candidates: SeedShowCandidate<T>[] = [];

  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i];
    const entry = getEntry(entries, id);
    if (!entry) continue;
    if (entry.status === "dropped") continue;

    const show = shows.get(id);
    if (!show) continue;

    const rating = entry.rating;
    const isCompleted = entry.status === "completed";
    if ((rating === null || rating < 7) && !isCompleted) continue;

    let priority = (rating ?? 7.5) * 10;
    if (isCompleted) priority += 8;
    if (typeof entry.rewatchCount === "number" && entry.rewatchCount > 0) {
      priority += Math.min(15, entry.rewatchCount * 5);
    }

    candidates.push({ id, show, rating, priority });
  }

  return candidates
    .sort((a, b) => {
      if (a.priority !== b.priority) return b.priority - a.priority;
      return (b.show.score ?? 0) - (a.show.score ?? 0);
    })
    .slice(0, limit);
}
