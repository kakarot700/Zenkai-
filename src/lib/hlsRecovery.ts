// ─────────────────────────────────────────────────────────────
//  Status-aware HLS network error classification & backoff
//
//  Reads HTTP status codes and `Retry-After` headers from hls.js error events
//  so the player backs off politely on 429 rate limits, fails over immediately
//  on deterministic 4xx errors (403/404/410/415) without zero-backoff loops,
//  and escalates repeated non-fatal segment failures before the 11s stall timer.
// ─────────────────────────────────────────────────────────────

export interface NativeFatalInfo {
  statusCode?: number;
  isRateLimited?: boolean;
}

export interface HlsNetworkErrorInput {
  fatal: boolean;
  details?: string;
  statusCode?: number;
  retryAfterMs?: number | null;
  throughRelay: boolean;
  relayRetries: number;
  consecutiveNonFatal: number;
}

export type HlsRecoveryDecision =
  | { action: "switch-relay" }
  | { action: "retry-with-backoff"; delayMs: number; nextRelayRetries: number }
  | { action: "escalate-fatal"; info: NativeFatalInfo }
  | { action: "track-non-fatal"; nextConsecutiveNonFatal: number }
  | { action: "ignore" };

export const MIN_RETRY_AFTER_MS = 500;
export const MAX_RETRY_AFTER_MS = 15_000;
export const DEFAULT_RATE_LIMIT_BACKOFF_MS = 2_000;
export const MAX_RELAY_NETWORK_RETRIES = 2;
export const NON_FATAL_ESCALATION_THRESHOLD = 3;
export const NON_FATAL_4XX_ESCALATION_THRESHOLD = 2;

const NON_FATAL_SEGMENT_DETAILS = new Set([
  "fragLoadError",
  "fragLoadTimeOut",
  "keyLoadError",
  "keyLoadTimeOut",
  "levelLoadError",
  "levelLoadTimeOut",
]);

export type DirectFatalAction = "cooldown" | "promote-hot-backup" | "mark-source-failed";

export interface DirectCooldownRetryInput {
  cooldownKey: string;
  episodeDirectKey: string;
  cooldownUntil: number;
  cooldownAttempts: number;
  maxAttempts: number;
  remainingCandidateCount: number;
  strictBlockedEmbed: boolean;
  embedUrl: string | null;
}

/**
 * Decide whether the bounded direct-stream cooldown timer should auto-retry.
 * Only skips auto-retry when a fallback iframe is actually allowed and active
 * (`!strictBlockedEmbed && embedUrl`), so default viewers whose unverified
 * embeds are blocked still recover automatically.
 */
export function shouldScheduleDirectCooldownRetry(input: DirectCooldownRetryInput): boolean {
  if (
    input.cooldownKey !== input.episodeDirectKey ||
    input.cooldownUntil <= 0 ||
    input.cooldownAttempts >= input.maxAttempts ||
    input.remainingCandidateCount === 0
  ) {
    return false;
  }
  if (!input.strictBlockedEmbed && input.embedUrl) return false;
  return true;
}

/** True when a fatal playback error came from relay rate limiting (HTTP 429). */
export function isRelayRateLimitFatal(info?: NativeFatalInfo): boolean {
  return Boolean(info?.isRateLimited || info?.statusCode === 429);
}

/**
 * Decide how WatchAnime should handle a fatal native-player failure.
 * Rate-limited (429) failures always enter cooldown before considering hot-backup
 * promotion or blacklisting healthy direct sources.
 */
export function decideDirectFatalAction(input: {
  info?: NativeFatalInfo;
  hasHotBackup: boolean;
  failedId?: string | null;
}): DirectFatalAction {
  if (isRelayRateLimitFatal(input.info)) {
    return "cooldown";
  }
  if (input.hasHotBackup) {
    return "promote-hot-backup";
  }
  return input.failedId ? "mark-source-failed" : "cooldown";
}

/** True for deterministic 4xx responses where blind retries cannot succeed. */
export function isDeterministicClientError(code?: number): boolean {
  return (
    typeof code === "number" &&
    code >= 400 &&
    code < 500 &&
    code !== 408 &&
    code !== 429
  );
}

/** Parse HTTP `Retry-After` (delta-seconds or HTTP-date) into bounded milliseconds. */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  now = Date.now(),
  fallbackMs = DEFAULT_RATE_LIMIT_BACKOFF_MS
): number {
  if (!headerValue) return fallbackMs;
  const trimmed = headerValue.trim();
  if (!trimmed) return fallbackMs;

  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.round(seconds * 1000)));
    }
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - now;
    if (delta > 0) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.round(delta)));
    }
    return MIN_RETRY_AFTER_MS;
  }

  return fallbackMs;
}

/** Safely read `Retry-After` from hls.js `networkDetails` (XHR or Fetch Response). */
export function extractRetryAfterHeader(networkDetails: unknown): string | null {
  if (!networkDetails || typeof networkDetails !== "object") return null;
  const details = networkDetails as {
    getResponseHeader?: (name: string) => string | null;
    headers?: { get?: (name: string) => string | null };
  };
  try {
    if (typeof details.getResponseHeader === "function") {
      return details.getResponseHeader("retry-after") ?? details.getResponseHeader("Retry-After");
    }
    if (typeof details.headers?.get === "function") {
      return details.headers.get("retry-after");
    }
  } catch {
    return null;
  }
  return null;
}

/** Decide how NativePlayer should respond to an hls.js `NETWORK_ERROR` event. */
export function classifyHlsNetworkError(input: HlsNetworkErrorInput): HlsRecoveryDecision {
  const { fatal, details, statusCode, retryAfterMs, throughRelay, relayRetries, consecutiveNonFatal } =
    input;

  if (!fatal) {
    if (!details || !NON_FATAL_SEGMENT_DETAILS.has(details)) {
      return { action: "ignore" };
    }
    const nextCount = consecutiveNonFatal + 1;
    const is4xx = throughRelay && isDeterministicClientError(statusCode);
    const threshold = is4xx ? NON_FATAL_4XX_ESCALATION_THRESHOLD : NON_FATAL_ESCALATION_THRESHOLD;
    if (nextCount >= threshold) {
      if (!throughRelay) {
        return { action: "switch-relay" };
      }
      return {
        action: "escalate-fatal",
        info: {
          statusCode,
          isRateLimited: statusCode === 429,
        },
      };
    }
    return { action: "track-non-fatal", nextConsecutiveNonFatal: nextCount };
  }

  // Fatal network error before switching to relay: try the same-origin relay first
  // (many CDNs return 403/CORS errors directly but play cleanly through /api/media).
  if (!throughRelay) {
    return { action: "switch-relay" };
  }

  // Rate limited (429): respect Retry-After backoff, and mark fatal escalation as rate-limited.
  if (statusCode === 429) {
    if (relayRetries < MAX_RELAY_NETWORK_RETRIES) {
      const delayMs =
        typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs)
          ? Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, retryAfterMs))
          : DEFAULT_RATE_LIMIT_BACKOFF_MS;
      return {
        action: "retry-with-backoff",
        delayMs,
        nextRelayRetries: relayRetries + 1,
      };
    }
    return {
      action: "escalate-fatal",
      info: { statusCode: 429, isRateLimited: true },
    };
  }

  // Deterministic 4xx (401/403/404/410/415) through relay: fail over immediately.
  if (isDeterministicClientError(statusCode)) {
    return {
      action: "escalate-fatal",
      info: { statusCode, isRateLimited: false },
    };
  }

  // Transient 5xx, timeout (408), or network drop (0/undefined): bounded backoff retry.
  if (relayRetries < MAX_RELAY_NETWORK_RETRIES) {
    const nextRetries = relayRetries + 1;
    return {
      action: "retry-with-backoff",
      delayMs: 400 * nextRetries,
      nextRelayRetries: nextRetries,
    };
  }

  return {
    action: "escalate-fatal",
    info: { statusCode, isRateLimited: false },
  };
}

export interface TimeRangesLike {
  readonly length: number;
  start(index: number): number;
  end(index: number): number;
}

export interface HlsSeekControllerLike {
  stopLoad?: () => void;
  startLoad?: (startPosition?: number) => void;
}

/**
 * Returns true when `targetTimeSec` is already covered by one of the video's
 * buffered ranges (within `toleranceSec`).
 */
export function isTimeBuffered(
  buffered: TimeRangesLike | null | undefined,
  targetTimeSec: number,
  toleranceSec = 0.25
): boolean {
  if (!buffered || !Number.isFinite(targetTimeSec) || targetTimeSec < 0) return false;
  try {
    for (let i = 0; i < buffered.length; i += 1) {
      const start = buffered.start(i);
      const end = buffered.end(i);
      if (targetTimeSec >= start - toleranceSec && targetTimeSec <= end + toleranceSec) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

export interface InitialStartPositionInput {
  pendingSwapTime?: number | null;
  initialTime?: number | null;
  savedResumeTime?: number | null;
  resumePositionEnabled?: boolean;
  alreadyResumed?: boolean;
}

/**
 * Resolves the initial HLS `startPosition` (in seconds) before `new Hls(...)`
 * is instantiated so hls.js fetches the deep resume segment (e.g. `55:12`)
 * directly instead of downloading segment `0:00` first and then seeking.
 * Returns `-1` when playback should start from the beginning.
 */
export function resolveInitialStartPosition(input: InitialStartPositionInput): number {
  const {
    pendingSwapTime,
    initialTime,
    savedResumeTime,
    resumePositionEnabled = true,
    alreadyResumed = false,
  } = input;

  if (typeof pendingSwapTime === "number" && Number.isFinite(pendingSwapTime) && pendingSwapTime > 0) {
    return pendingSwapTime;
  }
  if (!alreadyResumed) {
    if (typeof initialTime === "number" && Number.isFinite(initialTime) && initialTime > 1) {
      return initialTime;
    }
    if (
      resumePositionEnabled &&
      typeof savedResumeTime === "number" &&
      Number.isFinite(savedResumeTime) &&
      savedResumeTime > 5
    ) {
      return savedResumeTime;
    }
  }
  return -1;
}

export interface SeekKickGuardInput {
  buffered: TimeRangesLike | null | undefined;
  targetTimeSec: number;
  /** True when the seek event was triggered by stallWatchdog's own micro-nudge. */
  isInternalNudge?: boolean;
  /** Initial HLS startPosition currently being fetched (prevents aborting initial resume segment). */
  activeStartPositionSec?: number | null;
  /** True when ByteProgressWatchdog sees active segment bytes flowing (>= 4 KB/s). */
  isByteProgressAlive?: boolean;
  /** Last kick timestamp/target to deduplicate back-to-back seekBy + onSeeking calls. */
  lastKick?: { time: number; at: number } | null;
  now?: number;
  dedupWindowMs?: number;
  toleranceSec?: number;
}

/**
 * Pure guard deciding whether `kickHlsSeekLoad` should abort & restart HLS loading.
 * Prevents aborting in-flight 1080p segments during initial deep resume, internal
 * stallWatchdog micro-nudges, duplicate seekBy+onSeeking events, or active transfers
 * already fetching the target timestamp.
 */
export function shouldKickHlsSeekLoad(input: SeekKickGuardInput): boolean {
  const {
    buffered,
    targetTimeSec,
    isInternalNudge = false,
    activeStartPositionSec = null,
    isByteProgressAlive = false,
    lastKick = null,
    now = Date.now(),
    dedupWindowMs = 450,
    toleranceSec = 0.25,
  } = input;

  if (!Number.isFinite(targetTimeSec) || targetTimeSec < 0) return false;
  if (isInternalNudge) return false;
  if (isTimeBuffered(buffered, targetTimeSec, toleranceSec)) return false;

  // Don't abort the initial segment fetch that hls.js already started via `startPosition`.
  if (
    typeof activeStartPositionSec === "number" &&
    Number.isFinite(activeStartPositionSec) &&
    activeStartPositionSec > 0 &&
    Math.abs(targetTimeSec - activeStartPositionSec) <= 2.0
  ) {
    return false;
  }

  // Deduplicate back-to-back calls (e.g. seekBy/seekToRatio + synchronous `seeking` event)
  if (
    lastKick &&
    now - lastKick.at <= dedupWindowMs &&
    Math.abs(targetTimeSec - lastKick.time) <= 1.5
  ) {
    return false;
  }

  // If we recently kicked near this exact target and bytes are actively flowing, let it finish!
  if (
    isByteProgressAlive &&
    lastKick &&
    now - lastKick.at <= 6_000 &&
    Math.abs(targetTimeSec - lastKick.time) <= 2.0
  ) {
    return false;
  }

  return true;
}

/**
 * Pure guard for delayed seek recovery (`armSeekRecovery`):
 * Never aborts (`stopLoad`) an actively progressing segment download.
 */
export function shouldTriggerSeekRecoveryReload(input: {
  paused: boolean;
  readyState: number;
  buffered: TimeRangesLike | null | undefined;
  currentTime: number;
  isByteProgressAlive: boolean;
}): boolean {
  if (input.paused) return false;
  if (!Number.isFinite(input.currentTime) || input.currentTime < 0) return false;
  if (input.readyState >= 3 && isTimeBuffered(input.buffered, input.currentTime)) return false;
  if (input.isByteProgressAlive) return false;
  return true;
}

/**
 * Immediately aborts any stale in-flight fragment at the previous playback
 * position and instructs hls.js to start loading from `targetTimeSec` when
 * seeking outside the currently buffered range. Prevents 15–25s buffering
 * stalls on scrub/seek while respecting optional in-flight guards.
 */
export function kickHlsSeekLoad(
  hls: HlsSeekControllerLike | null | undefined,
  buffered: TimeRangesLike | null | undefined,
  targetTimeSec: number,
  guard?: Omit<SeekKickGuardInput, "buffered" | "targetTimeSec">
): boolean {
  if (!hls || typeof hls.startLoad !== "function") return false;
  if (
    !shouldKickHlsSeekLoad({
      buffered,
      targetTimeSec,
      ...guard,
    })
  ) {
    return false;
  }
  try {
    hls.stopLoad?.();
    hls.startLoad(targetTimeSec);
    return true;
  } catch {
    return false;
  }
}

/**
 * Deterministically appends a failed direct server ID without duplicates so
 * `activeStreamKeyRef` and `directFailed` state always produce the exact same
 * `nativeMetaKey` (preventing unintended full 10-server re-races).
 */
export function buildNextFailedDirectIds(
  currentFailedIds: readonly string[],
  failedId?: string | null
): string[] {
  if (!failedId) return [...currentFailedIds];
  return currentFailedIds.includes(failedId)
    ? [...currentFailedIds]
    : [...currentFailedIds, failedId];
}

/**
 * Filters standby backup candidates to exclude the active server and every
 * previously failed server ID so shadow-probing / auto-switching never
 * ping-pongs back to an already-stalled server.
 */
export function filterAvailableBackups<T extends { sourceId: string }>(
  backups: readonly T[] | null | undefined,
  failedDirectIds: readonly string[],
  activeSourceId?: string | null
): T[] {
  if (!backups?.length) return [];
  const blocked = new Set(failedDirectIds);
  if (activeSourceId) blocked.add(activeSourceId);
  return backups.filter((b) => Boolean(b?.sourceId) && !blocked.has(b.sourceId));
}

// ─────────────────────────────────────────────────────────────
//  Invariant 1: Strict Anti-Loop / Rate-Limited Recovery Guard
// ─────────────────────────────────────────────────────────────

export type RecoveryActionKind = "reload" | "kick" | "nudge" | "native-reload";

export interface RecoveryLoopGuardOptions {
  /** Minimum cooldown between consecutive recovery attempts of the same kind (default: 4000ms). */
  minCooldownMs?: number;
  /** Sliding window duration for bounding total recovery attempts (default: 30000ms). */
  windowMs?: number;
  /** Maximum attempts allowed near the same playback position (default: 2). */
  maxAttemptsPerPosition?: number;
  /** Maximum attempts allowed across the sliding time window (default: 4). */
  maxAttemptsPerWindow?: number;
  /** Distance in seconds considered the "same" stuck playback position (default: 2.5s). */
  positionToleranceSec?: number;
  /** Injectable clock for deterministic unit tests. */
  now?: () => number;
}

export interface RecoveryLoopGuard {
  canAttempt: (kind: RecoveryActionKind, positionSec: number, now?: number) => boolean;
  recordAttempt: (kind: RecoveryActionKind, positionSec: number, now?: number) => void;
  /** Clears per-position attempt count once playback advances >= 3s, preserving window history. */
  resetOnProgress: (positionSec: number) => void;
  getAttemptCountInWindow: (kind: RecoveryActionKind, now?: number) => number;
  reset: () => void;
}

interface RecoveryAttemptRecord {
  at: number;
  positionSec: number;
}

export function createRecoveryLoopGuard(options: RecoveryLoopGuardOptions = {}): RecoveryLoopGuard {
  const minCooldownMs = Math.max(250, options.minCooldownMs ?? 4_000);
  const windowMs = Math.max(minCooldownMs, options.windowMs ?? 30_000);
  const maxAttemptsPerPosition = Math.max(1, options.maxAttemptsPerPosition ?? 2);
  const maxAttemptsPerWindow = Math.max(maxAttemptsPerPosition, options.maxAttemptsPerWindow ?? 4);
  const positionToleranceSec = Math.max(0.5, options.positionToleranceSec ?? 2.5);
  const nowFn = options.now ?? (() => Date.now());

  const historyByKind = new Map<RecoveryActionKind, RecoveryAttemptRecord[]>();
  const progressAnchorByKind = new Map<RecoveryActionKind, number>();

  const prune = (kind: RecoveryActionKind, now: number): RecoveryAttemptRecord[] => {
    const list = historyByKind.get(kind);
    if (!list || list.length === 0) return [];
    const cutoff = now - windowMs;
    while (list.length > 0 && list[0].at < cutoff) {
      list.shift();
    }
    return list;
  };

  const canAttempt = (kind: RecoveryActionKind, positionSec: number, now = nowFn()): boolean => {
    const safePos = Number.isFinite(positionSec) && positionSec >= 0 ? positionSec : 0;
    const list = prune(kind, now);
    if (list.length === 0) return true;

    const last = list[list.length - 1];
    if (now - last.at < minCooldownMs) {
      return false;
    }
    if (list.length >= maxAttemptsPerWindow) {
      return false;
    }

    let samePosCount = 0;
    for (let i = 0; i < list.length; i += 1) {
      if (Math.abs(list[i].positionSec - safePos) <= positionToleranceSec) {
        samePosCount += 1;
      }
    }
    return samePosCount < maxAttemptsPerPosition;
  };

  const recordAttempt = (kind: RecoveryActionKind, positionSec: number, now = nowFn()): void => {
    const safePos = Number.isFinite(positionSec) && positionSec >= 0 ? positionSec : 0;
    const list = prune(kind, now);
    list.push({ at: now, positionSec: safePos });
    historyByKind.set(kind, list);
    progressAnchorByKind.set(kind, safePos);
  };

  const resetOnProgress = (positionSec: number): void => {
    if (!Number.isFinite(positionSec) || positionSec < 0) return;
    for (const [kind, anchor] of progressAnchorByKind.entries()) {
      if (positionSec - anchor >= Math.max(3.0, positionToleranceSec + 0.5)) {
        // Keep sliding-window timestamps for anti-thrash protection, but shift
        // recorded positions away from the current playhead so genuine future
        // positions get their per-position budget back.
        const list = historyByKind.get(kind);
        if (list) {
          for (let i = 0; i < list.length; i += 1) {
            if (Math.abs(list[i].positionSec - positionSec) <= positionToleranceSec) {
              list[i].positionSec = -999;
            }
          }
        }
        progressAnchorByKind.delete(kind);
      }
    }
  };

  const getAttemptCountInWindow = (kind: RecoveryActionKind, now = nowFn()): number => {
    return prune(kind, now).length;
  };

  const reset = (): void => {
    historyByKind.clear();
    progressAnchorByKind.clear();
  };

  return {
    canAttempt,
    recordAttempt,
    resetOnProgress,
    getAttemptCountInWindow,
    reset,
  };
}

// ─────────────────────────────────────────────────────────────
//  Invariant 2: ABR Step-Down Before Server Switch
// ─────────────────────────────────────────────────────────────

export interface AbrLevelCandidate {
  index: number;
  height: number;
  bitrate?: number;
}

/**
 * Picks the next lower ABR rendition (e.g. 1080p -> 720p -> 480p) without
 * skipping intermediate levels, regardless of how `hls.levels` is ordered.
 * Returns `null` when already at the lowest rendition or when < 2 levels exist.
 */
export function selectNextLowerAbrLevel<T extends AbrLevelCandidate>(
  levels: readonly T[],
  currentLevelIndex: number,
  currentCapIndex: number
): T | null {
  if (!levels || levels.length < 2) return null;

  const sortedDesc = [...levels].sort(
    (a, b) => (b.height || 0) - (a.height || 0) || (b.bitrate ?? 0) - (a.bitrate ?? 0)
  );

  // Determine the effective active rung from either currentCapIndex or currentLevelIndex
  let activeRank = -1;
  if (currentCapIndex >= 0) {
    activeRank = sortedDesc.findIndex((l) => l.index === currentCapIndex);
  }
  if (activeRank < 0 && currentLevelIndex >= 0) {
    activeRank = sortedDesc.findIndex((l) => l.index === currentLevelIndex);
  }
  // If uncapped and currentLevel unknown (-1), assume we are on the top rendition
  if (activeRank < 0) {
    activeRank = 0;
  }

  const activeLevel = sortedDesc[activeRank];
  // Step to the first level strictly lower in height (or lower in bitrate if heights match)
  for (let i = activeRank + 1; i < sortedDesc.length; i += 1) {
    const cand = sortedDesc[i];
    if (
      (activeLevel.height > 0 && cand.height > 0 && cand.height < activeLevel.height) ||
      (cand.height === activeLevel.height && (cand.bitrate ?? 0) < (activeLevel.bitrate ?? 0)) ||
      (activeLevel.height === 0 && i === activeRank + 1)
    ) {
      return cand;
    }
  }
  return null;
}

export interface AbrStepDownOptions {
  /** Minimum ms to hold a stepped-down cap before restoring higher renditions (default: 45s). */
  holdDownMs?: number;
  /** Grace period after a step-down during which server switches are deferred (default: 8s). */
  stepDownGraceMs?: number;
  /** Maximum step-downs allowed before allowing server switch (default: 2). */
  maxStepDownsBeforeServerSwitch?: number;
  /** Injectable clock for deterministic unit tests. */
  now?: () => number;
}

export interface AbrStepDownResult<T extends AbrLevelCandidate = AbrLevelCandidate> {
  steppedDown: boolean;
  targetLevel: T | null;
  shouldDeferServerSwitch: boolean;
  stepDownCount: number;
}

export interface AbrStepDownController {
  tryStepDown: <T extends AbrLevelCandidate>(params: {
    levels: readonly T[];
    currentLevelIndex: number;
    currentCapIndex: number;
    isAutoMode: boolean;
    now?: number;
  }) => AbrStepDownResult<T>;
  canRestoreCap: (now?: number) => boolean;
  isInStepDownGrace: (now?: number) => boolean;
  getStepDownCount: () => number;
  getCurrentCapIndex: () => number;
  reset: () => void;
}

export function createAbrStepDownController(
  options: AbrStepDownOptions = {}
): AbrStepDownController {
  const holdDownMs = Math.max(5_000, options.holdDownMs ?? 45_000);
  const stepDownGraceMs = Math.max(2_000, options.stepDownGraceMs ?? 8_000);
  const maxStepDowns = Math.max(1, options.maxStepDownsBeforeServerSwitch ?? 2);
  const nowFn = options.now ?? (() => Date.now());

  let stepDownCount = 0;
  let lastStepDownAt = 0;
  let activeCapIndex = -1;

  const tryStepDown = <T extends AbrLevelCandidate>(params: {
    levels: readonly T[];
    currentLevelIndex: number;
    currentCapIndex: number;
    isAutoMode: boolean;
    now?: number;
  }): AbrStepDownResult<T> => {
    const now = params.now ?? nowFn();
    // Respect explicit user-locked quality: do not silently override manual lock
    if (!params.isAutoMode) {
      return {
        steppedDown: false,
        targetLevel: null,
        shouldDeferServerSwitch: false,
        stepDownCount,
      };
    }

    // If we just stepped down within the grace window, defer server switch so the
    // lower rendition has a chance to deliver bytes cleanly.
    if (lastStepDownAt > 0 && now - lastStepDownAt < stepDownGraceMs) {
      return {
        steppedDown: false,
        targetLevel: null,
        shouldDeferServerSwitch: true,
        stepDownCount,
      };
    }

    if (stepDownCount >= maxStepDowns) {
      return {
        steppedDown: false,
        targetLevel: null,
        shouldDeferServerSwitch: false,
        stepDownCount,
      };
    }

    const effectiveCap = activeCapIndex >= 0 ? activeCapIndex : params.currentCapIndex;
    const nextLower = selectNextLowerAbrLevel(
      params.levels,
      params.currentLevelIndex,
      effectiveCap
    );
    if (!nextLower) {
      return {
        steppedDown: false,
        targetLevel: null,
        shouldDeferServerSwitch: false,
        stepDownCount,
      };
    }

    stepDownCount += 1;
    lastStepDownAt = now;
    activeCapIndex = nextLower.index;
    return {
      steppedDown: true,
      targetLevel: nextLower,
      shouldDeferServerSwitch: true,
      stepDownCount,
    };
  };

  const canRestoreCap = (now = nowFn()): boolean => {
    if (lastStepDownAt <= 0) return true;
    return now - lastStepDownAt >= holdDownMs;
  };

  const isInStepDownGrace = (now = nowFn()): boolean => {
    return lastStepDownAt > 0 && now - lastStepDownAt < stepDownGraceMs;
  };

  const reset = (): void => {
    stepDownCount = 0;
    lastStepDownAt = 0;
    activeCapIndex = -1;
  };

  return {
    tryStepDown,
    canRestoreCap,
    isInStepDownGrace,
    getStepDownCount: () => stepDownCount,
    getCurrentCapIndex: () => activeCapIndex,
    reset,
  };
}

// ─────────────────────────────────────────────────────────────
//  Invariant 5: Zero `0:00` Timestamp & Duration Reset Guards
// ─────────────────────────────────────────────────────────────

export interface ClockUpdateGuardInput {
  nextTimeSec: number;
  currentClockSec: number;
  pendingResumeSec?: number | null;
  hasPlayedFrame: boolean;
  isUserSeek?: boolean;
}

/**
 * Prevents transient `video.currentTime === 0` ticks during deep movie resume,
 * hot-backup switches, server failover, SUB/DUB switches, or Safari native HLS
 * `loadedmetadata` from flashing `0:00` in the player clock/scrubber.
 */
export function shouldAcceptClockTimeUpdate(input: ClockUpdateGuardInput): boolean {
  const {
    nextTimeSec,
    currentClockSec,
    pendingResumeSec = null,
    hasPlayedFrame,
    isUserSeek = false,
  } = input;

  if (!Number.isFinite(nextTimeSec) || nextTimeSec < 0) return false;
  if (isUserSeek) return true;

  const targetResume =
    typeof pendingResumeSec === "number" && Number.isFinite(pendingResumeSec) && pendingResumeSec > 1
      ? pendingResumeSec
      : 0;

  // Before the first resumed frame plays, never overwrite a valid deep resume timestamp with ~0:00
  if (!hasPlayedFrame && nextTimeSec < 1) {
    if (targetResume > 1 || currentClockSec > 1) {
      return false;
    }
  }

  // Even if a frame was painted briefly before a seek settled, reject a sudden jump to < 1s
  // while a deep resume target is still pending and far from 0:00.
  if (targetResume > 2 && nextTimeSec < 1 && Math.abs(targetResume - nextTimeSec) > 2) {
    return false;
  }

  return true;
}

/**
 * Preserves a valid known positive duration across transient `duration === 0` or `NaN`
 * events during source switches, hot-backup promotions, and Safari `loadedmetadata`.
 */
export function resolveSafeDurationUpdate(prevDuration: number, nextDuration: number): number {
  if (Number.isFinite(nextDuration) && nextDuration > 0) {
    return nextDuration;
  }
  return Number.isFinite(prevDuration) && prevDuration > 0 ? prevDuration : 0;
}


