// ─────────────────────────────────────────────────────────────
//  rAF-Coalesced Drag Scrubbing Controller
//
//  During timeline pointer-drag scrubbing:
//   - Visual feedback (thumb position, played bar, hover preview) updates at
//     display refresh rate (60–120fps) via a single coalesced `requestAnimationFrame`.
//   - Expensive `<video>.currentTime` seek commits are throttled to at most
//     once every 100ms (`SCRUB_SEEK_THROTTLE_MS`), preventing MSE decoder flush
//     storms and main-thread jank.
//   - On pointer release (`end()`), the exact final ratio is committed
//     immediately with zero latency.
// ─────────────────────────────────────────────────────────────

export const SCRUB_SEEK_THROTTLE_MS = 100;

export interface ScrubCoalescerOptions {
  throttleMs?: number;
  now?: () => number;
  scheduleFrame?: (cb: () => void) => number;
  cancelFrame?: (id: number) => void;
  setTimer?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  onVisualUpdate: (ratio: number) => void;
  onSeekCommit: (ratio: number, isFinal: boolean) => void;
}

export interface ScrubCoalescer {
  start: (ratio: number) => void;
  move: (ratio: number) => void;
  end: (ratio?: number) => void;
  cancel: () => void;
  isActive: () => boolean;
}

function clampRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0;
  return Math.max(0, Math.min(1, ratio));
}

export function createScrubCoalescer(options: ScrubCoalescerOptions): ScrubCoalescer {
  const throttleMs = Math.max(0, options.throttleMs ?? SCRUB_SEEK_THROTTLE_MS);
  const now = options.now ?? (() => Date.now());
  const scheduleFrame =
    options.scheduleFrame ??
    ((cb: () => void) =>
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(cb)
        : (setTimeout(cb, 16) as unknown as number));
  const cancelFrame =
    options.cancelFrame ??
    ((id: number) => {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(id);
      } else {
        clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
      }
    });
  const setTimer = options.setTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((id: ReturnType<typeof setTimeout>) => clearTimeout(id));

  let active = false;
  let latestRatio = 0;
  let lastCommittedRatio = -1;
  let lastCommitAt = -Infinity;
  let rafId: number | null = null;
  let seekTimer: ReturnType<typeof setTimeout> | null = null;

  const flushVisual = () => {
    rafId = null;
    if (!active) return;
    options.onVisualUpdate(latestRatio);
  };

  const scheduleVisual = () => {
    if (rafId !== null) return;
    rafId = scheduleFrame(flushVisual);
  };

  const clearPendingSeek = () => {
    if (seekTimer !== null) {
      clearTimer(seekTimer);
      seekTimer = null;
    }
  };

  const commitSeek = (ratio: number, isFinal: boolean) => {
    clearPendingSeek();
    lastCommitAt = now();
    lastCommittedRatio = ratio;
    options.onSeekCommit(ratio, isFinal);
  };

  const scheduleSeek = () => {
    const elapsed = now() - lastCommitAt;
    if (elapsed >= throttleMs) {
      commitSeek(latestRatio, false);
      return;
    }
    if (seekTimer !== null) return;
    const waitMs = Math.max(0, throttleMs - elapsed);
    seekTimer = setTimer(() => {
      seekTimer = null;
      if (!active) return;
      if (latestRatio !== lastCommittedRatio) {
        commitSeek(latestRatio, false);
      }
    }, waitMs);
  };

  return {
    start(ratio: number) {
      active = true;
      latestRatio = clampRatio(ratio);
      options.onVisualUpdate(latestRatio);
      commitSeek(latestRatio, false);
    },
    move(ratio: number) {
      if (!active) return;
      latestRatio = clampRatio(ratio);
      scheduleVisual();
      scheduleSeek();
    },
    end(ratio?: number) {
      if (!active) return;
      active = false;
      if (typeof ratio === "number") {
        latestRatio = clampRatio(ratio);
      }
      if (rafId !== null) {
        cancelFrame(rafId);
        rafId = null;
      }
      options.onVisualUpdate(latestRatio);
      commitSeek(latestRatio, true);
    },
    cancel() {
      active = false;
      if (rafId !== null) {
        cancelFrame(rafId);
        rafId = null;
      }
      clearPendingSeek();
    },
    isActive() {
      return active;
    },
  };
}
