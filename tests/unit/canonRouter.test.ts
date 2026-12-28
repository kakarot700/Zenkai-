import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyEpisode,
  computeNextCanonEpisode,
  createSeriesCanonGuide,
  formatFillerSkipAdvisory,
  getArcNavigationSummaries,
  isEpisodeWatchable,
} from "../../src/lib/canonRouter";

const sampleSeries = createSeriesCanonGuide({
  seriesId: "shonen-demo",
  seriesTitle: "Shonen Demo",
  totalEpisodes: 225,
  arcs: [
    { id: "prologue", name: "Prologue Arc", startEpisode: 1, endEpisode: 12 },
    { id: "tournament", name: "Tournament Arc", startEpisode: 13, endEpisode: 20 },
    { id: "retrieval", name: "Retrieval Arc", startEpisode: 107, endEpisode: 135 },
    {
      id: "filler-era",
      name: "Post-Retrieval Filler Saga",
      startEpisode: 136,
      endEpisode: 219,
      defaultType: "filler",
    },
    { id: "finale", name: "Departure Arc", startEpisode: 220, endEpisode: 225 },
  ],
  ranges: [
    { start: 14, end: 14, type: "filler" },
    { start: 16, end: 16, type: "mixed" },
    { start: 17, end: 17, type: "anime-canon" },
    { start: 18, end: 18, type: "recap" },
    { start: 221, end: 225, type: "filler" },
  ],
});

test("computeNextCanonEpisode skips single and multi-episode filler stretches with clear advisories", () => {
  // Single filler episode (Ep 14)
  const singleSkip = computeNextCanonEpisode(sampleSeries, 13);
  assert.equal(singleSkip.nextEpisode, 15);
  assert.equal(singleSkip.nextEpisodeType, "canon");
  assert.equal(singleSkip.reason, "skipped-filler");
  assert.deepEqual(singleSkip.skippedEpisodes, [14]);
  assert.equal(singleSkip.advisory, "Skipping Filler Episode 14 → Jumping to Ep 15");

  // Multi-episode filler stretch (Ep 136–219 -> Ep 220)
  const bigSkip = computeNextCanonEpisode(sampleSeries, 135);
  assert.equal(bigSkip.nextEpisode, 220);
  assert.equal(bigSkip.nextEpisodeType, "canon");
  assert.equal(bigSkip.reason, "skipped-filler");
  assert.equal(bigSkip.skippedCount, 84);
  assert.equal(bigSkip.advisory, "Skipping Filler Episodes 136–219 → Jumping to Ep 220");

  // Sequential canon next episode (no skip)
  const sequential = computeNextCanonEpisode(sampleSeries, 1);
  assert.equal(sequential.nextEpisode, 2);
  assert.equal(sequential.reason, "next-sequential");
  assert.equal(sequential.skippedCount, 0);
  assert.equal(sequential.advisory, null);
});

test("computeNextCanonEpisode honors skipFiller, includeMixed, includeAnimeCanon, and includeRecap toggles", () => {
  // Default: includes mixed (16) and anime-canon (17), skips recap (18)
  assert.equal(computeNextCanonEpisode(sampleSeries, 15).nextEpisode, 16);
  assert.equal(computeNextCanonEpisode(sampleSeries, 16).nextEpisode, 17);
  assert.equal(computeNextCanonEpisode(sampleSeries, 17).nextEpisode, 19);

  // Strict manga-canon only (exclude mixed and anime-canon)
  const strict = computeNextCanonEpisode(sampleSeries, 15, {
    skipFiller: true,
    includeMixed: false,
    includeAnimeCanon: false,
    includeRecap: false,
  });
  assert.equal(strict.nextEpisode, 19);
  assert.deepEqual(strict.skippedEpisodes, [16, 17, 18]);

  // Include recap when opted in
  const withRecap = computeNextCanonEpisode(sampleSeries, 17, { includeRecap: true });
  assert.equal(withRecap.nextEpisode, 18);
  assert.equal(withRecap.nextEpisodeType, "recap");

  // Disable filler skipping altogether
  const noSkip = computeNextCanonEpisode(sampleSeries, 135, { skipFiller: false });
  assert.equal(noSkip.nextEpisode, 136);
  assert.equal(noSkip.reason, "next-sequential");
  assert.equal(noSkip.advisory, null);

  assert.equal(isEpisodeWatchable("filler", { skipFiller: true }), false);
  assert.equal(isEpisodeWatchable("filler", { skipFiller: false }), true);
});

test("computeNextCanonEpisode handles all-remaining-filler and end-of-series gracefully", () => {
  // Episodes 221..225 are all filler
  const allFillerLeft = computeNextCanonEpisode(sampleSeries, 220);
  assert.equal(allFillerLeft.nextEpisode, null);
  assert.equal(allFillerLeft.reason, "all-remaining-filler");
  assert.deepEqual(allFillerLeft.skippedEpisodes, [221, 222, 223, 224, 225]);
  assert.equal(
    allFillerLeft.advisory,
    "Remaining Episodes 221–225 are filler — series canon complete"
  );

  // Already at end of series
  const endOfSeries = computeNextCanonEpisode(sampleSeries, 225);
  assert.equal(endOfSeries.nextEpisode, null);
  assert.equal(endOfSeries.reason, "end-of-series");
  assert.equal(endOfSeries.skippedCount, 0);
  assert.equal(endOfSeries.advisory, null);
});

test("classifyEpisode and getArcNavigationSummaries compute arc progress and filler percentages", () => {
  const ep14 = classifyEpisode(sampleSeries, 14);
  assert.ok(ep14);
  assert.equal(ep14.type, "filler");
  assert.equal(ep14.watchable, false);
  assert.equal(ep14.arc?.name, "Tournament Arc");
  assert.equal(ep14.arc?.episodeInArc, 2);
  assert.equal(ep14.arc?.arcTotalEpisodes, 8);
  assert.equal(ep14.arc?.arcProgressPercent, 25);
  // Tournament Arc has 1 filler (14) + 1 recap (18) out of 8 episodes = 25%
  assert.equal(ep14.arc?.arcFillerPercent, 25);

  assert.equal(classifyEpisode(sampleSeries, 0), null);
  assert.equal(classifyEpisode(sampleSeries, 999), null);

  const summaries = getArcNavigationSummaries(sampleSeries, 16);
  assert.equal(summaries.length, 5);
  assert.equal(summaries[0].status, "completed");
  assert.equal(summaries[0].progressPercent, 100);

  assert.equal(summaries[1].status, "current");
  assert.equal(summaries[1].progressPercent, 50);
  assert.equal(summaries[1].firstWatchableEpisode, 13);

  assert.equal(summaries[3].name, "Post-Retrieval Filler Saga");
  assert.equal(summaries[3].fillerPercent, 100);
  assert.equal(summaries[3].firstWatchableEpisode, null);
  assert.equal(summaries[3].status, "upcoming");

  assert.equal(formatFillerSkipAdvisory([5, 6, 9], 10), "Skipping Filler Episodes 5–6, 9 → Jumping to Ep 10");
});
