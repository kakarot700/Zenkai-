import test from "node:test";
import assert from "node:assert/strict";
import useUserList, { type ListEntry } from "../../src/lib/userlist";
import { collectAllTags, filterAndSortMyList } from "../../src/lib/myListUtils";
import {
  computeFranchiseProgress,
  sortFranchiseEntries,
  type WatchOrderEntryLike,
} from "../../src/lib/watchOrder";
import type { ShowSummary } from "../../src/server/allanime";

function makeShow(id: string, name: string, episodeCount: number): ShowSummary {
  return {
    _id: id,
    name,
    thumbnail: null,
    score: 8.5,
    type: "TV",
    rating: "PG-13",
    status: "Finished",
    episodeCount,
    malId: null,
    aniListId: null,
  };
}

test("filterAndSortMyList searches title/tags/notes, filters by tag, and sorts by rating/unwatched", () => {
  const entries: Record<string, ListEntry> = {
    a: {
      status: "watching",
      rating: 8,
      addedAt: 100,
      updatedAt: 200,
      tags: ["Comfort", "Weekend"],
      notes: "Great soundtrack",
    },
    b: {
      status: "completed",
      rating: 10,
      addedAt: 150,
      updatedAt: 150,
      tags: ["Peak Sakuga"],
      notes: "Best fight scene ever",
    },
    c: {
      status: "watching",
      rating: 7,
      addedAt: 300,
      updatedAt: 300,
      tags: ["Comfort"],
    },
  };
  const shows = new Map<string, ShowSummary>([
    ["a", makeShow("a", "Spy x Family", 25)],
    ["b", makeShow("b", "Mob Psycho 100", 12)],
    ["c", makeShow("c", "Frieren", 28)],
  ]);
  const watched: Record<string, number[]> = {
    "a:sub": [1, 2, 3, 4, 5], // 20 unwatched
    "b:sub": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], // 0 unwatched
    "c:sub": [1, 2], // 26 unwatched
  };

  const tags = collectAllTags(entries);
  assert.equal(tags[0].tag, "Comfort");
  assert.equal(tags[0].count, 2);

  // Search by private note
  const byNote = filterAndSortMyList({
    ids: ["a", "b", "c"],
    entries,
    shows,
    watched,
    tab: "all",
    query: "soundtrack",
    tagFilter: null,
    sortBy: "updated",
  });
  assert.deepEqual(byNote, ["a"]);

  // Filter by tag + sort by rating
  const byTag = filterAndSortMyList({
    ids: ["a", "b", "c"],
    entries,
    shows,
    watched,
    tab: "all",
    query: "",
    tagFilter: "Comfort",
    sortBy: "rating",
  });
  assert.deepEqual(byTag, ["a", "c"]);

  // Sort by unwatched desc
  const byUnwatched = filterAndSortMyList({
    ids: ["a", "b", "c"],
    entries,
    shows,
    watched,
    tab: "all",
    query: "",
    tagFilter: null,
    sortBy: "unwatched",
  });
  assert.deepEqual(byUnwatched, ["c", "a", "b"]);
});

test("useUserList supports custom tags, rewatch counter, and private notes", () => {
  useUserList.getState().setStatus("demo-show", "completed");
  useUserList.getState().addTag("demo-show", "Comfort");
  useUserList.getState().addTag("demo-show", "comfort"); // dedupe case-insensitively
  useUserList.getState().incrementRewatch("demo-show");
  useUserList.getState().incrementRewatch("demo-show");
  useUserList.getState().setNotes("demo-show", "Watch with headphones.");

  const entry = useUserList.getState().entries["demo-show"];
  assert.ok(entry);
  assert.deepEqual(entry.tags, ["Comfort"]);
  assert.equal(entry.rewatchCount, 2);
  assert.equal(entry.notes, "Watch with headphones.");

  useUserList.getState().removeTag("demo-show", "Comfort");
  assert.equal(useUserList.getState().entries["demo-show"].tags, undefined);
});

test("sortFranchiseEntries switches cleanly between release and chronological order and tracks progress", () => {
  const franchise: WatchOrderEntryLike[] = [
    {
      key: "seq",
      routeId: "s2",
      catalogId: "s2",
      aniListId: 200,
      relationOrder: 30,
      year: 2021,
      seasonIndex: 2,
      title: "Season 2",
    },
    {
      key: "prequel-later",
      routeId: "zero",
      catalogId: "zero",
      aniListId: 300,
      relationOrder: 10,
      year: 2022,
      seasonIndex: 0,
      title: "Movie 0 (Prequel)",
    },
    {
      key: "main",
      routeId: "s1",
      catalogId: "s1",
      aniListId: 100,
      relationOrder: 20,
      year: 2020,
      seasonIndex: 1,
      title: "Season 1",
    },
  ];

  const release = sortFranchiseEntries(franchise, "release");
  assert.deepEqual(
    release.map((e) => e.key),
    ["main", "seq", "prequel-later"]
  );

  const chrono = sortFranchiseEntries(franchise, "chronological");
  assert.deepEqual(
    chrono.map((e) => e.key),
    ["prequel-later", "main", "seq"]
  );

  const progress = computeFranchiseProgress(franchise, {
    s1: { status: "completed", rating: 9, addedAt: 1 },
    s2: { status: "watching", rating: null, addedAt: 2 },
  });
  assert.equal(progress.completedCount, 1);
  assert.equal(progress.inListCount, 2);
  assert.equal(progress.totalCount, 3);
  assert.equal(progress.percent, 33);
});
