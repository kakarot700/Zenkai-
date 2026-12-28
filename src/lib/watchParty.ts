// ─────────────────────────────────────────────────────────────
//  Serverless "Liquid Watch Party" (Supabase Realtime Broadcast + Presence)
//
//  Zero custom WebSocket servers. Strictly lazy-loaded on demand.
//  Gracefully falls back to offline/unavailable state when Supabase
//  env vars are missing, the browser is offline, or channel join fails,
//  with zero console errors and zero uncaught rejections.
// ─────────────────────────────────────────────────────────────

import type { RealtimeChannel } from "@supabase/supabase-js";
import { getSupabaseClient, isSupabaseConfigured } from "@/lib/supabaseClient";

export type WatchPartyStatus = "idle" | "connecting" | "connected" | "offline" | "unavailable";
export type WatchPartyRole = "host" | "guest";
export type WatchPartyControlMode = "host-only" | "democratic";

export interface WatchPartyParticipant {
  id: string;
  name: string;
  role: WatchPartyRole;
  joinedAt: number;
}

export interface WatchPartySyncPayload {
  kind: "sync" | "skip";
  senderId: string;
  playing: boolean;
  currentTime: number;
  playbackRate: number;
  /** Wall-clock timestamp (ms) when the sender emitted this state. */
  sentAt: number;
  skipLabel?: string;
}

export interface WatchPartyReactionEvent {
  id: string;
  emoji: string;
  senderName: string;
  sentAt: number;
}

export interface WatchPartyQueueItem {
  id: string;
  animeId: string;
  animeTitle: string;
  episodeNumber: number;
  addedBy: string;
  addedAt: number;
}

export interface WatchPartyChatMessage {
  id: string;
  senderId: string;
  senderName: string;
  text: string;
  sentAt: number;
}

export interface WatchPartyPollOption {
  id: string;
  label: string;
  animeId?: string;
  episodeNumber?: number;
}

export interface WatchPartyPoll {
  id: string;
  question: string;
  createdBy: string;
  createdAt: number;
  options: WatchPartyPollOption[];
  /** Maps voter clientId -> optionId */
  votes: Record<string, string>;
}

export interface WatchPartyAdvanceEvent {
  senderId: string;
  item: WatchPartyQueueItem;
  sentAt: number;
}

export interface DriftLockAction {
  mode: "none" | "rate" | "seek";
  /** Target playbackRate when mode === "rate" (clamped to 0.96..1.04 of baseRate). */
  playbackRate: number;
  /** Target time (sec) when mode === "seek". */
  targetTime: number;
  /** Signed drift in seconds (targetTime - localTime). */
  driftSec: number;
}

export const WATCH_PARTY_REACTIONS = ["🔥", "😭", "😱", "👏", "⚡", "❤️"] as const;
export const WATCH_PARTY_MAX_QUEUE = 20;
export const WATCH_PARTY_MAX_CHAT = 80;
export const HOST_ELECTION_GRACE_MS = 1_500;
export const DRIFT_PLL_DEADBAND_SEC = 0.15;
export const DRIFT_PLL_HARD_SEEK_SEC = 1.5;
export const DRIFT_PLL_MIN_FACTOR = 0.95;
export const DRIFT_PLL_MAX_FACTOR = 1.05;

export type WatchPartyAction =
  | "sync"
  | "control-mode"
  | "advance"
  | "queue-manage"
  | "poll-manage"
  | "chat"
  | "reaction"
  | "poll-vote";

// Strips ASCII control characters (except space) and zero-width spoofing glyphs.
const UNSAFE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\ufeff]/g;

/**
 * Determines whether a participant with `role` is allowed to control room
 * playback (play/pause/seek/skip) under the active `controlMode`.
 */
export function canControlPlayback(
  role: WatchPartyRole,
  controlMode: WatchPartyControlMode
): boolean {
  return controlMode === "democratic" || role === "host";
}

/**
 * Enforces room-level ACLs for all Watch Party mutations and broadcasts.
 * - `control-mode` is ALWAYS host-only.
 * - `sync`, `advance`, `poll-manage`, `queue-manage` require host OR democratic mode.
 * - `chat`, `reaction`, `poll-vote` are open to any room participant.
 */
export function canPerformRoomAction(
  role: WatchPartyRole,
  controlMode: WatchPartyControlMode,
  action: WatchPartyAction
): boolean {
  if (action === "control-mode") {
    return role === "host";
  }
  if (
    action === "sync" ||
    action === "advance" ||
    action === "poll-manage" ||
    action === "queue-manage"
  ) {
    return canControlPlayback(role, controlMode);
  }
  return true;
}

export function sanitizeNickname(raw: string | null | undefined, fallback = "Guest"): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw
    .replace(UNSAFE_CONTROL_RE, "")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 24);
  return cleaned || fallback;
}

export function sanitizePollText(raw: string | null | undefined, maxLen = 120): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(UNSAFE_CONTROL_RE, "")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, Math.max(1, maxLen));
}

export function sanitizeChatText(raw: string): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(UNSAFE_CONTROL_RE, "")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 220);
}

export function enqueuePartyItem(
  queue: readonly WatchPartyQueueItem[],
  item: WatchPartyQueueItem,
  maxItems = WATCH_PARTY_MAX_QUEUE
): WatchPartyQueueItem[] {
  const duplicate = queue.some(
    (entry) =>
      entry.animeId === item.animeId &&
      entry.episodeNumber === item.episodeNumber
  );
  if (duplicate) return [...queue];
  const next = [...queue, item];
  return next.length > maxItems ? next.slice(0, maxItems) : next;
}

export function removePartyQueueItem(
  queue: readonly WatchPartyQueueItem[],
  itemId: string
): WatchPartyQueueItem[] {
  return queue.filter((entry) => entry.id !== itemId);
}

export function popNextPartyQueueItem(queue: readonly WatchPartyQueueItem[]): {
  next: WatchPartyQueueItem | null;
  rest: WatchPartyQueueItem[];
} {
  if (!queue.length) return { next: null, rest: [] };
  return { next: queue[0], rest: queue.slice(1) };
}

export function applyPollVote(
  poll: WatchPartyPoll,
  voterId: string,
  optionId: string,
  pollId?: string
): WatchPartyPoll {
  if (pollId !== undefined && pollId !== poll.id) {
    return poll;
  }
  const cleanVoter = typeof voterId === "string" ? voterId.trim().slice(0, 64) : "";
  if (!cleanVoter || !poll.options.some((opt) => opt.id === optionId)) {
    return poll;
  }
  if (poll.votes[cleanVoter] === optionId) {
    return poll;
  }
  return {
    ...poll,
    votes: {
      ...poll.votes,
      [cleanVoter]: optionId,
    },
  };
}

export function tallyPollVotes(poll: WatchPartyPoll): {
  totalVotes: number;
  counts: Record<string, number>;
  leaderOptionId: string | null;
} {
  const counts: Record<string, number> = {};
  for (let i = 0; i < poll.options.length; i += 1) {
    counts[poll.options[i].id] = 0;
  }
  let totalVotes = 0;
  const voterIds = Object.keys(poll.votes);
  for (let i = 0; i < voterIds.length; i += 1) {
    const choice = poll.votes[voterIds[i]];
    if (Object.prototype.hasOwnProperty.call(counts, choice)) {
      counts[choice] += 1;
      totalVotes += 1;
    }
  }
  let leaderOptionId: string | null = null;
  let maxCount = 0;
  for (let i = 0; i < poll.options.length; i += 1) {
    const id = poll.options[i].id;
    if (counts[id] > maxCount) {
      maxCount = counts[id];
      leaderOptionId = id;
    }
  }
  return { totalVotes, counts, leaderOptionId };
}

const ROOM_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function generateRoomCode(length = 6): string {
  let out = "";
  const len = Math.max(4, Math.min(12, Math.floor(length)));
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(len);
    crypto.getRandomValues(bytes);
    for (let i = 0; i < len; i += 1) {
      out += ROOM_ALPHABET[bytes[i] % ROOM_ALPHABET.length];
    }
    return out;
  }
  for (let i = 0; i < len; i += 1) {
    out += ROOM_ALPHABET[Math.floor(Math.random() * ROOM_ALPHABET.length)];
  }
  return out;
}

export function normalizeRoomCode(raw: string | null | undefined): string {
  if (!raw || typeof raw !== "string") return "";
  return raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 12);
}

/**
 * NTP-style 4-timestamp clock synchronization estimator (`SyncClock`).
 * Given a ping/pong exchange:
 *   t0 = local send time
 *   t1 = remote receive time
 *   t2 = remote reply send time
 *   t3 = local reply receive time
 * Computes:
 *   rttMs    = max(0, (t3 - t0) - (t2 - t1))
 *   offsetMs = ((t1 - t0) + (t2 - t3)) / 2
 * Maintains a bounded sliding window and selects the lowest-RTT sample
 * (minimizing asymmetric network queuing jitter).
 */
export interface NtpSyncSample {
  offsetMs: number;
  rttMs: number;
  recordedAt: number;
}

export class SyncClock {
  private readonly samples: NtpSyncSample[] = [];
  private readonly maxSamples: number;

  constructor(maxSamples = 8) {
    this.maxSamples = Math.max(1, Math.floor(maxSamples));
  }

  recordExchange(t0: number, t1: number, t2: number, t3: number): NtpSyncSample | null {
    if (!Number.isFinite(t0) || !Number.isFinite(t1) || !Number.isFinite(t2) || !Number.isFinite(t3)) {
      return null;
    }
    const rttMs = Math.max(0, t3 - t0 - Math.max(0, t2 - t1));
    // Discard wildly stalled packets (> 10s RTT) that would poison clock offset
    if (rttMs > 10_000) return null;
    const offsetMs = (t1 - t0 + (t2 - t3)) / 2;
    const sample: NtpSyncSample = { offsetMs, rttMs, recordedAt: t3 };
    this.samples.push(sample);
    if (this.samples.length > this.maxSamples) {
      this.samples.shift();
    }
    return sample;
  }

  getBestSample(): NtpSyncSample | null {
    if (this.samples.length === 0) return null;
    let best = this.samples[0];
    for (let i = 1; i < this.samples.length; i += 1) {
      if (this.samples[i].rttMs < best.rttMs) {
        best = this.samples[i];
      }
    }
    return best;
  }

  /** Estimated (remoteClock - localClock) offset in milliseconds. */
  getOffsetMs(): number {
    return this.getBestSample()?.offsetMs ?? 0;
  }

  /** Lowest observed round-trip time in milliseconds (0 if no samples). */
  getRttMs(): number {
    return this.getBestSample()?.rttMs ?? 0;
  }

  /** Converts a remote wall-clock timestamp (ms) into local clock space (ms). */
  remoteToLocalMs(remoteMs: number): number {
    if (!Number.isFinite(remoteMs)) return Date.now();
    return remoteMs - this.getOffsetMs();
  }

  getSampleCount(): number {
    return this.samples.length;
  }

  reset(): void {
    this.samples.length = 0;
  }
}

/**
 * Proportional-Integral `DriftPLL` controller with a 150ms deadband,
 * gentle playbackRate micro-nudging (`0.95x..1.05x` of `baseRate`),
 * and hard seek only when drift exceeds `hardSeekThresholdSec` (1.5s).
 */
export interface DriftPllOptions {
  deadbandSec?: number;
  hardSeekThresholdSec?: number;
  kp?: number;
  ki?: number;
  minFactor?: number;
  maxFactor?: number;
  maxIntegralSec?: number;
}

export class DriftPLL {
  private readonly deadbandSec: number;
  private readonly hardSeekThresholdSec: number;
  private readonly kp: number;
  private readonly ki: number;
  private readonly minFactor: number;
  private readonly maxFactor: number;
  private readonly maxIntegralSec: number;
  private integralSec = 0;
  private lastTickMs: number | null = null;

  constructor(options: DriftPllOptions = {}) {
    this.deadbandSec = options.deadbandSec ?? DRIFT_PLL_DEADBAND_SEC;
    this.hardSeekThresholdSec = options.hardSeekThresholdSec ?? DRIFT_PLL_HARD_SEEK_SEC;
    this.kp = options.kp ?? 0.045;
    this.ki = options.ki ?? 0.012;
    this.minFactor = options.minFactor ?? DRIFT_PLL_MIN_FACTOR;
    this.maxFactor = options.maxFactor ?? DRIFT_PLL_MAX_FACTOR;
    this.maxIntegralSec = options.maxIntegralSec ?? 2.0;
  }

  update(input: {
    localTime: number;
    targetTime: number;
    playing: boolean;
    baseRate?: number;
    nowMs?: number;
  }): DriftLockAction {
    const baseRate =
      typeof input.baseRate === "number" && Number.isFinite(input.baseRate) && input.baseRate > 0
        ? input.baseRate
        : 1;
    const drift = input.targetTime - input.localTime;
    const absDrift = Math.abs(drift);
    const now = typeof input.nowMs === "number" && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
    const dtSec =
      this.lastTickMs !== null ? Math.max(0.05, Math.min(2.0, (now - this.lastTickMs) / 1000)) : 0.25;
    this.lastTickMs = now;

    if (!Number.isFinite(drift)) {
      this.integralSec = 0;
      return { mode: "none", playbackRate: baseRate, targetTime: input.localTime, driftSec: 0 };
    }

    if (absDrift > this.hardSeekThresholdSec || (!input.playing && absDrift > 0.35)) {
      this.integralSec = 0;
      return {
        mode: "seek",
        playbackRate: baseRate,
        targetTime: Math.max(0, input.targetTime),
        driftSec: drift,
      };
    }

    if (!input.playing || absDrift <= this.deadbandSec) {
      // Decay integral smoothly inside the 150ms deadband to prevent overshoot
      this.integralSec *= 0.5;
      if (Math.abs(this.integralSec) < 0.005) this.integralSec = 0;
      return {
        mode: "none",
        playbackRate: baseRate,
        targetTime: Math.max(0, input.targetTime),
        driftSec: drift,
      };
    }

    // Proportional-Integral control with anti-windup clamping
    this.integralSec = Math.max(
      -this.maxIntegralSec,
      Math.min(this.maxIntegralSec, this.integralSec + drift * dtSec)
    );
    const control = this.kp * drift + this.ki * this.integralSec;
    const factor = Math.max(this.minFactor, Math.min(this.maxFactor, 1 + control));
    const adjusted = Math.round(baseRate * factor * 1000) / 1000;

    return {
      mode: "rate",
      playbackRate: adjusted,
      targetTime: Math.max(0, input.targetTime),
      driftSec: drift,
    };
  }

  reset(): void {
    this.integralSec = 0;
    this.lastTickMs = null;
  }
}

/**
 * Deterministically elects the active peer with the lexicographically lowest `id`.
 */
export function electDeterministicHost(
  participants: readonly WatchPartyParticipant[]
): WatchPartyParticipant | null {
  if (!participants.length) return null;
  let winner: WatchPartyParticipant | null = null;
  for (let i = 0; i < participants.length; i += 1) {
    const p = participants[i];
    if (!p || !p.id) continue;
    if (!winner || p.id < winner.id) {
      winner = p;
    }
  }
  return winner;
}

/**
 * Coordinates a 1.5s grace window when the current host drops from presence,
 * then deterministically elects the lowest-ID active peer so the room never stalls.
 */
export class HostElectionController {
  private readonly graceMs: number;
  private readonly onElected: (winner: WatchPartyParticipant) => void;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private latestParticipants: WatchPartyParticipant[] = [];

  constructor(onElected: (winner: WatchPartyParticipant) => void, graceMs = HOST_ELECTION_GRACE_MS) {
    this.onElected = onElected;
    this.graceMs = Math.max(0, graceMs);
  }

  updateParticipants(participants: readonly WatchPartyParticipant[]): void {
    this.latestParticipants = participants.slice();
    const hasHost = participants.some((p) => p && p.role === "host");
    if (hasHost) {
      this.cancel();
      return;
    }
    if (participants.length === 0) {
      this.cancel();
      return;
    }
    if (this.timer !== null) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.latestParticipants.some((p) => p && p.role === "host")) return;
      const winner = electDeterministicHost(this.latestParticipants);
      if (winner) {
        this.onElected(winner);
      }
    }, this.graceMs);
  }

  cancel(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

/**
 * Computes RTT-compensated target playback timestamp for a remote sync event.
 * Supports optional NTP `clockOffsetMs` (remoteClock - localClock) from `SyncClock`.
 * Caps one-way latency compensation at 2.5s so clock skew never causes wild jumps.
 */
export function computeRttCompensatedTargetTime(input: {
  remoteTime: number;
  playing: boolean;
  playbackRate: number;
  sentAt: number;
  nowMs: number;
  rttMs?: number;
  clockOffsetMs?: number;
}): number {
  const base = Number.isFinite(input.remoteTime) && input.remoteTime >= 0 ? input.remoteTime : 0;
  if (!input.playing) return base;
  const rate = Number.isFinite(input.playbackRate) && input.playbackRate > 0 ? input.playbackRate : 1;
  const offsetMs =
    typeof input.clockOffsetMs === "number" && Number.isFinite(input.clockOffsetMs)
      ? input.clockOffsetMs
      : 0;
  const adjustedSentAt = input.sentAt - offsetMs;
  const rawElapsedMs =
    typeof input.rttMs === "number" && Number.isFinite(input.rttMs) && input.rttMs >= 0
      ? input.rttMs / 2
      : Math.max(0, input.nowMs - adjustedSentAt);
  const clampedElapsedSec = Math.min(2.5, Math.max(0, rawElapsedMs / 1000));
  return base + clampedElapsedSec * rate;
}

/**
 * Decides whether to ignore minor jitter, gently drift-lock via playbackRate
 * (0.95x–1.05x of baseRate), or perform a hard seek (> hardSeekThresholdSec).
 */
export function computeDriftLockAction(input: {
  localTime: number;
  targetTime: number;
  playing: boolean;
  baseRate?: number;
  deadbandSec?: number;
  hardSeekThresholdSec?: number;
}): DriftLockAction {
  const baseRate =
    typeof input.baseRate === "number" && Number.isFinite(input.baseRate) && input.baseRate > 0
      ? input.baseRate
      : 1;
  const deadband = input.deadbandSec ?? DRIFT_PLL_DEADBAND_SEC;
  const hardThreshold = input.hardSeekThresholdSec ?? DRIFT_PLL_HARD_SEEK_SEC;
  const drift = input.targetTime - input.localTime;
  const absDrift = Math.abs(drift);

  if (!Number.isFinite(drift)) {
    return { mode: "none", playbackRate: baseRate, targetTime: input.localTime, driftSec: 0 };
  }

  if (absDrift > hardThreshold || (!input.playing && absDrift > 0.35)) {
    return {
      mode: "seek",
      playbackRate: baseRate,
      targetTime: Math.max(0, input.targetTime),
      driftSec: drift,
    };
  }

  if (input.playing && absDrift > deadband) {
    // Proportional gentle adjustment clamped strictly to 0.96x..1.04x of baseRate.
    const factor = Math.max(0.96, Math.min(1.04, 1 + drift * 0.045));
    const adjusted = Math.round(baseRate * factor * 1000) / 1000;
    return {
      mode: "rate",
      playbackRate: adjusted,
      targetTime: Math.max(0, input.targetTime),
      driftSec: drift,
    };
  }

  return {
    mode: "none",
    playbackRate: baseRate,
    targetTime: Math.max(0, input.targetTime),
    driftSec: drift,
  };
}

export interface WatchPartySessionOptions {
  roomCode: string;
  participantName: string;
  role: WatchPartyRole;
  onStatusChange?: (status: WatchPartyStatus, reason?: string) => void;
  onParticipantsChange?: (participants: WatchPartyParticipant[]) => void;
  onRoleChange?: (role: WatchPartyRole) => void;
  onRemoteSync?: (payload: WatchPartySyncPayload) => void;
  onReaction?: (reaction: WatchPartyReactionEvent) => void;
  onControlModeChange?: (mode: WatchPartyControlMode) => void;
  onQueueChange?: (queue: WatchPartyQueueItem[]) => void;
  onAdvanceEpisode?: (event: WatchPartyAdvanceEvent) => void;
  onChatMessage?: (message: WatchPartyChatMessage) => void;
  onPollChange?: (poll: WatchPartyPoll | null) => void;
  onPollVote?: (vote: { pollId: string; voterId: string; optionId: string }) => void;
  /** Optional dependency injection for unit tests. */
  isConfigured?: boolean;
  isOnline?: () => boolean;
}

export interface WatchPartySession {
  readonly roomCode: string;
  readonly clientId: string;
  readonly role: WatchPartyRole;
  readonly syncClock: SyncClock;
  readonly driftPll: DriftPLL;
  connect: () => Promise<WatchPartyStatus>;
  broadcastSync: (state: Omit<WatchPartySyncPayload, "senderId" | "sentAt">) => void;
  sendReaction: (emoji: string) => void;
  broadcastControlMode: (mode: WatchPartyControlMode) => void;
  broadcastQueue: (queue: WatchPartyQueueItem[]) => void;
  broadcastAdvanceEpisode: (item: WatchPartyQueueItem) => void;
  sendChatMessage: (text: string) => WatchPartyChatMessage | null;
  broadcastPoll: (poll: WatchPartyPoll | null) => void;
  votePoll: (pollId: string, optionId: string) => void;
  disconnect: () => void;
}

function makeClientId(): string {
  return `wp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Creates a serverless Supabase Realtime Broadcast + Presence Watch Party session.
 * Never throws or logs console errors when unconfigured or offline.
 */
export function createWatchPartySession(options: WatchPartySessionOptions): WatchPartySession {
  const roomCode = normalizeRoomCode(options.roomCode) || generateRoomCode();
  const clientId = makeClientId();
  const participantName = sanitizeNickname(options.participantName, "Guest");
  let currentRole: WatchPartyRole = options.role;
  let currentControlMode: WatchPartyControlMode = "host-only";
  const localParticipant: WatchPartyParticipant = {
    id: clientId,
    name: participantName,
    role: currentRole,
    joinedAt: Date.now(),
  };

  const syncClock = new SyncClock();
  const driftPll = new DriftPLL();
  const participantRoles = new Map<string, WatchPartyRole>([[clientId, currentRole]]);
  let channel: RealtimeChannel | null = null;
  let status: WatchPartyStatus = "idle";
  let closed = false;
  let pingTimer: ReturnType<typeof setInterval> | null = null;

  const hostElection = new HostElectionController((winner) => {
    if (closed) return;
    participantRoles.set(winner.id, "host");
    if (winner.id === clientId && currentRole !== "host") {
      currentRole = "host";
      localParticipant.role = "host";
      options.onRoleChange?.("host");
      if (channel && status === "connected") {
        void Promise.resolve(channel.track(localParticipant)).catch(() => undefined);
      }
    }
  });

  const setStatus = (next: WatchPartyStatus, reason?: string) => {
    status = next;
    options.onStatusChange?.(next, reason);
  };

  const isSenderAuthorized = (senderId: string | undefined, action: WatchPartyAction): boolean => {
    if (!senderId) return false;
    const senderRole = participantRoles.get(senderId) ?? "guest";
    return canPerformRoomAction(senderRole, currentControlMode, action);
  };

  const emitParticipants = (list: WatchPartyParticipant[]) => {
    const dedup = new Map<string, WatchPartyParticipant>();
    dedup.set(localParticipant.id, { ...localParticipant, role: currentRole });
    participantRoles.clear();
    participantRoles.set(localParticipant.id, currentRole);
    for (let i = 0; i < list.length; i += 1) {
      const p = list[i];
      if (p && p.id) {
        const clean: WatchPartyParticipant = {
          id: p.id,
          name: sanitizeNickname(p.name, "Guest"),
          role: p.role === "host" ? "host" : "guest",
          joinedAt: Number.isFinite(p.joinedAt) ? p.joinedAt : Date.now(),
        };
        dedup.set(clean.id, clean);
        participantRoles.set(clean.id, clean.role);
      }
    }
    const resolved = Array.from(dedup.values());
    hostElection.updateParticipants(resolved);
    options.onParticipantsChange?.(resolved);
  };

  const connect = async (): Promise<WatchPartyStatus> => {
    if (closed) return "idle";
    const configured =
      typeof options.isConfigured === "boolean" ? options.isConfigured : isSupabaseConfigured;
    const online =
      typeof options.isOnline === "function"
        ? options.isOnline()
        : typeof navigator === "undefined" || navigator.onLine !== false;

    emitParticipants([localParticipant]);

    if (!configured) {
      setStatus("unavailable", "Cloud Watch Party requires Supabase configuration. Local reactions still work.");
      return "unavailable";
    }
    if (!online) {
      setStatus("offline", "You are currently offline. Reconnect to sync with friends.");
      return "offline";
    }

    setStatus("connecting");
    try {
      const client = await getSupabaseClient();
      if (closed) return "idle";
      if (!client) {
        setStatus("unavailable", "Watch Party service is unavailable right now.");
        return "unavailable";
      }

      const ch = client.channel(`zenkai-party:${roomCode}`, {
        config: {
          broadcast: { self: false },
          presence: { key: clientId },
        },
      });
      channel = ch;

      ch.on("broadcast", { event: "clock-ping" }, ({ payload }) => {
        if (closed || !payload || typeof payload !== "object") return;
        const data = payload as { senderId?: string; t0?: number };
        if (!data.senderId || data.senderId === clientId || typeof data.t0 !== "number") return;
        const t1 = Date.now();
        const t2 = Date.now();
        sendBroadcast("clock-pong", {
          senderId: clientId,
          targetId: data.senderId,
          t0: data.t0,
          t1,
          t2,
        });
      });

      ch.on("broadcast", { event: "clock-pong" }, ({ payload }) => {
        if (closed || !payload || typeof payload !== "object") return;
        const data = payload as { targetId?: string; t0?: number; t1?: number; t2?: number };
        if (data.targetId !== clientId) return;
        if (typeof data.t0 === "number" && typeof data.t1 === "number" && typeof data.t2 === "number") {
          syncClock.recordExchange(data.t0, data.t1, data.t2, Date.now());
        }
      });

      ch.on("broadcast", { event: "sync" }, ({ payload }) => {
        if (closed || !payload || typeof payload !== "object") return;
        const sync = payload as WatchPartySyncPayload;
        if (sync.senderId === clientId) return;
        if (!isSenderAuthorized(sync.senderId, "sync")) return;
        options.onRemoteSync?.(sync);
      });

      ch.on("broadcast", { event: "reaction" }, ({ payload }) => {
        if (closed || !payload || typeof payload !== "object") return;
        const evt = payload as WatchPartyReactionEvent;
        if (typeof evt.emoji === "string" && evt.emoji) {
          options.onReaction?.({
            ...evt,
            senderName: sanitizeNickname(evt.senderName, "Guest"),
          });
        }
      });

      ch.on("broadcast", { event: "control-mode" }, ({ payload }) => {
        if (closed || !payload || typeof payload !== "object") return;
        const data = payload as { senderId?: string; mode?: WatchPartyControlMode };
        if (data.senderId === clientId) return;
        if (!isSenderAuthorized(data.senderId, "control-mode")) return;
        if (data.mode === "host-only" || data.mode === "democratic") {
          currentControlMode = data.mode;
          options.onControlModeChange?.(data.mode);
        }
      });

      ch.on("broadcast", { event: "queue" }, ({ payload }) => {
        if (closed || !payload || typeof payload !== "object") return;
        const data = payload as { senderId?: string; queue?: WatchPartyQueueItem[] };
        if (data.senderId === clientId) return;
        if (!isSenderAuthorized(data.senderId, "queue-manage")) return;
        if (Array.isArray(data.queue)) {
          options.onQueueChange?.(data.queue.slice(0, WATCH_PARTY_MAX_QUEUE));
        }
      });

      ch.on("broadcast", { event: "advance" }, ({ payload }) => {
        if (closed || !payload || typeof payload !== "object") return;
        const evt = payload as WatchPartyAdvanceEvent;
        if (evt.senderId === clientId || !evt.item) return;
        if (!isSenderAuthorized(evt.senderId, "advance")) return;
        options.onAdvanceEpisode?.(evt);
      });

      ch.on("broadcast", { event: "chat" }, ({ payload }) => {
        if (closed || !payload || typeof payload !== "object") return;
        const msg = payload as WatchPartyChatMessage;
        if (msg.senderId === clientId || typeof msg.text !== "string") return;
        const cleanText = sanitizeChatText(msg.text);
        if (!cleanText) return;
        options.onChatMessage?.({
          ...msg,
          senderName: sanitizeNickname(msg.senderName, "Guest"),
          text: cleanText,
        });
      });

      ch.on("broadcast", { event: "poll" }, ({ payload }) => {
        if (closed || !payload || typeof payload !== "object") return;
        const data = payload as { senderId?: string; poll?: WatchPartyPoll | null };
        if (data.senderId === clientId) return;
        if (!isSenderAuthorized(data.senderId, "poll-manage")) return;
        if (!data.poll) {
          options.onPollChange?.(null);
          return;
        }
        const cleanQuestion = sanitizePollText(data.poll.question, 120);
        const cleanOptions = Array.isArray(data.poll.options)
          ? data.poll.options
              .map((opt, idx) => ({
                ...opt,
                id: typeof opt.id === "string" && opt.id ? opt.id : `opt-${idx}`,
                label: sanitizePollText(opt.label, 60),
              }))
              .filter((opt) => opt.label.length > 0)
          : [];
        if (cleanOptions.length < 2) return;
        options.onPollChange?.({
          ...data.poll,
          question: cleanQuestion || "What next?",
          createdBy: sanitizeNickname(data.poll.createdBy, "Guest"),
          options: cleanOptions,
          votes: data.poll.votes && typeof data.poll.votes === "object" ? data.poll.votes : {},
        });
      });

      ch.on("broadcast", { event: "poll-vote" }, ({ payload }) => {
        if (closed || !payload || typeof payload !== "object") return;
        const data = payload as { pollId?: string; voterId?: string; optionId?: string };
        if (!data.pollId || !data.voterId || !data.optionId || data.voterId === clientId) return;
        options.onPollVote?.({
          pollId: data.pollId,
          voterId: data.voterId,
          optionId: data.optionId,
        });
      });

      ch.on("presence", { event: "sync" }, () => {
        if (closed) return;
        try {
          const state = ch.presenceState<WatchPartyParticipant>();
          const members: WatchPartyParticipant[] = [];
          const keys = Object.keys(state);
          for (let i = 0; i < keys.length; i += 1) {
            const entries = state[keys[i]];
            if (Array.isArray(entries) && entries[0]) {
              members.push(entries[0]);
            }
          }
          emitParticipants(members);
        } catch {
          emitParticipants([localParticipant]);
        }
      });

      return await new Promise<WatchPartyStatus>((resolve) => {
        let settled = false;
        const finish = (next: WatchPartyStatus, reason?: string) => {
          if (settled) return;
          settled = true;
          setStatus(next, reason);
          resolve(next);
        };

        const timeout =
          typeof setTimeout === "function"
            ? setTimeout(() => {
                finish("offline", "Watch Party timed out connecting. Running in local mode.");
              }, 8000)
            : null;

        try {
          ch.subscribe((subStatus) => {
            if (closed) return;
            if (subStatus === "SUBSCRIBED") {
              if (timeout !== null) clearTimeout(timeout);
              void Promise.resolve(ch.track(localParticipant)).catch(() => undefined);
              finish("connected");
              // Seed NTP SyncClock immediately and refresh every 15s
              sendBroadcast("clock-ping", { senderId: clientId, t0: Date.now() });
              if (typeof setInterval === "function" && pingTimer === null) {
                pingTimer = setInterval(() => {
                  if (!closed && status === "connected") {
                    sendBroadcast("clock-ping", { senderId: clientId, t0: Date.now() });
                  }
                }, 15_000);
              }
            } else if (subStatus === "CHANNEL_ERROR" || subStatus === "TIMED_OUT") {
              if (timeout !== null) clearTimeout(timeout);
              finish("offline", "Could not reach Watch Party room. Running in local mode.");
            }
          });
        } catch {
          if (timeout !== null) clearTimeout(timeout);
          finish("offline", "Could not join Watch Party channel.");
        }
      });
    } catch {
      setStatus("offline", "Watch Party could not connect. Running in local mode.");
      return "offline";
    }
  };

  const broadcastSync = (state: Omit<WatchPartySyncPayload, "senderId" | "sentAt">) => {
    if (closed || status !== "connected" || !channel) return;
    const payload: WatchPartySyncPayload = {
      ...state,
      senderId: clientId,
      sentAt: Date.now(),
    };
    try {
      void Promise.resolve(
        channel.send({
          type: "broadcast",
          event: "sync",
          payload,
        })
      ).catch(() => undefined);
    } catch {
      /* never throw */
    }
  };

  const sendReaction = (emoji: string) => {
    if (closed || !emoji) return;
    const event: WatchPartyReactionEvent = {
      id: `${clientId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      emoji,
      senderName: participantName,
      sentAt: Date.now(),
    };
    // Always show locally immediately for instant feedback even in local/offline mode.
    options.onReaction?.(event);
    if (status === "connected" && channel) {
      try {
        void Promise.resolve(
          channel.send({
            type: "broadcast",
            event: "reaction",
            payload: event,
          })
        ).catch(() => undefined);
      } catch {
        /* never throw */
      }
    }
  };

  const sendBroadcast = (event: string, payload: Record<string, unknown>) => {
    if (closed || status !== "connected" || !channel) return;
    try {
      void Promise.resolve(
        channel.send({
          type: "broadcast",
          event,
          payload,
        })
      ).catch(() => undefined);
    } catch {
      /* never throw */
    }
  };

  const broadcastControlMode = (mode: WatchPartyControlMode) => {
    if (closed) return;
    if (!canPerformRoomAction(currentRole, currentControlMode, "control-mode")) return;
    currentControlMode = mode;
    options.onControlModeChange?.(mode);
    sendBroadcast("control-mode", { senderId: clientId, mode, sentAt: Date.now() });
  };

  const broadcastQueue = (queue: WatchPartyQueueItem[]) => {
    if (closed) return;
    if (!canPerformRoomAction(currentRole, currentControlMode, "queue-manage")) return;
    const bounded = queue.slice(0, WATCH_PARTY_MAX_QUEUE);
    options.onQueueChange?.(bounded);
    sendBroadcast("queue", { senderId: clientId, queue: bounded, sentAt: Date.now() });
  };

  const broadcastAdvanceEpisode = (item: WatchPartyQueueItem) => {
    if (closed) return;
    if (!canPerformRoomAction(currentRole, currentControlMode, "advance")) return;
    const event: WatchPartyAdvanceEvent = {
      senderId: clientId,
      item,
      sentAt: Date.now(),
    };
    sendBroadcast("advance", event as unknown as Record<string, unknown>);
  };

  const sendChatMessage = (text: string): WatchPartyChatMessage | null => {
    if (closed) return null;
    const clean = sanitizeChatText(text);
    if (!clean) return null;
    const message: WatchPartyChatMessage = {
      id: `${clientId}-chat-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      senderId: clientId,
      senderName: participantName,
      text: clean,
      sentAt: Date.now(),
    };
    options.onChatMessage?.(message);
    sendBroadcast("chat", message as unknown as Record<string, unknown>);
    return message;
  };

  const broadcastPoll = (poll: WatchPartyPoll | null) => {
    if (closed) return;
    if (!canPerformRoomAction(currentRole, currentControlMode, "poll-manage")) return;
    const sanitized = poll
      ? {
          ...poll,
          question: sanitizePollText(poll.question, 120) || "What next?",
          createdBy: sanitizeNickname(poll.createdBy, participantName),
          options: poll.options
            .map((opt, idx) => ({
              ...opt,
              id: opt.id || `opt-${idx}`,
              label: sanitizePollText(opt.label, 60),
            }))
            .filter((opt) => opt.label.length > 0),
        }
      : null;
    if (sanitized && sanitized.options.length < 2) return;
    options.onPollChange?.(sanitized);
    sendBroadcast("poll", { senderId: clientId, poll: sanitized, sentAt: Date.now() });
  };

  const votePoll = (pollId: string, optionId: string) => {
    if (closed || !pollId || !optionId) return;
    const vote = { pollId, voterId: clientId, optionId };
    options.onPollVote?.(vote);
    sendBroadcast("poll-vote", vote);
  };

  const disconnect = () => {
    if (closed) return;
    closed = true;
    hostElection.cancel();
    syncClock.reset();
    driftPll.reset();
    if (pingTimer !== null) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    const ch = channel;
    channel = null;
    if (ch) {
      try {
        void Promise.resolve(ch.unsubscribe()).catch(() => undefined);
      } catch {
        /* ignore cleanup errors */
      }
    }
    setStatus("idle");
  };

  return {
    roomCode,
    clientId,
    get role() {
      return currentRole;
    },
    syncClock,
    driftPll,
    connect,
    broadcastSync,
    sendReaction,
    broadcastControlMode,
    broadcastQueue,
    broadcastAdvanceEpisode,
    sendChatMessage,
    broadcastPoll,
    votePoll,
    disconnect,
  };
}
