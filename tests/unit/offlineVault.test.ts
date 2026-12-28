import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  deleteOfflineEpisode,
  groupOfflineBySeries,
  handleEpisodeWatchedForAutoDelete,
  indexCompletedDownload,
  loadOfflineEpisodePlayback,
  totalOfflineBytes,
  useOfflineVaultStore,
} from "../../src/lib/offlineVault";
import {
  selectNextUnwatchedEpisodes,
  selectSeasonUnwatchedEpisodes,
} from "../../src/lib/batchDownloadQueue";

describe("offlineVault — indexing, series grouping, auto-delete, and batch queue", () => {
  beforeEach(() => {
    useOfflineVaultStore.setState({
      entries: {},
      autoDeleteAfterWatching: false,
    });
  });

  it("indexes completed downloads with .vtt subtitles and AniSkip timestamps and groups by series", async () => {
    const ep1Blob = new Blob([new Uint8Array(1024)], { type: "video/mp4" });
    const ep2Blob = new Blob([new Uint8Array(2048)], { type: "video/mp4" });

    await indexCompletedDownload({
      showId: "show-frieren",
      title: "Frieren: Beyond Journey's End",
      ep: 1,
      lang: "sub",
      malId: 52991,
      aniListId: 154587,
      fileName: "frieren-ep1.mp4",
      bytes: 150_000_000,
      height: 1080,
      blob: ep1Blob,
      subtitles: [{ label: "English", lang: "en", vtt: "WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nHello" }],
      skipMarkers: [{ type: "op", start: 90, end: 180, label: "Skip Opening", source: "aniskip" }],
    });

    await indexCompletedDownload({
      showId: "show-frieren",
      title: "Frieren: Beyond Journey's End",
      ep: 2,
      lang: "sub",
      malId: 52991,
      fileName: "frieren-ep2.mp4",
      bytes: 160_000_000,
      height: 1080,
      blob: ep2Blob,
    });

    await indexCompletedDownload({
      showId: "show-dandadan",
      title: "Dandadan",
      ep: 1,
      lang: "dub",
      fileName: "dandadan-ep1.mp4",
      bytes: 120_000_000,
      height: 720,
      nativeUri: "content://media/external/downloads/42",
    });

    const entries = useOfflineVaultStore.getState().entries;
    assert.equal(Object.keys(entries).length, 3);
    assert.equal(totalOfflineBytes(entries), 430_000_000);

    const groups = groupOfflineBySeries(entries);
    assert.equal(groups.length, 2);

    const frieren = groups.find((g) => g.showId === "show-frieren");
    assert.ok(frieren);
    assert.equal(frieren.episodeCount, 2);
    assert.equal(frieren.totalBytes, 310_000_000);
    assert.equal(frieren.episodes[0].ep, 1);
    assert.equal(frieren.episodes[0].subtitles.length, 1);
    assert.equal(frieren.episodes[0].skipMarkers.length, 1);

    const dandadan = groups.find((g) => g.showId === "show-dandadan");
    assert.equal(dandadan?.episodes[0].storageTier, "android-mediastore");
    assert.equal(dandadan?.episodes[0].nativeUri, "content://media/external/downloads/42");

    // Android MediaStore playback resolution
    const playback = await loadOfflineEpisodePlayback(dandadan!.episodes[0]);
    assert.ok(playback);
    assert.equal(playback.url, "content://media/external/downloads/42");
    playback.cleanup();
  });

  it("auto-deletes local offline copy after watching only when enabled", async () => {
    const rec = await indexCompletedDownload({
      showId: "show-solo",
      title: "Solo Leveling",
      ep: 4,
      lang: "sub",
      fileName: "solo-ep4.mp4",
      bytes: 200_000_000,
      blob: new Blob([new Uint8Array(512)], { type: "video/mp4" }),
    });

    // Disabled by default: keeps file and marks completed
    const kept = await handleEpisodeWatchedForAutoDelete({
      showId: "show-solo",
      ep: 4,
      lang: "sub",
    });
    assert.equal(kept.deleted, false);
    assert.equal(useOfflineVaultStore.getState().entries[rec.id]?.completed, true);

    // Enable auto-delete: removes entry and reports freed bytes
    useOfflineVaultStore.getState().setAutoDeleteAfterWatching(true);
    const removed = await handleEpisodeWatchedForAutoDelete({
      showId: "show-solo",
      ep: 4,
      lang: "sub",
    });
    assert.equal(removed.deleted, true);
    assert.equal(removed.freedBytes, 200_000_000);
    assert.equal(useOfflineVaultStore.getState().entries[rec.id], undefined);
  });

  it("deletes individual offline episodes cleanly", async () => {
    const rec = await indexCompletedDownload({
      showId: "show-bleach",
      title: "Bleach",
      ep: 1,
      lang: "sub",
      fileName: "bleach-1.mp4",
      bytes: 90_000_000,
      blob: new Blob([new Uint8Array(256)], { type: "video/mp4" }),
    });
    const res = await deleteOfflineEpisode(rec.id);
    assert.equal(res.deleted, true);
    assert.equal(res.freedBytes, 90_000_000);
    assert.equal(Object.keys(useOfflineVaultStore.getState().entries).length, 0);
  });

  it("selects next 5 unwatched and full season unwatched episodes in order", () => {
    const all = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
    const watched = new Set([1, 2, 4]);
    assert.deepEqual(selectNextUnwatchedEpisodes(all, watched, 5), [3, 5, 6, 7, 8]);
    assert.deepEqual(selectSeasonUnwatchedEpisodes(all, watched), [3, 5, 6, 7, 8, 9, 10, 11, 12]);
  });
});
