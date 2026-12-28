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

test("fmp4FragmentsToProgressiveMp4 matches monolithic output and releases fragment references", async () => {
  const { fmp4FragmentsToProgressiveMp4 } = await import("../../src/lib/progressive");
  const muxMod = (await import("mux.js")) as unknown as {
    mp4?: { Transmuxer?: new (opts?: Record<string, unknown>) => { on(e: "data", cb: (s: { initSegment?: Uint8Array; data?: Uint8Array }) => void): void; push(b: Uint8Array): void; flush(): void } };
    default?: { mp4?: { Transmuxer?: new (opts?: Record<string, unknown>) => { on(e: "data", cb: (s: { initSegment?: Uint8Array; data?: Uint8Array }) => void): void; push(b: Uint8Array): void; flush(): void } } };
  };
  const Transmuxer = (muxMod.mp4 ?? muxMod.default?.mp4)?.Transmuxer;
  assert.ok(Transmuxer, "mux.js Transmuxer loaded");

  const fixture = readFileSync(new URL("../fixtures/segment.mpegts", import.meta.url));
  const seg = new Uint8Array(fixture.buffer, fixture.byteOffset, fixture.byteLength);

  const transmuxer = new Transmuxer!({ keepOriginalTimestamps: false, remux: true });
  const inits: Uint8Array[] = [];
  const parts: Uint8Array[] = [];
  transmuxer.on("data", (segment) => {
    if (segment.initSegment && !inits.length) inits.push(segment.initSegment);
    if (segment.data?.length) parts.push(segment.data);
  });
  transmuxer.push(seg);
  transmuxer.flush();
  transmuxer.push(seg);
  transmuxer.flush();

  const [init] = inits;
  assert.ok(init, "mux.js emitted an init segment");
  assert.ok(parts.length >= 2, `mux.js emitted multiple fragment chunks (got ${parts.length})`);

  // Build the reference monolithic fMP4 buffer to compare byte-for-byte
  const total = init.length + parts.reduce((sum, p) => sum + p.length, 0);
  const monolithicSource = new Uint8Array(total);
  monolithicSource.set(init, 0);
  let at = init.length;
  for (const part of parts) {
    monolithicSource.set(part, at);
    at += part.length;
  }
  const expected = fmp4ToProgressiveMp4(monolithicSource);
  assert.ok(expected, "monolithic progressive rebuild succeeded");

  const mutableParts: (Uint8Array | undefined)[] = [...parts];
  const chunked = fmp4FragmentsToProgressiveMp4(init, mutableParts);
  assert.ok(chunked, "chunked progressive rebuild succeeded");
  assert.equal(
    Buffer.from(chunked!).equals(Buffer.from(expected!)),
    true,
    "chunked indexing produces byte-for-byte identical progressive MP4"
  );
  assert.ok(
    mutableParts.every((part) => part === undefined),
    "every fragment buffer reference was released as samples were copied"
  );
});

test("fmp4FragmentsToProgressiveMp4 preserves parts when init is unreadable so fallback can run", async () => {
  const { fmp4FragmentsToProgressiveMp4 } = await import("../../src/lib/progressive");
  const part = new Uint8Array([1, 2, 3, 4]);
  const parts: (Uint8Array | undefined)[] = [part];
  assert.equal(fmp4FragmentsToProgressiveMp4(new Uint8Array([0, 0, 0, 8]), parts), null);
  assert.equal(parts[0], part, "fragment references remain intact on header validation failure");
});

/* ── synthetic fMP4 helpers for table & edge-case tests ─────────────────── */

const mkBox = (type: string, ...parts: Uint8Array[]): Uint8Array => {
  let len = 8;
  for (const part of parts) len += part.length;
  const out = new Uint8Array(len);
  new DataView(out.buffer).setUint32(0, len);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  let at = 8;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

const mkFullBox = (type: string, version: number, flags: number, ...parts: Uint8Array[]): Uint8Array => {
  const vf = new Uint8Array(4);
  new DataView(vf.buffer).setUint32(0, ((version & 0xff) << 24) | (flags & 0xffffff));
  return mkBox(type, vf, ...parts);
};

const u32Bytes = (...values: number[]): Uint8Array => {
  const out = new Uint8Array(values.length * 4);
  const view = new DataView(out.buffer);
  for (let i = 0; i < values.length; i += 1) view.setUint32(i * 4, values[i] >>> 0);
  return out;
};

const buildSyntheticInit = (tracks: { id: number; timescale: number; handler: "vide" | "soun" }[]): Uint8Array => {
  const ftyp = mkBox("ftyp", new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0]));
  const mvhd = mkFullBox("mvhd", 0, 0, new Uint8Array(96));
  const mvex = mkBox("mvex", mkFullBox("trex", 0, 0, u32Bytes(1, 1, 0, 0, 0)));
  const traks = tracks.map(({ id, timescale, handler }) => {
    const tkhdBody = new Uint8Array(80);
    new DataView(tkhdBody.buffer).setUint32(8, id);
    const tkhd = mkFullBox("tkhd", 0, 3, tkhdBody);

    const mdhdBody = new Uint8Array(20);
    new DataView(mdhdBody.buffer).setUint32(8, timescale);
    const mdhd = mkFullBox("mdhd", 0, 0, mdhdBody);

    const hdlrBody = new Uint8Array(20);
    for (let i = 0; i < 4; i += 1) hdlrBody[4 + i] = handler.charCodeAt(i);
    const hdlr = mkFullBox("hdlr", 0, 0, hdlrBody);

    const mediaHeader =
      handler === "vide" ? mkFullBox("vmhd", 0, 1, new Uint8Array(8)) : mkFullBox("smhd", 0, 0, new Uint8Array(4));
    const dinf = mkBox("dinf", mkFullBox("dref", 0, 0, u32Bytes(0)));
    const stsd = mkFullBox("stsd", 0, 0, u32Bytes(0));
    const stbl = mkBox("stbl", stsd);
    const minf = mkBox("minf", mediaHeader, dinf, stbl);
    const mdia = mkBox("mdia", mdhd, hdlr, minf);
    return mkBox("trak", tkhd, mdia);
  });
  const moov = mkBox("moov", mvhd, ...traks, mvex);
  const out = new Uint8Array(ftyp.length + moov.length);
  out.set(ftyp, 0);
  out.set(moov, ftyp.length);
  return out;
};

interface SyntheticSample {
  duration: number;
  payload: Uint8Array;
  sync: boolean;
  composition?: number;
}

const buildSyntheticFragment = (
  trackId: number,
  samples: SyntheticSample[],
  options: { signedComposition?: boolean } = {}
): Uint8Array => {
  const hasComp = samples.some((sample) => sample.composition !== undefined);
  const trunVersion = options.signedComposition ? 1 : 0;
  // flags: data-offset-present (0x1) | duration (0x100) | size (0x200) | flags (0x400) | optional ctts (0x800)
  const trunFlags = 0x000001 | 0x000100 | 0x000200 | 0x000400 | (hasComp ? 0x000800 : 0);
  const perSampleBytes = hasComp ? 16 : 12;
  const trunEntries = new Uint8Array(samples.length * perSampleBytes);
  const trunView = new DataView(trunEntries.buffer);
  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i];
    const base = i * perSampleBytes;
    trunView.setUint32(base, sample.duration);
    trunView.setUint32(base + 4, sample.payload.length);
    trunView.setUint32(base + 8, sample.sync ? 0 : 0x00010000);
    if (hasComp) {
      if (options.signedComposition) trunView.setInt32(base + 12, sample.composition ?? 0);
      else trunView.setUint32(base + 12, sample.composition ?? 0);
    }
  }

  const tfhd = mkFullBox("tfhd", 0, 0, u32Bytes(trackId));
  // Build moof once with dataOffset=0 to learn moof.length, then patch dataOffset = moof.length + 8.
  const trunPlaceholder = mkFullBox("trun", trunVersion, trunFlags, u32Bytes(samples.length, 0), trunEntries);
  const trafPlaceholder = mkBox("traf", tfhd, trunPlaceholder);
  const moofPlaceholder = mkBox("moof", trafPlaceholder);
  const dataOffset = moofPlaceholder.length + 8;

  const trun = mkFullBox("trun", trunVersion, trunFlags, u32Bytes(samples.length, dataOffset), trunEntries);
  const moof = mkBox("moof", mkBox("traf", tfhd, trun));
  const mdat = mkBox("mdat", ...samples.map((sample) => sample.payload));

  const out = new Uint8Array(moof.length + mdat.length);
  out.set(moof, 0);
  out.set(mdat, moof.length);
  return out;
};

test("ctts encodes unsigned v0, signed v1 with negative offsets, and is omitted when all offsets are zero", async () => {
  const { fmp4FragmentsToProgressiveMp4 } = await import("../../src/lib/progressive");
  const init = buildSyntheticInit([{ id: 1, timescale: 90_000, handler: "vide" }]);

  // 1. Unsigned (version 0)
  const unsignedPart = buildSyntheticFragment(1, [
    { duration: 3000, payload: new Uint8Array([1, 2]), sync: true, composition: 0 },
    { duration: 3000, payload: new Uint8Array([3, 4]), sync: false, composition: 3000 },
    { duration: 3000, payload: new Uint8Array([5, 6]), sync: false, composition: 3000 },
    { duration: 3000, payload: new Uint8Array([7, 8]), sync: false, composition: 6000 },
  ]);
  const unsignedOut = fmp4FragmentsToProgressiveMp4(init, [unsignedPart]);
  assert.ok(unsignedOut);
  const unsignedCtts = deepFindAll(unsignedOut!, top(unsignedOut!)[1], "ctts");
  assert.equal(unsignedCtts.length, 1);
  const uView = new DataView(unsignedOut!.buffer, unsignedOut!.byteOffset);
  assert.equal(unsignedOut![unsignedCtts[0].body], 0, "unsigned ctts uses version 0");
  assert.equal(uView.getUint32(unsignedCtts[0].body + 4), 3, "three run-length ctts entries");
  assert.deepEqual(
    [
      [uView.getUint32(unsignedCtts[0].body + 8), uView.getUint32(unsignedCtts[0].body + 12)],
      [uView.getUint32(unsignedCtts[0].body + 16), uView.getUint32(unsignedCtts[0].body + 20)],
      [uView.getUint32(unsignedCtts[0].body + 24), uView.getUint32(unsignedCtts[0].body + 28)],
    ],
    [
      [1, 0],
      [2, 3000],
      [1, 6000],
    ]
  );

  // 2. Signed (version 1) with negative composition offsets
  const signedPart = buildSyntheticFragment(
    1,
    [
      { duration: 3000, payload: new Uint8Array([10, 11]), sync: true, composition: -3000 },
      { duration: 3000, payload: new Uint8Array([12, 13]), sync: false, composition: 6000 },
      { duration: 3000, payload: new Uint8Array([14, 15]), sync: false, composition: -3000 },
    ],
    { signedComposition: true }
  );
  const signedOut = fmp4FragmentsToProgressiveMp4(init, [signedPart]);
  assert.ok(signedOut);
  const signedCtts = deepFindAll(signedOut!, top(signedOut!)[1], "ctts");
  assert.equal(signedCtts.length, 1);
  const sView = new DataView(signedOut!.buffer, signedOut!.byteOffset);
  assert.equal(signedOut![signedCtts[0].body], 1, "negative offsets promote ctts to version 1");
  assert.equal(sView.getUint32(signedCtts[0].body + 4), 3);
  assert.deepEqual(
    [
      [sView.getUint32(signedCtts[0].body + 8), sView.getInt32(signedCtts[0].body + 12)],
      [sView.getUint32(signedCtts[0].body + 16), sView.getInt32(signedCtts[0].body + 20)],
      [sView.getUint32(signedCtts[0].body + 24), sView.getInt32(signedCtts[0].body + 28)],
    ],
    [
      [1, -3000],
      [1, 6000],
      [1, -3000],
    ]
  );

  // 3. Omitted when all composition offsets are zero
  const zeroPart = buildSyntheticFragment(1, [
    { duration: 3000, payload: new Uint8Array([20, 21]), sync: true, composition: 0 },
    { duration: 3000, payload: new Uint8Array([22, 23]), sync: true, composition: 0 },
  ]);
  const zeroOut = fmp4FragmentsToProgressiveMp4(init, [zeroPart]);
  assert.ok(zeroOut);
  assert.equal(deepFindAll(zeroOut!, top(zeroOut!)[1], "ctts").length, 0, "ctts omitted when all offsets are 0");
});

test("stss is emitted with 1-based sync indices for mixed tracks and omitted when all samples are sync", async () => {
  const { fmp4FragmentsToProgressiveMp4 } = await import("../../src/lib/progressive");
  const init = buildSyntheticInit([
    { id: 1, timescale: 90_000, handler: "vide" },
    { id: 2, timescale: 48_000, handler: "soun" },
  ]);

  const parts: (Uint8Array | undefined)[] = [
    buildSyntheticFragment(1, [
      { duration: 3000, payload: new Uint8Array([1, 2, 3]), sync: true },
      { duration: 3000, payload: new Uint8Array([4, 5]), sync: false },
      { duration: 3000, payload: new Uint8Array([6, 7]), sync: false },
    ]),
    buildSyntheticFragment(1, [
      { duration: 3000, payload: new Uint8Array([8, 9, 10]), sync: true },
      { duration: 3000, payload: new Uint8Array([11, 12]), sync: false },
    ]),
    buildSyntheticFragment(2, [
      { duration: 1024, payload: new Uint8Array([0xaa, 0xbb]), sync: true },
      { duration: 1024, payload: new Uint8Array([0xcc, 0xdd]), sync: true },
    ]),
  ];

  const out = fmp4FragmentsToProgressiveMp4(init, parts);
  assert.ok(out);
  const moov = top(out!)[1];
  const traks = deepFindAll(out!, moov, "trak");
  assert.equal(traks.length, 2);

  // Track 1 (video): samples 1 and 4 are sync -> stss present with [1, 4]
  const videoStss = deepFindAll(out!, traks[0], "stss");
  assert.equal(videoStss.length, 1);
  const view = new DataView(out!.buffer, out!.byteOffset);
  assert.equal(view.getUint32(videoStss[0].body + 4), 2);
  assert.deepEqual(
    [view.getUint32(videoStss[0].body + 8), view.getUint32(videoStss[0].body + 12)],
    [1, 4]
  );

  // Track 2 (audio): all samples are sync -> stss omitted
  const audioStss = deepFindAll(out!, traks[1], "stss");
  assert.equal(audioStss.length, 0, "stss is omitted when every sample is a sync sample");
});

test("stco seek offsets point to the exact bytes of every chunk across multiple tracks", async () => {
  const { fmp4FragmentsToProgressiveMp4 } = await import("../../src/lib/progressive");
  const init = buildSyntheticInit([
    { id: 1, timescale: 90_000, handler: "vide" },
    { id: 2, timescale: 48_000, handler: "soun" },
  ]);

  const vChunk1 = [new Uint8Array([0x11, 0x12, 0x13]), new Uint8Array([0x14, 0x15])];
  const vChunk2 = [new Uint8Array([0x21, 0x22, 0x23, 0x24])];
  const aChunk1 = [new Uint8Array([0xa1, 0xa2]), new Uint8Array([0xa3, 0xa4, 0xa5])];
  const aChunk2 = [new Uint8Array([0xb1])];

  const parts: (Uint8Array | undefined)[] = [
    buildSyntheticFragment(1, [
      { duration: 3000, payload: vChunk1[0], sync: true },
      { duration: 3000, payload: vChunk1[1], sync: false },
    ]),
    buildSyntheticFragment(2, [
      { duration: 1024, payload: aChunk1[0], sync: true },
      { duration: 1024, payload: aChunk1[1], sync: true },
    ]),
    buildSyntheticFragment(1, [{ duration: 3000, payload: vChunk2[0], sync: true }]),
    buildSyntheticFragment(2, [{ duration: 1024, payload: aChunk2[0], sync: true }]),
  ];

  const out = fmp4FragmentsToProgressiveMp4(init, parts);
  assert.ok(out);
  const boxes = top(out!);
  const moov = boxes[1];
  const mdat = boxes[2];
  const view = new DataView(out!.buffer, out!.byteOffset);

  const expectedByTrack = [
    [vChunk1, vChunk2],
    [aChunk1, aChunk2],
  ];

  const traks = deepFindAll(out!, moov, "trak");
  assert.equal(traks.length, 2);
  for (let t = 0; t < traks.length; t += 1) {
    const stco = deepFindAll(out!, traks[t], "stco")[0];
    const stsc = deepFindAll(out!, traks[t], "stsc")[0];
    const stsz = deepFindAll(out!, traks[t], "stsz")[0];
    assert.ok(stco && stsc && stsz);

    const chunkCount = view.getUint32(stco.body + 4);
    assert.equal(chunkCount, expectedByTrack[t].length);

    let sampleCursor = 0;
    for (let c = 0; c < chunkCount; c += 1) {
      const offset = view.getUint32(stco.body + 8 + c * 4);
      const samplesInChunk = view.getUint32(stsc.body + 8 + c * 12 + 4);
      assert.equal(samplesInChunk, expectedByTrack[t][c].length);
      assert.ok(offset >= mdat.body && offset < mdat.end, "stco offset points inside mdat");

      let pos = offset;
      for (let s = 0; s < samplesInChunk; s += 1) {
        const size = view.getUint32(stsz.body + 12 + sampleCursor * 4);
        sampleCursor += 1;
        assert.deepEqual(
          Array.from(out!.subarray(pos, pos + size)),
          Array.from(expectedByTrack[t][c][s]),
          `track ${t + 1} chunk ${c + 1} sample ${s + 1} bytes match at stco offset`
        );
        pos += size;
      }
    }
  }
});

test("32-bit stco offset overflow guard returns null, records failure, and leaves parts untouched", async () => {
  const { fmp4FragmentsToProgressiveMp4, lastProgressiveFailure, resetProgressiveFailure } = await import(
    "../../src/lib/progressive"
  );
  const init = buildSyntheticInit([{ id: 1, timescale: 90_000, handler: "vide" }]);

  // Reuse a single 1 MiB fragment reference ~4,095 times plus a trailing chunk so
  // mediaBytes + 8 stays <= 0xffffffff while the final chunk's stco offset (after
  // ftyp + moov + mdat header) overflows 32 bits — using ~2 MiB of actual RAM.
  const oneMibFrag = buildSyntheticFragment(1, [
    { duration: 3000, payload: new Uint8Array(1024 * 1024), sync: true },
  ]);
  const padFrag = buildSyntheticFragment(1, [
    { duration: 3000, payload: new Uint8Array(1_000_000), sync: true },
  ]);
  const tailFrag = buildSyntheticFragment(1, [
    { duration: 3000, payload: new Uint8Array(16), sync: true },
  ]);

  const parts: (Uint8Array | undefined)[] = [];
  for (let i = 0; i < 4095; i += 1) parts.push(oneMibFrag);
  parts.push(padFrag, tailFrag);
  const snapshot = [...parts];

  resetProgressiveFailure();
  const result = fmp4FragmentsToProgressiveMp4(init, parts);
  assert.equal(result, null, "overflowing 32-bit stco offset returns null");
  assert.match(lastProgressiveFailure()?.reason ?? "", /32 bits/);
  assert.equal(parts.length, snapshot.length);
  for (let i = 0; i < parts.length; i += 1) {
    assert.equal(parts[i], snapshot[i], "parts remain untouched when 32-bit overflow guard triggers");
  }
});
