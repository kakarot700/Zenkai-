import test from "node:test";
import assert from "node:assert/strict";
import { mergeCloudSnapshot, type CloudSnapshot } from "../../src/lib/cloudSyncModel";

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
    watchHistory: [{ id: "anime-a", ep: 2, lang: "sub", updatedAt: 20 }],
  });

  const merged = mergeCloudSnapshot(guest, null);

  assert.deepEqual(merged.userlist, guest.userlist);
  assert.deepEqual(merged.watchHistory, guest.watchHistory);
});

test("cloud state wins conflicts while guest-only list entries are preserved", () => {
  const guest = snapshot({
    userlist: {
      entries: {
        "anime-a": { status: "plan", rating: null, addedAt: 10 },
        "anime-local": { status: "watching", rating: 8, addedAt: 20 },
      },
      watched: { "anime-a:sub": [1], "anime-local:dub": [3] },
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

  const merged = mergeCloudSnapshot(guest, cloud);

  assert.equal(merged.userlist.entries["anime-a"].status, "completed");
  assert.deepEqual(merged.userlist.entries["anime-local"], guest.userlist.entries["anime-local"]);
  assert.deepEqual(merged.userlist.watched["anime-a:sub"], [1, 2]);
  assert.deepEqual(merged.userlist.watched["anime-local:dub"], [3]);
  assert.deepEqual(merged.userlist.events, [5, 10]);
});

test("watch history keeps the newest record for each episode/language", () => {
  const guest = snapshot({
    watchHistory: [
      { id: "anime-a", ep: 1, lang: "sub", updatedAt: 10 },
      { id: "anime-a", ep: 2, lang: "dub", updatedAt: 50 },
    ],
  });
  const cloud = snapshot({
    watchHistory: [
      { id: "anime-a", ep: 1, lang: "sub", updatedAt: 20 },
      { id: "anime-b", ep: 4, lang: "sub", updatedAt: 30 },
    ],
  });

  const merged = mergeCloudSnapshot(guest, cloud);

  assert.deepEqual(
    merged.watchHistory.map((item) => [item.id, item.ep, item.lang, item.updatedAt]),
    [
      ["anime-a", 2, "dub", 50],
      ["anime-b", 4, "sub", 30],
      ["anime-a", 1, "sub", 20],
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

  assert.deepEqual(merged.profile.favoriteIds, ["anime-a", "anime-b", "anime-c"]);
});
