// ─────────────────────────────────────────────────────────────
//  1-Tap Cross-Device Handoff (Supabase Presence: user:<uid>:devices)
//
//  When signed in and Supabase is configured, broadcasts active
//  playback state throttled responsibly and listens for newer
//  sessions on other devices so the user can jump in 1 tap.
//  Zero errors and zero overhead when signed out, offline, or unconfigured.
// ─────────────────────────────────────────────────────────────

import type { RealtimeChannel } from "@supabase/supabase-js";
import { getSupabaseClient, isSupabaseConfigured } from "@/lib/supabaseClient";

export interface DevicePlaybackPresence {
  deviceId: string;
  deviceName: string;
  animeId: string;
  animeTitle: string;
  episodeNumber: number;
  currentTime: number;
  updatedAt: number;
}

export interface LocalPlaybackSnapshot {
  animeId: string;
  animeTitle: string;
  episodeNumber: number;
  currentTime: number;
}

export type CompanionRemoteCommandType =
  | "play"
  | "pause"
  | "toggle-play"
  | "seek"
  | "seek-delta"
  | "toggle-lang"
  | "skip-intro"
  | "skip-outro"
  | "next-episode"
  | "prev-episode"
  | "open-episode";

export interface CompanionRemoteCommand {
  id: string;
  type: CompanionRemoteCommandType;
  targetDeviceId: string;
  senderDeviceId: string;
  senderName: string;
  /** Target time (sec) for `seek`, delta seconds for `seek-delta`. */
  value?: number;
  /** Target anime & episode for `open-episode`. */
  animeId?: string;
  episodeNumber?: number;
  sentAt: number;
}

const DEVICE_ID_STORAGE_KEY = "zenkai-handoff-device-id-v1";
const HANDOFF_EVENT_NAME = "zenkai:handoff-playback";
const REMOTE_CMD_INCOMING_EVENT = "zenkai:remote-command-in";
const REMOTE_CMD_OUTGOING_EVENT = "zenkai:remote-command-out";
const REMOTE_DEVICES_EVENT = "zenkai:remote-devices-updated";
const REMOTE_CHANNEL_STATUS_EVENT = "zenkai:remote-channel-status";
export const HANDOFF_THROTTLE_MS = 10_000;
export const HANDOFF_MAX_AGE_MS = 20 * 60 * 1000; // 20 minutes

export type RemoteChannelStatus = "disconnected" | "connecting" | "connected";

export type CompanionRemoteStatusKind =
  | "unconfigured"
  | "signed-out"
  | "connecting"
  | "disconnected"
  | "no-peers"
  | "ready";

export interface CompanionRemoteReadiness {
  canSend: boolean;
  status: CompanionRemoteStatusKind;
  headline: string;
  detail: string;
}

export function resolveCompanionRemoteReadiness(input: {
  supabaseConfigured: boolean;
  signedIn: boolean;
  channelStatus: RemoteChannelStatus;
  remoteDevicesCount: number;
}): CompanionRemoteReadiness {
  if (!input.supabaseConfigured) {
    return {
      canSend: false,
      status: "unconfigured",
      headline: "Cloud sync not configured",
      detail:
        "Companion TV Remote requires Supabase Realtime credentials on this deployment before devices can pair.",
    };
  }
  if (!input.signedIn) {
    return {
      canSend: false,
      status: "signed-out",
      headline: "Sign in required",
      detail:
        "Sign in to your Zenkai account on this device and your TV or Desktop to pair and send remote commands.",
    };
  }
  if (input.channelStatus === "connecting") {
    return {
      canSend: false,
      status: "connecting",
      headline: "Connecting to Companion channel…",
      detail: "Waiting for Realtime sync before sending commands.",
    };
  }
  if (input.channelStatus !== "connected") {
    return {
      canSend: false,
      status: "disconnected",
      headline: "Remote channel disconnected",
      detail:
        "Not connected to the Companion Realtime channel. Check your network connection and keep your account signed in.",
    };
  }
  if (input.remoteDevicesCount <= 0) {
    return {
      canSend: false,
      status: "no-peers",
      headline: "No paired screen connected",
      detail:
        "Open Zenkai while signed in on your TV or Desktop to receive remote commands.",
    };
  }
  return {
    canSend: true,
    status: "ready",
    headline: "Paired screen ready",
    detail: "",
  };
}

export function isCommandForDevice(
  cmd: CompanionRemoteCommand | null | undefined,
  selfDeviceId: string
): boolean {
  if (!cmd || !selfDeviceId) return false;
  if (cmd.senderDeviceId === selfDeviceId) return false;
  return cmd.targetDeviceId === selfDeviceId || cmd.targetDeviceId === "*";
}

export function formatRemoteCommandLabel(cmd: CompanionRemoteCommand): string {
  switch (cmd.type) {
    case "play":
      return "Remote: Play";
    case "pause":
      return "Remote: Pause";
    case "toggle-play":
      return "Remote: Play / Pause";
    case "seek":
      return `Remote: Seek ${formatHandoffClock(cmd.value ?? 0)}`;
    case "seek-delta": {
      const delta = Math.round(cmd.value ?? 0);
      return `Remote: ${delta >= 0 ? "+" : ""}${delta}s`;
    }
    case "toggle-lang":
      return "Remote: Switch Sub/Dub";
    case "skip-intro":
      return "Remote: Skip Intro";
    case "skip-outro":
      return "Remote: Skip Outro";
    case "next-episode":
      return "Remote: Next Episode";
    case "prev-episode":
      return "Remote: Previous Episode";
    case "open-episode":
      return `Remote: Ep ${cmd.episodeNumber ?? 1}`;
    default:
      return "Remote Command";
  }
}

export function dispatchIncomingRemoteCommand(cmd: CompanionRemoteCommand): void {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(
      new CustomEvent<CompanionRemoteCommand>(REMOTE_CMD_INCOMING_EVENT, { detail: cmd })
    );
  } catch {
    /* ignore CustomEvent failures */
  }
}

export function subscribeIncomingRemoteCommand(
  listener: (cmd: CompanionRemoteCommand) => void
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<CompanionRemoteCommand>).detail;
    if (detail && typeof detail.type === "string") listener(detail);
  };
  window.addEventListener(REMOTE_CMD_INCOMING_EVENT, handler);
  return () => window.removeEventListener(REMOTE_CMD_INCOMING_EVENT, handler);
}

export function dispatchSendRemoteCommand(
  cmd: Omit<CompanionRemoteCommand, "id" | "senderDeviceId" | "senderName" | "sentAt">
): void {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(new CustomEvent(REMOTE_CMD_OUTGOING_EVENT, { detail: cmd }));
  } catch {
    /* ignore CustomEvent failures */
  }
}

export function subscribeOutgoingRemoteCommand(
  listener: (
    cmd: Omit<CompanionRemoteCommand, "id" | "senderDeviceId" | "senderName" | "sentAt">
  ) => void
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (
      event as CustomEvent<
        Omit<CompanionRemoteCommand, "id" | "senderDeviceId" | "senderName" | "sentAt">
      >
    ).detail;
    if (detail && typeof detail.type === "string") listener(detail);
  };
  window.addEventListener(REMOTE_CMD_OUTGOING_EVENT, handler);
  return () => window.removeEventListener(REMOTE_CMD_OUTGOING_EVENT, handler);
}

let cachedRemoteDevices: DevicePlaybackPresence[] = [];
let cachedRemoteChannelStatus: RemoteChannelStatus = "disconnected";

export function getCachedRemoteDevices(): DevicePlaybackPresence[] {
  return cachedRemoteDevices;
}

export function getRemoteChannelStatus(): RemoteChannelStatus {
  return cachedRemoteChannelStatus;
}

export function publishRemoteChannelStatus(status: RemoteChannelStatus): void {
  cachedRemoteChannelStatus = status;
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(
      new CustomEvent<RemoteChannelStatus>(REMOTE_CHANNEL_STATUS_EVENT, { detail: status })
    );
  } catch {
    /* ignore */
  }
}

export function subscribeRemoteChannelStatus(
  listener: (status: RemoteChannelStatus) => void
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<RemoteChannelStatus>).detail;
    if (detail === "disconnected" || detail === "connecting" || detail === "connected") {
      listener(detail);
    }
  };
  window.addEventListener(REMOTE_CHANNEL_STATUS_EVENT, handler);
  return () => window.removeEventListener(REMOTE_CHANNEL_STATUS_EVENT, handler);
}

export function publishRemoteDevices(devices: DevicePlaybackPresence[]): void {
  cachedRemoteDevices = devices;
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(
      new CustomEvent<DevicePlaybackPresence[]>(REMOTE_DEVICES_EVENT, { detail: devices })
    );
  } catch {
    /* ignore */
  }
}

export function subscribeRemoteDevices(
  listener: (devices: DevicePlaybackPresence[]) => void
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<DevicePlaybackPresence[]>).detail;
    if (Array.isArray(detail)) listener(detail);
  };
  window.addEventListener(REMOTE_DEVICES_EVENT, handler);
  return () => window.removeEventListener(REMOTE_DEVICES_EVENT, handler);
}

export function getOrCreateDeviceId(): string {
  if (typeof window !== "undefined") {
    try {
      const existing = window.localStorage.getItem(DEVICE_ID_STORAGE_KEY);
      if (existing && existing.length >= 6) return existing;
      const fresh = `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      window.localStorage.setItem(DEVICE_ID_STORAGE_KEY, fresh);
      return fresh;
    } catch {
      /* fallback to ephemeral id */
    }
  }
  return `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function detectDeviceLabel(userAgent?: string): string {
  const ua =
    typeof userAgent === "string"
      ? userAgent
      : typeof navigator !== "undefined" && typeof navigator.userAgent === "string"
        ? navigator.userAgent
        : "";
  if (/Android/i.test(ua)) return /Mobile/i.test(ua) ? "Android Phone" : "Android Tablet";
  if (/iPhone/i.test(ua)) return "iPhone";
  if (/iPad/i.test(ua)) return "iPad";
  if (/Macintosh|Mac OS X/i.test(ua)) return "Mac";
  if (/Windows/i.test(ua)) return "Windows PC";
  if (/Linux/i.test(ua)) return "Linux";
  return "Another Device";
}

export function formatHandoffClock(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const mm = hrs > 0 ? String(mins).padStart(2, "0") : String(mins);
  const ss = String(secs).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function formatHandoffPrompt(candidate: DevicePlaybackPresence): string {
  const ep = Math.max(1, Math.round(candidate.episodeNumber));
  const timeStr = formatHandoffClock(candidate.currentTime);
  const device = (candidate.deviceName || "Another Device").trim();
  return `Continue Ep ${ep} at ${timeStr} from ${device}?`;
}

export function buildHandoffRoute(candidate: DevicePlaybackPresence): string {
  const ep = Math.max(1, Math.round(candidate.episodeNumber));
  const sec = Math.max(0, Math.floor(candidate.currentTime));
  const encodedId = encodeURIComponent(candidate.animeId);
  return sec >= 5 ? `/watch/${encodedId}/${ep}?t=${sec}` : `/watch/${encodedId}/${ep}`;
}

/**
 * Throttles presence broadcasts to avoid flooding Supabase Realtime while still
 * allowing immediate broadcasts when switching anime or episode.
 */
export function shouldBroadcastHandoff(input: {
  prev: { animeId: string; episodeNumber: number; sentAt: number } | null;
  next: LocalPlaybackSnapshot;
  nowMs: number;
  throttleMs?: number;
}): boolean {
  if (!input.next.animeId || !Number.isFinite(input.next.episodeNumber) || input.next.episodeNumber <= 0) {
    return false;
  }
  if (!input.prev) return true;
  if (
    input.prev.animeId !== input.next.animeId ||
    input.prev.episodeNumber !== input.next.episodeNumber
  ) {
    return true;
  }
  const minInterval = input.throttleMs ?? HANDOFF_THROTTLE_MS;
  return input.nowMs - input.prev.sentAt >= minInterval;
}

/**
 * Selects the newest valid remote device playback session for handoff,
 * filtering out this device, stale sessions, dismissed keys, or the exact
 * episode/position already playing locally.
 */
export function pickHandoffCandidate(input: {
  presences: readonly DevicePlaybackPresence[];
  selfDeviceId: string;
  nowMs: number;
  localPlayback?: LocalPlaybackSnapshot | null;
  dismissedKeys?: ReadonlySet<string>;
  maxAgeMs?: number;
}): DevicePlaybackPresence | null {
  const maxAge = input.maxAgeMs ?? HANDOFF_MAX_AGE_MS;
  let best: DevicePlaybackPresence | null = null;

  for (let i = 0; i < input.presences.length; i += 1) {
    const p = input.presences[i];
    if (!p || !p.deviceId || p.deviceId === input.selfDeviceId) continue;
    if (!p.animeId || !Number.isFinite(p.episodeNumber) || p.episodeNumber <= 0) continue;
    if (!Number.isFinite(p.updatedAt) || input.nowMs - p.updatedAt > maxAge) continue;

    const dismissKey = `${p.deviceId}:${p.animeId}:${p.episodeNumber}:${Math.floor(p.updatedAt / 60000)}`;
    if (input.dismissedKeys && input.dismissedKeys.has(dismissKey)) continue;

    // Skip if the user is already watching the exact same episode within 15 seconds.
    if (
      input.localPlayback &&
      input.localPlayback.animeId === p.animeId &&
      input.localPlayback.episodeNumber === p.episodeNumber &&
      Math.abs(input.localPlayback.currentTime - p.currentTime) < 15
    ) {
      continue;
    }

    if (!best || p.updatedAt > best.updatedAt) {
      best = p;
    }
  }

  return best;
}

export function handoffDismissKey(candidate: DevicePlaybackPresence): string {
  return `${candidate.deviceId}:${candidate.animeId}:${candidate.episodeNumber}:${Math.floor(
    candidate.updatedAt / 60000
  )}`;
}

/**
 * Lightweight browser event publisher so `WatchAnime` / `NativePlayer` can
 * report playback progress to the lazy `DeviceHandoffBridge` without importing
 * Supabase or adding any weight to the WatchAnime chunk.
 */
export function publishLocalPlaybackForHandoff(snapshot: LocalPlaybackSnapshot): void {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(
      new CustomEvent<LocalPlaybackSnapshot>(HANDOFF_EVENT_NAME, { detail: snapshot })
    );
  } catch {
    /* ignore CustomEvent failures in restricted environments */
  }
}

export function subscribeLocalPlaybackForHandoff(
  listener: (snapshot: LocalPlaybackSnapshot) => void
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<LocalPlaybackSnapshot>).detail;
    if (detail && typeof detail.animeId === "string") {
      listener(detail);
    }
  };
  window.addEventListener(HANDOFF_EVENT_NAME, handler);
  return () => window.removeEventListener(HANDOFF_EVENT_NAME, handler);
}

export interface DeviceHandoffController {
  start: () => Promise<boolean>;
  broadcast: (snapshot: LocalPlaybackSnapshot) => void;
  sendRemoteCommand: (
    cmd: Omit<CompanionRemoteCommand, "id" | "senderDeviceId" | "senderName" | "sentAt">
  ) => CompanionRemoteCommand | null;
  stop: () => void;
}

export function createDeviceHandoffController(options: {
  userId: string | null | undefined;
  deviceId?: string;
  deviceName?: string;
  onRemotePresences: (presences: DevicePlaybackPresence[]) => void;
  onRemoteCommand?: (cmd: CompanionRemoteCommand) => void;
  onStatusChange?: (status: RemoteChannelStatus) => void;
  isConfigured?: boolean;
  isOnline?: () => boolean;
}): DeviceHandoffController {
  const deviceId = options.deviceId ?? getOrCreateDeviceId();
  const deviceName = options.deviceName ?? detectDeviceLabel();
  let channel: RealtimeChannel | null = null;
  let subscribed = false;
  let closed = false;
  let lastBroadcast: { animeId: string; episodeNumber: number; sentAt: number } | null = null;

  const start = async (): Promise<boolean> => {
    if (closed || !options.userId) return false;
    const configured =
      typeof options.isConfigured === "boolean" ? options.isConfigured : isSupabaseConfigured;
    const online =
      typeof options.isOnline === "function"
        ? options.isOnline()
        : typeof navigator === "undefined" || navigator.onLine !== false;

    if (!configured || !online) return false;

    try {
      const client = await getSupabaseClient();
      if (closed || !client) return false;

      const ch = client.channel(`user:${options.userId}:devices`, {
        config: {
          broadcast: { self: false },
          presence: { key: deviceId },
        },
      });
      channel = ch;

      ch.on("broadcast", { event: "remote-cmd" }, ({ payload }) => {
        if (closed || !payload || typeof payload !== "object") return;
        const cmd = payload as CompanionRemoteCommand;
        if (isCommandForDevice(cmd, deviceId)) {
          options.onRemoteCommand?.(cmd);
        }
      });

      ch.on("presence", { event: "sync" }, () => {
        if (closed) return;
        try {
          const state = ch.presenceState<DevicePlaybackPresence>();
          const list: DevicePlaybackPresence[] = [];
          const keys = Object.keys(state);
          for (let i = 0; i < keys.length; i += 1) {
            const entries = state[keys[i]];
            if (Array.isArray(entries)) {
              for (let j = 0; j < entries.length; j += 1) {
                if (entries[j] && entries[j].deviceId) list.push(entries[j]);
              }
            }
          }
          options.onRemotePresences(list);
        } catch {
          /* ignore presence parse errors */
        }
      });

      options.onStatusChange?.("connecting");
      ch.subscribe((status) => {
        if (closed) return;
        subscribed = status === "SUBSCRIBED";
        options.onStatusChange?.(subscribed ? "connected" : "disconnected");
      });

      return true;
    } catch {
      return false;
    }
  };

  const broadcast = (snapshot: LocalPlaybackSnapshot) => {
    if (closed || !subscribed || !channel) return;
    const nowMs = Date.now();
    if (
      !shouldBroadcastHandoff({
        prev: lastBroadcast,
        next: snapshot,
        nowMs,
      })
    ) {
      return;
    }
    lastBroadcast = {
      animeId: snapshot.animeId,
      episodeNumber: snapshot.episodeNumber,
      sentAt: nowMs,
    };
    const payload: DevicePlaybackPresence = {
      deviceId,
      deviceName,
      animeId: snapshot.animeId,
      animeTitle: snapshot.animeTitle,
      episodeNumber: snapshot.episodeNumber,
      currentTime: Math.max(0, Math.floor(snapshot.currentTime)),
      updatedAt: nowMs,
    };
    try {
      void Promise.resolve(channel.track(payload)).catch(() => undefined);
    } catch {
      /* never throw */
    }
  };

  const sendRemoteCommand = (
    cmd: Omit<CompanionRemoteCommand, "id" | "senderDeviceId" | "senderName" | "sentAt">
  ): CompanionRemoteCommand | null => {
    if (closed) return null;
    const full: CompanionRemoteCommand = {
      ...cmd,
      id: `rc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      senderDeviceId: deviceId,
      senderName: deviceName,
      sentAt: Date.now(),
    };
    if (subscribed && channel) {
      try {
        void Promise.resolve(
          channel.send({
            type: "broadcast",
            event: "remote-cmd",
            payload: full,
          })
        ).catch(() => undefined);
      } catch {
        /* never throw */
      }
    }
    return full;
  };

  const stop = () => {
    if (closed) return;
    closed = true;
    subscribed = false;
    options.onStatusChange?.("disconnected");
    const ch = channel;
    channel = null;
    if (ch) {
      try {
        void Promise.resolve(ch.unsubscribe()).catch(() => undefined);
      } catch {
        /* ignore cleanup */
      }
    }
  };

  return { start, broadcast, sendRemoteCommand, stop };
}
