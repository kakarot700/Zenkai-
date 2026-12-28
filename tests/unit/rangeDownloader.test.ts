import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createMemorySink } from "../../src/lib/diskSink.js";
import { createBitmap, markBit } from "../../src/lib/downloadCheckpoint.js";
import {
  computeRangeWorkerCount,
  downloadProgressiveRange,
} from "../../src/lib/rangeDownloader.js";

function makeDeterministicPayload(size: number): Uint8Array {
  const buf = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) {
    buf[i] = (i * 31 + 17) & 0xff;
  }
  return buf;
}

function makeRangeFetch(payload: Uint8Array, options?: {
  fail403OnUrl?: string;
  fail500OnUrl?: string;
  onRequest?: (url: string, range: string | null) => void;
}): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const range =
      init?.headers && !Array.isArray(init.headers) && !(init.headers instanceof Headers)
        ? (init.headers as Record<string, string>).range ?? null
        : null;
    options?.onRequest?.(url, range);

    if (method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: {
          "content-length": String(payload.byteLength),
          "accept-ranges": "bytes",
          "content-type": "video/mp4",
        },
      });
    }

    if (options?.fail403OnUrl && url === options.fail403OnUrl) {
      return new Response("Expired token", { status: 403 });
    }
    if (options?.fail500OnUrl && url === options.fail500OnUrl) {
      return new Response("Provider down", { status: 500 });
    }

    if (range) {
      const m = /^bytes=(\d+)-(\d+)$/i.exec(range);
      if (m) {
        const start = Number(m[1]);
        const end = Math.min(payload.byteLength - 1, Number(m[2]));
        const slice = payload.subarray(start, end + 1);
        return new Response(slice as unknown as BodyInit, {
          status: 206,
          headers: {
            "content-range": `bytes ${start}-${end}/${payload.byteLength}`,
            "content-length": String(slice.byteLength),
            "accept-ranges": "bytes",
          },
        });
      }
    }

    return new Response(payload as unknown as BodyInit, {
      status: 200,
      headers: { "content-length": String(payload.byteLength) },
    });
  }) as typeof fetch;
}

describe("rangeDownloader multi-connection parallel Range chunking", () => {
  it("scales worker count between 4-8 on desktop and 2-4 on mobile/low-RAM", () => {
    assert.equal(computeRangeWorkerCount({ cores: 8, memoryGb: 16, isMobile: false }), 8);
    assert.equal(computeRangeWorkerCount({ cores: 4, memoryGb: 8, isMobile: false }), 4);
    assert.equal(computeRangeWorkerCount({ cores: 8, memoryGb: 4, isMobile: true }), 4);
    assert.equal(computeRangeWorkerCount({ cores: 4, memoryGb: 2, isMobile: true }), 2);
  });

  it("downloads a progressive MP4 in parallel Range chunks and writes exact byte offsets", async () => {
    const payload = makeDeterministicPayload(512 * 1024); // 512 KB
    const sink = createMemorySink("episode.mp4");
    const rangesSeen: string[] = [];

    const result = await downloadProgressiveRange({
      url: "https://cdn.example/episode.mp4",
      sink,
      workers: 4,
      chunkSize: 64 * 1024,
      fetchImpl: makeRangeFetch(payload, {
        onRequest: (_url, range) => {
          if (range) rangesSeen.push(range);
        },
      }),
    });

    assert.equal(result.parallel, true);
    assert.equal(result.workersUsed, 4);
    assert.equal(result.chunks, 8);
    assert.equal(result.bytes, payload.byteLength);
    assert.equal(rangesSeen.length, 8);

    const written = new Uint8Array(await result.disk.blob!.arrayBuffer());
    assert.deepEqual(written, payload);
  });

  it("resumes from a checkpoint bitmap without re-fetching completed byte ranges", async () => {
    const payload = makeDeterministicPayload(256 * 1024); // 4 chunks of 64 KB
    const sink = createMemorySink("resume.mp4");
    // Pre-populate chunks 0 and 1 in the sink as if already written before reload
    await sink.writeAt(0, payload.subarray(0, 128 * 1024));

    const bitmap = createBitmap(4);
    markBit(bitmap, 0);
    markBit(bitmap, 1);

    const rangesSeen: string[] = [];
    const result = await downloadProgressiveRange({
      url: "https://cdn.example/resume.mp4",
      sink,
      workers: 2,
      chunkSize: 64 * 1024,
      checkpoint: {
        id: "cp-1",
        title: "Show",
        ep: 1,
        lang: "sub",
        ids: { malId: 1, aniListId: null },
        quality: 1080,
        mediaUrl: "https://cdn.example/resume.mp4",
        playlistUrl: "https://cdn.example/resume.mp4",
        providerId: "p1",
        mode: "progressive",
        totalUnits: 4,
        completedBitmap: bitmap,
        contiguousWritten: 2,
        bytesWritten: 128 * 1024,
        elapsedSeconds: 0,
        totalBytes: payload.byteLength,
        chunkSize: 64 * 1024,
        updatedAt: Date.now(),
      },
      fetchImpl: makeRangeFetch(payload, {
        onRequest: (_url, range) => {
          if (range) rangesSeen.push(range);
        },
      }),
    });

    assert.equal(rangesSeen.length, 2, "only the 2 uncompleted ranges should be fetched");
    assert.ok(rangesSeen.includes("bytes=131072-196607"));
    assert.ok(rangesSeen.includes("bytes=196608-262143"));
    const written = new Uint8Array(await result.disk.blob!.arrayBuffer());
    assert.deepEqual(written, payload);
  });

  it("recovers via Level 2 token refresh on 403 and Level 3 provider failover on 500", async () => {
    const payload = makeDeterministicPayload(256 * 1024);
    const sink = createMemorySink("failover.mp4");
    let refreshCalls = 0;
    let failoverCalls = 0;

    const result = await downloadProgressiveRange({
      url: "https://cdn-a.example/expired.mp4",
      sink,
      workers: 4,
      chunkSize: 64 * 1024,
      fetchImpl: makeRangeFetch(payload, {
        fail403OnUrl: "https://cdn-a.example/expired.mp4",
        fail500OnUrl: "https://cdn-a.example/refreshed-but-dead.mp4",
      }),
      onTokenRefresh: async () => {
        refreshCalls += 1;
        return "https://cdn-a.example/refreshed-but-dead.mp4";
      },
      onProviderFailover: async () => {
        failoverCalls += 1;
        return "https://cdn-b.example/healthy-backup.mp4";
      },
    });

    assert.equal(refreshCalls, 1, "single-flight Level 2 token refresh should fire once");
    assert.equal(failoverCalls, 1, "single-flight Level 3 provider failover should fire once");
    assert.equal(result.tokenRefreshes, 1);
    assert.equal(result.providerFailovers, 1);
    const written = new Uint8Array(await result.disk.blob!.arrayBuffer());
    assert.deepEqual(written, payload);
  });
});
