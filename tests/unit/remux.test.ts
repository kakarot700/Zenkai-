import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createMp4Sink, stripLeadingJunkToTsSync, tsToMp4 } from "../../src/lib/remux";

/* A real capture from mux.js's own test set: a PAT/PMT + PES segment, the
   same shape MegaPlay serves. */
const fixture = (): ArrayBuffer => {
  const buffer = readFileSync(new URL("../fixtures/segment.mpegts", import.meta.url));
  return buffer.buffer.slice(
    buffer.byteOffset,
    buffer.byteOffset + buffer.byteLength
  ) as ArrayBuffer;
};

test("a captured transport-stream segment becomes an MP4", async () => {
  const mp4 = await tsToMp4([fixture()]);
  assert.ok(mp4, "mux.js produced a file");
  assert.equal(String.fromCharCode(...mp4!.slice(4, 8)), "ftyp", "the file starts with an ftyp box");
  assert.ok(mp4!.length < 12_032, "and it is not simply the input bytes");
});

test("chunks are joined into one file, not one file each", async () => {
  const single = await tsToMp4([fixture()]);
  const doubled = await tsToMp4([fixture(), fixture()]);
  assert.ok(single && doubled);
  assert.ok(doubled!.length > single!.length, "the second chunk added media");
});

test("a clip's timestamps are rebased to zero, a full episode can keep its own", async () => {
  const rebased = await tsToMp4([fixture()]);
  const original = await tsToMp4([fixture()], { keepOriginalTimestamps: true });
  assert.ok(rebased && original);
  assert.equal(
    Buffer.from(rebased!).equals(Buffer.from(original!)),
    false,
    "the media timing differs, so the option reaches mux.js"
  );
  assert.ok(rebased!.length < original!.length, "the rebased file starts at zero, not mid-episode");
});

test("input the transmuxer cannot use returns null so the caller keeps the .ts", async () => {
  assert.equal(await tsToMp4([]), null);
  assert.equal(await tsToMp4([new Uint8Array([1, 2, 3, 4]).buffer as ArrayBuffer]), null);
});

test("a sink fed while downloading produces the same file as the batch call", async () => {
  const sink = await createMp4Sink();
  assert.ok(sink, "the transmuxer loaded");
  sink!.push(fixture());
  const streamed = await sink!.finish();
  const batch = await tsToMp4([fixture()]);
  assert.ok(streamed && batch);
  assert.equal(Buffer.from(streamed!).equals(Buffer.from(batch!)), true);
});

test("a sink that was never fed finishes with nothing", async () => {
  const sink = await createMp4Sink();
  assert.ok(sink);
  assert.equal(await sink!.finish(), null);
});

test("stripLeadingJunkToTsSync strips disguised PNG/JPG header bytes before 0x47 TS sync", async () => {
  const realTs = new Uint8Array(fixture());
  // Prepend fake 8-byte PNG header before the real MPEG-TS stream
  const fakePngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const disguised = new Uint8Array(fakePngHeader.length + realTs.length);
  disguised.set(fakePngHeader, 0);
  disguised.set(realTs, fakePngHeader.length);

  const stripped = stripLeadingJunkToTsSync(disguised);
  assert.equal(stripped[0], 0x47, "starts cleanly on MPEG-TS sync byte");
  assert.equal(stripped.length, realTs.length, "removed exactly the leading disguised header");

  const mp4 = await tsToMp4([disguised.buffer as ArrayBuffer]);
  assert.ok(mp4, "disguised TS segment still transmuxes cleanly to MP4");
  assert.equal(String.fromCharCode(...mp4!.slice(4, 8)), "ftyp");
});
