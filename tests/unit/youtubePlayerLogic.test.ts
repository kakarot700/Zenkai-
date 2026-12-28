import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  YOUTUBE_SPEED_STEPS,
  buildPlayerChapters,
  buildTimestampedWatchUrl,
  clampPlaybackSpeed,
  computeFineScrubRatio,
  findChapterAt,
  formatBitrateMbps,
  formatFrameDropSummary,
  formatPlaybackSpeed,
  parseTimestampParam,
} from "../../src/lib/youtubePlayerLogic.ts";

describe("youtubePlayerLogic", () => {
  it("provides full YouTube playback speed steps and clamps custom 0.05x increments", () => {
    assert.deepEqual([...YOUTUBE_SPEED_STEPS], [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]);
    assert.equal(clampPlaybackSpeed(0.1), 0.25);
    assert.equal(clampPlaybackSpeed(3.4), 2);
    assert.equal(clampPlaybackSpeed(1.13), 1.15);
    assert.equal(formatPlaybackSpeed(1), "Normal");
    assert.equal(formatPlaybackSpeed(1.35), "1.35×");
  });

  it("builds contiguous YouTube-style chapters from intro and outro spans", () => {
    const chapters = buildPlayerChapters(1440, { start: 60, end: 150 }, { start: 1320, end: 1410 });
    assert.deepEqual(
      chapters.map((c) => [c.kind, c.label, c.start, c.end]),
      [
        ["cold-open", "Cold Open", 0, 60],
        ["intro", "Opening", 60, 150],
        ["episode", "Episode", 150, 1320],
        ["outro", "Ending", 1320, 1410],
        ["post-credits", "Post-Credits", 1410, 1440],
      ]
    );
    assert.equal(findChapterAt(chapters, 12)?.label, "Cold Open");
    assert.equal(findChapterAt(chapters, 95)?.label, "Opening");
    assert.equal(findChapterAt(chapters, 600)?.label, "Episode");
    assert.equal(findChapterAt(chapters, 1350)?.label, "Ending");
    assert.equal(findChapterAt(chapters, 1430)?.label, "Post-Credits");
    assert.deepEqual(buildPlayerChapters(1440, null, null), []);
  });

  it("builds contiguous chapters from multi-type SkipMarker[] including recap and mixed markers", () => {
    const chapters = buildPlayerChapters(1440, [
      { type: "recap", start: 12, end: 55, label: "Recap", source: "aniskip" },
      { type: "mixed-op", start: 60, end: 150, label: "Mixed Opening", source: "aniskip" },
      { type: "mixed-ed", start: 1320, end: 1410, label: "Mixed Ending", source: "aniskip" },
    ]);
    assert.deepEqual(
      chapters.map((c) => [c.kind, c.label, c.start, c.end]),
      [
        ["cold-open", "Cold Open", 0, 12],
        ["recap", "Recap", 12, 55],
        ["episode", "Episode", 55, 60],
        ["intro", "Mixed Opening", 60, 150],
        ["episode", "Episode", 150, 1320],
        ["outro", "Mixed Ending", 1320, 1410],
        ["post-credits", "Post-Credits", 1410, 1440],
      ]
    );
    assert.equal(findChapterAt(chapters, 25)?.label, "Recap");
    assert.equal(findChapterAt(chapters, 100)?.label, "Mixed Opening");
    assert.equal(findChapterAt(chapters, 1350)?.label, "Mixed Ending");
  });

  it("activates 0.25x fine scrubbing when dragging upward past threshold", () => {
    const normal = computeFineScrubRatio({
      pointerRatio: 0.7,
      anchorRatio: 0.5,
      verticalLiftPx: 10,
    });
    assert.equal(normal.fineScrubbing, false);
    assert.equal(normal.ratio, 0.7);

    const fine = computeFineScrubRatio({
      pointerRatio: 0.7,
      anchorRatio: 0.5,
      verticalLiftPx: 44,
    });
    assert.equal(fine.fineScrubbing, true);
    assert.equal(Number(fine.ratio.toFixed(4)), 0.55);
  });

  it("parses and builds HashRouter timestamped URLs cleanly", () => {
    assert.equal(parseTimestampParam("312"), 312);
    assert.equal(parseTimestampParam("2m15s"), 135);
    assert.equal(parseTimestampParam("1h1m1s"), 3661);
    assert.equal(parseTimestampParam("bad"), 0);

    const withTime = buildTimestampedWatchUrl(
      "https://zenkai.app/#/watch/abc/1?ep=1&lang=sub",
      312.8
    );
    assert.equal(withTime, "https://zenkai.app/#/watch/abc/1?ep=1&lang=sub&t=312");

    const cleared = buildTimestampedWatchUrl(withTime);
    assert.equal(cleared, "https://zenkai.app/#/watch/abc/1?ep=1&lang=sub");
  });

  it("formats Stats for Nerds bitrate and frame drop counters", () => {
    assert.equal(formatBitrateMbps(4_500_000), "4.5 Mbps");
    assert.equal(formatBitrateMbps(640_000), "640 Kbps");
    assert.equal(formatBitrateMbps(0), "Auto");
    assert.equal(formatFrameDropSummary(3, 1200), "3 dropped of 1200");
  });
});
