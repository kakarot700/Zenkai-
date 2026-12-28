import { createRecoveryLoopGuard } from "./hlsRecovery.js";

export const STALL_NUDGE_DELAY_MS = 5_500;
export const STALL_NATIVE_NUDGE_DELAY_MS = 1_200;
export const STALL_NATIVE_RELOAD_DELAY_MS = 4_500;
export const STALL_ESCALATION_DELAY_MS = 11_000;
export const STALL_BYTE_ALIVE_EXTENSION_MS = 8_000;
export const STALL_MAX_BYTE_ALIVE_EXTENSIONS = 2;
export const STALL_NUDGE_OFFSET_SEC = 0.1;
export const STALL_NATIVE_NUDGE_OFFSET_SEC = 0.05;
export const STALL_NUDGE_END_GUARD_SEC = 0.12;
export const STALL_PROGRESS_THRESHOLD_SEC = 0.05;
export const STALL_MIN_NUDGE_COOLDOWN_MS = 8_000;
export const STALL_MAX_NUDGES_PER_POSITION = 2;
export const STALL_MAX_NUDGES_PER_WINDOW = 4;
export const STALL_NUDGE_WINDOW_MS = 60_000;

const FLOAT_EPSILON = 1e-6;

export interface StallWatchdogVideo {
  currentTime: number;
  readonly duration: number;
  readonly paused: boolean;
  src?: string;
  crossOrigin?: string | null;
  load?: () => void;
  play?: () => Promise<void> | void;
  addEventListener?: (
    type: string,
    listener: () => void,
    options?: { once?: boolean }
  ) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

export interface StallWatchdogScheduler<T = number> {
  setTimeout: (fn: () => void, ms: number) => T;
  clearTimeout: (id: T) => void;
}

export interface NativeHlsNudgeResult {
  action: "micro-seek" | "reload" | "none";
  targetTime: number;
  cleanup?: () => void;
}

/**
 * Perform a native-HLS (iOS Safari) recovery nudge on a stalled `<video>`:
 * - Attempt 1: micro-seek `+0.05s` and resume `play()`
 * - Attempt 2+: reload `video.src` at `currentTime` with `crossOrigin` toggle fallback
 */
export function nudgeNativeHlsVideo(
  video: StallWatchdogVideo,
  options: {
    attempt: number;
    endGuardSec?: number;
    microSeekOffsetSec?: number;
  }
): NativeHlsNudgeResult {
  const currentTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
  const endGuard = options.endGuardSec ?? STALL_NUDGE_END_GUARD_SEC;
  const microSeekOffset = options.microSeekOffsetSec ?? STALL_NATIVE_NUDGE_OFFSET_SEC;

  if (options.attempt <= 1) {
    if (Number.isFinite(video.duration) && currentTime + endGuard < video.duration) {
      const nextTime = currentTime + microSeekOffset;
      video.currentTime = nextTime;
      try {
        const res = video.play?.();
        if (res && typeof (res as Promise<void>).catch === "function") {
          (res as Promise<void>).catch(() => undefined);
        }
      } catch {
        // ignore autoplay rejections during nudge
      }
      return { action: "micro-seek", targetTime: Number.isFinite(video.currentTime) ? video.currentTime : nextTime };
    }
    return { action: "none", targetTime: currentTime };
  }

  // Stage 2: reload video.src at currentTime with crossOrigin fallback
  const activeSrc = typeof video.src === "string" ? video.src : "";
  if (!activeSrc || typeof video.load !== "function") {
    return { action: "none", targetTime: currentTime };
  }

  // Flip crossOrigin on retry in case a CORS-strict CDN stalled Safari's native HLS pipeline
  if (video.crossOrigin === "anonymous") {
    video.crossOrigin = null;
  } else {
    video.crossOrigin = "anonymous";
  }

  const restoreAt = currentTime;
  const seekAndPlay = () => {
    try {
      if (restoreAt > 0.1 && (!Number.isFinite(video.duration) || restoreAt < video.duration)) {
        video.currentTime = restoreAt;
      }
      const res = video.play?.();
      if (res && typeof (res as Promise<void>).catch === "function") {
        (res as Promise<void>).catch(() => undefined);
      }
    } catch {
      // ignore
    }
  };

  video.addEventListener?.("loadedmetadata", seekAndPlay, { once: true });
  video.src = activeSrc;
  video.load();
  return {
    action: "reload",
    targetTime: restoreAt,
    cleanup: () => {
      video.removeEventListener?.("loadedmetadata", seekAndPlay);
    },
  };
}

export interface StallWatchdogOptions<T = number> {
  video: StallWatchdogVideo;
  hasPlayedFrame: () => boolean;
  /** Returns true when using native HLS (e.g. iOS Safari with !Hls.isSupported() or hlsRef.current === null). */
  isNativeHls?: () => boolean;
  /**
   * Optional predicate returning true when ByteProgressWatchdog sees active
   * segment download progress (>= 4 KB/s). Prevents nudging/killing a healthy
   * stream while a large 1080p segment is actively downloading over mobile.
   */
  isByteProgressAlive?: () => boolean;
  onNudge?: () => void;
  onNativeNudge?: (result: NativeHlsNudgeResult, attempt: number) => void;
  /**
   * Optional hook invoked right before fatal escalation. If it returns `true`
   * (e.g. ABR stepped down to a lower rendition on the same healthy server),
   * escalation is deferred by one fresh escalation window instead of killing the server.
   */
  onBeforeEscalate?: (currentTime: number) => boolean;
  onEscalate: (currentTime: number) => void;
  scheduler?: StallWatchdogScheduler<T>;
  /** Injectable clock for deterministic anti-loop rate-limiting tests. */
  now?: () => number;
  nudgeDelayMs?: number;
  nativeNudgeDelayMs?: number;
  nativeReloadDelayMs?: number;
  escalationDelayMs?: number;
  byteAliveExtensionMs?: number;
  maxByteAliveExtensions?: number;
  nudgeOffsetSec?: number;
  nudgeEndGuardSec?: number;
  progressThresholdSec?: number;
  minNudgeCooldownMs?: number;
  maxNudgesPerPosition?: number;
  maxNudgesPerWindow?: number;
  nudgeWindowMs?: number;
}

export interface StallWatchdog {
  /** Arms the nudge and 11s escalation timers if not already armed. */
  arm: () => void;
  /**
   * Checks whether playback has made real forward progress since the stall
   * (or since the last nudge). Returns true if an active stall was cleared.
   */
  onTimeUpdate: (currentTime: number) => boolean;
  /**
   * Clears stall timers on user-initiated seeks while ignoring internal
   * nudge seeks/reloads. Returns true if an active stall was cleared.
   */
  onSeeking: (currentTime: number) => boolean;
  /**
   * Handles `canplay`/`play` events without prematurely cancelling the hard
   * failover timer during a native-HLS reload nudge. Returns true if cleared.
   */
  onMediaReady: () => boolean;
  /** Cancels any pending nudge/escalation timers and resets stall state. */
  clear: () => void;
  /** Whether an escalation deadline is currently armed. */
  isArmed: () => boolean;
  /** True while an internal micro-nudge seek is in flight (prevents seek-kick aborts). */
  isNudgeInFlight: () => boolean;
}

export function createStallWatchdog<T = number>({
  video,
  hasPlayedFrame,
  isNativeHls,
  isByteProgressAlive,
  onNudge,
  onNativeNudge,
  onBeforeEscalate,
  onEscalate,
  scheduler,
  now,
  nudgeDelayMs = STALL_NUDGE_DELAY_MS,
  nativeNudgeDelayMs = STALL_NATIVE_NUDGE_DELAY_MS,
  nativeReloadDelayMs = STALL_NATIVE_RELOAD_DELAY_MS,
  escalationDelayMs = STALL_ESCALATION_DELAY_MS,
  byteAliveExtensionMs = STALL_BYTE_ALIVE_EXTENSION_MS,
  maxByteAliveExtensions = STALL_MAX_BYTE_ALIVE_EXTENSIONS,
  nudgeOffsetSec = STALL_NUDGE_OFFSET_SEC,
  nudgeEndGuardSec = STALL_NUDGE_END_GUARD_SEC,
  progressThresholdSec = STALL_PROGRESS_THRESHOLD_SEC,
  minNudgeCooldownMs = STALL_MIN_NUDGE_COOLDOWN_MS,
  maxNudgesPerPosition = STALL_MAX_NUDGES_PER_POSITION,
  maxNudgesPerWindow = STALL_MAX_NUDGES_PER_WINDOW,
  nudgeWindowMs = STALL_NUDGE_WINDOW_MS,
}: StallWatchdogOptions<T>): StallWatchdog {
  const timers: StallWatchdogScheduler<T> =
    scheduler ??
    ({
      setTimeout: (fn: () => void, ms: number) => window.setTimeout(fn, ms) as unknown as T,
      clearTimeout: (id: T) => window.clearTimeout(id as unknown as number),
    } as StallWatchdogScheduler<T>);

  const nowFn = now ?? (() => Date.now());
  const nudgeGuard = createRecoveryLoopGuard({
    minCooldownMs: minNudgeCooldownMs,
    windowMs: nudgeWindowMs,
    maxAttemptsPerPosition: maxNudgesPerPosition,
    maxAttemptsPerWindow: maxNudgesPerWindow,
    now: nowFn,
  });

  let stallTimer: T | null = null;
  let nativeReloadTimer: T | null = null;
  let stallEscalationTimer: T | null = null;
  let stallOriginTime: number | null = null;
  let pendingNudgeSeek = false;
  let nudgeInFlight = false;
  let pendingNativeReload = false;
  let nudgeTargetTime: number | null = null;
  let byteAliveExtensionsUsed = 0;
  let pendingNativeCleanup: (() => void) | null = null;

  const clear = () => {
    if (pendingNativeCleanup) {
      pendingNativeCleanup();
      pendingNativeCleanup = null;
    }
    if (stallTimer !== null) {
      timers.clearTimeout(stallTimer);
      stallTimer = null;
    }
    if (nativeReloadTimer !== null) {
      timers.clearTimeout(nativeReloadTimer);
      nativeReloadTimer = null;
    }
    if (stallEscalationTimer !== null) {
      timers.clearTimeout(stallEscalationTimer);
      stallEscalationTimer = null;
    }
    stallOriginTime = null;
    pendingNudgeSeek = false;
    nudgeInFlight = false;
    pendingNativeReload = false;
    nudgeTargetTime = null;
    byteAliveExtensionsUsed = 0;
  };

  const scheduleEscalation = (delayMs: number) => {
    stallEscalationTimer = timers.setTimeout(() => {
      const paused = video.paused;
      const played = hasPlayedFrame();
      const escalateAt = video.currentTime;
      if (!paused && played && isByteProgressAlive?.() && byteAliveExtensionsUsed < maxByteAliveExtensions) {
        byteAliveExtensionsUsed += 1;
        scheduleEscalation(byteAliveExtensionMs);
        return;
      }
      if (!paused && played && onBeforeEscalate?.(escalateAt)) {
        // ABR step-down was applied on the same healthy server: give it a fresh
        // recovery window before ever escalating to a server switch.
        scheduleEscalation(escalationDelayMs);
        return;
      }
      clear();
      if (paused || !played) return;
      onEscalate(escalateAt);
    }, delayMs);
  };

  const arm = () => {
    if (video.paused) {
      clear();
      return;
    }
    // Preserve an active 11s failover deadline across repeated waiting/stalled
    // events and prevent a follow-up waiting event after a nudge from
    // restarting either timer.
    if (stallEscalationTimer !== null) {
      return;
    }

    stallOriginTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    pendingNudgeSeek = false;
    nudgeInFlight = false;
    pendingNativeReload = false;
    nudgeTargetTime = null;
    byteAliveExtensionsUsed = 0;

    const nativeMode = Boolean(isNativeHls?.());

    if (stallTimer === null) {
      if (nativeMode) {
        // Fast <1.5s native-HLS micro-seek nudge for iOS Safari (rate-limited against loops)
        stallTimer = timers.setTimeout(() => {
          stallTimer = null;
          if (video.paused || !hasPlayedFrame()) return;
          const current = Number.isFinite(video.currentTime) ? video.currentTime : 0;
          if (!nudgeGuard.canAttempt("nudge", current)) return;
          nudgeGuard.recordAttempt("nudge", current);
          const plannedTarget = current + STALL_NATIVE_NUDGE_OFFSET_SEC;
          stallOriginTime = plannedTarget;
          pendingNudgeSeek = true;
          nudgeInFlight = true;
          nudgeTargetTime = plannedTarget;
          const result = nudgeNativeHlsVideo(video, {
            attempt: 1,
            endGuardSec: nudgeEndGuardSec,
            microSeekOffsetSec: STALL_NATIVE_NUDGE_OFFSET_SEC,
          });
          if (result.action === "micro-seek") {
            if (result.targetTime > stallOriginTime) stallOriginTime = result.targetTime;
            nudgeTargetTime = result.targetTime;
          } else {
            pendingNudgeSeek = false;
            nudgeInFlight = false;
          }
          onNativeNudge?.(result, 1);
        }, nativeNudgeDelayMs);

        // Stage 2 native-HLS src reload at currentTime if still stalled (rate-limited against loops)
        nativeReloadTimer = timers.setTimeout(() => {
          nativeReloadTimer = null;
          if (video.paused || !hasPlayedFrame() || stallEscalationTimer === null) return;
          const current = Number.isFinite(video.currentTime) ? video.currentTime : 0;
          if (!nudgeGuard.canAttempt("native-reload", current)) return;
          nudgeGuard.recordAttempt("native-reload", current);
          stallOriginTime = current;
          pendingNativeReload = true;
          pendingNudgeSeek = true;
          nudgeInFlight = true;
          nudgeTargetTime = current;
          const result = nudgeNativeHlsVideo(video, {
            attempt: 2,
            endGuardSec: nudgeEndGuardSec,
          });
          if (pendingNativeCleanup) {
            pendingNativeCleanup();
            pendingNativeCleanup = null;
          }
          if (result.cleanup) {
            pendingNativeCleanup = result.cleanup;
          }
          if (result.action !== "reload") {
            pendingNativeReload = false;
            pendingNudgeSeek = false;
            nudgeInFlight = false;
          }
          onNativeNudge?.(result, 2);
        }, nativeReloadDelayMs);
      } else {
        stallTimer = timers.setTimeout(() => {
          stallTimer = null;
          if (video.paused || !hasPlayedFrame()) return;
          // If bytes are actively streaming for the next segment, do not disturb
          // the MSE pipeline with a micro-seek or startLoad() call.
          if (isByteProgressAlive?.()) return;
          const current = Number.isFinite(video.currentTime) ? video.currentTime : 0;
          if (!nudgeGuard.canAttempt("nudge", current)) return;
          nudgeGuard.recordAttempt("nudge", current);
          onNudge?.();
          if (
            Number.isFinite(video.duration) &&
            video.currentTime + nudgeEndGuardSec < video.duration
          ) {
            const nextTime = video.currentTime + nudgeOffsetSec;
            // Update tracked baseline and nudge-seek guard BEFORE mutating
            // video.currentTime so synchronous seeking/timeupdate handlers see them.
            stallOriginTime = nextTime;
            pendingNudgeSeek = true;
            nudgeInFlight = true;
            nudgeTargetTime = nextTime;
            video.currentTime = nextTime;
            if (Number.isFinite(video.currentTime)) {
              if (video.currentTime > stallOriginTime) {
                stallOriginTime = video.currentTime;
              }
              nudgeTargetTime = video.currentTime;
            }
          }
        }, nudgeDelayMs);
      }
    }

    scheduleEscalation(escalationDelayMs);
  };

  const onTimeUpdate = (currentTime: number): boolean => {
    if (Number.isFinite(currentTime) && currentTime >= 0) {
      nudgeGuard.resetOnProgress(currentTime);
    }
    if (stallEscalationTimer === null || stallOriginTime === null) return false;
    if (!Number.isFinite(currentTime)) return false;
    if (currentTime - stallOriginTime >= progressThresholdSec - FLOAT_EPSILON) {
      clear();
      return true;
    }
    return false;
  };

  const onSeeking = (currentTime: number): boolean => {
    if (stallEscalationTimer === null) return false;
    if (
      (pendingNudgeSeek || nudgeInFlight) &&
      nudgeTargetTime !== null &&
      Number.isFinite(currentTime) &&
      Math.abs(currentTime - nudgeTargetTime) <= Math.max(progressThresholdSec, STALL_NUDGE_OFFSET_SEC, STALL_NATIVE_NUDGE_OFFSET_SEC) + FLOAT_EPSILON
    ) {
      pendingNudgeSeek = false;
      // Keep nudgeInFlight = true so a follow-up canplay/playing event cannot
      // cancel the hard escalation timer before real forward timeupdate progress.
      return false;
    }
    if (pendingNativeReload) {
      return false;
    }
    clear();
    return true;
  };

  const onMediaReady = (): boolean => {
    if (stallEscalationTimer === null) return false;
    if (pendingNativeReload || pendingNudgeSeek || nudgeInFlight) {
      // Never cancel the 11s hard failover timer due to a micro-nudge or reload
      // until real forward timeupdate progress occurs.
      return false;
    }
    clear();
    return true;
  };

  const isArmed = () => stallEscalationTimer !== null;
  const isNudgeInFlight = () => pendingNudgeSeek || nudgeInFlight;

  return {
    arm,
    onTimeUpdate,
    onSeeking,
    onMediaReady,
    clear,
    isArmed,
    isNudgeInFlight,
  };
}
