// ─────────────────────────────────────────────────────────────
//  Phone-as-TV Companion Remote Drawer (Strictly Lazy-Loaded)
//
//  Extends `deviceHandoff.ts` Realtime channel into a live
//  Companion Remote so a paired phone can control play/pause,
//  seek, Sub/Dub, skip intro/outro, next episode, or search &
//  push an episode to a paired TV or Desktop session in real time.
// ─────────────────────────────────────────────────────────────

import { memo, useEffect, useRef, useState } from "react";
import {
  BsFastForwardFill,
  BsPauseFill,
  BsPhoneFlip,
  BsPlayFill,
  BsRewindFill,
  BsSearch,
  BsSkipEndFill,
  BsSkipStartFill,
  BsTranslate,
  BsTv,
  BsX,
} from "react-icons/bs";
import { useOverlayFocusTrap } from "@/components/player/useOverlayFocusTrap";
import useAuthStore from "@/hooks/useAuthStore";
import { isSupabaseConfigured } from "@/lib/supabaseClient";
import {
  dispatchSendRemoteCommand,
  formatHandoffClock,
  getCachedRemoteDevices,
  getOrCreateDeviceId,
  getRemoteChannelStatus,
  resolveCompanionRemoteReadiness,
  subscribeRemoteChannelStatus,
  subscribeRemoteDevices,
  type CompanionRemoteCommandType,
  type DevicePlaybackPresence,
  type RemoteChannelStatus,
} from "@/lib/deviceHandoff";

export interface CompanionRemoteDrawerProps {
  open: boolean;
  onClose: () => void;
  currentAnimeId?: string;
  currentAnimeTitle?: string;
  currentEpisode?: number;
}

const CompanionRemoteDrawer = memo(function CompanionRemoteDrawer({
  open,
  onClose,
  currentAnimeId,
  currentAnimeTitle,
  currentEpisode = 1,
}: CompanionRemoteDrawerProps) {
  const dialogPanelRef = useRef<HTMLDivElement | null>(null);
  const user = useAuthStore((s) => s.user);
  const selfDeviceId = getOrCreateDeviceId();
  const [devices, setDevices] = useState<DevicePlaybackPresence[]>(() =>
    getCachedRemoteDevices().filter((d) => d.deviceId !== selfDeviceId)
  );
  const [channelStatus, setChannelStatus] = useState<RemoteChannelStatus>(() =>
    getRemoteChannelStatus()
  );
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>("*");
  const [feedback, setFeedback] = useState<{ text: string; tone: "success" | "warn" } | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<
    Array<{ id: string; name: string; episodes?: number | null }>
  >([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    if (!open) return;
    const sync = (list: DevicePlaybackPresence[]) => {
      const remotes = list.filter((d) => d.deviceId !== selfDeviceId);
      setDevices(remotes);
      if (remotes.length > 0 && selectedDeviceId === "*") {
        setSelectedDeviceId(remotes[0].deviceId);
      }
    };
    sync(getCachedRemoteDevices());
    setChannelStatus(getRemoteChannelStatus());
    const unsubDevices = subscribeRemoteDevices(sync);
    const unsubStatus = subscribeRemoteChannelStatus(setChannelStatus);
    return () => {
      unsubDevices();
      unsubStatus();
    };
  }, [open, selfDeviceId, selectedDeviceId]);

  useOverlayFocusTrap({ open, containerRef: dialogPanelRef });

  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  const readiness = resolveCompanionRemoteReadiness({
    supabaseConfigured: isSupabaseConfigured,
    signedIn: Boolean(user?.id),
    channelStatus,
    remoteDevicesCount: devices.length,
  });

  const sendCmd = (
    type: CompanionRemoteCommandType,
    label: string,
    extra?: { value?: number; animeId?: string; episodeNumber?: number }
  ) => {
    if (!readiness.canSend) {
      setFeedback({ text: readiness.headline, tone: "warn" });
      window.setTimeout(() => setFeedback(null), 2200);
      return;
    }
    dispatchSendRemoteCommand({
      type,
      targetDeviceId: selectedDeviceId || "*",
      ...extra,
    });
    setFeedback({ text: `Sent: ${label}`, tone: "success" });
    window.setTimeout(() => setFeedback(null), 1600);
  };

  const handleQuickSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = searchQuery.trim();
    if (!q) return;
    setSearching(true);
    try {
      const mod = await import("@/server/allanime");
      const page = await mod.searchShows({ query: q, page: 1, limit: 5 });
      setSearchResults(
        page.shows.slice(0, 5).map((item) => ({
          id: item._id,
          name: item.name,
          episodes: item.episodeCount ?? null,
        }))
      );
    } catch {
      setSearchResults([]);
    } finally {
      setSearching(false);
    }
  };

  const activeTarget = devices.find((d) => d.deviceId === selectedDeviceId) ?? devices[0] ?? null;

  return (
    <div
      ref={dialogPanelRef}
      tabIndex={-1}
      data-player-overlay="true"
      data-testid="companion-remote-drawer"
      role="dialog"
      aria-label="Phone-as-TV Companion Remote"
      onClick={(e) => e.stopPropagation()}
      style={{ maxHeight: "calc(100% - 136px)", overflowY: "auto" }}
      className="glass-strong liquid-popover liquid-player-menu absolute bottom-16 right-3 z-50 flex w-[320px] max-w-[calc(100vw-24px)] flex-col p-3.5 shadow-[0_20px_50px_rgba(0,0,0,0.72)] outline-none sm:bottom-18 sm:right-4"
    >
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <BsPhoneFlip size={14} className="text-[var(--accent)]" />
          <p className="text-[12.5px] font-bold text-white">Companion TV Remote</p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close Companion TV Remote"
          className="-mr-1.5 -my-1.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-white/65 hover:bg-white/12 hover:text-white"
        >
          <BsX size={18} />
        </button>
      </div>

      {/* Paired Device Selector */}
      <div className="mb-3 rounded-xl bg-white/[0.06] p-2.5">
        <div className="mb-1 flex items-center justify-between text-[10.5px] uppercase tracking-[0.1em] text-white/55">
          <span className="flex items-center gap-1">
            <BsTv size={11} />
            Paired Screen
          </span>
          <span>
            {readiness.canSend ? `${devices.length} online` : readiness.status}
          </span>
        </div>
        {!readiness.canSend ? (
          <div
            data-testid="remote-connection-status"
            role="status"
            className="mt-1 rounded-lg border border-amber-400/25 bg-amber-500/10 px-2.5 py-2 text-[11px] leading-snug text-amber-100"
          >
            <p className="font-semibold text-amber-200">{readiness.headline}</p>
            <p className="mt-0.5 text-amber-100/80">{readiness.detail}</p>
          </div>
        ) : (
          <select
            aria-label="Select paired device"
            value={selectedDeviceId}
            onChange={(e) => setSelectedDeviceId(e.target.value)}
            className="mt-1 min-h-[34px] w-full rounded-lg border border-white/15 bg-black/45 px-2 text-[12px] text-white focus:border-[var(--accent)] focus:outline-none"
          >
            <option value="*">All Paired Screens ({devices.length})</option>
            {devices.map((dev) => (
              <option key={dev.deviceId} value={dev.deviceId}>
                {dev.deviceName} · Ep {dev.episodeNumber} ({formatHandoffClock(dev.currentTime)})
              </option>
            ))}
          </select>
        )}
        {readiness.canSend && activeTarget && (
          <p className="mt-1.5 truncate text-[11px] text-[var(--accent)]">
            Now playing: {activeTarget.animeTitle} · Ep {activeTarget.episodeNumber}
          </p>
        )}
      </div>

      {/* Primary Transport Controls */}
      <div className="mb-2.5 grid grid-cols-4 gap-1.5">
        <button
          type="button"
          data-testid="remote-seek-back"
          disabled={!readiness.canSend}
          onClick={() => sendCmd("seek-delta", "−10s", { value: -10 })}
          className="press flex min-h-[42px] flex-col items-center justify-center rounded-xl bg-white/[0.08] text-[10.5px] font-semibold text-white hover:bg-white/16 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <BsRewindFill size={14} />
          −10s
        </button>
        <button
          type="button"
          data-testid="remote-play"
          disabled={!readiness.canSend}
          onClick={() => sendCmd("play", "Play")}
          className="press flex min-h-[42px] flex-col items-center justify-center rounded-xl bg-[var(--accent)]/25 text-[10.5px] font-semibold text-[var(--accent)] ring-1 ring-[var(--accent)]/40 hover:bg-[var(--accent)]/35 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <BsPlayFill size={16} />
          Play
        </button>
        <button
          type="button"
          data-testid="remote-pause"
          disabled={!readiness.canSend}
          onClick={() => sendCmd("pause", "Pause")}
          className="press flex min-h-[42px] flex-col items-center justify-center rounded-xl bg-white/[0.1] text-[10.5px] font-semibold text-white hover:bg-white/18 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <BsPauseFill size={16} />
          Pause
        </button>
        <button
          type="button"
          data-testid="remote-seek-fwd"
          disabled={!readiness.canSend}
          onClick={() => sendCmd("seek-delta", "+10s", { value: 10 })}
          className="press flex min-h-[42px] flex-col items-center justify-center rounded-xl bg-white/[0.08] text-[10.5px] font-semibold text-white hover:bg-white/16 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <BsFastForwardFill size={14} />
          +10s
        </button>
      </div>

      {/* Episode, Skip & Sub/Dub Controls */}
      <div className="mb-3 grid grid-cols-2 gap-1.5">
        <button
          type="button"
          data-testid="remote-skip-intro"
          disabled={!readiness.canSend}
          onClick={() => sendCmd("skip-intro", "Skip Intro")}
          className="press min-h-[36px] rounded-xl bg-white/[0.08] px-2.5 text-[11.5px] font-semibold text-white hover:bg-white/16 disabled:cursor-not-allowed disabled:opacity-40"
        >
          Skip Intro
        </button>
        <button
          type="button"
          data-testid="remote-skip-outro"
          disabled={!readiness.canSend}
          onClick={() => sendCmd("skip-outro", "Skip Outro")}
          className="press min-h-[36px] rounded-xl bg-white/[0.08] px-2.5 text-[11.5px] font-semibold text-white hover:bg-white/16 disabled:cursor-not-allowed disabled:opacity-40"
        >
          Skip Outro
        </button>
        <button
          type="button"
          data-testid="remote-toggle-lang"
          disabled={!readiness.canSend}
          onClick={() => sendCmd("toggle-lang", "Toggle Sub / Dub")}
          className="press flex min-h-[36px] items-center justify-center gap-1.5 rounded-xl bg-white/[0.08] px-2.5 text-[11.5px] font-semibold text-white hover:bg-white/16 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <BsTranslate size={12} />
          Sub / Dub
        </button>
        <div className="grid grid-cols-2 gap-1">
          <button
            type="button"
            data-testid="remote-prev-ep"
            disabled={!readiness.canSend}
            onClick={() => sendCmd("prev-episode", "Prev Ep")}
            aria-label="Previous episode on paired screen"
            className="press flex min-h-[36px] items-center justify-center rounded-xl bg-white/[0.08] text-white hover:bg-white/16 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <BsSkipStartFill size={14} />
          </button>
          <button
            type="button"
            data-testid="remote-next-ep"
            disabled={!readiness.canSend}
            onClick={() => sendCmd("next-episode", "Next Ep")}
            aria-label="Next episode on paired screen"
            className="press flex min-h-[36px] items-center justify-center rounded-xl bg-white/[0.08] text-white hover:bg-white/16 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <BsSkipEndFill size={14} />
          </button>
        </div>
      </div>

      {/* Send Current Episode or Search & Launch on TV */}
      {currentAnimeId && (
        <button
          type="button"
          disabled={!readiness.canSend}
          onClick={() =>
            sendCmd("open-episode", `Send ${currentAnimeTitle || "Episode"} Ep ${currentEpisode}`, {
              animeId: currentAnimeId,
              episodeNumber: currentEpisode,
            })
          }
          className="press mb-2.5 flex min-h-[34px] w-full items-center justify-center rounded-xl bg-white/[0.09] px-3 text-[11.5px] font-semibold text-white hover:bg-white/16 disabled:cursor-not-allowed disabled:opacity-40"
        >
          Push Current Ep ({currentEpisode}) to Screen
        </button>
      )}

      <form onSubmit={(e) => void handleQuickSearch(e)} className="flex items-center gap-1.5">
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="Search anime to play on TV…"
          aria-label="Search anime for paired screen"
          className="min-h-[36px] min-w-0 flex-1 rounded-xl border border-white/15 bg-black/40 px-2.5 text-[11.5px] text-white placeholder:text-white/40 focus:border-[var(--accent)] focus:outline-none"
        />
        <button
          type="submit"
          disabled={searching || !searchQuery.trim()}
          aria-label="Search anime"
          className="press flex h-[36px] w-9 shrink-0 items-center justify-center rounded-xl bg-white/12 text-white hover:bg-white/20 disabled:opacity-40"
        >
          <BsSearch size={12} />
        </button>
      </form>

      {searchResults.length > 0 && (
        <div className="mt-2 max-h-32 space-y-1 overflow-y-auto">
          {searchResults.map((item) => (
            <button
              key={item.id}
              type="button"
              disabled={!readiness.canSend}
              onClick={() =>
                sendCmd("open-episode", `Launch ${item.name}`, {
                  animeId: item.id,
                  episodeNumber: 1,
                })
              }
              className="flex w-full items-center justify-between gap-2 rounded-lg bg-white/[0.06] px-2.5 py-1.5 text-left text-[11.5px] text-white hover:bg-white/14 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <span className="truncate font-semibold">{item.name}</span>
              <span className="shrink-0 text-[10px] text-[var(--accent)]">Play on TV</span>
            </button>
          ))}
        </div>
      )}

      {feedback && (
        <p
          data-testid="remote-feedback"
          className={`mt-2 text-center text-[11px] font-semibold ${
            feedback.tone === "success" ? "text-[var(--success)]" : "text-amber-200"
          }`}
        >
          {feedback.text}
        </p>
      )}
    </div>
  );
});

export default CompanionRemoteDrawer;
