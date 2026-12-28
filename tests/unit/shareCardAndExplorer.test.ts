import test from "node:test";
import assert from "node:assert/strict";
import { partitionByMyList, type ExplorerWorkItem } from "../../src/lib/anilistExplorer";
import {
  buildWrappedStats,
  deriveTasteArchetype,
  type ShareCardShow,
} from "../../src/lib/shareCardCanvas";
import type { ListEntry } from "../../src/lib/userlist";

test("partitionByMyList highlights matching My List entries at the top sorted by user rating", () => {
  const works: ExplorerWorkItem[] = [
    {
      aniListId: 101,
      malId: null,
      routeId: "al-101",
      title: "Show A",
      cover: null,
      format: "TV",
      status: "Finished",
      episodes: 12,
      score: 8.1,
      year: 2021,
    },
    {
      aniListId: 202,
      malId: null,
      routeId: "al-202",
      title: "Show B",
      cover: null,
      format: "TV",
      status: "Finished",
      episodes: 24,
      score: 8.9,
      year: 2022,
    },
    {
      aniListId: 303,
      malId: null,
      routeId: "al-303",
      title: "Show C",
      cover: null,
      format: "TV",
      status: "Finished",
      episodes: 12,
      score: 7.8,
      year: 2020,
    },
  ];

  const entries: Record<string, ListEntry> = {
    "al-101": { status: "completed", rating: 8, addedAt: 1 },
    "al-303": { status: "completed", rating: 10, addedAt: 2 },
  };

  const { inMyList, otherWorks } = partitionByMyList(works, entries);
  assert.deepEqual(
    inMyList.map((w) => w.aniListId),
    [303, 101]
  );
  assert.equal(inMyList[0].userRating, 10);
  assert.equal(inMyList[0].userStatus, "completed");
  assert.deepEqual(
    otherWorks.map((w) => w.aniListId),
    [202]
  );
});

test("buildWrappedStats aggregates episodes, hours, genres, studios, and derives archetype", () => {
  const entries: Record<string, ListEntry> = {
    s1: { status: "completed", rating: 10, addedAt: 1 },
    s2: { status: "watching", rating: 9, addedAt: 2 },
  };
  const watched: Record<string, number[]> = {
    "s1:sub": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    "s1:dub": [1, 2], // overlaps with sub — should dedupe!
    "s2:sub": [1, 2, 3, 4, 5],
  };
  const shows = new Map<string, ShareCardShow>([
    [
      "s1",
      {
        _id: "s1",
        name: "Bocchi the Rock!",
        thumbnail: null,
        genres: ["Slice of Life", "Comedy"],
        studios: ["CloverWorks"],
        score: 8.8,
      },
    ],
    [
      "s2",
      {
        _id: "s2",
        name: "Yuru Camp",
        thumbnail: null,
        genres: ["Slice of Life"],
        studios: ["C-Station"],
        score: 8.3,
      },
    ],
  ]);

  const stats = buildWrappedStats({ entries, watched, shows });
  assert.equal(stats.totalTitles, 2);
  assert.equal(stats.completedTitles, 1);
  assert.equal(stats.totalEpisodes, 15);
  assert.equal(stats.hoursWatched, 6);
  assert.equal(stats.avgRating, 9.5);
  assert.equal(stats.topGenres[0].name, "Slice of Life");
  assert.equal(stats.archetype.title, "Cozy Curator");

  const thrillerArchetype = deriveTasteArchetype(
    [{ name: "Psychological", count: 5 }],
    40,
    8.2
  );
  assert.equal(thrillerArchetype.title, "Mind-Bending Detective");
});
