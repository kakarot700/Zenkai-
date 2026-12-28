// ─────────────────────────────────────────────────────────────
//  OS MediaSession Hook & Pure Controller
//
//  Integrates NativePlayer with OS lock screens, notification trays,
//  and hardware media keys (`navigator.mediaSession`).
//  - Runtime feature-detected for Chrome 64+ WebView safety
//  - Subscribes to `clockStore.subscribeTime` with throttling so
//    NativePlayer performs zero top-level React re-renders on `timeupdate`
// ─────────────────────────────────────────────────────────────

import { useEffect, useRef, type RefObject } from "react";
import type { PlaybackClockStore } from "@/lib/playbackClockStore";

export type MediaSessionSupportedAction =
  | "play"
  | "pause"
  | "seekbackward"
  | "seekforward"
  | "seekto"
  | "previoustrack"
  | "nexttrack";

const ALL_ACTIONS: readonly MediaSessionSupportedAction[] = [
  "play",
  "pause",
  "seekbackward",
  "seekforward",
  "seekto",
  "previoustrack",
  "nexttrack",
];

export const DEFAULT_MEDIA_SESSION_THROTTLE_MS = 1000;
const DEFAULT_SEEK_OFFSET_SEC = 10;

export interface MediaSessionMetadataInput {
  title: string;
  subtitleMeta?: string;
  poster?: string | null;
  banner?: string | null;
}

export interface MediaSessionLike {
  metadata: MediaMetadata | null;
  playbackState: MediaSessionPlaybackState;
  setActionHandler?: (
    action: MediaSessionAction,
    handler: MediaSessionActionHandler | null
  ) => void;
  setPositionState?: (state?: MediaPositionState) => void;
}

export interface MediaSessionEnvironment {
  mediaSession?: MediaSessionLike | null;
  MediaMetadataCtor?: typeof MediaMetadata | null;
  now?: () => number;
  throttleMs?: number;
}

export interface MediaSessionHandlers {
  onPlay: () => void;
  onPause: () => void;
  onSeekBackward: (offsetSec: number) => void;
  onSeekForward: (offsetSec: number) => void;
  onSeekTo: (timeSec: number) => void;
  hasPrev?: boolean;
  hasNext?: boolean;
  onPrevEpisode?: () => void;
  onNextEpisode?: () => void;
}

export interface MediaSessionPositionInput {
  duration: number;
  position: number;
  playbackRate: number;
}

export interface UseMediaSessionOptions extends MediaSessionMetadataInput, MediaSessionHandlers {
  clockStore: PlaybackClockStore;
  videoRef?: RefObject<HTMLVideoElement | null>;
  playing: boolean;
  duration: number;
  playbackRate: number;
}

export function buildMediaMetadataInit(input: MediaSessionMetadataInput): MediaMetadataInit {
  const artwork: MediaImage[] = [];
  const seen = new Set<string>();
  const addArt = (url?: string | null) => {
    const trimmed = typeof url === "string" ? url.trim() : "";
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    artwork.push({ src: trimmed });
  };

  addArt(input.poster);
  addArt(input.banner);

  const cleanTitle = input.title.trim() || "Zenkai";
  const cleanSubtitle = typeof input.subtitleMeta === "string" ? input.subtitleMeta.trim() : "";

  return {
    title: cleanTitle,
    artist: cleanSubtitle || "Zenkai",
    album: "Zenkai",
    artwork,
  };
}

function getDefaultMediaSessionEnvironment(): MediaSessionEnvironment {
  const nav = typeof navigator !== "undefined" ? navigator : undefined;
  const win = typeof window !== "undefined" ? window : undefined;
  const mediaSession =
    nav && "mediaSession" in nav && nav.mediaSession
      ? (nav.mediaSession as unknown as MediaSessionLike)
      : null;
  const MediaMetadataCtor =
    win && typeof win.MediaMetadata === "function"
      ? win.MediaMetadata
      : typeof globalThis !== "undefined" &&
          typeof (globalThis as { MediaMetadata?: unknown }).MediaMetadata === "function"
        ? ((globalThis as unknown as { MediaMetadata: typeof MediaMetadata }).MediaMetadata)
        : null;
  return {
    mediaSession,
    MediaMetadataCtor,
    now: () => Date.now(),
    throttleMs: DEFAULT_MEDIA_SESSION_THROTTLE_MS,
  };
}

function safeSetActionHandler(
  mediaSession: MediaSessionLike,
  action: MediaSessionSupportedAction,
  handler: MediaSessionActionHandler | null
): void {
  if (typeof mediaSession.setActionHandler !== "function") return;
  try {
    mediaSession.setActionHandler(action, handler);
  } catch {
    // Unsupported action on older browser / WebView
  }
}

export interface MediaSessionController {
  readonly supported: boolean;
  updateMetadata: (input: MediaSessionMetadataInput) => void;
  updatePlaybackState: (state: MediaSessionPlaybackState) => void;
  updateHandlers: (handlers: MediaSessionHandlers) => void;
  updatePositionState: (input: MediaSessionPositionInput, immediate?: boolean) => void;
  bindClockStore: (
    clockStore: PlaybackClockStore,
    getState: () => { duration: number; playbackRate: number }
  ) => () => void;
  cleanup: () => void;
}

export function createMediaSessionController(
  envOverride?: MediaSessionEnvironment
): MediaSessionController {
  const env = envOverride ?? getDefaultMediaSessionEnvironment();
  const mediaSession = env.mediaSession ?? null;
  const MediaMetadataCtor = env.MediaMetadataCtor ?? null;
  const now = env.now ?? (() => Date.now());
  const throttleMs = env.throttleMs ?? DEFAULT_MEDIA_SESSION_THROTTLE_MS;

  let lastPositionUpdateAt = -Infinity;
  let disposed = false;

  if (!mediaSession) {
    return {
      supported: false,
      updateMetadata: () => undefined,
      updatePlaybackState: () => undefined,
      updateHandlers: () => undefined,
      updatePositionState: () => undefined,
      bindClockStore: () => () => undefined,
      cleanup: () => undefined,
    };
  }

  const updateMetadata = (input: MediaSessionMetadataInput) => {
    if (disposed || typeof MediaMetadataCtor !== "function") return;
    try {
      mediaSession.metadata = new MediaMetadataCtor(buildMediaMetadataInit(input));
    } catch {
      // Ignore MediaMetadata construction errors in restricted runtimes
    }
  };

  const updatePlaybackState = (state: MediaSessionPlaybackState) => {
    if (disposed) return;
    try {
      mediaSession.playbackState = state;
    } catch {
      // Ignore unsupported playbackState setter
    }
  };

  const updatePositionState = (input: MediaSessionPositionInput, immediate = false) => {
    if (disposed || typeof mediaSession.setPositionState !== "function") return;
    const { duration, position, playbackRate } = input;
    if (!Number.isFinite(duration) || duration <= 0) return;

    const currentMs = now();
    if (!immediate && currentMs - lastPositionUpdateAt < throttleMs) {
      return;
    }

    const clampedPosition = Number.isFinite(position)
      ? Math.max(0, Math.min(duration, position))
      : 0;
    const safeRate = Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1;

    try {
      mediaSession.setPositionState({
        duration,
        playbackRate: safeRate,
        position: clampedPosition,
      });
      lastPositionUpdateAt = currentMs;
    } catch {
      // Ignore TypeError / RangeError from strict browser implementations
    }
  };

  const updateHandlers = (handlers: MediaSessionHandlers) => {
    if (disposed) return;

    safeSetActionHandler(mediaSession, "play", () => {
      handlers.onPlay();
    });
    safeSetActionHandler(mediaSession, "pause", () => {
      handlers.onPause();
    });
    safeSetActionHandler(mediaSession, "seekbackward", (details) => {
      const rawOffset = details && typeof details.seekOffset === "number" ? details.seekOffset : NaN;
      const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : DEFAULT_SEEK_OFFSET_SEC;
      handlers.onSeekBackward(offset);
    });
    safeSetActionHandler(mediaSession, "seekforward", (details) => {
      const rawOffset = details && typeof details.seekOffset === "number" ? details.seekOffset : NaN;
      const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : DEFAULT_SEEK_OFFSET_SEC;
      handlers.onSeekForward(offset);
    });
    safeSetActionHandler(mediaSession, "seekto", (details) => {
      if (details && typeof details.seekTime === "number" && Number.isFinite(details.seekTime)) {
        handlers.onSeekTo(details.seekTime);
      }
    });

    if (handlers.hasPrev && handlers.onPrevEpisode) {
      const onPrev = handlers.onPrevEpisode;
      safeSetActionHandler(mediaSession, "previoustrack", () => {
        onPrev();
      });
    } else {
      safeSetActionHandler(mediaSession, "previoustrack", null);
    }

    if (handlers.hasNext && handlers.onNextEpisode) {
      const onNext = handlers.onNextEpisode;
      safeSetActionHandler(mediaSession, "nexttrack", () => {
        onNext();
      });
    } else {
      safeSetActionHandler(mediaSession, "nexttrack", null);
    }
  };

  const bindClockStore = (
    clockStore: PlaybackClockStore,
    getState: () => { duration: number; playbackRate: number }
  ) => {
    if (disposed || typeof mediaSession.setPositionState !== "function") {
      return () => undefined;
    }
    return clockStore.subscribeTime(() => {
      const { duration, playbackRate } = getState();
      updatePositionState(
        {
          duration,
          playbackRate,
          position: clockStore.getCurrentTime(),
        },
        false
      );
    });
  };

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    for (const action of ALL_ACTIONS) {
      safeSetActionHandler(mediaSession, action, null);
    }
    try {
      mediaSession.playbackState = "none";
    } catch {
      // Ignore cleanup errors
    }
  };

  return {
    supported: true,
    updateMetadata,
    updatePlaybackState,
    updateHandlers,
    updatePositionState,
    bindClockStore,
    cleanup,
  };
}

export function useMediaSession(options: UseMediaSessionOptions): void {
  const {
    clockStore,
    videoRef,
    title,
    subtitleMeta,
    poster,
    banner,
    playing,
    duration,
    playbackRate,
    hasPrev,
    hasNext,
    onPlay,
    onPause,
    onSeekBackward,
    onSeekForward,
    onSeekTo,
    onPrevEpisode,
    onNextEpisode,
  } = options;

  const controllerRef = useRef<MediaSessionController | null>(null);
  const stateRef = useRef({ duration, playbackRate });
  stateRef.current = { duration, playbackRate };

  const handlersRef = useRef<MediaSessionHandlers>({
    onPlay,
    onPause,
    onSeekBackward,
    onSeekForward,
    onSeekTo,
    hasPrev,
    hasNext,
    onPrevEpisode,
    onNextEpisode,
  });
  handlersRef.current = {
    onPlay,
    onPause,
    onSeekBackward,
    onSeekForward,
    onSeekTo,
    hasPrev,
    hasNext,
    onPrevEpisode,
    onNextEpisode,
  };

  // Lifecycle: create controller once, subscribe to clockStore & video seeked, clean up on unmount
  useEffect(() => {
    const controller = createMediaSessionController();
    controllerRef.current = controller;
    if (!controller.supported) {
      return () => {
        controllerRef.current = null;
      };
    }

    const unsubTime = controller.bindClockStore(clockStore, () => stateRef.current);
    const video = videoRef?.current ?? null;
    const onSeeked = () => {
      controller.updatePositionState(
        {
          duration: stateRef.current.duration,
          playbackRate: stateRef.current.playbackRate,
          position: clockStore.getCurrentTime(),
        },
        true
      );
    };
    if (video) {
      video.addEventListener("seeked", onSeeked);
    }

    return () => {
      unsubTime();
      if (video) {
        video.removeEventListener("seeked", onSeeked);
      }
      controller.cleanup();
      controllerRef.current = null;
    };
  }, [clockStore, videoRef]);

  // Sync MediaMetadata when title, episode subtitle, poster, or banner changes
  useEffect(() => {
    controllerRef.current?.updateMetadata({ title, subtitleMeta, poster, banner });
  }, [title, subtitleMeta, poster, banner]);

  // Sync playbackState and immediate position state on play/pause/duration/speed changes
  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    controller.updatePlaybackState(playing ? "playing" : "paused");
    controller.updatePositionState(
      {
        duration,
        playbackRate,
        position: clockStore.getCurrentTime(),
      },
      true
    );
  }, [clockStore, playing, duration, playbackRate]);

  // Sync action handlers (re-registers when episode navigation availability changes)
  const canPrev = Boolean(hasPrev && onPrevEpisode);
  const canNext = Boolean(hasNext && onNextEpisode);

  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller) return;

    const syncImmediatePosition = () => {
      controller.updatePositionState(
        {
          duration: stateRef.current.duration,
          playbackRate: stateRef.current.playbackRate,
          position: clockStore.getCurrentTime(),
        },
        true
      );
    };

    controller.updateHandlers({
      onPlay: () => {
        handlersRef.current.onPlay();
        syncImmediatePosition();
      },
      onPause: () => {
        handlersRef.current.onPause();
        syncImmediatePosition();
      },
      onSeekBackward: (offsetSec) => {
        handlersRef.current.onSeekBackward(offsetSec);
        syncImmediatePosition();
      },
      onSeekForward: (offsetSec) => {
        handlersRef.current.onSeekForward(offsetSec);
        syncImmediatePosition();
      },
      onSeekTo: (timeSec) => {
        handlersRef.current.onSeekTo(timeSec);
        syncImmediatePosition();
      },
      hasPrev: canPrev,
      hasNext: canNext,
      onPrevEpisode: canPrev ? () => handlersRef.current.onPrevEpisode?.() : undefined,
      onNextEpisode: canNext ? () => handlersRef.current.onNextEpisode?.() : undefined,
    });
  }, [clockStore, canPrev, canNext]);
}
