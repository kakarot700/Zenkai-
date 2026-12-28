// ─────────────────────────────────────────────────────────────
//  MPEG-TS → MP4 core transmuxing (mux.js + progressive indexing).
//
//  Isolated in its own module so the browser production bundle only loads
//  mux.js inside the dedicated Web Worker (`remuxWorker.ts`), avoiding a
//  duplicate mux-*.js chunk in the main Vite Rollup graph.
// ─────────────────────────────────────────────────────────────

import type { DiskSink, DiskSinkResult } from "./diskSink.js";
import { fmp4FragmentsToProgressiveMp4, StreamingMp4Builder } from "./progressive.js";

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
export function loadTransmuxer(): Promise<TransmuxerCtor | null> {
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
  /**
   * Optional zero-RAM DiskSink (Tier 1 FSA, Tier 2 OPFS, Tier 3 SW stream, or memory).
   * When supplied, remuxed MP4 fragments stream directly to disk via StreamingMp4Builder
   * with zero full-episode RAM buffering or 2x Uint8Array concatenation.
   */
  diskSink?: DiskSink;
}

export interface Mp4Sink {
  /** feed the next chunk, in playlist order */
  push(chunk: ArrayBuffer): void;
  /** true once mux.js has emitted an MP4 init segment (confirms stream is valid) */
  hasInit(): boolean;
  /** flush and hand back the finished file, `null` when nothing usable came out */
  finish(): Promise<Uint8Array | null>;
  /** flush and finalize directly to the backing DiskSink (zero-RAM path) */
  finishToDisk?(): Promise<DiskSinkResult | null>;
  /** release retained buffers and immediately terminate any backing Web Worker */
  dispose(): void;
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

    // Zero-RAM streaming-to-disk path when a DiskSink is provided.
    if (options.diskSink) {
      const builder = new StreamingMp4Builder(options.diskSink);
      let initEmitted = false;
      let disposed = false;
      let writeQueue: Promise<void> = Promise.resolve();
      let writeFailed = false;

      transmuxer.on("data", (segment) => {
        if (disposed || writeFailed) return;
        const initSeg = segment.initSegment && !initEmitted ? segment.initSegment : null;
        if (initSeg) initEmitted = true;
        const dataSeg = segment.data && segment.data.length ? segment.data : null;
        if (!initSeg && !dataSeg) return;

        writeQueue = writeQueue.then(async () => {
          if (disposed || writeFailed) return;
          try {
            if (initSeg) {
              const ok = await builder.pushInit(initSeg);
              if (!ok) {
                writeFailed = true;
                return;
              }
            }
            if (dataSeg) {
              await builder.pushFragment(dataSeg);
            }
          } catch {
            writeFailed = true;
          }
        });
      });

      const finishToDisk = async (): Promise<DiskSinkResult | null> => {
        if (disposed) return null;
        try {
          transmuxer.flush();
          await writeQueue;
          if (writeFailed || !initEmitted) return null;
          return await builder.finish();
        } catch {
          return null;
        } finally {
          disposed = true;
        }
      };

      return {
        push(chunk) {
          if (disposed || writeFailed) return;
          const clean = stripLeadingJunkToTsSync(new Uint8Array(chunk));
          if (!clean.length) return;
          transmuxer.push(clean);
          // Flush per segment so mux.js emits fMP4 fragments immediately to
          // StreamingMp4Builder/OPFS instead of buffering the entire episode
          // in RAM until finish().
          transmuxer.flush();
        },
        hasInit() {
          return !disposed && initEmitted;
        },
        dispose() {
          if (disposed) return;
          disposed = true;
          void builder.abort();
        },
        finishToDisk,
        async finish() {
          const result = await finishToDisk();
          if (!result || !result.blob) return null;
          const buf = await result.blob.arrayBuffer();
          await result.cleanup();
          return new Uint8Array(buf);
        },
      };
    }

    const parts: Uint8Array[] = [];
    const inits: Uint8Array[] = [];
    let disposed = false;

    transmuxer.on("data", (segment) => {
      if (disposed) return;
      if (segment.initSegment && !inits.length) inits.push(segment.initSegment);
      if (segment.data?.length) parts.push(segment.data);
    });

    const releaseBuffers = () => {
      parts.length = 0;
      inits.length = 0;
    };

    return {
      push(chunk) {
        if (disposed) return;
        const clean = stripLeadingJunkToTsSync(new Uint8Array(chunk));
        if (!clean.length) return;
        transmuxer.push(clean);
        // Flush per segment so initSegment is confirmed on segment 0 (enabling
        // zero-copy worker transfers and immediate raw-TS buffer release).
        transmuxer.flush();
      },
      hasInit() {
        return !disposed && inits.length > 0;
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        releaseBuffers();
      },
      async finish() {
        if (disposed) return null;
        try {
          transmuxer.flush();
          const [init] = inits;
          if (!init || !parts.length || !looksLikeMp4(init)) return null;

          // Hand fragment references directly to progressive indexing without
          // concatenating a full-episode intermediate fMP4 buffer first.
          const fragments: (Uint8Array | undefined)[] = parts.splice(0, parts.length);
          inits.length = 0;

          // A fragmented MP4 plays, but Android's gallery will not open one
          // whose duration is unknown — hand back the indexed version.
          const progressive = fmp4FragmentsToProgressiveMp4(init, fragments);
          if (progressive) return progressive;

          // Only allocate a concatenated fragmented MP4 if progressive indexing
          // could not understand the stream, releasing fragments as they copy.
          let total = init.length;
          for (const part of fragments) {
            if (part) total += part.length;
          }
          const fallback = new Uint8Array(total);
          fallback.set(init, 0);
          let offset = init.length;
          for (let i = 0; i < fragments.length; i += 1) {
            const part = fragments[i];
            if (!part) continue;
            fallback.set(part, offset);
            offset += part.length;
            fragments[i] = undefined;
          }
          return looksLikeMp4(fallback) ? fallback : null;
        } catch {
          return null;
        } finally {
          disposed = true;
          releaseBuffers();
        }
      },
    };
  } catch {
    return null;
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
