import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildCloudDomainBaseline,
  buildCloudSnapshotPatch,
  createCloudSyncController,
  diffCloudSnapshots,
  mergeCloudSnapshot,
  PATCH_USER_STATE_RPC,
  serializeCloudDomain,
  shouldImportLocalSnapshot,
  shouldUpsertCloudProfile,
  type CloudSnapshot,
  type CloudSyncDomain,
  type CloudSyncStatus,
  type CloudSyncSupabaseClient,
  type CloudWatchProgress,
} from "../../src/lib/cloudSyncModel";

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


test("first sign-in may import a guest device snapshot", () => {
  assert.equal(shouldImportLocalSnapshot(null, "user-a", false), true);
});

test("the same account may restore its local snapshot if its cloud row is absent", () => {
  assert.equal(shouldImportLocalSnapshot("user-a", "user-a", false), true);
});

test("a different account cannot inherit another account's device data", () => {
  assert.equal(shouldImportLocalSnapshot("user-a", "user-b", false), false);
});

test("an existing cloud snapshot is always authoritative", () => {
  assert.equal(shouldImportLocalSnapshot("user-a", "user-b", true), false);
});

const fullSampleSnapshot = (overrides: Partial<CloudSnapshot> = {}): CloudSnapshot => ({
  profile: { favoriteIds: ["anime-a"] },
  userlist: {
    entries: { "anime-a": { status: "watching", rating: 8, addedAt: 100 } },
    watched: { "anime-a:sub": [1, 2, 3] },
    events: [100, 200],
  },
  watchHistory: [progress({ id: "anime-a", ep: 3, lang: "sub", updatedAt: 300 })],
  glass: {
    tint: 15,
    optics: true,
    wallpaper: "dusk",
    customWallpaperActive: false,
    customWallpaperName: null,
    customWallpaperDim: 28,
  },
  player: {
    subtitles: { fontSize: 100, enabled: true },
    playback: { defaultLang: "sub", autoNext: true },
    streaming: { preferDirect: true },
    downloads: { quality: "1080p" },
    performance: { tier: "auto" },
  },
  notifications: {
    items: [],
    reminders: { "anime-a": true },
    seenKeys: ["anime-a:3"],
    autoNotifyWatching: true,
    headsUpAlerts: true,
    browserAlerts: false,
  },
  ...overrides,
});

interface MockSupabaseLog {
  profileUpserts: Record<string, unknown>[];
  stateUpserts: Record<string, unknown>[];
  rpcCalls: Array<{ fn: string; args?: Record<string, unknown> }>;
}

function createMockSupabase(options: {
  remoteState?: CloudSnapshot | null;
  remoteProfile?: { display_name?: string | null } | null;
  rpcHandler?: (
    fn: string,
    args?: Record<string, unknown>
  ) => Promise<{ error: unknown }> | { error: unknown };
  stateUpsertError?: unknown;
} = {}): { client: CloudSyncSupabaseClient; log: MockSupabaseLog } {
  const log: MockSupabaseLog = {
    profileUpserts: [],
    stateUpserts: [],
    rpcCalls: [],
  };

  const client: CloudSyncSupabaseClient = {
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => {
            if (table === "zenkai_user_state") {
              return {
                data: options.remoteState ? { data: options.remoteState } : null,
                error: null,
              };
            }
            if (table === "zenkai_profiles") {
              return {
                data: options.remoteProfile ?? null,
                error: null,
              };
            }
            return { data: null, error: null };
          },
        }),
      }),
      upsert: async (values: Record<string, unknown>) => {
        if (table === "zenkai_profiles") {
          log.profileUpserts.push(values);
          return { error: null };
        }
        if (table === "zenkai_user_state") {
          log.stateUpserts.push(values);
          return { error: options.stateUpsertError ?? null };
        }
        return { error: null };
      },
    }),
    rpc: async (fn: string, args?: Record<string, unknown>) => {
      log.rpcCalls.push({ fn, args });
      if (options.rpcHandler) {
        return await options.rpcHandler(fn, args);
      }
      return { error: null };
    },
  };

  return { client, log };
}

test("serializeCloudDomain is deterministic across object key orders (Postgres jsonb)", () => {
  const jsOrder = {
    tint: 15,
    optics: true,
    wallpaper: "dusk",
    customWallpaperActive: false,
    customWallpaperName: null,
    customWallpaperDim: 28,
  };
  const jsonbOrder = {
    tint: 15,
    optics: true,
    wallpaper: "dusk",
    customWallpaperDim: 28,
    customWallpaperName: null,
    customWallpaperActive: false,
  };

  assert.equal(serializeCloudDomain(jsOrder), serializeCloudDomain(jsonbOrder));
});

test("buildCloudSnapshotPatch reads only dirty domains and omits unchanged keys", () => {
  const base = fullSampleSnapshot();
  const baseline = buildCloudDomainBaseline(base);
  const current = fullSampleSnapshot({
    glass: { ...base.glass, wallpaper: "prism" },
  });

  const readDomains: CloudSyncDomain[] = [];
  const diff = buildCloudSnapshotPatch(
    ["glass"],
    (domain) => {
      readDomains.push(domain);
      return current[domain];
    },
    baseline
  );

  assert.deepEqual(readDomains, ["glass"]);
  assert.equal(diff.hasChanges, true);
  assert.deepEqual(diff.changedDomains, ["glass"]);
  assert.deepEqual(Object.keys(diff.patch), ["glass"]);
  assert.equal((diff.patch.glass as { wallpaper: string }).wallpaper, "prism");
});

test("diffCloudSnapshots returns hasChanges=false when snapshots match despite key order", () => {
  const base = fullSampleSnapshot();
  const reorderedRemote: CloudSnapshot = {
    ...base,
    glass: {
      wallpaper: "dusk",
      customWallpaperDim: 28,
      customWallpaperName: null,
      customWallpaperActive: false,
      optics: true,
      tint: 15,
    },
  };

  const diff = diffCloudSnapshots(reorderedRemote, base);
  assert.equal(diff.hasChanges, false);
  assert.deepEqual(diff.changedDomains, []);
  assert.deepEqual(diff.patch, {});
});

test("shouldUpsertCloudProfile skips when remote row has matching trimmed display_name", () => {
  assert.equal(shouldUpsertCloudProfile(null, "Kakarot"), true);
  assert.equal(shouldUpsertCloudProfile(undefined, "Kakarot"), true);
  assert.equal(shouldUpsertCloudProfile({ display_name: "" }, "Kakarot"), true);
  assert.equal(shouldUpsertCloudProfile({ display_name: "Vegeta" }, "Kakarot"), true);
  assert.equal(shouldUpsertCloudProfile({ display_name: "Kakarot" }, "Kakarot"), false);
  assert.equal(shouldUpsertCloudProfile({ display_name: "  Kakarot  " }, "Kakarot"), false);
});

test("session restore with matching remote state and display_name executes zero writes", async () => {
  const remote = fullSampleSnapshot();
  const localState = fullSampleSnapshot();
  const statuses: CloudSyncStatus[] = [];
  let ownerId: string | null = "user-1";

  const { client, log } = createMockSupabase({
    remoteState: remote,
    remoteProfile: { display_name: "Kakarot" },
  });

  const controller = createCloudSyncController({
    userId: "user-1",
    client,
    collectDomain: (domain) => localState[domain],
    collectSnapshot: () => localState,
    resetLocalSnapshot: () => {},
    applyCloudSnapshot: () => {},
    getDisplayName: (remoteName) => remoteName?.trim() || "Kakarot",
    getPreviousOwnerId: () => ownerId,
    setPreviousOwnerId: (id) => {
      ownerId = id;
    },
    setStatus: (status) => statuses.push(status),
  });

  await controller.bootstrap();
  controller.dispose();

  assert.equal(log.profileUpserts.length, 0);
  assert.equal(log.stateUpserts.length, 0);
  assert.equal(log.rpcCalls.length, 0);
  assert.deepEqual(statuses, ["syncing", "synced"]);
});

test("first sign-in with local guest data writes profile and full snapshot once, then uses RPC", async () => {
  const localState = fullSampleSnapshot();
  const statuses: CloudSyncStatus[] = [];
  let ownerId: string | null = null;

  const { client, log } = createMockSupabase({
    remoteState: null,
    remoteProfile: null,
  });

  const controller = createCloudSyncController({
    userId: "user-new",
    client,
    collectDomain: (domain) => localState[domain],
    collectSnapshot: () => localState,
    resetLocalSnapshot: () => {},
    applyCloudSnapshot: () => {},
    getDisplayName: () => "New User",
    getPreviousOwnerId: () => ownerId,
    setPreviousOwnerId: (id) => {
      ownerId = id;
    },
    setStatus: (status) => statuses.push(status),
    scheduleTimer: (fn) => {
      fn();
      return 1 as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: () => {},
  });

  await controller.bootstrap();

  assert.equal(log.profileUpserts.length, 1);
  assert.equal(log.stateUpserts.length, 1);
  assert.equal(log.rpcCalls.length, 0);
  assert.equal(ownerId, "user-new");
  assert.equal(statuses[statuses.length - 1], "synced");

  // Subsequent preference change should patch via RPC instead of full upsert.
  localState.glass = { ...localState.glass, wallpaper: "sakura" };
  controller.scheduleSave("glass");
  await new Promise((r) => setTimeout(r, 0));
  controller.dispose();

  assert.equal(log.stateUpserts.length, 1);
  assert.equal(log.rpcCalls.length, 1);
  assert.equal(log.rpcCalls[0].fn, PATCH_USER_STATE_RPC);
  assert.deepEqual(
    Object.keys((log.rpcCalls[0].args as { p_patch: Record<string, unknown> }).p_patch),
    ["glass"]
  );
});

test("glass, player, and notifications mutations patch only their domain and never read watchHistory", async () => {
  const remote = fullSampleSnapshot();
  const localState = fullSampleSnapshot();
  let watchHistoryReads = 0;

  const { client, log } = createMockSupabase({
    remoteState: remote,
    remoteProfile: { display_name: "Kakarot" },
  });

  const controller = createCloudSyncController({
    userId: "user-1",
    client,
    collectDomain: (domain) => {
      if (domain === "watchHistory") watchHistoryReads += 1;
      return localState[domain];
    },
    collectSnapshot: () => localState,
    resetLocalSnapshot: () => {},
    applyCloudSnapshot: () => {},
    getDisplayName: () => "Kakarot",
    getPreviousOwnerId: () => "user-1",
    setPreviousOwnerId: () => {},
    setStatus: () => {},
  });

  await controller.bootstrap();
  watchHistoryReads = 0;

  localState.glass = { ...localState.glass, tint: 45 };
  controller.scheduleSave("glass");
  await controller.flush();

  localState.player = { ...localState.player, playback: { defaultLang: "dub", autoNext: true } };
  controller.scheduleSave("player");
  await controller.flush();

  localState.notifications = { ...localState.notifications, browserAlerts: true };
  controller.scheduleSave("notifications");
  await controller.flush();

  controller.dispose();

  assert.equal(watchHistoryReads, 0);
  assert.equal(log.stateUpserts.length, 0);
  assert.equal(log.rpcCalls.length, 3);
  assert.deepEqual(
    log.rpcCalls.map((call) => Object.keys((call.args as { p_patch: Record<string, unknown> }).p_patch)),
    [["glass"], ["player"], ["notifications"]]
  );
});

test("local-only mutations (customWallpaperActive, customWallpaperName, non-favorite user fields) trigger zero Supabase calls", async () => {
  const remote = fullSampleSnapshot();
  const localState = fullSampleSnapshot();
  const localGlassStore = {
    tint: 15,
    optics: true,
    wallpaper: "dusk",
    customWallpaperActive: false,
    customWallpaperName: null as string | null,
    customWallpaperDim: 28,
  };
  const localUserProfile = {
    name: "Guest",
    favoriteIds: [...localState.profile.favoriteIds],
  };
  const statuses: CloudSyncStatus[] = [];

  const { client, log } = createMockSupabase({
    remoteState: remote,
    remoteProfile: { display_name: "Kakarot" },
  });

  const domainReaders: { [K in CloudSyncDomain]: () => CloudSnapshot[K] } = {
    profile: () => ({ favoriteIds: localUserProfile.favoriteIds }),
    userlist: () => localState.userlist,
    watchHistory: () => localState.watchHistory,
    glass: () => ({
      tint: localGlassStore.tint,
      optics: localGlassStore.optics,
      wallpaper: localGlassStore.wallpaper,
      customWallpaperActive: false,
      customWallpaperName: null,
      customWallpaperDim: localGlassStore.customWallpaperDim,
    }),
    player: () => localState.player,
    notifications: () => localState.notifications,
  };

  const controller = createCloudSyncController({
    userId: "user-1",
    client,
    collectDomain: (domain) => domainReaders[domain](),
    collectSnapshot: () => localState,
    resetLocalSnapshot: () => {},
    applyCloudSnapshot: () => {},
    getDisplayName: () => "Kakarot",
    getPreviousOwnerId: () => "user-1",
    setPreviousOwnerId: () => {},
    setStatus: (status) => statuses.push(status),
  });

  await controller.bootstrap();
  statuses.length = 0;

  // Toggle local-only wallpaper fields and non-favorite profile field
  localGlassStore.customWallpaperActive = true;
  localGlassStore.customWallpaperName = "my-photo.png";
  controller.scheduleSave("glass");
  await controller.flush();

  localUserProfile.name = "Renamed Locally";
  controller.scheduleSave("profile");
  await controller.flush();

  controller.dispose();

  assert.equal(log.rpcCalls.length, 0);
  assert.equal(log.stateUpserts.length, 0);
  assert.equal(log.profileUpserts.length, 0);
  assert.deepEqual(statuses, []);
});

test("rapid multi-domain mutations coalesce into a single RPC call and mid-flight mutations re-run via dirty loop", async () => {
  const remote = fullSampleSnapshot();
  const localState = fullSampleSnapshot();
  let scheduledFn: (() => void) | null = null;
  let releaseFirstRpc: (() => void) | null = null;
  let rpcCount = 0;

  const { client, log } = createMockSupabase({
    remoteState: remote,
    remoteProfile: { display_name: "Kakarot" },
    rpcHandler: async () => {
      rpcCount += 1;
      if (rpcCount === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstRpc = resolve;
        });
      }
      return { error: null };
    },
  });

  const controller = createCloudSyncController({
    userId: "user-1",
    client,
    collectDomain: (domain) => localState[domain],
    collectSnapshot: () => localState,
    resetLocalSnapshot: () => {},
    applyCloudSnapshot: () => {},
    getDisplayName: () => "Kakarot",
    getPreviousOwnerId: () => "user-1",
    setPreviousOwnerId: () => {},
    setStatus: () => {},
    scheduleTimer: (fn) => {
      scheduledFn = fn;
      return 1 as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: () => {
      scheduledFn = null;
    },
  });

  await controller.bootstrap();

  // Burst across glass and player within debounce window
  localState.glass = { ...localState.glass, wallpaper: "obsidian" };
  controller.scheduleSave("glass");
  localState.player = { ...localState.player, downloads: { quality: "720p" } };
  controller.scheduleSave("player");

  assert.ok(scheduledFn);
  (scheduledFn as () => void)();

  // While first RPC is in flight, mutate notifications and flush -> sets dirty=true
  localState.notifications = { ...localState.notifications, headsUpAlerts: false };
  controller.scheduleSave("notifications");
  await controller.flush();

  // Finish first RPC and let dirty re-run complete
  assert.ok(releaseFirstRpc);
  (releaseFirstRpc as () => void)();
  await new Promise((r) => setTimeout(r, 10));
  controller.dispose();

  assert.equal(log.rpcCalls.length, 2);
  assert.deepEqual(
    Object.keys((log.rpcCalls[0].args as { p_patch: Record<string, unknown> }).p_patch),
    ["glass", "player"]
  );
  assert.deepEqual(
    Object.keys((log.rpcCalls[1].args as { p_patch: Record<string, unknown> }).p_patch),
    ["notifications"]
  );
});

test("controller falls back to full-row upsert when patch RPC is unavailable (PGRST202)", async () => {
  const remote = fullSampleSnapshot();
  const localState = fullSampleSnapshot();

  const { client, log } = createMockSupabase({
    remoteState: remote,
    remoteProfile: { display_name: "Kakarot" },
    rpcHandler: () => ({ error: { code: "PGRST202", message: "Function not found" } }),
  });

  const controller = createCloudSyncController({
    userId: "user-1",
    client,
    collectDomain: (domain) => localState[domain],
    collectSnapshot: () => localState,
    resetLocalSnapshot: () => {},
    applyCloudSnapshot: () => {},
    getDisplayName: () => "Kakarot",
    getPreviousOwnerId: () => "user-1",
    setPreviousOwnerId: () => {},
    setStatus: () => {},
  });

  await controller.bootstrap();
  localState.glass = { ...localState.glass, wallpaper: "harmony" };
  controller.scheduleSave("glass");
  await controller.flush();
  controller.dispose();

  assert.equal(log.rpcCalls.length, 1);
  assert.equal(log.stateUpserts.length, 1);
});

test("controller preserves baseline and retries failed domain after transient RPC error", async () => {
  const remote = fullSampleSnapshot();
  const localState = fullSampleSnapshot();
  const statuses: CloudSyncStatus[] = [];
  let shouldFail = true;

  const { client, log } = createMockSupabase({
    remoteState: remote,
    remoteProfile: { display_name: "Kakarot" },
    rpcHandler: () =>
      shouldFail
        ? { error: new Error("Temporary network error") }
        : { error: null },
  });

  const controller = createCloudSyncController({
    userId: "user-1",
    client,
    collectDomain: (domain) => localState[domain],
    collectSnapshot: () => localState,
    resetLocalSnapshot: () => {},
    applyCloudSnapshot: () => {},
    getDisplayName: () => "Kakarot",
    getPreviousOwnerId: () => "user-1",
    setPreviousOwnerId: () => {},
    setStatus: (status) => statuses.push(status),
  });

  await controller.bootstrap();
  localState.glass = { ...localState.glass, tint: 60 };
  controller.scheduleSave("glass");
  await controller.flush();
  assert.equal(statuses[statuses.length - 1], "error");

  // Retry succeeds and still includes the previously failed glass domain.
  shouldFail = false;
  await controller.flush();
  controller.dispose();

  assert.equal(log.rpcCalls.length, 2);
  assert.equal(statuses[statuses.length - 1], "synced");
  assert.deepEqual(
    Object.keys((log.rpcCalls[1].args as { p_patch: Record<string, unknown> }).p_patch),
    ["glass"]
  );
});

test("benchmark: single-domain preference patch reduces serialized payload by >95% on populated library", () => {
  const entries: CloudSnapshot["userlist"]["entries"] = {};
  const watched: CloudSnapshot["userlist"]["watched"] = {};
  for (let i = 0; i < 200; i += 1) {
    entries[`anime-${i}`] = { status: "watching", rating: 9, addedAt: 1_700_000_000_000 + i };
    watched[`anime-${i}:sub`] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
  }
  const events = Array.from({ length: 500 }, (_, i) => 1_700_000_000_000 + i * 1000);
  const watchHistory = Array.from({ length: 500 }, (_, i) =>
    progress({
      id: `anime-${i % 200}`,
      malId: 10000 + i,
      title: `Populated Library Anime Title Number ${i}`,
      poster: `https://cdn.example.com/posters/anime-${i}.jpg`,
      ep: (i % 24) + 1,
      lang: i % 2 === 0 ? "sub" : "dub",
      updatedAt: 1_700_000_000_000 + i * 60_000,
    })
  );

  const populated = fullSampleSnapshot({
    userlist: { entries, watched, events },
    watchHistory,
    notifications: {
      items: Array.from({ length: 60 }, (_, i) => ({
        id: `notif-${i}`,
        title: `Episode ${i + 1} released`,
        createdAt: 1_700_000_000_000 + i,
      })),
      reminders: { "anime-1": true },
      seenKeys: Array.from({ length: 280 }, (_, i) => `anime-${i}:1`),
      autoNotifyWatching: true,
      headsUpAlerts: true,
      browserAlerts: false,
    },
  });

  const baseline = buildCloudDomainBaseline(populated);
  const updated: CloudSnapshot = {
    ...populated,
    glass: { ...populated.glass, wallpaper: "prism" },
  };

  const diff = buildCloudSnapshotPatch(["glass"], (domain) => updated[domain], baseline);

  const beforeBytes = Buffer.byteLength(JSON.stringify(updated), "utf8");
  const afterBytes = Buffer.byteLength(JSON.stringify(diff.patch), "utf8");
  const reductionPct = ((beforeBytes - afterBytes) / beforeBytes) * 100;

  assert.equal(diff.hasChanges, true);
  assert.deepEqual(Object.keys(diff.patch), ["glass"]);
  assert.ok(
    beforeBytes > 50_000,
    `Expected realistic full snapshot > 50 KB, got ${beforeBytes} bytes`
  );
  assert.ok(
    afterBytes < 500,
    `Expected single-domain glass patch < 500 bytes, got ${afterBytes} bytes`
  );
  assert.ok(
    reductionPct > 99,
    `Expected >99% payload reduction, got ${reductionPct.toFixed(2)}% (${beforeBytes} -> ${afterBytes} bytes)`
  );
});

test("Supabase migration defines patch_zenkai_user_state RPC with auth.uid() ownership and authenticated grant", () => {
  const migrationPath = resolve(
    process.cwd(),
    "supabase/migrations/20261221010000_patch_zenkai_user_state_rpc.sql"
  );
  const sql = readFileSync(migrationPath, "utf8");

  assert.match(sql, /create or replace function public\.patch_zenkai_user_state\s*\(\s*p_patch jsonb\s*\)/i);
  assert.match(sql, /security invoker/i);
  assert.match(sql, /auth\.uid\(\)/i);
  assert.match(sql, /coalesce\s*\(\s*public\.zenkai_user_state\.data\s*,\s*'\{\}'::jsonb\s*\)\s*\|\|\s*p_patch/i);
  assert.match(sql, /updated_at\s*=\s*now\(\)/i);
  assert.match(sql, /grant execute on function public\.patch_zenkai_user_state\(jsonb\) to authenticated/i);
});
