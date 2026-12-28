import test from "node:test";
import assert from "node:assert/strict";
import {
  applySmartFilters,
  buildTasteProfile,
  computeTasteMatch,
  filterShowsByVibe,
  getTopSeedShows,
  type TasteShowLike,
} from "../../src/lib/tasteEngine";
import type { ListEntry } from "../../src/lib/userlist";

const SHOWS: TasteShowLike[] = [
  {
    _id: "s-1",
    name: "Frieren",
    genres: ["Adventure", "Drama", "Fantasy"],
    studios: ["Madhouse"],
    score: 9.2,
    status: "Finished",
    episodeCount: 28,
  },
  {
    _id: "s-2",
    name: "Bocchi the Rock!",
    genres: ["Comedy", "Slice of Life"],
    studios: ["CloverWorks"],
    score: 8.8,
    status: "Finished",
    episodeCount: 12,
  },
  {
    _id: "s-3",
    name: "Jujutsu Kaisen",
    genres: ["Action", "Supernatural"],
    studios: ["MAPPA"],
    score: 8.6,
    status: "Releasing",
    episodeCount: 24,
  },
  {
    _id: "s-4",
    name: "Monster",
    genres: ["Drama", "Mystery", "Psychological", "Thriller"],
    studios: ["Madhouse"],
    score: 8.9,
    status: "Finished",
    episodeCount: 74,
  },
];

test("computeTasteMatch returns null on empty profile and scores genre/studio affinities", () => {
  const emptyProfile = buildTasteProfile({}, new Map());
  assert.equal(computeTasteMatch(SHOWS[0], emptyProfile), null);

  const entries: Record<string, ListEntry> = {
    "s-1": { status: "completed", rating: 10, addedAt: 1, rewatchCount: 1 },
    "s-4": { status: "completed", rating: 9, addedAt: 2 },
  };
  const showMap = new Map(SHOWS.map((s) => [s._id, s]));
  const profile = buildTasteProfile(entries, showMap);

  assert.equal(profile.sampleSize, 2);
  assert.equal(profile.topStudios[0], "Madhouse");
  assert.ok(profile.topGenres.includes("Drama"));

  const candidateMatch = computeTasteMatch(
    {
      _id: "cand-1",
      name: "Violet Evergarden",
      genres: ["Drama", "Fantasy"],
      studios: ["Madhouse"],
      score: 8.7,
    },
    profile
  );
  assert.ok(candidateMatch);
  assert.ok(candidateMatch.percent >= 80 && candidateMatch.percent <= 99);
  assert.ok(candidateMatch.reasons.includes("Madhouse"));
});

test("applySmartFilters filters out My List shows, non-completed shows, and >13ep shows", () => {
  const entries: Record<string, ListEntry> = {
    "s-1": { status: "completed", rating: 10, addedAt: 1 },
  };

  const hiddenList = applySmartFilters(
    SHOWS,
    { hideInMyList: true, completedOnly: false, shortBingeOnly: false },
    entries
  );
  assert.deepEqual(
    hiddenList.map((s) => s._id),
    ["s-2", "s-3", "s-4"]
  );

  const shortCompleted = applySmartFilters(
    SHOWS,
    { hideInMyList: false, completedOnly: true, shortBingeOnly: true },
    entries
  );
  assert.deepEqual(
    shortCompleted.map((s) => s._id),
    ["s-2"]
  );
});

test("filterShowsByVibe matches Cozy Comfort and Mind-Bending presets", () => {
  const cozy = filterShowsByVibe(SHOWS, "cozy-comfort");
  assert.deepEqual(
    cozy.map((s) => s._id),
    ["s-2"]
  );

  const mindBending = filterShowsByVibe(SHOWS, "mind-bending");
  assert.deepEqual(
    mindBending.map((s) => s._id),
    ["s-4"]
  );
});

test("getTopSeedShows prioritizes highest-rated completed and rewatched shows and excludes dropped", () => {
  const entries: Record<string, ListEntry> = {
    "s-1": { status: "completed", rating: 10, addedAt: 1, rewatchCount: 2 },
    "s-2": { status: "completed", rating: 9, addedAt: 2 },
    "s-3": { status: "dropped", rating: 10, addedAt: 3 },
  };
  const showMap = new Map(SHOWS.map((s) => [s._id, s]));
  const seeds = getTopSeedShows(entries, showMap, 2);

  assert.deepEqual(
    seeds.map((s) => s.id),
    ["s-1", "s-2"]
  );
});
