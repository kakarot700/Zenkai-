import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  capturePlaybackSwapSnapshot,
  normalizeHlsAudioTracks,
  normalizeNativeAudioTracks,
  resolveHotSwapRestore,
  shouldPrefetchAlternateLang,
} from "../../src/lib/playerHotSwap";

const nativePlayerSource = readFileSync(
  new URL("../../src/components/NativePlayer.tsx", import.meta.url),
  "utf8"
);
const watchAnimeSource = readFileSync(
  new URL("../../src/pages/WatchAnime.tsx", import.meta.url),
  "utf8"
);
const playerMenusSource = readFileSync(
  new URL("../../src/components/player/PlayerMenus.tsx", import.meta.url),
  "utf8"
);

test("capturePlaybackSwapSnapshot and resolveHotSwapRestore preserve currentTime, playbackRate, and paused state", () => {
  const playingSnap = capturePlaybackSwapSnapshot(
    { currentTime: 412.6, playbackRate: 1.5, paused: false },
    0,
    1
  );
  assert.deepEqual(playingSnap, {
    currentTime: 412.6,
    playbackRate: 1.5,
    paused: false,
  });

  const restoredPlaying = resolveHotSwapRestore(playingSnap, 1420);
  assert.deepEqual(restoredPlaying, {
    currentTime: 412.6,
    playbackRate: 1.5,
    shouldAutoplay: true,
  });

  const pausedSnap = capturePlaybackSwapSnapshot(
    { currentTime: 85.2, playbackRate: 1.25, paused: true },
    0,
    1
  );
  const restoredPaused = resolveHotSwapRestore(pausedSnap, 1420);
  assert.deepEqual(restoredPaused, {
    currentTime: 85.2,
    playbackRate: 1.25,
    shouldAutoplay: false,
  });

  // Clamps target time if new stream is slightly shorter than previous stream
  const clamped = resolveHotSwapRestore(
    { currentTime: 1425, playbackRate: 1.75, paused: false },
    1420
  );
  assert.equal(clamped.currentTime, 1419.5);
  assert.equal(clamped.playbackRate, 1.75);
  assert.equal(clamped.shouldAutoplay, true);

  // Falls back to clockStore time and speedRef when video element already reset
  const fallbackSnap = capturePlaybackSwapSnapshot(
    { currentTime: 0, playbackRate: Number.NaN, paused: false },
    180.5,
    1.25
  );
  assert.deepEqual(fallbackSnap, {
    currentTime: 180.5,
    playbackRate: 1.25,
    paused: false,
  });
});

test("normalizeHlsAudioTracks maps multi-audio playlists and generates clean fallback labels", () => {
  assert.deepEqual(normalizeHlsAudioTracks([]), []);
  assert.deepEqual(normalizeHlsAudioTracks(null), []);

  const tracks = normalizeHlsAudioTracks([
    { id: 0, name: "Japanese (Original)", lang: "ja" },
    { id: 1, name: "", lang: "en" },
    { id: 2, name: "   ", lang: "" },
  ]);

  assert.deepEqual(tracks, [
    { id: 0, label: "Japanese (Original)", lang: "ja" },
    { id: 1, label: "EN", lang: "en" },
    { id: 2, label: "Track 3", lang: undefined },
  ]);
});

test("normalizeNativeAudioTracks extracts Safari video.audioTracks list and active enabled index", () => {
  const empty = normalizeNativeAudioTracks(null);
  assert.deepEqual(empty, { tracks: [], activeIndex: -1 });

  const trackList = {
    length: 2,
    0: { id: "a0", label: "Japanese", language: "ja", enabled: false },
    1: { id: "a1", label: "English Dub", language: "en", enabled: true },
  };
  const result = normalizeNativeAudioTracks(trackList);
  assert.deepEqual(result, {
    tracks: [
      { id: 0, label: "Japanese", lang: "ja" },
      { id: 1, label: "English Dub", lang: "en" },
    ],
    activeIndex: 1,
  });
});

test("shouldPrefetchAlternateLang enforces hasBothTracks, matching episode, online, and !saveData gates", () => {
  assert.equal(
    shouldPrefetchAlternateLang({
      hasBothTracks: true,
      altEpisodeMatches: true,
      online: true,
      saveData: false,
    }),
    true
  );

  assert.equal(
    shouldPrefetchAlternateLang({
      hasBothTracks: false,
      altEpisodeMatches: true,
      online: true,
      saveData: false,
    }),
    false,
    "blocks when show lacks both tracks"
  );

  assert.equal(
    shouldPrefetchAlternateLang({
      hasBothTracks: true,
      altEpisodeMatches: false,
      online: true,
      saveData: false,
    }),
    false,
    "blocks when active episode does not exist on alternate track"
  );

  assert.equal(
    shouldPrefetchAlternateLang({
      hasBothTracks: true,
      altEpisodeMatches: true,
      online: false,
      saveData: false,
    }),
    false,
    "blocks when offline"
  );

  assert.equal(
    shouldPrefetchAlternateLang({
      hasBothTracks: true,
      altEpisodeMatches: true,
      online: true,
      saveData: true,
    }),
    false,
    "blocks when Save-Data is enabled"
  );
});

test("NativePlayer, PlayerMenus, and WatchAnime wire HLS multi-audio events, episode-keyed mounting, and in-place lang swap", () => {
  assert.match(nativePlayerSource, /Hls\.Events\.AUDIO_TRACKS_UPDATED/);
  assert.match(nativePlayerSource, /Hls\.Events\.AUDIO_TRACK_SWITCHED/);
  assert.match(nativePlayerSource, /hls\.audioTrack\s*=\s*trackId/);
  assert.match(nativePlayerSource, /audioTracks\?: NativeAudioTrackListLike/);
  assert.match(nativePlayerSource, /setCues\(\[\]\)/);

  const playerTypesSource = readFileSync(
    new URL("../../src/components/player/types.ts", import.meta.url),
    "utf8"
  );
  assert.match(playerTypesSource, /export type ActiveMenu =[\s\S]*?"audio"/);
  assert.match(playerMenusSource, /menu === "audio"/);

  assert.match(watchAnimeSource, /key=\{`native-\$\{id\}`\}/);
  assert.match(watchAnimeSource, /shouldPrefetchAlternateLang/);
  assert.match(watchAnimeSource, /sameEpisode \? \{ replace: true \} : undefined/);
});
