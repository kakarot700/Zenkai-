import test from "node:test";
import assert from "node:assert/strict";
import {
  cancelCommuteSync,
  configureCommuteSync,
  enqueueCommuteEpisode,
  getCommuteSyncStatus,
  isCommuteSyncAvailable,
  markCommuteEpisodeWatched,
  removeCommuteEpisode,
  setCommuteQueue,
  triggerCommuteSyncNow,
  type CommuteSyncPluginShape,
  type CommuteSyncStatus,
  type CommuteSyncWindowLike,
} from "../../src/lib/commuteSyncBridge";

function makeAndroidWindow(plugin: CommuteSyncPluginShape): CommuteSyncWindowLike {
  return {
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "android",
      Plugins: {
        CommuteSync: plugin,
      },
    },
  };
}

test("commuteSyncBridge returns false/null safely outside Capacitor Android", async () => {
  assert.equal(isCommuteSyncAvailable(null), false);
  assert.equal(await getCommuteSyncStatus(null), null);
  assert.equal(await configureCommuteSync({ enabled: true }, null), null);
  assert.equal(await triggerCommuteSyncNow(false, null), null);
});

test("commuteSyncBridge forwards all plugin operations cleanly on Capacitor Android", async () => {
  const calls: string[] = [];
  const sampleStatus: CommuteSyncStatus = {
    config: {
      enabled: true,
      maxEpisodes: 3,
      intervalHours: 6,
      wifiOnly: true,
      requiresBatteryNotLow: true,
      requiresCharging: false,
      maxHeight: 720,
    },
    queue: [],
    pendingCount: 0,
    syncedCount: 0,
    lastRunAt: 0,
    lastSyncedCount: 0,
  };

  const mockPlugin: CommuteSyncPluginShape = {
    configure: async (opts) => {
      calls.push("configure:" + Boolean(opts.enabled));
      return sampleStatus;
    },
    setQueue: async ({ episodes, replace }) => {
      calls.push("setQueue:" + episodes.length + ":" + Boolean(replace));
      return { count: episodes.length, queue: episodes };
    },
    enqueueEpisode: async ({ episode }) => {
      calls.push("enqueue:" + episode.animeId + ":" + episode.ep);
      return { jobId: "commute-1-ep2-sub", count: 1 };
    },
    removeEpisode: async ({ jobId }) => {
      calls.push("remove:" + jobId);
      return { removed: true, count: 0 };
    },
    markWatched: async ({ jobId }) => {
      calls.push("watched:" + (jobId || ""));
      return { updated: true, count: 0 };
    },
    triggerSyncNow: async (opts) => {
      calls.push("trigger:" + Boolean(opts && opts.bypassConstraints));
      return { scheduled: true, bypassConstraints: Boolean(opts && opts.bypassConstraints) };
    },
    cancelSync: async (opts) => {
      calls.push("cancel:" + Boolean(opts && opts.clearQueue));
      return { cancelled: true, clearedQueue: Boolean(opts && opts.clearQueue) };
    },
    getStatus: async () => {
      calls.push("status");
      return sampleStatus;
    },
  };

  const win = makeAndroidWindow(mockPlugin);
  assert.equal(isCommuteSyncAvailable(win), true);

  const status = await configureCommuteSync({ enabled: true, maxEpisodes: 3 }, win);
  assert.equal(status?.config.enabled, true);

  const queued = await setCommuteQueue(
    [
      {
        animeId: "1",
        title: "Frieren",
        ep: 2,
        playlistUrl: "https://cdn.example.com/ep2.m3u8",
      },
    ],
    true,
    win
  );
  assert.equal(queued?.count, 1);

  const added = await enqueueCommuteEpisode(
    {
      animeId: "1",
      title: "Frieren",
      ep: 3,
      playlistUrl: "https://cdn.example.com/ep3.m3u8",
    },
    win
  );
  assert.equal(added?.jobId, "commute-1-ep2-sub");

  const watched = await markCommuteEpisodeWatched({ jobId: "commute-1-ep2-sub" }, win);
  assert.equal(watched?.updated, true);

  const removed = await removeCommuteEpisode("commute-1-ep2-sub", win);
  assert.equal(removed?.removed, true);

  const triggered = await triggerCommuteSyncNow(false, win);
  assert.equal(triggered?.scheduled, true);

  const cancelled = await cancelCommuteSync({ clearQueue: true }, win);
  assert.equal(cancelled?.cancelled, true);
  assert.equal(cancelled?.clearedQueue, true);

  const fetched = await getCommuteSyncStatus(win);
  assert.equal(fetched?.config.wifiOnly, true);

  assert.deepEqual(calls, [
    "configure:true",
    "setQueue:1:true",
    "enqueue:1:3",
    "watched:commute-1-ep2-sub",
    "remove:commute-1-ep2-sub",
    "trigger:false",
    "cancel:true",
    "status",
  ]);
});
