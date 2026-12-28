import assert from "node:assert/strict";
import test from "node:test";
import {
  downloadUrlNative,
  isNativeDownloaderAvailable,
  isValidNativeDownloadUrl,
  sanitizeDownloadFilename,
  saveBlobNative,
  uint8ToBase64,
} from "../../src/lib/androidDownloader";

test("sanitizeDownloadFilename strips path traversal and unsafe characters", () => {
  assert.equal(sanitizeDownloadFilename("../../etc/passwd"), "passwd");
  assert.equal(sanitizeDownloadFilename("Zenkai - Blue Box: E01?.mp4"), "Zenkai - Blue Box E01 .mp4".replace(" .mp4", " .mp4").replace(/\s+/g, " "));
  assert.equal(sanitizeDownloadFilename("   ...   ", "fallback.mp4"), "fallback.mp4");
  assert.equal(sanitizeDownloadFilename("folder\\sub\\Episode 1.mp4"), "Episode 1.mp4");
});

test("isValidNativeDownloadUrl accepts public HTTPS URLs and blocks http/localhost/invalid", () => {
  assert.equal(isValidNativeDownloadUrl("https://zenkai.devs.surf/api/episode?u=1"), true);
  assert.equal(isValidNativeDownloadUrl("http://zenkai.devs.surf/api/episode?u=1"), false);
  assert.equal(isValidNativeDownloadUrl("https://localhost/api/episode"), false);
  assert.equal(isValidNativeDownloadUrl("https://127.0.0.1/api/episode"), false);
  assert.equal(isValidNativeDownloadUrl("blob:https://localhost/1234"), false);
});

test("saveBlobNative streams multi-chunk blobs via ZenkaiDownloader and finalizes", async () => {
  const chunks: string[] = [];
  let finishedId = "";
  let begunMeta: { filename: string; mimeType: string } | null = null;

  const mockWin = {
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "android",
      Plugins: {
        ZenkaiDownloader: {
          beginFile: async (opts: { filename: string; mimeType: string }) => {
            begunMeta = opts;
            return { sessionId: "sess-1", filename: opts.filename };
          },
          appendChunk: async (opts: { sessionId: string; chunk: string }) => {
            assert.equal(opts.sessionId, "sess-1");
            chunks.push(opts.chunk);
            return { writtenBytes: opts.chunk.length };
          },
          finishFile: async (opts: { sessionId: string }) => {
            finishedId = opts.sessionId;
            return { saved: true, filename: "Episode 1.mp4", uri: "content://downloads/1" };
          },
          abortFile: async () => undefined,
        },
      },
    },
  };

  assert.equal(isNativeDownloaderAvailable(mockWin), true);
  const payload = new Uint8Array(150 * 1024);
  for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251;
  const blob = new Blob([payload], { type: "video/mp4" });
  const progresses: number[] = [];

  const result = await saveBlobNative(blob, "Episode 1.mp4", {
    chunkBytes: 64 * 1024,
    onProgress: (p) => progresses.push(p),
    win: mockWin,
  });

  assert.deepEqual(begunMeta, { filename: "Episode 1.mp4", mimeType: "video/mp4" });
  assert.equal(chunks.length, 3, "150 KB split into 64 + 64 + 22 KB chunks");
  assert.equal(finishedId, "sess-1");
  assert.equal(result?.saved, true);
  assert.equal(result?.uri, "content://downloads/1");
  assert.equal(progresses.at(-1), 100);

  // Verify decoded chunks reconstruct the exact original bytes
  const reconstructed = Buffer.concat(chunks.map((c) => Buffer.from(c, "base64")));
  assert.equal(reconstructed.byteLength, payload.byteLength);
  assert.equal(uint8ToBase64(reconstructed), uint8ToBase64(payload));
});

test("saveBlobNative calls abortFile when a chunk write fails", async () => {
  let aborted = "";
  const mockWin = {
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "android",
      Plugins: {
        ZenkaiDownloader: {
          beginFile: async () => ({ sessionId: "sess-err", filename: "bad.mp4" }),
          appendChunk: async () => {
            throw new Error("disk full");
          },
          finishFile: async () => ({ saved: true, filename: "bad.mp4" }),
          abortFile: async (opts: { sessionId: string }) => {
            aborted = opts.sessionId;
          },
        },
      },
    },
  };

  await assert.rejects(
    () => saveBlobNative(new Blob([new Uint8Array([1, 2, 3])]), "bad.mp4", { win: mockWin }),
    /disk full/
  );
  assert.equal(aborted, "sess-err");
});

test("downloadUrlNative validates URL and invokes native DownloadManager plugin", async () => {
  let seen: { url: string; filename?: string; mimeType?: string } | null = null;
  const mockWin = {
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "android",
      Plugins: {
        ZenkaiDownloader: {
          downloadUrl: async (opts: { url: string; filename?: string; mimeType?: string }) => {
            seen = opts;
            return { status: "queued", downloadId: 42, filename: opts.filename };
          },
        },
      },
    },
  };

  const res = await downloadUrlNative("https://zenkai.devs.surf/api/episode?u=1", {
    filename: "Ao no Hako - E01.mp4",
    mimeType: "video/mp4",
    win: mockWin,
  });
  assert.equal(res?.status, "queued");
  assert.equal(res?.downloadId, 42);
  assert.deepEqual(seen, {
    url: "https://zenkai.devs.surf/api/episode?u=1",
    filename: "Ao no Hako - E01.mp4",
    mimeType: "video/mp4",
  });

  await assert.rejects(
    () => downloadUrlNative("http://evil.example/a.mp4", { win: mockWin }),
    /Only public HTTPS/
  );
  assert.equal(await downloadUrlNative("https://zenkai.devs.surf/a.mp4", { win: null }), null);
});

test("saveBlobNative and downloadUrlNative preserve native permission rejection messages", async () => {
  const deniedMessage =
    "Storage permission is required to save files to Downloads on this Android version.";
  const mockWin = {
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "android",
      Plugins: {
        ZenkaiDownloader: {
          downloadUrl: async () => {
            throw { message: deniedMessage };
          },
          beginFile: async () => {
            throw { message: deniedMessage };
          },
          appendChunk: async () => ({ writtenBytes: 0 }),
          finishFile: async () => ({ saved: true, filename: "clip.mp4" }),
          abortFile: async () => undefined,
        },
      },
    },
  };

  await assert.rejects(
    () => downloadUrlNative("https://zenkai.devs.surf/api/episode?u=1", { win: mockWin }),
    (err: unknown) => err instanceof Error && err.message === deniedMessage
  );

  await assert.rejects(
    () => saveBlobNative(new Blob([new Uint8Array([1, 2, 3])]), "frame.png", { win: mockWin }),
    (err: unknown) => err instanceof Error && err.message === deniedMessage
  );
});
