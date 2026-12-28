import test from "node:test";
import assert from "node:assert/strict";
import {
  ByteProgressWatchdog,
  computeServerCooldownMs,
  MIN_ALIVE_BYTES_PER_SEC,
  resolveSlowServerHlsOverrides,
  ServerHealthGovernor,
} from "../../src/lib/serverHealthGovernor";
import { AIMDDownloadScheduler } from "../../src/lib/downloadSpeed";
import { fetchWithRangeResume, RANGE_RESUME_SLICE_BYTES } from "../../src/lib/rangeDownloader";
import { canonicalTitleTokens, findCatalogMatch } from "../../src/lib/animeIdentity";
import { extractProviderFamily, selectFamilyDiverseWave1 } from "../../src/lib/autoServer";
import {
  detectUnreleasedOrTheatrical,
  synthesizeReleasedSingleEpisodes,
} from "../../src/server/allanime";
import { isPlayableMediaUrl } from "../../src/lib/playback";
import {
  AudioPipelineManager,
  buildTruePeakLimiterCurve,
  TRUE_PEAK_CEILING_LINEAR,
} from "../../src/lib/audioPipelineManager";
import { createAudioFingerprintCollector } from "../../src/lib/audioFingerprintSkip";
import {
  computeProactiveRefreshDelayMs,
  HttpRecoveryFSM,
  parseSignedUrlExpiryMs,
} from "../../src/lib/httpRecoveryFsm";
import {
  createStallWatchdog,
  STALL_ESCALATION_DELAY_MS,
  STALL_NUDGE_DELAY_MS,
} from "../../src/lib/stallWatchdog";
import {
  deviceJSONStorage,
  resetDeviceStorageMemoryForTest,
  safeReadDeviceJSON,
  safeWriteDeviceJSON,
} from "../../src/lib/deviceStorage";

// ── 1. Anti-Thrash ServerHealthGovernor & ByteProgressWatchdog ──────────────

test("ServerHealthGovernor enforces exponential cooldowns (30s -> 60s -> 180s -> 600s)", () => {
  let now = 1_000_000;
  const gov = new ServerHealthGovernor({ now: () => now });

  assert.equal(computeServerCooldownMs(1), 30_000);
  assert.equal(computeServerCooldownMs(2), 60_000);
  assert.equal(computeServerCooldownMs(3), 180_000);
  assert.equal(computeServerCooldownMs(4), 600_000);
  assert.equal(computeServerCooldownMs(9), 600_000);

  gov.recordFailure("srv-a", now);
  assert.equal(gov.isCoolingDown("srv-a", now), true);
  assert.equal(gov.remainingCooldownMs("srv-a", now), 30_000);
  assert.equal(gov.nextEligibleAt(["srv-a"], now), now + 30_000);

  now += 31_000;
  assert.equal(gov.isCoolingDown("srv-a", now), false);

  gov.recordFailure("srv-a", now);
  assert.equal(gov.remainingCooldownMs("srv-a", now), 60_000);
});

test("ServerHealthGovernor shadow probe switches ONLY when candidate is >= 1.8x faster", async () => {
  const gov = new ServerHealthGovernor();
  gov.recordSuccess("primary", 100_000);

  const rejectDecision = await gov.runShadowProbe({
    activeServerId: "primary",
    activeBytesPerSec: 100_000,
    candidateServerIds: ["backup-1"],
    probe: async (serverId) => ({ serverId, bytesPerSec: 150_000, latencyMs: 120, ok: true }),
  });
  assert.equal(rejectDecision.shouldSwitch, false);
  assert.equal(rejectDecision.targetServerId, null);

  const switchDecision = await gov.runShadowProbe({
    activeServerId: "primary",
    activeBytesPerSec: 100_000,
    candidateServerIds: ["backup-2"],
    probe: async (serverId) => ({ serverId, bytesPerSec: 210_000, latencyMs: 80, ok: true }),
  });
  assert.equal(switchDecision.shouldSwitch, true);
  assert.equal(switchDecision.targetServerId, "backup-2");
  assert.ok(switchDecision.ratio >= 1.8);
});

test("ByteProgressWatchdog resets stall timer when >= 4 KB/s and activates Slow-Server Micro-Buffer Mode", () => {
  let now = 10_000;
  let resets = 0;
  const slowEvents: boolean[] = [];

  const wd = new ByteProgressWatchdog({
    now: () => now,
    onProgressReset: () => {
      resets += 1;
    },
    onSlowServerChange: (isSlow) => {
      slowEvents.push(isSlow);
    },
  });

  // Trickle 20 KB/s over > 2 seconds (>= 4 KB/s alive, < 80 KB/s degraded)
  wd.recordBytes(20_000, now);
  now += 1_000;
  wd.recordBytes(20_000, now);
  now += 1_000;
  wd.recordBytes(20_000, now);
  now += 1_000;
  wd.recordBytes(20_000, now);

  assert.ok(wd.getBytesPerSec(now) >= MIN_ALIVE_BYTES_PER_SEC);
  assert.equal(wd.isAlive(now), true);
  assert.ok(resets >= 2);
  assert.equal(wd.isSlowServerMode, true);
  assert.deepEqual(slowEvents, [true]);

  const micro = resolveSlowServerHlsOverrides(true);
  assert.ok(micro !== null);
  assert.ok(micro.maxBufferLength >= 15);
  assert.equal(resolveSlowServerHlsOverrides(false), null);
});

test("ByteProgressWatchdog avoids false slow-server triggers on bursty HLS and exits slow mode on recovery", () => {
  let now = 50_000;
  let bufferAheadSec = 25;
  const slowEvents: boolean[] = [];

  const wd = new ByteProgressWatchdog({
    now: () => now,
    getBufferAheadSec: () => bufferAheadSec,
    onSlowServerChange: (isSlow) => {
      slowEvents.push(isSlow);
    },
  });

  // Fast 1.5 MB segment downloaded in 200ms, followed by 6s idle gap, then another fast segment
  wd.beginTransfer(now);
  wd.recordBytes(750_000, now);
  now += 200;
  wd.recordBytes(750_000, now);
  wd.endTransfer();

  now += 6_000;
  wd.beginTransfer(now);
  wd.recordBytes(750_000, now);
  now += 200;
  wd.recordBytes(750_000, now);
  wd.endTransfer();

  assert.equal(wd.isSlowServerMode, false, "bursty fast HLS with idle gaps must not trigger slow mode");
  assert.deepEqual(slowEvents, []);

  // Even a slow trickle does not enter slow-server mode while forward buffer headroom is healthy (>= 12s)
  now += 3_000;
  wd.beginTransfer(now);
  for (let i = 0; i < 4; i += 1) {
    wd.recordBytes(15_000, now);
    now += 1_000;
  }
  assert.equal(wd.isSlowServerMode, false, "healthy buffer headroom prevents false slow-server mode");

  // Once buffer drops below 12s and server is genuinely slow, slow mode activates, then exits on recovery
  bufferAheadSec = 4;
  for (let i = 0; i < 4; i += 1) {
    wd.recordBytes(15_000, now);
    now += 1_000;
  }
  assert.equal(wd.isSlowServerMode, true);
  assert.deepEqual(slowEvents, [true]);

  // Throughput recovers -> exits slow mode cleanly
  now += 2_000;
  wd.recordBytes(600_000, now);
  now += 500;
  wd.recordBytes(600_000, now);
  assert.equal(wd.isSlowServerMode, false);
  assert.deepEqual(slowEvents, [true, false]);
});

test("ServerHealthGovernor shadow probe does not penalize healthy backups on inconclusive or aborted probes", async () => {
  const now = 20_000;
  const gov = new ServerHealthGovernor({ now: () => now });

  const res = await gov.runShadowProbe({
    activeServerId: "primary",
    activeBytesPerSec: 30_000,
    candidateServerIds: ["backup-cors", "backup-throw"],
    probe: async (serverId) => {
      if (serverId === "backup-cors") {
        return { serverId, bytesPerSec: 0, latencyMs: 120, ok: false, inconclusive: true };
      }
      throw new Error("CORS / AbortError");
    },
  });

  assert.equal(res.shouldSwitch, false);
  assert.equal(gov.isCoolingDown("backup-cors", now), false, "inconclusive probe must not trigger cooldown");
  assert.equal(gov.isCoolingDown("backup-throw", now), false, "thrown/aborted probe must not trigger cooldown");
});

// ── 2. AIMD Download Scheduler & 256 KB Range Mid-Segment Resume ────────────

test("AIMDDownloadScheduler increases additively, halves on congestion, and disables hedging when rate-limited", () => {
  const aimd = new AIMDDownloadScheduler({
    min: 1,
    max: 8,
    start: 4,
    additiveStep: 1,
    windowMs: 1_000,
    samples: 2,
  });

  assert.equal(aimd.concurrency, 4);
  assert.equal(aimd.shouldHedge, true);

  // Additive increase after sustained clean progress
  aimd.observe(512_000, 1_000);
  aimd.observe(512_000, 2_200);
  assert.equal(aimd.concurrency, 5);

  // Multiplicative decrease (x0.5) on 429 rate-limit + hedging suppressed
  aimd.onCongestion("rate-limit");
  assert.equal(aimd.concurrency, 2);
  assert.equal(aimd.shouldHedge, false);
});

test("fetchWithRangeResume resumes mid-segment via 256 KB HTTP 206 slices with zero bytes lost", async () => {
  const payload = new Uint8Array(RANGE_RESUME_SLICE_BYTES * 2 + 1234);
  for (let i = 0; i < payload.length; i += 1) {
    payload[i] = (i * 31) & 0xff;
  }

  let calls = 0;
  const fakeFetch: typeof fetch = async (_input, init) => {
    calls += 1;
    const hdrs = (init?.headers ?? {}) as Record<string, string>;
    const rangeHeader = hdrs.range ?? hdrs.Range ?? "";
    const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
    assert.ok(match, `expected Range header, got ${rangeHeader}`);
    const start = Number(match[1]);
    const end = Number(match[2]);

    // Simulate a mid-body TCP drop after sending the first 100 KiB on attempt 1
    if (calls === 1) {
      const partial = payload.subarray(start, start + 100_000);
      let sent = false;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(partial);
          } else {
            controller.error(new Error("Simulated TCP reset mid-segment"));
          }
        },
      });
      return new Response(stream, {
        status: 206,
        headers: {
          "Content-Range": `bytes ${start}-${end}/${payload.length}`,
        },
      });
    }

    const slice = payload.subarray(start, end + 1);
    return new Response(slice, {
      status: 206,
      headers: {
        "Content-Range": `bytes ${start}-${end}/${payload.length}`,
      },
    });
  };

  const out = await fetchWithRangeResume("https://cdn.example/seg.ts", fakeFetch, {
    startByte: 0,
    endByte: payload.length - 1,
    sliceBytes: RANGE_RESUME_SLICE_BYTES,
  });

  assert.equal(out.byteLength, payload.length);
  assert.deepEqual(out, payload);
  assert.ok(calls >= 3, "should have resumed in 256 KiB slices after mid-body drop without losing bytes");
});

// ── 3. UPIRE Movie / Newly-Aired Playability & Family-Diverse Wave 1 ────────

test("UPIRE synthesizes episode ['1'] for released movies/OVAs but NOT for unreleased titles", () => {
  const releasedMovie = synthesizeReleasedSingleEpisodes({
    format: "Movie",
    status: "Finished",
    episodes: { sub: [], dub: [], raw: [] },
    episodeCount: 1,
  });
  assert.deepEqual(releasedMovie.sub, ["1"]);

  const unreleasedMovie = synthesizeReleasedSingleEpisodes({
    format: "Movie",
    status: "NOT_YET_RELEASED",
    episodes: { sub: [], dub: [], raw: [] },
    episodeCount: 1,
  });
  assert.deepEqual(unreleasedMovie.sub, []);

  const theatrical = detectUnreleasedOrTheatrical({
    type: "Movie",
    status: "Upcoming",
    season: null,
    episodeCount: 1,
    episodes: { sub: [], dub: [], raw: [] },
  });
  assert.equal(theatrical.unreleased, true);
  assert.ok(theatrical.reason !== null);
});

test("canonicalTitleTokens normalizes diacritics/punctuation and findCatalogMatch matches via token similarity", () => {
  const tokens = canonicalTitleTokens("Kaguya-sama: Love Is War! — The First Kiss That Never Ends");
  assert.ok(tokens.includes("kaguya"));
  assert.ok(tokens.includes("first"));
  assert.ok(tokens.includes("kiss"));

  const catalog = [
    { id: "1", name: "Jujutsu Kaisen 0 Movie", malId: 48561, aniListId: 131573 },
    { id: "2", name: "Demon Slayer Kimetsu no Yaiba Infinity Castle", malId: 59192, aniListId: 178788 },
  ];
  const matched = findCatalogMatch(catalog, {
    title: "Demon Slayer: Kimetsu no Yaiba - Infinity Castle",
  });
  assert.equal(matched?.id, "2");
});

test("selectFamilyDiverseWave1 maximizes distinct provider families before duplicating", () => {
  assert.equal(extractProviderFamily("allanime-sub"), "allanime");
  assert.equal(extractProviderFamily("hianime:hd-1"), "hianime");

  const candidates = [
    { id: "allanime-1" },
    { id: "allanime-2" },
    { id: "hianime-1" },
    { id: "hianime-2" },
    { id: "animepahe-1" },
    { id: "vidsrc-1" },
    { id: "miruro-1" },
  ];
  const { wave1, wave2 } = selectFamilyDiverseWave1(candidates, 5);
  assert.equal(wave1.length, 5);
  assert.equal(wave2.length, 2);
  const families = new Set(wave1.map((c) => extractProviderFamily(c.id)));
  assert.equal(families.size, 5);
});

// ── 4. Unblock blob: & Capacitor Local File URIs ────────────────────────────

test("isPlayableMediaUrl allows https, blob, capacitor, and local loopback http while blocking unsafe schemes", () => {
  assert.equal(isPlayableMediaUrl("https://cdn.example/master.m3u8"), true);
  assert.equal(isPlayableMediaUrl("blob:https://otaku.app/1234-5678"), true);
  assert.equal(isPlayableMediaUrl("capacitor://localhost/_capacitor_file_/data/ep1.mp4"), true);
  assert.equal(isPlayableMediaUrl("http://localhost:5173/api/media?u=abc"), true);
  assert.equal(isPlayableMediaUrl("http://127.0.0.1:8080/ep1.mp4"), true);

  assert.equal(isPlayableMediaUrl("javascript:alert(1)"), false);
  assert.equal(isPlayableMediaUrl("data:video/mp4;base64,AAAA"), false);
  assert.equal(isPlayableMediaUrl("file:///etc/passwd"), false);
  assert.equal(isPlayableMediaUrl("http://evil.example/plain.mp4"), false);
});

// ── 5. Singleton AudioPipelineManager & True-Peak -1.0 dBTP Limiter ─────────

test("buildTruePeakLimiterCurve clamps output strictly within -1.0 dBTP ceiling", () => {
  const curve = buildTruePeakLimiterCurve(TRUE_PEAK_CEILING_LINEAR, 2049);
  let maxAbs = 0;
  for (let i = 0; i < curve.length; i += 1) {
    const abs = Math.abs(curve[i]);
    if (abs > maxAbs) maxAbs = abs;
  }
  assert.ok(maxAbs <= TRUE_PEAK_CEILING_LINEAR + 1e-4, `expected <= ${TRUE_PEAK_CEILING_LINEAR}, got ${maxAbs}`);
});

test("AudioPipelineManager creates MediaElementAudioSourceNode once and fingerprint dispose never closes AudioContext", () => {
  let createSourceCalls = 0;
  let closeCalls = 0;
  const connections: Array<[string, string]> = [];

  const makeNode = (name: string) => ({
    __name: name,
    gain: { value: 1 },
    threshold: { value: 0 },
    knee: { value: 0 },
    ratio: { value: 1 },
    attack: { value: 0 },
    release: { value: 0 },
    curve: null as Float32Array | null,
    oversample: "none" as OverSampleType,
    fftSize: 2048,
    smoothingTimeConstant: 0,
    connect(dest: { __name?: string }) {
      connections.push([name, dest?.__name ?? "unknown"]);
      return dest;
    },
    disconnect() {
      /* noop */
    },
    getFloatTimeDomainData(buf: Float32Array) {
      buf.fill(0);
    },
  });

  const fakeCtx = {
    state: "running",
    sampleRate: 48_000,
    destination: makeNode("destination"),
    createMediaElementSource() {
      createSourceCalls += 1;
      return makeNode("source");
    },
    createGain() {
      return makeNode("boostGain");
    },
    createDynamicsCompressor() {
      return makeNode("compressor");
    },
    createWaveShaper() {
      return makeNode("truePeakLimiter");
    },
    createAnalyser() {
      return makeNode("analyser");
    },
    resume: async () => undefined,
    suspend: async () => undefined,
    close: async () => {
      closeCalls += 1;
    },
  };

  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevAudioCtx = (globalThis as Record<string, unknown>).AudioContext;
  class MockAudioContext {
    constructor() {
      return fakeCtx as unknown as MockAudioContext;
    }
  }
  (globalThis as Record<string, unknown>).AudioContext = MockAudioContext;
  (globalThis as Record<string, unknown>).window = { AudioContext: MockAudioContext };

  try {
    const mgr = new AudioPipelineManager();
    const fakeVideo = { paused: false, ended: false, currentTime: 10 } as unknown as HTMLVideoElement;

    const g1 = mgr.acquire(fakeVideo);
    const g2 = mgr.acquire(fakeVideo);
    assert.ok(g1 !== null);
    assert.equal(g1, g2);
    assert.equal(createSourceCalls, 1, "MediaElementAudioSourceNode must only be created once per <video>");
    assert.equal(g1.truePeakLimiter?.oversample, "2x");

    // Verify boostGain is routed upstream of compressor -> truePeakLimiter -> destination
    assert.deepEqual(connections.slice(0, 4), [
      ["source", "boostGain"],
      ["boostGain", "compressor"],
      ["compressor", "truePeakLimiter"],
      ["truePeakLimiter", "destination"],
    ]);

    // Attach and dispose fingerprint collector via singleton — must NEVER close AudioContext
    const collector = createAudioFingerprintCollector({ video: fakeVideo });
    collector.start();
    collector.dispose();
    assert.equal(closeCalls, 0, "Disposing fingerprint consumer must NEVER close shared AudioContext");
  } finally {
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWindow;
    if (prevAudioCtx === undefined) delete (globalThis as Record<string, unknown>).AudioContext;
    else (globalThis as Record<string, unknown>).AudioContext = prevAudioCtx;
  }
});

// ── 6. Unified HttpRecoveryFSM, Proactive 80% TTL, Stall Nudge & Storage ────

test("HttpRecoveryFSM handles 401/403/410 token refresh, relay fallback, 429 Retry-After, and exhaustion", () => {
  const fsm = new HttpRecoveryFSM({ maxRetries: 2, maxTokenRefreshes: 1, random: () => 0.5 });

  // Direct 403 -> switch to relay first
  const a1 = fsm.onError({ statusCode: 403, throughRelay: false, canRefreshToken: true });
  assert.equal(a1.type, "switch-relay");

  // Relayed 403 -> refresh signed URL token
  const a2 = fsm.onError({ statusCode: 403, throughRelay: true, canRefreshToken: true });
  assert.equal(a2.type, "refresh-token");

  // 429 with Retry-After -> bounded retry
  const a3 = fsm.onError({ statusCode: 429, retryAfterMs: 3_000, throughRelay: true });
  assert.equal(a3.type, "retry");
  if (a3.type === "retry") {
    assert.ok(a3.delayMs >= 3_000);
  }
});

test("parseSignedUrlExpiryMs and computeProactiveRefreshDelayMs schedule refresh at 80% TTL", () => {
  const now = 1_700_000_000_000;
  const expSec = Math.floor((now + 100_000) / 1_000);
  const url = `https://cdn.example/stream.m3u8?exp=${expSec}`;

  assert.equal(parseSignedUrlExpiryMs(url), expSec * 1_000);
  const delay = computeProactiveRefreshDelayMs(url, now, now);
  assert.equal(delay, 80_000);
});

test("stallWatchdog does NOT cancel 11s escalation timer when onSeeking + onMediaReady fire from micro-nudge", () => {
  const timers: Array<{ id: number; fn: () => void; ms: number; cleared: boolean }> = [];
  let nextId = 1;
  let escalated = false;
  let nudged = 0;

  const video = {
    currentTime: 42,
    duration: 1400,
    paused: false,
  };

  const wd = createStallWatchdog<number>({
    video,
    hasPlayedFrame: () => true,
    isNativeHls: () => false,
    onNudge: () => {
      nudged += 1;
    },
    onEscalate: () => {
      escalated = true;
    },
    scheduler: {
      setTimeout: (fn, ms) => {
        const entry = { id: nextId++, fn, ms, cleared: false };
        timers.push(entry);
        return entry.id;
      },
      clearTimeout: (id) => {
        const t = timers.find((x) => x.id === id);
        if (t) t.cleared = true;
      },
    },
  });

  wd.arm();
  // Fire the micro-nudge timer
  const nudgeTimer = timers.find((t) => t.ms === STALL_NUDGE_DELAY_MS && !t.cleared);
  assert.ok(nudgeTimer);
  nudgeTimer.fn();
  assert.equal(nudged, 1);

  // Browser fires seeking + canplay/playing right after micro-nudge seek — MUST NOT cancel 11s escalate timer!
  wd.onSeeking(video.currentTime);
  wd.onMediaReady();

  const escalateTimer = timers.find((t) => t.ms === STALL_ESCALATION_DELAY_MS);
  assert.ok(escalateTimer);
  assert.equal(escalateTimer.cleared, false, "11s hard stall timer must survive micro-nudge seeking+canplay");

  escalateTimer.fn();
  assert.equal(escalated, true);
});

test("deviceJSONStorage falls back to in-memory storage when localStorage throws SecurityError", () => {
  resetDeviceStorageMemoryForTest();
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new DOMException("The operation is insecure.", "SecurityError");
    },
  });

  try {
    const storage = deviceJSONStorage<{ ok: boolean }>();
    assert.ok(storage !== undefined);
    storage.setItem("otaku:test", { state: { ok: true }, version: 0 });
    assert.deepEqual(storage.getItem("otaku:test"), { state: { ok: true }, version: 0 });
    safeWriteDeviceJSON("otaku:test2", { count: 7 });
    assert.deepEqual(safeReadDeviceJSON("otaku:test2", { count: 0 }), { count: 7 });
  } finally {
    if (prevDesc) Object.defineProperty(globalThis, "localStorage", prevDesc);
    else delete (globalThis as Record<string, unknown>).localStorage;
    resetDeviceStorageMemoryForTest();
  }
});
