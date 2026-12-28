import test from "node:test";
import assert from "node:assert/strict";
import {
  createPlaybackClockStore,
  resolveActiveBufferedEnd,
  type BufferedTimeRangesLike,
} from "../../src/lib/playbackClockStore";
import {
  areCueListsEqual,
  createActiveCuesSnapshotSelector,
} from "../../src/components/player/PlayerSubtitleOverlay";
import type { VttCue } from "../../src/lib/subtitles";

function makeRanges(pairs: readonly (readonly [number, number])[]): BufferedTimeRangesLike {
  return {
    length: pairs.length,
    start: (i: number) => {
      const pair = pairs[i];
      if (!pair) throw new RangeError("Index out of bounds");
      return pair[0];
    },
    end: (i: number) => {
      const pair = pairs[i];
      if (!pair) throw new RangeError("Index out of bounds");
      return pair[1];
    },
  };
}

test("playbackClockStore notifies only relevant subscribers and preserves snapshot identity on no-ops", () => {
  const store = createPlaybackClockStore();
  let allCalls = 0;
  let timeCalls = 0;
  let bufferedCalls = 0;

  const unsubAll = store.subscribe(() => {
    allCalls += 1;
  });
  const unsubTime = store.subscribeTime(() => {
    timeCalls += 1;
  });
  const unsubBuffered = store.subscribeBuffered(() => {
    bufferedCalls += 1;
  });

  const initial = store.getSnapshot();
  assert.deepEqual(initial, { currentTime: 0, bufferedEnd: 0 });

  // No-op updates keep identical snapshot reference and do not notify
  store.setCurrentTime(0);
  store.setCurrentTime(Number.NaN);
  store.setBufferedEnd(0);
  store.setBufferedEnd(Number.POSITIVE_INFINITY);
  assert.strictEqual(store.getSnapshot(), initial);
  assert.equal(allCalls, 0);
  assert.equal(timeCalls, 0);
  assert.equal(bufferedCalls, 0);

  // Time update notifies time + all, not buffered
  store.setCurrentTime(12.5);
  assert.equal(store.getCurrentTime(), 12.5);
  assert.equal(store.getBufferedEnd(), 0);
  assert.equal(timeCalls, 1);
  assert.equal(bufferedCalls, 0);
  assert.equal(allCalls, 1);

  // Buffered update notifies buffered + all, not time
  store.setBufferedEnd(45.2);
  assert.equal(store.getBufferedEnd(), 45.2);
  assert.equal(timeCalls, 1);
  assert.equal(bufferedCalls, 1);
  assert.equal(allCalls, 2);

  // Reset returns to 0 and notifies all active subscribers
  store.reset();
  assert.deepEqual(store.getSnapshot(), { currentTime: 0, bufferedEnd: 0 });
  assert.equal(timeCalls, 2);
  assert.equal(bufferedCalls, 2);
  assert.equal(allCalls, 3);

  // Unsubscribing stops further notifications
  unsubAll();
  unsubTime();
  unsubBuffered();
  store.setCurrentTime(5);
  store.setBufferedEnd(20);
  assert.equal(timeCalls, 2);
  assert.equal(bufferedCalls, 2);
  assert.equal(allCalls, 3);
});

test("resolveActiveBufferedEnd handles contiguous ranges, disjoint post-seek ranges, empty TimeRanges, and boundaries", () => {
  // Empty or null TimeRanges returns currentTime (clamped >= 0)
  assert.equal(resolveActiveBufferedEnd(makeRanges([]), 42.5), 42.5);
  assert.equal(resolveActiveBufferedEnd(null, 15), 15);
  assert.equal(resolveActiveBufferedEnd(undefined, -5), 0);
  assert.equal(resolveActiveBufferedEnd(makeRanges([]), Number.NaN), 0);

  // Contiguous single range
  const contiguous = makeRanges([[0, 60]]);
  assert.equal(resolveActiveBufferedEnd(contiguous, 0), 60);
  assert.equal(resolveActiveBufferedEnd(contiguous, 25.3), 60);
  assert.equal(resolveActiveBufferedEnd(contiguous, 60), 60);

  // Disjoint post-seek ranges: [0, 30] and [600, 645]
  const disjoint = makeRanges([
    [0, 30],
    [600, 645],
  ]);
  // Playhead in first range must NOT report 645 from last range
  assert.equal(resolveActiveBufferedEnd(disjoint, 12), 30);
  // Playhead in second range reports 645
  assert.equal(resolveActiveBufferedEnd(disjoint, 610), 645);
  // Playhead in unbuffered gap between ranges returns currentTime
  assert.equal(resolveActiveBufferedEnd(disjoint, 300), 300);
  // Playhead past last range returns currentTime
  assert.equal(resolveActiveBufferedEnd(disjoint, 700), 700);

  // Boundary tolerance (0.1s): playhead just before start or just after end
  const range = makeRanges([[10, 40]]);
  assert.equal(resolveActiveBufferedEnd(range, 9.95), 40, "matches within 0.1s before start");
  assert.equal(resolveActiveBufferedEnd(range, 40.05), 40, "matches within 0.1s after end");
  assert.equal(resolveActiveBufferedEnd(range, 9.5), 9.5, "outside 0.1s tolerance before start");
  assert.equal(resolveActiveBufferedEnd(range, 40.5), 40.5, "outside 0.1s tolerance after end");

  // Adjacent ranges with tiny micro-gap (< 0.1s) pick the highest matching end
  const microGap = makeRanges([
    [0, 10],
    [10.05, 35],
  ]);
  assert.equal(resolveActiveBufferedEnd(microGap, 10), 35);
});

test("subtitle cue snapshot selector keeps identical array reference across unchanged timeupdate ticks", () => {
  const store = createPlaybackClockStore();
  const cues: VttCue[] = [
    { start: 10, end: 15, text: "First line" },
    { start: 14, end: 18, text: "Overlapping line" },
    { start: 25, end: 30, text: "Later line" },
  ];

  const getSnapshot = createActiveCuesSnapshotSelector(store, cues, 0, true);

  // Before any cue is active: repeated ticks keep identical empty array reference
  const empty0 = getSnapshot();
  assert.equal(empty0.length, 0);
  store.setCurrentTime(2.5);
  assert.strictEqual(getSnapshot(), empty0);
  store.setCurrentTime(9.99);
  assert.strictEqual(getSnapshot(), empty0);

  // Inside first cue: multiple timeupdate ticks preserve exact array identity
  store.setCurrentTime(10.1);
  const firstActive = getSnapshot();
  assert.deepEqual(firstActive, [cues[0]]);
  store.setCurrentTime(11.4);
  assert.strictEqual(getSnapshot(), firstActive);
  store.setCurrentTime(13.9);
  assert.strictEqual(getSnapshot(), firstActive);

  // Overlapping cue enters: new array reference returned, then stable across ticks
  store.setCurrentTime(14.2);
  const overlapActive = getSnapshot();
  assert.notStrictEqual(overlapActive, firstActive);
  assert.deepEqual(overlapActive, [cues[0], cues[1]]);
  store.setCurrentTime(14.8);
  assert.strictEqual(getSnapshot(), overlapActive);

  // First cue exits, second remains: new array reference
  store.setCurrentTime(15.2);
  const secondOnly = getSnapshot();
  assert.deepEqual(secondOnly, [cues[1]]);
  store.setCurrentTime(17.9);
  assert.strictEqual(getSnapshot(), secondOnly);

  // Gap between cues: returns stable empty array reference across ticks
  store.setCurrentTime(19.0);
  const emptyGap = getSnapshot();
  assert.equal(emptyGap.length, 0);
  store.setCurrentTime(22.5);
  assert.strictEqual(getSnapshot(), emptyGap);

  // Disabled track always returns stable empty array
  const disabledSelector = createActiveCuesSnapshotSelector(store, cues, 0, false);
  store.setCurrentTime(12);
  const disabledSnap = disabledSelector();
  assert.equal(disabledSnap.length, 0);
  store.setCurrentTime(14.5);
  assert.strictEqual(disabledSelector(), disabledSnap);

  // Helper checks
  assert.equal(areCueListsEqual([cues[0]], [cues[0]]), true);
  assert.equal(areCueListsEqual([cues[0]], [cues[1]]), false);
  assert.equal(areCueListsEqual([cues[0]], [cues[0], cues[1]]), false);
});
