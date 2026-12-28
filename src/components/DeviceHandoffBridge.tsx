// ─────────────────────────────────────────────────────────────
//  1-Tap Cross-Device Handoff Bridge (Lazy-Loaded)
//
//  Mounted inside DeferredBootstraps. When signed in and Supabase
//  is configured, broadcasts local playback and listens for newer
//  sessions on other devices to show a non-intrusive Liquid Glass
//  toast: "Continue Ep X at MM:SS from <Device>?"
// ─────────────────────────────────────────────────────────────

import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { BsPhoneFlip, BsX } from "react-icons/bs";
import useAuthStore from "@/hooks/useAuthStore";
import { isSupabaseConfigured } from "@/lib/supabaseClient";
import {
  buildHandoffRoute,
  dispatchIncomingRemoteCommand,
  formatHandoffPrompt,
  handoffDismissKey,
  pickHandoffCandidate,
  publishRemoteChannelStatus,
  publishRemoteDevices,
  subscribeLocalPlaybackForHandoff,
  subscribeOutgoingRemoteCommand,
  type DeviceHandoffController,
  type DevicePlaybackPresence,
  type LocalPlaybackSnapshot,
} from "@/lib/deviceHandoff";

export default function DeviceHandoffBridge() {
  const user = useAuthStore((s) => s.user);
  const navigate = useNavigate();
  const [candidate, setCandidate] = useState<DevicePlaybackPresence | null>(null);
  const dismissedRef = useRef<Set<string>>(new Set());
  const localPlaybackRef = useRef<LocalPlaybackSnapshot | null>(null);
  const controllerRef = useRef<DeviceHandoffController | null>(null);

  useEffect(() => {
    if (!user?.id || !isSupabaseConfigured) {
      setCandidate(null);
      publishRemoteChannelStatus("disconnected");
      publishRemoteDevices([]);
      return;
    }

    let alive = true;
    let unsubLocal: (() => void) | null = null;
    let unsubOutgoing: (() => void) | null = null;

    void import("@/lib/deviceHandoff")
      .then((mod) => {
        if (!alive) return;
        const selfDeviceId = mod.getOrCreateDeviceId();
        const ctrl = mod.createDeviceHandoffController({
          userId: user.id,
          deviceId: selfDeviceId,
          onRemotePresences: (presences) => {
            if (!alive) return;
            publishRemoteDevices(presences);
            const next = pickHandoffCandidate({
              presences,
              selfDeviceId,
              nowMs: Date.now(),
              localPlayback: localPlaybackRef.current,
              dismissedKeys: dismissedRef.current,
            });
            setCandidate(next);
          },
          onRemoteCommand: (cmd) => {
            if (!alive) return;
            if (cmd.type === "open-episode" && cmd.animeId) {
              const epNum = Math.max(1, Math.floor(cmd.episodeNumber ?? 1));
              navigate(`/watch/${encodeURIComponent(cmd.animeId)}/${epNum}`);
              return;
            }
            dispatchIncomingRemoteCommand(cmd);
          },
          onStatusChange: (status) => {
            if (!alive) return;
            publishRemoteChannelStatus(status);
          },
        });
        controllerRef.current = ctrl;
        void ctrl.start();

        unsubLocal = subscribeLocalPlaybackForHandoff((snapshot) => {
          localPlaybackRef.current = snapshot;
          ctrl.broadcast(snapshot);
        });
        unsubOutgoing = subscribeOutgoingRemoteCommand((cmd) => {
          ctrl.sendRemoteCommand(cmd);
        });
      })
      .catch(() => {
        /* never surface errors when offline or module fails */
      });

    return () => {
      alive = false;
      unsubLocal?.();
      unsubOutgoing?.();
      controllerRef.current?.stop();
      controllerRef.current = null;
      publishRemoteChannelStatus("disconnected");
      publishRemoteDevices([]);
    };
  }, [user?.id, navigate]);

  if (!candidate) return null;

  const promptText = formatHandoffPrompt(candidate);

  const handleDismiss = () => {
    dismissedRef.current.add(handoffDismissKey(candidate));
    setCandidate(null);
  };

  const handleJump = () => {
    dismissedRef.current.add(handoffDismissKey(candidate));
    const route = buildHandoffRoute(candidate);
    setCandidate(null);
    navigate(route);
  };

  return (
    <aside
      data-testid="device-handoff-toast"
      aria-label="Cross-device playback handoff"
      className="fixed inset-x-3 bottom-[88px] z-50 mx-auto max-w-[440px] md:bottom-5 md:right-5 md:left-auto md:mx-0 md:w-[390px]"
    >
      <div className="glass-strong liquid-light flex items-center gap-3 rounded-[22px] p-3.5 shadow-2xl">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-[var(--accent)]/20 text-[var(--accent)]">
          <BsPhoneFlip size={17} />
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[12.5px] font-semibold text-[var(--ink)]">
            {promptText}
          </p>
          {candidate.animeTitle && (
            <p className="truncate text-[11px] text-[var(--ink-soft)]">
              {candidate.animeTitle}
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={handleJump}
          className="press glass liquid-primary shrink-0 rounded-full px-3.5 py-1.5 text-[12px] font-semibold text-[var(--ink)] transition hover:bg-white/20"
        >
          Jump
        </button>
        <button
          type="button"
          onClick={handleDismiss}
          aria-label="Dismiss device handoff"
          className="press flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--ink-soft)] transition hover:bg-white/10 hover:text-[var(--ink)]"
        >
          <BsX size={18} />
        </button>
      </div>
    </aside>
  );
}
