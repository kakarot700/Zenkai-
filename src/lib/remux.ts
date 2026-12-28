// ─────────────────────────────────────────────────────────────
//  MPEG-TS → MP4, in the browser.
//
//  Joined HLS segments are transport streams: playable in VLC, awkward
//  everywhere else. mux.js restates the same elementary streams as a
//  fragmented MP4 — an init segment (`ftyp`/`moov`) followed by media
//  fragments (`moof`/`mdat`) — which phones and browsers open like any
//  other .mp4.
//
//  Phase 2 upgrades:
//  - `prewarmRemuxWorker()` lazily spawns a standby Worker and preloads
//    `mux.js` while the user opens DownloadSheet or hovers Download, so
//    clicking Download dispatches segment 0 in < 200 ms.
//  - Zero-RAM OPFS streaming inside the Worker writes remuxed samples
//    directly to disk via `FileSystemSyncAccessHandle` and hands back a
//    disk-backed `File` handle with 0 RAM copy.
// ─────────────────────────────────────────────────────────────

import {
  readOpfsFile,
  removeOpfsTempFile,
  streamBlobToDiskSink,
  supportsOpfs,
  type DiskSinkResult,
} from "./diskSink.js";
import type { Mp4Sink, RemuxOptions } from "./remuxCore.js";

export type { Mp4Sink, RemuxOptions };

export interface FastMp4SinkOptions extends RemuxOptions {
  /** Stream remuxed MP4 directly to OPFS inside the Worker (default true when supported). */
  useOpfs?: boolean;
  /** Optional OPFS temp filename for checkpoint resume. */
  opfsKey?: string;
  /** Logical output filename (e.g. "Zenkai - Show - E01 (SUB).mp4"). */
  filename?: string;
}

const PREWARM_IDLE_TTL_MS = 120_000;

interface PrewarmedWorkerEntry {
  worker: Worker;
  ready: Promise<boolean>;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

let standbyWorker: PrewarmedWorkerEntry | null = null;

/** Terminate any idle pre-warmed standby worker. */
export function disposePrewarmedRemuxWorker(): void {
  if (!standbyWorker) return;
  const entry = standbyWorker;
  standbyWorker = null;
  if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
  try {
    entry.worker.terminate();
  } catch {
    // ignore
  }
}

/**
 * Lazily spawn a standby remux Worker and pre-import `mux.js` inside it so
 * the next `createFastMp4Sink()` starts in ~1-2 ms instead of waiting for
 * Worker creation + 118 KB `mux.js` download/parse.
 */
export function prewarmRemuxWorker(): Promise<boolean> {
  if (typeof Worker === "undefined" || typeof window === "undefined") {
    return Promise.resolve(false);
  }
  if (standbyWorker) return standbyWorker.ready;

  try {
    const worker = new Worker(new URL("./remuxWorker.ts", import.meta.url), { type: "module" });
    const ready = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (standbyWorker?.worker === worker) disposePrewarmedRemuxWorker();
        resolve(false);
      }, 6_000);
      const onMsg = (ev: MessageEvent<{ type?: string; ok?: boolean }>) => {
        if (ev.data?.type === "prewarmed") {
          clearTimeout(timer);
          worker.removeEventListener("message", onMsg);
          worker.removeEventListener("error", onErr);
          const ok = ev.data.ok === true;
          if (!ok && standbyWorker?.worker === worker) disposePrewarmedRemuxWorker();
          resolve(ok);
        }
      };
      const onErr = () => {
        clearTimeout(timer);
        worker.removeEventListener("message", onMsg);
        worker.removeEventListener("error", onErr);
        if (standbyWorker?.worker === worker) disposePrewarmedRemuxWorker();
        resolve(false);
      };
      worker.addEventListener("message", onMsg);
      worker.addEventListener("error", onErr);
      worker.postMessage({ type: "prewarm" });
    });

    const idleTimer = setTimeout(() => {
      if (standbyWorker?.worker === worker) {
        disposePrewarmedRemuxWorker();
      }
    }, PREWARM_IDLE_TTL_MS);

    standbyWorker = { worker, ready, idleTimer };
    return ready;
  } catch {
    return Promise.resolve(false);
  }
}

/** Returns true if a standby remux worker is currently pre-warmed. */
export function hasPrewarmedRemuxWorker(): boolean {
  return standbyWorker !== null;
}

function claimPrewarmedWorker(): Worker | null {
  if (!standbyWorker) return null;
  const entry = standbyWorker;
  standbyWorker = null;
  if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
  return entry.worker;
}

/**
 * In Node unit tests (`typeof window === "undefined"`), load the core transmuxer
 * directly without creating a static or dynamic Rollup edge in browser builds.
 */
async function loadNodeRemuxCore(): Promise<typeof import("./remuxCore.js") | null> {
  if (typeof window !== "undefined" || typeof process === "undefined" || !process.versions?.node) {
    return null;
  }
  const coreSpecifier = "./remuxCore.js";
  return import(/* @vite-ignore */ coreSpecifier);
}

/**
 * Browser-optimized MP4 sink that runs `mux.js` + streaming progressive indexing
 * inside a dedicated Web Worker with zero-copy `ArrayBuffer` transferables and
 * OPFS direct-to-disk writes so segment downloads run at full network speed
 * while keeping JS heap flat <= 30 MB.
 */
export async function createFastMp4Sink(options: FastMp4SinkOptions = {}): Promise<Mp4Sink | null> {
  if (typeof Worker === "undefined" || typeof window === "undefined") {
    const core = await loadNodeRemuxCore();
    return core ? core.createMp4Sink(options) : null;
  }
  try {
    const worker =
      claimPrewarmedWorker() ??
      new Worker(new URL("./remuxWorker.ts", import.meta.url), { type: "module" });
    let initConfirmed = false;
    let workerHealthy = true;
    let disposed = false;
    let cancelPendingFinish: (() => void) | null = null;
    let workerOpfsKey: string | null = null;

    const wantOpfs = options.useOpfs !== false && supportsOpfs();

    const ready = await new Promise<boolean>((resolve) => {
      const timer = window.setTimeout(() => resolve(false), 3_500);
      const onMsg = (
        ev: MessageEvent<{ type?: string; ok?: boolean; opfsKey?: string | null }>
      ) => {
        if (ev.data?.type === "ready") {
          window.clearTimeout(timer);
          worker.removeEventListener("message", onMsg);
          worker.removeEventListener("error", onErr);
          workerOpfsKey = ev.data.opfsKey ?? null;
          resolve(ev.data.ok === true);
        }
      };
      const onErr = () => {
        window.clearTimeout(timer);
        worker.removeEventListener("message", onMsg);
        worker.removeEventListener("error", onErr);
        resolve(false);
      };
      worker.addEventListener("message", onMsg);
      worker.addEventListener("error", onErr);
      worker.postMessage({
        type: "init",
        keepOriginalTimestamps: options.keepOriginalTimestamps === true,
        useOpfs: wantOpfs,
        opfsKey: options.opfsKey,
        filename: options.filename ?? "episode.mp4",
      });
    });

    if (!ready) {
      worker.terminate();
      if (workerOpfsKey) void removeOpfsTempFile(workerOpfsKey);
      return null;
    }

    worker.addEventListener("message", (ev: MessageEvent<{ type?: string }>) => {
      if (ev.data?.type === "hasInit") initConfirmed = true;
    });
    worker.addEventListener("error", () => {
      workerHealthy = false;
    });

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      workerHealthy = false;
      const cancel = cancelPendingFinish;
      cancelPendingFinish = null;
      cancel?.();
      try {
        worker.postMessage({ type: "dispose" });
      } catch {
        // ignore
      }
      worker.terminate();
      if (workerOpfsKey) {
        const keyToClean = workerOpfsKey;
        workerOpfsKey = null;
        void removeOpfsTempFile(keyToClean);
      }
    };

    type DoneMessage = {
      type?: string;
      buffer?: ArrayBuffer | null;
      opfsKey?: string | null;
      bytes?: number;
      tier?: "opfs" | "memory";
    };

    const runFinishMessage = (): Promise<DoneMessage | null> => {
      if (disposed || !workerHealthy) {
        dispose();
        return Promise.resolve(null);
      }
      return new Promise<DoneMessage | null>((resolve) => {
        let settled = false;
        const finishWith = (result: DoneMessage | null) => {
          if (settled) return;
          settled = true;
          cancelPendingFinish = null;
          window.clearTimeout(timer);
          worker.removeEventListener("message", onMsg);
          worker.removeEventListener("error", onErr);
          disposed = true;
          workerHealthy = false;
          // If OPFS succeeded, transfer ownership of opfsKey to caller so dispose doesn't delete it.
          if (result?.opfsKey) {
            workerOpfsKey = null;
          }
          worker.terminate();
          resolve(result);
        };
        const timer = window.setTimeout(() => finishWith(null), 90_000);
        const onMsg = (ev: MessageEvent<DoneMessage>) => {
          if (ev.data?.type !== "done") return;
          finishWith(ev.data);
        };
        const onErr = () => finishWith(null);
        cancelPendingFinish = () => finishWith(null);
        worker.addEventListener("message", onMsg);
        worker.addEventListener("error", onErr, { once: true });
        worker.postMessage({ type: "finish" });
      });
    };

    const finishToDisk = async (): Promise<DiskSinkResult | null> => {
      const msg = await runFinishMessage();
      if (!msg) return null;
      if (msg.opfsKey) {
        const opfsKey = msg.opfsKey;
        const file = await readOpfsFile(opfsKey);
        if (!file) {
          await removeOpfsTempFile(opfsKey);
          return null;
        }
        if (options.diskSink) {
          try {
            await streamBlobToDiskSink(file, options.diskSink);
            return await options.diskSink.finalize();
          } catch {
            return null;
          } finally {
            await removeOpfsTempFile(opfsKey);
          }
        }
        return {
          tier: "opfs",
          filename: options.filename ?? "episode.mp4",
          bytes: file.size || msg.bytes || 0,
          savedToDisk: false,
          blob: file,
          opfsKey,
          cleanup: () => removeOpfsTempFile(opfsKey),
        };
      }
      if (msg.buffer) {
        if (options.diskSink) {
          try {
            const bytes = new Uint8Array(msg.buffer);
            const CHUNK = 2 * 1024 * 1024;
            for (let off = 0; off < bytes.byteLength; off += CHUNK) {
              const end = Math.min(bytes.byteLength, off + CHUNK);
              await options.diskSink.write(bytes.subarray(off, end));
            }
            return await options.diskSink.finalize();
          } catch {
            return null;
          }
        }
        const blob = new Blob([msg.buffer], { type: "video/mp4" });
        return {
          tier: "memory",
          filename: options.filename ?? "episode.mp4",
          bytes: blob.size,
          savedToDisk: false,
          blob,
          cleanup: async () => undefined,
        };
      }
      return null;
    };

    return {
      push(chunk) {
        if (disposed || !workerHealthy) return;
        // Clone only before init is confirmed so caller can still batch-retry if needed;
        // after init is confirmed, transfer the buffer zero-copy to keep mobile RAM low!
        if (initConfirmed) {
          worker.postMessage({ type: "push", chunk }, [chunk]);
        } else {
          const copy = chunk.slice(0);
          worker.postMessage({ type: "push", chunk: copy }, [copy]);
        }
      },
      hasInit() {
        return !disposed && initConfirmed;
      },
      dispose,
      finishToDisk,
      async finish() {
        const msg = await runFinishMessage();
        if (!msg) return null;
        if (msg.buffer) return new Uint8Array(msg.buffer);
        if (msg.opfsKey) {
          const file = await readOpfsFile(msg.opfsKey);
          if (!file) {
            await removeOpfsTempFile(msg.opfsKey);
            return null;
          }
          const buf = await file.arrayBuffer();
          await removeOpfsTempFile(msg.opfsKey);
          return new Uint8Array(buf);
        }
        return null;
      },
    };
  } catch {
    return null;
  }
}

/**
 * Restate transport-stream chunks as one MP4.
 * Returns `null` when the worker/transmuxer is unavailable or cannot make sense of the input.
 */
export async function tsToMp4(
  chunks: ArrayBuffer[],
  options: RemuxOptions = {}
): Promise<Uint8Array | null> {
  if (!chunks.length) return null;
  const sink = await createFastMp4Sink(options);
  if (!sink) return null;
  try {
    for (const chunk of chunks) sink.push(chunk);
    return await sink.finish();
  } finally {
    sink.dispose();
  }
}
