import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  alignHlsSegmentIndex,
  buildCheckpointId,
  clearMemoryCheckpoints,
  countBits,
  createBitmap,
  deleteCheckpoint,
  hasBit,
  listCheckpoints,
  loadCheckpoint,
  markBit,
  nextUnsetBit,
  pruneStaleCheckpoints,
  saveCheckpoint,
} from "../../src/lib/downloadCheckpoint.js";
import {
  createMemorySegmentCache,
  createMemorySink,
} from "../../src/lib/diskSink.js";
import { saveEpisode } from "../../src/lib/episodeDownload.js";
import { createTransport } from "../../src/lib/transport.js";

describe("downloadCheckpoint persistence & alignment", () => {
  beforeEach(() => {
    clearMemoryCheckpoints();
  });

  it("handles bitmaps across >64 segments and alignment by elapsed seconds", () => {
    const bm = createBitmap(80);
    markBit(bm, 0);
    markBit(bm, 1);
    markBit(bm, 35);
    markBit(bm, 79);

    assert.equal(hasBit(bm, 0), true);
    assert.equal(hasBit(bm, 2), false);
    assert.equal(hasBit(bm, 35), true);
    assert.equal(hasBit(bm, 79), true);
    assert.equal(countBits(bm, 80), 4);
    assert.equal(nextUnsetBit(bm, 80, 0), 2);

    const segs = [{ duration: 6 }, { duration: 6 }, { duration: 6 }, { duration: 6 }];
    assert.equal(alignHlsSegmentIndex(segs, 12, 0), 2);
    assert.equal(alignHlsSegmentIndex(segs, 18, 0), 3);
    assert.equal(alignHlsSegmentIndex(segs, 0, 1), 1);
  });

  it("saves, loads, prunes stale checkpoints, and deletes cleanly", async () => {
    const id = buildCheckpointId({ malId: 42, ep: 7, lang: "sub", quality: 1080 });
    const now = 1_000_000;
    await saveCheckpoint({
      id,
      title: "Test Anime",
      ep: 7,
      lang: "sub",
      ids: { malId: 42, aniListId: null },
      quality: 1080,
      mediaUrl: "https://cdn.test/720.m3u8",
      playlistUrl: "https://cdn.test/master.m3u8",
      providerId: "megaplay",
      mode: "hls",
      totalUnits: 10,
      completedBitmap: [0b111],
      contiguousWritten: 3,
      bytesWritten: 3000,
      elapsedSeconds: 18,
      updatedAt: now,
    });

    const loaded = await loadCheckpoint(id, 60_000, now + 5_000);
    assert.ok(loaded);
    assert.equal(loaded.bytesWritten, 3000);
    assert.equal(loaded.elapsedSeconds, 18);

    const all = await listCheckpoints();
    assert.equal(all.length, 1);

    const pruned = await pruneStaleCheckpoints(60_000, now + 120_000);
    assert.equal(pruned, 1);
    assert.equal(await loadCheckpoint(id, 60_000, now + 120_000), null);

    await deleteCheckpoint(id);
  });

  it("saveEpisode resumes from checkpoint and recovers from Level 1/2/3 faults without restarting from 0", async () => {
    const playlistV1 = [
      "#EXTM3U",
      "#EXTINF:6,",
      "https://cdn-a.test/seg0.ts",
      "#EXTINF:6,",
      "https://cdn-a.test/seg1.ts",
      "#EXTINF:6,",
      "https://cdn-a.test/seg2.ts",
      "#EXTINF:6,",
      "https://cdn-a.test/seg3.ts",
      "#EXT-X-ENDLIST",
    ].join("\n");

    const playlistV2Refreshed = [
      "#EXTM3U",
      "#EXTINF:6,",
      "https://cdn-a.test/seg0.ts?tok=new",
      "#EXTINF:6,",
      "https://cdn-a.test/seg1.ts?tok=new",
      "#EXTINF:6,",
      "https://cdn-a.test/seg2.ts?tok=new",
      "#EXTINF:6,",
      "https://cdn-a.test/seg3.ts?tok=new",
      "#EXT-X-ENDLIST",
    ].join("\n");

    const playlistBackupProvider = [
      "#EXTM3U",
      "#EXTINF:6,",
      "https://cdn-b.test/seg0.ts",
      "#EXTINF:6,",
      "https://cdn-b.test/seg1.ts",
      "#EXTINF:6,",
      "https://cdn-b.test/seg2.ts",
      "#EXTINF:6,",
      "https://cdn-b.test/seg3.ts",
      "#EXT-X-ENDLIST",
    ].join("\n");

    const requestedUrls: string[] = [];
    const transport = createTransport({
      fetchImpl: (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const decoded = decodeURIComponent(url);
        requestedUrls.push(url);

        if (decoded.includes("cdn-a.test/media.m3u8")) {
          return new Response(playlistV1, { status: 200 });
        }
        // seg1: Level 1 transport failover (direct CORS TypeError -> /api/media relay succeeds!)
        if (url === "https://cdn-a.test/seg1.ts") {
          throw new TypeError("Failed to fetch (CORS)");
        }
        if (url.includes("/api/media?u=") && decoded.includes("cdn-a.test/seg1.ts")) {
          return new Response(new Uint8Array([1, 1, 1, 1]), { status: 200 });
        }
        // seg2: Level 2 token refresh (HTTP 403 on both direct and relay -> refreshed token succeeds!)
        if (decoded.includes("cdn-a.test/seg2.ts") && !decoded.includes("tok=new")) {
          return new Response("Expired", { status: 403 });
        }
        if (decoded.includes("cdn-a.test/seg2.ts?tok=new")) {
          return new Response(new Uint8Array([2, 2, 2, 2]), { status: 200 });
        }
        // seg3: Level 3 provider death (HTTP 500 on cdn-a -> backup cdn-b succeeds!)
        if (decoded.includes("cdn-a.test/seg3.ts")) {
          return new Response("Dead provider", { status: 500 });
        }
        if (decoded.includes("cdn-b.test/seg3.ts")) {
          return new Response(new Uint8Array([3, 3, 3, 3]), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      }) as typeof fetch,
    });

    // Checkpoint says segment 0 is already completed and cached on disk — it must NEVER be re-fetched!
    const bm = createBitmap(4);
    markBit(bm, 0);
    const segCache = createMemorySegmentCache("cp-hls");
    await segCache.put(0, new Uint8Array([0, 0, 0, 0]).buffer);

    let tokenRefreshCalls = 0;
    let failoverCalls = 0;
    let dispatchMs = -1;

    const result = await saveEpisode({
      embedUrl: "",
      basename: "Resilient - E01",
      mediaUrl: "https://cdn-a.test/media.m3u8",
      fetchImpl: transport.fetch,
      concurrency: 1,
      fastTs: true,
      hedgeStragglers: false,
      segmentCache: segCache,
      checkpoint: {
        id: "cp-hls",
        title: "Resilient",
        ep: 1,
        lang: "sub",
        ids: { malId: 1, aniListId: null },
        quality: 720,
        mediaUrl: "https://cdn-a.test/media.m3u8",
        playlistUrl: "https://cdn-a.test/media.m3u8",
        providerId: "cdn-a",
        mode: "hls",
        totalUnits: 4,
        completedBitmap: bm,
        contiguousWritten: 1,
        bytesWritten: 4,
        elapsedSeconds: 6,
        opfsKey: "cp-hls",
        updatedAt: Date.now(),
      },
      onFirstSegmentDispatch: (ms) => {
        dispatchMs = ms;
      },
      onTokenRefresh: async () => {
        tokenRefreshCalls += 1;
        return { playlistUrl: "https://cdn-a.test/media.m3u8", playlist: playlistV2Refreshed };
      },
      onProviderFailover: async () => {
        failoverCalls += 1;
        return {
          playlistUrl: "https://cdn-b.test/media.m3u8",
          playlist: playlistBackupProvider,
          providerId: "cdn-b",
        };
      },
    });

    assert.equal(requestedUrls.some((u) => u.includes("seg0.ts")), false, "checkpointed seg0 must not be re-fetched");
    const outputBytes = [...new Uint8Array(await result.files[0].blob.arrayBuffer())];
    assert.deepEqual(
      outputBytes,
      [0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3],
      "resumed output must include cached seg0 plus all newly fetched segments in order"
    );
    assert.equal(tokenRefreshCalls, 1, "Level 2 token refresh should run once");
    assert.equal(failoverCalls, 1, "Level 3 provider failover should run once");
    assert.equal(result.tokenRefreshes, 1);
    assert.equal(result.providerFailovers, 1);
    assert.ok(dispatchMs >= 0 && dispatchMs < 200, `expected <200ms dispatch, got ${dispatchMs}ms`);
  });

  it("resumed HLS MP4 download replays cached segments into remuxer without re-fetching and emits complete MP4", async () => {
    const rawTs = readFileSync(new URL("../fixtures/segment.mpegts", import.meta.url));
    const tsBuf = rawTs.buffer.slice(rawTs.byteOffset, rawTs.byteOffset + rawTs.byteLength) as ArrayBuffer;

    const playlist = [
      "#EXTM3U",
      "#EXTINF:6,",
      "https://resume-mp4.test/seg0.ts",
      "#EXTINF:6,",
      "https://resume-mp4.test/seg1.ts",
      "#EXT-X-ENDLIST",
    ].join("\n");

    const fetchedUrls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      fetchedUrls.push(url);
      if (url.endsWith("media.m3u8")) return new Response(playlist, { status: 200 });
      return new Response(tsBuf.slice(0), { status: 200 });
    }) as typeof fetch;

    // Baseline: full 2-segment download without checkpoint
    const fullResult = await saveEpisode({
      embedUrl: "",
      basename: "Full - E01",
      mediaUrl: "https://resume-mp4.test/media.m3u8",
      fetchImpl,
      diskSink: createMemorySink("Full - E01.mp4"),
      concurrency: 1,
    });
    assert.equal(fullResult.container, "mp4");
    const fullSize = fullResult.files[0].blob.size;
    assert.ok(fullSize > 1000);

    // Resumed download: seg0 is pre-cached on disk, only seg1 should be fetched over the network
    fetchedUrls.length = 0;
    const segCache = createMemorySegmentCache("cp-resume-mp4");
    await segCache.put(0, tsBuf);
    const bm = createBitmap(2);
    markBit(bm, 0);

    const resumedResult = await saveEpisode({
      embedUrl: "",
      basename: "Resumed - E01",
      mediaUrl: "https://resume-mp4.test/media.m3u8",
      fetchImpl,
      diskSink: createMemorySink("Resumed - E01.mp4"),
      concurrency: 1,
      segmentCache: segCache,
      checkpoint: {
        id: "cp-resume-mp4",
        title: "Resumed",
        ep: 1,
        lang: "sub",
        ids: { malId: 9, aniListId: null },
        quality: 720,
        mediaUrl: "https://resume-mp4.test/media.m3u8",
        playlistUrl: "https://resume-mp4.test/media.m3u8",
        providerId: "resume-mp4",
        mode: "hls",
        totalUnits: 2,
        completedBitmap: bm,
        contiguousWritten: 1,
        bytesWritten: tsBuf.byteLength,
        elapsedSeconds: 6,
        opfsKey: "cp-resume-mp4",
        updatedAt: Date.now(),
      },
    });

    assert.equal(fetchedUrls.some((u) => u.endsWith("seg0.ts")), false, "cached seg0 must not be re-fetched");
    assert.equal(fetchedUrls.some((u) => u.endsWith("seg1.ts")), true, "uncached seg1 must be fetched");
    assert.equal(resumedResult.container, "mp4");
    const resumedBytes = new Uint8Array(await resumedResult.files[0].blob.arrayBuffer());
    assert.equal(String.fromCharCode(...resumedBytes.subarray(4, 8)), "ftyp");
    assert.ok(Buffer.from(resumedBytes).includes(Buffer.from("moov", "ascii")));
    assert.equal(
      resumedBytes.byteLength,
      fullSize,
      "resumed MP4 must match full 2-segment MP4 size (no dropped checkpointed segments)"
    );
    assert.equal(await segCache.sizeOf(0), 0, "segment cache is cleaned up after successful completion");
  });

  it("falls back cleanly to fetching checkpointed HLS segments when disk cache is missing/evicted", async () => {
    const playlist = [
      "#EXTM3U",
      "#EXTINF:6,",
      "https://evicted.test/seg0.ts",
      "#EXTINF:6,",
      "https://evicted.test/seg1.ts",
      "#EXT-X-ENDLIST",
    ].join("\n");

    const fetchedUrls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      fetchedUrls.push(url);
      if (url.endsWith("media.m3u8")) return new Response(playlist, { status: 200 });
      if (url.endsWith("seg0.ts")) return new Response(new Uint8Array([10, 20, 30]), { status: 200 });
      return new Response(new Uint8Array([40, 50, 60]), { status: 200 });
    }) as typeof fetch;

    const bm = createBitmap(2);
    markBit(bm, 0);

    // Empty segment cache simulates OPFS eviction after reload
    const evictedCache = createMemorySegmentCache("cp-evicted");
    const result = await saveEpisode({
      embedUrl: "",
      basename: "Evicted - E01",
      mediaUrl: "https://evicted.test/media.m3u8",
      fetchImpl,
      fastTs: true,
      concurrency: 1,
      segmentCache: evictedCache,
      checkpoint: {
        id: "cp-evicted",
        title: "Evicted",
        ep: 1,
        lang: "sub",
        ids: { malId: 10, aniListId: null },
        quality: 720,
        mediaUrl: "https://evicted.test/media.m3u8",
        playlistUrl: "https://evicted.test/media.m3u8",
        providerId: "evicted",
        mode: "hls",
        totalUnits: 2,
        completedBitmap: bm,
        contiguousWritten: 1,
        bytesWritten: 3,
        elapsedSeconds: 6,
        opfsKey: "cp-evicted",
        updatedAt: Date.now(),
      },
    });

    assert.equal(fetchedUrls.some((u) => u.endsWith("seg0.ts")), true, "evicted seg0 must be fetched");
    assert.equal(fetchedUrls.some((u) => u.endsWith("seg1.ts")), true, "seg1 must be fetched");
    const out = [...new Uint8Array(await result.files[0].blob.arrayBuffer())];
    assert.deepEqual(out, [10, 20, 30, 40, 50, 60], "complete file emitted despite evicted cache");
  });

  it("progressive MP4 checkpoint emits mode/totalBytes/chunkSize and resets bitmap when sink has no prior data", async () => {
    const payload = new Uint8Array(2 * 1024 * 1024 + 1234);
    for (let i = 0; i < payload.length; i += 1) payload[i] = i & 0xff;

    const checkpoints: Array<{
      mode: "hls" | "progressive";
      totalBytes?: number;
      chunkSize?: number;
    }> = [];
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: {
            "content-length": String(payload.byteLength),
            "accept-ranges": "bytes",
          },
        });
      }
      const range = new Headers(init?.headers).get("range") ?? "";
      const match = /bytes=(\d+)-(\d+)/.exec(range);
      const start = match ? Number(match[1]) : 0;
      const end = match ? Math.min(Number(match[2]), payload.byteLength - 1) : payload.byteLength - 1;
      const slice = payload.slice(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "accept-ranges": "bytes",
          "content-range": `bytes ${start}-${end}/${payload.byteLength}`,
          "content-length": String(slice.byteLength),
        },
      });
    }) as typeof fetch;

    // Pass a stale checkpoint claiming chunk 0 is done, on a brand-new empty sink (simulating evicted OPFS).
    const staleBm = createBitmap(3);
    markBit(staleBm, 0);
    const result = await saveEpisode({
      embedUrl: "",
      basename: "Prog - E01",
      mediaUrl: "https://prog.test/episode.mp4",
      fetchImpl,
      diskSink: createMemorySink("Prog - E01.mp4"),
      checkpoint: {
        id: "cp-prog",
        title: "Prog",
        ep: 1,
        lang: "sub",
        ids: { malId: 11, aniListId: null },
        quality: 1080,
        mediaUrl: "https://prog.test/episode.mp4",
        playlistUrl: null,
        providerId: "prog",
        mode: "progressive",
        totalUnits: 3,
        completedBitmap: staleBm,
        contiguousWritten: 1,
        bytesWritten: 1024 * 1024,
        elapsedSeconds: 0,
        totalBytes: payload.byteLength,
        chunkSize: 1024 * 1024,
        opfsKey: "missing-opfs.tmp",
        updatedAt: Date.now(),
      },
      onCheckpoint: (cp) => {
        checkpoints.push({
          mode: cp.mode,
          totalBytes: cp.totalBytes,
          chunkSize: cp.chunkSize,
        });
      },
    });

    const out = new Uint8Array(await result.files[0].blob.arrayBuffer());
    assert.equal(out.byteLength, payload.byteLength);
    assert.equal(out[0], payload[0], "byte 0 must not be zero-filled hole");
    assert.equal(out[100], payload[100], "chunk 0 bytes must be fetched when sink was empty");
    assert.equal(out[out.byteLength - 1], payload[payload.byteLength - 1]);
    assert.ok(checkpoints.length > 0, "progressive checkpoint callback fired");
    assert.equal(checkpoints[0].mode, "progressive");
    assert.equal(checkpoints[0].totalBytes, payload.byteLength);
    assert.ok((checkpoints[0].chunkSize ?? 0) > 0);
  });
});
