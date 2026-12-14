// ─────────────────────────────────────────────────────────────
//  MPEG-TS → MP4, in the browser.
//
//  Joined HLS segments are transport streams: playable in VLC, awkward
//  everywhere else. mux.js restates the same elementary streams as a
//  fragmented MP4 — an init segment (`ftyp`/`moov`) followed by media
//  fragments (`moof`/`mdat`) — which phones and browsers open like any
//  other .mp4.
//
//  mux.js writes a *fragmented* MP4, which a phone's gallery refuses because
//  the container never states how long it is. `progressive.ts` restates the
//  same samples as an ordinary indexed MP4; if that fails the fragmented file
//  is still playable in VLC and browsers.
//
//  If the transmux gives nothing usable, the caller keeps the transport
//  stream rather than failing the whole download.
// ─────────────────────────────────────────────────────────────

import { fmp4ToProgressiveMp4 } from "./progressive.js";

type TransmuxerCtor = new (options?: Record<string, unknown>) => {
  on(event: "data", handler: (segment: { initSegment?: Uint8Array; data?: Uint8Array }) => void): void;
  push(bytes: Uint8Array): void;
  flush(): void;
};

type MuxModule = { mp4?: { Transmuxer?: TransmuxerCtor } };

let loading: Promise<TransmuxerCtor | null> | null = null;

/**
 * mux.js is CommonJS and ~116 KB, so it is pulled in on demand rather than
 * bundled with the player. Both interop shapes are read: a bundler gives a
 * named `mp4`, Node gives it on `default`.
 */
function loadTransmuxer(): Promise<TransmuxerCtor | null> {
  loading ??= import("mux.js")
    .then((mod) => {
      const shape = mod as unknown as MuxModule & { default?: MuxModule };
      const lib = shape.mp4 ?? shape.default?.mp4;
      return lib?.Transmuxer ?? null;
    })
    .catch(() => null);
  return loading;
}

const looksLikeMp4 = (bytes: Uint8Array): boolean => {
  if (bytes.length < 12) return false;
  // Boxes are [size:4][type:4]; the first one is `ftyp` in a valid file.
  const type = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
  return type === "ftyp";
};

const TS_PACKET_SIZE = 188;
const TS_SYNC_BYTE = 0x47;

/**
 * Strip fake leading headers (such as disguised PNG/JPG bytes some anime CDNs
 * prepend to `.jpg`/`.png` HLS segments) so mux.js starts cleanly on the first
 * valid 188-byte MPEG-TS packet sync byte (`0x47`).
 */
export function stripLeadingJunkToTsSync(bytes: Uint8Array): Uint8Array {
  if (!bytes.length) return bytes;
  if (
    bytes[0] === TS_SYNC_BYTE &&
    (bytes.length <= TS_PACKET_SIZE || bytes[TS_PACKET_SIZE] === TS_SYNC_BYTE)
  ) {
    return bytes;
  }

  const scanLimit = Math.min(bytes.length, 4096);
  for (let i = 0; i < scanLimit; i += 1) {
    if (bytes[i] !== TS_SYNC_BYTE) continue;
    const hasSecond = i + TS_PACKET_SIZE < bytes.length;
    const hasThird = i + TS_PACKET_SIZE * 2 < bytes.length;
    if (!hasSecond) return bytes.subarray(i);
    if (bytes[i + TS_PACKET_SIZE] === TS_SYNC_BYTE) {
      if (!hasThird || bytes[i + TS_PACKET_SIZE * 2] === TS_SYNC_BYTE) {
        return bytes.subarray(i);
      }
    }
  }
  return bytes;
}

export interface RemuxOptions {
  /**
   * Keep the source timestamps. Off by default: a clip should start at 0 so
   * it lines up with subtitle cues that were shifted to the cut.
   */
  keepOriginalTimestamps?: boolean;
}

export interface Mp4Sink {
  /** feed the next chunk, in playlist order */
  push(chunk: ArrayBuffer): void;
  /** true once mux.js has emitted an MP4 init segment (confirms stream is valid) */
  hasInit(): boolean;
  /** flush and hand back the finished file, `null` when nothing usable came out */
  finish(): Promise<Uint8Array | null>;
}

/**
 * A sink that can be fed while the download is still running.
 *
 * The transmux is CPU work — around a second per six minutes of 720p, more on
 * a phone — and doing it after the last byte is a silent wait at "saving".
 * Feeding it segments as they arrive, in order, hides most of that behind the
 * network instead.
 */
export async function createMp4Sink(options: RemuxOptions = {}): Promise<Mp4Sink | null> {
  try {
    const Transmuxer = await loadTransmuxer();
    if (!Transmuxer) return null;
    const transmuxer = new Transmuxer({
      keepOriginalTimestamps: options.keepOriginalTimestamps === true,
      remux: true,
    });
    const parts: Uint8Array[] = [];
    const inits: Uint8Array[] = [];

    transmuxer.on("data", (segment) => {
      if (segment.initSegment && !inits.length) inits.push(segment.initSegment);
      if (segment.data?.length) parts.push(segment.data);
    });

    return {
      push(chunk) {
        const clean = stripLeadingJunkToTsSync(new Uint8Array(chunk));
        if (clean.length) transmuxer.push(clean);
      },
      hasInit() {
        return inits.length > 0;
      },
      async finish() {
        try {
          transmuxer.flush();
          const [init] = inits;
          if (!init || !parts.length) return null;

          const total = init.length + parts.reduce((sum, part) => sum + part.length, 0);
          const out = new Uint8Array(total);
          out.set(init, 0);
          let offset = init.length;
          for (const part of parts) {
            out.set(part, offset);
            offset += part.length;
          }
          if (!looksLikeMp4(out)) return null;
          // A fragmented MP4 plays, but Android's gallery will not open one
          // whose duration is unknown — hand back the indexed version.
          return fmp4ToProgressiveMp4(out) ?? out;
        } catch {
          return null;
        }
      },
    };
  } catch {
    return null;
  }
}

/**
 * Browser-optimized MP4 sink that runs `mux.js` + progressive indexing inside
 * a dedicated Web Worker with zero-copy `ArrayBuffer` transferables so segment
 * downloads run at full network speed without blocking the UI thread.
 * Automatically falls back to the in-thread sink in Node, SSR, or older engines.
 */
export async function createFastMp4Sink(options: RemuxOptions = {}): Promise<Mp4Sink | null> {
  if (typeof Worker === "undefined" || typeof window === "undefined") {
    return createMp4Sink(options);
  }
  try {
    const worker = new Worker(new URL("./remuxWorker.ts", import.meta.url), { type: "module" });
    let initConfirmed = false;
    let workerHealthy = true;

    const ready = await new Promise<boolean>((resolve) => {
      const timer = window.setTimeout(() => resolve(false), 3_500);
      const onMsg = (ev: MessageEvent<{ type?: string; ok?: boolean }>) => {
        if (ev.data?.type === "ready") {
          window.clearTimeout(timer);
          worker.removeEventListener("message", onMsg);
          worker.removeEventListener("error", onErr);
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
      });
    });

    if (!ready) {
      worker.terminate();
      return createMp4Sink(options);
    }

    worker.addEventListener("message", (ev: MessageEvent<{ type?: string }>) => {
      if (ev.data?.type === "hasInit") initConfirmed = true;
    });
    worker.addEventListener("error", () => {
      workerHealthy = false;
    });

    return {
      push(chunk) {
        if (!workerHealthy) return;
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
        return initConfirmed;
      },
      finish() {
        if (!workerHealthy) {
          worker.terminate();
          return Promise.resolve(null);
        }
        return new Promise<Uint8Array | null>((resolve) => {
          const timer = window.setTimeout(() => {
            worker.terminate();
            resolve(null);
          }, 90_000);
          const onMsg = (ev: MessageEvent<{ type?: string; buffer?: ArrayBuffer | null }>) => {
            if (ev.data?.type !== "done") return;
            window.clearTimeout(timer);
            worker.removeEventListener("message", onMsg);
            worker.terminate();
            resolve(ev.data.buffer ? new Uint8Array(ev.data.buffer) : null);
          };
          const onErr = () => {
            window.clearTimeout(timer);
            worker.terminate();
            resolve(null);
          };
          worker.addEventListener("message", onMsg);
          worker.addEventListener("error", onErr, { once: true });
          worker.postMessage({ type: "finish" });
        });
      },
    };
  } catch {
    return createMp4Sink(options);
  }
}

/**
 * Restate transport-stream chunks as one MP4.
 * Returns `null` when mux.js cannot make sense of the input.
 */
export async function tsToMp4(
  chunks: ArrayBuffer[],
  options: RemuxOptions = {}
): Promise<Uint8Array | null> {
  if (!chunks.length) return null;
  const sink = await createMp4Sink(options);
  if (!sink) return null;
  for (const chunk of chunks) sink.push(chunk);
  return sink.finish();
}

