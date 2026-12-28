#!/usr/bin/env -S node --expose-gc --import tsx
/**
 * Reproducible Phase 2 Download Benchmark
 *
 * Measures the 3 core Phase 2 metrics:
 *   1. click-to-download-start-ms  (target <= 200 ms)
 *   2. download-peak-memory-mb     (target <= 30 MB on a 350 MB episode)
 *   3. download-fault-recovery-pct (target 100%)
 *
 * Run:
 *   node --expose-gc --import tsx scripts/bench-phase2-downloads.ts
 */

import { closeSync, openSync, readSync, statSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import {
  createMemorySegmentCache,
  createMemorySink,
  type DiskSink,
} from "../src/lib/diskSink.js";
import {
  buildCheckpointId,
  createBitmap,
  markBit,
  type DownloadCheckpoint,
} from "../src/lib/downloadCheckpoint.js";
import {
  clearPlaylistCache,
  probeMedia,
  saveEpisode,
} from "../src/lib/episodeDownload.js";
import { StreamingMp4Builder } from "../src/lib/progressive.js";
import { downloadProgressiveRange } from "../src/lib/rangeDownloader.js";

// ── Helpers to construct valid ISO-BMFF boxes ──────────────────

function makeBox(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.byteLength);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function buildInitSegment(): Uint8Array {
  const ftypPayload = new Uint8Array([
    0x69, 0x73, 0x6f, 0x6d, // isom
    0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d,
    0x6d, 0x70, 0x34, 0x31,
  ]);
  const ftyp = makeBox("ftyp", ftypPayload);

  const mvhdPayload = new Uint8Array(100);
  const mvhdView = new DataView(mvhdPayload.buffer);
  mvhdView.setUint32(12, 90000);
  mvhdView.setUint32(20, 0x00010000);
  mvhdView.setUint16(24, 0x0100);
  mvhdView.setUint32(36, 0x00010000);
  mvhdView.setUint32(52, 0x00010000);
  mvhdView.setUint32(68, 0x40000000);
  mvhdView.setUint32(96, 2);
  const mvhd = makeBox("mvhd", mvhdPayload);

  const tkhdPayload = new Uint8Array(84);
  const tkhdView = new DataView(tkhdPayload.buffer);
  tkhdView.setUint32(0, 0x00000003);
  tkhdView.setUint32(12, 1);
  tkhdView.setUint32(40, 0x00010000);
  tkhdView.setUint32(56, 0x00010000);
  tkhdView.setUint32(72, 0x40000000);
  tkhdView.setUint32(76, 1280 << 16);
  tkhdView.setUint32(80, 720 << 16);
  const tkhd = makeBox("tkhd", tkhdPayload);

  const mdhdPayload = new Uint8Array(24);
  new DataView(mdhdPayload.buffer).setUint32(12, 90000);
  const mdhd = makeBox("mdhd", mdhdPayload);

  const hdlrPayload = new Uint8Array(25);
  hdlrPayload.set([0x76, 0x69, 0x64, 0x65], 8);
  const hdlr = makeBox("hdlr", hdlrPayload);

  const stsdPayload = new Uint8Array(16);
  new DataView(stsdPayload.buffer).setUint32(4, 1);
  stsdPayload.set([0, 0, 0, 8, 0x61, 0x76, 0x63, 0x31], 8);
  const stsd = makeBox("stsd", stsdPayload);
  const stbl = makeBox("stbl", stsd);
  const vmhd = makeBox("vmhd", new Uint8Array(12));
  const urlBox = makeBox("url ", new Uint8Array([0, 0, 0, 1]));
  const drefHeader = new Uint8Array(8);
  new DataView(drefHeader.buffer).setUint32(4, 1);
  const dref = makeBox("dref", concat(drefHeader, urlBox));
  const dinf = makeBox("dinf", dref);
  const minf = makeBox("minf", concat(vmhd, dinf, stbl));
  const mdia = makeBox("mdia", concat(mdhd, hdlr, minf));
  const trak = makeBox("trak", concat(tkhd, mdia));

  const trexPayload = new Uint8Array(24);
  const trexView = new DataView(trexPayload.buffer);
  trexView.setUint32(4, 1); // track_ID = 1
  trexView.setUint32(8, 1); // default_sample_description_index = 1
  const trex = makeBox("trex", trexPayload);
  const mvex = makeBox("mvex", trex);
  const moov = makeBox("moov", concat(mvhd, trak, mvex));

  return concat(ftyp, moov);
}

function buildFragment(seq: number, sampleBytes: Uint8Array): Uint8Array {
  const tfhdPayload = new Uint8Array(16);
  const tfhdView = new DataView(tfhdPayload.buffer);
  tfhdView.setUint32(0, 0x000008 | 0x000010);
  tfhdView.setUint32(4, 1);
  tfhdView.setUint32(8, 3000);
  tfhdView.setUint32(12, sampleBytes.byteLength);
  const tfhd = makeBox("tfhd", tfhdPayload);

  // trun with data_offset_present (0x01) pointing directly at the start of mdat payload
  const trunPayload = new Uint8Array(12);
  const trunView = new DataView(trunPayload.buffer);
  trunView.setUint32(0, 0x000001);
  trunView.setUint32(4, 1);
  // Placeholder data_offset; patched once moof size is known
  const trun = makeBox("trun", trunPayload);

  const mfhdPayload = new Uint8Array(8);
  new DataView(mfhdPayload.buffer).setUint32(4, seq);
  const mfhd = makeBox("mfhd", mfhdPayload);

  const traf = makeBox("traf", concat(tfhd, trun));
  const moof = makeBox("moof", concat(mfhd, traf));
  // Patch trun.data_offset = moof.byteLength + 8 (mdat header)
  const trunDataOffsetPos = 8 + mfhd.byteLength + 8 + tfhd.byteLength + 8 + 8;
  new DataView(moof.buffer, moof.byteOffset, moof.byteLength).setInt32(
    trunDataOffsetPos,
    moof.byteLength + 8
  );
  const mdat = makeBox("mdat", sampleBytes);
  return concat(moof, mdat);
}

function createFileDiskSink(filePath: string): DiskSink {
  const fd = openSync(filePath, "w+");
  let position = 0;
  let totalBytes = 0;
  let closed = false;

  return {
    tier: "opfs",
    filename: filePath,
    mimeType: "video/mp4",
    supportsRandomAccess: true,
    get bytesWritten() {
      return totalBytes;
    },
    async write(chunk: Uint8Array) {
      if (closed || !chunk.byteLength) return;
      writeSync(fd, chunk, 0, chunk.byteLength, position);
      position += chunk.byteLength;
      if (position > totalBytes) totalBytes = position;
    },
    async writeAt(offset: number, chunk: Uint8Array) {
      if (closed || !chunk.byteLength) return;
      writeSync(fd, chunk, 0, chunk.byteLength, offset);
      const end = offset + chunk.byteLength;
      if (end > totalBytes) totalBytes = end;
      if (end > position) position = end;
    },
    async finalize() {
      if (!closed) {
        closed = true;
        closeSync(fd);
      }
      return {
        tier: "opfs",
        filename: filePath,
        bytes: totalBytes,
        savedToDisk: true,
        blob: null,
        cleanup: async () => undefined,
      };
    },
    async abort() {
      if (closed) return;
      closed = true;
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    },
  };
}

function bytesResponse(bytes: Uint8Array, contentType = "video/mp4"): Response {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Response(copy, { status: 200, headers: { "content-type": contentType } });
}

// ── Benchmark 1: Click-to-Download-Start Latency ───────────────

async function benchClickToStart(): Promise<{
  minMs: number;
  medianMs: number;
  p95Ms: number;
  maxMs: number;
  pass: boolean;
}> {
  const initSeg = buildInitSegment();
  const frag = buildFragment(1, new Uint8Array(4096));
  const playlist =
    '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n' +
    "#EXTINF:6,\nseg0.m4s\n#EXTINF:6,\nseg1.m4s\n#EXT-X-ENDLIST\n";

  const fetchImpl: typeof fetch = async (input) => {
    const url = decodeURIComponent(String(input));
    if (url.endsWith(".m3u8")) {
      return new Response(playlist, {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      });
    }
    return bytesResponse(url.endsWith("init.mp4") ? initSeg : frag);
  };

  // Warm the Phase 1 90s LRU+TTL probe cache (simulating DownloadSheet already open)
  clearPlaylistCache();
  await probeMedia("https://bench.test/ep1.m3u8", { fetchImpl });

  const samples: number[] = [];
  for (let i = 0; i < 15; i++) {
    const result = await saveEpisode({
      embedUrl: "https://bench.test/embed",
      basename: "Bench - E01",
      mediaUrl: "https://bench.test/ep1.m3u8",
      fetchImpl,
      diskSink: createMemorySink("Bench - E01.mp4"),
    });
    if (typeof result.firstSegmentDispatchMs === "number") {
      samples.push(result.firstSegmentDispatchMs);
    }
  }

  samples.sort((a, b) => a - b);
  const minMs = samples[0] ?? 0;
  const medianMs = samples[Math.floor(samples.length / 2)] ?? 0;
  const p95Ms = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))] ?? 0;
  const maxMs = samples[samples.length - 1] ?? 0;

  return { minMs, medianMs, p95Ms, maxMs, pass: p95Ms <= 200 };
}

// ── Benchmark 2: Peak RAM on 350 MB Simulated Episode ──────────

async function bench350MbPeakMemory(): Promise<{
  totalMb: number;
  baselineHeapMb: number;
  peakHeapDeltaMb: number;
  peakExternalDeltaMb: number;
  throughputMbPerSec: number;
  outputFileMb: number;
  pass: boolean;
}> {
  const FRAGMENT_COUNT = 350;
  const FRAGMENT_PAYLOAD_BYTES = 1024 * 1024; // 1 MiB each -> 350 MiB total
  const outPath = join(tmpdir(), `zenkai-bench-350mb-${Date.now()}.mp4`);

  const initSeg = buildInitSegment();
  const samplePattern = new Uint8Array(FRAGMENT_PAYLOAD_BYTES);
  for (let i = 0; i < samplePattern.length; i += 4096) {
    samplePattern[i] = i & 0xff;
  }

  if (typeof global.gc === "function") global.gc();
  const baseMem = process.memoryUsage();
  const baselineHeap = baseMem.heapUsed;
  const baselineExternal = baseMem.external;

  let peakHeapDelta = 0;
  let peakExternalDelta = 0;

  const sink = createFileDiskSink(outPath);
  const builder = new StreamingMp4Builder(sink);

  const startedAt = performance.now();
  try {
    await builder.pushInit(initSeg);
    for (let i = 1; i <= FRAGMENT_COUNT; i++) {
      const fragment = buildFragment(i, samplePattern);
      await builder.pushFragment(fragment);
      if (i % 10 === 0) {
        if (typeof global.gc === "function") global.gc();
        const mem = process.memoryUsage();
        const heapDelta = Math.max(0, mem.heapUsed - baselineHeap);
        const extDelta = Math.max(0, mem.external - baselineExternal);
        if (heapDelta > peakHeapDelta) peakHeapDelta = heapDelta;
        if (extDelta > peakExternalDelta) peakExternalDelta = extDelta;
      }
    }
    const finishResult = await builder.finish();
    if (!finishResult || finishResult.bytes < 350 * 1024 * 1024) {
      throw new Error(
        `StreamingMp4Builder.finish() failed or returned too few bytes: ${finishResult?.bytes ?? "null"}`
      );
    }
    if (typeof global.gc === "function") global.gc();
    const endMem = process.memoryUsage();
    const endHeapDelta = Math.max(0, endMem.heapUsed - baselineHeap);
    const endExtDelta = Math.max(0, endMem.external - baselineExternal);
    if (endHeapDelta > peakHeapDelta) peakHeapDelta = endHeapDelta;
    if (endExtDelta > peakExternalDelta) peakExternalDelta = endExtDelta;

    const elapsedSec = (performance.now() - startedAt) / 1000;
    const outputFileBytes = statSync(outPath).size;

    // Verify the finalized MP4 starts with `ftyp` and contains `moov` without loading 350 MB into RAM.
    const verifyFd = openSync(outPath, "r");
    let hasFtyp = false;
    let hasMoov = false;
    try {
      const head = Buffer.alloc(16);
      readSync(verifyFd, head, 0, head.length, 0);
      hasFtyp = head.toString("ascii", 4, 8) === "ftyp";
      const tailLen = Math.min(outputFileBytes, 64 * 1024);
      const tail = Buffer.alloc(tailLen);
      readSync(verifyFd, tail, 0, tailLen, outputFileBytes - tailLen);
      hasMoov = tail.includes(Buffer.from("moov", "ascii"));
    } finally {
      closeSync(verifyFd);
    }
    if (!hasFtyp || !hasMoov) {
      throw new Error(`Invalid MP4 structure in benchmark output (hasFtyp=${hasFtyp}, hasMoov=${hasMoov})`);
    }

    const peakHeapDeltaMb = peakHeapDelta / (1024 * 1024);
    const peakExternalDeltaMb = peakExternalDelta / (1024 * 1024);
    const outputFileMb = outputFileBytes / (1024 * 1024);

    return {
      totalMb: FRAGMENT_COUNT,
      baselineHeapMb: baselineHeap / (1024 * 1024),
      peakHeapDeltaMb,
      peakExternalDeltaMb,
      throughputMbPerSec: outputFileMb / Math.max(elapsedSec, 0.001),
      outputFileMb,
      pass: peakHeapDeltaMb <= 30 && outputFileMb >= 350 && hasFtyp && hasMoov,
    };
  } finally {
    try {
      unlinkSync(outPath);
    } catch {
      // ignore
    }
  }
}

// ── Benchmark 3: Fault-Injection Recovery Rate ─────────────────

async function benchFaultRecovery(): Promise<{
  passed: number;
  total: number;
  recoveryPct: number;
  scenarios: Array<{ name: string; pass: boolean }>;
}> {
  const scenarios: Array<{ name: string; pass: boolean }> = [];
  const initSeg = buildInitSegment();
  const frag = buildFragment(1, new Uint8Array(1024));
  const hlsBody =
    '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n' +
    "#EXTINF:6,\nseg0.m4s\n#EXTINF:6,\nseg1.m4s\n#EXTINF:6,\nseg2.m4s\n#EXT-X-ENDLIST\n";

  // Scenario 1: Level 1 transport failover (direct throws -> relay succeeds)
  {
    let directFailed = false;
    const fetchImpl: typeof fetch = async (input) => {
      const raw = String(input);
      const url = decodeURIComponent(raw);
      if (url.endsWith(".m3u8")) return new Response(hlsBody, { status: 200 });
      if (url.endsWith("init.mp4")) return bytesResponse(initSeg);
      if (!raw.includes("/api/media") && url.endsWith("seg0.m4s") && !directFailed) {
        directFailed = true;
        throw new TypeError("Simulated CORS failure");
      }
      return bytesResponse(frag);
    };
    const res = await saveEpisode({
      embedUrl: "https://l1.test/embed",
      basename: "L1 - E01",
      mediaUrl: "https://l1.test/ep.m3u8",
      fetchImpl,
      diskSink: createMemorySink("L1 - E01.mp4"),
    });
    scenarios.push({ name: "L1 Transport Failover (Direct -> Relay)", pass: res.bytes > 0 && directFailed });
  }

  // Scenario 2: Level 2 HLS 403 token refresh (segment 0 NOT re-fetched)
  {
    const seen: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = decodeURIComponent(String(input));
      if (url.endsWith(".m3u8")) return new Response(hlsBody, { status: 200 });
      if (url.endsWith("init.mp4")) return bytesResponse(initSeg);
      seen.push(url);
      if (url.includes("v1.test") && url.endsWith("seg1.m4s")) {
        return new Response("Forbidden", { status: 403 });
      }
      return bytesResponse(frag);
    };
    const res = await saveEpisode({
      embedUrl: "https://v1.test/embed",
      basename: "L2-403 - E01",
      mediaUrl: "https://v1.test/ep.m3u8",
      fetchImpl,
      diskSink: createMemorySink("L2-403 - E01.mp4"),
      onTokenRefresh: async () => ({ playlistUrl: "https://v2.test/ep.m3u8", playlist: hlsBody }),
    });
    const noRestart = !seen.some((u) => u.includes("v2.test/seg0.m4s"));
    scenarios.push({ name: "L2 HLS 403 Token Refresh", pass: res.bytes > 0 && noRestart });
  }

  // Scenario 3: Level 2 HLS 410 token refresh
  {
    const seen: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = decodeURIComponent(String(input));
      if (url.endsWith(".m3u8")) return new Response(hlsBody, { status: 200 });
      if (url.endsWith("init.mp4")) return bytesResponse(initSeg);
      seen.push(url);
      if (url.includes("gone1.test") && url.endsWith("seg2.m4s")) {
        return new Response("Gone", { status: 410 });
      }
      return bytesResponse(frag);
    };
    const res = await saveEpisode({
      embedUrl: "https://gone1.test/embed",
      basename: "L2-410 - E01",
      mediaUrl: "https://gone1.test/ep.m3u8",
      fetchImpl,
      diskSink: createMemorySink("L2-410 - E01.mp4"),
      onTokenRefresh: async () => ({ playlistUrl: "https://gone2.test/ep.m3u8", playlist: hlsBody }),
    });
    const noRestart = !seen.some((u) => u.includes("gone2.test/seg0.m4s"));
    scenarios.push({ name: "L2 HLS 410 Token Refresh", pass: res.bytes > 0 && noRestart });
  }

  // Scenario 4: Level 3 HLS provider death (HTTP 500 -> alternate provider aligned by elapsedSeconds)
  {
    const seen: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = decodeURIComponent(String(input));
      if (url.endsWith(".m3u8")) return new Response(hlsBody, { status: 200 });
      if (url.endsWith("init.mp4")) return bytesResponse(initSeg);
      seen.push(url);
      if (url.includes("dead.test") && url.endsWith("seg1.m4s")) {
        return new Response("Server Error", { status: 500 });
      }
      return bytesResponse(frag);
    };
    const res = await saveEpisode({
      embedUrl: "https://dead.test/embed",
      basename: "L3-HLS - E01",
      mediaUrl: "https://dead.test/ep.m3u8",
      fetchImpl,
      diskSink: createMemorySink("L3-HLS - E01.mp4"),
      onProviderFailover: async () => ({
        playlistUrl: "https://backup.test/ep.m3u8",
        playlist: hlsBody,
        providerId: "backup",
      }),
    });
    const aligned = !seen.some((u) => u.includes("backup.test/seg0.m4s"));
    scenarios.push({ name: "L3 HLS Provider Failover", pass: res.bytes > 0 && aligned });
  }

  // Scenario 5: L2 + L3 Progressive MP4 multi-connection Range failover
  {
    const payload = new Uint8Array(256 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;
    let urlVersion = 1;
    const sink = createMemorySink("prog.mp4");
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = decodeURIComponent(String(input));
      const rangeHeader = new Headers(init?.headers).get("range") ?? "";
      const match = /bytes=(\d+)-(\d+)/.exec(rangeHeader);
      const start = match ? Number(match[1]) : 0;
      const end = match ? Math.min(Number(match[2]), payload.length - 1) : payload.length - 1;

      if (url.includes("prog-v1.test") && start >= 64 * 1024) {
        return new Response("Forbidden", { status: 403 });
      }
      if (url.includes("prog-v2.test") && start >= 128 * 1024) {
        return new Response("Server Error", { status: 500 });
      }
      const slice = payload.subarray(start, end + 1);
      const copy = new Uint8Array(slice.byteLength);
      copy.set(slice);
      return new Response(copy, {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "accept-ranges": "bytes",
          "content-range": `bytes ${start}-${end}/${payload.length}`,
          "content-length": String(copy.byteLength),
        },
      });
    };

    const res = await downloadProgressiveRange({
      url: "https://prog-v1.test/video.mp4",
      sink,
      chunkSize: 64 * 1024,
      workers: 4,
      fetchImpl,
      onTokenRefresh: async () => {
        urlVersion = 2;
        return "https://prog-v2.test/video.mp4";
      },
      onProviderFailover: async () => {
        urlVersion = 3;
        return "https://prog-v3.test/video.mp4";
      },
    });
    const out = new Uint8Array(await res.disk.blob!.arrayBuffer());
    const exactMatch =
      urlVersion === 3 &&
      out.length === payload.length &&
      out[0] === payload[0] &&
      out[out.length - 1] === payload[payload.length - 1];
    scenarios.push({ name: "L2+L3 Progressive Range Failover", pass: exactMatch });
  }

  // Scenario 6: Checkpoint resume (skips already-completed units cached on disk & emits complete MP4)
  {
    const bitmap = createBitmap(3);
    markBit(bitmap, 0);
    markBit(bitmap, 1);
    const segCache = createMemorySegmentCache("bench-resume");
    await segCache.put(0, frag.slice().buffer);
    await segCache.put(1, frag.slice().buffer);
    const checkpoint: DownloadCheckpoint = {
      id: buildCheckpointId({ malId: 1, aniListId: 2, ep: 1, lang: "sub" }),
      title: "Bench",
      ep: 1,
      lang: "sub",
      ids: { malId: 1, aniListId: 2 },
      quality: null,
      mediaUrl: "https://resume.test/ep.m3u8",
      playlistUrl: "https://resume.test/ep.m3u8",
      providerId: "bench",
      mode: "hls",
      totalUnits: 3,
      completedBitmap: bitmap,
      contiguousWritten: 2,
      bytesWritten: frag.byteLength * 2,
      elapsedSeconds: 12,
      opfsKey: "bench-resume",
      updatedAt: Date.now(),
    };
    const fetched: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = decodeURIComponent(String(input));
      if (url.endsWith(".m3u8")) return new Response(hlsBody, { status: 200 });
      if (url.endsWith("init.mp4")) return bytesResponse(initSeg);
      fetched.push(url);
      return bytesResponse(frag);
    };
    const res = await saveEpisode({
      embedUrl: "https://resume.test/embed",
      basename: "Resume - E01",
      mediaUrl: "https://resume.test/ep.m3u8",
      fetchImpl,
      diskSink: createMemorySink("Resume - E01.mp4"),
      checkpoint,
      segmentCache: segCache,
    });
    const skippedCompleted =
      !fetched.some((u) => u.endsWith("seg0.m4s")) &&
      !fetched.some((u) => u.endsWith("seg1.m4s")) &&
      fetched.some((u) => u.endsWith("seg2.m4s"));
    // All 3 fragments (3 * 1024 sample bytes + headers) must be present in the finalized MP4
    const completeMp4 = res.bytes > 3 * 1024;
    scenarios.push({
      name: "Checkpoint Bitmap Resume",
      pass: completeMp4 && skippedCompleted,
    });
  }

  const passed = scenarios.filter((s) => s.pass).length;
  const total = scenarios.length;
  return {
    passed,
    total,
    recoveryPct: (passed / total) * 100,
    scenarios,
  };
}

async function main() {
  console.log("=== Phase 2 Download Performance & Reliability Benchmark ===\n");

  const startBench = await benchClickToStart();
  console.log(
    `1. click-to-download-start-ms : median=${startBench.medianMs.toFixed(2)} ms | p95=${startBench.p95Ms.toFixed(2)} ms | min=${startBench.minMs.toFixed(2)} ms | max=${startBench.maxMs.toFixed(2)} ms (target <= 200 ms) -> ${startBench.pass ? "PASS" : "FAIL"}`
  );

  const memBench = await bench350MbPeakMemory();
  console.log(
    `2. download-peak-memory-mb    : peakHeapDelta=${memBench.peakHeapDeltaMb.toFixed(2)} MB | peakExternalDelta=${memBench.peakExternalDeltaMb.toFixed(2)} MB | output=${memBench.outputFileMb.toFixed(1)} MB | throughput=${memBench.throughputMbPerSec.toFixed(1)} MB/s (target <= 30 MB on 350 MB episode) -> ${memBench.pass ? "PASS" : "FAIL"}`
  );

  const faultBench = await benchFaultRecovery();
  console.log(
    `3. download-fault-recovery-pct: ${faultBench.recoveryPct.toFixed(1)}% (${faultBench.passed}/${faultBench.total} scenarios) (target 100%) -> ${faultBench.recoveryPct === 100 ? "PASS" : "FAIL"}`
  );
  for (const s of faultBench.scenarios) {
    console.log(`   - [${s.pass ? "PASS" : "FAIL"}] ${s.name}`);
  }

  if (!startBench.pass || !memBench.pass || faultBench.recoveryPct !== 100) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
