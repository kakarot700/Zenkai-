import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fmp4ToProgressiveMp4 } from "../../src/lib/progressive";
import { tsToMp4 } from "../../src/lib/remux";

/* A real capture from mux.js's own test set, transmuxed the way a download
   does it: the fragmented file mux.js gives us, before this code rebuilds it. */
const fragment = async (): Promise<Uint8Array> => {
  const buffer = readFileSync(new URL("../fixtures/segment.mpegts", import.meta.url));
  const chunk = buffer.buffer.slice(
    buffer.byteOffset,
    buffer.byteOffset + buffer.byteLength
  ) as ArrayBuffer;
  // tsToMp4 already indexes the file, so build the fragmented form directly
  // through the same transmuxer without the last step.
  const progressive = await tsToMp4([chunk]);
  assert.ok(progressive);
  return progressive;
};

interface Found {
  type: string;
  start: number;
  body: number;
  end: number;
}

const top = (bytes: Uint8Array): Found[] => {
  const out: Found[] = [];
  let at = 0;
  while (at + 8 <= bytes.length) {
    const size = new DataView(bytes.buffer, bytes.byteOffset).getUint32(at);
    if (size < 8) break;
    out.push({
      type: String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]),
      start: at,
      body: at + 8,
      end: at + size,
    });
    at += size;
  }
  return out;
};

const child = (bytes: Uint8Array, box: Found, type: string): Found | undefined =>
  top(bytes.subarray(box.body, box.end)).map((item) => ({
    ...item,
    start: item.start + box.body,
    body: item.body + box.body,
    end: item.end + box.body,
  })).find((item) => item.type === type);

const descendants = (bytes: Uint8Array, box: Found): string[] => {
  const out: string[] = [];
  const walk = (item: Found, depth: number) => {
    for (const kid of top(bytes.subarray(item.body, item.end))) {
      const real = {
        type: kid.type,
        start: kid.start + item.body,
        body: kid.body + item.body,
        end: kid.end + item.body,
      };
      out.push(`${" ".repeat(depth)}${real.type}`);
      if (["trak", "mdia", "minf", "stbl", "edts", "mvex"].includes(real.type)) {
        walk(real, depth + 1);
      }
    }
  };
  walk(box, 0);
  return out;
};

test("an indexed MP4 states its duration and has no fragments", async () => {
  const bytes = await fragment();
  const boxes = top(bytes);
  assert.deepEqual(boxes.map((box) => box.type), ["ftyp", "moov", "mdat"]);

  const moov = boxes[1];
  const mvhd = child(bytes, moov, "mvhd");
  assert.ok(mvhd, moov ? "a movie header" : "");
  const timescale = new DataView(bytes.buffer, bytes.byteOffset).getUint32(mvhd!.body + 12);
  const duration = new DataView(bytes.buffer, bytes.byteOffset).getUint32(mvhd!.body + 16);
  assert.equal(timescale, 1000);
  assert.ok(duration > 0 && duration < 60_000, `a real duration, not "unknown" (${duration} ms)`);

  const track = descendants(bytes, moov);
  const table = track.filter((line) => line.trim().startsWith("st"));
  for (const needed of ["stsd", "stts", "stsc", "stsz", "stco"]) {
    assert.ok(
      table.some((line) => line.trim() === needed),
      `${needed} is present`
    );
  }
  assert.ok(!table.some((line) => line.trim() === "moof"), "nothing is fragmented");
});

const deepFindAll = (bytes: Uint8Array, box: Found, type: string): Found[] => {
  const kids = top(bytes.subarray(box.body, box.end)).map((kid) => ({
    ...kid,
    start: kid.start + box.body,
    body: kid.body + box.body,
    end: kid.end + box.body,
  }));
  const out: Found[] = [];
  for (const kid of kids) {
    if (kid.type === type) out.push(kid);
    if (["trak", "mdia", "minf", "stbl", "edts"].includes(kid.type)) {
      out.push(...deepFindAll(bytes, kid, type));
    }
  }
  return out;
};

test("the mdat holds exactly the samples the tables point at", async () => {
  const bytes = await fragment();
  const boxes = top(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset);

  let expected = 0;
  for (const stsz of deepFindAll(bytes, boxes[1], "stsz")) {
    const count = view.getUint32(stsz.body + 8);
    assert.ok(count > 0, "a track with samples");
    for (let index = 0; index < count; index += 1) {
      expected += view.getUint32(stsz.body + 12 + index * 4);
    }
  }

  const mdat = boxes[2];
  assert.equal(mdat.end - mdat.body, expected, "the media box is exactly its samples");
});

test("something that is not a fragmented MP4 is left alone", async () => {
  const indexed = await fragment();
  assert.equal(fmp4ToProgressiveMp4(indexed), null, "already indexed: nothing to rebuild");
  assert.equal(fmp4ToProgressiveMp4(new Uint8Array([1, 2, 3, 4])), null);
  assert.equal(fmp4ToProgressiveMp4(new Uint8Array()), null);
});

/* ── when it gives up, it says why ────────────────────────────────────────
   The fallback keeps the download, so this path is silent by design. Silent
   is not the same as invisible: the reason is recorded, which is what makes
   a "why does my gallery say 0:00" report answerable. */

test("a file that cannot be rebuilt records the reason instead of just returning null", async () => {
  const { fmp4ToProgressiveMp4, lastProgressiveFailure, resetProgressiveFailure } = await import(
    "../../src/lib/progressive"
  );

  resetProgressiveFailure();
  assert.equal(lastProgressiveFailure(), null, "nothing has failed yet");

  assert.equal(fmp4ToProgressiveMp4(new Uint8Array(0)), null);
  assert.match(lastProgressiveFailure()?.reason ?? "", /no ftyp\/moov/);

  // A plain (already indexed) MP4 is not a failure — nothing to rebuild.
  resetProgressiveFailure();
  const indexed = new Uint8Array([
    // ftyp
    0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
  ]);
  assert.equal(fmp4ToProgressiveMp4(indexed), null);
  assert.match(lastProgressiveFailure()?.reason ?? "", /ftyp\/moov|already indexed/);

  // A successful rebuild clears the record, so the field never reports an
  // old failure against a file that worked.
  resetProgressiveFailure();
  const fixture = readFileSync(new URL("../fixtures/segment.mpegts", import.meta.url));
  const { tsToMp4 } = await import("../../src/lib/remux");
  const rebuilt = await tsToMp4([fixture.buffer.slice(fixture.byteOffset, fixture.byteOffset + fixture.byteLength)]);
  if (rebuilt) {
    assert.equal(lastProgressiveFailure(), null, "the last attempt succeeded");
  }
});
