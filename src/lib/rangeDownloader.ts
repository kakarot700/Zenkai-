// ─────────────────────────────────────────────────────────────
//  Multi-Connection Parallel Range Downloader (Zero-RAM)
//
//  For direct progressive MP4 sources supporting `Accept-Ranges: bytes`,
//  splits the file into 1–2 MB byte ranges fetched across 4–8 parallel
//  workers on desktop (2–4 on mobile/low-RAM), writing each chunk at its
//  exact byte offset directly to a `DiskSink`.
//
//  Integrates:
//  - Persistent checkpoint bitmaps (skip already-downloaded ranges on resume)
//  - Level 1 transport failover (via injected `transport.fetch`)
//  - Level 2 silent token refresh on HTTP 403/410
//  - Level 3 provider failover aligned by exact byte offset
// ─────────────────────────────────────────────────────────────

import type { DiskSink, DiskSinkResult } from "./diskSink.js";
import {
  countBits,
  createBitmap,
  hasBit,
  markBit,
  type DownloadCheckpoint,
} from "./downloadCheckpoint.js";
import { readDeviceProfile, type DeviceProfile } from "./downloadSpeed.js";
import { retryDelay } from "./network.js";
import {
  extractHttpStatus,
  extractRetryAfterMs,
  HttpStatusError,
  parseRetryAfterHeaderMs,
} from "./transport.js";

export const DESKTOP_RANGE_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MB
export const MOBILE_RANGE_CHUNK_BYTES = 1 * 1024 * 1024; // 1 MB
/** 256 KiB HTTP Range (206) sub-slice size for zero-loss mid-segment resume. */
export const RANGE_RESUME_SLICE_BYTES = 256 * 1024;
const RANGE_CHUNK_ATTEMPTS = 3;

export interface RangeResumeOptions {
  /** Inclusive starting byte offset (default: 0). */
  startByte?: number;
  /** Optional inclusive ending byte offset. */
  endByte?: number;
  /** Slice size for resumed HTTP 206 Range requests (default: 256 KiB). */
  sliceBytes?: number;
  /** Maximum mid-stream resume hops before throwing (default: 8). */
  maxResumeHops?: number;
  signal?: AbortSignal;
}

function concatUint8Arrays(parts: readonly Uint8Array[], totalLength: number): Uint8Array {
  if (parts.length === 1 && parts[0].byteLength === totalLength) {
    return parts[0];
  }
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/**
 * Fetch a byte span (or full segment) with automatic 256 KiB HTTP `Range` (`206`)
 * mid-stream resume so `0 KiB` of already-downloaded bytes are lost if the
 * connection drops mid-segment.
 */
export async function fetchWithRangeResume(
  url: string,
  fetcher: typeof fetch,
  options: RangeResumeOptions = {}
): Promise<Uint8Array> {
  const startByte = Math.max(0, options.startByte ?? 0);
  const explicitEnd =
    typeof options.endByte === "number" && options.endByte >= startByte ? options.endByte : null;
  const sliceBytes = Math.max(16 * 1024, options.sliceBytes ?? RANGE_RESUME_SLICE_BYTES);
  const maxResumeHops = Math.max(1, options.maxResumeHops ?? 8);
  const signal = options.signal;

  const chunks: Uint8Array[] = [];
  let received = 0;
  let knownTotal: number | null = explicitEnd !== null ? explicitEnd - startByte + 1 : null;
  let hops = 0;

  for (;;) {
    if (signal?.aborted) {
      throw new DOMException("Download cancelled", "AbortError");
    }

    const reqStart = startByte + received;
    let reqEnd: number | null = explicitEnd;
    // After a mid-stream drop, resume in bounded 256 KiB slices so every slice commits cleanly
    if (hops > 0) {
      const sliceEnd = reqStart + sliceBytes - 1;
      reqEnd = explicitEnd !== null ? Math.min(explicitEnd, sliceEnd) : sliceEnd;
    }

    const headers: Record<string, string> = {};
    if (reqStart > 0 || reqEnd !== null) {
      headers.range = reqEnd !== null ? `bytes=${reqStart}-${reqEnd}` : `bytes=${reqStart}-`;
    }

    const res = await fetcher(url, {
      method: "GET",
      ...(Object.keys(headers).length ? { headers } : {}),
      signal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });

    if (!res.ok) {
      const retryAfterMs =
        res.status === 429 || res.status === 503
          ? parseRetryAfterHeaderMs(res.headers.get("retry-after"))
          : null;
      throw new HttpStatusError(`HTTP ${res.status}`, res.status, url, "direct", retryAfterMs);
    }

    // Reject unexpected HTTP 200 when a non-zero startByte Range slice was requested
    // on the first hop so parallel workers never silently download the entire file.
    if (res.status === 200 && startByte > 0 && received === 0) {
      await res.body?.cancel?.().catch(() => undefined);
      throw new Error("Server ignored Range request and returned HTTP 200");
    }

    // If we asked for a Range resume (>0 offset) and the server ignored Range with HTTP 200,
    // slice out only the unread tail so we never duplicate bytes.
    if (res.status === 200 && received > 0) {
      const full = new Uint8Array(await res.arrayBuffer());
      if (explicitEnd !== null) {
        const expected = explicitEnd - startByte + 1;
        if (full.byteLength >= startByte + expected) {
          return full.subarray(startByte, startByte + expected);
        }
      }
      if (full.byteLength >= startByte + received) {
        const tail = full.subarray(startByte + received);
        if (tail.byteLength > 0) {
          chunks.push(tail);
          received += tail.byteLength;
        }
        return concatUint8Arrays(chunks, received);
      }
      throw new Error("Server returned truncated payload on resume");
    }

    if (res.status === 206 && knownTotal === null) {
      const totalFromRange = parseContentRangeTotal(res.headers.get("content-range"));
      if (totalFromRange > startByte) {
        knownTotal = totalFromRange - startByte;
      }
    } else if (res.status === 200 && knownTotal === null) {
      const cl = Number(res.headers.get("content-length")) || 0;
      if (cl > 0) knownTotal = cl;
    }

    const expectedThisHop =
      reqEnd !== null
        ? reqEnd - reqStart + 1
        : knownTotal !== null
          ? Math.max(0, knownTotal - received)
          : null;

    let hopReceived = 0;
    let streamErrored: unknown = null;

    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      try {
        for (;;) {
          if (signal?.aborted) {
            await reader.cancel().catch(() => undefined);
            throw new DOMException("Download cancelled", "AbortError");
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            chunks.push(value);
            received += value.byteLength;
            hopReceived += value.byteLength;
          }
        }
      } catch (err) {
        if (signal?.aborted) throw err;
        streamErrored = err;
      }
    } else {
      const buf = new Uint8Array(await res.arrayBuffer());
      if (res.status === 200 && explicitEnd !== null && buf.byteLength >= startByte + (explicitEnd - startByte + 1)) {
        return buf.subarray(startByte, explicitEnd + 1);
      }
      if (buf.byteLength > 0) {
        chunks.push(buf);
        received += buf.byteLength;
        hopReceived += buf.byteLength;
      }
    }

    // Complete when we've collected the full known length, or stream ended cleanly without truncation
    if (knownTotal !== null && received >= knownTotal) {
      const merged = concatUint8Arrays(chunks, received);
      return merged.byteLength > knownTotal ? merged.subarray(0, knownTotal) : merged;
    }
    if (
      !streamErrored &&
      (expectedThisHop === null || hopReceived >= expectedThisHop)
    ) {
      // If we're doing 256 KB slice resume and still have more bytes to fetch, continue to next slice
      if (knownTotal !== null && received < knownTotal) {
        hops += 1;
        if (hops > maxResumeHops) {
          throw new Error("Exceeded maximum 256 KB Range resume slices");
        }
        continue;
      }
      return concatUint8Arrays(chunks, received);
    }

    // Mid-stream drop or truncated body: if we already fetched bytes, resume via 256 KB HTTP 206 Range!
    if (received > 0 && hops < maxResumeHops) {
      hops += 1;
      continue;
    }

    if (streamErrored) throw streamErrored;
    throw new Error("Server returned truncated range payload");
  }
}

/**
 * Compute optimal parallel Range worker count for this device:
 * - Desktop (>= 4 GB RAM): 4–8 workers
 * - Mobile or low-RAM (<= 2 GB): 2–4 workers
 */
export function computeRangeWorkerCount(device: DeviceProfile = readDeviceProfile()): number {
  if (device.memoryGb <= 2) return 2;
  if (device.isMobile) return Math.min(4, Math.max(2, Math.floor(device.cores / 2) || 2));
  return Math.min(8, Math.max(4, device.cores));
}

export function computeRangeChunkSize(device: DeviceProfile = readDeviceProfile()): number {
  return device.isMobile || device.memoryGb <= 2
    ? MOBILE_RANGE_CHUNK_BYTES
    : DESKTOP_RANGE_CHUNK_BYTES;
}

export interface ProgressiveRangeProgress {
  done: number;
  total: number;
  bytes: number;
  totalBytes: number;
}

export interface ProgressiveRangeOptions {
  url: string;
  sink: DiskSink;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  device?: DeviceProfile;
  /** Override worker count (primarily for tests/benchmarks) */
  workers?: number;
  /** Override chunk size in bytes (primarily for tests/benchmarks) */
  chunkSize?: number;
  /** Existing checkpoint to resume from without re-downloading completed ranges */
  checkpoint?: DownloadCheckpoint | null;
  /** Called periodically when chunks complete so caller can persist checkpoint */
  onCheckpoint?: (state: {
    completedBitmap: number[];
    totalUnits: number;
    bytesWritten: number;
    totalBytes: number;
    chunkSize: number;
  }) => void | Promise<void>;
  /** Level 2: Silent token refresh when a range request returns 403/410 */
  onTokenRefresh?: (ctx: {
    failedUrl: string;
    status: number;
    byteOffset: number;
  }) => Promise<string | null>;
  /** Level 3: Mid-download provider failover aligned by byte offset */
  onProviderFailover?: (ctx: {
    failedUrl: string;
    byteOffset: number;
    totalBytes: number;
    reason: string;
  }) => Promise<string | null>;
  onProgress?: (percent: number | null, info: ProgressiveRangeProgress) => void;
}

export interface ProgressiveRangeResult {
  disk: DiskSinkResult;
  bytes: number;
  chunks: number;
  parallel: boolean;
  workersUsed: number;
  /** Number of token refreshes performed */
  tokenRefreshes: number;
  /** Number of provider failovers performed */
  providerFailovers: number;
}

const pauseMs = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });

function parseContentRangeTotal(header: string | null): number {
  if (!header) return 0;
  const match = /\/(\d+)\s*$/i.exec(header.trim());
  return match ? Number(match[1]) : 0;
}

async function probeProgressiveUrl(
  url: string,
  fetcher: typeof fetch,
  signal?: AbortSignal
): Promise<{ totalBytes: number; acceptRanges: boolean }> {
  // Try HEAD first (cheap metadata probe)
  try {
    const head = await fetcher(url, {
      method: "HEAD",
      signal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    if (head.ok) {
      const len = Number(head.headers.get("content-length")) || 0;
      const ar = (head.headers.get("accept-ranges") ?? "").toLowerCase();
      if (len > 0 && ar.includes("bytes")) {
        return { totalBytes: len, acceptRanges: true };
      }
      if (len > 0 && ar === "none") {
        return { totalBytes: len, acceptRanges: false };
      }
    }
  } catch {
    // Some CDNs reject HEAD; fall through to 1-byte Range GET probe
  }

  // Fallback: 1-byte Range GET probe
  const probeRes = await fetcher(url, {
    method: "GET",
    headers: { range: "bytes=0-0" },
    signal,
    credentials: "omit",
    referrerPolicy: "no-referrer",
  });
  if (probeRes.status === 206) {
    const total = parseContentRangeTotal(probeRes.headers.get("content-range"));
    await probeRes.body?.cancel().catch(() => undefined);
    return { totalBytes: total, acceptRanges: total > 0 };
  }
  if (probeRes.ok) {
    const len = Number(probeRes.headers.get("content-length")) || 0;
    await probeRes.body?.cancel().catch(() => undefined);
    return { totalBytes: len, acceptRanges: false };
  }
  throw new HttpStatusError(`HTTP ${probeRes.status}`, probeRes.status, url, "direct");
}

/**
 * Download a direct progressive MP4 URL into `options.sink` using parallel
 * Range workers when `Accept-Ranges: bytes` is supported, or zero-RAM
 * sequential streaming otherwise.
 */
export async function downloadProgressiveRange(
  options: ProgressiveRangeOptions
): Promise<ProgressiveRangeResult> {
  const fetcher = options.fetchImpl ?? fetch;
  const signal = options.signal;
  const device = options.device ?? readDeviceProfile();
  const workerCount = Math.max(1, options.workers ?? computeRangeWorkerCount(device));
  const chunkSize = Math.max(64 * 1024, options.chunkSize ?? computeRangeChunkSize(device));

  let activeUrl = options.url;
  let tokenRefreshes = 0;
  let providerFailovers = 0;

  const probe = await probeProgressiveUrl(activeUrl, fetcher, signal);
  const canParallel =
    probe.acceptRanges &&
    probe.totalBytes > chunkSize &&
    options.sink.supportsRandomAccess &&
    workerCount > 1;

  if (!canParallel) {
    // Sequential zero-RAM stream directly to DiskSink
    const res = await fetcher(activeUrl, {
      signal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    if (!res.ok) {
      throw new HttpStatusError(`HTTP ${res.status}`, res.status, activeUrl, "direct");
    }
    const totalBytes = Number(res.headers.get("content-length")) || probe.totalBytes || 0;
    let received = 0;
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      for (;;) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => undefined);
          throw new DOMException("Download cancelled", "AbortError");
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength) {
          await options.sink.write(value);
          received += value.byteLength;
          const pct = totalBytes > 0 ? Math.min(100, Math.round((received / totalBytes) * 100)) : null;
          options.onProgress?.(pct, {
            done: pct === 100 ? 1 : 0,
            total: 1,
            bytes: received,
            totalBytes,
          });
        }
      }
    } else {
      const buf = new Uint8Array(await res.arrayBuffer());
      await options.sink.write(buf);
      received = buf.byteLength;
      options.onProgress?.(100, { done: 1, total: 1, bytes: received, totalBytes: received });
    }
    const disk = await options.sink.finalize();
    return {
      disk,
      bytes: received,
      chunks: 1,
      parallel: false,
      workersUsed: 1,
      tokenRefreshes,
      providerFailovers,
    };
  }

  const totalBytes = probe.totalBytes;
  const effectiveChunkSize =
    options.checkpoint &&
    options.checkpoint.mode === "progressive" &&
    options.checkpoint.totalBytes === totalBytes &&
    options.checkpoint.chunkSize
      ? options.checkpoint.chunkSize
      : chunkSize;

  const totalChunks = Math.ceil(totalBytes / effectiveChunkSize);
  const bitmap =
    options.checkpoint &&
    options.checkpoint.mode === "progressive" &&
    options.checkpoint.totalBytes === totalBytes &&
    options.checkpoint.totalUnits === totalChunks
      ? [...options.checkpoint.completedBitmap]
      : createBitmap(totalChunks);

  let doneChunks = countBits(bitmap, totalChunks);
  let bytesReceived = 0;
  for (let i = 0; i < totalChunks; i += 1) {
    if (hasBit(bitmap, i)) {
      const start = i * effectiveChunkSize;
      const end = Math.min(totalBytes - 1, start + effectiveChunkSize - 1);
      bytesReceived += end - start + 1;
    }
  }

  // Single-flight deduplication for Level 2 token refresh & Level 3 provider failover
  let inflightRefresh: Promise<string | null> | null = null;
  let inflightFailover: Promise<string | null> | null = null;
  let refreshCountForUrl = 0;

  const triggerTokenRefresh = async (status: number, byteOffset: number): Promise<boolean> => {
    if (!options.onTokenRefresh || refreshCountForUrl >= 2) return false;
    const urlBefore = activeUrl;
    if (!inflightRefresh) {
      inflightRefresh = options
        .onTokenRefresh({ failedUrl: urlBefore, status, byteOffset })
        .finally(() => {
          inflightRefresh = null;
        });
    }
    const fresh = await inflightRefresh;
    if (fresh) {
      if (activeUrl === urlBefore) {
        activeUrl = fresh;
        refreshCountForUrl += 1;
        tokenRefreshes += 1;
      }
      return true;
    }
    return false;
  };

  const triggerProviderFailover = async (byteOffset: number, reason: string): Promise<boolean> => {
    if (!options.onProviderFailover || providerFailovers >= 3) return false;
    const urlBefore = activeUrl;
    if (!inflightFailover) {
      inflightFailover = options
        .onProviderFailover({ failedUrl: urlBefore, byteOffset, totalBytes, reason })
        .finally(() => {
          inflightFailover = null;
        });
    }
    const nextUrl = await inflightFailover;
    if (nextUrl) {
      if (activeUrl === urlBefore) {
        activeUrl = nextUrl;
        refreshCountForUrl = 0;
        providerFailovers += 1;
      }
      return true;
    }
    return false;
  };

  // Queue of uncompleted chunk indices
  const pendingIndices: number[] = [];
  for (let i = 0; i < totalChunks; i += 1) {
    if (!hasBit(bitmap, i)) pendingIndices.push(i);
  }

  let cursor = 0;
  let fatalError: unknown = null;

  const fetchRangeChunk = async (chunkIndex: number): Promise<Uint8Array> => {
    const start = chunkIndex * effectiveChunkSize;
    const end = Math.min(totalBytes - 1, start + effectiveChunkSize - 1);

    for (let attempt = 1; ; attempt += 1) {
      if (signal?.aborted) throw new DOMException("Download cancelled", "AbortError");
      try {
        return await fetchWithRangeResume(activeUrl, fetcher, {
          startByte: start,
          endByte: end,
          sliceBytes: RANGE_RESUME_SLICE_BYTES,
          signal,
        });
      } catch (err) {
        if (signal?.aborted) throw err;
        const status = extractHttpStatus(err);

        // Level 2: HTTP 403 / 410 -> silent token refresh on the same provider
        if (status === 403 || status === 410) {
          const refreshed = await triggerTokenRefresh(status, start);
          if (refreshed) {
            attempt = Math.max(0, attempt - 1);
            continue;
          }
        }

        if (attempt < RANGE_CHUNK_ATTEMPTS) {
          const retryAfterMs =
            status === 429 || status === 503 ? extractRetryAfterMs(err) : null;
          await pauseMs(
            retryAfterMs !== null ? Math.max(retryDelay(attempt), retryAfterMs) : retryDelay(attempt),
            signal
          );
          continue;
        }

        // Level 3: Provider died mid-download -> failover aligned by exact byte offset
        const failedOver = await triggerProviderFailover(
          start,
          err instanceof Error ? err.message : String(err)
        );
        if (failedOver) {
          attempt = 0;
          continue;
        }

        throw err;
      }
    }
  };

  const actualWorkers = Math.min(workerCount, Math.max(1, pendingIndices.length));
  let lastCheckpointChunks = doneChunks;
  let pendingCheckpoint: Promise<void> = Promise.resolve();
  const workerLoop = async (): Promise<void> => {
    while (!fatalError) {
      if (signal?.aborted) {
        fatalError = new DOMException("Download cancelled", "AbortError");
        return;
      }
      const pos = cursor;
      if (pos >= pendingIndices.length) return;
      cursor += 1;
      const chunkIndex = pendingIndices[pos];
      const start = chunkIndex * effectiveChunkSize;

      try {
        const data = await fetchRangeChunk(chunkIndex);
        await options.sink.writeAt(start, data);
        markBit(bitmap, chunkIndex);
        doneChunks += 1;
        bytesReceived += data.byteLength;

        const pct = Math.min(100, Math.round((bytesReceived / totalBytes) * 100));
        options.onProgress?.(pct, {
          done: doneChunks,
          total: totalChunks,
          bytes: bytesReceived,
          totalBytes,
        });
        if (options.onCheckpoint && (doneChunks - lastCheckpointChunks >= 4 || doneChunks === totalChunks)) {
          lastCheckpointChunks = doneChunks;
          const snapshot = {
            completedBitmap: [...bitmap],
            totalUnits: totalChunks,
            bytesWritten: bytesReceived,
            totalBytes,
            chunkSize: effectiveChunkSize,
          };
          pendingCheckpoint = pendingCheckpoint
            .then(() => Promise.resolve(options.onCheckpoint?.(snapshot)).then(() => undefined))
            .catch(() => undefined);
        }
      } catch (err) {
        fatalError ??= err;
        return;
      }
    }
  };

  if (pendingIndices.length > 0) {
    await Promise.all(Array.from({ length: actualWorkers }, () => workerLoop()));
    await pendingCheckpoint;
  }
  if (fatalError) {
    throw fatalError;
  }

  const disk = await options.sink.finalize();
  return {
    disk,
    bytes: bytesReceived,
    chunks: totalChunks,
    parallel: true,
    workersUsed: actualWorkers,
    tokenRefreshes,
    providerFailovers,
  };
}
