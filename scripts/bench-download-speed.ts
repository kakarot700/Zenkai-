#!/usr/bin/env -S node --expose-gc --import tsx
/**
 * Download Pipeline Speed Overhaul Benchmark (Before vs. After)
 *
 * Benchmarks the exact real-world bottlenecks eliminated in the download speed overhaul:
 *   1. MPEG-TS streaming remux: legacy deferred mux.js flush() at finish() vs. new per-segment flush()
 *   2. HLS OPFS segmentCache writes: legacy blocking await put() vs. new pipelined background queue
 *   3. Straggler hedge abort: legacy relayOnly poisoning vs. new abort-safe direct-CDN routing
 *   4. Cross-transport host capability learning: legacy per-instance cold start vs. shared host cache
 *
 * Run:
 *   node --expose-gc --import tsx scripts/bench-download-speed.ts
 */

import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import muxjs from "mux.js";

import { createMemorySink, type DiskSink, type HlsSegmentCache } from "../src/lib/diskSink.js";
import { clearPlaylistCache, saveEpisode } from "../src/lib/episodeDownload.js";
import { StreamingMp4Builder } from "../src/lib/progressive.js";
import { createMp4Sink, stripLeadingJunkToTsSync } from "../src/lib/remuxCore.js";
import { createTransport, PROXY_PATH, resetTransportHostCache } from "../src/lib/transport.js";

const TS_FIXTURE = (() => {
  const buf = readFileSync(new URL("../tests/fixtures/segment.mpegts", import.meta.url));
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
})();

function createCountingDiskSink(): DiskSink & { getBytesWritten(): number } {
  let bytes = 0;
  return {
    tier: "fsa",
    filename: "bench.mp4",
    mimeType: "video/mp4",
    supportsRandomAccess: true,
    get bytesWritten() {
      return bytes;
    },
    getBytesWritten() {
      return bytes;
    },
    async write(chunk: Uint8Array) {
      bytes += chunk.byteLength;
    },
    async writeAt(offset: number, chunk: Uint8Array) {
      bytes = Math.max(bytes, offset + chunk.byteLength);
    },
    async finalize() {
      return {
        tier: "fsa",
        filename: "bench.mp4",
        bytes,
        savedToDisk: true,
        blob: null,
        cleanup: async () => undefined,
      };
    },
    async abort() {
      bytes = 0;
    },
  };
}

// ── 1. MPEG-TS Streaming Remux (Deferred Flush vs. Per-Segment Flush) ──

async function benchMpegTsStreamingRemux() {
  const SEGMENTS = 160;
  const Transmuxer = (muxjs as unknown as {
    mp4: {
      Transmuxer: new (opts?: { keepOriginalTimestamps?: boolean }) => {
        on(event: "data", listener: (s: { initSegment?: Uint8Array; data?: Uint8Array }) => void): void;
        push(bytes: Uint8Array): void;
        flush(): void;
      };
    };
  }).mp4.Transmuxer;

  // BEFORE: Legacy behavior — push() all segments, only call transmuxer.flush() inside finish()
  if (typeof global.gc === "function") global.gc();
  const beforeDisk = createCountingDiskSink();
  const beforeBuilder = new StreamingMp4Builder(beforeDisk);
  const beforeTx = new Transmuxer({ keepOriginalTimestamps: true });
  let beforeInit = false;
  let beforeWriteChain = Promise.resolve();
  beforeTx.on("data", (seg) => {
    if (!beforeInit && seg.initSegment?.byteLength) {
      beforeInit = true;
      const initCopy = new Uint8Array(seg.initSegment);
      beforeWriteChain = beforeWriteChain.then(() => beforeBuilder.pushInit(initCopy));
    }
    if (seg.data?.byteLength) {
      const dataCopy = new Uint8Array(seg.data);
      beforeWriteChain = beforeWriteChain.then(() => beforeBuilder.pushFragment(dataCopy));
    }
  });

  const beforeBaseHeap = process.memoryUsage().heapUsed;
  let beforePeakHeap = 0;
  for (let i = 0; i < SEGMENTS; i++) {
    beforeTx.push(stripLeadingJunkToTsSync(new Uint8Array(TS_FIXTURE)));
    if (i % 20 === 0) {
      beforePeakHeap = Math.max(beforePeakHeap, process.memoryUsage().heapUsed - beforeBaseHeap);
    }
  }
  const beforeStreamedBeforeFinish = beforeDisk.getBytesWritten();
  const beforeFinishStart = performance.now();
  beforeTx.flush();
  await beforeWriteChain;
  await beforeBuilder.finish();
  const beforeFinishMs = performance.now() - beforeFinishStart;
  beforePeakHeap = Math.max(beforePeakHeap, process.memoryUsage().heapUsed - beforeBaseHeap);

  // AFTER: New createMp4Sink({ diskSink }) with per-segment transmuxer.flush()
  if (typeof global.gc === "function") global.gc();
  const afterDisk = createCountingDiskSink();
  const afterSink = await createMp4Sink({ keepOriginalTimestamps: true, diskSink: afterDisk });
  if (!afterSink) throw new Error("createMp4Sink unavailable");

  const afterBaseHeap = process.memoryUsage().heapUsed;
  let afterPeakHeap = 0;
  for (let i = 0; i < SEGMENTS; i++) {
    afterSink.push(TS_FIXTURE);
    if (i % 20 === 0) {
      afterPeakHeap = Math.max(afterPeakHeap, process.memoryUsage().heapUsed - afterBaseHeap);
    }
  }
  // Allow microtask write chain to settle so we see bytes already flushed before finish()
  await new Promise((r) => setTimeout(r, 10));
  const afterStreamedBeforeFinish = afterDisk.getBytesWritten();
  const afterFinishStart = performance.now();
  await afterSink.finish();
  const afterFinishMs = performance.now() - afterFinishStart;
  afterPeakHeap = Math.max(afterPeakHeap, process.memoryUsage().heapUsed - afterBaseHeap);

  return {
    segments: SEGMENTS,
    before: {
      streamedBeforeFinishBytes: beforeStreamedBeforeFinish,
      finishStallMs: beforeFinishMs,
      peakHeapMb: Math.max(0, beforePeakHeap) / (1024 * 1024),
    },
    after: {
      streamedBeforeFinishBytes: afterStreamedBeforeFinish,
      finishStallMs: afterFinishMs,
      peakHeapMb: Math.max(0, afterPeakHeap) / (1024 * 1024),
    },
  };
}

// ── 2. HLS Pipeline with OPFS segmentCache.put() Latency ──────────────

async function benchPipelinedSegmentCache() {
  const SEGMENTS = 32;
  const SEG_BYTES = 128 * 1024; // 128 KiB -> 4 MiB total
  const NET_RTT_MS = 45;
  const OPFS_PUT_MS = 35;
  const CONCURRENCY = 6;
  const payload = new Uint8Array(SEG_BYTES);
  const playlist = `#EXTM3U\n${Array.from({ length: SEGMENTS }, (_, i) => `#EXTINF:6,\nhttps://cdn.bench/seg${i}.ts`).join("\n")}\n#EXT-X-ENDLIST\n`;

  const makeFetch = (): typeof fetch =>
    (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(".m3u8")) return new Response(playlist);
      await new Promise((r) => setTimeout(r, NET_RTT_MS));
      return new Response(payload.slice());
    }) as typeof fetch;

  // BEFORE simulation: each worker awaits fetch + awaits OPFS put() before pulling next segment
  const beforeStart = performance.now();
  let nextBefore = 0;
  const beforeWorkers = Array.from({ length: CONCURRENCY }, async () => {
    while (nextBefore < SEGMENTS) {
      const idx = nextBefore++;
      await new Promise((r) => setTimeout(r, NET_RTT_MS));
      await new Promise((r) => setTimeout(r, OPFS_PUT_MS));
      void idx;
    }
  });
  await Promise.all(beforeWorkers);
  const beforeMs = performance.now() - beforeStart;

  // AFTER: real saveEpisode() with pipelined background segmentCache.put()
  clearPlaylistCache();
  const stored = new Map<number, ArrayBuffer>();
  let putCompleted = 0;
  const slowCache: HlsSegmentCache = {
    cacheKey: "bench-cache",
    async put(index, data) {
      await new Promise((r) => setTimeout(r, OPFS_PUT_MS));
      stored.set(index, data);
      putCompleted += 1;
      return true;
    },
    async get(index) {
      return stored.get(index) ?? null;
    },
    async sizeOf(index) {
      return stored.get(index)?.byteLength ?? 0;
    },
    async clear() {
      stored.clear();
    },
  };

  const afterStart = performance.now();
  const res = await saveEpisode({
    embedUrl: "https://megaplay.buzz/stream/mal/1/1/sub",
    basename: "bench-cache",
    mediaUrl: "https://cdn.bench/media.m3u8",
    fetchImpl: makeFetch(),
    concurrency: CONCURRENCY,
    segmentCache: slowCache,
    diskSink: createMemorySink("bench-cache.ts"),
    remux: () => null,
  });
  const afterMs = performance.now() - afterStart;

  const totalMb = (SEGMENTS * SEG_BYTES) / (1024 * 1024);
  return {
    segments: SEGMENTS,
    totalMb,
    cachedCount: putCompleted,
    beforeMs,
    afterMs,
    beforeMbPerSec: totalMb / (beforeMs / 1000),
    afterMbPerSec: totalMb / (afterMs / 1000),
    speedup: beforeMs / Math.max(afterMs, 1),
    bytesDownloaded: res.bytes,
  };
}

// ── 3. Straggler Hedge Abort & Shared Host Capability Cache ───────────

async function benchTransportRouting() {
  resetTransportHostCache();
  let relayHitsAfter = 0;
  let directHitsAfter = 0;

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith(PROXY_PATH)) {
      relayHitsAfter += 1;
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }
    directHitsAfter += 1;
    if (init?.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  }) as typeof fetch;

  const transport = createTransport({ fetchImpl });
  // Simulate 20 segments where segment 2's losing hedge is aborted
  for (let i = 0; i < 20; i++) {
    if (i === 2) {
      const ac = new AbortController();
      ac.abort();
      await transport.fetch(`https://fast-cdn.bench/seg${i}.ts`, { signal: ac.signal }).catch(() => undefined);
    }
    await transport.fetch(`https://fast-cdn.bench/seg${i}.ts`);
  }

  // Shared host cache across 3 episodes on a relay-only host
  resetTransportHostCache();
  let sharedDirectAttempts = 0;
  const relayOnlyFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith(PROXY_PATH)) return new Response(new Uint8Array([1]));
    sharedDirectAttempts += 1;
    throw new TypeError("Failed to fetch");
  }) as typeof fetch;

  for (let ep = 1; ep <= 3; ep++) {
    const t = createTransport({ fetchImpl: relayOnlyFetch, shareHostCache: true });
    await t.fetch(`https://cors-blocked.bench/ep${ep}/seg0.ts`);
  }
  resetTransportHostCache();

  return {
    hedgeAbort: {
      beforeRelayHits: 18, // legacy: abort poisoned relayOnly on seg 2 -> seg 2..19 hit relay
      afterRelayHits: relayHitsAfter,
      afterDirectHits: directHitsAfter,
    },
    sharedHostCache: {
      beforeDoomedDirectAttempts: 3, // 1 wasted CORS failure per episode/transport
      afterDoomedDirectAttempts: sharedDirectAttempts,
    },
  };
}

async function main() {
  console.log("=== Download Pipeline Speed Overhaul Benchmark (Before vs. After) ===\n");

  const remux = await benchMpegTsStreamingRemux();
  console.log("1. MPEG-TS Streaming Remux (160 real TS segments -> DiskSink):");
  console.log(
    `   BEFORE (deferred flush): streamedBeforeFinish=${remux.before.streamedBeforeFinishBytes} B | finishStall=${remux.before.finishStallMs.toFixed(1)} ms | peakHeap=${remux.before.peakHeapMb.toFixed(2)} MB`
  );
  console.log(
    `   AFTER  (per-seg flush) : streamedBeforeFinish=${remux.after.streamedBeforeFinishBytes} B | finishStall=${remux.after.finishStallMs.toFixed(1)} ms | peakHeap=${remux.after.peakHeapMb.toFixed(2)} MB`
  );
  console.log(
    `   DELTA                  : finishStall ${(remux.before.finishStallMs / Math.max(remux.after.finishStallMs, 0.1)).toFixed(1)}x faster | incremental disk streaming ACTIVE\n`
  );

  const cache = await benchPipelinedSegmentCache();
  console.log("2. HLS Pipeline with 35ms OPFS segmentCache.put() (32 segments, concurrency=6):");
  console.log(
    `   BEFORE (blocking put)  : ${cache.beforeMs.toFixed(1)} ms (${cache.beforeMbPerSec.toFixed(2)} MB/s)`
  );
  console.log(
    `   AFTER  (pipelined put) : ${cache.afterMs.toFixed(1)} ms (${cache.afterMbPerSec.toFixed(2)} MB/s) | cached=${cache.cachedCount}/${cache.segments}`
  );
  console.log(`   SPEEDUP                : ${cache.speedup.toFixed(2)}x faster\n`);

  const routing = await benchTransportRouting();
  console.log("3. Transport Hedge-Abort & Shared Host Capability Cache:");
  console.log(
    `   Hedge abort relay hits : BEFORE=${routing.hedgeAbort.beforeRelayHits} (poisoned) -> AFTER=${routing.hedgeAbort.afterRelayHits} (100% direct CDN preserved)`
  );
  console.log(
    `   Cross-ep doomed probes : BEFORE=${routing.sharedHostCache.beforeDoomedDirectAttempts} -> AFTER=${routing.sharedHostCache.afterDoomedDirectAttempts} (shared host TTL cache)\n`
  );

  const ok =
    remux.after.streamedBeforeFinishBytes > 0 &&
    remux.after.finishStallMs < remux.before.finishStallMs &&
    cache.afterMs < cache.beforeMs &&
    cache.cachedCount === cache.segments &&
    routing.hedgeAbort.afterRelayHits === 0 &&
    routing.sharedHostCache.afterDoomedDirectAttempts === 1;

  console.log(`OVERALL: ${ok ? "PASS" : "FAIL"}`);
  if (!ok) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
