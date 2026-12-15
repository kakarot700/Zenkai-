// ─────────────────────────────────────────────────────────────
//  Modular Player Menus — Responsive Mobile Bottom Sheet & Desktop Popover
//
//  Renders Subtitles (CC), Ad-Free Servers, Video Quality, Playback Speed,
//  and Advanced Player Tools (Audio Boost, Video Fit, Sleep Timer, +85s OP,
//  Screenshot, Pin Controls, Stream Stats) without ever clipping inside
//  compact 16:9 mobile video frames.
// ─────────────────────────────────────────────────────────────

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import {
  BsArrowRepeat,
  BsAspectRatio,
  BsBarChartLine,
  BsBrightnessAltHigh,
  BsCamera,
  BsCheck2,
  BsGear,
  BsKeyboard,
  BsListUl,
  BsMoonStars,
  BsPalette,
  BsPinAngle,
  BsPinAngleFill,
  BsPip,
  BsSkipBackwardFill,
  BsSkipForwardFill,
  BsSoundwave,
  BsSpeedometer2,
  BsUpload,
  BsX,
} from "react-icons/bs";
import { DIRECT_ENGINE_CHOICES } from "@/lib/directStream";
import { SUBTITLE_PRESETS, type SubtitleSettings } from "@/lib/playerSettings";
import { formatClock } from "@/lib/clip";
import {
  MAX_PLAYBACK_SPEED,
  MIN_PLAYBACK_SPEED,
  clampPlaybackSpeed,
  formatPlaybackSpeed,
  type PlayerChapter,
} from "@/lib/youtubePlayerLogic";

export type ActiveMenu = null | "cc" | "quality" | "speed" | "servers" | "tools" | "chapters";
export type VideoFitMode = "contain" | "cover" | "fill";
export type SleepTimerOption = "off" | "ep" | 15 | 30 | 60;
export type CinemaColorProfile = "standard" | "vivid" | "cinema" | "night";

export interface AbLoopState {
  a: number | null;
  b: number | null;
}

export interface QualityLevelOption {
  index: number;
  height: number;
  bitrate: number;
  label: string;
}

export interface PlayerMenusProps {
  menu: ActiveMenu;
  onClose: () => void;
  onSelectMenu: (next: ActiveMenu) => void;
  // Subtitles
  safeTracks: { url: string; label: string }[];
  customSubTrack: { label: string } | null;
  activeTrackUrl: string;
  onSelectTrack: (url: string) => void;
  onTriggerLocalSub: () => void;
  subtitlesPrefs: SubtitleSettings;
  onUpdateSubtitles: (patch: Partial<SubtitleSettings>) => void;
  onApplySubPreset: (presetId: string) => void;
  // Servers
  onSelectServer?: (serverId: string) => void;
  serverMode: string;
  sourceId?: string;
  backupCount: number;
  // Quality & Speed
  levels: QualityLevelOption[];
  selectedLevel: number;
  activeHeight: number | null;
  onChooseQuality: (levelIndex: number) => void;
  speed: number;
  speedSteps: readonly number[];
  onChooseSpeed: (speed: number, keepOpen?: boolean) => void;
  // Chapters
  chapters?: readonly PlayerChapter[];
  activeChapterId?: string | null;
  onJumpToChapter?: (sec: number) => void;
  // YouTube features
  loopVideo: boolean;
  onToggleLoopVideo: () => void;
  ambientMode: boolean;
  onToggleAmbientMode: () => void;
  stableVolume: boolean;
  onToggleStableVolume: () => void;
  isTheater?: boolean;
  onToggleTheater?: () => void;
  isMiniplayer?: boolean;
  onToggleMiniplayer?: () => void;
  // Advanced tools
  audioBoost: 1 | 1.5 | 2;
  onChangeAudioBoost: (boost: 1 | 1.5 | 2) => void;
  fitMode: VideoFitMode;
  onChangeFitMode: (mode: VideoFitMode) => void;
  colorProfile: CinemaColorProfile;
  onChangeColorProfile: (profile: CinemaColorProfile) => void;
  abLoop: AbLoopState;
  onCycleAbLoop: () => void;
  onClearAbLoop: () => void;
  onStepFrame: (direction: -1 | 1) => void;
  sleepTimer: SleepTimerOption;
  sleepRemainingLabel: string | null;
  onChangeSleepTimer: (opt: SleepTimerOption) => void;
  pinControls: boolean;
  onTogglePinControls: () => void;
  showStats: boolean;
  onToggleStats: () => void;
  onShowShortcuts: () => void;
  onScreenshot: () => void;
  onSkipOpening?: () => void;
}

function useCompactViewport(): boolean {
  const [compact, setCompact] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth < 640 : false
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(max-width: 639px)");
    const update = () => setCompact(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  return compact;
}

const MENU_TITLE: Record<Exclude<ActiveMenu, null>, string> = {
  cc: "Subtitles & Captions",
  servers: "Ad-Free Direct Engines",
  quality: "Video Quality",
  speed: "Playback Speed",
  chapters: "Chapters",
  tools: "Player Settings",
};

export default function PlayerMenus(props: PlayerMenusProps) {
  const { menu, onClose } = props;
  const isMobile = useCompactViewport();

  if (!menu) return null;

  const content = (
    <>
      {menu === "cc" && (
        <div>
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-[0.12em] text-white/55">
              Tracks
            </span>
            <button
              type="button"
              onClick={props.onTriggerLocalSub}
              className="press inline-flex min-h-[34px] items-center gap-1.5 rounded-full bg-white/10 px-3 py-1 text-[11.5px] font-semibold text-white/95 transition hover:bg-white/20"
            >
              <BsUpload size={11} />
              Load .vtt / .srt
            </button>
          </div>
          <div className="max-h-40 space-y-1 overflow-y-auto pr-0.5">
            <button
              type="button"
              onClick={() => {
                props.onSelectTrack("off");
                onClose();
              }}
              className={`flex min-h-[40px] w-full items-center justify-between rounded-xl px-3 py-2 text-left text-[13px] transition hover:bg-white/10 ${
                props.activeTrackUrl === "off"
                  ? "bg-white/14 font-semibold text-[var(--accent)]"
                  : "text-white"
              }`}
            >
              <span>Off</span>
              {props.activeTrackUrl === "off" && <BsCheck2 size={15} />}
            </button>
            {props.customSubTrack && (
              <button
                type="button"
                onClick={() => {
                  props.onSelectTrack("__local__");
                  onClose();
                }}
                className={`flex min-h-[40px] w-full items-center justify-between rounded-xl px-3 py-2 text-left text-[13px] transition hover:bg-white/10 ${
                  props.activeTrackUrl === "__local__"
                    ? "bg-white/14 font-semibold text-[var(--accent)]"
                    : "text-white"
                }`}
              >
                <span className="truncate">{props.customSubTrack.label} (Local)</span>
                {props.activeTrackUrl === "__local__" && <BsCheck2 size={15} className="shrink-0" />}
              </button>
            )}
            {props.safeTracks.map((track) => (
              <button
                key={track.url}
                type="button"
                onClick={() => {
                  props.onSelectTrack(track.url);
                  onClose();
                }}
                className={`flex min-h-[40px] w-full items-center justify-between rounded-xl px-3 py-2 text-left text-[13px] transition hover:bg-white/10 ${
                  props.activeTrackUrl === track.url
                    ? "bg-white/14 font-semibold text-[var(--accent)]"
                    : "text-white"
                }`}
              >
                <span className="truncate">{track.label}</span>
                {props.activeTrackUrl === track.url && <BsCheck2 size={15} className="shrink-0" />}
              </button>
            ))}
            {!props.safeTracks.length && !props.customSubTrack && (
              <p className="px-2 py-2 text-[12px] text-white/55">
                No external subtitle track on this stream. You can load a local .vtt or .srt above.
              </p>
            )}
          </div>

          <div className="my-3 h-px bg-white/10" />

          <div className="mb-2.5">
            <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-white/55">
              Quick Style
            </p>
            <div className="grid grid-cols-3 gap-1.5">
              {SUBTITLE_PRESETS.slice(0, 3).map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => props.onApplySubPreset(preset.id)}
                  className="press min-h-[36px] rounded-xl bg-white/10 px-2 py-1.5 text-[11.5px] font-semibold text-white/95 transition hover:bg-white/20"
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between text-[12px]">
              <span className="text-white/75">Size</span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  aria-label="Decrease subtitle size"
                  onClick={() =>
                    props.onUpdateSubtitles({ size: Math.max(75, props.subtitlesPrefs.size - 10) })
                  }
                  className="flex h-8 w-8 items-center justify-center rounded-full bg-white/10 text-sm font-bold text-white hover:bg-white/20"
                >
                  −
                </button>
                <span className="tnum w-11 text-center font-semibold text-white">
                  {props.subtitlesPrefs.size}%
                </span>
                <button
                  type="button"
                  aria-label="Increase subtitle size"
                  onClick={() =>
                    props.onUpdateSubtitles({ size: Math.min(200, props.subtitlesPrefs.size + 10) })
                  }
                  className="flex h-8 w-8 items-center justify-center rounded-full bg-white/10 text-sm font-bold text-white hover:bg-white/20"
                >
                  +
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between text-[12px]">
              <span className="text-white/75">Timing sync</span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  aria-label="Shift subtitles earlier"
                  onClick={() =>
                    props.onUpdateSubtitles({ offset: Math.max(-5, props.subtitlesPrefs.offset - 0.25) })
                  }
                  className="rounded-full bg-white/10 px-2.5 py-1 text-[11.5px] font-semibold text-white hover:bg-white/20"
                >
                  −0.25s
                </button>
                <span className="tnum w-12 text-center font-semibold text-white">
                  {props.subtitlesPrefs.offset >= 0 ? "+" : ""}
                  {props.subtitlesPrefs.offset.toFixed(2)}s
                </span>
                <button
                  type="button"
                  aria-label="Shift subtitles later"
                  onClick={() =>
                    props.onUpdateSubtitles({ offset: Math.min(5, props.subtitlesPrefs.offset + 0.25) })
                  }
                  className="rounded-full bg-white/10 px-2.5 py-1 text-[11.5px] font-semibold text-white hover:bg-white/20"
                >
                  +0.25s
                </button>
              </div>
            </div>
          </div>

          <div className="my-3 h-px bg-white/10" />
          <Link
            to="/settings#subtitles"
            onClick={onClose}
            className="flex min-h-[40px] w-full items-center justify-center gap-2 rounded-xl bg-white/[0.08] px-3 py-2 text-[12.5px] font-semibold text-[var(--accent)] transition hover:bg-white/15"
          >
            <BsGear size={13} />
            Open Full Subtitle Studio
          </Link>
        </div>
      )}

      {menu === "servers" && props.onSelectServer && (
        <div>
          {props.backupCount > 0 && (
            <p className="mb-2 text-[11.5px] text-emerald-300/90">
              {props.backupCount} verified hot-standby backup{props.backupCount === 1 ? "" : "s"} ready for instant failover.
            </p>
          )}
          <div className="max-h-[260px] space-y-1 overflow-y-auto pr-0.5">
            {DIRECT_ENGINE_CHOICES.map((engine) => {
              const selected =
                engine.id === "auto"
                  ? props.serverMode === "auto"
                  : props.serverMode === engine.id || props.serverMode.startsWith(`${engine.id}-`);
              const isLive =
                engine.id !== "auto" &&
                Boolean(
                  props.sourceId &&
                    (props.sourceId === engine.id || props.sourceId.startsWith(`${engine.id}-`))
                );
              return (
                <button
                  key={engine.id}
                  type="button"
                  onClick={() => {
                    props.onSelectServer?.(engine.id);
                    onClose();
                  }}
                  className={`flex min-h-[46px] w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left transition hover:bg-white/10 ${
                    selected
                      ? "bg-white/14 text-[var(--accent)]"
                      : isLive
                        ? "bg-white/[0.06] text-white"
                        : "text-white"
                  }`}
                >
                  <span className="min-w-0">
                    <span className="flex items-center gap-2 text-[13px] font-semibold">
                      <span className="truncate">{engine.label}</span>
                      {isLive && (
                        <span className="shrink-0 text-[10px] font-bold uppercase tracking-[0.08em] text-[#a6f2c8]">
                          Live
                        </span>
                      )}
                    </span>
                    <span className="block truncate text-[11px] text-white/55">{engine.hint}</span>
                  </span>
                  {selected && <BsCheck2 size={16} className="shrink-0" />}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {menu === "quality" && props.levels.length > 0 && (
        <div className="space-y-1">
          <button
            type="button"
            onClick={() => props.onChooseQuality(-1)}
            className={`flex min-h-[42px] w-full items-center justify-between rounded-xl px-3 py-2 text-left text-[13px] transition hover:bg-white/10 ${
              props.selectedLevel === -1
                ? "bg-white/14 font-semibold text-[var(--accent)]"
                : "text-white"
            }`}
          >
            <span>Auto {props.activeHeight ? `(${props.activeHeight}p)` : ""}</span>
            {props.selectedLevel === -1 && <BsCheck2 size={15} />}
          </button>
          {props.levels.map((lvl) => (
            <button
              key={lvl.index}
              type="button"
              onClick={() => props.onChooseQuality(lvl.index)}
              className={`flex min-h-[42px] w-full items-center justify-between rounded-xl px-3 py-2 text-left text-[13px] transition hover:bg-white/10 ${
                props.selectedLevel === lvl.index
                  ? "bg-white/14 font-semibold text-[var(--accent)]"
                  : "text-white"
              }`}
            >
              <span className="tnum">{lvl.label}</span>
              {props.selectedLevel === lvl.index && <BsCheck2 size={15} />}
            </button>
          ))}
        </div>
      )}

      {menu === "speed" && (
        <div className="space-y-2.5">
          {/* YouTube Custom Speed Fine Slider (0.05x steps) */}
          <div className="rounded-xl bg-white/[0.06] px-3 py-2.5">
            <div className="mb-1.5 flex items-center justify-between text-[11.5px]">
              <span className="font-semibold text-white/75">Custom speed</span>
              <span className="tnum font-bold text-[var(--accent)]">
                {formatPlaybackSpeed(props.speed)}
              </span>
            </div>
            <input
              type="range"
              min={MIN_PLAYBACK_SPEED}
              max={MAX_PLAYBACK_SPEED}
              step={0.05}
              value={props.speed}
              aria-label="Custom playback speed"
              onChange={(e) => props.onChooseSpeed(clampPlaybackSpeed(Number(e.target.value)), true)}
              className="h-1.5 w-full cursor-pointer accent-[var(--accent)]"
            />
            <div className="mt-1 flex justify-between text-[10px] text-white/45 tnum">
              <span>0.25×</span>
              <span>1×</span>
              <span>2×</span>
            </div>
          </div>

          <div className="max-h-52 space-y-0.5 overflow-y-auto pr-0.5">
            {props.speedSteps.map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => props.onChooseSpeed(s)}
                className={`flex min-h-[38px] w-full items-center justify-between rounded-xl px-3 py-1.5 text-left text-[13px] transition hover:bg-white/10 ${
                  Math.abs(props.speed - s) < 0.01
                    ? "bg-white/14 font-semibold text-[var(--accent)]"
                    : "text-white"
                }`}
              >
                <span className="tnum">{s === 1 ? "Normal (1×)" : `${s}×`}</span>
                {Math.abs(props.speed - s) < 0.01 && <BsCheck2 size={15} />}
              </button>
            ))}
          </div>
        </div>
      )}

      {menu === "chapters" && props.chapters && props.chapters.length > 0 && (
        <div className="space-y-1">
          {props.chapters.map((ch) => {
            const active = props.activeChapterId === ch.id;
            return (
              <button
                key={ch.id}
                type="button"
                onClick={() => {
                  props.onJumpToChapter?.(ch.start);
                  onClose();
                }}
                className={`flex min-h-[42px] w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left transition hover:bg-white/10 ${
                  active ? "bg-white/14 text-[var(--accent)]" : "text-white"
                }`}
              >
                <span className="min-w-0 truncate text-[13px] font-semibold">{ch.label}</span>
                <span className="tnum shrink-0 font-mono text-[11px] text-white/60">
                  {formatClock(ch.start)}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {menu === "tools" && (
        <div className="space-y-3.5">
          {/* Quick quality, speed, & chapters shortcuts */}
          <div className="grid grid-cols-2 gap-2">
            {props.levels.length > 0 && (
              <button
                type="button"
                onClick={() => props.onSelectMenu("quality")}
                className="press flex min-h-[44px] items-center justify-between rounded-xl bg-white/[0.08] px-3 py-2 text-left text-[12.5px] font-semibold text-white hover:bg-white/14"
              >
                <span>Quality</span>
                <span className="tnum text-[var(--accent)]">
                  {props.selectedLevel === -1
                    ? props.activeHeight
                      ? `${props.activeHeight}p`
                      : "Auto"
                    : props.levels.find((l) => l.index === props.selectedLevel)?.label ?? "Auto"}
                </span>
              </button>
            )}
            <button
              type="button"
              onClick={() => props.onSelectMenu("speed")}
              className="press flex min-h-[44px] items-center justify-between rounded-xl bg-white/[0.08] px-3 py-2 text-left text-[12.5px] font-semibold text-white hover:bg-white/14"
            >
              <span className="flex items-center gap-1.5">
                <BsSpeedometer2 size={13} className="text-white/70" />
                Speed
              </span>
              <span className="tnum text-[var(--accent)]">{formatPlaybackSpeed(props.speed)}</span>
            </button>
            {props.chapters && props.chapters.length > 0 && (
              <button
                type="button"
                onClick={() => props.onSelectMenu("chapters")}
                className="press col-span-2 flex min-h-[40px] items-center justify-between rounded-xl bg-white/[0.08] px-3 py-2 text-left text-[12.5px] font-semibold text-white hover:bg-white/14"
              >
                <span className="flex items-center gap-1.5">
                  <BsListUl size={14} className="text-[var(--accent)]" />
                  Chapters
                </span>
                <span className="text-[11.5px] text-white/60">{props.chapters.length} sections</span>
              </button>
            )}
          </div>

          {/* YouTube Playback Toggles: Stable Volume, Ambient Mode, Loop Video */}
          <div className="grid grid-cols-3 gap-1.5">
            <button
              type="button"
              onClick={props.onToggleStableVolume}
              aria-pressed={props.stableVolume}
              className={`press flex min-h-[44px] flex-col items-center justify-center gap-0.5 rounded-xl px-2 py-1.5 text-[11px] font-semibold transition ${
                props.stableVolume
                  ? "bg-[var(--accent)]/22 text-[var(--accent)] ring-1 ring-[var(--accent)]/40"
                  : "bg-white/[0.08] text-white/85 hover:bg-white/15"
              }`}
            >
              <BsSoundwave size={13} />
              <span>Stable Vol</span>
            </button>
            <button
              type="button"
              onClick={props.onToggleAmbientMode}
              aria-pressed={props.ambientMode}
              className={`press flex min-h-[44px] flex-col items-center justify-center gap-0.5 rounded-xl px-2 py-1.5 text-[11px] font-semibold transition ${
                props.ambientMode
                  ? "bg-[var(--accent)]/22 text-[var(--accent)] ring-1 ring-[var(--accent)]/40"
                  : "bg-white/[0.08] text-white/85 hover:bg-white/15"
              }`}
            >
              <BsBrightnessAltHigh size={14} />
              <span>Ambient</span>
            </button>
            <button
              type="button"
              onClick={props.onToggleLoopVideo}
              aria-pressed={props.loopVideo}
              className={`press flex min-h-[44px] flex-col items-center justify-center gap-0.5 rounded-xl px-2 py-1.5 text-[11px] font-semibold transition ${
                props.loopVideo
                  ? "bg-[var(--accent)]/22 text-[var(--accent)] ring-1 ring-[var(--accent)]/40"
                  : "bg-white/[0.08] text-white/85 hover:bg-white/15"
              }`}
            >
              <BsArrowRepeat size={14} />
              <span>Loop</span>
            </button>
          </div>

          {/* Theater Mode & Miniplayer quick switches (great on mobile too) */}
          {(props.onToggleTheater || props.onToggleMiniplayer) && (
            <div className="grid grid-cols-2 gap-1.5">
              {props.onToggleTheater && (
                <button
                  type="button"
                  onClick={() => {
                    props.onToggleTheater?.();
                    onClose();
                  }}
                  aria-pressed={Boolean(props.isTheater)}
                  className={`press flex min-h-[38px] items-center justify-center gap-1.5 rounded-xl px-2.5 text-[11.5px] font-semibold transition ${
                    props.isTheater
                      ? "bg-[var(--accent)]/22 text-[var(--accent)] ring-1 ring-[var(--accent)]/40"
                      : "bg-white/[0.08] text-white/85 hover:bg-white/15"
                  }`}
                >
                  <BsAspectRatio size={13} />
                  <span>Theater (T)</span>
                </button>
              )}
              {props.onToggleMiniplayer && (
                <button
                  type="button"
                  onClick={() => {
                    props.onToggleMiniplayer?.();
                    onClose();
                  }}
                  aria-pressed={Boolean(props.isMiniplayer)}
                  className={`press flex min-h-[38px] items-center justify-center gap-1.5 rounded-xl px-2.5 text-[11.5px] font-semibold transition ${
                    props.isMiniplayer
                      ? "bg-[var(--accent)]/22 text-[var(--accent)] ring-1 ring-[var(--accent)]/40"
                      : "bg-white/[0.08] text-white/85 hover:bg-white/15"
                  }`}
                >
                  <BsPip size={12} />
                  <span>Miniplayer (I)</span>
                </button>
              )}
            </div>
          )}

          {/* Audio Volume Boost */}
          <div>
            <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-white/55">
              <BsSoundwave size={12} />
              <span>Audio Boost</span>
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              {([1, 1.5, 2] as const).map((boost) => (
                <button
                  key={boost}
                  type="button"
                  onClick={() => props.onChangeAudioBoost(boost)}
                  className={`press min-h-[38px] rounded-xl text-[12px] font-semibold transition ${
                    props.audioBoost === boost
                      ? "bg-white text-[#121728]"
                      : "bg-white/[0.08] text-white/85 hover:bg-white/15"
                  }`}
                >
                  {Math.round(boost * 100)}%
                </button>
              ))}
            </div>
          </div>

          {/* Video Aspect / Fit Mode */}
          <div>
            <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-white/55">
              <BsAspectRatio size={12} />
              <span>Screen Fit</span>
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  { id: "contain", label: "Fit" },
                  { id: "cover", label: "Zoom Fill" },
                  { id: "fill", label: "Stretch" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => props.onChangeFitMode(opt.id)}
                  className={`press min-h-[38px] rounded-xl text-[12px] font-semibold transition ${
                    props.fitMode === opt.id
                      ? "bg-white text-[#121728]"
                      : "bg-white/[0.08] text-white/85 hover:bg-white/15"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {/* Sleep Timer */}
          <div>
            <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold uppercase tracking-[0.12em] text-white/55">
              <span className="flex items-center gap-1.5">
                <BsMoonStars size={11} />
                Sleep Timer
              </span>
              {props.sleepRemainingLabel && (
                <span className="font-mono text-[11px] text-[var(--accent)]">
                  {props.sleepRemainingLabel}
                </span>
              )}
            </div>
            <div className="grid grid-cols-5 gap-1">
              {(
                [
                  { id: "off", label: "Off" },
                  { id: "ep", label: "Ep End" },
                  { id: 15, label: "15m" },
                  { id: 30, label: "30m" },
                  { id: 60, label: "60m" },
                ] as const
              ).map((opt) => (
                <button
                  key={String(opt.id)}
                  type="button"
                  onClick={() => props.onChangeSleepTimer(opt.id)}
                  className={`press min-h-[36px] rounded-xl text-[11.5px] font-semibold transition ${
                    props.sleepTimer === opt.id
                      ? "bg-white text-[#121728]"
                      : "bg-white/[0.08] text-white/85 hover:bg-white/15"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {/* Cinema Picture Color Profile */}
          <div>
            <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-white/55">
              <BsPalette size={11} />
              <span>Picture Profile</span>
            </div>
            <div className="grid grid-cols-4 gap-1">
              {(
                [
                  { id: "standard", label: "Standard" },
                  { id: "vivid", label: "Vivid" },
                  { id: "cinema", label: "Cinema" },
                  { id: "night", label: "Night" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => props.onChangeColorProfile(opt.id)}
                  className={`press min-h-[34px] rounded-xl text-[11.5px] font-semibold transition ${
                    props.colorProfile === opt.id
                      ? "bg-white text-[#121728]"
                      : "bg-white/[0.08] text-white/85 hover:bg-white/15"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {/* A-B Scene Loop & Frame-by-Frame Stepping */}
          <div className="grid grid-cols-2 gap-2">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={props.onCycleAbLoop}
                className={`press flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-xl px-2.5 text-[11.5px] font-semibold transition ${
                  props.abLoop.a !== null
                    ? "bg-[var(--accent)]/22 text-[var(--accent)] ring-1 ring-[var(--accent)]/40"
                    : "bg-white/[0.09] text-white hover:bg-white/16"
                }`}
              >
                <BsArrowRepeat size={13} />
                {props.abLoop.a === null
                  ? "Loop A–B"
                  : props.abLoop.b === null
                    ? "Set Point B"
                    : "Loop Active"}
              </button>
              {props.abLoop.a !== null && (
                <button
                  type="button"
                  onClick={props.onClearAbLoop}
                  aria-label="Clear A-B loop"
                  className="press flex h-[40px] w-9 shrink-0 items-center justify-center rounded-xl bg-white/[0.09] text-white/80 hover:bg-white/18 hover:text-white"
                >
                  <BsX size={16} />
                </button>
              )}
            </div>
            <div className="grid grid-cols-2 gap-1">
              <button
                type="button"
                onClick={() => props.onStepFrame(-1)}
                aria-label="Step back 1 frame"
                title="Previous frame (, when paused)"
                className="press flex min-h-[40px] items-center justify-center gap-1 rounded-xl bg-white/[0.09] px-2 text-[11.5px] font-semibold text-white hover:bg-white/16"
              >
                <BsSkipBackwardFill size={10} />
                −1f
              </button>
              <button
                type="button"
                onClick={() => props.onStepFrame(1)}
                aria-label="Step forward 1 frame"
                title="Next frame (. when paused)"
                className="press flex min-h-[40px] items-center justify-center gap-1 rounded-xl bg-white/[0.09] px-2 text-[11.5px] font-semibold text-white hover:bg-white/16"
              >
                +1f
                <BsSkipForwardFill size={10} />
              </button>
            </div>
          </div>

          {/* Instant Action Row */}
          <div className="grid grid-cols-2 gap-2 pt-0.5">
            {props.onSkipOpening && (
              <button
                type="button"
                onClick={() => {
                  props.onSkipOpening?.();
                  onClose();
                }}
                className="press flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl bg-white/[0.09] px-3 text-[12px] font-semibold text-white hover:bg-white/16"
              >
                <BsSkipForwardFill size={12} className="text-[var(--accent)]" />
                +85s Skip OP
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                props.onScreenshot();
                onClose();
              }}
              className="press flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl bg-white/[0.09] px-3 text-[12px] font-semibold text-white hover:bg-white/16"
            >
              <BsCamera size={13} />
              Screenshot
            </button>
            <button
              type="button"
              onClick={props.onTogglePinControls}
              className={`press flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl px-3 text-[12px] font-semibold transition ${
                props.pinControls
                  ? "bg-[var(--accent)]/22 text-[var(--accent)] ring-1 ring-[var(--accent)]/40"
                  : "bg-white/[0.09] text-white hover:bg-white/16"
              }`}
            >
              {props.pinControls ? <BsPinAngleFill size={13} /> : <BsPinAngle size={13} />}
              {props.pinControls ? "Controls Pinned" : "Keep Controls"}
            </button>
            <button
              type="button"
              onClick={props.onToggleStats}
              className={`press flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl px-3 text-[12px] font-semibold transition ${
                props.showStats
                  ? "bg-[var(--accent)]/22 text-[var(--accent)] ring-1 ring-[var(--accent)]/40"
                  : "bg-white/[0.09] text-white hover:bg-white/16"
              }`}
            >
              <BsBarChartLine size={13} />
              Stats for nerds
            </button>
            <button
              type="button"
              onClick={() => {
                onClose();
                props.onShowShortcuts();
              }}
              className="press col-span-2 flex min-h-[38px] items-center justify-center gap-1.5 rounded-xl bg-white/[0.06] px-3 text-[11.5px] font-semibold text-white/80 hover:bg-white/14 hover:text-white"
            >
              <BsKeyboard size={13} />
              Keyboard Shortcuts (?)
            </button>
          </div>
        </div>
      )}
    </>
  );

  // Mobile (<640px): Portal a clean, unclipped bottom sheet directly into document.body
  // so menus NEVER clip inside a 215px-tall 16:9 mobile video frame!
  if (isMobile && typeof document !== "undefined") {
    return createPortal(
      <div
        className="fixed inset-0 z-[90] flex items-end justify-center bg-black/60 backdrop-blur-sm"
        onClick={onClose}
        role="presentation"
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-label={MENU_TITLE[menu]}
          onClick={(e) => e.stopPropagation()}
          className="w-full max-w-lg rounded-t-[26px] border-t border-white/18 bg-[#0c1324]/98 px-4 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] pt-3 shadow-[0_-18px_50px_rgba(0,0,0,0.75)]"
        >
          <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-white/25" aria-hidden="true" />
          <div className="mb-3 flex items-center justify-between gap-2">
            <h3 className="text-[14px] font-bold tracking-[-0.01em] text-white">
              {MENU_TITLE[menu]}
            </h3>
            <button
              type="button"
              onClick={onClose}
              aria-label={`Close ${MENU_TITLE[menu]}`}
              className="press flex h-9 w-9 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20"
            >
              <BsX size={20} />
            </button>
          </div>
          <div className="max-h-[65dvh] overflow-y-auto pb-1">{content}</div>
        </div>
      </div>,
      document.body
    );
  }

  // Desktop (>=640px): Crisp anchored glass popover above the bottom control bar
  const widthClass =
    menu === "tools"
      ? "w-[320px]"
      : menu === "cc"
        ? "w-[295px]"
        : menu === "servers" || menu === "chapters"
          ? "w-[270px]"
          : menu === "speed"
            ? "w-[235px]"
            : "w-[190px]";

  return (
    <div
      role="dialog"
      aria-label={MENU_TITLE[menu]}
      onClick={(e) => e.stopPropagation()}
      className={`absolute bottom-[calc(100%+12px)] right-0 z-40 ${widthClass} max-h-[70vh] overflow-y-auto rounded-[22px] bg-[#0c1324]/96 p-3.5 shadow-[0_20px_50px_rgba(0,0,0,0.72)] ring-1 ring-white/18 backdrop-blur-2xl`}
    >
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <p className="text-[11.5px] font-bold tracking-[0.03em] text-white/75">{MENU_TITLE[menu]}</p>
        <button
          type="button"
          onClick={onClose}
          aria-label={`Close ${MENU_TITLE[menu]}`}
          className="flex h-6 w-6 items-center justify-center rounded-full text-white/60 hover:bg-white/12 hover:text-white"
        >
          <BsX size={16} />
        </button>
      </div>
      {content}
    </div>
  );
}
