import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  indexCompletedDownload,
  loadOfflineEpisodePlayback,
  updateOfflineEpisodeSkipMarkers,
  useOfflineVaultStore,
} from "../../src/lib/offlineVault";
import {
  clearMasterManifestCache,
  getCachedMasterManifest,
  MASTER_MANIFEST_CACHE_TTL_MS,
  seedActivePlayerManifest,
  unwrapRelayedPlaylistUrl,
} from "../../src/lib/hlsManifestCache";
import {
  buildNextFailedDirectIds,
  filterAvailableBackups,
  isTimeBuffered,
  kickHlsSeekLoad,
  resolveInitialStartPosition,
  shouldKickHlsSeekLoad,
  shouldTriggerSeekRecoveryReload,
} from "../../src/lib/hlsRecovery";
import { createStallWatchdog, type StallWatchdogScheduler } from "../../src/lib/stallWatchdog";
import { buildHlsConfig } from "../../src/lib/hlsConfig";
import {
  computeDrsTargetDimensions,
  formatHyperResControlsStatus,
  formatHyperResTelemetryHud,
} from "../../src/lib/anime4kPresets";

describe("Mobile Audit Regression Tests (PR #93)", () => {
  beforeEach(() => {
    useOfflineVaultStore.setState({
      entries: {},
      autoDeleteAfterWatching: false,
    });
    clearMasterManifestCache();
  });

  describe("Bug 1 — Offline Vault immediate persistence & AniSkip patching", () => {
    it("immediately indexes completed downloads and supports async AniSkip marker enrichment", async () => {
      const blob = new Blob([new Uint8Array(2048)], { type: "video/mp4" });
      const rec = await indexCompletedDownload({
        showId: "audit-show-1",
        title: "Solo Leveling",
        poster: "https://cdn.example.com/solo.jpg",
        ep: 1,
        lang: "sub",
        malId: 52299,
        fileName: "solo-ep1.mp4",
        bytes: 2048,
        height: 1080,
        blob,
        subtitles: [
          {
            label: "English",
            lang: "en",
            vtt: "WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nArise.",
          },
        ],
      });

      const stored = useOfflineVaultStore.getState().entries[rec.id];
      assert.ok(stored, "record must be immediately visible in offlineVault store");
      assert.equal(stored.poster, "https://cdn.example.com/solo.jpg");
      assert.equal(stored.skipMarkers.length, 0);

      // Enrich AniSkip markers in the background without losing record or playback blob
      updateOfflineEpisodeSkipMarkers(rec.id, [
        { type: "op", start: 85, end: 175, label: "Skip Opening", source: "aniskip" },
      ]);
      const enriched = useOfflineVaultStore.getState().entries[rec.id];
      assert.equal(enriched?.skipMarkers.length, 1);
      assert.equal(enriched?.skipMarkers[0].start, 85);

      const playback = await loadOfflineEpisodePlayback(enriched!);
      assert.ok(playback, "in-memory blob fallback must resolve immediately for 1-tap offline playback");
      playback.cleanup();
    });
  });

  describe("Bug 2 — Synchronous active-player quality & duration seeding", () => {
    it("uses a 45-minute manifest cache TTL and unwraps relayed playlist URLs", () => {
      assert.ok(
        MASTER_MANIFEST_CACHE_TTL_MS >= 45 * 60_000,
        "manifest cache TTL should survive a full episode playback session"
      );
      const raw = "https://cdn.example.com/stream/master.m3u8?token=abc";
      const relayed = `https://app.example.com/api/media?u=${encodeURIComponent(raw)}`;
      assert.equal(unwrapRelayedPlaylistUrl(relayed), raw);
      assert.equal(unwrapRelayedPlaylistUrl(raw), raw);
    });

    it("seeds multi-variant and single-rendition streams from active player into hlsManifestCache", () => {
      const now = 1_750_000_000_000;
      const multiUrl = "https://cdn.example.com/multi/master.m3u8";
      const seededMulti = seedActivePlayerManifest({
        playlistUrl: multiUrl,
        levels: [
          { url: "https://cdn.example.com/multi/720.m3u8", height: 720, bitrate: 2_400_000 },
          { url: "https://cdn.example.com/multi/1080.m3u8", height: 1080, bitrate: 5_000_000 },
        ],
        duration: 1425,
        now,
      });
      assert.ok(seededMulti);
      assert.equal(seededMulti.variants.length, 2);
      const multiHit = getCachedMasterManifest(multiUrl, now + 10_000);
      assert.ok(multiHit);
      assert.equal(multiHit.variants.length, 2);
      assert.equal(multiHit.duration, 1425);

      // Single-rendition 1080p stream (no master variants) should also seed cleanly
      const singleUrl = "https://cdn.example.com/single/index.m3u8";
      const relayedSingle = `/api/media?u=${encodeURIComponent(singleUrl)}`;
      const seededSingle = seedActivePlayerManifest({
        playlistUrl: relayedSingle,
        levels: [],
        videoHeight: 1080,
        duration: 1440,
        now,
      });
      assert.ok(seededSingle);
      assert.equal(seededSingle.variants.length, 1);
      assert.equal(seededSingle.variants[0].height, 1080);
      assert.equal(seededSingle.variants[0].url, singleUrl);

      const hitRelayed = getCachedMasterManifest(relayedSingle, now + 5_000);
      assert.ok(hitRelayed);
      assert.equal(hitRelayed.duration, 1440);
      assert.equal(hitRelayed.variants[0].height, 1080);
    });
  });

  describe("Bug 3 — Seek stall recovery & HLS seek kick", () => {
    it("detects buffered vs unbuffered seek targets and kicks HLS loader when unbuffered", () => {
      const buffered = {
        length: 1,
        start: () => 0,
        end: () => 30,
      };
      assert.equal(isTimeBuffered(buffered, 15), true);
      assert.equal(isTimeBuffered(buffered, 45), false);

      const calls: string[] = [];
      const mockHls = {
        stopLoad: () => calls.push("stopLoad"),
        startLoad: (pos?: number) => calls.push(`startLoad:${pos}`),
      };

      // Buffered seek should NOT abort active loader
      assert.equal(kickHlsSeekLoad(mockHls, buffered, 15), false);
      assert.deepEqual(calls, []);

      // Unbuffered seek MUST abort stale in-flight requests and startLoad(target)
      assert.equal(kickHlsSeekLoad(mockHls, buffered, 120), true);
      assert.deepEqual(calls, ["stopLoad", "startLoad:120"]);
    });

    it("configures tighter HLS buffer-hole and nudge recovery thresholds", () => {
      const cfg = buildHlsConfig({
        startRelayed: false,
        win: {
          innerWidth: 390,
          navigator: { userAgent: "Mozilla/5.0 (Linux; Android 14) Chrome/120.0.0.0 Mobile", deviceMemory: 6 },
        },
      });
      assert.equal(cfg.maxBufferHole, 0.5);
      assert.equal(cfg.nudgeMaxRetry, 10);
      assert.equal(cfg.nudgeOffset, 0.1);
    });
  });

  describe("Bug 5 — HyperRes-2x NEVER downscales 1080p source", () => {
    it("preserves full 1920x1080 resolution on mobile portrait and landscape DRS tiers", () => {
      const cases = [
        { stageWidth: 360, stageHeight: 203, dpr: 2, isTouch: true },
        { stageWidth: 360, stageHeight: 203, dpr: 3, isTouch: true },
        { stageWidth: 390, stageHeight: 220, dpr: 3, isTouch: true },
        { stageWidth: 844, stageHeight: 390, dpr: 2, isTouch: true },
        { stageWidth: 844, stageHeight: 390, dpr: 3, isTouch: true, isTheaterOrFullscreen: true },
      ];

      for (const c of cases) {
        const res = computeDrsTargetDimensions({
          ...c,
          srcWidth: 1920,
          srcHeight: 1080,
        });
        assert.ok(
          res.width >= 1920 && res.height >= 1080,
          `Expected >= 1920x1080 for ${c.stageWidth}x${c.stageHeight}@${c.dpr}, got ${res.width}x${res.height}`
        );
      }
    });

    it("never renders a downscaled output height in the HyperRes telemetry HUD", () => {
      const hud = formatHyperResTelemetryHud({
        preset: "auto",
        backend: "webgl2",
        srcHeight: 1080,
        outHeight: 576,
        frameTimeMs: 2.1,
      });
      assert.ok(!hud.includes("576p"), `HUD must never show 576p for a 1080p source: ${hud}`);
      assert.ok(hud.includes("1080p -> 1080p"), `HUD should report native 1080p bypass: ${hud}`);
    });

    it("formats HyperRes controls status clearly without misleading downscale numbers", () => {
      assert.equal(
        formatHyperResControlsStatus({
          preset: "auto",
          backend: "webgpu",
          srcHeight: 720,
          outHeight: 576,
          frameTimeMs: 3.14,
        }),
        "720p → 2× Enhanced (3.1 ms)"
      );
      assert.equal(
        formatHyperResControlsStatus({
          preset: "crisp",
          backend: "webgl2",
          srcHeight: 1080,
          outHeight: 960,
          frameTimeMs: 2.5,
        }),
        "1080p → 2× Enhanced (2.5 ms)"
      );
      assert.equal(
        formatHyperResControlsStatus({
          preset: "auto",
          backend: "webgpu",
          srcHeight: 720,
          outHeight: 1440,
          frameTimeMs: 1.84,
        }),
        "720p → 1440p (1.8 ms)"
      );
      assert.equal(
        formatHyperResControlsStatus({
          preset: "auto",
          backend: "webgl2",
          srcHeight: 1080,
          outHeight: 1080,
          drsBypassed: true,
        }),
        "1080p Native (Bypass)"
      );
      assert.equal(
        formatHyperResControlsStatus({
          preset: "off",
          backend: "webgpu",
          srcHeight: 720,
          outHeight: 1440,
        }),
        "Off"
      );
    });
  });

  describe("Bug 8 — Deep 55:12 Resume, Non-Aborting Seek/Stall Recovery & Anti-Ping-Pong", () => {
    it("resolves deep 55:12 (3312s) startPosition directly without loading segment 0 first", () => {
      assert.equal(
        resolveInitialStartPosition({
          initialTime: 3312,
          savedResumeTime: 0,
          resumePositionEnabled: true,
        }),
        3312
      );
      // Falls back to savedResumeTime when initialTime is 0 so segment 0 is never fetched first
      assert.equal(
        resolveInitialStartPosition({
          initialTime: 0,
          savedResumeTime: 3312,
          resumePositionEnabled: true,
        }),
        3312
      );
      // Hot-swap snapshot takes priority over initialTime
      assert.equal(
        resolveInitialStartPosition({
          pendingSwapTime: 3318.5,
          initialTime: 3312,
          savedResumeTime: 3300,
        }),
        3318.5
      );
      // Starts at -1 when no resume position applies
      assert.equal(
        resolveInitialStartPosition({
          initialTime: 0,
          savedResumeTime: 3312,
          resumePositionEnabled: false,
        }),
        -1
      );
    });

    it("never aborts in-flight initial resume segment, internal nudge seeks, or duplicate seeks", () => {
      const emptyBuffered = { length: 0, start: () => 0, end: () => 0 };
      const calls: string[] = [];
      const mockHls = {
        stopLoad: () => calls.push("stopLoad"),
        startLoad: (pos?: number) => calls.push(`startLoad:${pos}`),
      };

      // Initial resume at 3312s already started via hls.config.startPosition -> must NOT stopLoad()
      assert.equal(
        kickHlsSeekLoad(mockHls, emptyBuffered, 3312, {
          activeStartPositionSec: 3312,
        }),
        false
      );
      assert.deepEqual(calls, []);

      // Internal stallWatchdog +0.1s micro-nudge must NEVER abort in-flight segment
      assert.equal(
        kickHlsSeekLoad(mockHls, emptyBuffered, 3312.1, {
          isInternalNudge: true,
        }),
        false
      );
      assert.deepEqual(calls, []);

      // Genuine user seek to 4200s kicks once, and immediate duplicate seeking event is deduplicated
      assert.equal(
        kickHlsSeekLoad(mockHls, emptyBuffered, 4200, {
          lastKick: null,
          now: 10_000,
        }),
        true
      );
      assert.deepEqual(calls, ["stopLoad", "startLoad:4200"]);

      assert.equal(
        shouldKickHlsSeekLoad({
          buffered: emptyBuffered,
          targetTimeSec: 4200,
          lastKick: { time: 4200, at: 10_000 },
          now: 10_150,
        }),
        false
      );

      // Active byte progress near the recently kicked target also avoids aborting in-flight 1080p segment
      assert.equal(
        shouldKickHlsSeekLoad({
          buffered: emptyBuffered,
          targetTimeSec: 4200.5,
          isByteProgressAlive: true,
          lastKick: { time: 4200, at: 10_000 },
          now: 12_500,
        }),
        false
      );
    });

    it("never triggers delayed seek-recovery stopLoad while bytes are actively flowing", () => {
      const emptyBuffered = { length: 0, start: () => 0, end: () => 0 };
      assert.equal(
        shouldTriggerSeekRecoveryReload({
          paused: false,
          readyState: 1,
          buffered: emptyBuffered,
          currentTime: 3312,
          isByteProgressAlive: true,
        }),
        false
      );
      assert.equal(
        shouldTriggerSeekRecoveryReload({
          paused: false,
          readyState: 1,
          buffered: emptyBuffered,
          currentTime: 3312,
          isByteProgressAlive: false,
        }),
        true
      );
    });

    it("defers stallWatchdog nudge and escalation while 1080p segment bytes are actively downloading", () => {
      let now = 0;
      let nextId = 1;
      const tasks = new Map<number, { dueAt: number; fn: () => void }>();
      const scheduler: StallWatchdogScheduler<number> = {
        setTimeout: (fn, ms) => {
          const id = nextId++;
          tasks.set(id, { dueAt: now + ms, fn });
          return id;
        },
        clearTimeout: (id) => {
          tasks.delete(id);
        },
      };
      const advanceBy = (ms: number) => {
        const target = now + ms;
        while (true) {
          let nextEntry: [number, { dueAt: number; fn: () => void }] | null = null;
          for (const entry of tasks.entries()) {
            if (entry[1].dueAt <= target && (!nextEntry || entry[1].dueAt < nextEntry[1].dueAt)) {
              nextEntry = entry;
            }
          }
          if (!nextEntry) break;
          tasks.delete(nextEntry[0]);
          now = nextEntry[1].dueAt;
          nextEntry[1].fn();
        }
        now = target;
      };

      let bytesAlive = true;
      let nudged = 0;
      let escalated = 0;
      const video = { currentTime: 3312, duration: 7242, paused: false };
      const wd = createStallWatchdog({
        video,
        hasPlayedFrame: () => true,
        isByteProgressAlive: () => bytesAlive,
        onNudge: () => {
          nudged += 1;
        },
        onEscalate: () => {
          escalated += 1;
        },
        scheduler,
      });

      wd.arm();
      // At 5.5s (nudge) and 11s (first escalation), bytes are actively flowing -> must NOT nudge or kill!
      advanceBy(12_000);
      assert.equal(nudged, 0, "must not disturb active 1080p download with a micro-nudge");
      assert.equal(escalated, 0, "must not kill healthy server while bytes are actively flowing");
      assert.equal(video.currentTime, 3312);

      // Once bytes actually stop flowing, escalation triggers cleanly on the next check
      bytesAlive = false;
      advanceBy(8_000);
      assert.equal(escalated, 1, "must still escalate once byte progress stops");
    });

    it("prevents server ping-pong by filtering failed & active servers and keeping failedDirectIds deterministic", () => {
      const next1 = buildNextFailedDirectIds([], "megaplay");
      assert.deepEqual(next1, ["megaplay"]);
      // Adding the same failedId twice is idempotent so nativeMetaKey stays stable
      assert.deepEqual(buildNextFailedDirectIds(next1, "megaplay"), ["megaplay"]);

      const next2 = buildNextFailedDirectIds(next1, "megavid");
      assert.deepEqual(next2, ["megaplay", "megavid"]);

      const backups = [
        { sourceId: "megaplay", label: "MegaPlay" },
        { sourceId: "megavid", label: "MegaVid" },
        { sourceId: "zenanime", label: "ZenAnime" },
        { sourceId: "kuroko", label: "Kuroko" },
      ];
      // Active is zenanime, failed are megaplay + megavid -> only kuroko remains (never ping-pong back to megaplay!)
      const available = filterAvailableBackups(backups, next2, "zenanime");
      assert.deepEqual(
        available.map((b) => b.sourceId),
        ["kuroko"]
      );
    });
  });
});
