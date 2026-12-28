// ─────────────────────────────────────────────────────────────
//  Anti-Thrash ServerHealthGovernor + ByteProgressWatchdog
//
//  Prevents rapid server ping-ponging on scarce/slow origins:
//   - ByteProgressWatchdog: resets stall/failover timers whenever
//     sustained byte progress is >= 4 KB/s (slow-but-alive servers
//     are never falsely killed).
//   - Exponential per-server cooldowns: 30s -> 60s -> 180s -> 600s.
//   - Silent background shadow probes: switch away from a sticky
//     degraded server ONLY if a healthy backup is >= 1.8x faster.
//   - Slow-server Micro-Buffer Mode: lowers HLS buffer/start-level
//     thresholds so scarce streams start fast and stay smooth.
// ─────────────────────────────────────────────────────────────

import { createAbortController } from "./browserCompat.js";

export const MIN_ALIVE_BYTES_PER_SEC = 4 * 1024; // 4 KB/s
export const DEGRADED_BYTES_PER_SEC = 180 * 1024; // ~1.44 Mbps (below typical 720p/1080p bitrate)
export const SLOW_MODE_MAX_BUFFER_AHEAD_SEC = 12;
export const SLOW_MODE_IDLE_GAP_RESET_MS = 1_500;
export const SHADOW_SWITCH_MIN_RATIO = 1.8;
export const SERVER_COOLDOWN_LADDER_MS = [30_000, 60_000, 180_000, 600_000] as const;
export const DEFAULT_MAX_AUTO_SWITCHES_PER_SESSION = 4;

export interface ByteProgressSample {
  at: number;
  bytes: number;
}

export interface ByteProgressWatchdogOptions {
  /** Sliding window in ms for sustained throughput computation (default: 3000ms). */
  windowMs?: number;
  /** Minimum sustained bytes/sec considered alive (default: 4096 B/s). */
  minAliveBytesPerSec?: number;
  /** Throughput below which a server is considered degraded/slow (default: 180 KB/s). */
  degradedBytesPerSec?: number;
  /**
   * Optional getter for current forward buffer ahead (in seconds).
   * When provided, slow-server mode only engages if buffer ahead is actually low
   * (< `slowModeMaxBufferAheadSec`, default 12s), preventing false triggers during
   * normal bursty HLS playback while the buffer is healthy.
   */
  getBufferAheadSec?: () => number | null;
  /** Max buffer ahead (seconds) below which slow-server mode may engage (default: 12s). */
  slowModeMaxBufferAheadSec?: number;
  /** Called when sustained byte progress >= minAliveBytesPerSec resets stall/failover timers. */
  onProgressReset?: (bytesPerSec: number) => void;
  /** Called when slow-server mode transitions on/off. */
  onSlowServerChange?: (isSlow: boolean, bytesPerSec: number) => void;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

export class ByteProgressWatchdog {
  private readonly windowMs: number;
  private readonly minAliveBytesPerSec: number;
  private readonly degradedBytesPerSec: number;
  private readonly getBufferAheadSec?: () => number | null;
  private readonly slowModeMaxBufferAheadSec: number;
  private readonly onProgressReset?: (bytesPerSec: number) => void;
  private readonly onSlowServerChange?: (isSlow: boolean, bytesPerSec: number) => void;
  private readonly nowFn: () => number;

  private samples: ByteProgressSample[] = [];
  private burstStartAt: number | null = null;
  private lastSampleAt: number | null = null;
  private activeTransfers = 0;
  private slowMode = false;
  private consecutiveSlowWindows = 0;

  constructor(options: ByteProgressWatchdogOptions = {}) {
    this.windowMs = Math.max(500, options.windowMs ?? 3_000);
    this.minAliveBytesPerSec = Math.max(256, options.minAliveBytesPerSec ?? MIN_ALIVE_BYTES_PER_SEC);
    this.degradedBytesPerSec = Math.max(
      this.minAliveBytesPerSec * 2,
      options.degradedBytesPerSec ?? DEGRADED_BYTES_PER_SEC
    );
    this.getBufferAheadSec = options.getBufferAheadSec;
    this.slowModeMaxBufferAheadSec = Math.max(
      4,
      options.slowModeMaxBufferAheadSec ?? SLOW_MODE_MAX_BUFFER_AHEAD_SEC
    );
    this.onProgressReset = options.onProgressReset;
    this.onSlowServerChange = options.onSlowServerChange;
    this.nowFn = options.now ?? (() => Date.now());
  }

  /** Mark the start of an active fragment/segment network download. */
  beginTransfer(at = this.nowFn()): void {
    if (this.activeTransfers === 0 && this.lastSampleAt !== null) {
      if (at - this.lastSampleAt > SLOW_MODE_IDLE_GAP_RESET_MS) {
        // Idle gap between normal HLS segment bursts: start a fresh measurement window.
        this.samples = [];
        this.burstStartAt = at;
        this.consecutiveSlowWindows = 0;
      }
    }
    this.activeTransfers += 1;
  }

  /** Mark the end of an active fragment/segment network download. */
  endTransfer(): void {
    this.activeTransfers = Math.max(0, this.activeTransfers - 1);
  }

  /** Record newly received bytes (delta > 0) from FRAG_LOAD_PROGRESS or native progress. */
  recordBytes(deltaBytes: number, at = this.nowFn()): number {
    if (!Number.isFinite(deltaBytes) || deltaBytes <= 0) {
      return this.getBytesPerSec(at);
    }

    // If there was an idle pause > 1.5s between bursts (e.g. HLS buffer was full),
    // do not let the idle gap dilute throughput or carry stale slow windows forward.
    if (this.lastSampleAt !== null && at - this.lastSampleAt > SLOW_MODE_IDLE_GAP_RESET_MS) {
      this.samples = [];
      this.burstStartAt = at;
      this.consecutiveSlowWindows = 0;
    } else if (this.burstStartAt === null) {
      this.burstStartAt = at;
    }

    this.lastSampleAt = at;
    this.samples.push({ at, bytes: deltaBytes });
    this.prune(at);

    const rate = this.getBytesPerSec(at);
    if (rate >= this.minAliveBytesPerSec) {
      this.onProgressReset?.(rate);
    }

    const bufferAhead = this.getBufferAheadSec?.();
    const hasBufferAhead = typeof bufferAhead === "number" && Number.isFinite(bufferAhead);
    const bufferIsHealthy = hasBufferAhead && bufferAhead >= this.slowModeMaxBufferAheadSec;

    // Exit slow-server mode cleanly once throughput recovers OR buffer headroom is healthy again
    if (
      this.slowMode &&
      (rate >= this.degradedBytesPerSec * 1.25 ||
        (hasBufferAhead && bufferAhead >= this.slowModeMaxBufferAheadSec + 6))
    ) {
      this.consecutiveSlowWindows = 0;
      this.slowMode = false;
      this.onSlowServerChange?.(false, rate);
      return rate;
    }

    // Only enter slow-server mode after >= 1.5s of continuous active transfer (multiple samples)
    // AND when buffer ahead is not already healthy.
    const observedMs = at - this.burstStartAt;
    if (observedMs >= 1_500 && this.samples.length >= 2) {
      if (!bufferIsHealthy && rate >= this.minAliveBytesPerSec && rate < this.degradedBytesPerSec) {
        this.consecutiveSlowWindows += 1;
        if (!this.slowMode && this.consecutiveSlowWindows >= 2) {
          this.slowMode = true;
          this.onSlowServerChange?.(true, rate);
        }
      } else if (rate >= this.degradedBytesPerSec * 1.25 || bufferIsHealthy) {
        this.consecutiveSlowWindows = 0;
        if (this.slowMode) {
          this.slowMode = false;
          this.onSlowServerChange?.(false, rate);
        }
      }
    }

    return rate;
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs;
    while (this.samples.length > 0 && this.samples[0].at < cutoff) {
      this.samples.shift();
    }
  }

  /** Current sustained bytes/sec over the sliding window. */
  getBytesPerSec(now = this.nowFn()): number {
    this.prune(now);
    if (this.samples.length === 0) return 0;
    let totalBytes = 0;
    for (let i = 0; i < this.samples.length; i += 1) {
      totalBytes += this.samples[i].bytes;
    }
    const oldest = this.samples[0].at;
    const rawSpanMs = now - oldest;
    // When only a single burst sample exists (rawSpanMs === 0), use 250ms rather than 1000ms
    // so the first chunk of a fast segment never artificially reads as 1/4th its real rate.
    const spanMs = Math.max(250, Math.min(this.windowMs, rawSpanMs));
    return Math.round((totalBytes * 1_000) / spanMs);
  }

  /** True when the server is actively transferring >= 4 KB/s within the active window. */
  isAlive(now = this.nowFn()): boolean {
    if (this.lastSampleAt === null || now - this.lastSampleAt > this.windowMs) {
      return false;
    }
    return this.getBytesPerSec(now) >= this.minAliveBytesPerSec;
  }

  /** True when at least one segment network transfer is currently in flight. */
  get hasActiveTransfer(): boolean {
    return this.activeTransfers > 0;
  }

  /** True when the server is alive but operating in degraded/slow-server regime. */
  get isSlowServerMode(): boolean {
    return this.slowMode;
  }

  reset(): void {
    this.samples = [];
    this.burstStartAt = null;
    this.lastSampleAt = null;
    this.activeTransfers = 0;
    this.slowMode = false;
    this.consecutiveSlowWindows = 0;
  }
}

export interface SlowServerHlsOverrides {
  maxBufferLength: number;
  maxMaxBufferLength: number;
  backBufferLength: number;
  startLevel: number;
  maxBufferSize: number;
}

/**
 * Adaptive HLS buffer & start-level overrides for slow/scarce servers.
 * Keeps `maxBufferLength >= 16s` so at least 2-3 typical 6-8s anime HLS
 * segments can buffer without causing nonstop rebuffering.
 */
export function resolveSlowServerHlsOverrides(isSlowServer: boolean): SlowServerHlsOverrides | null {
  if (!isSlowServer) return null;
  return {
    maxBufferLength: 16,
    maxMaxBufferLength: 30,
    backBufferLength: 10,
    startLevel: 0,
    maxBufferSize: 16 * 1000 * 1000,
  };
}

export interface ServerCooldownRecord {
  failures: number;
  cooldownUntil: number;
  lastFailureAt: number;
  lastBytesPerSec: number;
}

export interface ShadowProbeResult {
  serverId: string;
  ok: boolean;
  bytesPerSec: number;
  latencyMs: number;
  /**
   * True when the probe could not conclusively test the candidate (e.g. CORS
   * artifact, tiny manifest, or timeout) so the backup is NOT penalized with
   * an exponential cooldown.
   */
  inconclusive?: boolean;
}

export interface ShadowProbeDecision {
  shouldSwitch: boolean;
  targetServerId: string | null;
  ratio: number;
  probeResult: ShadowProbeResult | null;
}

/**
 * Compute the exponential cooldown duration for a failure streak:
 * 1st failure -> 30s, 2nd -> 60s, 3rd -> 180s, 4th+ -> 600s.
 */
export function computeServerCooldownMs(failureStreak: number): number {
  if (failureStreak <= 0) return 0;
  const idx = Math.min(SERVER_COOLDOWN_LADDER_MS.length - 1, Math.max(0, failureStreak - 1));
  return SERVER_COOLDOWN_LADDER_MS[idx];
}

export class ServerHealthGovernor {
  private readonly records = new Map<string, ServerCooldownRecord>();
  private readonly nowFn: () => number;
  private stickyServerId: string | null = null;
  private stickyBytesPerSec = 0;

  constructor(options: { now?: () => number } = {}) {
    this.nowFn = options.now ?? (() => Date.now());
  }

  /** Record a server failure and apply exponential cooldown (30s -> 60s -> 180s -> 600s). */
  recordFailure(serverId: string, now = this.nowFn()): ServerCooldownRecord {
    const prev = this.records.get(serverId);
    const failures = (prev?.failures ?? 0) + 1;
    const cooldownMs = computeServerCooldownMs(failures);
    const next: ServerCooldownRecord = {
      failures,
      cooldownUntil: now + cooldownMs,
      lastFailureAt: now,
      lastBytesPerSec: prev?.lastBytesPerSec ?? 0,
    };
    this.records.set(serverId, next);
    if (this.stickyServerId === serverId) {
      this.stickyServerId = null;
      this.stickyBytesPerSec = 0;
    }
    return next;
  }

  /** Record healthy playback on a server, resetting its failure streak and locking sticky affinity. */
  recordSuccess(serverId: string, bytesPerSec = 0, now = this.nowFn()): void {
    const prev = this.records.get(serverId);
    this.records.set(serverId, {
      failures: 0,
      cooldownUntil: 0,
      lastFailureAt: prev?.lastFailureAt ?? 0,
      lastBytesPerSec: bytesPerSec > 0 ? bytesPerSec : prev?.lastBytesPerSec ?? 0,
    });
    this.stickyServerId = serverId;
    if (bytesPerSec > 0) {
      this.stickyBytesPerSec = bytesPerSec;
    }
    void now;
  }

  /** Update observed throughput on the currently sticky server. */
  updateActiveThroughput(serverId: string, bytesPerSec: number): void {
    const prev = this.records.get(serverId);
    this.records.set(serverId, {
      failures: prev?.failures ?? 0,
      cooldownUntil: prev?.cooldownUntil ?? 0,
      lastFailureAt: prev?.lastFailureAt ?? 0,
      lastBytesPerSec: bytesPerSec,
    });
    if (this.stickyServerId === serverId) {
      this.stickyBytesPerSec = bytesPerSec;
    }
  }

  /** True if the server is currently cooling down and should not be retried yet. */
  isCoolingDown(serverId: string, now = this.nowFn()): boolean {
    const rec = this.records.get(serverId);
    return Boolean(rec && rec.cooldownUntil > now);
  }

  /** Remaining cooldown in ms (0 if eligible now). */
  remainingCooldownMs(serverId: string, now = this.nowFn()): number {
    const rec = this.records.get(serverId);
    if (!rec || rec.cooldownUntil <= now) return 0;
    return rec.cooldownUntil - now;
  }

  /** Earliest timestamp at which ANY cooling-down server in `serverIds` becomes eligible. */
  nextEligibleAt(serverIds: readonly string[], now = this.nowFn()): number | null {
    let earliest: number | null = null;
    for (let i = 0; i < serverIds.length; i += 1) {
      const rec = this.records.get(serverIds[i]);
      if (!rec || rec.cooldownUntil <= now) continue;
      if (earliest === null || rec.cooldownUntil < earliest) {
        earliest = rec.cooldownUntil;
      }
    }
    return earliest;
  }

  /** Filter out servers currently in exponential cooldown. */
  getEligibleServers(serverIds: readonly string[], now = this.nowFn()): string[] {
    return serverIds.filter((id) => !this.isCoolingDown(id, now));
  }

  getStickyServerId(): string | null {
    return this.stickyServerId;
  }

  getRecord(serverId: string): ServerCooldownRecord | undefined {
    return this.records.get(serverId);
  }

  /** Clear cooldowns only for an explicit user action (e.g. manual server pick / rescan). */
  resetAll(): void {
    this.records.clear();
    this.stickyServerId = null;
    this.stickyBytesPerSec = 0;
  }

  /**
   * Silently probe candidate backup servers in the background with a bounded timeout.
   * Recommends switching ONLY if a healthy candidate is demonstrably >= 1.8x faster
   * than the active server, preserving a sticky lock otherwise.
   */
  async runShadowProbe(params: {
    activeServerId: string;
    activeBytesPerSec: number;
    candidateServerIds: readonly string[];
    probe: (serverId: string, signal?: AbortSignal) => Promise<ShadowProbeResult>;
    timeoutMs?: number;
    minSwitchRatio?: number;
    signal?: AbortSignal;
  }): Promise<ShadowProbeDecision> {
    const minRatio = params.minSwitchRatio ?? SHADOW_SWITCH_MIN_RATIO;
    const timeoutMs = Math.max(500, params.timeoutMs ?? 4_000);
    const baseline = Math.max(
      MIN_ALIVE_BYTES_PER_SEC,
      params.activeBytesPerSec || this.stickyBytesPerSec || MIN_ALIVE_BYTES_PER_SEC
    );

    const eligible = params.candidateServerIds.filter(
      (id) => id !== params.activeServerId && !this.isCoolingDown(id)
    );
    if (!eligible.length || params.signal?.aborted) {
      return { shouldSwitch: false, targetServerId: null, ratio: 0, probeResult: null };
    }

    let best: ShadowProbeResult | null = null;
    for (let i = 0; i < eligible.length; i += 1) {
      if (params.signal?.aborted) break;
      const candidateId = eligible[i];
      const ctrl = createAbortController();
      const onParentAbort = () => ctrl.abort();
      params.signal?.addEventListener("abort", onParentAbort, { once: true });
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await params.probe(candidateId, ctrl.signal);
        if (res.ok && res.bytesPerSec >= MIN_ALIVE_BYTES_PER_SEC) {
          this.updateActiveThroughput(candidateId, res.bytesPerSec);
          if (!best || res.bytesPerSec > best.bytesPerSec) {
            best = res;
          }
          if (res.bytesPerSec / baseline >= minRatio) {
            break;
          }
        } else if (!res.inconclusive && !ctrl.signal?.aborted) {
          this.recordFailure(candidateId);
        }
      } catch {
        // Probe throws (e.g. CORS/abort/network blip during background probe) are inconclusive
        // and must NOT penalize healthy backup servers with 30s -> 600s cooldowns.
      } finally {
        clearTimeout(timer);
        params.signal?.removeEventListener("abort", onParentAbort);
      }
    }

    if (!best) {
      return { shouldSwitch: false, targetServerId: null, ratio: 0, probeResult: null };
    }

    const ratio = best.bytesPerSec / baseline;
    if (ratio >= minRatio) {
      return {
        shouldSwitch: true,
        targetServerId: best.serverId,
        ratio,
        probeResult: best,
      };
    }

    return {
      shouldSwitch: false,
      targetServerId: null,
      ratio,
      probeResult: best,
    };
  }
}

export const sharedServerHealthGovernor = new ServerHealthGovernor();

// ─────────────────────────────────────────────────────────────
//  Invariant 4: Monotonic Server Exclusion & Per-Session Switch Budget
// ─────────────────────────────────────────────────────────────

export interface SessionServerSwitchBudgetOptions {
  /** Maximum automatic server switches allowed per episode session (default: 4). */
  maxAutoSwitches?: number;
  /** Optional ServerHealthGovernor to cross-check exponential cooldowns. */
  governor?: ServerHealthGovernor;
}

/**
 * Enforces monotonic server exclusion and a bounded per-session auto-switch
 * budget so server ping-pong (e.g. MegaPlay -> MegaVid -> ZenAnime -> MegaPlay)
 * is structurally impossible across hot-backup promotions, shadow probes,
 * fatal failovers, and SUB/DUB switches.
 *
 * Exclusions and switch counts only clear on explicit user actions (manual
 * server pick / Rescan) or when navigating to a genuinely different episode.
 */
export class SessionServerSwitchBudget {
  private readonly maxAutoSwitches: number;
  private readonly governor: ServerHealthGovernor;
  private sessionKey = "";
  private autoSwitches = 0;
  private readonly excludedIds = new Set<string>();

  constructor(options: SessionServerSwitchBudgetOptions = {}) {
    this.maxAutoSwitches = Math.max(1, options.maxAutoSwitches ?? DEFAULT_MAX_AUTO_SWITCHES_PER_SESSION);
    this.governor = options.governor ?? sharedServerHealthGovernor;
  }

  /** Syncs the budget to an episode session key; resets only when the episode changes. */
  syncSession(sessionKey: string): void {
    if (this.sessionKey === sessionKey) return;
    this.sessionKey = sessionKey;
    this.autoSwitches = 0;
    this.excludedIds.clear();
  }

  /** Monotonically exclude a server ID for the rest of this session. */
  exclude(serverId?: string | null): void {
    if (serverId) {
      this.excludedIds.add(serverId);
    }
  }

  isExcluded(serverId?: string | null): boolean {
    return Boolean(serverId && this.excludedIds.has(serverId));
  }

  getExcludedIds(): string[] {
    return Array.from(this.excludedIds);
  }

  /** Merge external failed IDs with this session's monotonic exclusion set. */
  mergeExcludedIds(extraIds: readonly string[] = []): string[] {
    const merged = new Set<string>(this.excludedIds);
    for (let i = 0; i < extraIds.length; i += 1) {
      if (extraIds[i]) merged.add(extraIds[i]);
    }
    return Array.from(merged);
  }

  getAutoSwitchCount(): number {
    return this.autoSwitches;
  }

  remainingAutoSwitches(): number {
    return Math.max(0, this.maxAutoSwitches - this.autoSwitches);
  }

  /** True if an automatic switch to `targetServerId` is permitted within budget & exclusion rules. */
  canAutoSwitch(targetServerId?: string | null): boolean {
    if (this.autoSwitches >= this.maxAutoSwitches) return false;
    if (targetServerId && this.excludedIds.has(targetServerId)) return false;
    return true;
  }

  /**
   * Record an automatic server switch (hot-backup promotion, shadow probe, or fatal failover).
   * Monotonically excludes `fromServerId` so it can never be ping-ponged back to.
   */
  recordAutoSwitch(fromServerId?: string | null, toServerId?: string | null): boolean {
    if (!this.canAutoSwitch(toServerId)) {
      if (fromServerId) this.excludedIds.add(fromServerId);
      return false;
    }
    if (fromServerId) {
      this.excludedIds.add(fromServerId);
    }
    this.autoSwitches += 1;
    return true;
  }

  /** Filter candidate server IDs excluding active, monotonically excluded, and cooling-down servers. */
  filterCandidates(
    candidateIds: readonly string[],
    activeServerId?: string | null,
    now?: number
  ): string[] {
    return candidateIds.filter(
      (id) =>
        Boolean(id) &&
        id !== activeServerId &&
        !this.excludedIds.has(id) &&
        !this.governor.isCoolingDown(id, now)
    );
  }

  /**
   * Circuit-breaker state for a server ID:
   * - OPEN: excluded and still within exponential cooldown
   * - HALF_OPEN: excluded earlier in this session, cooldown expired (eligible for probe)
   * - CLOSED: healthy / not excluded
   */
  getCircuitState(serverId: string, now?: number): "CLOSED" | "OPEN" | "HALF_OPEN" {
    if (!this.excludedIds.has(serverId)) {
      return this.governor.isCoolingDown(serverId, now) ? "OPEN" : "CLOSED";
    }
    return this.governor.isCoolingDown(serverId, now) ? "OPEN" : "HALF_OPEN";
  }

  /**
   * Transitions excluded servers whose exponential cooldown has expired out of
   * `excludedIds` (HALF_OPEN -> retryable) and returns the list of unexcluded IDs.
   */
  unexcludeExpired(now?: number): string[] {
    const recovered: string[] = [];
    for (const id of Array.from(this.excludedIds)) {
      if (!this.governor.isCoolingDown(id, now)) {
        this.excludedIds.delete(id);
        recovered.push(id);
      }
    }
    if (recovered.length > 0 && this.autoSwitches >= this.maxAutoSwitches) {
      // Grant one HALF_OPEN probe slot when a previously-failed server wakes up.
      this.autoSwitches = Math.max(0, this.maxAutoSwitches - 1);
    }
    return recovered;
  }

  /** Explicit user action (manual server pick / Rescan) resets exclusions and switch budget. */
  resetForUserAction(): void {
    this.autoSwitches = 0;
    this.excludedIds.clear();
  }
}

