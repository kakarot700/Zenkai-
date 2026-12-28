import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createFsaSink,
  createMemorySink,
  createOpfsSink,
  createOpfsSyncSink,
  createSwStreamSink,
  detectBestSinkTier,
  supportsFileSystemAccess,
  supportsOpfs,
  supportsSwDownloadStream,
  type FileSystemDirectoryHandleLike,
  type FileSystemFileHandleLike,
} from "../../src/lib/diskSink.js";

function createMockOpfsDir(withSyncAccess: boolean) {
  const files = new Map<string, Uint8Array>();
  const removed: string[] = [];

  const getBytes = (name: string) => files.get(name) ?? new Uint8Array(0);
  const writeBytes = (name: string, offset: number, data: Uint8Array) => {
    const prev = getBytes(name);
    const end = offset + data.byteLength;
    const next = new Uint8Array(Math.max(prev.byteLength, end));
    next.set(prev, 0);
    next.set(data, offset);
    files.set(name, next);
  };

  const dir: FileSystemDirectoryHandleLike = {
    async getFileHandle(name, opts) {
      if (!files.has(name)) {
        if (opts?.create) files.set(name, new Uint8Array(0));
        else throw new Error("NotFoundError");
      }
      const handle: FileSystemFileHandleLike = {
        name,
        async createWritable(wOpts) {
          if (!wOpts?.keepExistingData) files.set(name, new Uint8Array(0));
          return {
            async write(chunk) {
              if (chunk instanceof Uint8Array) {
                writeBytes(name, getBytes(name).byteLength, chunk);
              } else if (chunk instanceof ArrayBuffer) {
                writeBytes(name, getBytes(name).byteLength, new Uint8Array(chunk));
              } else {
                writeBytes(name, chunk.position, chunk.data);
              }
            },
            async close() {
              /* no-op */
            },
            async abort() {
              /* no-op */
            },
          };
        },
        ...(withSyncAccess
          ? {
              async createSyncAccessHandle() {
                return {
                  write(buffer: ArrayBufferView, wOpts?: { at?: number }) {
                    const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
                    writeBytes(name, wOpts?.at ?? 0, bytes);
                    return bytes.byteLength;
                  },
                  read(buffer: ArrayBufferView, rOpts?: { at?: number }) {
                    const src = getBytes(name);
                    const at = rOpts?.at ?? 0;
                    const dst = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
                    const slice = src.subarray(at, at + dst.byteLength);
                    dst.set(slice, 0);
                    return slice.byteLength;
                  },
                  truncate(size: number) {
                    const prev = getBytes(name);
                    const next = new Uint8Array(size);
                    next.set(prev.subarray(0, Math.min(prev.byteLength, size)), 0);
                    files.set(name, next);
                  },
                  getSize() {
                    return getBytes(name).byteLength;
                  },
                  flush() {
                    /* no-op */
                  },
                  close() {
                    /* no-op */
                  },
                };
              },
            }
          : {}),
        async getFile() {
          const data = getBytes(name);
          return new File([data as unknown as BlobPart], name, { type: "video/mp4" });
        },
      };
      return handle;
    },
    async removeEntry(name) {
      files.delete(name);
      removed.push(name);
    },
  };

  return { dir, files, removed };
}

describe("diskSink 3-tier progressive enhancement", () => {
  it("feature-detects Tier 1 (FSA), Tier 2 (OPFS), Tier 3 (SW), and Chrome 64 fallback", () => {
    assert.equal(supportsFileSystemAccess({ showSaveFilePicker: () => Promise.resolve() }), true);
    assert.equal(supportsFileSystemAccess({}), false);

    assert.equal(supportsOpfs({ storage: { getDirectory: () => Promise.resolve() } }), true);
    assert.equal(supportsOpfs({ storage: {} }), false);

    assert.equal(
      supportsSwDownloadStream({ serviceWorker: { controller: {} } }),
      typeof ReadableStream !== "undefined" && typeof MessageChannel !== "undefined"
    );
    assert.equal(supportsSwDownloadStream({}), false);

    assert.equal(
      detectBestSinkTier({
        allowFsa: true,
        win: { showSaveFilePicker: () => Promise.resolve() },
        nav: {},
      }),
      "fsa"
    );
    assert.equal(
      detectBestSinkTier({
        allowFsa: false,
        win: { showSaveFilePicker: () => Promise.resolve() },
        nav: { storage: { getDirectory: () => Promise.resolve() } },
      }),
      "opfs"
    );
    assert.equal(
      detectBestSinkTier({
        win: {},
        nav: { serviceWorker: { controller: {} } },
      }),
      "sw-stream"
    );
    // Chrome 64 WebView (no FSA, no OPFS, no SW controller)
    assert.equal(detectBestSinkTier({ win: {}, nav: {} }), "memory");
  });

  it("Tier 1 FSA sink supports sequential write, random-access writeAt patching, and finalize", async () => {
    const writes: Array<{ position: number; data: Uint8Array }> = [];
    let closed = false;
    const handle: FileSystemFileHandleLike = {
      name: "ep1.mp4",
      async createWritable() {
        return {
          async write(arg) {
            if (!(arg instanceof Uint8Array) && !(arg instanceof ArrayBuffer)) {
              writes.push({ position: arg.position, data: arg.data.slice() });
            }
          },
          async close() {
            closed = true;
          },
        };
      },
      async getFile() {
        return new File([], "ep1.mp4");
      },
    };

    const sink = await createFsaSink(handle, "ep1.mp4");
    assert.equal(sink.tier, "fsa");
    assert.equal(sink.supportsRandomAccess, true);

    await sink.write(new Uint8Array([1, 2, 3, 4]));
    await sink.write(new Uint8Array([5, 6]));
    await sink.writeAt(0, new Uint8Array([9, 8]));
    const res = await sink.finalize();

    assert.equal(closed, true);
    assert.equal(res.savedToDisk, true);
    assert.equal(res.bytes, 6);
    assert.equal(writes.length, 3);
    assert.deepEqual([...writes[2].data], [9, 8]);
    assert.equal(writes[2].position, 0);
  });

  it("Tier 2 OPFS SyncAccessHandle sink writes directly, reads back, and cleans up temp file", async () => {
    const mock = createMockOpfsDir(true);
    const sink = await createOpfsSyncSink({
      filename: "episode.mp4",
      opfsKey: "test-opfs-sync.tmp",
      dir: mock.dir,
    });
    assert.equal(sink.tier, "opfs");
    assert.equal(sink.opfsKey, "test-opfs-sync.tmp");

    await sink.write(new Uint8Array([10, 20, 30, 40]));
    await sink.writeAt(1, new Uint8Array([99, 98]));
    const readBack = await sink.readAt!(0, 4);
    assert.deepEqual([...readBack!], [10, 99, 98, 40]);

    const res = await sink.finalize();
    assert.equal(res.tier, "opfs");
    assert.equal(res.savedToDisk, false);
    assert.ok(res.blob);
    assert.deepEqual([...new Uint8Array(await res.blob.arrayBuffer())], [10, 99, 98, 40]);

    await res.cleanup();
    assert.deepEqual(mock.removed, ["test-opfs-sync.tmp"]);
    assert.equal(mock.files.size, 0);
  });

  it("Tier 2 OPFS createWritable fallback works when SyncAccessHandle is absent", async () => {
    const mock = createMockOpfsDir(false);
    const sink = await createOpfsSink({
      filename: "episode.mp4",
      opfsKey: "test-opfs-writable.tmp",
      dir: mock.dir,
    });
    await sink.write(new Uint8Array([1, 2, 3]));
    await sink.writeAt(1, new Uint8Array([7]));
    const res = await sink.finalize();
    assert.equal(res.bytes, 3);
    assert.deepEqual([...new Uint8Array(await res.blob!.arrayBuffer())], [1, 7, 3]);
    await res.cleanup();
    assert.deepEqual(mock.removed, ["test-opfs-writable.tmp"]);
  });

  it("Tier 3 Service Worker ReadableStream sink completes handshake, streams chunks with ack, and closes", async () => {
    const received: number[] = [];
    let ended = false;
    let navigatedUrl = "";

    const mockSwController = {
      postMessage(msg: { type?: string; id?: string }, transfer?: Transferable[]) {
        if (msg.type === "SW_DOWNLOAD_REGISTER" && transfer && transfer[0]) {
          const swPort = transfer[0] as MessagePort;
          swPort.onmessage = (ev: MessageEvent<{ type?: string; data?: ArrayBuffer }>) => {
            if (ev.data?.type === "chunk" && ev.data.data) {
              received.push(...new Uint8Array(ev.data.data));
              swPort.postMessage({ type: "ack" });
            } else if (ev.data?.type === "end") {
              ended = true;
              swPort.close();
            }
          };
          swPort.postMessage({ type: "SW_DOWNLOAD_READY", id: msg.id });
        }
      },
    };

    const sink = await createSwStreamSink({
      filename: "ep3.mp4",
      controller: mockSwController,
      triggerNavigation: (url) => {
        navigatedUrl = url;
      },
    });
    assert.equal(sink.tier, "sw-stream");
    assert.equal(sink.supportsRandomAccess, false);
    assert.match(navigatedUrl, /^\/sw-download\//);

    await sink.write(new Uint8Array([11, 22, 33]));
    await sink.write(new Uint8Array([44, 55]));
    const res = await sink.finalize();

    assert.equal(res.savedToDisk, true);
    assert.equal(res.bytes, 5);
    assert.deepEqual(received, [11, 22, 33, 44, 55]);
    // Give MessagePort final 'end' event a tick to settle
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(ended, true);
  });

  it("Memory fallback sink handles random-access patching cleanly", async () => {
    const sink = createMemorySink("fallback.mp4");
    await sink.write(new Uint8Array([0, 0, 0, 0]));
    await sink.write(new Uint8Array([5, 6]));
    await sink.writeAt(0, new Uint8Array([1, 2, 3, 4]));
    const res = await sink.finalize();
    assert.equal(res.tier, "memory");
    assert.equal(res.bytes, 6);
    assert.deepEqual([...new Uint8Array(await res.blob!.arrayBuffer())], [1, 2, 3, 4, 5, 6]);
  });
});
