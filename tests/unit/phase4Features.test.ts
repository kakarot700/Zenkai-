import test from "node:test";
import assert from "node:assert/strict";
import { classifySourceQuality } from "../../src/lib/sourceQuality";
import {
  buildUserResolverUrl,
  resolveWave3ExternalAdapters,
  validateExternalAdapterUrl,
} from "../../src/lib/externalAdapters";
import {
  buildByosRelayedUrl,
  BYOS_MAX_SUBTITLE_BYTES,
  validateByosStreamUrl,
  validateByosSubtitleFile,
  validateByosVideoFile,
} from "../../src/lib/byosTheater";
import {
  checkCamUpgradeAvailable,
  clearCamUpgradeWatchlist,
  listCamUpgradeWatchlist,
  markCamUpgradeNotified,
  recordCamWatch,
} from "../../src/lib/camUpgradeWatchlist";
import {
  AUTO_SKIP_UNDO_MS,
  CHROMA_BINS,
  CHROMA_RING_HZ,
  ChromaEnergyRingBuffer,
  createAutoSkipUndoState,
  createSeriesOpEdVault,
  extractChroma12,
  matchChromaEnergyTemplate,
  OPED_VAULT_MAX_SERIES,
} from "../../src/lib/audioFingerprintSkip";
import {
  AUDIO_MASTERING_DEFAULTS,
  BS2B_CROSS_GAIN,
  BS2B_DRY_GAIN,
  computeBs2bMonoCompatibility,
  computeEqualPowerGains,
  computeKWeightedLufs,
  computeLufsMakeupGainLinear,
  createAudioMasteringChain,
  EBU_R128_TARGET_LUFS,
  isAnyAudioMasteringActive,
} from "../../src/lib/audioMastering";
import {
  createDesktopClickCoordinator,
  createTouchSeekCoalescer,
  TOUCH_SEEK_COALESCE_MS,
} from "../../src/lib/youtubePlayerLogic";
import { compositePlayerFrame } from "../../src/lib/playerScreenshot";

// ── 1. Wave 3 External Adapters & Strict SSRF Sandboxing ──

test("Wave 3 SSRF validator blocks private IPv4, CGNAT, 128-bit IPv6, metadata hosts, credentials, and unsafe schemes", () => {
  const blocked = [
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "file:///etc/passwd",
    "http://example.com/stream.m3u8", // non-HTTPS blocked by default
    "https://user:pass@example.com/stream.m3u8",
    "https://localhost/api",
    "https://foo.localhost/api",
    "https://127.0.0.1/api",
    "https://10.0.0.5/api",
    "https://172.16.0.1/api",
    "https://192.168.1.10/api",
    "https://100.64.0.1/api", // CGNAT
    "https://169.254.169.254/latest/meta-data/",
    "https://metadata.google.internal/computeMetadata/v1/",
    "https://[::1]/api",
    "https://[fc00::1]/api",
    "https://[fe80::1]/api",
    "https://[::ffff:127.0.0.1]/api",
    "https://evil.127.0.0.1.nip.io/api",
    "https://2130706433/api", // integer loopback IP
  ];

  for (const url of blocked) {
    const res = validateExternalAdapterUrl(url);
    assert.equal(res.ok, false, `Expected SSRF validator to block: ${url}`);
  }

  const allowed = validateExternalAdapterUrl("https://cdn.example.com/anime/ep1-1080p.m3u8");
  assert.equal(allowed.ok, true);
  assert.equal(allowed.url, "https://cdn.example.com/anime/ep1-1080p.m3u8");
});

test("Wave 3 resolveWave3ExternalAdapters resolves consumet-bridge, tmdb-movie-bridge, and user-resolver with SSRF filtering", async () => {
  const calls: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("consumet.example.com")) {
      return new Response(
        JSON.stringify({
          sources: [{ url: "https://edge.example.com/ep1-web-dl.m3u8", quality: "1080p WEB-DL", isM3U8: true }],
          subtitles: [
            { url: "https://edge.example.com/en.vtt", lang: "English" },
            { url: "https://127.0.0.1/evil.vtt", lang: "SSRF" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (url.includes("tmdb.example.com")) {
      // Returns private IP stream -> must be filtered out by SSRF sandbox
      return new Response(
        JSON.stringify({ playlist: "https://10.0.0.1/internal.m3u8" }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({
        url: "https://resolver-cdn.example.com/movie-bdrip.m3u8",
        label: "Custom BD Resolver",
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };

  assert.equal(
    buildUserResolverUrl("https://r.example.com/{malId}/{ep}/{lang}", {
      ids: { malId: 5114, aniListId: 5114 },
      ep: 3,
      lang: "sub",
    }),
    "https://r.example.com/5114/3/sub"
  );

  const results = await resolveWave3ExternalAdapters({
    ids: { malId: 5114, aniListId: 5114 },
    ep: 1,
    lang: "sub",
    title: "Frieren",
    config: {
      consumetEnabled: true,
      consumetBaseUrl: "https://consumet.example.com",
      consumetProvider: "gogoanime",
      tmdbEnabled: true,
      tmdbBridgeUrl: "https://tmdb.example.com",
      userResolverEnabled: true,
      userResolverUrlTemplate: "https://user.example.com/resolve?mal={malId}&ep={ep}",
    },
    fetchImpl: fakeFetch,
  });

  assert.equal(calls.length, 3);
  // tmdb-movie-bridge returned private IP 10.0.0.1 -> rejected by SSRF sandbox!
  assert.equal(results.length, 2);
  assert.equal(results[0].adapterId, "consumet-bridge");
  assert.equal(results[0].quality, "WEB");
  assert.equal(results[0].tracks.length, 1); // 127.0.0.1 subtitle stripped
  assert.equal(results[1].adapterId, "user-resolver");
  assert.equal(results[1].quality, "BD");
});

// ── 2. Source Quality Classifier ──

test("classifySourceQuality classifies CAM, TS, HDTS, HD, WEB, BD accurately without HLS .ts false positives", () => {
  assert.equal(classifySourceQuality({ filename: "Movie.2026.HDCAM.mp4" }).tier, "CAM");
  assert.equal(classifySourceQuality({ filename: "Movie.2026.HDCAM.mp4" }).recommendCamAudioDsp, true);
  assert.equal(classifySourceQuality({ filename: "Movie.2026.TELESYNC.mkv" }).tier, "TS");
  assert.equal(classifySourceQuality({ filename: "Movie.2026.HDTS.1080p.mkv" }).tier, "HDTS");
  assert.equal(classifySourceQuality({ filename: "Anime.Ep01.BDRip.1080p.mkv" }).tier, "BD");
  assert.equal(classifySourceQuality({ filename: "Anime.Ep01.WEB-DL.1080p.mkv" }).tier, "WEB");
  assert.equal(classifySourceQuality({ filename: "Anime.Ep01.1080p.mp4" }).tier, "HD");

  // Must NOT misclassify HLS `.ts` segment URLs or `webvtt` or `camera` as TS/WEB/CAM
  assert.equal(
    classifySourceQuality({ url: "https://cdn.example.com/hls/seg001.ts" }).tier,
    "UNKNOWN"
  );
  assert.equal(
    classifySourceQuality({ title: "Behind the Camera Special", metadata: "webvtt" }).tier,
    "UNKNOWN"
  );
});

// ── 3. BYOS Theater File & Subtitle Validation (<= 12 MB) ──

test("BYOS validates local video files, <=12MB subtitle files, and SSRF-validated external URLs", () => {
  assert.equal(validateByosVideoFile({ name: "ep1.mkv", size: 50_000_000, type: "video/x-matroska" }).ok, true);
  assert.equal(validateByosVideoFile({ name: "script.exe", size: 1024, type: "application/octet-stream" }).ok, false);

  assert.equal(validateByosSubtitleFile({ name: "fansub.ass", size: 2_000_000, type: "" }).ok, true);
  assert.equal(validateByosSubtitleFile({ name: "exact12mb.vtt", size: BYOS_MAX_SUBTITLE_BYTES, type: "" }).ok, true);
  const oversized = validateByosSubtitleFile({
    name: "huge.ass",
    size: BYOS_MAX_SUBTITLE_BYTES + 1,
    type: "",
  });
  assert.equal(oversized.ok, false);
  assert.match(oversized.error ?? "", /12 MB/);

  assert.equal(validateByosSubtitleFile({ name: "notes.txt", size: 500, type: "text/plain" }).ok, false);

  const safeExt = validateByosStreamUrl("https://cdn.example.com/movie-hdts.m3u8", {
    referer: "https://origin.example.com/",
    useRelay: true,
  });
  assert.equal(safeExt.ok, true);
  assert.equal(safeExt.value?.quality.tier, "HDTS");
  assert.match(safeExt.value?.url ?? "", /\/api\/media\?u=/);
  assert.match(safeExt.value?.url ?? "", /ref=https/);

  assert.equal(buildByosRelayedUrl("https://127.0.0.1/secret.m3u8"), null);
  assert.equal(
    validateByosStreamUrl("https://cdn.example.com/ok.m3u8", { referer: "https://192.168.1.1/" }).ok,
    false
  );
});

// ── 4. CAM → HD Auto-Upgrade Watchlist ──

test("CAM→HD watchlist records CAM/TS/HDTS watches and detects HD/WEB/BD upgrades once", () => {
  clearCamUpgradeWatchlist();
  const rec = recordCamWatch({
    animeId: "movie-1",
    title: "Infinity Castle",
    ep: 1,
    tier: "HDTS",
    now: 1000,
  });
  assert.ok(rec);
  assert.equal(listCamUpgradeWatchlist().length, 1);

  // Another CAM source does not trigger upgrade
  const stillCam = checkCamUpgradeAvailable({
    animeId: "movie-1",
    ep: 1,
    source: { filename: "Infinity.Castle.CAM.mp4" },
  });
  assert.equal(stillCam.upgraded, false);

  // BD release triggers upgrade notification
  const upgraded = checkCamUpgradeAvailable({
    animeId: "movie-1",
    ep: 1,
    source: { filename: "Infinity.Castle.BDRip.1080p.mkv" },
    now: 2000,
  });
  assert.equal(upgraded.upgraded, true);
  assert.equal(upgraded.newTier, "BD");

  // After marking notified, subsequent checks do not spam
  markCamUpgradeNotified("movie-1", 1, 2001);
  const afterNotify = checkCamUpgradeAvailable({
    animeId: "movie-1",
    ep: 1,
    source: "BD",
  });
  assert.equal(afterNotify.upgraded, false);
  clearCamUpgradeWatchlist();
});

// ── 5. Hybrid OP/ED 4Hz Chroma+Energy Ring Buffer, 200-Series Vault & 5s Undo ──

test("Hybrid OP/ED 4Hz Chroma+Energy matcher, 200-series vault cap, AniSkip/manual learning & 5s Undo state", async () => {
  assert.equal(CHROMA_RING_HZ, 4);
  assert.equal(OPED_VAULT_MAX_SERIES, 200);
  assert.equal(AUTO_SKIP_UNDO_MS, 5_000);

  const ring = new ChromaEnergyRingBuffer(64, CHROMA_RING_HZ);
  const sampleRate = 48_000;
  const fftSize = 1024;

  // Generate 16 frames (4s @ 4Hz) of a 440Hz (A4) tone starting at t=10s
  for (let i = 0; i < 16; i += 1) {
    const pcm = new Float32Array(fftSize);
    for (let s = 0; s < fftSize; s += 1) {
      pcm[s] = 0.5 * Math.sin((2 * Math.PI * 440 * s) / sampleRate);
    }
    ring.pushPcm(10 + i * 0.25, pcm, sampleRate, fftSize);
  }
  assert.equal(ring.size, 16);

  const chromaVec = extractChroma12(new Float32Array(512).fill(0), sampleRate, fftSize);
  assert.equal(chromaVec.length, CHROMA_BINS);

  const vault = createSeriesOpEdVault({ maxSeries: 200, useIndexedDb: false, storage: null });
  const learned = await vault.learnFromAniSkip(
    "series-frieren",
    [{ type: "op", start: 10, end: 100, label: "Opening", source: "aniskip" }],
    ring,
    1440
  );
  assert.ok(learned?.op);
  assert.ok((learned?.op?.vectors.length ?? 0) > 0);

  const match = matchChromaEnergyTemplate(ring, learned!.op!, 0.85);
  assert.equal(match.matched, true);
  assert.ok(match.similarity > 0.95);

  // Manual skip learning (+85s)
  const manual = await vault.learnFromManualSkip("series-manual", 90, 175, 1440, ring);
  assert.equal(manual?.op?.source, "manual-skip");
  assert.equal(manual?.op?.endSec, 175);

  // Verify 200-series LRU vault cap
  for (let i = 0; i < 205; i += 1) {
    await vault.put({ seriesKey: `s-${i}`, updatedAt: 1000 + i });
  }
  assert.equal(await vault.count(), 200);

  // 5-second Undo state
  const undo = createAutoSkipUndoState("op-1", "Skip Opening", 12.5, 102.5, 50_000);
  assert.equal(undo.previousTime, 12.5);
  assert.equal(undo.expiresAt, 55_000);
});

// ── 6. Studio Mastering Audio v2 (CAM DSP, EBU R128 LUFS, BS2B, 0ms Equal-Power Bypass) ──

test("Studio Mastering Audio v2 supports CAM DSP, EBU R128 LUFS, mono-safe BS2B, and 0ms equal-power bypass", () => {
  // Equal-power bypass math: dry^2 + wet^2 === 1
  for (const mix of [0, 0.25, 0.5, 0.75, 1]) {
    const { dry, wet } = computeEqualPowerGains(mix);
    assert.ok(Math.abs(dry * dry + wet * wet - 1) < 1e-6);
  }

  // Mono-safe BS2B crossfeed
  const bs2b = computeBs2bMonoCompatibility(BS2B_DRY_GAIN, BS2B_CROSS_GAIN);
  assert.equal(bs2b.isMonoSafe, true);
  assert.ok(Math.abs(bs2b.monoSumGain - 1) <= 0.12);

  // EBU R128 LUFS estimator & bounded makeup gain
  const quietPcm = new Float32Array(2048);
  for (let i = 0; i < quietPcm.length; i += 1) {
    quietPcm[i] = 0.05 * Math.sin((2 * Math.PI * 1000 * i) / 48_000);
  }
  const lufs = computeKWeightedLufs(quietPcm);
  assert.ok(lufs < EBU_R128_TARGET_LUFS);
  const boostGain = computeLufsMakeupGainLinear(lufs, EBU_R128_TARGET_LUFS);
  assert.ok(boostGain > 1.0 && boostGain <= Math.pow(10, 9 / 20) + 1e-6);
  assert.equal(computeLufsMakeupGainLinear(-80), 1.0); // silence gate

  assert.equal(isAnyAudioMasteringActive({ ...AUDIO_MASTERING_DEFAULTS, camCleanup: true }), true);
  assert.equal(isAnyAudioMasteringActive({ ...AUDIO_MASTERING_DEFAULTS, ebuR128Normalize: true }), true);

  // Build chain with fake AudioContext and verify CAM DSP & 0ms equal-power bypass transitions
  const biquads: Array<{ type: string; frequency: { value: number }; Q: { value: number }; gain: { value: number } }> = [];
  const fakeParam = (v = 0) => ({ value: v, setTargetAtTime(val: number) { this.value = val; } });
  const fakeCtx = {
    currentTime: 2.0,
    createBiquadFilter() {
      const node = { type: "lowpass", frequency: fakeParam(350), Q: fakeParam(1), gain: fakeParam(0), connect() {}, disconnect() {} };
      biquads.push(node);
      return node;
    },
    createDynamicsCompressor() {
      return { threshold: fakeParam(0), knee: fakeParam(0), ratio: fakeParam(1), attack: fakeParam(0.003), release: fakeParam(0.15), connect() {}, disconnect() {} };
    },
    createGain() {
      return { gain: fakeParam(1), connect() {}, disconnect() {} };
    },
    createWaveShaper() {
      return { curve: null, oversample: "none", connect() {}, disconnect() {} };
    },
    createChannelSplitter() { return { connect() {}, disconnect() {} }; },
    createChannelMerger() { return { connect() {}, disconnect() {} }; },
    createDelay() { return { delayTime: fakeParam(0), connect() {}, disconnect() {} }; },
  } as unknown as AudioContext;

  const chain = createAudioMasteringChain(fakeCtx, AUDIO_MASTERING_DEFAULTS);
  assert.ok(chain);
  assert.equal(chain.getMixState().bypassed, true);
  assert.equal(chain.getMixState().dry, 1);
  assert.equal(chain.getMixState().wet, 0);

  chain.apply({ ...AUDIO_MASTERING_DEFAULTS, camCleanup: true });
  assert.equal(chain.getMixState().bypassed, false);
  assert.equal(chain.getMixState().wet, 1);
  assert.equal(biquads[0].frequency.value, 90); // 90Hz HPF rumble cut
  assert.equal(biquads[1].gain.value, 4.0); // 2.9kHz dialogue boost
  assert.equal(biquads[2].gain.value, -5.5); // 380Hz room-reverb notch
  assert.equal(biquads[3].gain.value, -2.0); // 8.5kHz hiss tamer
  chain.dispose();
});

// ── 7. 0ms Speculative Desktop Click & 110ms-Coalesced Touch Seeks ──

test("0ms speculative desktop click toggles immediately and silently reverts on double-click fullscreen", () => {
  let paused = false;
  let now = 1000;
  let fullscreenCalls = 0;
  const toggles: Array<{ paused: boolean; silent: boolean }> = [];

  const coord = createDesktopClickCoordinator({
    now: () => now,
    isPaused: () => paused,
    setPaused: (next, opts) => {
      paused = next;
      toggles.push({ paused: next, silent: opts.silent });
    },
    onFullscreen: () => {
      fullscreenCalls += 1;
    },
  });

  // Click 1: 0ms speculative pause
  assert.equal(coord.handleClick(), "speculative-toggle");
  assert.equal(paused, true);
  assert.deepEqual(toggles[0], { paused: true, silent: false });

  // Click 2 within 280ms: silent revert + fullscreen (no double-icon flash!)
  now += 120;
  assert.equal(coord.handleClick(), "double-click-fullscreen");
  assert.equal(paused, false);
  assert.equal(fullscreenCalls, 1);
  assert.deepEqual(toggles[1], { paused: false, silent: true });
  coord.cancel();
});

test("110ms-coalesced touch seeks batch rapid triple-tap (+30s) into a single video seek commit", async () => {
  assert.equal(TOUCH_SEEK_COALESCE_MS, 110);
  const commits: Array<{ target: number; delta: number; side: string }> = [];
  const coalescer = createTouchSeekCoalescer({
    coalesceMs: 30,
    getCurrentTime: () => 100,
    getDuration: () => 1440,
    onCommitSeek: (target, delta, side) => {
      commits.push({ target, delta, side });
    },
  });

  const t1 = coalescer.tap(10, "right");
  const t2 = coalescer.tap(10, "right");
  const t3 = coalescer.tap(10, "right");
  assert.equal(t1.targetTimeSec, 110);
  assert.equal(t2.targetTimeSec, 120);
  assert.equal(t3.targetTimeSec, 130);
  assert.equal(commits.length, 0);

  await new Promise((r) => setTimeout(r, 50));
  assert.equal(commits.length, 1);
  assert.deepEqual(commits[0], { target: 130, delta: 30, side: "right" });
});

// ── 8. Unified Anime4K + ASS Screenshot Compositor ──

test("compositePlayerFrame composites active untainted Anime4K canvas + ASS canvas and falls back on CORS taint", () => {
  const drawn: unknown[] = [];
  let taintA4k = false;

  const makeMockCanvas = (w = 1920, h = 1080) =>
    ({
      width: w,
      height: h,
      getContext() {
        return {
          drawImage(src: unknown) {
            drawn.push(src);
          },
          getImageData() {
            if (taintA4k && drawn[drawn.length - 1] === a4kCanvas) {
              throw new Error("SecurityError: tainted canvas");
            }
            return { data: new Uint8ClampedArray(4) };
          },
        };
      },
    }) as unknown as HTMLCanvasElement;

  const target = makeMockCanvas(0, 0);
  const a4kCanvas = makeMockCanvas(1920, 1080);
  const assCanvas = makeMockCanvas(1920, 1080);
  const video = { videoWidth: 1280, videoHeight: 720, currentTime: 42 } as unknown as HTMLVideoElement;

  // Case 1: Untainted Anime4K + ASS canvas composited in order
  const res1 = compositePlayerFrame(target, {
    video,
    anime4kCanvas: a4kCanvas,
    assCanvas,
    burnSubtitles: true,
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.usedAnime4K, true);
  assert.equal(res1.usedAssCanvas, true);
  assert.equal(drawn[0], a4kCanvas);
  assert.equal(drawn[1], assCanvas);

  // Case 2: Tainted Anime4K falls back cleanly to <video> + ASS canvas
  drawn.length = 0;
  taintA4k = true;
  const res2 = compositePlayerFrame(target, {
    video,
    anime4kCanvas: a4kCanvas,
    assCanvas,
    burnSubtitles: true,
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.usedAnime4K, false);
  assert.equal(res2.usedAssCanvas, true);
  assert.equal(drawn[1], video);
  assert.equal(drawn[2], assCanvas);
});
