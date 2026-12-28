import test from "node:test";
import assert from "node:assert/strict";
import {
  LOCAL_INDEX_MAX_ENTRIES,
  clearLocalSearchIndex,
  createLiveSearchController,
  getLocalSearchIndexSize,
  highlightMatchSegments,
  indexShow,
  indexShows,
  matchLocalShows,
  mergeLiveSearchResults,
  type LiveSearchState,
} from "../../src/lib/liveSearch";
import type { ShowSummary } from "../../src/server/allanime";

function makeShow(overrides: Partial<ShowSummary> & { _id: string; name: string }): ShowSummary {
  return {
    malId: null,
    aniListId: null,
    episodeCount: 12,
    thumbnail: null,
    score: 8.0,
    type: "TV",
    rating: null,
    status: "Finished",
    englishName: null,
    year: 2023,
    ...overrides,
  };
}

test("matchLocalShows ranks exact > prefix > word prefix > multi-token > substring", () => {
  clearLocalSearchIndex();
  indexShows([
    makeShow({ _id: "sub", name: "Counterattack Force", score: 9.5 }),
    makeShow({ _id: "word", name: "The Attack Chronicles", score: 8.5 }),
    makeShow({ _id: "prefix", name: "Attack on Titan", score: 8.9 }),
    makeShow({ _id: "exact", name: "Attack", score: 7.5 }),
    makeShow({ _id: "token", name: "Chronicles of Attack and Titan", score: 8.0 }),
  ]);

  const singleWord = matchLocalShows("attack", 10);
  assert.deepEqual(
    singleWord.map((s) => s._id),
    ["exact", "prefix", "word", "token", "sub"]
  );

  const multiToken = matchLocalShows("attack titan", 10);
  assert.deepEqual(
    multiToken.map((s) => s._id),
    ["prefix", "token"]
  );
});

test("matchLocalShows matches alternate englishName and punctuation-normalized titles", () => {
  clearLocalSearchIndex();
  indexShows([
    makeShow({
      _id: "snk",
      name: "Shingeki no Kyojin",
      englishName: "Attack on Titan",
      score: 9.1,
    }),
    makeShow({
      _id: "sg",
      name: "Steins;Gate",
      score: 9.0,
    }),
  ]);

  const byEnglish = matchLocalShows("attack on", 5);
  assert.equal(byEnglish.length, 1);
  assert.equal(byEnglish[0]._id, "snk");

  const byNorm = matchLocalShows("steins gate", 5);
  assert.equal(byNorm.length, 1);
  assert.equal(byNorm[0]._id, "sg");
});

test("mergeLiveSearchResults deduplicates by _id, aniListId, and malId while preserving richer metadata", () => {
  const local = [
    makeShow({
      _id: "al-16498",
      name: "Attack on Titan",
      englishName: "Attack on Titan",
      aniListId: 16498,
      malId: 16498,
      year: 2013,
      thumbnail: null,
      score: 8.9,
    }),
    makeShow({
      _id: "local-only",
      name: "Attack on Titan: Junior High",
      score: 7.4,
    }),
  ];
  const remote = [
    makeShow({
      _id: "cat-aot",
      name: "Shingeki no Kyojin",
      aniListId: 16498,
      malId: 16498,
      thumbnail: "https://cdn.example/aot.jpg",
      year: null,
      score: 9.0,
    }),
    makeShow({
      _id: "cat-aot-final",
      name: "Attack on Titan: Final Season",
      score: 9.2,
    }),
  ];

  const merged = mergeLiveSearchResults(local, remote, "attack on titan", 7);
  assert.equal(merged.length, 3);
  const aot = merged.find((s) => s.aniListId === 16498);
  assert.ok(aot);
  assert.equal(aot.thumbnail, "https://cdn.example/aot.jpg");
  assert.equal(aot.year, 2013);
  assert.equal(aot.englishName, "Attack on Titan");
  assert.ok(merged.some((s) => s._id === "local-only"));
  assert.ok(merged.some((s) => s._id === "cat-aot-final"));
});

test("highlightMatchSegments highlights exact substring or tokens and escapes regex metacharacters", () => {
  const exact = highlightMatchSegments("Steins;Gate 0", "steins;gate");
  assert.deepEqual(exact, [
    { text: "Steins;Gate", match: true },
    { text: " 0", match: false },
  ]);

  const multi = highlightMatchSegments("Re:Zero - Starting Life in Another World", "re another");
  const matched = multi.filter((s) => s.match).map((s) => s.text.toLowerCase());
  assert.deepEqual(matched, ["re", "another"]);
});

test("local index stays strictly bounded at LOCAL_INDEX_MAX_ENTRIES", () => {
  clearLocalSearchIndex();
  for (let i = 0; i < LOCAL_INDEX_MAX_ENTRIES + 45; i += 1) {
    indexShow(makeShow({ _id: `show-${i}`, name: `Anime Title ${i}` }), 1000 + i);
  }
  assert.equal(getLocalSearchIndexSize(), LOCAL_INDEX_MAX_ENTRIES);
});

test("createLiveSearchController emits 0ms local matches, debounces remote calls, and aborts superseded requests", async () => {
  clearLocalSearchIndex();
  indexShow(makeShow({ _id: "op-1", name: "One Piece", score: 9.0 }));

  const states: LiveSearchState[] = [];
  const signals: Array<{ query: string; signal?: AbortSignal }> = [];
  let resolveSecond!: (rows: ShowSummary[]) => void;

  const ctrl = createLiveSearchController({
    debounceMs: 25,
    limit: 7,
    abortPrevious: true,
    fetchRemote: (query, signal) => {
      signals.push({ query, signal });
      if (query === "one") {
        return new Promise<ShowSummary[]>(() => {
          /* stays pending until aborted */
        });
      }
      return new Promise<ShowSummary[]>((resolve) => {
        resolveSecond = resolve;
      });
    },
    onState: (s) => states.push(s),
  });

  // Rapid typing: "o" -> "on" -> "one" should only fire 1 debounced remote request for "one"
  ctrl.setQuery("o");
  ctrl.setQuery("on");
  ctrl.setQuery("one");

  // Synchronous 0ms local match must already be emitted before debounce fires
  assert.equal(states.length, 3);
  assert.equal(states[2].query, "one");
  assert.equal(states[2].isUpdating, true);
  assert.deepEqual(
    states[2].results.map((r) => r._id),
    ["op-1"]
  );
  assert.equal(signals.length, 0);

  await new Promise((r) => setTimeout(r, 45));
  assert.equal(signals.length, 1);
  assert.equal(signals[0].query, "one");
  assert.equal(signals[0].signal?.aborted, false);

  // Typing a refined query aborts the in-flight "one" request
  ctrl.setQuery("one punch");
  assert.equal(signals[0].signal?.aborted, true);

  await new Promise((r) => setTimeout(r, 45));
  assert.equal(signals.length, 2);
  assert.equal(signals[1].query, "one punch");

  resolveSecond([makeShow({ _id: "opm-1", name: "One Punch Man", score: 8.7 })]);
  await new Promise((r) => setTimeout(r, 10));

  const latest = states[states.length - 1];
  assert.equal(latest.query, "one punch");
  assert.equal(latest.isUpdating, false);
  assert.equal(latest.remoteLoaded, true);
  assert.deepEqual(
    latest.results.map((r) => r._id),
    ["opm-1"]
  );

  ctrl.dispose();
});

test("createLiveSearchController ignores late out-of-order responses and keeps local matches on remote error", async () => {
  clearLocalSearchIndex();
  indexShow(makeShow({ _id: "naruto-1", name: "Naruto", score: 8.4 }));

  const states: LiveSearchState[] = [];
  let resolveOld!: (rows: ShowSummary[]) => void;

  const ctrl = createLiveSearchController({
    debounceMs: 15,
    limit: 7,
    abortPrevious: false,
    fetchRemote: (query) => {
      if (query === "old") {
        return new Promise<ShowSummary[]>((resolve) => {
          resolveOld = resolve;
        });
      }
      if (query === "nar") {
        return Promise.reject(new Error("Network offline"));
      }
      return Promise.resolve([makeShow({ _id: "new-1", name: "New Title" })]);
    },
    onState: (s) => states.push(s),
  });

  ctrl.setQuery("old");
  await new Promise((r) => setTimeout(r, 30));
  ctrl.setQuery("new");
  await new Promise((r) => setTimeout(r, 35));

  assert.deepEqual(
    states[states.length - 1].results.map((r) => r._id),
    ["new-1"]
  );

  // Late response for "old" must not overwrite "new"
  resolveOld([makeShow({ _id: "old-1", name: "Old Title" })]);
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(
    states[states.length - 1].results.map((r) => r._id),
    ["new-1"]
  );

  // On remote error, instant local matches remain visible
  ctrl.setQuery("nar");
  await new Promise((r) => setTimeout(r, 35));
  const afterErr = states[states.length - 1];
  assert.equal(afterErr.hasError, true);
  assert.equal(afterErr.isUpdating, false);
  assert.deepEqual(
    afterErr.results.map((r) => r._id),
    ["naruto-1"]
  );

  ctrl.dispose();
});
