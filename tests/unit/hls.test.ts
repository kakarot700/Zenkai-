import test from "node:test";
import assert from "node:assert/strict";
import {
  isMaster,
  parseMaster,
  parseMedia,
  pickVariant,
  sequenceIv,
  sliceSegments,
  totalDuration,
  variantAtHeight,
} from "../../src/lib/hls";

const MASTER = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360
360/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080
https://cdn.test/1080/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720
720/index.m3u8`;

test("a master playlist is read best first, with relative URLs resolved", () => {
  assert.equal(isMaster(MASTER), true);
  const variants = parseMaster(MASTER, "https://cdn.test/anime/x/master.m3u8");
  assert.deepEqual(
    variants.map((v) => [v.height, v.url]),
    [
      [1080, "https://cdn.test/1080/index.m3u8"],
      [720, "https://cdn.test/anime/x/720/index.m3u8"],
      [360, "https://cdn.test/anime/x/360/index.m3u8"],
    ]
  );
  assert.equal(pickVariant(variants)?.height, 1080);
  assert.equal(pickVariant(variants, 720)?.height, 720);
  // Nothing at or below the cap: keep the smallest we have rather than nothing.
  assert.equal(pickVariant(variants, 240)?.height, 360);
  assert.equal(pickVariant([]), null);
});

test("a media playlist keeps segment order, keys and the init segment", () => {
  const media = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-MAP:URI="init.mp4"
#EXTINF:6.0,
seg0.m4s
#EXT-X-KEY:METHOD=AES-128,URI="/keys/k1",IV=0x0102030405060708090a0b0c0d0e0f10
#EXTINF:6.0,
https://cdn.test/seg1.m4s
#EXTINF:4.5,
seg2.m4s
#EXT-X-KEY:METHOD=NONE
#EXTINF:6.0,
seg3.m4s
#EXT-X-ENDLIST`;

  const parsed = parseMedia(media, "https://cdn.test/anime/x/1080/index.m3u8");
  assert.equal(parsed.init, "https://cdn.test/anime/x/1080/init.mp4");
  assert.equal(parsed.encrypted, true);
  assert.deepEqual(
    parsed.segments.map((s) => s.url),
    [
      "https://cdn.test/anime/x/1080/seg0.m4s",
      "https://cdn.test/seg1.m4s",
      "https://cdn.test/anime/x/1080/seg2.m4s",
      "https://cdn.test/anime/x/1080/seg3.m4s",
    ]
  );
  assert.equal(parsed.segments[0].key, null, "the first segment is unencrypted");
  assert.equal(parsed.segments[1].key?.uri, "https://cdn.test/keys/k1");
  assert.deepEqual([...(parsed.segments[1].key?.iv ?? [])], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
  assert.equal(parsed.segments[2].key?.uri, "https://cdn.test/keys/k1", "the key applies until it changes");
  assert.equal(parsed.segments[3].key, null, "METHOD=NONE clears it");
  assert.equal(totalDuration(media), 22.5);
});

test("a plain MPEG-TS playlist needs neither keys nor an init segment", () => {
  const parsed = parseMedia(
    "#EXTM3U\n#EXTINF:10,\nhttps://cdn.test/a.ts\n#EXTINF:10,\nb.ts\n",
    "https://cdn.test/path/index.m3u8"
  );
  assert.equal(parsed.init, null);
  assert.equal(parsed.encrypted, false);
  assert.deepEqual(parsed.segments.map((s) => s.url), ["https://cdn.test/a.ts", "https://cdn.test/path/b.ts"]);
  assert.equal(isMaster("#EXTM3U\n#EXTINF:1,\na.ts"), false);
});

const CLOCK = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:6
${Array.from({ length: 10 }, (_, index) => `#EXTINF:6.0,\nseg${index}.ts`).join("\n")}
#EXT-X-ENDLIST`;

test("segments carry their own start times", () => {
  const { segments } = parseMedia(CLOCK, "https://cdn.test/x/360.m3u8");
  assert.equal(segments.length, 10);
  assert.deepEqual(
    segments.map((segment) => segment.start),
    [0, 6, 12, 18, 24, 30, 36, 42, 48, 54]
  );
  assert.equal(segments[0].duration, 6);
  assert.equal(totalDuration(CLOCK), 60);
});

test("a time range keeps the segments it overlaps, snapped to the segment grid", () => {
  const { segments } = parseMedia(CLOCK, "https://cdn.test/x/360.m3u8");
  const slice = sliceSegments(segments, 31, 44);
  assert.deepEqual(
    slice.segments.map((segment) => segment.url.split("/").at(-1)),
    ["seg5.ts", "seg6.ts", "seg7.ts"]
  );
  assert.equal(slice.start, 30, "the clip starts at a segment boundary");
  assert.equal(slice.end, 48);
  assert.equal(slice.cut, true);
});

test("no range keeps the whole episode, and an impossible range keeps nothing", () => {
  const { segments } = parseMedia(CLOCK, "https://cdn.test/x/360.m3u8");
  const whole = sliceSegments(segments);
  assert.equal(whole.segments.length, 10);
  assert.equal(whole.cut, false);
  assert.equal(whole.start, 0);
  assert.equal(whole.end, 60);

  const past = sliceSegments(segments, 200, 260);
  assert.equal(past.segments.length, 0);
});

test("a chosen height gets that rendition, or the best one under it", () => {
  const variants = parseMaster(MASTER, "https://cdn.test/anime/x/master.m3u8");
  assert.equal(variantAtHeight(variants, 1080)?.url, "https://cdn.test/1080/index.m3u8");
  assert.equal(variantAtHeight(variants, 720)?.url, "https://cdn.test/anime/x/720/index.m3u8");
  assert.equal(
    variantAtHeight(variants, 900)?.url,
    "https://cdn.test/anime/x/720/index.m3u8",
    "a height the master doesn't offer lands on the best one under it"
  );
  assert.equal(
    variantAtHeight(variants, 240)?.url,
    "https://cdn.test/anime/x/360/index.m3u8",
    "below the smallest, the smallest is still kinder than nothing"
  );
});

/* ── the three playlist features that used to corrupt a download ─────────── */

test("a segment knows its own media-sequence number, not its place in a slice", () => {
  // A live-window playlist that starts at 40: the first segment's implicit IV
  // is 40, whatever the download happens to cut.
  const text = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-MEDIA-SEQUENCE:40
${Array.from({ length: 5 }, (_, index) => `#EXTINF:6.0,\nseg${index}.ts`).join("\n")}
#EXT-X-ENDLIST`;
  const media = parseMedia(text, "https://cdn.test/x/360.m3u8");
  assert.equal(media.mediaSequence, 40);
  assert.deepEqual(media.segments.map((segment) => segment.sequence), [40, 41, 42, 43, 44]);

  // Slicing keeps the sequence: a clip of the last two segments still starts
  // at IV 43, which is the whole point of carrying the number around.
  const clip = sliceSegments(media.segments, 18, 30);
  assert.deepEqual(clip.segments.map((segment) => segment.sequence), [43, 44]);
  assert.deepEqual([...sequenceIv(clip.segments[0].sequence)], [
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 43,
  ]);
  assert.deepEqual([...sequenceIv(0)].slice(-1), [0], "sequence 0 is an all-zero IV");
});

test("a sub-range playlist addresses one file in pieces", () => {
  const text = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MAP:URI="init.mp4"
#EXTINF:4.0,
#EXT-X-BYTERANGE:1000@0
media.mp4
#EXTINF:4.0,
#EXT-X-BYTERANGE:1200
media.mp4
#EXTINF:4.0,
#EXT-X-BYTERANGE:800@5000
other.mp4
#EXT-X-ENDLIST`;
  const { segments } = parseMedia(text, "https://cdn.test/x/f/index.m3u8");
  assert.deepEqual(
    segments.map((segment) => segment.range),
    [
      { length: 1000, offset: 0 },
      // No offset: it continues where the previous range of the same file ended.
      { length: 1200, offset: 1000 },
      { length: 800, offset: 5000 },
    ]
  );
  assert.equal(segments.every((segment) => !segment.discontinuity), true);
});

test("a window that crosses a discontinuity is flagged, so a clip is never cut there", () => {
  const text = `#EXTM3U
#EXTINF:6.0,
a.ts
#EXT-X-DISCONTINUITY
#EXTINF:6.0,
b.ts
#EXTINF:6.0,
c.ts
#EXT-X-ENDLIST`;
  const media = parseMedia(text, "https://cdn.test/x/360.m3u8");
  assert.equal(media.discontinuities, 1);
  assert.deepEqual(
    media.segments.map((segment) => segment.discontinuity),
    [false, true, false]
  );

  const before = sliceSegments(media.segments, 0, 6);
  assert.equal(before.spliced, false, "one side of the break is fine");
  const across = sliceSegments(media.segments, 0, 18);
  assert.equal(across.spliced, true, "both sides of the break is not");
  const after = sliceSegments(media.segments, 6, 18);
  assert.equal(after.spliced, false, "starting inside the second piece is fine too");
});
