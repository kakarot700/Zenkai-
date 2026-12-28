// ─────────────────────────────────────────────────────────────
//  P0 > P1 > P2 Network Admission & Priority Scheduler
//
//  Enforces strict network priority across playback and background work:
//    P0: Active video playback (always admitted, never throttled)
//    P1: Next-episode binge prewarm / shadow probes (suspended when P0 buffer < 20s)
//    P2: Offline/background downloads (throttled to 1 concurrent stream when P0 buffer < 20s,
//        smoothly restored once P0 buffer recovers >= 25s or playback stops)
// ─────────────────────────────────────────────────────────────

export type NetworkPriorityClass = "P0" | "P1" | "P2";

export interface NetworkAdmissionSnapshot {
  p0Playing: boolean;
  p0BufferAheadSec: number;
  p0Starved: boolean;
  p1Suspended: boolean;
  p2MaxConcurrency: number;
}

const STARVATION_ENTER_SEC = 20;
const STARVATION_EXIT_SEC = 25;
const DEFAULT_P2_CONCURRENCY = 6;
const STARVED_P2_CONCURRENCY = 1;

let p0Playing = false;
let p0BufferAheadSec = Infinity;
let p0Starved = false;

const listeners = new Set<(snap: NetworkAdmissionSnapshot) => void>();

function getSnapshot(): NetworkAdmissionSnapshot {
  return {
    p0Playing,
    p0BufferAheadSec,
    p0Starved,
    p1Suspended: p0Starved,
    p2MaxConcurrency: p0Starved ? STARVED_P2_CONCURRENCY : DEFAULT_P2_CONCURRENCY,
  };
}

function notifyListeners(): void {
  const snap = getSnapshot();
  for (const listener of listeners) {
    try {
      listener(snap);
    } catch {
      // Isolate listener errors
    }
  }
}

/**
 * Called by the active video player (P0) whenever playback state or
 * forward buffer depth changes. Applies hysteresis (enter < 20s, exit >= 25s)
 * so P1/P2 work does not oscillate around the boundary.
 */
export function reportP0PlaybackBuffer(
  playing: boolean,
  bufferAheadSec: number
): void {
  const nextPlaying = Boolean(playing);
  const nextBuf =
    Number.isFinite(bufferAheadSec) && bufferAheadSec >= 0
      ? bufferAheadSec
      : nextPlaying
        ? 0
        : Infinity;

  let nextStarved = p0Starved;
  if (!nextPlaying) {
    nextStarved = false;
  } else if (nextBuf < STARVATION_ENTER_SEC) {
    nextStarved = true;
  } else if (nextBuf >= STARVATION_EXIT_SEC) {
    nextStarved = false;
  }

  const changed =
    nextPlaying !== p0Playing ||
    nextStarved !== p0Starved ||
    Math.abs(nextBuf - p0BufferAheadSec) >= 2;

  p0Playing = nextPlaying;
  p0BufferAheadSec = nextBuf;
  p0Starved = nextStarved;

  if (changed) {
    notifyListeners();
  }
}

/** Reset P0 state when the player unmounts or stops. */
export function clearP0PlaybackState(): void {
  reportP0PlaybackBuffer(false, Infinity);
}

/** Returns true when P1 speculative work (binge prewarm, shadow probes) may run. */
export function isP1Admitted(): boolean {
  return !p0Starved;
}

/**
 * Returns the effective concurrency cap for P2 background downloads given
 * the caller's desired concurrency.
 */
export function getP2ConcurrencyCap(desiredConcurrency: number): number {
  const safeDesired = Math.max(1, Math.floor(desiredConcurrency || 1));
  if (!p0Starved) return safeDesired;
  return Math.min(safeDesired, STARVED_P2_CONCURRENCY);
}

/** Returns a snapshot of the current P0/P1/P2 admission state. */
export function getNetworkAdmissionSnapshot(): NetworkAdmissionSnapshot {
  return getSnapshot();
}

/** Subscribe to P0/P1/P2 admission state transitions. */
export function subscribeNetworkAdmission(
  listener: (snap: NetworkAdmissionSnapshot) => void
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Awaits admission for a P1 speculative task, resolving immediately if
 * admitted or aborting early if `signal` fires while waiting.
 */
export function waitForP1Admission(
  signal?: AbortSignal,
  timeoutMs = 12_000
): Promise<boolean> {
  if (isP1Admitted()) return Promise.resolve(true);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (admitted: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsub();
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve(admitted);
    };
    const onAbort = () => finish(false);
    const unsub = subscribeNetworkAdmission((snap) => {
      if (!snap.p1Suspended) finish(true);
    });
    const timer = setTimeout(() => finish(isP1Admitted()), timeoutMs);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}
