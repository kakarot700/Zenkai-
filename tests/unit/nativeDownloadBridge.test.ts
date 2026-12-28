import assert from "node:assert/strict";
import test from "node:test";
import {
  buildNativeDownloadPayload,
  isNativeEpisodeEngineAvailable,
  isValidNativeDownloadUrl,
  type DownloaderWindowLike,
  type NativeDownloadEvent,
  type NativeDownloadSnapshot,
  type NativeEpisodeDownloadRequest,
} from "../../src/lib/androidDownloader";
import { startEpisodeDownload } from "../../src/lib/downloadManager";
import { useDownloadStore } from "../../src/lib/downloadStore";
import {
  reconcileNativeDownloads,
  subscribeNativeDownloadStoreBridge,
} from "../../src/lib/nativeDownloadBridge";

function createMockAndroidWindow(overrides: {
  onStart?: (req: NativeEpisodeDownloadRequest) => NativeDownloadSnapshot;
  onPause?: (jobId: string) => boolean;
  onResume?: (jobId: string) => boolean;
  onCancel?: (jobId: string) => boolean;
  list?: NativeDownloadSnapshot[];
} = {}) {
  const listeners: Array<(evt: NativeDownloadEvent) => void> = [];
  const started: NativeEpisodeDownloadRequest[] = [];
  const paused: string[] = [];
  const resumed: string[] = [];
  const cancelled: string[] = [];

  const win: DownloaderWindowLike = {
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "android",
      Plugins: {
        ZenkaiDownloader: {
          startNativeDownload: async (req) => {
            started.push(req);
            if (overrides.onStart) return overrides.onStart(req);
            return {
              jobId: req.jobId || "native-1",
              title: req.title,
              ep: req.ep,
              lang: req.lang,
              routePath: req.routePath ?? null,
              filename: req.filename,
              stage: "resolving",
              percent: 0,
            };
          },
          pauseDownload: async ({ jobId }) => {
            paused.push(jobId);
            return { ok: overrides.onPause ? overrides.onPause(jobId) : true };
          },
          resumeDownload: async ({ jobId }) => {
            resumed.push(jobId);
            return { ok: overrides.onResume ? overrides.onResume(jobId) : true };
          },
          cancelDownload: async ({ jobId }) => {
            cancelled.push(jobId);
            return { ok: overrides.onCancel ? overrides.onCancel(jobId) : true };
          },
          getDownloadStatus: async ({ jobId }) => {
            const match = (overrides.list ?? []).find((d) => d.jobId === jobId);
            return match ? { found: true, job: match } : { found: false };
          },
          listDownloads: async () => ({
            downloads: overrides.list ?? [],
          }),
          addListener: async (_name, fn) => {
            listeners.push(fn);
            return {
              remove: async () => {
                const idx = listeners.indexOf(fn);
                if (idx >= 0) listeners.splice(idx, 1);
              },
            };
          },
        },
      },
    },
  };

  return {
    win,
    started,
    paused,
    resumed,
    cancelled,
    emit(event: NativeDownloadEvent) {
      for (const fn of [...listeners]) fn(event);
    },
  };
}

test("isValidNativeDownloadUrl blocks private RFC1918 and loopback addresses", () => {
  assert.equal(isValidNativeDownloadUrl("https://cdn.megaplay.buzz/hls/master.m3u8"), true);
  assert.equal(isValidNativeDownloadUrl("https://10.0.0.1/master.m3u8"), false);
  assert.equal(isValidNativeDownloadUrl("https://192.168.1.50/master.m3u8"), false);
  assert.equal(isValidNativeDownloadUrl("https://172.16.0.10/master.m3u8"), false);
  assert.equal(isValidNativeDownloadUrl("https://169.254.169.254/meta"), false);
  assert.equal(isValidNativeDownloadUrl("https://[::1]/master.m3u8"), false);
  assert.equal(isValidNativeDownloadUrl("http://cdn.megaplay.buzz/master.m3u8"), false);
});

test("buildNativeDownloadPayload serializes failover backups, race metadata, and filters unsafe URLs", () => {
  const payload = buildNativeDownloadPayload({
    jobId: "dl-test-1",
    title: "Frieren: Beyond Journey's End",
    ep: 12,
    lang: "sub",
    routePath: "/watch/al-154587/12",
    filename: "Frieren: E12?.mp4",
    mediaUrl: "https://cdn.megaplay.buzz/ep12/720.m3u8",
    playlistUrl: "https://cdn.megaplay.buzz/ep12/master.m3u8",
    sourceId: "megaplay",
    quality: 720,
    range: { start: 30, end: 95 },
    subtitleUrl: "https://subs.megaplay.buzz/en.vtt",
    speedMode: "turbo",
    ids: { malId: 52991, aniListId: 154587 },
    backups: [
      { sourceId: "kuroko", label: "Kuroko", playlist: "https://kuroko.cc/ep12.m3u8" },
      { sourceId: "evil", label: "Local", playlist: "https://192.168.0.1/evil.m3u8" },
      { sourceId: "http", label: "Insecure", playlist: "http://cdn.example.com/a.m3u8" },
    ],
    apiBaseUrl: "https://zenkai.devs.surf",
  });

  assert.equal(payload.jobId, "dl-test-1");
  assert.equal(payload.url, "https://cdn.megaplay.buzz/ep12/720.m3u8");
  assert.equal(payload.playlistUrl, "https://cdn.megaplay.buzz/ep12/master.m3u8");
  assert.equal(payload.sourceId, "megaplay");
  assert.equal(payload.quality, 720);
  assert.equal(payload.clipStartSec, 30);
  assert.equal(payload.clipEndSec, 95);
  assert.equal(payload.subtitleUrl, "https://subs.megaplay.buzz/en.vtt");
  assert.equal(payload.speedMode, "turbo");
  assert.equal(payload.malId, 52991);
  assert.equal(payload.aniListId, 154587);
  assert.equal(payload.apiBaseUrl, "https://zenkai.devs.surf");
  assert.equal(payload.backups?.length, 1, "only safe public HTTPS backups survive");
  assert.equal(payload.backups?.[0]?.sourceId, "kuroko");

  assert.throws(
    () =>
      buildNativeDownloadPayload({
        title: "Bad",
        ep: 1,
        lang: "sub",
        filename: "bad.mp4",
        mediaUrl: "https://127.0.0.1/bad.m3u8",
      }),
    /Only public HTTPS/
  );
});

test("startEpisodeDownload dispatches natively on Android and bridges progress, pause, resume, cancel, and completion", async () => {
  useDownloadStore.getState().reset();
  const mock = createMockAndroidWindow();
  assert.equal(isNativeEpisodeEngineAvailable(mock.win), true);
  assert.equal(isNativeEpisodeEngineAvailable(null), false);

  try {
    await startEpisodeDownload({
      title: "Dandadan",
      ids: { malId: 57334, aniListId: 171018 },
      ep: 4,
      audio: "sub",
      lang: "sub",
      resolvedStream: {
        sourceId: "megaplay",
        label: "MegaPlay",
        method: "api",
        playlist: "https://cdn.megaplay.buzz/dandadan/4/master.m3u8",
        tracks: [],
        intro: null,
        outro: null,
        resolvedMs: 25,
        backups: [
          {
            sourceId: "kuroko",
            label: "Kuroko",
            playlist: "https://kuroko.cc/dandadan/4/master.m3u8",
            tracks: [],
            latencyMs: 60,
          },
        ],
      },
      mediaUrl: "https://cdn.megaplay.buzz/dandadan/4/1080.m3u8",
      quality: 1080,
      autoHeight: 1080,
      range: null,
      subtitleUrl: null,
      speedMode: "turbo",
      routePath: "/watch/al-171018/4",
      win: mock.win,
    });

    assert.equal(mock.started.length, 1, "should invoke native startNativeDownload once");
    const nativeId = mock.started[0]!.jobId!;
    assert.equal(mock.started[0]!.backups?.length, 1);
    assert.equal(useDownloadStore.getState().active?.canPause, true);

    // Emit native downloading progress event
    mock.emit({
      type: "progress",
      jobId: nativeId,
      title: "Dandadan",
      ep: 4,
      lang: "sub",
      filename: "Dandadan - E04.mp4",
      stage: "downloading",
      percent: 45,
      done: 45,
      total: 100,
      bytes: 90_000_000,
      speed: 8_500_000,
      eta: 12,
    });
    assert.equal(useDownloadStore.getState().active?.percent, 45);
    assert.equal(useDownloadStore.getState().active?.speed, 8_500_000);

    // Pause from UI -> calls native pauseDownload
    useDownloadStore.getState().triggerPause();
    assert.deepEqual(mock.paused, [nativeId]);

    mock.emit({
      type: "state",
      jobId: nativeId,
      title: "Dandadan",
      ep: 4,
      lang: "sub",
      filename: "Dandadan - E04.mp4",
      stage: "paused",
      pauseReason: "Paused by user",
      percent: 45,
    });
    assert.equal(useDownloadStore.getState().active?.stage, "paused");
    assert.equal(useDownloadStore.getState().active?.pauseReason, "Paused by user");

    // Resume from UI -> calls native resumeDownload
    useDownloadStore.getState().triggerResume();
    assert.deepEqual(mock.resumed, [nativeId]);

    // Complete from native engine -> populates ready state with savedToDisk=true (zero Base64 copy)
    mock.emit({
      type: "complete",
      jobId: nativeId,
      title: "Dandadan",
      ep: 4,
      lang: "sub",
      filename: "Dandadan - E04.mp4",
      stage: "completed",
      percent: 100,
      bytes: 210_000_000,
      quality: 1080,
      uri: "content://media/external/downloads/99",
    });

    assert.equal(useDownloadStore.getState().active, null);
    assert.equal(useDownloadStore.getState().ready?.bytes, 210_000_000);
    assert.equal(useDownloadStore.getState().ready?.files[0]?.savedToDisk, true);
    assert.equal(
      useDownloadStore.getState().ready?.files[0]?.nativeUri,
      "content://media/external/downloads/99"
    );
  } finally {
    useDownloadStore.getState().reset();
  }
});

test("reconcileNativeDownloads reconnects to in-progress/paused native download on WebView reload and wires cancel", async () => {
  useDownloadStore.getState().reset();
  const mock = createMockAndroidWindow({
    list: [
      {
        jobId: "native-persisted-7",
        title: "Solo Leveling",
        ep: 7,
        lang: "dub",
        routePath: "/watch/al-151807/7",
        filename: "Solo Leveling - E07.mp4",
        stage: "paused",
        pauseReason: "Waiting for connection…",
        percent: 62,
        done: 62,
        total: 100,
        bytes: 120_000_000,
      },
    ],
  });

  try {
    const unsub = await subscribeNativeDownloadStoreBridge(mock.win);
    const hydrated = useDownloadStore.getState().active;
    assert.ok(hydrated, "expected persisted native download to be hydrated into store");
    assert.equal(hydrated.id, "native-persisted-7");
    assert.equal(hydrated.title, "Solo Leveling");
    assert.equal(hydrated.ep, 7);
    assert.equal(hydrated.lang, "dub");
    assert.equal(hydrated.stage, "paused");
    assert.equal(hydrated.percent, 62);
    assert.equal(hydrated.canPause, true);

    // Resume and Cancel from reconnected UI
    useDownloadStore.getState().triggerResume();
    assert.deepEqual(mock.resumed, ["native-persisted-7"]);

    useDownloadStore.getState().cancelJob();
    assert.deepEqual(mock.cancelled, ["native-persisted-7"]);
    assert.equal(useDownloadStore.getState().active, null);

    // Also verify direct reconcileNativeDownloads returns snapshot
    const snap = await reconcileNativeDownloads(mock.win);
    assert.equal(snap?.jobId, "native-persisted-7");

    unsub();
  } finally {
    useDownloadStore.getState().reset();
  }
});
