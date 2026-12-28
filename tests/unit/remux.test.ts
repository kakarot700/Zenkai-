import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createFastMp4Sink } from "../../src/lib/remux";
import { createMp4Sink, stripLeadingJunkToTsSync, tsToMp4 } from "../../src/lib/remuxCore";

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
  assert.equal(sink!.hasInit(), true, "per-segment flush emits init+fragment immediately during download");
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

test("createMp4Sink.dispose() clears retained buffers and prevents further output", async () => {
  const sink = await createMp4Sink();
  assert.ok(sink);
  sink!.push(fixture());

  sink!.dispose();
  assert.equal(sink!.hasInit(), false, "dispose clears init state");
  sink!.push(fixture());
  assert.equal(sink!.hasInit(), false, "pushes after dispose are ignored");
  assert.equal(await sink!.finish(), null, "finish after dispose returns null instead of building an MP4");
});

test("createFastMp4Sink.dispose() immediately terminates the backing Web Worker", async () => {
  type Listener = (ev: { data?: unknown }) => void;
  const created: FakeWorker[] = [];

  class FakeWorker {
    terminated = 0;
    private listeners = new Map<string, Set<Listener>>();

    constructor() {
      created.push(this);
    }

    addEventListener(type: string, cb: Listener) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(cb);
    }

    removeEventListener(type: string, cb: Listener) {
      this.listeners.get(type)?.delete(cb);
    }

    postMessage(msg: { type?: string }) {
      if (msg.type === "init") {
        queueMicrotask(() => {
          for (const cb of [...(this.listeners.get("message") ?? [])]) {
            cb({ data: { type: "ready", ok: true } });
          }
        });
      } else if (msg.type === "push") {
        queueMicrotask(() => {
          for (const cb of [...(this.listeners.get("message") ?? [])]) {
            cb({ data: { type: "hasInit" } });
          }
        });
      }
    }

    terminate() {
      this.terminated += 1;
    }
  }

  const g = globalThis as unknown as { Worker?: unknown; window?: unknown };
  const prevWorker = g.Worker;
  const prevWindow = g.window;
  g.Worker = FakeWorker;
  g.window = { setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis) };

  try {
    // 1. Dispose before finish()
    const sink1 = await createFastMp4Sink();
    assert.ok(sink1);
    assert.equal(created.length, 1);
    sink1!.push(new Uint8Array([0x47, 1, 2]).buffer as ArrayBuffer);
    sink1!.dispose();
    assert.equal(created[0].terminated, 1, "dispose immediately terminates the worker");
    assert.equal(await sink1!.finish(), null, "finish after dispose resolves null");

    // 2. Dispose while finish() is still pending
    const sink2 = await createFastMp4Sink();
    assert.ok(sink2);
    assert.equal(created.length, 2);
    const pendingFinish = sink2!.finish();
    sink2!.dispose();
    assert.equal(await pendingFinish, null, "in-flight finish resolves null when disposed");
    assert.ok(created[1].terminated >= 1, "worker was terminated when disposed mid-finish");
  } finally {
    if (prevWorker === undefined) delete g.Worker;
    else g.Worker = prevWorker;
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
  }
});

test("createFastMp4Sink returns null cleanly in browsers when Worker is unavailable or fails to init", async () => {
  const g = globalThis as unknown as { Worker?: unknown; window?: unknown };
  const prevWorker = g.Worker;
  const prevWindow = g.window;
  g.window = { setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis) };

  try {
    // 1. Worker missing in a browser environment
    delete g.Worker;
    assert.equal(await createFastMp4Sink(), null, "returns null when Worker is unavailable in browser");

    // 2. Worker reports ready: ok=false
    let terminated = 0;
    class FailingWorker {
      private listeners = new Map<string, Set<(ev: { data?: unknown }) => void>>();
      addEventListener(type: string, cb: (ev: { data?: unknown }) => void) {
        let set = this.listeners.get(type);
        if (!set) {
          set = new Set();
          this.listeners.set(type, set);
        }
        set.add(cb);
      }
      removeEventListener(type: string, cb: (ev: { data?: unknown }) => void) {
        this.listeners.get(type)?.delete(cb);
      }
      postMessage(msg: { type?: string }) {
        if (msg.type === "init") {
          queueMicrotask(() => {
            for (const cb of [...(this.listeners.get("message") ?? [])]) {
              cb({ data: { type: "ready", ok: false } });
            }
          });
        }
      }
      terminate() {
        terminated += 1;
      }
    }
    g.Worker = FailingWorker;
    assert.equal(await createFastMp4Sink(), null, "returns null when worker init fails");
    assert.equal(terminated, 1, "failed worker is terminated");

    // 3. Worker constructor throws
    g.Worker = class ThrowingWorker {
      constructor() {
        throw new Error("Worker blocked");
      }
    };
    assert.equal(await createFastMp4Sink(), null, "returns null when Worker constructor throws");
  } finally {
    if (prevWorker === undefined) delete g.Worker;
    else g.Worker = prevWorker;
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
  }
});
