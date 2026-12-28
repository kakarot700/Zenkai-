import test from "node:test";
import assert from "node:assert/strict";
import {
  buildMediaMetadataInit,
  createMediaSessionController,
  type MediaSessionLike,
} from "../../src/hooks/useMediaSession";
import { createPlaybackClockStore } from "../../src/lib/playbackClockStore";

class FakeMediaMetadata {
  title: string;
  artist: string;
  album: string;
  artwork: MediaImage[];

  constructor(init: MediaMetadataInit = {}) {
    this.title = init.title ?? "";
    this.artist = init.artist ?? "";
    this.album = init.album ?? "";
    this.artwork = init.artwork ?? [];
  }
}

function createFakeMediaSession() {
  const handlers = new Map<MediaSessionAction, MediaSessionActionHandler | null>();
  const positionCalls: MediaPositionState[] = [];
  const mediaSession: MediaSessionLike = {
    metadata: null,
    playbackState: "none",
    setActionHandler(action, handler) {
      handlers.set(action, handler);
    },
    setPositionState(state) {
      if (state) positionCalls.push({ ...state });
    },
  };
  return { mediaSession, handlers, positionCalls };
}

test("buildMediaMetadataInit derives title, artist/album, and deduplicated poster/banner artwork", () => {
  const meta = buildMediaMetadataInit({
    title: "Frieren · Ep 1",
    subtitleMeta: "The Journey's End",
    poster: "https://cdn.example/poster.jpg",
    banner: "https://cdn.example/banner.jpg",
  });

  assert.equal(meta.title, "Frieren · Ep 1");
  assert.equal(meta.artist, "The Journey's End");
  assert.equal(meta.album, "Zenkai");
  assert.deepEqual(meta.artwork, [
    { src: "https://cdn.example/poster.jpg" },
    { src: "https://cdn.example/banner.jpg" },
  ]);

  const deduped = buildMediaMetadataInit({
    title: "   ",
    subtitleMeta: "",
    poster: "https://cdn.example/same.jpg",
    banner: "https://cdn.example/same.jpg",
  });
  assert.equal(deduped.title, "Zenkai");
  assert.equal(deduped.artist, "Zenkai");
  assert.deepEqual(deduped.artwork, [{ src: "https://cdn.example/same.jpg" }]);
});

test("createMediaSessionController no-ops safely when navigator.mediaSession is unavailable", () => {
  const clockStore = createPlaybackClockStore();
  const controller = createMediaSessionController({
    mediaSession: null,
    MediaMetadataCtor: null,
  });

  assert.equal(controller.supported, false);
  controller.updateMetadata({ title: "Ep 1" });
  controller.updatePlaybackState("playing");
  controller.updatePositionState({ duration: 120, position: 10, playbackRate: 1 }, true);
  controller.updateHandlers({
    onPlay: () => undefined,
    onPause: () => undefined,
    onSeekBackward: () => undefined,
    onSeekForward: () => undefined,
    onSeekTo: () => undefined,
  });
  const unsub = controller.bindClockStore(clockStore, () => ({ duration: 120, playbackRate: 1 }));
  clockStore.setCurrentTime(15);
  unsub();
  controller.cleanup();
});

test("createMediaSessionController sets metadata, playbackState, throttles setPositionState, and clamps/skips invalid durations", () => {
  let nowMs = 1_000;
  const { mediaSession, positionCalls } = createFakeMediaSession();
  const clockStore = createPlaybackClockStore();

  const controller = createMediaSessionController({
    mediaSession,
    MediaMetadataCtor: FakeMediaMetadata as unknown as typeof MediaMetadata,
    now: () => nowMs,
    throttleMs: 1_000,
  });

  assert.equal(controller.supported, true);

  controller.updateMetadata({
    title: "Dandadan · Ep 3",
    subtitleMeta: "It's a Granny vs. Granny Clash!",
    poster: "https://cdn.example/p.jpg",
    banner: null,
  });
  const meta = mediaSession.metadata as unknown as FakeMediaMetadata;
  assert.equal(meta.title, "Dandadan · Ep 3");
  assert.equal(meta.artist, "It's a Granny vs. Granny Clash!");
  assert.deepEqual(meta.artwork, [{ src: "https://cdn.example/p.jpg" }]);

  controller.updatePlaybackState("playing");
  assert.equal(mediaSession.playbackState, "playing");

  // Skip when duration is zero or non-finite
  controller.updatePositionState({ duration: 0, position: 5, playbackRate: 1 }, true);
  controller.updatePositionState({ duration: Number.NaN, position: 5, playbackRate: 1 }, true);
  controller.updatePositionState({ duration: Number.POSITIVE_INFINITY, position: 5, playbackRate: 1 }, true);
  assert.equal(positionCalls.length, 0);

  // Bind clock store and verify throttling
  const duration = 120;
  let playbackRate = 1;
  const unsub = controller.bindClockStore(clockStore, () => ({ duration, playbackRate }));

  clockStore.setCurrentTime(10);
  assert.equal(positionCalls.length, 1);
  assert.deepEqual(positionCalls[0], { duration: 120, playbackRate: 1, position: 10 });

  // Within 1000ms throttle window -> skipped
  nowMs += 400;
  clockStore.setCurrentTime(10.4);
  assert.equal(positionCalls.length, 1);

  // Past 1000ms throttle window -> emitted
  nowMs += 700;
  clockStore.setCurrentTime(11.1);
  assert.equal(positionCalls.length, 2);
  assert.deepEqual(positionCalls[1], { duration: 120, playbackRate: 1, position: 11.1 });

  // Immediate update bypasses throttle and clamps position to [0, duration]
  nowMs += 50;
  playbackRate = 1.5;
  controller.updatePositionState({ duration, position: 999, playbackRate }, true);
  assert.equal(positionCalls.length, 3);
  assert.deepEqual(positionCalls[2], { duration: 120, playbackRate: 1.5, position: 120 });

  controller.updatePositionState({ duration, position: -5, playbackRate }, true);
  assert.equal(positionCalls.length, 4);
  assert.deepEqual(positionCalls[3], { duration: 120, playbackRate: 1.5, position: 0 });

  unsub();
  controller.cleanup();
  assert.equal(mediaSession.playbackState, "none");
});

test("createMediaSessionController registers all seven action handlers conditionally and clears them on cleanup", () => {
  const { mediaSession, handlers } = createFakeMediaSession();
  const controller = createMediaSessionController({
    mediaSession,
    MediaMetadataCtor: FakeMediaMetadata as unknown as typeof MediaMetadata,
  });

  const events: string[] = [];
  controller.updateHandlers({
    onPlay: () => events.push("play"),
    onPause: () => events.push("pause"),
    onSeekBackward: (sec) => events.push(`back:${sec}`),
    onSeekForward: (sec) => events.push(`fwd:${sec}`),
    onSeekTo: (sec) => events.push(`to:${sec}`),
    hasPrev: false,
    hasNext: true,
    onPrevEpisode: () => events.push("prev"),
    onNextEpisode: () => events.push("next"),
  });

  assert.equal(handlers.get("previoustrack"), null, "previoustrack is null when hasPrev is false");
  assert.equal(typeof handlers.get("nexttrack"), "function", "nexttrack is bound when hasNext is true");

  handlers.get("play")?.({ action: "play" });
  handlers.get("pause")?.({ action: "pause" });
  handlers.get("seekbackward")?.({ action: "seekbackward" });
  handlers.get("seekbackward")?.({ action: "seekbackward", seekOffset: 5 });
  handlers.get("seekforward")?.({ action: "seekforward", seekOffset: 15 });
  handlers.get("seekto")?.({ action: "seekto", seekTime: 42.5 });
  handlers.get("nexttrack")?.({ action: "nexttrack" });

  assert.deepEqual(events, ["play", "pause", "back:10", "back:5", "fwd:15", "to:42.5", "next"]);

  // Enable previoustrack and disable nexttrack
  controller.updateHandlers({
    onPlay: () => undefined,
    onPause: () => undefined,
    onSeekBackward: () => undefined,
    onSeekForward: () => undefined,
    onSeekTo: () => undefined,
    hasPrev: true,
    hasNext: false,
    onPrevEpisode: () => events.push("prev"),
    onNextEpisode: undefined,
  });
  assert.equal(typeof handlers.get("previoustrack"), "function");
  assert.equal(handlers.get("nexttrack"), null);
  handlers.get("previoustrack")?.({ action: "previoustrack" });
  assert.equal(events[events.length - 1], "prev");

  // Cleanup resets all seven handlers to null and playbackState to "none"
  controller.updatePlaybackState("playing");
  controller.cleanup();

  for (const action of [
    "play",
    "pause",
    "seekbackward",
    "seekforward",
    "seekto",
    "previoustrack",
    "nexttrack",
  ] as const) {
    assert.equal(handlers.get(action), null, `${action} cleared on cleanup`);
  }
  assert.equal(mediaSession.playbackState, "none");
});
