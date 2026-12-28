import test from "node:test";
import assert from "node:assert/strict";
import { pickSubtitleTrack, shiftVtt, type SubtitleTrack } from "../../src/lib/subtitles";

const VTT = `WEBVTT

00:00:01.000 --> 00:00:03.000
first line

00:00:20.500 --> 00:00:22.000
second line

01:02:03.000 --> 01:02:04.000
an hour in
`;

test("English wins, then the track matching the audio, then whatever is there", () => {
  const tracks: SubtitleTrack[] = [
    { url: "https://subs/ar.vtt", label: "Arabic" },
    { url: "https://subs/en.vtt", label: "English" },
  ];
  assert.equal(pickSubtitleTrack(tracks, "sub")?.url, "https://subs/en.vtt");
  assert.equal(pickSubtitleTrack([{ url: "https://subs/a.vtt", label: "Arabic" }], "dub")?.url,
    "https://subs/a.vtt");
  assert.equal(pickSubtitleTrack([], "sub"), null);
});

test("a subtitle with no cut is passed through untouched", () => {
  assert.equal(shiftVtt(VTT, 0), VTT);
});

test("shifting a clip moves the cues back and drops the ones before the cut", () => {
  const shifted = shiftVtt(VTT, 20);
  assert.ok(shifted.startsWith("WEBVTT"), shifted);
  assert.ok(!shifted.includes("first line"), "a cue that ended before the cut is gone");
  assert.ok(shifted.includes("00:00:00.500 --> 00:00:02.000"), shifted);
  assert.ok(shifted.includes("second line"), "a cue that overlaps the cut is kept");
  assert.ok(shifted.includes("01:01:43.000 --> 01:01:44.000"), "later cues keep their spacing");
});

test("a cut past the end leaves a valid, empty subtitle file", () => {
  const shifted = shiftVtt(VTT, 10_000);
  assert.equal(shifted.trim(), "WEBVTT");
});

test("parseVttCues parses MM:SS and HH:MM:SS cues and strips HTML/ASS markup safely", async () => {
  const { parseVttCues, activeCuesAt } = await import("../../src/lib/subtitles");
  const sample = `WEBVTT

NOTE comment block to ignore

00:01.500 --> 00:04.000
<i>Hello &amp; welcome</i>
{\\an8}<b>Hero</b> &lt;1&gt;

00:00:05.000 --> 00:00:08.500
Second line
`;
  const cues = parseVttCues(sample);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].start, 1.5);
  assert.equal(cues[0].end, 4.0);
  assert.equal(cues[0].text, "Hello & welcome\nHero <1>");
  assert.deepEqual(activeCuesAt(cues, 2.0), ["Hello & welcome\nHero <1>"]);
  assert.deepEqual(activeCuesAt(cues, 4.5), []);
  assert.deepEqual(activeCuesAt(cues, 6.0), ["Second line"]);
});

test("parseVttCues preserves safe italic segments while stripping scripts and unknown tags", async () => {
  const { parseVttCues, activeCueObjectsAt } = await import("../../src/lib/subtitles");
  const sample = `WEBVTT

00:00:01.000 --> 00:00:04.000
<i>Is that really him?</i> <script>alert(1)</script>Yes!
`;
  const cues = parseVttCues(sample);
  assert.equal(cues.length, 1);
  assert.deepEqual(cues[0].lines, [
    [
      { text: "Is that really him?", italic: true },
      { text: " alert(1)Yes!" },
    ],
  ]);
  assert.equal(activeCueObjectsAt(cues, 2.0).length, 1);
  assert.equal(activeCueObjectsAt(cues, 5.0).length, 0);
});

function linearActiveCueObjectsAt(cues: import("../../src/lib/subtitles").VttCue[], timeSeconds: number) {
  if (!cues.length || !Number.isFinite(timeSeconds)) return [];
  const active = [];
  for (let i = 0; i < cues.length; i += 1) {
    const cue = cues[i];
    if (cue.start > timeSeconds) break;
    if (cue.end >= timeSeconds) active.push(cue);
  }
  return active;
}

test("activeCueObjectsAt binary search matches linear scan across overlapping cues, boundaries, and seeks", async () => {
  const { activeCueObjectsAt } = await import("../../src/lib/subtitles");
  const cues: import("../../src/lib/subtitles").VttCue[] = [
    { start: 0, end: 100, text: "Long spanning sign" },
    { start: 1, end: 3, text: "First line" },
    { start: 2, end: 5, text: "Overlapping second" },
    { start: 2, end: 4, text: "Same start shorter end" },
    { start: 4, end: 6, text: "Chained overlap" },
    { start: 10, end: 12, text: "After gap" },
    { start: 12, end: 15, text: "Exact boundary touch" },
    { start: 50, end: 52, text: "Mid-span dialogue" },
    { start: 100, end: 105, text: "At spanning end" },
    { start: 120, end: 125, text: "Final cue" },
  ];

  // Probe boundaries, gaps, overlaps, and random seeks (forward and backward)
  const timestamps = [
    -1, 0, 0.5, 0.999, 1, 1.5, 2, 2.5, 3, 3.001, 4, 4.5, 5, 6, 6.001,
    9.999, 10, 11, 12, 12.5, 15, 15.001, 50, 51, 52, 99.999, 100, 100.001,
    105, 119.999, 120, 125, 125.001, 200,
    // Backward seeks
    51, 2, 12, 0, 122, 4, 100,
    // Non-finite
    Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY,
  ];

  for (const t of timestamps) {
    assert.deepEqual(
      activeCueObjectsAt(cues, t),
      linearActiveCueObjectsAt(cues, t),
      `mismatch at t=${t}`
    );
  }
  assert.deepEqual(activeCueObjectsAt([], 5), []);
});

test("activeCueObjectsAt matches linear scan on a large 1500-cue episode track", async () => {
  const { activeCueObjectsAt } = await import("../../src/lib/subtitles");
  const cues: import("../../src/lib/subtitles").VttCue[] = [];
  for (let i = 0; i < 1500; i += 1) {
    const start = i * 1.5;
    const end = start + (i % 7 === 0 ? 4.2 : 1.3);
    cues.push({ start, end, text: `Cue ${i}` });
  }

  for (const t of [0, 0.5, 10.5, 500.1, 1125.0, 1800.75, 2248.5, 2255]) {
    assert.deepEqual(
      activeCueObjectsAt(cues, t),
      linearActiveCueObjectsAt(cues, t),
      `large track mismatch at t=${t}`
    );
  }
});

test("serializeCuesToVtt shifts cues by subtitlesPrefs.offset, preserves italics, escapes HTML, and handles local SRT tracks", async () => {
  const { parseVttCues, serializeCuesToVtt } = await import("../../src/lib/subtitles");
  const localSrt = `1
00:00:01,000 --> 00:00:02,000
Dropped before offset

2
00:00:02,500 --> 00:00:05,000
<i>Narrator</i> &amp; hero &lt;1&gt;

3
00:00:10,000 --> 00:00:12,500
Final line
`;
  const parsed = parseVttCues(localSrt);
  const vtt = serializeCuesToVtt(parsed, 3.0);

  assert.ok(vtt.startsWith("WEBVTT\n"), vtt);
  assert.ok(!vtt.includes("Dropped before offset"), "cues ending before offset are dropped");
  assert.ok(vtt.includes("00:00:00.000 --> 00:00:02.000\n<i>Narrator</i> &amp; hero &lt;1&gt;"), vtt);
  assert.ok(vtt.includes("00:00:07.000 --> 00:00:09.500\nFinal line"), vtt);

  // Negative offset delays cues (shifts timestamps forward)
  const delayed = serializeCuesToVtt(parsed.slice(2), -2.5);
  assert.ok(delayed.includes("00:00:12.500 --> 00:00:15.000\nFinal line"), delayed);

  // Empty cues still produce a valid WEBVTT header
  assert.equal(serializeCuesToVtt([], 0), "WEBVTT\n");
});

test("parseVttCues splits blocks separated by whitespace-only lines without merging timestamps", async () => {
  const { parseVttCues } = await import("../../src/lib/subtitles");
  const sample = [
    "WEBVTT",
    "   ",
    "00:01.000 --> 00:03.000",
    "First cue",
    "  \t  ",
    "00:04.000 --> 00:06.000",
    "Second cue",
    "\t",
    "00:07.000 --> 00:09.000",
    "Third cue",
  ].join("\n");

  const cues = parseVttCues(sample);
  assert.equal(cues.length, 3);
  assert.equal(cues[0].text, "First cue");
  assert.equal(cues[1].text, "Second cue");
  assert.equal(cues[2].text, "Third cue");
  assert.equal(cues[0].text.includes("-->"), false);
});

test("shiftVtt shifts and clips MM:SS.mmm cues while preserving cue settings", () => {
  const shortVtt = `WEBVTT

00:05.000 --> 00:08.000
Dropped cue

00:19.000 --> 00:22.500 align:start
Overlapping cue

01:02.000 --> 01:04.000
Later cue
`;
  const shifted = shiftVtt(shortVtt, 20);
  assert.ok(shifted.startsWith("WEBVTT"), shifted);
  assert.ok(!shifted.includes("Dropped cue"), "MM:SS.mmm cue before cut should be dropped");
  assert.ok(shifted.includes("00:00:00.000 --> 00:00:02.500 align:start"), shifted);
  assert.ok(shifted.includes("Overlapping cue"), shifted);
  assert.ok(shifted.includes("00:00:42.000 --> 00:00:44.000"), shifted);
  assert.ok(shifted.includes("Later cue"), shifted);
});

test("timing sync query (currentTime - offset) shifts cues earlier on negative offset and later on positive offset", async () => {
  const { activeCueObjectsAt } = await import("../../src/lib/subtitles");
  const cues: import("../../src/lib/subtitles").VttCue[] = [
    { start: 10.0, end: 12.0, text: "Target line" },
  ];

  // Shift subtitles earlier (-0.25s): cue at 10.0s should already appear at currentTime = 9.75s
  const earlierOffset = -0.25;
  assert.equal(activeCueObjectsAt(cues, 9.75 - earlierOffset).length, 1);
  assert.equal(activeCueObjectsAt(cues, 12.0 - earlierOffset).length, 0);

  // Shift subtitles later (+0.25s): cue at 10.0s should not appear yet at currentTime = 10.0s,
  // and should appear at currentTime = 10.25s
  const laterOffset = 0.25;
  assert.equal(activeCueObjectsAt(cues, 10.0 - laterOffset).length, 0);
  assert.equal(activeCueObjectsAt(cues, 10.25 - laterOffset).length, 1);
});

test("parseVttCues parses bold, italic, underline, color classes, STYLE rules, voice, and strips unknown tags", async () => {
  const { parseVttCues } = await import("../../src/lib/subtitles");
  const sample = `WEBVTT

STYLE
::cue(.narrator) {
  color: #9eeeff;
  font-style: italic;
}

00:00:01.000 --> 00:00:04.000
<v Hero><b>Stand</b> <u>back</u>, <c.yellow>everyone</c>!</v>
<c.narrator>Whispers in the dark</c> <img src=x onerror=alert(1)>
`;
  const cues = parseVttCues(sample);
  assert.equal(cues.length, 1);
  assert.equal(cues[0].text, "Stand back, everyone!\nWhispers in the dark");
  assert.deepEqual(cues[0].lines?.[0], [
    { text: "Stand", bold: true, voice: "Hero" },
    { text: " ", voice: "Hero" },
    { text: "back", underline: true, voice: "Hero" },
    { text: ", ", voice: "Hero" },
    { text: "everyone", color: "#ffe87a", classes: ["yellow"], voice: "Hero" },
    { text: "!", voice: "Hero" },
  ]);
  assert.deepEqual(cues[0].lines?.[1], [
    { text: "Whispers in the dark", italic: true, color: "#9eeeff", classes: ["narrator"] },
  ]);
});

test("parseVttCues preserves structured <ruby>/<rt> furigana without merging readings into base text", async () => {
  const { parseVttCues } = await import("../../src/lib/subtitles");
  const sample = `WEBVTT

00:00:02.000 --> 00:00:05.000
<ruby>漢字<rp>(</rp><rt>かんじ</rt><rp>)</rp></ruby>と<ruby>光<rt>ひかり</rt></ruby>
`;
  const cues = parseVttCues(sample);
  assert.equal(cues.length, 1);
  // Base text must NOT merge furigana readings
  assert.equal(cues[0].text, "漢字と光");
  assert.deepEqual(cues[0].lines?.[0], [
    { text: "漢字", ruby: "かんじ" },
    { text: "と" },
    { text: "光", ruby: "ひかり" },
  ]);
});

test("parseVttCues parses WebVTT cue settings (line, position, align, size) and REGION metadata", async () => {
  const { parseVttCues } = await import("../../src/lib/subtitles");
  const sample = `WEBVTT

REGION
id:top-sign
width:60%
viewportanchor:50%,10%

00:00:01.000 --> 00:00:04.000 region:top-sign align:left
Shibuya Station

00:00:01.000 --> 00:00:04.000 line:12% position:80% align:right size:40%
Notice Board

00:00:01.000 --> 00:00:04.000 line:90% position:50% align:center
Let's go!
`;
  const cues = parseVttCues(sample);
  assert.equal(cues.length, 3);

  assert.equal(cues[0].region, "top-sign");
  assert.equal(cues[0].band, "top");
  assert.equal(cues[0].line, 10);
  assert.equal(cues[0].size, 60);
  assert.equal(cues[0].align, "left");

  assert.equal(cues[1].band, "top");
  assert.equal(cues[1].line, 12);
  assert.equal(cues[1].position, 80);
  assert.equal(cues[1].align, "right");
  assert.equal(cues[1].size, 40);

  assert.equal(cues[2].band, "bottom");
  assert.equal(cues[2].line, 90);
  assert.equal(cues[2].position, 50);
  assert.equal(cues[2].align, "center");
});

test("isAssTrackUrl and isAssContent detect ASS/SSA subtitle tracks reliably", async () => {
  const { isAssTrackUrl, isAssContent } = await import("../../src/lib/subtitles");
  assert.equal(isAssTrackUrl("https://cdn.example.com/subs/ep01.ass?token=abc"), true);
  assert.equal(isAssTrackUrl("episode-01.SSA"), true);
  assert.equal(isAssTrackUrl("https://cdn.example.com/subs/ep01.vtt"), false);
  assert.equal(isAssContent("[Script Info]\nTitle: Episode 1\n[Events]\nDialogue: ..."), true);
  assert.equal(isAssContent("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi"), false);
});


