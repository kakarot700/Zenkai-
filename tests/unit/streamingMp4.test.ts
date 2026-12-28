import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createMemorySink, type DiskSink } from "../../src/lib/diskSink.js";
import { createMp4Sink } from "../../src/lib/remuxCore.js";

const FIXTURE = resolve(import.meta.dirname, "..", "fixtures", "segment.mpegts");

const u32 = (bytes: Uint8Array, at: number): number =>
  ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;

const boxType = (bytes: Uint8Array, at: number): string =>
  String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);

function topLevelBoxes(bytes: Uint8Array): Array<{ type: string; start: number; size: number }> {
  const out: Array<{ type: string; start: number; size: number }> = [];
  let at = 0;
  while (at + 8 <= bytes.length) {
    const size = u32(bytes, at);
    const type = boxType(bytes, at + 4);
    if (size < 8 || at + size > bytes.length) break;
    out.push({ type, start: at, size });
    at += size;
  }
  return out;
}

describe("StreamingMp4Builder zero-RAM remuxing", () => {
  it("streams MPEG-TS fixture directly to DiskSink as a valid indexed progressive MP4", async () => {
    const raw = readFileSync(FIXTURE);
    const tsBuf = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    const sink = createMemorySink("streamed.mp4");

    const mp4Sink = await createMp4Sink({ diskSink: sink });
    assert.ok(mp4Sink, "createMp4Sink should initialize with DiskSink");
    mp4Sink.push(tsBuf);
    assert.ok(mp4Sink.finishToDisk, "finishToDisk should be exposed");
    const result = await mp4Sink.finishToDisk!();

    assert.ok(result, "finishToDisk should produce a valid result");
    assert.ok(result.blob && result.bytes > 0);
    const out = new Uint8Array(await result.blob.arrayBuffer());
    const boxes = topLevelBoxes(out);

    assert.deepEqual(
      boxes.map((b) => b.type),
      ["ftyp", "free", "mdat", "moov"],
      "streaming progressive MP4 should lay out ftyp -> free -> mdat -> moov"
    );

    // Verify moov contains mvhd with a non-zero duration and no mvex (fully indexed!)
    const moov = boxes.find((b) => b.type === "moov")!;
    const moovBytes = out.subarray(moov.start + 8, moov.start + moov.size);
    const moovChildren = topLevelBoxes(moovBytes);
    assert.ok(moovChildren.some((b) => b.type === "mvhd"));
    assert.ok(moovChildren.some((b) => b.type === "trak"));
    assert.equal(
      moovChildren.some((b) => b.type === "mvex"),
      false,
      "indexed progressive MP4 must not contain mvex"
    );

    const mvhd = moovChildren.find((b) => b.type === "mvhd")!;
    const mvhdVersion = moovBytes[mvhd.start + 8];
    const duration = u32(moovBytes, mvhd.start + 8 + (mvhdVersion === 1 ? 24 : 16));
    assert.ok(duration > 0, `expected non-zero mvhd duration, got ${duration}`);
  });

  it("streams fMP4 directly without seeking on write-only Tier 3 sinks", async () => {
    const raw = readFileSync(FIXTURE);
    const tsBuf = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    const chunks: Uint8Array[] = [];
    let bytesWritten = 0;

    const writeOnlySink: DiskSink = {
      tier: "sw-stream",
      filename: "stream-only.mp4",
      mimeType: "video/mp4",
      supportsRandomAccess: false,
      get bytesWritten() {
        return bytesWritten;
      },
      async write(chunk) {
        chunks.push(chunk.slice());
        bytesWritten += chunk.byteLength;
      },
      async writeAt() {
        throw new Error("writeAt must not be called on a write-only sink");
      },
      async finalize() {
        return {
          tier: "sw-stream",
          filename: "stream-only.mp4",
          bytes: bytesWritten,
          savedToDisk: true,
          blob: new Blob(chunks as unknown as BlobPart[], { type: "video/mp4" }),
          cleanup: async () => undefined,
        };
      },
      async abort() {
        chunks.length = 0;
      },
    };

    const mp4Sink = await createMp4Sink({ diskSink: writeOnlySink });
    assert.ok(mp4Sink);
    mp4Sink.push(tsBuf);
    const result = await mp4Sink.finishToDisk!();
    assert.ok(result);
    assert.equal(result.savedToDisk, true);
    assert.ok(result.bytes > 0);

    const out = new Uint8Array(await result.blob!.arrayBuffer());
    const boxes = topLevelBoxes(out);
    assert.equal(boxes[0]?.type, "ftyp");
    assert.equal(boxes[1]?.type, "moov");
    assert.ok(boxes.some((b) => b.type === "moof"));
    assert.ok(boxes.some((b) => b.type === "mdat"));
  });
});
