// ─────────────────────────────────────────────────────────────
//  Off-Main-Thread MP4 Remux Web Worker
//
//  Runs MPEG-TS -> progressive indexed MP4 transmuxing on a background CPU
//  core using zero-copy ArrayBuffer transferables so segment downloads stay
//  at 100% network throughput and mobile UI stays locked at 60fps.
// ─────────────────────────────────────────────────────────────

import { createMp4Sink, type Mp4Sink } from "./remux";

type InMessage =
  | { type: "init"; keepOriginalTimestamps?: boolean }
  | { type: "push"; chunk: ArrayBuffer }
  | { type: "finish" };

let sink: Mp4Sink | null = null;
let readyPromise: Promise<void> | null = null;

self.onmessage = (event: MessageEvent<InMessage>) => {
  const msg = event.data;

  if (msg.type === "init") {
    readyPromise = createMp4Sink({
      keepOriginalTimestamps: msg.keepOriginalTimestamps === true,
    }).then((created) => {
      sink = created;
      self.postMessage({ type: "ready", ok: Boolean(created) });
    });
    return;
  }

  if (msg.type === "push") {
    const run = () => {
      if (!sink) return;
      try {
        sink.push(msg.chunk);
        if (sink.hasInit()) {
          self.postMessage({ type: "hasInit" });
        }
      } catch {
        // ignore single malformed packet; finish() will verify full MP4 integrity
      }
    };
    if (readyPromise) {
      void readyPromise.then(run);
    } else {
      run();
    }
    return;
  }

  if (msg.type === "finish") {
    const finalize = async () => {
      try {
        const result = sink ? await sink.finish() : null;
        if (result) {
          // Transfer the underlying ArrayBuffer back with zero memory copy
          const exact =
            result.byteOffset === 0 && result.byteLength === result.buffer.byteLength
              ? result.buffer
              : result.slice().buffer;
          (self as unknown as { postMessage(m: unknown, t: Transferable[]): void }).postMessage(
            { type: "done", buffer: exact },
            [exact]
          );
        } else {
          self.postMessage({ type: "done", buffer: null });
        }
      } catch {
        self.postMessage({ type: "done", buffer: null });
      } finally {
        sink = null;
      }
    };
    if (readyPromise) {
      void readyPromise.then(finalize);
    } else {
      void finalize();
    }
  }
};
