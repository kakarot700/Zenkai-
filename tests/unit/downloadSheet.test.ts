import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import DownloadSheet from "../../src/components/DownloadSheet";
import ClipPicker from "../../src/components/ClipPicker";
import { boundWindow, formatClock, parseClock } from "../../src/lib/clip";
import { progressText, rate, remaining } from "../../src/lib/progress";
import { STREAM_SERVERS } from "../../src/server/stream";

/* The sheet is the whole feature, so render it for real and read the markup
   rather than trusting the props to line up. */
const sheet = (overrides: Partial<Parameters<typeof DownloadSheet>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(DownloadSheet, {
      open: true,
      onClose: () => undefined,
      title: "Fixture Series",
      ids: { malId: 16498, aniListId: 40 },
      ep: 3,
      lang: "sub",
      activeId: null,
      onChangeEpisode: () => undefined,
      ...overrides,
    })
  );

test("the sheet names the episode and lists a link for every source that can build one", () => {
  const markup = sheet({ activeId: "vidy" });
  assert.ok(markup.includes("Download Episode 3"), "episode in the title");
  assert.ok(markup.includes("Fixture Series"), "series in the eyebrow");

  let rows = 0;
  for (const server of STREAM_SERVERS) {
    if (!server.langs.includes("sub")) continue;
    const url = server.build({ malId: 16498, aniListId: 40 }, 3, "sub");
    if (!url) continue;
    rows += 1;
    assert.ok(markup.includes(`href="${url.replace(/&/g, "&amp;")}"`), `${server.id} links to ${url}`);
    assert.ok(markup.includes(server.label), `${server.id} is named`);
  }
  assert.ok(rows > 1, "the fixture has several sources");
  assert.equal(markup.match(/target="_blank"/g)?.length, rows, "every source opens in a new tab");
  assert.equal(markup.match(/rel="noopener noreferrer"/g)?.length, rows);
  assert.equal(markup.match(/>Playing</g)?.length, 1, "only the player in use is badged");
  assert.ok(markup.includes("Change episode"), "the footer returns to episode navigation");
});

test("every label sits on a colour that can be read", () => {
  // The pills are white, so their text has to be dark: `--surface` was never
  // defined here, which left the SUB, Clip and Download labels white on white.
  const markup = sheet();
  assert.ok(!markup.includes("var(--surface)"), "no label borrows an undefined token");
  assert.ok(markup.includes("text-[#0a0b0e]"), "light pills carry dark text");
});

test("a player page is never dressed up as a file download", () => {
  const markup = sheet();
  assert.equal(markup.match(/as a file"/g), null, "no save control for a page it cannot read");
  assert.ok(markup.includes("saved from another origin"), "the limit is stated in the sheet");
});

test("the sheet offers the episode's own file before anything else", () => {
  // Rendering has no effects, so this is the state a viewer sees first.
  const markup = sheet();
  assert.ok(markup.includes("Save the episode itself"));
  assert.ok(markup.includes(">Download MP4<"), "the MP4 download action is there from the start");
  assert.ok(!markup.includes("won't hand over its stream"), "no verdict before a failure happens");
  assert.ok(!markup.includes("Ultra-Fast TS"), "TS format option is removed for MP4-only output");
  assert.ok(markup.includes("indexed MP4"), "MP4 output is clearly stated up front");
  assert.ok(markup.includes("one MP4 on this device"), "the default is a real MP4");
});

test("sub and dub, subtitles and a clip range are all offered before the tap", () => {
  const markup = sheet({ activeId: "vidy" });
  assert.ok(markup.includes('aria-label="Audio track"'), "the audio choice is a labelled group");
  assert.ok(markup.includes(">SUB<") && markup.includes(">DUB<"), "both tracks are named");
  assert.ok(markup.includes(">Whole episode<"), "a whole-episode download is the default");
  assert.ok(markup.includes(">Clip<"), "a clip can be chosen instead");
  assert.ok(!markup.includes(">From<"), "the time fields stay hidden until a clip is asked for");
});

test("a clock field is read as mm:ss, h:mm:ss or plain seconds", () => {
  assert.equal(parseClock("1:30"), 90);
  assert.equal(parseClock("01:02:03"), 3723);
  assert.equal(parseClock("45"), 45);
  assert.equal(parseClock(" 0:00 "), 0);
  assert.equal(parseClock(""), null);
  assert.equal(parseClock("1:2:3:4"), null);
  assert.equal(parseClock("abc"), null);
  assert.equal(parseClock("1:90"), null, "a stray minute/second is a typo, not 150 s");
});

test("a clock is written back the way it is read", () => {
  assert.equal(formatClock(0), "0:00");
  assert.equal(formatClock(90), "1:30");
  assert.equal(formatClock(6), "0:06");
  assert.equal(formatClock(3723), "1:02:03");
  for (const value of [0, 7, 61, 149, 599, 3599, 3600, 7325]) {
    assert.equal(parseClock(formatClock(value)), value, `${value} survives the round trip`);
  }
});

test("a clip window is kept ordered and inside the episode", () => {
  assert.deepEqual(boundWindow(10, 20, 600), { start: 10, end: 20 });
  assert.deepEqual(
    boundWindow(30, 20, 600),
    { start: 30, end: 31 },
    "an end before the start is pulled just after it"
  );
  assert.deepEqual(boundWindow(-5, 10, 600), { start: 0, end: 10 });
  assert.deepEqual(boundWindow(10, 900, 60), { start: 10, end: 60 }, "the episode's end is the limit");
  assert.deepEqual(boundWindow(10, 20, null), { start: 10, end: 20 });
});

test("the clip picker offers both a timeline and typed times", () => {
  const markup = renderToStaticMarkup(
    createElement(ClipPicker, {
      duration: 1420,
      start: 12,
      end: 78,
      onChange: () => undefined,
    })
  );
  assert.ok(markup.includes('aria-label="Clip start"'), "a draggable start");
  assert.ok(markup.includes('aria-label="Clip end"'), "a draggable end");
  assert.ok(markup.includes('max="1420"'), "the timeline is as long as the episode");
  assert.ok(markup.includes("0:12 → 1:18 · 1:06 long"), "the window is spelled out");
  assert.ok(markup.includes("23:40"), "the episode's length is shown at the far end");
  assert.ok(markup.includes(">From<") && markup.includes(">To<"), "and the times can be typed");
  assert.ok(markup.includes('value="0:12"') && markup.includes('value="1:18"'), "the fields agree with the thumbs");
  assert.ok(markup.includes("First minute") && markup.includes("Last minute"), "quick windows too");
});

test("an episode with no source for this track says so instead of showing a dead list", () => {
  const markup = sheet({ ids: { malId: null, aniListId: null }, lang: "dub" });
  const buildable = STREAM_SERVERS.filter(
    (s) => s.langs.includes("dub") && s.build({ malId: null, aniListId: null }, 3, "dub")
  ).length;
  if (buildable === 0) assert.ok(markup.includes("No player can build a link"), markup);
  else assert.ok(!markup.includes("No player can build a link"));
});

test("a slow download says how slow, and how much longer", () => {
  assert.equal(rate(0, 10), null, "no bytes, no rate");
  assert.equal(rate(1000, 0.2), null, "one segment is not a speed yet");
  assert.equal(Math.round(rate(3_000_000, 2)!), 1_500_000);

  assert.equal(remaining(50, 10), 10, "half way in ten seconds is ten more");
  assert.equal(remaining(0, 10), null, "nothing to extrapolate from");
  assert.equal(remaining(null, 10), null);

  assert.equal(
    progressText({
      stage: "downloading",
      percent: 25,
      done: 60,
      total: 240,
      bytes: 50 * 1024 * 1024,
      speed: 2.5 * 1024 * 1024,
      eta: 90,
    }),
    "60 of 240 segments · 50.0 MB downloaded · 2.5 MB/s · ~1:30 left"
  );
  assert.equal(
    progressText({ stage: "downloading", percent: 3, done: 2, total: 240, bytes: 2048 }),
    "2 of 240 segments · 2.0 KB downloaded",
    "before there is a rate, it simply counts"
  );
  assert.equal(
    progressText({ stage: "saving", percent: null, total: 240, bytes: 512 * 1024 * 1024 }),
    "Building the file from 240 segments · 512.0 MB"
  );
  assert.match(progressText({ stage: "resolving", percent: null }), /Asking the player/);
});
