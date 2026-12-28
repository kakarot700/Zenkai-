// ─────────────────────────────────────────────────────────────
//  Per-Player External Playback Clock Store
//
//  Holds high-frequency playback time (`currentTime`) and buffered range
//  (`bufferedEnd`) outside React component state so `NativePlayer` performs
//  zero top-level re-renders on `timeupdate` and `progress` ticks.
//  Leaf UI components subscribe via `useSyncExternalStore`.
// ─────────────────────────────────────────────────────────────

export interface BufferedTimeRangesLike {
  readonly length: number;
  start(index: number): number;
  end(index: number): number;
}

const ACTIVE_BUFFER_TOLERANCE_SEC = 0.1;

/**
 * Scans `TimeRanges` intervals for the buffered range containing `currentTime`
 * (within a 0.1s tolerance) and returns that interval's end timestamp.
 * Falls back to `currentTime` (clamped >= 0) when `buffered` is empty or no
 * range covers the active playhead, preventing disjoint post-seek ranges from
 * over-reporting `bufferAheadSec`.
 */
export function resolveActiveBufferedEnd(
  buffered: BufferedTimeRangesLike | null | undefined,
  currentTime: number,
  toleranceSec: number = ACTIVE_BUFFER_TOLERANCE_SEC
): number {
  const safeTime = Number.isFinite(currentTime) && currentTime > 0 ? currentTime : 0;
  if (!buffered || buffered.length <= 0) return safeTime;

  const tol = Number.isFinite(toleranceSec) && toleranceSec >= 0 ? toleranceSec : ACTIVE_BUFFER_TOLERANCE_SEC;
  let matchedEnd: number | null = null;

  for (let i = 0; i < buffered.length; i += 1) {
    let start: number;
    let end: number;
    try {
      start = buffered.start(i);
      end = buffered.end(i);
    } catch {
      continue;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    if (safeTime >= start - tol && safeTime <= end + tol) {
      if (matchedEnd === null || end > matchedEnd) {
        matchedEnd = end;
      }
    }
  }

  return matchedEnd !== null ? matchedEnd : safeTime;
}

export interface PlaybackClockSnapshot {
  readonly currentTime: number;
  readonly bufferedEnd: number;
}

export interface PlaybackClockStore {
  getSnapshot: () => PlaybackClockSnapshot;
  getCurrentTime: () => number;
  getBufferedEnd: () => number;
  subscribe: (listener: () => void) => () => void;
  subscribeTime: (listener: () => void) => () => void;
  subscribeBuffered: (listener: () => void) => () => void;
  setCurrentTime: (seconds: number) => void;
  setBufferedEnd: (seconds: number) => void;
  reset: () => void;
}

export function createPlaybackClockStore(): PlaybackClockStore {
  let snapshot: PlaybackClockSnapshot = { currentTime: 0, bufferedEnd: 0 };
  const allListeners = new Set<() => void>();
  const timeListeners = new Set<() => void>();
  const bufferedListeners = new Set<() => void>();

  const emit = (listeners: Set<() => void>) => {
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    getSnapshot: () => snapshot,
    getCurrentTime: () => snapshot.currentTime,
    getBufferedEnd: () => snapshot.bufferedEnd,

    subscribe: (listener) => {
      allListeners.add(listener);
      return () => {
        allListeners.delete(listener);
      };
    },

    subscribeTime: (listener) => {
      timeListeners.add(listener);
      return () => {
        timeListeners.delete(listener);
      };
    },

    subscribeBuffered: (listener) => {
      bufferedListeners.add(listener);
      return () => {
        bufferedListeners.delete(listener);
      };
    },

    setCurrentTime: (seconds) => {
      if (!Number.isFinite(seconds) || Object.is(seconds, snapshot.currentTime)) return;
      snapshot = { currentTime: seconds, bufferedEnd: snapshot.bufferedEnd };
      emit(timeListeners);
      emit(allListeners);
    },

    setBufferedEnd: (seconds) => {
      if (!Number.isFinite(seconds) || Object.is(seconds, snapshot.bufferedEnd)) return;
      snapshot = { currentTime: snapshot.currentTime, bufferedEnd: seconds };
      emit(bufferedListeners);
      emit(allListeners);
    },

    reset: () => {
      const timeChanged = !Object.is(snapshot.currentTime, 0);
      const bufferedChanged = !Object.is(snapshot.bufferedEnd, 0);
      if (!timeChanged && !bufferedChanged) return;
      snapshot = { currentTime: 0, bufferedEnd: 0 };
      if (timeChanged) emit(timeListeners);
      if (bufferedChanged) emit(bufferedListeners);
      emit(allListeners);
    },
  };
}
