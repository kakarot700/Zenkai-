import test from "node:test";
import assert from "node:assert/strict";
import {
  applyPollVote,
  canControlPlayback,
  createWatchPartySession,
  enqueuePartyItem,
  popNextPartyQueueItem,
  removePartyQueueItem,
  sanitizeChatText,
  tallyPollVotes,
  type WatchPartyPoll,
  type WatchPartyQueueItem,
} from "../../src/lib/watchParty";
import { fetchEpisodeDiscussionPulse } from "../../src/server/discussion";
import { mergeCloudSnapshot, type CloudSnapshot } from "../../src/lib/cloudSyncModel";
import useBookmarks, { formatBookmarkTimestamp } from "../../src/lib/bookmarks";
import {
  createDeviceHandoffController,
  formatRemoteCommandLabel,
  isCommandForDevice,
} from "../../src/lib/deviceHandoff";
import {
  getRemotePlaybackCapability,
  promptRemotePlayback,
} from "../../src/lib/remotePlayback";
import {
  captureReactionLoop,
  detectSupportedReactionLoopMime,
} from "../../src/lib/quoteCardMaker";
import { translateSubtitleCues } from "../../src/server/subtitleTranslate";
import { translateSubtitlesWithCache } from "../../src/lib/subtitleTranslate";
import {
  consumeAndroidPendingDeepLink,
  isExternalPlayerSupported,
  openInExternalAndroidPlayer,
  syncAndroidWidgetAndShortcuts,
} from "../../src/lib/androidNativePolish";

// ── Feature 1: Anime Club Mode (Watch Party) ──────────────────

test("Anime Club Mode: host-only vs democratic playback control permissions", () => {
  assert.equal(canControlPlayback("host", "host-only"), true);
  assert.equal(canControlPlayback("guest", "host-only"), false);
  assert.equal(canControlPlayback("guest", "democratic"), true);
  assert.equal(canControlPlayback("host", "democratic"), true);
});

test("Anime Club Mode: shared Up-Next queue enqueue, deduplicate, remove, and pop", () => {
  const ep2: WatchPartyQueueItem = {
    id: "q1",
    animeId: "al-1",
    animeTitle: "Frieren",
    episodeNumber: 2,
    addedBy: "Host",
    addedAt: 1000,
  };
  const ep3: WatchPartyQueueItem = {
    id: "q2",
    animeId: "al-1",
    animeTitle: "Frieren",
    episodeNumber: 3,
    addedBy: "Guest",
    addedAt: 2000,
  };

  const q1 = enqueuePartyItem([], ep2);
  assert.equal(q1.length, 1);

  // Duplicate animeId + episodeNumber is ignored
  const qDup = enqueuePartyItem(q1, { ...ep2, id: "q1-dup" });
  assert.equal(qDup.length, 1);

  const q2 = enqueuePartyItem(q1, ep3);
  assert.equal(q2.length, 2);

  const popped = popNextPartyQueueItem(q2);
  assert.equal(popped.next?.episodeNumber, 2);
  assert.equal(popped.rest.length, 1);
  assert.equal(popped.rest[0].episodeNumber, 3);

  const afterRemove = removePartyQueueItem(q2, "q1");
  assert.equal(afterRemove.length, 1);
  assert.equal(afterRemove[0].id, "q2");
});

test("Anime Club Mode: chat sanitization and poll voting/tallying", () => {
  assert.equal(sanitizeChatText("  hello   world \n  "), "hello world");
  assert.equal(sanitizeChatText("a".repeat(300)).length, 220);

  const poll: WatchPartyPoll = {
    id: "poll-1",
    question: "What next?",
    createdBy: "Host",
    createdAt: 1000,
    options: [
      { id: "opt-a", label: "Episode 2" },
      { id: "opt-b", label: "Movie" },
    ],
    votes: {},
  };

  const p1 = applyPollVote(poll, "voter-1", "opt-a");
  const p2 = applyPollVote(p1, "voter-2", "opt-b");
  const p3 = applyPollVote(p2, "voter-2", "opt-a"); // vote change

  const tally = tallyPollVotes(p3);
  assert.equal(tally.totalVotes, 2);
  assert.equal(tally.counts["opt-a"], 2);
  assert.equal(tally.counts["opt-b"], 0);
  assert.equal(tally.leaderOptionId, "opt-a");
});

test("Anime Club Mode: watchParty session emits local chat & control mode cleanly without Supabase", () => {
  const receivedChats: string[] = [];
  const session = createWatchPartySession({
    roomCode: "CLUB01",
    participantName: "Host",
    role: "host",
    onStatusChange: () => {},
    onParticipantsChange: () => {},
    onRemoteSync: () => {},
    onReaction: () => {},
    onChatMessage: (m) => receivedChats.push(m.text),
  });

  session.sendChatMessage("  Ready for ep 2!  ");
  assert.deepEqual(receivedChats, ["Ready for ep 2!"]);
  session.disconnect();
});

// ── Feature 2: Episode Discussion Pulse + Personal Bookmarks ──

test("Episode Discussion Pulse: aggregates r/anime threads and AniList activity with URL sanitization", async () => {
  const mockFetch = async (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("reddit.com")) {
      return new Response(
        JSON.stringify({
          data: {
            children: [
              {
                data: {
                  id: "abc123",
                  title: "Frieren - Episode 1 discussion",
                  permalink: "/r/anime/comments/abc123/frieren_episode_1_discussion/",
                  score: 4200,
                  num_comments: 950,
                  author: "AutoLovepon",
                  created_utc: 1700000000,
                },
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({
        data: {
          Media: { id: 154587 },
          Page: {
            activities: [
              {
                id: 99,
                status: "watched episode",
                progress: "1",
                likeCount: 14,
                replyCount: 3,
                createdAt: 1700000100,
                siteUrl: "https://anilist.co/activity/99",
                user: { name: "Himmel" },
              },
            ],
          },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };

  const payload = await fetchEpisodeDiscussionPulse({
    title: "Frieren",
    episode: 1,
    malId: 52991,
    fetchImpl: mockFetch as unknown as typeof fetch,
  });

  assert.equal(payload.redditThreads.length, 1);
  assert.equal(payload.redditThreads[0].score, 4200);
  assert.ok(payload.redditThreads[0].url.startsWith("https://www.reddit.com/"));
  assert.equal(payload.anilistActivity.length, 1);
  assert.equal(payload.anilistActivity[0].userName, "Himmel");
  assert.equal(payload.degraded, false);
});

test("Episode Discussion Pulse: degrades gracefully when upstreams fail or rate-limit", async () => {
  const failingFetch = async (): Promise<Response> =>
    new Response("Too Many Requests", { status: 429 });

  const payload = await fetchEpisodeDiscussionPulse({
    title: "Frieren",
    episode: 2,
    malId: 52991,
    fetchImpl: failingFetch as unknown as typeof fetch,
  });

  assert.equal(payload.redditThreads.length, 0);
  assert.equal(payload.anilistActivity.length, 0);
  assert.equal(payload.degraded, true);
});

test("Personal Timestamped Bookmarks: store CRUD and cloudSyncModel merge", () => {
  useBookmarks.getState().reset();
  const created = useBookmarks.getState().addBookmark({
    animeId: "al-1",
    episodeNumber: 1,
    timestampSec: 125.6,
    note: "Meteor shower scene",
  });
  assert.equal(created.timestampSec, 125);
  assert.equal(formatBookmarkTimestamp(125.6), "2:05");
  assert.equal(useBookmarks.getState().items.length, 1);

  const baseSnap = (overrides: Partial<CloudSnapshot> = {}): CloudSnapshot => ({
    userlist: { entries: {}, watched: {}, events: [] },
    profile: { favoriteIds: [] },
    watchHistory: [],
    glass: null,
    player: null,
    notifications: null,
    ...overrides,
  });

  const localSnap = baseSnap({
    bookmarks: [created],
  });
  const cloudSnap = baseSnap({
    bookmarks: [
      {
        id: "bm-cloud-1",
        animeId: "al-1",
        episodeNumber: 1,
        timestampSec: 300,
        note: "Cloud note",
        createdAt: 5000,
      },
    ],
  });

  // First sign-in merges local into null cloud
  const firstMerge = mergeCloudSnapshot(localSnap, null);
  assert.equal(firstMerge.bookmarks?.length, 1);

  // Existing account trusts cloud state
  const existingMerge = mergeCloudSnapshot(localSnap, cloudSnap);
  assert.equal(existingMerge.bookmarks?.length, 1);
  assert.equal(existingMerge.bookmarks?.[0].id, "bm-cloud-1");

  useBookmarks.getState().removeBookmark(created.id);
  assert.equal(useBookmarks.getState().items.length, 0);
});

// ── Feature 3: Companion TV Remote + AirPlay / Remote Playback ──

test("Companion Remote: device target matching, label formatting, and controller local send", () => {
  const cmd = {
    id: "c1",
    senderDeviceId: "phone-1",
    senderName: "Pixel Phone",
    targetDeviceId: "tv-1",
    type: "seek-delta" as const,
    value: 15,
    sentAt: Date.now(),
  };

  assert.equal(isCommandForDevice(cmd, "tv-1"), true);
  assert.equal(isCommandForDevice(cmd, "phone-1"), false);
  assert.equal(isCommandForDevice({ ...cmd, targetDeviceId: "*" }, "tv-2"), true);
  assert.equal(formatRemoteCommandLabel(cmd), "Remote: +15s");
  assert.equal(
    formatRemoteCommandLabel({ ...cmd, type: "skip-intro", value: undefined }),
    "Remote: Skip Intro"
  );

  const ctrl = createDeviceHandoffController({
    userId: null,
    onRemotePresences: () => {},
  });
  const sent = ctrl.sendRemoteCommand({ type: "toggle-play", targetDeviceId: "*" });
  assert.ok(sent);
  assert.equal(sent.type, "toggle-play");
  assert.equal(sent.targetDeviceId, "*");
  ctrl.stop();
});

test("Remote Playback: detects Safari AirPlay, W3C Remote Playback, and unsupported browsers", async () => {
  assert.equal(getRemotePlaybackCapability(null).supported, false);

  let airplayCalled = false;
  const airplayVideo = {
    webkitShowPlaybackTargetPicker: () => {
      airplayCalled = true;
    },
  } as unknown as HTMLVideoElement;
  const airplayCap = getRemotePlaybackCapability(airplayVideo);
  assert.equal(airplayCap.supported, true);
  assert.equal(airplayCap.kind, "airplay");
  const airplayRes = await promptRemotePlayback(airplayVideo);
  assert.equal(airplayRes.ok, true);
  assert.equal(airplayCalled, true);

  let w3cPrompted = false;
  const w3cVideo = {
    remote: {
      prompt: async () => {
        w3cPrompted = true;
      },
    },
  } as unknown as HTMLVideoElement;
  const w3cCap = getRemotePlaybackCapability(w3cVideo);
  assert.equal(w3cCap.supported, true);
  assert.equal(w3cCap.kind, "remote-playback");
  const w3cRes = await promptRemotePlayback(w3cVideo);
  assert.equal(w3cRes.ok, true);
  assert.equal(w3cPrompted, true);
});

// ── Feature 4: Quote Card Maker + Live Subtitle Auto-Translation ──

test("Quote Card Maker: reaction loop gracefully reports unsupported when MediaRecorder is absent", async () => {
  assert.equal(detectSupportedReactionLoopMime(), null);
  const res = await captureReactionLoop(
    {
      video: null,
      quoteText: "Nice quote",
      animeTitle: "Frieren",
      episodeLabel: "Episode 1",
      timestampSec: 42,
    },
    { durationSec: 4 }
  );
  assert.equal(res.ok, false);
  assert.ok(res.fallbackReason && res.fallbackReason.length > 0);
});

test("Subtitle Auto-Translation: server helper translates batches & client caches replay", async () => {
  const mockServerFetch = async (): Promise<Response> =>
    new Response(
      JSON.stringify({
        translatedText: "Hola mundo\n[[[ZK_CUE]]]\nAdios",
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );

  const serverRes = await translateSubtitleCues(
    {
      episodeId: "ep-1",
      targetLang: "es",
      cues: [
        { start: 0, end: 2, text: "Hello world" },
        { start: 3, end: 5, text: "Goodbye" },
      ],
    },
    { TRANSLATE_API_URL: "https://translate.example/translate" },
    mockServerFetch as unknown as typeof fetch
  );
  assert.equal(serverRes.degraded, false);
  assert.deepEqual(
    serverRes.cues.map((c) => c.text),
    ["Hola mundo", "Adios"]
  );

  // Client cache hit test
  let networkCalls = 0;
  const mockClientFetch = async (): Promise<Response> => {
    networkCalls += 1;
    return new Response(
      JSON.stringify({
        episodeId: "ep-cache-test",
        targetLang: "es",
        cues: [{ start: 1, end: 3, text: "Hola" }],
        degraded: false,
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };

  const first = await translateSubtitlesWithCache({
    episodeId: "ep-cache-test",
    targetLang: "es",
    cues: [{ start: 1, end: 3, text: "Hello" }],
    fetchImpl: mockClientFetch as unknown as typeof fetch,
  });
  assert.equal(first.fromCache, false);
  assert.equal(first.cues[0].text, "Hola");
  assert.equal(networkCalls, 1);

  const second = await translateSubtitlesWithCache({
    episodeId: "ep-cache-test",
    targetLang: "es",
    cues: [{ start: 1, end: 3, text: "Hello" }],
    fetchImpl: mockClientFetch as unknown as typeof fetch,
  });
  assert.equal(second.fromCache, true);
  assert.equal(second.cues[0].text, "Hola");
  assert.equal(networkCalls, 1);
});

// ── Feature 5: Android Native Polish Web Bridge ───────────────

test("Android Native Polish bridge: hidden on web, active on Capacitor Android", async () => {
  assert.equal(isExternalPlayerSupported({}), false);

  let syncedPayload: unknown = null;
  let launchedPkg = "";
  const androidWin = {
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "android",
      Plugins: {
        ZenkaiNativePolish: {
          syncWidgetState: async (payload: unknown) => {
            syncedPayload = payload;
            return { synced: true };
          },
          openExternalPlayer: async (payload: { preferredPackage?: string }) => {
            launchedPkg = payload.preferredPackage ?? "";
            return { launched: true };
          },
          consumePendingDeepLink: async () => ({ route: "/watch/al-1/2?ep=2&lang=sub" }),
        },
      },
    },
  };

  assert.equal(isExternalPlayerSupported(androidWin), true);
  const synced = await syncAndroidWidgetAndShortcuts(
    [{ title: "Frieren", subtitle: "Ep 2", route: "/watch/al-1/2" }],
    [],
    androidWin
  );
  assert.equal(synced, true);
  assert.ok(syncedPayload !== null);

  const launchRes = await openInExternalAndroidPlayer(
    {
      url: "https://cdn.example/stream.m3u8",
      title: "Frieren Ep 2",
      preferredPackage: "is.xyz.mpv",
    },
    androidWin
  );
  assert.equal(launchRes.ok, true);
  assert.equal(launchedPkg, "is.xyz.mpv");

  const deepLink = await consumeAndroidPendingDeepLink(androidWin);
  assert.equal(deepLink, "/watch/al-1/2?ep=2&lang=sub");
});
