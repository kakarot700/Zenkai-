import test from "node:test";
import assert from "node:assert/strict";
import {
  SyncClock,
  DriftPLL,
  electDeterministicHost,
  canPerformRoomAction,
  sanitizeNickname,
  sanitizePollText,
  sanitizeChatText,
  applyPollVote,
  tallyPollVotes,
  type WatchPartyParticipant,
  type WatchPartyPoll,
} from "../../src/lib/watchParty";
import {
  computeFogOfWarClipPath,
  HypeLdpBatcher,
  type HypeLdpBatchPayload,
} from "../../src/lib/hypeHeatmap";
import {
  PcmAudioRingBuffer,
  encodeWavFromPcm,
  ShardedJmdictStore,
  tokenizeJapaneseAsync,
} from "../../src/lib/immersionStudio";
import { queryJishoUpstream } from "../../src/server/jishoProxy";
import {
  computeFrameDHash64FromRgba,
  computeDHashHammingDistance,
  translateVideoFrame,
  clearTranslateFrameCache,
} from "../../src/lib/translateFrameLens";
import {
  isCacheableTranslateFrameResult,
  buildUncachedFallbackPayload,
  putMemoryCachedFrame,
  getMemoryCachedFrame,
  clearMemoryCachedFrames,
} from "../../src/server/translateFrame";
import {
  prepareAirPlayNativeHlsSwap,
  selectAudioOnlyHlsLevel,
  applyAudioOnlyTrackSelection,
  syncAndroidAudioForegroundService,
} from "../../src/lib/livingRoomEngine";
import {
  stripSpoilerMarkup,
  redactFutureEpisodeMentions,
  maskNextEpisodeTitle,
  maskEpisodeMetadataForSpoilerFree,
  buildPreviouslyOnRecap,
} from "../../src/lib/spoilerSafeRecap";
import {
  fetchEpisodeDiscussionPulse,
  mentionsFutureEpisodeInText,
  isAniListActivitySpoilerSafe,
} from "../../src/server/discussion";
import {
  classifyEpisodeFromMetadata,
  resolveUnifiedCanonNext,
} from "../../src/lib/canonRouter";
import { TvFocusScopeManager } from "../../src/lib/tvFocusEngine";
import {
  resolveExternalPlayerStreamUrl,
  openInExternalAndroidPlayer,
} from "../../src/lib/androidNativePolish";

test("Phase 5 Deliverable 1 — SyncClock NTP offset & DriftPLL deadband/nudge/seek", () => {
  const clock = new SyncClock();
  const sample = clock.recordExchange(1000, 1140, 1142, 1042);
  assert.ok(sample);
  assert.equal(sample.rttMs, 40);
  assert.equal(Math.round(sample.offsetMs), 120);
  assert.equal(Math.round(clock.getOffsetMs()), 120);

  const pll = new DriftPLL();
  const dead = pll.update({ localTime: 100.0, targetTime: 100.08, playing: true, baseRate: 1.0, nowMs: 1000 });
  assert.equal(dead.mode, "none");
  assert.equal(dead.playbackRate, 1.0);

  const nudge = pll.update({ localTime: 100.0, targetTime: 100.6, playing: true, baseRate: 1.0, nowMs: 1500 });
  assert.equal(nudge.mode, "rate");
  assert.ok(nudge.playbackRate > 1.0 && nudge.playbackRate <= 1.05);

  const seek = pll.update({ localTime: 100.0, targetTime: 103.0, playing: true, baseRate: 1.0, nowMs: 2000 });
  assert.equal(seek.mode, "seek");
  assert.equal(seek.targetTime, 103.0);
});

test("Phase 5 Deliverable 1 — deterministic host election, ACLs, sanitization, pollId & LDP batcher", async () => {
  const peers: WatchPartyParticipant[] = [
    { id: "peer-z", name: "Z", role: "guest", joinedAt: 200 },
    { id: "peer-b", name: "B", role: "guest", joinedAt: 100 },
    { id: "peer-a", name: "A", role: "guest", joinedAt: 100 },
  ];
  assert.equal(electDeterministicHost(peers)?.id, "peer-a");

  assert.equal(canPerformRoomAction("host", "host-only", "control-mode"), true);
  assert.equal(canPerformRoomAction("guest", "host-only", "control-mode"), false);
  assert.equal(canPerformRoomAction("guest", "democratic", "sync"), true);
  assert.equal(canPerformRoomAction("guest", "host-only", "poll-vote"), true);

  assert.equal(sanitizeNickname("  <b>Gojo</b>\u0007  "), "bGojo/b");
  assert.equal(sanitizePollText("  Next   ep?  "), "Next ep?");
  assert.equal(sanitizeChatText("Hello\u0000\nWorld"), "HelloWorld");

  const poll: WatchPartyPoll = {
    id: "poll-1",
    question: "Next episode?",
    options: [
      { id: "opt-1", label: "Ep 2" },
      { id: "opt-2", label: "Ep 3" },
    ],
    votes: {},
    createdBy: "Host",
    createdAt: Date.now(),
  };

  // Wrong pollId ignored
  const ignored = applyPollVote(poll, "voter-1", "opt-1", "wrong-poll-id");
  assert.equal(tallyPollVotes(ignored).totalVotes, 0);

  // Valid pollId + deduplication when switching vote
  const v1 = applyPollVote(poll, "voter-1", "opt-1", "poll-1");
  assert.equal(tallyPollVotes(v1).counts["opt-1"], 1);
  const v2 = applyPollVote(v1, "voter-1", "opt-2", "poll-1");
  assert.equal(tallyPollVotes(v2).counts["opt-1"], 0);
  assert.equal(tallyPollVotes(v2).counts["opt-2"], 1);

  assert.equal(computeFogOfWarClipPath(0), "inset(0 100% 0 0)");
  assert.equal(computeFogOfWarClipPath(0.35), "inset(0 65% 0 0)");
  assert.equal(computeFogOfWarClipPath(1), "inset(0 0% 0 0)");

  const flushed: HypeLdpBatchPayload[] = [];
  const batcher = new HypeLdpBatcher({
    epsilon: 2.0,
    random: () => 0.5, // zero Laplace noise for deterministic check
    flushTransport: async (payload) => {
      flushed.push(payload);
    },
  });
  batcher.enqueue("ep-1", 10, "rewind");
  batcher.enqueue("ep-1", 10, "hype-tap");
  batcher.enqueue("ep-1", 25, "screenshot");
  assert.equal(batcher.getPendingCount("ep-1"), 2);

  const res = await batcher.flush("ep-1");
  assert.equal(res.length, 1);
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].episodeKey, "ep-1");
  assert.equal(batcher.getPendingCount("ep-1"), 0);
});

test("Phase 5 Deliverable 2 — Immersion Studio v2 PCM WAV ring buffer, JMdict shard & Jisho proxy", async () => {
  const ring = new PcmAudioRingBuffer(16000, 15);
  const chunk = new Float32Array(16000);
  for (let i = 0; i < chunk.length; i += 1) {
    chunk[i] = Math.sin((2 * Math.PI * 440 * i) / 16000) * 0.5;
  }
  ring.push(chunk);
  const clip = ring.extractRecent(1);
  const t0 = performance.now();
  const wav = encodeWavFromPcm(clip, 16000);
  const elapsedMs = performance.now() - t0;

  assert.equal(wav.byteLength, 44 + clip.length * 2);
  assert.equal(String.fromCharCode(wav[0], wav[1], wav[2], wav[3]), "RIFF");
  assert.equal(String.fromCharCode(wav[8], wav[9], wav[10], wav[11]), "WAVE");
  assert.ok(elapsedMs < 50);

  const store = new ShardedJmdictStore();
  await store.putEntries([
    {
      word: "剣",
      reading: "けん",
      meanings: ["sword"],
      partOfSpeech: ["noun"],
      jlpt: "N3",
      source: "offline",
    },
  ]);
  const hit = await store.lookup("剣");
  assert.equal(hit?.reading, "けん");

  const tokens = await tokenizeJapaneseAsync("私はアニメを見ます");
  assert.ok(tokens.length > 2);

  const mockFetch = (async () =>
    new Response(
      JSON.stringify({
        data: [
          {
            slug: "剣",
            is_common: true,
            jlpt: ["jlpt-n3"],
            japanese: [{ word: "剣", reading: "けん" }],
            senses: [{ english_definitions: ["sword"], parts_of_speech: ["Noun"] }],
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    )) as unknown as typeof fetch;

  const result = await queryJishoUpstream("剣", { fetchImpl: mockFetch });
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].reading, "けん");
  assert.ok(result.entries[0].meanings.includes("sword"));
});

test("Phase 5 Deliverable 3 — Sign Lens v2 64-bit dHash, two-phase GET-then-POST & no empty cache poisoning", async () => {
  const rgbaA = new Uint8ClampedArray(9 * 8 * 4);
  const rgbaB = new Uint8ClampedArray(9 * 8 * 4);
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 9; x += 1) {
      const idx = (y * 9 + x) * 4;
      const lumA = x * 28;
      const lumB = (8 - x) * 28;
      rgbaA[idx] = lumA;
      rgbaA[idx + 1] = lumA;
      rgbaA[idx + 2] = lumA;
      rgbaA[idx + 3] = 255;
      rgbaB[idx] = lumB;
      rgbaB[idx + 1] = lumB;
      rgbaB[idx + 2] = lumB;
      rgbaB[idx + 3] = 255;
    }
  }
  const hashA = computeFrameDHash64FromRgba(rgbaA);
  const hashB = computeFrameDHash64FromRgba(rgbaB);
  assert.equal(hashA.length, 16);
  assert.equal(computeDHashHammingDistance(hashA, hashA), 0);
  assert.equal(computeDHashHammingDistance(hashA, hashB), 64);

  clearMemoryCachedFrames();
  const emptyFallback = buildUncachedFallbackPayload({
    cacheKey: "k1",
    hash: "abcdef1234567890",
    targetLang: "en",
  });
  assert.equal(isCacheableTranslateFrameResult(emptyFallback), false);
  assert.equal(putMemoryCachedFrame("abcdef1234567890", "en", emptyFallback), false);
  assert.equal(getMemoryCachedFrame("abcdef1234567890", "en"), null);

  const validHit = {
    cacheKey: "k2",
    hash: "abcdef1234567890",
    cached: false,
    source: "vision-api" as const,
    targetLang: "en",
    overlays: [
      {
        id: "ov-1",
        originalText: "立入禁止",
        translatedText: "Keep Out",
        confidence: 0.95,
        box: { x: 0.2, y: 0.2, width: 0.3, height: 0.1 },
      },
    ],
  };
  assert.equal(isCacheableTranslateFrameResult(validHit), true);
  assert.equal(putMemoryCachedFrame("abcdef1234567890", "en", validHit), true);
  assert.equal(getMemoryCachedFrame("abcdef1234567890", "en")?.overlays.length, 1);

  // Client two-phase GET hit skips POST
  clearTranslateFrameCache();
  let callCount = 0;
  const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    callCount += 1;
    const method = init?.method || "GET";
    if (method === "GET") {
      return new Response(
        JSON.stringify({
          cached: true,
          source: "edge-cache",
          overlays: validHit.overlays,
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    throw new Error("POST should not be called on GET cache hit");
  }) as unknown as typeof fetch;

  const res = await translateVideoFrame({
    dataUrl: "data:image/jpeg;base64,AAAA",
    cacheKey: "lens:ep1:10:en:abcdef1234567890",
    dHash64: "abcdef1234567890",
    targetLang: "en",
    fetchFn: mockFetch,
  });
  assert.equal(res.overlays.length, 1);
  assert.equal(res.overlays[0].translatedText, "Keep Out");
  assert.equal(callCount, 1);
});

test("Phase 5 Deliverable 4 — LivingRoom AirPlay hot-swap, Audio-Only track selection & Android service", () => {
  let destroyed = false;
  const video = {
    src: "",
    currentTime: 142.5,
    paused: false,
    ended: false,
    playbackRate: 1,
    readyState: 1,
    play: () => Promise.resolve(),
  } as unknown as HTMLVideoElement;

  const plan = prepareAirPlayNativeHlsSwap({
    video,
    hls: {
      currentLevel: -1,
      autoLevelCapping: -1,
      destroy: () => {
        destroyed = true;
      },
    },
    nativeHlsUrl: "https://cdn.example.com/master.m3u8",
  });
  assert.equal(plan.swapped, true);
  assert.equal(destroyed, true);
  assert.equal(video.src, "https://cdn.example.com/master.m3u8");
  assert.equal(plan.previousTime, 142.5);

  const levels = [
    { height: 1080, bitrate: 4500000, videoCodec: "avc1" },
    { height: 360, bitrate: 600000, videoCodec: "avc1" },
    { height: 0, bitrate: 128000, audioCodec: "mp4a.40.2" },
  ];
  const sel = selectAudioOnlyHlsLevel(levels);
  assert.equal(sel.levelIndex, 2);
  assert.equal(sel.isTrueAudioOnly, true);

  const hls = { levels, currentLevel: -1, autoLevelCapping: -1 };
  applyAudioOnlyTrackSelection(hls, true);
  assert.equal(hls.currentLevel, 2);
  assert.equal(hls.autoLevelCapping, 2);

  applyAudioOnlyTrackSelection(hls, false);
  assert.equal(hls.currentLevel, -1);
  assert.equal(hls.autoLevelCapping, -1);

  let serviceArgs: [boolean, string] | null = null;
  const ok = syncAndroidAudioForegroundService(true, "Frieren · Ep 1", {
    ZenkaiPipBridge: {
      setAudioOnlyForegroundService: (active: boolean, title: string) => {
        serviceArgs = [active, title];
      },
    },
  } as unknown as Window);
  assert.equal(ok, true);
  assert.deepEqual(serviceArgs, [true, "Frieren · Ep 1"]);
});

test("Phase 5 Deliverable 5 — Zero-Leak spoilers, discussion filter & unified canon router", async () => {
  assert.equal(stripSpoilerMarkup("Hero >!dies in finale!< here"), "Hero [spoiler redacted] here");
  assert.equal(redactFutureEpisodeMentions("See Episode 15 and Ep 10", 12), "See [upcoming episode] and Ep 10");
  assert.equal(maskNextEpisodeTitle(13, "The Betrayal of Gojo", 12, true), "Episode 13");
  assert.equal(maskNextEpisodeTitle(12, "Current Ep Title", 12, true), "Current Ep Title");

  const masked = maskEpisodeMetadataForSpoilerFree(
    { number: 14, title: "Final Boss Revealed", image: "https://img/14.jpg", description: "Secret" },
    12,
    true
  );
  assert.equal(masked.spoilerMasked, true);
  assert.equal(masked.title, "Episode 14");
  assert.equal(masked.image, null);

  const recap = buildPreviouslyOnRecap(
    {
      seriesId: "s1",
      seriesTitle: "Test Anime",
      episodes: [
        {
          episode: 1,
          title: "Start",
          summary: "Foreshadows Episode 10 >!twist!<",
          keyEvents: [{ episode: 1, text: "Event before Ep 9", importance: "major" }],
        },
        { episode: 2, title: "Current Ep", summary: "Should not appear", keyEvents: [] },
      ],
      characters: [],
    },
    2
  );
  assert.equal(recap.entries.length, 1);
  assert.equal(recap.entries[0].summary, "Foreshadows [upcoming episode] [spoiler redacted]");

  assert.equal(mentionsFutureEpisodeInText("Frieren Episode 15 Discussion", 12), true);
  assert.equal(mentionsFutureEpisodeInText("Frieren Episode 12 Discussion", 12), false);
  assert.equal(isAniListActivitySpoilerSafe({ status: "watched episode", progress: "14" }, 12), false);
  assert.equal(isAniListActivitySpoilerSafe({ status: "completed", progress: "" }, 12), false);
  assert.equal(isAniListActivitySpoilerSafe({ status: "watched episode", progress: "12" }, 12), true);

  const mockFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("reddit.com")) {
      return new Response(
        JSON.stringify({
          data: {
            children: [
              {
                data: {
                  id: "r1",
                  title: "Show Episode 12 Discussion",
                  permalink: "/r/anime/comments/r1/ep12/",
                  score: 500,
                  num_comments: 200,
                },
              },
              {
                data: {
                  id: "r2",
                  title: "Show Episode 18 Finale Discussion",
                  permalink: "/r/anime/comments/r2/ep18/",
                  score: 900,
                  num_comments: 400,
                },
              },
            ],
          },
        }),
        { status: 200 }
      );
    }
    return new Response(
      JSON.stringify({
        data: {
          Media: { id: 100 },
          Page: {
            activities: [
              { id: 1, status: "watched episode", progress: "18", user: { name: "SpoilerUser" } },
              { id: 2, status: "completed", progress: "", user: { name: "FinishedUser" } },
              { id: 3, status: "watched episode", progress: "11", user: { name: "SafeUser" } },
            ],
          },
        },
      }),
      { status: 200 }
    );
  }) as unknown as typeof fetch;

  const payload = await fetchEpisodeDiscussionPulse({
    title: "Show",
    episode: 12,
    anilistId: 100,
    fetchImpl: mockFetch,
  });
  assert.equal(payload.redditThreads.length, 1);
  assert.equal(payload.redditThreads[0].id, "r1");
  assert.equal(payload.anilistActivity.length, 1);
  assert.equal(payload.anilistActivity[0].userName, "SafeUser");

  assert.equal(classifyEpisodeFromMetadata({ id: "1", number: 1, title: "Total Recap Special" }), "recap");
  assert.equal(classifyEpisodeFromMetadata({ id: "2", number: 2, title: "Beach Episode", isFiller: true }), "filler");

  const movie = resolveUnifiedCanonNext([{ id: "m1", number: 1, title: "Movie" }], 1, { skipFiller: true });
  assert.equal(movie.reason, "single-episode-movie");
  assert.equal(movie.nextEpisode, null);

  const list = [
    { id: "e1", number: 1, title: "Canon 1" },
    { id: "e2", number: 2, title: "Filler", isFiller: true },
    { id: "e3", number: 3, title: "Recap", isRecap: true },
    { id: "e4", number: 4, title: "Canon 4" },
  ];
  const skipped = resolveUnifiedCanonNext(list, 1, { skipFiller: true, includeRecap: false });
  assert.equal(skipped.reason, "skipped-filler");
  assert.equal(skipped.nextEpisode?.number, 4);
  assert.deepEqual(skipped.skippedEpisodes, [2, 3]);

  const tail = resolveUnifiedCanonNext(
    [
      { id: "e1", number: 1, title: "Canon Finale" },
      { id: "e2", number: 2, title: "Filler 1", isFiller: true },
    ],
    1,
    { skipFiller: true }
  );
  assert.equal(tail.reason, "all-remaining-filler");
  assert.equal(tail.nextEpisode, null);
  assert.ok(tail.advisory?.includes("canon complete"));
});

test("Phase 5 Deliverable 6 — 4-State TV Focus Scope Engine & External Player handoff", async () => {
  const mgr = new TvFocusScopeManager();
  assert.equal(mgr.getActiveScope(), "stage");
  mgr.pushScope("hud");
  assert.equal(mgr.getActiveScope(), "hud");
  mgr.pushScope("drawer");
  assert.equal(mgr.getActiveScope(), "drawer");
  mgr.pushScope("modal");
  assert.equal(mgr.getActiveScope(), "modal");

  const dismissed: string[] = [];
  const handled = mgr.handleKeyDown(
    { key: "Escape", preventDefault: () => undefined, stopPropagation: () => undefined },
    { onDismissScope: (s) => dismissed.push(s) }
  );
  assert.equal(handled, true);
  assert.deepEqual(dismissed, ["modal"]);
  assert.equal(mgr.getActiveScope(), "drawer");

  const fakeWin = {
    __ZENKAI_LOCAL_PROXY__: { baseUrl: "http://127.0.0.1:41234", token: "tok123" },
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "android",
      Plugins: {
        ZenkaiNativePolish: {
          openExternalPlayer: async () => ({
            launched: true,
            package: "com.mxtech.videoplayer.pro",
            returnedPositionMs: 425000,
          }),
        },
      },
    },
  };

  const resolved = resolveExternalPlayerStreamUrl("/api/media?url=https%3A%2F%2Fcdn%2F1.m3u8", fakeWin);
  assert.equal(resolved, "http://127.0.0.1:41234/api/media?url=https%3A%2F%2Fcdn%2F1.m3u8&token=tok123");

  const res = await openInExternalAndroidPlayer(
    {
      url: "/api/media?url=https%3A%2F%2Fcdn%2F1.m3u8",
      title: "Episode 1",
      preferredPackage: "com.mxtech.videoplayer.pro",
      positionMs: 120000,
      returnResult: true,
    },
    fakeWin
  );
  assert.equal(res.ok, true);
  assert.equal(res.returnedPositionMs, 425000);
  assert.equal(res.package, "com.mxtech.videoplayer.pro");
});
