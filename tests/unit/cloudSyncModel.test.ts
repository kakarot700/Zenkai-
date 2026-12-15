import test from "node:test";
import assert from "node:assert/strict";
import { mergeCloudSnapshot, type CloudSnapshot, type CloudWatchProgress } from "../../src/lib/cloudSyncModel";

const progress = (overrides: Partial<CloudWatchProgress>): CloudWatchProgress => ({
  id: "anime-a",
  malId: null,
  title: "Test anime",
  poster: null,
  ep: 1,
  lang: "sub",
  updatedAt: 0,
  ...overrides,
});

const snapshot = (overrides: Partial<CloudSnapshot> = {}): CloudSnapshot => ({
  userlist: {
    entries: {},
    watched: {},
    events: [],
  },
  profile: { favoriteIds: [] },
  watchHistory: [],
  glass: null,
  player: null,
  notifications: null,
  ...overrides,
});

test("first sign-in keeps the guest library and history", () => {
  const guest = snapshot({
    userlist: {
      entries: { "anime-a": { status: "watching", rating: null, addedAt: 10 } },
      watched: { "anime-a:sub": [1, 2] },
      events: [10],
    },
    watchHistory: [progress({ id: "anime-a", ep: 2, lang: "sub", updatedAt: 20 })],
  });

  const merged = mergeCloudSnapshot(guest, null);

  assert.deepEqual(merged.userlist, guest.userlist);
  assert.deepEqual(merged.watchHistory, guest.watchHistory);
});

test("existing account cloud state is authoritative over stale local-only entries", () => {
  const guest = snapshot({
    userlist: {
      entries: {
        "anime-deleted-cloud-side": { status: "watching", rating: null, addedAt: 10 },
        "anime-a": { status: "plan", rating: null, addedAt: 10 },
      },
      watched: { "anime-deleted-cloud-side:sub": [1], "anime-a:sub": [1] },
      events: [10],
    },
  });
  const cloud = snapshot({
    userlist: {
      entries: { "anime-a": { status: "completed", rating: 9, addedAt: 1 } },
      watched: { "anime-a:sub": [2] },
      events: [5, 10],
    },
  });

  const restored = mergeCloudSnapshot(guest, cloud);

  assert.deepEqual(Object.keys(restored.userlist.entries), ["anime-a"]);
  assert.deepEqual(restored.userlist.watched, { "anime-a:sub": [2] });
  assert.deepEqual(restored.userlist.events, [5, 10]);
});

test("watch history keeps the newest record for each episode/language", () => {
  const guest = snapshot({
    watchHistory: [
      progress({ id: "anime-a", ep: 1, lang: "sub", updatedAt: 10 }),
      progress({ id: "anime-a", ep: 2, lang: "dub", updatedAt: 50 }),
    ],
  });
  const cloud = snapshot({
    watchHistory: [
      progress({ id: "anime-a", ep: 1, lang: "sub", updatedAt: 20 }),
      progress({ id: "anime-b", ep: 4, lang: "sub", updatedAt: 30 }),
    ],
  });

  const merged = mergeCloudSnapshot(guest, cloud);

  assert.deepEqual(
    merged.watchHistory.map((item) => [item.id, item.ep, item.lang, item.updatedAt]),
    [
      ["anime-a", 1, "sub", 20],
      ["anime-b", 4, "sub", 30],
    ]
  );
});

test("remote preferences and notification state are retained when present", () => {
  const guest = snapshot({ glass: { wallpaper: "sakura" } });
  const cloud = snapshot({
    glass: { wallpaper: "prism" },
    player: { playback: { defaultLang: "dub" } },
    notifications: { reminders: { "anime-a": true } },
  });

  const merged = mergeCloudSnapshot(guest, cloud);

  assert.deepEqual(merged.glass, { wallpaper: "prism" });
  assert.deepEqual(merged.player, { playback: { defaultLang: "dub" } });
  assert.deepEqual(merged.notifications, { reminders: { "anime-a": true } });
});

test("favorites from the guest profile are retained and unioned with cloud favorites", () => {
  const guest = snapshot({ profile: { favoriteIds: ["anime-a", "anime-b"] } });
  const cloud = snapshot({ profile: { favoriteIds: ["anime-b", "anime-c"] } });

  const merged = mergeCloudSnapshot(guest, cloud);

  assert.deepEqual(merged.profile.favoriteIds, ["anime-b", "anime-c"]);
});

test("first account may import a device guest snapshot", async () => {
  const { shouldImportLocalSnapshot } = await import("../../src/lib/cloudSyncModel");
  assert.equal(shouldImportLocalSnapshot(null, "user-a", false), true);
});

test("the same account can recover its local snapshot if its cloud row is absent", async () => {
  const { shouldImportLocalSnapshot } = await import("../../src/lib/cloudSyncModel");
  assert.equal(shouldImportLocalSnapshot("user-a", "user-a", false), true);
});

test("a new account cannot inherit another account's device data", async () => {
  const { shouldImportLocalSnapshot } = await import("../../src/lib/cloudSyncModel");
  assert.equal(shouldImportLocalSnapshot("user-a", "user-b", false), false);
});

test("an existing cloud snapshot is authoritative", async () => {
  const { shouldImportLocalSnapshot } = await import("../../src/lib/cloudSyncModel");
  assert.equal(shouldImportLocalSnapshot("user-a", "user-b", true), false);
});