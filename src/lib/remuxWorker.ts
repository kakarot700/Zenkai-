// ─────────────────────────────────────────────────────────────
//  Off-Main-Thread MP4 Remux Web Worker (Zero-RAM OPFS + Pre-warm)
//
//  Runs MPEG-TS -> progressive indexed MP4 transmuxing on a background CPU
//  core using zero-copy ArrayBuffer transferables and (when OPFS is available)
//  writes remuxed samples directly to OPFS via `FileSystemSyncAccessHandle` so
//  JS heap stays flat <= 30 MB even on 350 MB+ episodes.
// ─────────────────────────────────────────────────────────────

import { createOpfsSink, supportsOpfs, type DiskSink } from "./diskSink.js";
import { createMp4Sink, loadTransmuxer, type Mp4Sink } from "./remuxCore.js";

type InMessage =
  | { type: "prewarm" }
  | {
      type: "init";
      keepOriginalTimestamps?: boolean;
      useOpfs?: boolean;
      opfsKey?: string;
      filename?: string;
    }
  | { type: "push"; chunk: ArrayBuffer }
  | { type: "finish" }
  | { type: "dispose" };

let sink: Mp4Sink | null = null;
let readyPromise: Promise<void> | null = null;
let activeOpfsKey: string | null = null;
let notifiedInit = false;

self.onmessage = (event: MessageEvent<InMessage>) => {
  const msg = event.data;

  if (msg.type === "prewarm") {
    void loadTransmuxer()
      .then((ctor) => {
        self.postMessage({ type: "prewarmed", ok: Boolean(ctor) });
      })
      .catch(() => {
        self.postMessage({ type: "prewarmed", ok: false });
      });
    return;
  }

  if (msg.type === "dispose") {
    sink?.dispose();
    sink = null;
    readyPromise = null;
    activeOpfsKey = null;
    notifiedInit = false;
    return;
  }

  if (msg.type === "init") {
    notifiedInit = false;
    readyPromise = (async () => {
      let diskSink: DiskSink | undefined;
      activeOpfsKey = null;
      if (msg.useOpfs && supportsOpfs()) {
        try {
          diskSink = await createOpfsSink({
            filename: msg.filename ?? "episode.mp4",
            opfsKey: msg.opfsKey,
          });
          activeOpfsKey = diskSink.opfsKey ?? null;
        } catch {
          diskSink = undefined;
          activeOpfsKey = null;
        }
      }

      const created = await createMp4Sink({
        keepOriginalTimestamps: msg.keepOriginalTimestamps === true,
        diskSink,
      });
      if (!created && diskSink) {
        await diskSink.abort().catch(() => undefined);
        activeOpfsKey = null;
      }
      sink = created;
      self.postMessage({
        type: "ready",
        ok: Boolean(created),
        opfsKey: activeOpfsKey,
        tier: diskSink ? diskSink.tier : "memory",
      });
    })();
    return;
  }

  if (msg.type === "push") {
    const run = () => {
      if (!sink) return;
      try {
        sink.push(msg.chunk);
        if (!notifiedInit && sink.hasInit()) {
          notifiedInit = true;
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
        if (sink && activeOpfsKey && sink.finishToDisk) {
          const diskResult = await sink.finishToDisk();
          if (diskResult && diskResult.bytes > 0) {
            self.postMessage({
              type: "done",
              opfsKey: diskResult.opfsKey ?? activeOpfsKey,
              bytes: diskResult.bytes,
              tier: diskResult.tier,
            });
            return;
          }
          self.postMessage({ type: "done", buffer: null });
          return;
        }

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
        sink?.dispose();
        sink = null;
        activeOpfsKey = null;
      }
    };
    if (readyPromise) {
      void readyPromise.then(finalize);
    } else {
      void finalize();
    }
  }
};
