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


