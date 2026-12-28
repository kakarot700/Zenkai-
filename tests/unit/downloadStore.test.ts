import test from "node:test";
import assert from "node:assert/strict";
import { useDownloadStore } from "../../src/lib/downloadStore";
import { startEpisodeDownload } from "../../src/lib/downloadManager";
import type { EpisodeSaveResult } from "../../src/lib/episodeDownload";

test("global download store keeps active download running when DownloadSheet closes and completes cleanly", async () => {
  useDownloadStore.getState().reset();
  try {
    let finishSave!: (result: EpisodeSaveResult) => void;
    let receivedSignal: AbortSignal | undefined;

    const fakeSave = (async (opts: Parameters<typeof import("../../src/lib/episodeDownload").saveEpisode>[0]) => {
      receivedSignal = opts.signal;
      opts.onProgress?.(40, "downloading", { done: 4, total: 10, bytes: 1_000_000 });
      return new Promise<EpisodeSaveResult>((resolve) => {
        finishSave = resolve;
      });
    }) as typeof import("../../src/lib/episodeDownload").saveEpisode;

    useDownloadStore.getState().setSheetOpen(true);

    const pending = startEpisodeDownload({
      title: "Frieren",
      ids: { malId: 52991, aniListId: 154587 },
      ep: 5,
      audio: "sub",
      lang: "sub",
      resolvedStream: {
        sourceId: "megaplay-mal",
        label: "MegaPlay",
        method: "api",
        playlist: "https://cdn.test/master.m3u8",
        tracks: [],
        intro: null,
        outro: null,
        resolvedMs: 42,
      },
      mediaUrl: "https://cdn.test/720.m3u8",
      quality: 720,
      autoHeight: 720,
      range: null,
      subtitleUrl: null,
      speedMode: "turbo",
      routePath: "/watch/al-154587/5?ep=5&lang=sub",
      saveEpisodeImpl: fakeSave,
    });

    await new Promise((r) => setTimeout(r, 10));

    // Close DownloadSheet while download is active — must NOT abort!
    useDownloadStore.getState().setSheetOpen(false);
    assert.equal(receivedSignal?.aborted, false, "closing DownloadSheet must not abort active download");
    assert.equal(useDownloadStore.getState().active?.percent, 40);
    assert.equal(useDownloadStore.getState().sheetOpen, false);

    // Complete download in the background while sheet is closed.
    finishSave({
      files: [{ name: "Frieren - E05.mp4", blob: new Blob([new Uint8Array([1, 2, 3, 4])], { type: "video/mp4" }) }],
      bytes: 4,
      segments: 10,
      container: "mp4",
      start: 0,
      truncated: false,
      height: 720,
    });
    await pending;

    assert.equal(useDownloadStore.getState().active, null);
    assert.equal(useDownloadStore.getState().ready?.ep, 5);
    assert.equal(useDownloadStore.getState().ready?.files[0]?.name, "Frieren - E05.mp4");
  } finally {
    useDownloadStore.getState().reset();
  }
});

test("global download store cancelJob aborts active download and triggerResume invokes resume callback", () => {
  useDownloadStore.getState().reset();
  try {
    const controller = new AbortController();
    useDownloadStore.getState().beginJob(
      { id: "job-1", title: "Dandadan", ep: 1, lang: "sub", routePath: "/watch/al-1/1" },
      controller
    );

    let resumed = 0;
    useDownloadStore.getState().setResumeHandler("job-1", () => {
      resumed += 1;
    });
    useDownloadStore.getState().updateProgress("job-1", {
      stage: "paused",
      pauseReason: "Waiting for connection…",
    });

    assert.equal(useDownloadStore.getState().active?.stage, "paused");
    useDownloadStore.getState().triggerResume();
    assert.equal(resumed, 1, "triggerResume wakes paused download");

    useDownloadStore.getState().cancelJob();
    assert.equal(controller.signal.aborted, true, "cancelJob aborts controller");
    assert.equal(useDownloadStore.getState().active, null);
  } finally {
    useDownloadStore.getState().reset();
  }
});
