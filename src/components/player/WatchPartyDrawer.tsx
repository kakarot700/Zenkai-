// ─────────────────────────────────────────────────────────────
//  Liquid Watch Party — Anime Club Mode Drawer (Strictly Lazy-Loaded)
//
//  Supports:
//  - Host-Only vs. Democratic playback control toggle
//  - Shared Up-Next Queue with auto-advance on episode end
//  - Ephemeral Room Chat with unread count badge
//  - 1-Tap "What Next?" Room Poll creator & live voter
// ─────────────────────────────────────────────────────────────

import { memo, useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  BsCheck2,
  BsClipboard,
  BsListOl,
  BsLockFill,
  BsPeopleFill,
  BsPlusLg,
  BsSendFill,
  BsTrash,
  BsUnlockFill,
  BsX,
} from "react-icons/bs";
import {
  resolveMenuPortalTarget,
  resolveMenuPresentationMode,
} from "@/components/player/PlayerMenus";
import { useOverlayFocusTrap } from "@/components/player/useOverlayFocusTrap";
import { subscribeMediaQuery } from "@/lib/browserCompat";
import {
  WATCH_PARTY_REACTIONS,
  normalizeRoomCode,
  tallyPollVotes,
  type WatchPartyChatMessage,
  type WatchPartyControlMode,
  type WatchPartyParticipant,
  type WatchPartyPoll,
  type WatchPartyQueueItem,
  type WatchPartyRole,
  type WatchPartyStatus,
} from "@/lib/watchParty";

type ClubTab = "room" | "queue" | "chat" | "poll";

export interface WatchPartyDrawerProps {
  open: boolean;
  onClose: () => void;
  isFullscreen?: boolean;
  playerContainerRef?: RefObject<HTMLElement | null>;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  status: WatchPartyStatus;
  statusReason: string | null;
  roomCode: string | null;
  role: WatchPartyRole;
  clientId?: string;
  participants: readonly WatchPartyParticipant[];
  onCreateRoom: () => void;
  onJoinRoom: (code: string) => void;
  onLeaveRoom: () => void;
  onSendReaction: (emoji: string) => void;
  onCopyInviteLink: () => void;
  // Anime Club Mode
  controlMode?: WatchPartyControlMode;
  onChangeControlMode?: (mode: WatchPartyControlMode) => void;
  queue?: readonly WatchPartyQueueItem[];
  onAddQueueItem?: (item: { animeId: string; animeTitle: string; episodeNumber: number }) => void;
  onRemoveQueueItem?: (itemId: string) => void;
  onPlayNextFromQueue?: () => void;
  currentAnimeId?: string;
  currentAnimeTitle?: string;
  nextEpisodeNumber?: number | null;
  chatMessages?: readonly WatchPartyChatMessage[];
  unreadChatCount?: number;
  onMarkChatRead?: () => void;
  onSendChat?: (text: string) => void;
  activePoll?: WatchPartyPoll | null;
  onCreatePoll?: (question: string, options: string[]) => void;
  onVotePoll?: (optionId: string) => void;
  onClearPoll?: () => void;
}

const WatchPartyDrawer = memo(function WatchPartyDrawer({
  open,
  onClose,
  isFullscreen = false,
  playerContainerRef,
  fallbackFocusRef,
  status,
  statusReason,
  roomCode,
  role,
  clientId = "local",
  participants,
  onCreateRoom,
  onJoinRoom,
  onLeaveRoom,
  onSendReaction,
  onCopyInviteLink,
  controlMode = "host-only",
  onChangeControlMode,
  queue = [],
  onAddQueueItem,
  onRemoveQueueItem,
  onPlayNextFromQueue,
  currentAnimeId = "",
  currentAnimeTitle = "",
  nextEpisodeNumber = null,
  chatMessages = [],
  unreadChatCount = 0,
  onMarkChatRead,
  onSendChat,
  activePoll = null,
  onCreatePoll,
  onVotePoll,
  onClearPoll,
}: WatchPartyDrawerProps) {
  const [joinInput, setJoinInput] = useState("");
  const [copied, setCopied] = useState(false);
  const [viewport, setViewport] = useState<{ w: number; h: number; coarse: boolean }>(() => {
    if (typeof window === "undefined") return { w: 1280, h: 720, coarse: false };
    return {
      w: window.innerWidth,
      h: window.innerHeight,
      coarse: typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches,
    };
  });
  const [playerHeight, setPlayerHeight] = useState<number | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const sync = () => {
      setViewport({
        w: window.innerWidth,
        h: window.innerHeight,
        coarse: typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches,
      });
      const el = playerContainerRef?.current;
      if (el) {
        setPlayerHeight(Math.round(el.getBoundingClientRect().height));
      }
    };
    sync();
    window.addEventListener("resize", sync);
    const mq = typeof window.matchMedia === "function" ? window.matchMedia("(pointer: coarse)") : null;
    const offMq = subscribeMediaQuery(mq, sync);
    return () => {
      window.removeEventListener("resize", sync);
      offMq();
    };
  }, [open, isFullscreen, playerContainerRef]);

  useOverlayFocusTrap({
    open,
    containerRef: dialogRef,
    fallbackFocusRef: fallbackFocusRef ?? playerContainerRef,
  });
  const [tab, setTab] = useState<ClubTab>("room");
  const [chatInput, setChatInput] = useState("");
  const [customEpTitle, setCustomEpTitle] = useState("");
  const [customEpNumber, setCustomEpNumber] = useState("");
  const [pollQuestion, setPollQuestion] = useState("What should we watch next?");
  const [pollOptionA, setPollOptionA] = useState(
    nextEpisodeNumber ? `Next Episode (Ep ${nextEpisodeNumber})` : "Next Episode"
  );
  const [pollOptionB, setPollOptionB] = useState("5 min break then continue");
  const [pollOptionC, setPollOptionC] = useState("");

  if (!open) return null;

  const isInRoom = Boolean(roomCode);
  const isRotatedLandscape = Boolean(
    playerContainerRef?.current &&
      typeof playerContainerRef.current.closest === "function" &&
      playerContainerRef.current.closest(".watch-player--landscape")
  );
  const presentation = resolveMenuPresentationMode({
    width: viewport.w,
    height: viewport.h,
    isCoarsePointer: viewport.coarse,
    isRotatedLandscape,
  });
  const portalTarget = resolveMenuPortalTarget(
    typeof document !== "undefined" ? document : null,
    playerContainerRef?.current ?? null
  );
  const portalInsideContainer =
    portalTarget !== null && typeof document !== "undefined" && portalTarget !== document.body;
  const overlayPos = portalInsideContainer ? "absolute inset-0" : "fixed inset-0";

  const handleCopy = () => {
    onCopyInviteLink();
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  const handleJoinSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = normalizeRoomCode(joinInput);
    if (clean.length >= 4) {
      onJoinRoom(clean);
      setJoinInput("");
    }
  };

  const handleSelectTab = (next: ClubTab) => {
    setTab(next);
    if (next === "chat") {
      onMarkChatRead?.();
    }
  };

  const handleSendChatSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = chatInput.trim();
    if (!trimmed) return;
    onSendChat?.(trimmed);
    setChatInput("");
  };

  const handleAddCustomQueue = (e: React.FormEvent) => {
    e.preventDefault();
    const parsedEp = Math.max(1, Math.floor(Number(customEpNumber) || (nextEpisodeNumber ?? 1)));
    const label = customEpTitle.trim() || currentAnimeTitle || "Queued Anime";
    onAddQueueItem?.({
      animeId: currentAnimeId || label.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      animeTitle: label,
      episodeNumber: parsedEp,
    });
    setCustomEpTitle("");
    setCustomEpNumber("");
  };

  const handleCreatePollSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const options = [pollOptionA, pollOptionB, pollOptionC]
      .map((item) => item.trim())
      .filter(Boolean);
    if (options.length < 2) return;
    onCreatePoll?.(pollQuestion.trim() || "What next?", options);
  };

  const pollTally = activePoll ? tallyPollVotes(activePoll) : null;
  const myVote = activePoll ? activePoll.votes[clientId] ?? null : null;

  const body = !isInRoom ? (
        <div className="space-y-3">
          <p className="text-[11.5px] leading-relaxed text-white/70">
            Sync playback, shared Up-Next queue, ephemeral chat, and 1-tap polls with friends — zero servers required.
          </p>
          <button
            type="button"
            data-testid="watch-party-create-btn"
            onClick={onCreateRoom}
            className="press flex min-h-[40px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--accent)]/25 px-3 py-2 text-[12.5px] font-semibold text-[var(--accent)] ring-1 ring-[var(--accent)]/45 transition hover:bg-[var(--accent)]/35"
          >
            Create Watch Party
          </button>

          <form onSubmit={handleJoinSubmit} className="flex items-center gap-1.5">
            <input
              type="text"
              value={joinInput}
              onChange={(e) => setJoinInput(normalizeRoomCode(e.target.value))}
              placeholder="Room code (e.g. ZK49AF)"
              aria-label="Watch party room code"
              maxLength={12}
              className="min-h-[38px] flex-1 rounded-xl border border-white/15 bg-black/40 px-2.5 font-mono text-[12px] uppercase tracking-wider text-white placeholder:text-white/40 focus:border-[var(--accent)] focus:outline-none"
            />
            <button
              type="submit"
              disabled={normalizeRoomCode(joinInput).length < 4}
              className="press min-h-[38px] rounded-xl bg-white/12 px-3 text-[12px] font-semibold text-white transition hover:bg-white/20 disabled:opacity-40"
            >
              Join
            </button>
          </form>
        </div>
      ) : (
        <div className="space-y-2.5">
          {/* Room Header */}
          <div className="flex items-center justify-between gap-2 rounded-xl bg-white/[0.07] px-3 py-2">
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-white/50">
                Room · {role === "host" ? "Host" : "Guest"}
              </p>
              <p data-testid="watch-party-room-code" className="font-mono text-[15px] font-bold tracking-[0.14em] text-[var(--accent)]">
                {roomCode}
              </p>
            </div>
            <button
              type="button"
              onClick={handleCopy}
              aria-label="Copy invite link"
              className="press flex min-h-[34px] items-center gap-1.5 rounded-lg bg-white/10 px-2.5 text-[11px] font-semibold text-white hover:bg-white/20"
            >
              {copied ? <BsCheck2 size={13} className="text-[var(--success)]" /> : <BsClipboard size={12} />}
              {copied ? "Copied" : "Invite"}
            </button>
          </div>

          {/* Anime Club Tabs */}
          <div
            role="tablist"
            aria-label="Anime Club tabs"
            className="grid grid-cols-4 gap-1 rounded-xl bg-white/[0.06] p-1"
          >
            {(
              [
                { id: "room", label: "Room" },
                { id: "queue", label: `Queue${queue.length ? ` (${queue.length})` : ""}` },
                { id: "chat", label: "Chat" },
                { id: "poll", label: "Poll" },
              ] as const
            ).map((item) => {
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-testid={`watch-party-tab-${item.id}`}
                  onClick={() => handleSelectTab(item.id)}
                  className={`press relative flex min-h-[30px] items-center justify-center gap-1 rounded-lg px-1.5 text-[11px] font-semibold transition ${
                    active
                      ? "bg-[var(--accent)]/25 text-[var(--accent)] ring-1 ring-[var(--accent)]/40"
                      : "text-white/70 hover:bg-white/10 hover:text-white"
                  }`}
                >
                  <span className="truncate">{item.label}</span>
                  {item.id === "chat" && unreadChatCount > 0 && !active && (
                    <span data-testid="watch-party-chat-unread" className="wave-c-unread-badge">
                      {unreadChatCount > 9 ? "9+" : unreadChatCount}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {/* TAB 1: ROOM + CONTROL MODE + PARTICIPANTS + REACTIONS */}
          {tab === "room" && (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-white/60">Status</span>
                <span
                  data-testid="watch-party-status"
                  className={`font-semibold ${
                    status === "connected"
                      ? "text-[var(--success)]"
                      : status === "connecting"
                        ? "text-amber-300"
                        : "text-white/75"
                  }`}
                >
                  {status === "connected"
                    ? "Live Synced"
                    : status === "connecting"
                      ? "Connecting…"
                      : status === "offline"
                        ? "Offline (Local Mode)"
                        : "Local Mode"}
                </span>
              </div>

              {/* Host-Only vs Democratic Playback Control */}
              <div className="rounded-xl bg-white/[0.06] p-2">
                <div className="mb-1.5 flex items-center justify-between text-[10.5px]">
                  <span className="font-semibold uppercase tracking-[0.1em] text-white/55">
                    Playback Control
                  </span>
                  <span data-testid="watch-party-control-mode" className="font-semibold text-[var(--accent)]">
                    {controlMode === "democratic" ? "Democratic" : "Host Only"}
                  </span>
                </div>
                {role === "host" && onChangeControlMode ? (
                  <div className="grid grid-cols-2 gap-1">
                    <button
                      type="button"
                      data-testid="watch-party-mode-host"
                      aria-pressed={controlMode === "host-only"}
                      onClick={() => onChangeControlMode("host-only")}
                      className={`press flex min-h-[32px] items-center justify-center gap-1 rounded-lg px-2 text-[11px] font-semibold transition ${
                        controlMode === "host-only"
                          ? "bg-[var(--accent)]/25 text-[var(--accent)] ring-1 ring-[var(--accent)]/40"
                          : "bg-white/[0.06] text-white/75 hover:bg-white/12"
                      }`}
                    >
                      <BsLockFill size={10} />
                      Host Only
                    </button>
                    <button
                      type="button"
                      data-testid="watch-party-mode-democratic"
                      aria-pressed={controlMode === "democratic"}
                      onClick={() => onChangeControlMode("democratic")}
                      className={`press flex min-h-[32px] items-center justify-center gap-1 rounded-lg px-2 text-[11px] font-semibold transition ${
                        controlMode === "democratic"
                          ? "bg-emerald-500/25 text-emerald-200 ring-1 ring-emerald-400/40"
                          : "bg-white/[0.06] text-white/75 hover:bg-white/12"
                      }`}
                    >
                      <BsUnlockFill size={10} />
                      Democratic
                    </button>
                  </div>
                ) : (
                  <p className="text-[11px] text-white/65">
                    {controlMode === "democratic"
                      ? "Anyone in the room can play, pause, or seek."
                      : "Only the host can control playback timing."}
                  </p>
                )}
              </div>

              {statusReason && status !== "connected" && (
                <p className="rounded-xl bg-white/[0.06] px-2.5 py-2 text-[11px] leading-snug text-white/70">
                  {statusReason}
                </p>
              )}

              <div>
                <p className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-[0.12em] text-white/50">
                  Participants ({participants.length})
                </p>
                <div className="max-h-24 space-y-1 overflow-y-auto pr-0.5">
                  {participants.map((p) => (
                    <div
                      key={p.id}
                      className="flex items-center justify-between rounded-lg bg-white/[0.05] px-2.5 py-1.5 text-[11.5px] text-white/90"
                    >
                      <span className="truncate">{p.name}</span>
                      <span className="text-[10px] uppercase tracking-wider text-white/50">{p.role}</span>
                    </div>
                  ))}
                </div>
              </div>

              <div>
                <p className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-[0.12em] text-white/50">
                  Live Reactions
                </p>
                <div className="grid grid-cols-6 gap-1">
                  {WATCH_PARTY_REACTIONS.map((emoji) => (
                    <button
                      key={emoji}
                      type="button"
                      aria-label={`Send ${emoji} reaction`}
                      onClick={() => onSendReaction(emoji)}
                      className="press flex h-9 items-center justify-center rounded-xl bg-white/[0.08] text-[16px] transition hover:bg-white/18"
                    >
                      {emoji}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* TAB 2: SHARED UP-NEXT QUEUE */}
          {tab === "queue" && (
            <div className="space-y-2.5" data-testid="watch-party-queue-panel">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.1em] text-white/55">
                  <BsListOl size={12} />
                  Shared Up-Next ({queue.length})
                </span>
                {nextEpisodeNumber && onAddQueueItem && (
                  <button
                    type="button"
                    data-testid="watch-party-queue-add-next"
                    onClick={() =>
                      onAddQueueItem({
                        animeId: currentAnimeId || "current",
                        animeTitle: currentAnimeTitle || "Current Anime",
                        episodeNumber: nextEpisodeNumber,
                      })
                    }
                    className="press inline-flex items-center gap-1 rounded-lg bg-[var(--accent)]/20 px-2 py-1 text-[10.5px] font-semibold text-[var(--accent)] hover:bg-[var(--accent)]/30"
                  >
                    <BsPlusLg size={9} />
                    Ep {nextEpisodeNumber}
                  </button>
                )}
              </div>

              {queue.length === 0 ? (
                <p className="rounded-xl bg-white/[0.05] px-2.5 py-3 text-center text-[11.5px] text-white/60">
                  Queue is empty. Add episodes below to auto-advance the room when this episode ends.
                </p>
              ) : (
                <div className="max-h-36 space-y-1 overflow-y-auto pr-0.5">
                  {queue.map((item, idx) => (
                    <div
                      key={item.id}
                      className="flex items-center justify-between gap-2 rounded-lg bg-white/[0.06] px-2.5 py-1.5 text-[11.5px]"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-semibold text-white">
                          {idx + 1}. {item.animeTitle} · Ep {item.episodeNumber}
                        </p>
                        <p className="truncate text-[10px] text-white/50">Added by {item.addedBy}</p>
                      </div>
                      {onRemoveQueueItem && (
                        <button
                          type="button"
                          onClick={() => onRemoveQueueItem(item.id)}
                          aria-label={`Remove ${item.animeTitle} Episode ${item.episodeNumber}`}
                          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-white/55 hover:bg-white/12 hover:text-red-300"
                        >
                          <BsTrash size={11} />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {queue.length > 0 && onPlayNextFromQueue && (role === "host" || controlMode === "democratic") && (
                <button
                  type="button"
                  data-testid="watch-party-play-next-btn"
                  onClick={onPlayNextFromQueue}
                  className="press flex min-h-[34px] w-full items-center justify-center rounded-xl bg-[var(--accent)]/22 text-[11.5px] font-semibold text-[var(--accent)] ring-1 ring-[var(--accent)]/40 hover:bg-[var(--accent)]/30"
                >
                  Advance Room to Next Queued Ep
                </button>
              )}

              {onAddQueueItem && (
                <form onSubmit={handleAddCustomQueue} className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={customEpTitle}
                    onChange={(e) => setCustomEpTitle(e.target.value)}
                    placeholder={currentAnimeTitle || "Anime title"}
                    aria-label="Queue anime title"
                    className="min-h-[34px] min-w-0 flex-1 rounded-lg border border-white/15 bg-black/35 px-2 text-[11.5px] text-white placeholder:text-white/40 focus:border-[var(--accent)] focus:outline-none"
                  />
                  <input
                    type="number"
                    min={1}
                    max={9999}
                    value={customEpNumber}
                    onChange={(e) => setCustomEpNumber(e.target.value)}
                    placeholder={`Ep ${nextEpisodeNumber ?? 1}`}
                    aria-label="Queue episode number"
                    className="min-h-[34px] w-16 rounded-lg border border-white/15 bg-black/35 px-2 text-[11.5px] text-white placeholder:text-white/40 focus:border-[var(--accent)] focus:outline-none"
                  />
                  <button
                    type="submit"
                    aria-label="Add episode to queue"
                    className="press flex h-[34px] w-9 shrink-0 items-center justify-center rounded-lg bg-white/14 text-white hover:bg-white/22"
                  >
                    <BsPlusLg size={12} />
                  </button>
                </form>
              )}
            </div>
          )}

          {/* TAB 3: EPHEMERAL ROOM CHAT */}
          {tab === "chat" && (
            <div className="space-y-2" data-testid="watch-party-chat-panel">
              <div className="max-h-44 min-h-[110px] space-y-1.5 overflow-y-auto rounded-xl bg-black/30 p-2">
                {chatMessages.length === 0 ? (
                  <p className="py-6 text-center text-[11px] text-white/45">
                    Ephemeral room chat — messages vanish when the room closes.
                  </p>
                ) : (
                  chatMessages.map((msg) => (
                    <div key={msg.id} className="rounded-lg bg-white/[0.06] px-2 py-1.5 text-[11.5px]">
                      <span className="font-semibold text-[var(--accent)]">{msg.senderName}: </span>
                      <span className="break-words text-white/90">{msg.text}</span>
                    </div>
                  ))
                )}
              </div>
              <form onSubmit={handleSendChatSubmit} className="flex items-center gap-1.5">
                <input
                  type="text"
                  data-testid="watch-party-chat-input"
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  placeholder="Say something…"
                  maxLength={220}
                  aria-label="Watch party chat message"
                  className="min-h-[36px] flex-1 rounded-xl border border-white/15 bg-black/40 px-2.5 text-[12px] text-white placeholder:text-white/40 focus:border-[var(--accent)] focus:outline-none"
                />
                <button
                  type="submit"
                  data-testid="watch-party-chat-send"
                  disabled={!chatInput.trim()}
                  aria-label="Send chat message"
                  className="press flex h-[36px] w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--accent)]/25 text-[var(--accent)] hover:bg-[var(--accent)]/35 disabled:opacity-40"
                >
                  <BsSendFill size={12} />
                </button>
              </form>
            </div>
          )}

          {/* TAB 4: 1-TAP "WHAT NEXT?" ROOM POLL */}
          {tab === "poll" && (
            <div className="space-y-2.5" data-testid="watch-party-poll-panel">
              {activePoll && pollTally ? (
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-[12px] font-bold text-white">{activePoll.question}</p>
                      <p className="text-[10px] text-white/50">
                        Started by {activePoll.createdBy} · {pollTally.totalVotes} vote
                        {pollTally.totalVotes === 1 ? "" : "s"}
                      </p>
                    </div>
                    {onClearPoll && (role === "host" || controlMode === "democratic") && (
                      <button
                        type="button"
                        onClick={onClearPoll}
                        className="rounded-lg bg-white/10 px-2 py-1 text-[10px] font-semibold text-white/75 hover:bg-white/20"
                      >
                        New Poll
                      </button>
                    )}
                  </div>
                  <div className="space-y-1.5">
                    {activePoll.options.map((opt) => {
                      const count = pollTally.counts[opt.id] ?? 0;
                      const pct =
                        pollTally.totalVotes > 0
                          ? Math.round((count / pollTally.totalVotes) * 100)
                          : 0;
                      const picked = myVote === opt.id;
                      const isLeader = pollTally.leaderOptionId === opt.id && count > 0;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          data-testid={`watch-party-poll-option-${opt.id}`}
                          aria-pressed={picked}
                          onClick={() => onVotePoll?.(opt.id)}
                          className={`press relative w-full overflow-hidden rounded-xl border px-2.5 py-2 text-left transition ${
                            picked
                              ? "border-[var(--accent)]/60 bg-[var(--accent)]/18"
                              : "border-white/12 bg-white/[0.06] hover:bg-white/12"
                          }`}
                        >
                          <div
                            className="pointer-events-none absolute top-0 bottom-0 left-0 bg-[var(--accent)]/20 transition-all"
                            style={{ width: `${pct}%` }}
                          />
                          <div className="relative flex items-center justify-between gap-2 text-[11.5px]">
                            <span className="truncate font-semibold text-white">
                              {opt.label}
                              {isLeader ? " ★" : ""}
                            </span>
                            <span className="tnum shrink-0 font-mono text-[10.5px] text-white/75">
                              {count} ({pct}%)
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <form onSubmit={handleCreatePollSubmit} className="space-y-2">
                  <p className="text-[11px] font-semibold text-white/75">
                    Start a 1-tap &ldquo;What Next?&rdquo; poll
                  </p>
                  <input
                    type="text"
                    value={pollQuestion}
                    onChange={(e) => setPollQuestion(e.target.value)}
                    placeholder="Poll question"
                    aria-label="Poll question"
                    className="min-h-[34px] w-full rounded-lg border border-white/15 bg-black/35 px-2.5 text-[11.5px] text-white placeholder:text-white/40 focus:border-[var(--accent)] focus:outline-none"
                  />
                  <input
                    type="text"
                    value={pollOptionA}
                    onChange={(e) => setPollOptionA(e.target.value)}
                    placeholder="Option 1"
                    aria-label="Poll option 1"
                    className="min-h-[34px] w-full rounded-lg border border-white/15 bg-black/35 px-2.5 text-[11.5px] text-white placeholder:text-white/40 focus:border-[var(--accent)] focus:outline-none"
                  />
                  <input
                    type="text"
                    value={pollOptionB}
                    onChange={(e) => setPollOptionB(e.target.value)}
                    placeholder="Option 2"
                    aria-label="Poll option 2"
                    className="min-h-[34px] w-full rounded-lg border border-white/15 bg-black/35 px-2.5 text-[11.5px] text-white placeholder:text-white/40 focus:border-[var(--accent)] focus:outline-none"
                  />
                  <input
                    type="text"
                    value={pollOptionC}
                    onChange={(e) => setPollOptionC(e.target.value)}
                    placeholder="Option 3 (optional)"
                    aria-label="Poll option 3"
                    className="min-h-[34px] w-full rounded-lg border border-white/15 bg-black/35 px-2.5 text-[11.5px] text-white placeholder:text-white/40 focus:border-[var(--accent)] focus:outline-none"
                  />
                  <button
                    type="submit"
                    data-testid="watch-party-poll-launch"
                    disabled={!pollOptionA.trim() || !pollOptionB.trim()}
                    className="press flex min-h-[36px] w-full items-center justify-center rounded-xl bg-[var(--accent)]/25 text-[12px] font-semibold text-[var(--accent)] ring-1 ring-[var(--accent)]/40 hover:bg-[var(--accent)]/35 disabled:opacity-40"
                  >
                    Launch Poll
                  </button>
                </form>
              )}
            </div>
          )}

          <button
            type="button"
            onClick={onLeaveRoom}
            className="press flex min-h-[36px] w-full items-center justify-center rounded-xl bg-white/[0.08] text-[12px] font-semibold text-white/80 transition hover:bg-red-500/25 hover:text-red-200"
          >
            Leave Party
          </button>
        </div>
      );

  if (presentation === "drawer" && portalTarget) {
    return createPortal(
      <div
        data-player-overlay="true"
        className={`liquid-dialog-backdrop ${overlayPos} z-[90] flex items-stretch justify-end`}
        onClick={onClose}
        role="presentation"
      >
        <div
          ref={dialogRef}
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-label="Anime Club Watch Party"
          data-testid="watch-party-drawer"
          data-menu-presentation="drawer"
          onClick={(e) => e.stopPropagation()}
          className="glass-strong liquid-player-menu flex h-full w-[min(360px,86vw)] flex-col border-l border-white/15 px-4 py-3 shadow-[-18px_0_50px_rgba(0,0,0,0.75)]"
        >
          <div className="mb-2.5 flex shrink-0 items-center justify-between gap-2 border-b border-white/10 pb-2">
            <div className="flex items-center gap-2">
              <BsPeopleFill size={14} className="text-[var(--accent)]" />
              <h3 className="text-[13.5px] font-bold tracking-[-0.01em] text-white">Anime Club Party</h3>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close Liquid Watch Party"
              className="press flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20"
            >
              <BsX size={20} />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-2">{body}</div>
        </div>
      </div>,
      portalTarget
    );
  }

  if (presentation === "sheet" && portalTarget) {
    return createPortal(
      <div
        data-player-overlay="true"
        className={`liquid-dialog-backdrop ${overlayPos} z-[90] flex items-end justify-center`}
        onClick={onClose}
        role="presentation"
      >
        <div
          ref={dialogRef}
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-label="Anime Club Watch Party"
          data-testid="watch-party-drawer"
          data-menu-presentation="sheet"
          onClick={(e) => e.stopPropagation()}
          className="player-mobile-sheet glass-strong liquid-sheet liquid-player-menu flex max-h-[85dvh] w-full max-w-lg flex-col rounded-t-[26px] border-t border-white/18 shadow-[0_-18px_50px_rgba(0,0,0,0.75)]"
        >
          <div className="mx-auto mb-3 h-1 w-10 shrink-0 rounded-full bg-white/25" aria-hidden="true" />
          <div className="mb-3 flex shrink-0 items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <BsPeopleFill size={15} className="text-[var(--accent)]" />
              <h3 className="text-[14px] font-bold tracking-[-0.01em] text-white">Anime Club Party</h3>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close Liquid Watch Party"
              className="press flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20"
            >
              <BsX size={20} />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-1">{body}</div>
        </div>
      </div>,
      portalTarget
    );
  }

  const popoverMaxHeight =
    playerHeight && playerHeight > 0 ? `${Math.max(180, playerHeight - 136)}px` : "calc(100% - 136px)";

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      data-player-overlay="true"
      data-testid="watch-party-drawer"
      data-menu-presentation="popover"
      role="dialog"
      aria-label="Anime Club Watch Party"
      onClick={(e) => e.stopPropagation()}
      style={{ maxHeight: popoverMaxHeight, overflowY: "auto" }}
      className="glass-strong liquid-popover liquid-player-menu absolute bottom-20 right-3 z-[50] flex w-[328px] max-w-[calc(100%-24px)] flex-col p-3.5 shadow-[0_20px_50px_rgba(0,0,0,0.72)] sm:bottom-24 sm:right-4"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <BsPeopleFill size={14} className="text-[var(--accent)]" />
          <p className="text-[12.5px] font-bold tracking-[0.02em] text-white">Anime Club Party</p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close Liquid Watch Party"
          className="-mr-1.5 -my-1.5 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-white/65 hover:bg-white/12 hover:text-white"
        >
          <BsX size={18} />
        </button>
      </div>
      {body}
    </div>
  );
});

export default WatchPartyDrawer;
