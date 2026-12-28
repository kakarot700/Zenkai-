import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import PlayerSubtitleOverlay from "../../src/components/player/PlayerSubtitleOverlay";
import SpoilerSafeRecapSheet from "../../src/components/player/SpoilerSafeRecapSheet";
import { createPlaybackClockStore } from "../../src/lib/playbackClockStore";
import usePlayerSettings from "../../src/lib/playerSettings";
import {
  resolveSmartSpeedPlaybackRate,
  tokenizeJapanese,
} from "../../src/lib/immersionStudio";
import {
  buildPreviouslyOnRecap,
  buildSpoilerSafeCharactersFromMetadata,
  buildWhoIsThatCastSheet,
  resolveRecapSheetTabs,
  type SpoilerSafeSeriesData,
} from "../../src/lib/spoilerSafeRecap";
import {
  extractFingerprintFromPcm,
  matchCrossEpisodeWindow,
  saveMarkerFingerprintReferences,
  SeriesFingerprintStore,
  type StorageLike,
} from "../../src/lib/audioFingerprintSkip";
import type { VttCue } from "../../src/lib/subtitles";

const nativePlayerSource = readFileSync(
  new URL("../../src/components/NativePlayer.tsx", import.meta.url),
  "utf8"
);
const watchAnimeSource = readFileSync(
  new URL("../../src/pages/WatchAnime.tsx", import.meta.url),
  "utf8"
);
const immersionDrawerSource = readFileSync(
  new URL("../../src/components/ImmersionStudioDrawer.tsx", import.meta.url),
  "utf8"
);

function makeMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function synthesizeThemePcm(durationSec: number, sampleRate: number, startSec: number, endSec: number): Float32Array {
  const total = Math.floor(durationSec * sampleRate);
  const pcm = new Float32Array(total);
  const chords = [
    [220, 440, 659.25],
    [261.63, 523.25, 783.99],
    [293.66, 587.33, 880],
    [329.63, 659.25, 987.77],
  ];
  for (let i = 0; i < total; i += 1) {
    const t = i / sampleRate;
    if (t >= startSec && t < endSec) {
      const localT = t - startSec;
      const chord = chords[Math.floor(localT / 3) % chords.length];
      let sample = 0;
      for (let c = 0; c < chord.length; c += 1) {
        sample += Math.sin(2 * Math.PI * chord[c] * localT) * (0.25 / (c + 1));
      }
      pcm[i] = sample * 1.3;
    } else {
      pcm[i] = Math.sin(2 * Math.PI * 190 * t) * 0.05;
    }
  }
  return pcm;
}

// ── 1. Immersion Studio clickable <ruby> stage wiring ────────

test("PlayerSubtitleOverlay renders clickable <ruby> stage tokens when immersionMode and tokenizeLine are wired", () => {
  const clockStore = createPlaybackClockStore();
  clockStore.setCurrentTime(12.5);
  const cues: VttCue[] = [
    { start: 10, end: 15, text: "仲間を守るのが約束だ！" },
  ];

  const defaultSubs = usePlayerSettings.getState().subtitles;
  // Active immersionMode + tokenizeLine -> renders <ruby> + clickable stage tokens
  const htmlImmersion = renderToStaticMarkup(
    createElement(PlayerSubtitleOverlay, {
      clockStore,
      activeTrackUrl: "https://subs.test/jp.vtt",
      cues,
      subtitlesPrefs: defaultSubs,
      controlsVisible: false,
      locked: false,
      immersionMode: true,
      tokenizeLine: tokenizeJapanese,
    })
  );
  assert.ok(htmlImmersion.includes('data-testid="immersion-ruby-cue"'), "renders immersion ruby cue container");
  assert.ok(htmlImmersion.includes('data-testid="immersion-stage-token"'), "renders clickable stage token buttons");
  assert.ok(htmlImmersion.includes("<ruby"), "renders <ruby> markup for kanji readings");
  assert.ok(htmlImmersion.includes("なかま"), "renders furigana reading for 仲間");
  assert.ok(htmlImmersion.includes("やくそく"), "renders furigana reading for 約束");

  // Inactive immersionMode -> renders standard cue without clickable ruby buttons
  const htmlStandard = renderToStaticMarkup(
    createElement(PlayerSubtitleOverlay, {
      clockStore,
      activeTrackUrl: "https://subs.test/jp.vtt",
      cues,
      subtitlesPrefs: defaultSubs,
      controlsVisible: false,
      locked: false,
      immersionMode: false,
      tokenizeLine: undefined,
    })
  );
  assert.equal(htmlStandard.includes('data-testid="immersion-stage-token"'), false);
  assert.ok(htmlStandard.includes("仲間を守るのが約束だ！"));
});

test("NativePlayer lazily loads tokenizeJapanese and wires tokenizeLine + stage token selection into ImmersionStudioDrawer", () => {
  assert.match(
    nativePlayerSource,
    /import\("@\/lib\/immersionStudio"\)[\s\S]*?tokenizeJapanese/,
    "NativePlayer lazily imports tokenizeJapanese from immersionStudio"
  );
  assert.match(
    nativePlayerSource,
    /<PlayerSubtitleOverlay[\s\S]*?immersionMode=\{immersionOpen\}[\s\S]*?tokenizeLine=\{immersionOpen \? immersionTokenizer : undefined\}/,
    "NativePlayer passes tokenizeLine into PlayerSubtitleOverlay when immersionOpen is active"
  );
  assert.match(
    nativePlayerSource,
    /<ImmersionStudioDrawer[\s\S]*?selectedStageToken=\{stageImmersionToken\}/,
    "NativePlayer forwards stage-clicked tokens to ImmersionStudioDrawer"
  );
  assert.ok(
    immersionDrawerSource.includes("selectedStageToken"),
    "ImmersionStudioDrawer accepts selectedStageToken for stage-triggered lookup"
  );
});

// ── 2. Immersion Studio Smart Speed playbackRate wiring ──────

test("resolveSmartSpeedPlaybackRate speeds up during long non-dialogue gaps and restores normal rate", () => {
  const cues: VttCue[] = [
    { start: 5, end: 8, text: "First line" },
    { start: 20, end: 23, text: "Second line after 12s gap" },
    { start: 24, end: 27, text: "Third line after 1s short gap" },
  ];
  const cfg = {
    enabled: true,
    baseSpeed: 1.0,
    fastSpeed: 1.5,
    minSilenceGapSec: 2.5,
    leadInSec: 0.25,
    leadOutSec: 0.2,
  };

  // Inside active dialogue -> normal user speed
  assert.equal(
    resolveSmartSpeedPlaybackRate({
      cues,
      currentTimeSec: 6.5,
      baseSpeed: 1.1,
      smartSpeedConfig: cfg,
      subtitlesAvailable: true,
    }),
    1.1
  );

  // Inside long non-dialogue gap (8s -> 20s) -> fastSpeed
  assert.equal(
    resolveSmartSpeedPlaybackRate({
      cues,
      currentTimeSec: 14.0,
      baseSpeed: 1.1,
      smartSpeedConfig: cfg,
      subtitlesAvailable: true,
    }),
    1.5
  );

  // Inside short gap (23s -> 24s, < 2.5s) -> stays at normal user speed
  assert.equal(
    resolveSmartSpeedPlaybackRate({
      cues,
      currentTimeSec: 23.5,
      baseSpeed: 1.1,
      smartSpeedConfig: cfg,
      subtitlesAvailable: true,
    }),
    1.1
  );

  // Immediately restores normal user speed when disabled
  assert.equal(
    resolveSmartSpeedPlaybackRate({
      cues,
      currentTimeSec: 14.0,
      baseSpeed: 1.25,
      smartSpeedConfig: { ...cfg, enabled: false },
      subtitlesAvailable: true,
    }),
    1.25
  );

  // Immediately restores normal user speed when subtitles are unavailable
  assert.equal(
    resolveSmartSpeedPlaybackRate({
      cues,
      currentTimeSec: 14.0,
      baseSpeed: 1.25,
      smartSpeedConfig: cfg,
      subtitlesAvailable: false,
    }),
    1.25
  );

  // Yields (returns null) while Hold-to-2x boost is active
  assert.equal(
    resolveSmartSpeedPlaybackRate({
      cues,
      currentTimeSec: 14.0,
      baseSpeed: 1.0,
      smartSpeedConfig: cfg,
      subtitlesAvailable: true,
      holdBoostActive: true,
    }),
    null
  );
});

test("NativePlayer wires smartSpeedConfig to video.playbackRate via resolveSmartSpeedPlaybackRate", () => {
  assert.match(
    nativePlayerSource,
    /resolveSmartSpeedPlaybackRate\(\{[\s\S]*?smartSpeedConfig,/,
    "NativePlayer evaluates resolveSmartSpeedPlaybackRate with smartSpeedConfig"
  );
  assert.match(
    nativePlayerSource,
    /currentVideo\.playbackRate = targetRate/,
    "NativePlayer applies Smart Speed targetRate to video.playbackRate"
  );
  assert.match(
    nativePlayerSource,
    /currentVideo\.playbackRate = normalSpeed/,
    "NativePlayer restores user's normal playbackRate when Smart Speed is disabled or subtitles are unavailable"
  );
});

// ── 3. Spoiler-Safe Recap & Cast population & empty-tab gating ──

test("buildSpoilerSafeCharactersFromMetadata populates spoiler-safe cast records from AniList metadata", () => {
  const records = buildSpoilerSafeCharactersFromMetadata(
    [
      {
        id: 101,
        name: "Frieren >!dies in Episode 28!<",
        native: "フリーレン",
        role: "MAIN",
        image: "https://cdn.anilist.co/frieren.jpg",
        va: { name: "Atsumi Tanezaki", language: "Japanese" },
      },
      {
        id: 102,
        name: "Fern",
        native: "フェルン",
        role: "SUPPORTING",
        image: null,
        va: null,
      },
      // Duplicate id should be deduplicated
      {
        id: 101,
        name: "Frieren Duplicate",
        role: "MAIN",
      },
    ],
    4
  );

  assert.equal(records.length, 2);
  assert.equal(records[0].id, "101");
  assert.ok(!records[0].name.includes("dies in Episode 28"), "strips spoiler markup from character name");
  assert.equal(records[0].nativeName, "フリーレン");
  assert.equal(records[0].imageUrl, "https://cdn.anilist.co/frieren.jpg");
  assert.equal(records[0].baseDescription, "Voiced by Atsumi Tanezaki (Japanese).");
  assert.equal(records[0].milestones[0].status, "unknown", "never fabricates alive/deceased status");
  assert.equal(records[0].milestones[0].role, "Main");

  assert.equal(records[1].name, "Fern");
  assert.equal(records[1].baseDescription, "Supporting cast member.");
  assert.equal(records[1].milestones[0].role, "Supporting");
});

test("resolveRecapSheetTabs and SpoilerSafeRecapSheet gate empty Cast/Recap tabs cleanly", () => {
  const castOnlyData: SpoilerSafeSeriesData = {
    seriesId: "al-154587",
    seriesTitle: "Frieren",
    episodes: [],
    characters: buildSpoilerSafeCharactersFromMetadata(
      [{ id: 1, name: "Frieren", role: "MAIN", va: { name: "Atsumi Tanezaki", language: "Japanese" } }],
      1
    ),
  };
  const recapOnlyData: SpoilerSafeSeriesData = {
    seriesId: "al-154587",
    seriesTitle: "Frieren",
    episodes: [
      { episode: 1, title: "The Journey's End", summary: "A decade-long quest concludes.", keyEvents: [] },
    ],
    characters: [],
  };
  const bothData: SpoilerSafeSeriesData = {
    ...recapOnlyData,
    characters: castOnlyData.characters,
  };
  const emptyData: SpoilerSafeSeriesData = {
    seriesId: "al-0",
    seriesTitle: "Unknown",
    episodes: [],
    characters: [],
  };

  // Episode 1 with cast metadata: hide empty Recap tab and show Cast directly
  const castOnlyTabs = resolveRecapSheetTabs(
    buildPreviouslyOnRecap(castOnlyData, 1),
    buildWhoIsThatCastSheet(castOnlyData, 1)
  );
  assert.equal(castOnlyTabs.showRecapTab, false);
  assert.equal(castOnlyTabs.showCastTab, true);
  assert.equal(castOnlyTabs.showSwitcher, false);
  assert.equal(castOnlyTabs.defaultTab, "cast");

  // Episode 2 with recap only (no characters): hide empty Cast tab
  const recapOnlyTabs = resolveRecapSheetTabs(
    buildPreviouslyOnRecap(recapOnlyData, 2),
    buildWhoIsThatCastSheet(recapOnlyData, 2)
  );
  assert.equal(recapOnlyTabs.showRecapTab, true);
  assert.equal(recapOnlyTabs.showCastTab, false);
  assert.equal(recapOnlyTabs.showSwitcher, false);
  assert.equal(recapOnlyTabs.defaultTab, "recap");

  // Both present: show switcher
  const bothTabs = resolveRecapSheetTabs(
    buildPreviouslyOnRecap(bothData, 2),
    buildWhoIsThatCastSheet(bothData, 2)
  );
  assert.equal(bothTabs.showSwitcher, true);

  // Rendered SpoilerSafeRecapSheet checks
  const htmlCastOnly = renderToStaticMarkup(
    createElement(SpoilerSafeRecapSheet, {
      open: true,
      onClose: () => {},
      seriesData: castOnlyData,
      currentEpisode: 1,
    })
  );
  assert.ok(htmlCastOnly.includes('data-testid="spoiler-safe-cast-section"'));
  assert.ok(htmlCastOnly.includes("Frieren"));
  assert.equal(htmlCastOnly.includes("Previously On…"), false, "hides empty Recap tab");

  const htmlRecapOnly = renderToStaticMarkup(
    createElement(SpoilerSafeRecapSheet, {
      open: true,
      onClose: () => {},
      seriesData: recapOnlyData,
      currentEpisode: 2,
    })
  );
  assert.ok(htmlRecapOnly.includes('data-testid="spoiler-safe-recap-section"'));
  assert.equal(htmlRecapOnly.includes("Who Is That?"), false, "hides empty Cast tab");

  const htmlEmpty = renderToStaticMarkup(
    createElement(SpoilerSafeRecapSheet, {
      open: true,
      onClose: () => {},
      seriesData: emptyData,
      currentEpisode: 1,
    })
  );
  assert.ok(htmlEmpty.includes('data-testid="spoiler-safe-empty-state"'));
  assert.equal(htmlEmpty.includes("Who Is That?"), false);

  assert.match(
    watchAnimeSource,
    /characters:\s*buildSpoilerSafeCharactersFromMetadata\(show\.characters,\s*ep\)/,
    "WatchAnime populates recapSeriesData.characters from show.characters"
  );
});

// ── 4. Audio-Fingerprint SeriesFingerprintStore.saveReference() wiring ──

test("saveMarkerFingerprintReferences persists OP/ED clips to SeriesFingerprintStore and enables cross-episode matching", () => {
  const storage = makeMemoryStorage();
  const store = new SeriesFingerprintStore({ storage });

  // Episode 1: OP at 30s..75s (45s musical segment)
  const ep1Pcm = synthesizeThemePcm(120, 8000, 30, 75);
  const ep1Fp = extractFingerprintFromPcm(ep1Pcm, 8000, { frameRateHz: 2, fftSize: 512 });

  const saved = saveMarkerFingerprintReferences(store, "mal:52991", ep1Fp, [
    { type: "op", start: 30, end: 75 },
    { type: "recap", start: 0, end: 25 }, // non-OP/ED ignored
  ]);
  assert.deepEqual(saved, ["op"]);

  // Verify persistence across store reload
  const reloadedStore = new SeriesFingerprintStore({ storage });
  const refs = reloadedStore.getReferences("mal:52991");
  assert.ok(refs.op, "OP reference persisted in SeriesFingerprintStore");
  assert.equal(refs.ed, null);

  // Episode 2: same OP shifted to 15s..60s -> cross-episode match succeeds using stored reference
  const ep2Pcm = synthesizeThemePcm(120, 8000, 15, 60);
  const ep2Fp = extractFingerprintFromPcm(ep2Pcm, 8000, { frameRateHz: 2, fftSize: 512 });
  const matched = matchCrossEpisodeWindow(ep2Fp, refs.op, { type: "op", minSimilarity: 0.65 });
  assert.ok(matched, "cross-episode OP match succeeds using persisted reference");
  assert.ok(Math.abs(matched.start - 15) <= 2, `expected OP start ~15s, got ${matched.start}s`);

  // Rejects silent clips so CORS-tainted / silent frames never poison the store
  const silentFp = extractFingerprintFromPcm(new Float32Array(8000 * 100), 8000, {
    frameRateHz: 2,
    fftSize: 512,
  });
  const savedSilent = saveMarkerFingerprintReferences(store, "mal:99999", silentFp, [
    { type: "op", start: 10, end: 55 },
  ]);
  assert.deepEqual(savedSilent, []);
  assert.equal(store.getReferences("mal:99999").op, null);
});

test("NativePlayer wires saveMarkerFingerprintReferences for AniSkip, heuristic detection, and user-confirmed skips", () => {
  assert.match(
    nativePlayerSource,
    /saveMarkerFingerprintReferences\([\s\S]*?store,[\s\S]*?seriesKey,[\s\S]*?collector\.getFingerprint\(\)/,
    "NativePlayer saves OP/ED fingerprint references into SeriesFingerprintStore"
  );
  assert.ok(
    nativePlayerSource.includes("persistConfirmedSkipReference("),
    "NativePlayer persists fingerprint references on user-confirmed skip actions"
  );
  assert.match(
    nativePlayerSource,
    /useEffect\(\(\) => \{\s*if \(\s*durationBucket <= 0 \|\|\s*!aniSkipSettled \|\|\s*!videoRef\.current \|\|\s*\(!hasUserGesture && !hasUserGestureRef\.current\) \|\|\s*!canAttachWebAudio\(videoRef\.current\)\s*\)/,
    "NativePlayer gates audio-fingerprint collector on user gesture and CORS-safe Web Audio"
  );
  assert.match(
    nativePlayerSource,
    /\}, \[durationBucket, aniSkipSettled, hasUserGesture, malId, animeId, episodeKey, title, mergedSkipMarkers\]\);/,
    "NativePlayer re-evaluates audio-fingerprint reference learner once hasUserGesture becomes true"
  );
});

test("WatchAnime binds prefetched next-episode URL to episodeKey, clears on ep/catalogId/lang change, and preserves NativePlayer key", () => {
  assert.ok(
    watchAnimeSource.includes("key={`native-${id}`}"),
    "WatchAnime preserves key={`native-${id}`} on NativePlayer across episode transitions"
  );
  assert.match(
    watchAnimeSource,
    /useEffect\(\(\) => \{\s*setNextPrefetched\(null\);\s*preCacheTriggeredRef\.current = null;\s*\}, \[ep, catalogId, lang\]\);/,
    "WatchAnime clears nextPrefetched and preCacheTriggeredRef whenever ep, catalogId, or lang changes"
  );
  assert.ok(
    watchAnimeSource.includes("resolveGaplessNextEpisodeSpec({"),
    "WatchAnime resolves nextEpisodeSpec through episode-keyed resolveGaplessNextEpisodeSpec"
  );
  assert.match(
    watchAnimeSource,
    /onGaplessSwap=\{\s*autoNext && !skipFiller && next !== null/,
    "WatchAnime disables onGaplessSwap when autoNext is off or skipFiller is active"
  );
});

test("NativePlayer wires HLS pre-warm bridge, keeps slot B mounted for finales, and tracks activeSlot ownership", () => {
  assert.match(
    nativePlayerSource,
    /createGaplessBingeController\(\{[\s\S]*?attachSource:\s*attachStandbyVideoSource,[\s\S]*?detachSource:[\s\S]*?onTransferAudioMastering:\s*transferAudioMasteringOnSwap,/,
    "NativePlayer passes attachSource, detachSource, and onTransferAudioMastering to createGaplessBingeController"
  );
  assert.ok(
    nativePlayerSource.includes(
      "const mountStandbySlotB = allowStandbyDecoder && (Boolean(nextEpisodeSpec) || slotBIsActive);"
    ) && nativePlayerSource.includes("{mountStandbySlotB && ("),
    "NativePlayer mounts standby slot B on demand and keeps it mounted while active (even when nextEpisodeSpec is null on finales)"
  );
  assert.ok(
    !nativePlayerSource.includes("{allowStandbyDecoder && nextEpisodeSpec && ("),
    "NativePlayer no longer unmounts slot B when nextEpisodeSpec becomes null"
  );
  assert.ok(
    nativePlayerSource.includes('data-slot="A"') && nativePlayerSource.includes('data-slot="B"'),
    "NativePlayer renders both slot A and slot B video elements with explicit slot ownership"
  );
  assert.ok(
    nativePlayerSource.includes("<Anime4KCanvasBridge") &&
      nativePlayerSource.includes("video={activeVideoElement}"),
    "NativePlayer routes Anime4KCanvasBridge to the currently active slot video element"
  );
  assert.match(
    nativePlayerSource,
    /createPlayerVideoBackdrop\(\{ container, video, canvas \}\);[\s\S]*?\}, \[activeSlot\]\);/,
    "NativePlayer re-binds backdropCanvasRef controller whenever activeSlot flips"
  );
  assert.ok(
    nativePlayerSource.includes("gaplessPromotedRef.current"),
    "NativePlayer promotes pre-warmed standby HLS instance and skips redundant stream loading on swap"
  );
});

