// ─────────────────────────────────────────────────────────────
//  Modular Player Menus — Responsive Mobile Bottom Sheet & Desktop Popover
//
//  Renders Subtitles (CC), Ad-Free Servers, Video Quality, Playback Speed,
//  and Advanced Player Tools (Audio Boost, Video Fit, Sleep Timer, +85s OP,
//  Screenshot, Pin Controls, Stream Stats) without ever clipping inside
//  compact 16:9 mobile video frames.
// ─────────────────────────────────────────────────────────────

import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import type { Anime4KBackend, Anime4KPreset, LayeredPresetSource } from "@/lib/anime4kPresets";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { subscribeMediaQuery } from "@/lib/browserCompat";
import { useOverlayFocusTrap } from "@/components/player/useOverlayFocusTrap";
import {
  BsArrowRepeat,
  BsAspectRatio,
  BsBadgeCc,
  BsBadgeCcFill,
  BsBarChartLine,
  BsBrightnessAltHigh,
  BsCamera,
  BsCheck2,
  BsGear,
  BsHddStack,
  BsKeyboard,
  BsListUl,
  BsMoonStars,
  BsPalette,
  BsPinAngle,
  BsPinAngleFill,
  BsPip,
  BsPlayCircle,
  BsSkipBackwardFill,
  BsSkipForwardFill,
  BsSoundwave,
  BsSpeedometer2,
  BsUpload,
  BsX,
} from "react-icons/bs";
import { DIRECT_ENGINE_CHOICES } from "@/lib/directStream";
import { AUTO_TRANSLATE_LANGUAGES } from "@/lib/subtitleTranslate";
import type { AudioTrackOption } from "@/lib/playerHotSwap";
import {
  SUBTITLE_PRESETS,
  type AudioMasteringPrefs,
  type PlaybackSettings,
  type SubtitleSettings,
} from "@/lib/playerSettings";
import { formatClock } from "@/lib/clip";
import type { PlaybackClockStore } from "@/lib/playbackClockStore";
import PlayerSleepBadge from "@/components/player/PlayerSleepBadge";

const Anime4KControls = lazy(() => import("@/components/Anime4KControls"));
import {
  MAX_PLAYBACK_SPEED,
  MIN_PLAYBACK_SPEED,
  clampPlaybackSpeed,
  findChapterAt,
  formatPlaybackSpeed,
  type PlayerChapter,
} from "@/lib/youtubePlayerLogic";

import type {
  AbLoopState,
  ActiveMenu,
  CinemaColorProfile,
  QualityLevelOption,
  SleepTimerOption,
  VideoFitMode,
} from "@/components/player/types";

export type {
  AbLoopState,
  ActiveMenu,
  CinemaColorProfile,
  QualityLevelOption,
  SleepTimerOption,
  VideoFitMode,
};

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
  /** Per-episode active timing offset (seconds). */
  subtitleOffset?: number;
  onAdjustSubtitleOffset?: (delta: number) => void;
  onResetSubtitleOffset?: () => void;
  onUpdateSubtitles: (patch: Partial<SubtitleSettings>) => void;
  onApplySubPreset: (presetId: string) => void;
  // Audio & Sub/Dub Language
  lang?: "sub" | "dub";
  hasBothTracks?: boolean;
  switchingLang?: "sub" | "dub" | null;
  onSelectLang?: (nextLang: "sub" | "dub") => void;
  audioTracks?: AudioTrackOption[];
  activeAudioTrack?: number;
  onSelectAudioTrack?: (trackId: number) => void;
  // Anime Mastering Audio Suite
  audioMastering?: AudioMasteringPrefs;
  onToggleAudioMastering?: (key: keyof AudioMasteringPrefs) => void;
  // Perceptual Safety, Hype Heatmap & Watch Party
  flashGuard?: boolean;
  onToggleFlashGuard?: () => void;
  hypeHeatmap?: boolean;
  onToggleHypeHeatmap?: () => void;
  watchPartyActive?: boolean;
  watchPartyUnreadCount?: number;
  onOpenWatchParty?: () => void;
  // Wave C — Auto-Translate Subtitles, Quote Card Maker, Audio-Only, Companion Remote, Remote Playback, Android External Player
  autoTranslateLang?: string | null;
  autoTranslateNotice?: string | null;
  translatingSubs?: boolean;
  onAutoTranslateSubs?: (langCode: string) => void;
  onResetTranslatedSubs?: () => void;
  onOpenQuoteCardMaker?: () => void;
  audioOnlyMode?: boolean;
  onToggleAudioOnlyMode?: () => void;
  onOpenCompanionRemote?: () => void;
  remotePlaybackLabel?: string | null;
  onPromptRemotePlayback?: () => void;
  onOpenExternalPlayer?: (
    pkg?: "is.xyz.mpv" | "org.videolan.vlc" | "com.mxtech.videoplayer.ad" | ""
  ) => void;
  onLaunchNativeAndroidPlayer?: () => void;
  // Wave 2B / Wave 3 — Anime4K, Immersion Studio, Spoiler-Safe Recap, AI Sign Lens
  anime4kPreset?: Anime4KPreset;
  onChangeAnime4kPreset?: (preset: Anime4KPreset) => void;
  anime4kSplit?: number;
  onChangeAnime4kSplit?: (position: number) => void;
  anime4kBackend?: Anime4KBackend;
  anime4kTainted?: boolean;
  anime4kContextLost?: boolean;
  anime4kThermalThrottled?: boolean;
  anime4kLoupeEnabled?: boolean;
  onToggleAnime4kLoupe?: () => void;
  anime4kPresetSource?: LayeredPresetSource;
  anime4kHasPerAnimeOverride?: boolean;
  anime4kCanSavePerAnime?: boolean;
  onToggleAnime4kPerAnimeOverride?: () => void;
  anime4kSrcHeight?: number;
  anime4kOutHeight?: number;
  anime4kFrameTimeMs?: number | null;
  anime4kDrsBypassed?: boolean;
  anime4kDrsScaled?: boolean;
  anime4kScaleRegime?: import("@/lib/anime4kPresets").HyperResScaleRegime;
  anime4kEffectivePreset?: Anime4KPreset;
  onOpenImmersionStudio?: () => void;
  onOpenSpoilerSafeRecap?: () => void;
  onOpenTranslateFrame?: () => void;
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
  clockStore?: PlaybackClockStore;
  onJumpToChapter?: (sec: number) => void;
  // YouTube features
  autoNext?: boolean;
  onToggleAutoNext?: () => void;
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
  pipSupported?: boolean;
  isPip?: boolean;
  onTogglePip?: () => void;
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
  sleepEndsAt: number | null;
  onChangeSleepTimer: (opt: SleepTimerOption) => void;
  pinControls: boolean;
  onTogglePinControls: () => void;
  showStats: boolean;
  onToggleStats: () => void;
  onShowShortcuts: () => void;
  onScreenshot: () => void;
  screenshotBurnSubs?: boolean;
  onToggleScreenshotBurnSubs?: () => void;
  onSkipOpening?: () => void;
  playbackPrefs?: PlaybackSettings;
  onUpdatePlayback?: (patch: Partial<PlaybackSettings>) => void;
  isFullscreen?: boolean;
  playerContainerRef?: RefObject<HTMLElement | null>;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
}

export type MenuPresentationMode = "sheet" | "drawer" | "popover";

export interface MenuViewportMetrics {
  width: number;
  height: number;
  isCoarsePointer: boolean;
  isRotatedLandscape?: boolean;
}

// eslint-disable-next-line react-refresh/only-export-components
export function resolveMenuPresentationMode(
  metrics: MenuViewportMetrics
): MenuPresentationMode {
  const { width, height, isCoarsePointer, isRotatedLandscape = false } = metrics;
  if (isRotatedLandscape) return "drawer";
  if (height <= 520) return "drawer";
  if (isCoarsePointer && width > height) return "drawer";
  if (width < 640) return "sheet";
  return "popover";
}

// eslint-disable-next-line react-refresh/only-export-components
export function resolveMenuPortalTarget(
  doc: Pick<Document, "fullscreenElement" | "body"> | null | undefined =
    typeof document !== "undefined" ? document : null,
  playerContainer?: Pick<Element, "closest"> | null
): HTMLElement | null {
  if (!doc) return null;
  const fsEl =
    doc.fullscreenElement ??
    (doc as unknown as { webkitFullscreenElement?: Element | null }).webkitFullscreenElement ??
    null;
  if (typeof HTMLElement !== "undefined" && fsEl instanceof HTMLElement) {
    return fsEl;
  }
  const rotatedAncestor =
    typeof playerContainer?.closest === "function"
      ? playerContainer.closest(".watch-player--landscape")
      : null;
  if (typeof HTMLElement !== "undefined" && rotatedAncestor instanceof HTMLElement) {
    return rotatedAncestor;
  }
  return doc.body ?? null;
}

function readViewportMetrics(isRotatedLandscape: boolean): MenuViewportMetrics {
  if (typeof window === "undefined") {
    return { width: 1280, height: 720, isCoarsePointer: false, isRotatedLandscape };
  }
  const isCoarsePointer =
    typeof window.matchMedia === "function"
      ? window.matchMedia("(pointer: coarse)").matches
      : false;
  return {
    width: window.innerWidth,
    height: window.innerHeight,
    isCoarsePointer,
    isRotatedLandscape,
  };
}

function useMenuPresentationMode(isRotatedLandscape: boolean): MenuPresentationMode {
  const [metrics, setMetrics] = useState<MenuViewportMetrics>(() =>
    readViewportMetrics(isRotatedLandscape)
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mqCoarse =
      typeof window.matchMedia === "function" ? window.matchMedia("(pointer: coarse)") : null;
    const update = () => {
      setMetrics({
        width: window.innerWidth,
        height: window.innerHeight,
        isCoarsePointer: mqCoarse?.matches ?? false,
        isRotatedLandscape,
      });
    };
    update();
    window.addEventListener("resize", update);
    const unsubCoarse = subscribeMediaQuery(mqCoarse, update);
    return () => {
      window.removeEventListener("resize", update);
      unsubCoarse();
    };
  }, [isRotatedLandscape]);

  return resolveMenuPresentationMode({
    width: metrics.width,
    height: metrics.height,
    isCoarsePointer: metrics.isCoarsePointer,
    isRotatedLandscape,
  });
}

const MENU_TITLE: Record<Exclude<ActiveMenu, null>, string> = {
  cc: "Subtitles & Captions",
  audio: "Audio & Language",
  servers: "Ad-Free Direct Engines",
  quality: "Video Quality",
  speed: "Playback Speed",
  chapters: "Chapters",
  tools: "Player Settings",
};

const ChaptersMenuList = memo(function ChaptersMenuList({
  chapters,
  activeChapterId,
  clockStore,
  onJumpToChapter,
  onClose,
}: {
  chapters: readonly PlayerChapter[];
  activeChapterId?: string | null;
  clockStore?: PlaybackClockStore;
  onJumpToChapter?: (sec: number) => void;
  onClose: () => void;
}) {
  const subscribe = useCallback(
    (listener: () => void) => (clockStore ? clockStore.subscribeTime(listener) : () => {}),
    [clockStore]
  );
  const getSnapshot = useCallback(
    () =>
      clockStore
        ? (findChapterAt(chapters, clockStore.getCurrentTime())?.id ?? null)
        : (activeChapterId ?? null),
    [clockStore, chapters, activeChapterId]
  );
  const resolvedActiveId = useSyncExternalStore(subscribe, getSnapshot);

  return (
    <div className="space-y-1">
      {chapters.map((ch) => {
        const active = resolvedActiveId === ch.id;
        return (
          <button
            key={ch.id}
            type="button"
            aria-pressed={active}
            onClick={() => {
              onJumpToChapter?.(ch.start);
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
  );
});

const PlayerMenus = memo(function PlayerMenus(props: PlayerMenusProps) {
  const { menu, onClose, isFullscreen, playerContainerRef, fallbackFocusRef } = props;
  const playerContainer = playerContainerRef?.current ?? null;
  const isRotatedLandscape = Boolean(
    typeof HTMLElement !== "undefined" &&
      typeof playerContainer?.closest === "function" &&
      playerContainer.closest(".watch-player--landscape") instanceof HTMLElement
  );
  const presentationMode = useMenuPresentationMode(isRotatedLandscape);
  const dialogRef = useRef<HTMLDivElement>(null);
  const [, setFullscreenTick] = useState(0);
  const [playerHeight, setPlayerHeight] = useState<number | null>(null);

  useOverlayFocusTrap({
    open: menu !== null,
    containerRef: dialogRef,
    fallbackFocusRef,
    contentKey: menu ? `${menu}:${presentationMode}` : null,
  });

  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = () => setFullscreenTick((tick) => tick + 1);
    document.addEventListener("fullscreenchange", sync);
    document.addEventListener("webkitfullscreenchange", sync);
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      document.removeEventListener("webkitfullscreenchange", sync);
    };
  }, [isFullscreen]);

  useEffect(() => {
    if (!menu || presentationMode !== "popover") return;
    const el = playerContainerRef?.current ?? null;
    if (!el) return;
    const syncHeight = () => {
      const h = el.clientHeight;
      if (h > 0) setPlayerHeight(h);
    };
    syncHeight();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncHeight);
    observer.observe(el);
    return () => observer.disconnect();
  }, [menu, presentationMode, playerContainerRef]);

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
              Load .vtt / .srt / .ass
            </button>
          </div>
          <div className="max-h-40 space-y-1 overflow-y-auto pr-0.5">
            <button
              type="button"
              aria-pressed={props.activeTrackUrl === "off"}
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
                aria-pressed={props.activeTrackUrl === "__local__"}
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
                aria-pressed={props.activeTrackUrl === track.url}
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
                No external subtitle track on this stream. You can load a local .vtt, .srt, or .ass above.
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
                  className="flex h-11 w-11 items-center justify-center rounded-full bg-white/10 text-sm font-bold text-white hover:bg-white/20"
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
                  className="flex h-11 w-11 items-center justify-center rounded-full bg-white/10 text-sm font-bold text-white hover:bg-white/20"
                >
                  +
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 text-[12px]">
              <span className="text-white/75">Timing sync</span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  aria-label="Shift subtitles earlier by 50 milliseconds"
                  onClick={() => {
                    if (props.onAdjustSubtitleOffset) {
                      props.onAdjustSubtitleOffset(-0.05);
                    } else {
                      props.onUpdateSubtitles({
                        offset: Math.max(-30, Math.round((props.subtitlesPrefs.offset - 0.05) * 20) / 20),
                      });
                    }
                  }}
                  className="flex min-h-[44px] items-center justify-center rounded-full bg-white/10 px-2.5 text-[11px] font-semibold text-white hover:bg-white/20 sm:min-h-[32px] sm:px-2"
                >
                  −0.05s
                </button>
                <span
                  data-testid="player-subtitle-offset-value"
                  className="tnum w-14 text-center font-semibold text-white"
                >
                  {(props.subtitleOffset ?? props.subtitlesPrefs.offset) >= 0 ? "+" : ""}
                  {(props.subtitleOffset ?? props.subtitlesPrefs.offset).toFixed(2)}s
                </span>
                <button
                  type="button"
                  aria-label="Shift subtitles later by 50 milliseconds"
                  onClick={() => {
                    if (props.onAdjustSubtitleOffset) {
                      props.onAdjustSubtitleOffset(0.05);
                    } else {
                      props.onUpdateSubtitles({
                        offset: Math.min(30, Math.round((props.subtitlesPrefs.offset + 0.05) * 20) / 20),
                      });
                    }
                  }}
                  className="flex min-h-[44px] items-center justify-center rounded-full bg-white/10 px-2.5 text-[11px] font-semibold text-white hover:bg-white/20 sm:min-h-[32px] sm:px-2"
                >
                  +0.05s
                </button>
                <button
                  type="button"
                  aria-label="Reset subtitle timing offset to 0.00s"
                  disabled={Math.abs(props.subtitleOffset ?? props.subtitlesPrefs.offset) < 0.001}
                  onClick={() => {
                    if (props.onResetSubtitleOffset) {
                      props.onResetSubtitleOffset();
                    } else {
                      props.onUpdateSubtitles({ offset: 0 });
                    }
                  }}
                  className="flex min-h-[44px] items-center justify-center rounded-full bg-white/10 px-2.5 text-[11px] font-semibold text-white/90 transition hover:bg-white/20 disabled:opacity-40 sm:min-h-[32px] sm:px-2"
                >
                  Reset
                </button>
              </div>
            </div>

            <div className="pt-1">
              <button
                type="button"
                role="switch"
                aria-checked={Boolean(props.subtitlesPrefs.adaptiveContrast)}
                data-testid="player-subtitle-adaptive-contrast-toggle"
                onClick={() =>
                  props.onUpdateSubtitles({
                    adaptiveContrast: !props.subtitlesPrefs.adaptiveContrast,
                  })
                }
                className={`press flex min-h-[44px] w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left transition ${
                  props.subtitlesPrefs.adaptiveContrast
                    ? "bg-white/14 text-[var(--accent)]"
                    : "bg-white/[0.06] text-white hover:bg-white/12"
                }`}
              >
                <span className="min-w-0">
                  <span className="block truncate text-[12.5px] font-semibold">
                    Adaptive Subtitle Contrast
                  </span>
                  <span className="block truncate text-[10.5px] text-white/55">
                    Subtle shadow boost on bright scenes
                  </span>
                </span>
                <span className="shrink-0 text-[10.5px] font-bold uppercase tracking-wider">
                  {props.subtitlesPrefs.adaptiveContrast ? "On" : "Off"}
                </span>
              </button>
            </div>
          </div>

          {props.onAutoTranslateSubs && props.activeTrackUrl !== "off" && (
            <>
              <div className="my-3 h-px bg-white/10" />
              <div className="mb-2">
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold uppercase tracking-[0.12em] text-white/55">
                    Live Auto-Translate
                  </span>
                  {props.autoTranslateLang && props.onResetTranslatedSubs && (
                    <button
                      type="button"
                      onClick={props.onResetTranslatedSubs}
                      className="rounded-full bg-white/10 px-2 py-0.5 text-[10.5px] font-semibold text-white/85 hover:bg-white/20"
                    >
                      Original
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-3 gap-1">
                  {AUTO_TRANSLATE_LANGUAGES.slice(0, 6).map((langOpt) => {
                    const active = props.autoTranslateLang === langOpt.code;
                    return (
                      <button
                        key={langOpt.code}
                        type="button"
                        disabled={Boolean(props.translatingSubs)}
                        aria-pressed={active}
                        onClick={() => props.onAutoTranslateSubs?.(langOpt.code)}
                        className={`press min-h-[32px] truncate rounded-lg px-2 text-[11px] font-semibold transition ${
                          active
                            ? "bg-[var(--accent)]/24 text-[var(--accent)] ring-1 ring-[var(--accent)]/40"
                            : "bg-white/[0.08] text-white/85 hover:bg-white/16"
                        }`}
                      >
                        {props.translatingSubs && active ? "…" : langOpt.label}
                      </button>
                    );
                  })}
                </div>
                {props.autoTranslateNotice && (
                  <p
                    data-testid="subtitle-translate-notice"
                    className="mt-2 rounded-lg border border-amber-400/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] leading-snug text-amber-200"
                  >
                    {props.autoTranslateNotice}
                  </p>
                )}
              </div>
            </>
          )}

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

      {menu === "audio" && (
        <div className="space-y-3">
          {props.hasBothTracks && props.onSelectLang && (
            <div>
              <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-white/55">
                Language
              </p>
              <div className="space-y-1">
                {(
                  [
                    { id: "sub", label: "Sub — Japanese", hint: "Original Japanese audio with subtitles" },
                    { id: "dub", label: "Dub — English", hint: "English dubbed audio" },
                  ] as const
                ).map((opt) => {
                  const selected = props.lang === opt.id;
                  const switching = props.switchingLang === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={Boolean(props.switchingLang)}
                      onClick={() => {
                        props.onSelectLang?.(opt.id);
                        onClose();
                      }}
                      className={`flex min-h-[44px] w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left transition hover:bg-white/10 disabled:opacity-70 ${
                        selected
                          ? "bg-white/14 font-semibold text-[var(--accent)]"
                          : "text-white"
                      }`}
                    >
                      <span className="min-w-0">
                        <span className="block truncate text-[13px] font-semibold">{opt.label}</span>
                        <span className="block truncate text-[11px] text-white/55">{opt.hint}</span>
                      </span>
                      {switching ? (
                        <span className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-white/25 border-t-[var(--accent)]" />
                      ) : selected ? (
                        <BsCheck2 size={15} className="shrink-0" />
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {props.hasBothTracks &&
            props.onSelectLang &&
            props.audioTracks &&
            props.audioTracks.length > 1 && <div className="h-px bg-white/10" />}

          {props.audioTracks && props.audioTracks.length > 1 && props.onSelectAudioTrack && (
            <div>
              <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-white/55">
                Audio Tracks
              </p>
              <div className="max-h-44 space-y-1 overflow-y-auto pr-0.5">
                {props.audioTracks.map((track) => {
                  const selected = props.activeAudioTrack === track.id;
                  return (
                    <button
                      key={track.id}
                      type="button"
                      onClick={() => {
                        props.onSelectAudioTrack?.(track.id);
                        onClose();
                      }}
                      className={`flex min-h-[40px] w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-[13px] transition hover:bg-white/10 ${
                        selected
                          ? "bg-white/14 font-semibold text-[var(--accent)]"
                          : "text-white"
                      }`}
                    >
                      <span className="min-w-0 truncate">
                        {track.label}
                        {track.lang && track.label.toLowerCase() !== track.lang.toLowerCase() ? (
                          <span className="ml-1.5 text-[11px] uppercase text-white/50">
                            {track.lang}
                          </span>
                        ) : null}
                      </span>
                      {selected && <BsCheck2 size={15} className="shrink-0" />}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {props.audioMastering && props.onToggleAudioMastering && (
            <div>
              {((props.hasBothTracks && props.onSelectLang) ||
                (props.audioTracks && props.audioTracks.length > 1)) && (
                <div className="mb-3 h-px bg-white/10" />
              )}
              <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-white/55">
                Anime Mastering Suite
              </p>
              <div className="space-y-1.5">
                {(
                  [
                    {
                      key: "dialogueClarity",
                      label: "Dialogue Clarity EQ",
                      hint: "85 Hz rumble filter + 2.8 kHz vocal boost",
                    },
                    {
                      key: "lateNightLimiter",
                      label: "Late-Night Limiter",
                      hint: "Audible whispers, tamed explosions & OPs",
                    },
                    {
                      key: "spatialCrossfeed",
                      label: "Headphone Crossfeed",
                      hint: "0.3 ms natural L/R stereo blend",
                    },
                  ] as const
                ).map((item) => {
                  const active = Boolean(props.audioMastering?.[item.key]);
                  return (
                    <button
                      key={item.key}
                      type="button"
                      aria-pressed={active}
                      onClick={() => props.onToggleAudioMastering?.(item.key)}
                      className={`press flex min-h-[44px] w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left transition ${
                        active
                          ? "bg-[var(--accent)]/20 text-[var(--accent)] ring-1 ring-[var(--accent)]/40"
                          : "bg-white/[0.06] text-white hover:bg-white/12"
                      }`}
                    >
                      <span className="min-w-0">
                        <span className="block truncate text-[12.5px] font-semibold">{item.label}</span>
                        <span className="block truncate text-[10.5px] text-white/55">{item.hint}</span>
                      </span>
                      <span className="shrink-0 text-[10.5px] font-bold uppercase tracking-wider">
                        {active ? "On" : "Off"}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {menu === "servers" && props.onSelectServer && (
        <div>
          {props.backupCount > 0 && (
            <p className="mb-2 text-[11.5px] text-[var(--success)]">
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
                  aria-pressed={selected}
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
            aria-pressed={props.selectedLevel === -1}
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
              aria-pressed={props.selectedLevel === lvl.index}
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
                aria-pressed={Math.abs(props.speed - s) < 0.01}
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
        <ChaptersMenuList
          chapters={props.chapters}
          activeChapterId={props.activeChapterId}
          clockStore={props.clockStore}
          onJumpToChapter={props.onJumpToChapter}
          onClose={onClose}
        />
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
            {((props.hasBothTracks && props.onSelectLang) ||
              (props.audioTracks && props.audioTracks.length > 1) ||
              Boolean(props.audioMastering && props.onToggleAudioMastering)) && (
              <button
                type="button"
                onClick={() => props.onSelectMenu("audio")}
                className="press col-span-2 flex min-h-[40px] items-center justify-between rounded-xl bg-white/[0.08] px-3 py-2 text-left text-[12.5px] font-semibold text-white hover:bg-white/14"
              >
                <span className="flex items-center gap-1.5">
                  <BsSoundwave size={14} className="text-[var(--accent)]" />
                  Audio &amp; Mastering
                </span>
                <span className="text-[11.5px] uppercase text-[var(--accent)]">
                  {props.switchingLang
                    ? `Switching…`
                    : props.audioMastering &&
                        (props.audioMastering.dialogueClarity ||
                          props.audioMastering.lateNightLimiter ||
                          props.audioMastering.spatialCrossfeed)
                      ? "Active"
                      : props.lang
                        ? props.lang.toUpperCase()
                        : `${props.audioTracks?.length ?? 0} tracks`}
                </span>
              </button>
            )}
            {props.chapters && props.chapters.length > 0 && (
              <button
                type="button"
                onClick={() => props.onSelectMenu("chapters")}
                className="press col-span-2 flex min-h-[44px] items-center justify-between rounded-xl bg-white/[0.08] px-3 py-2 text-left text-[12.5px] font-semibold text-white hover:bg-white/14"
              >
                <span className="flex items-center gap-1.5">
                  <BsListUl size={14} className="text-[var(--accent)]" />
                  Chapters
                </span>
                <span className="text-[11.5px] text-white/60">{props.chapters.length} sections</span>
              </button>
            )}
            {props.onSelectServer && (
              <button
                type="button"
                onClick={() => props.onSelectMenu("servers")}
                className="press col-span-2 flex min-h-[44px] items-center justify-between rounded-xl bg-white/[0.08] px-3 py-2 text-left text-[12.5px] font-semibold text-white hover:bg-white/14"
              >
                <span className="flex items-center gap-1.5">
                  <BsHddStack size={14} className="text-[var(--accent)]" />
                  Streaming Server
                </span>
                <span className="text-[11.5px] text-white/60">
                  {props.serverMode === "auto" ? "Auto" : props.sourceId ?? "Custom"}
                </span>
              </button>
            )}
          </div>

          {/* YouTube Playback Toggles: Autoplay, Stable Volume, Ambient Mode, Loop Video */}
          <div
            className={`grid gap-1.5 ${
              props.onToggleAutoNext && typeof props.autoNext === "boolean" ? "grid-cols-2" : "grid-cols-3"
            }`}
          >
            {props.onToggleAutoNext && typeof props.autoNext === "boolean" && (
              <button
                type="button"
                onClick={props.onToggleAutoNext}
                aria-pressed={props.autoNext}
                className={`press flex min-h-[44px] flex-col items-center justify-center gap-0.5 rounded-xl px-2 py-1.5 text-[11px] font-semibold transition ${
                  props.autoNext
                    ? "bg-[var(--accent)]/22 text-[var(--accent)] ring-1 ring-[var(--accent)]/40"
                    : "bg-white/[0.08] text-white/85 hover:bg-white/15"
                }`}
              >
                <BsPlayCircle size={13} />
                <span>Autoplay</span>
              </button>
            )}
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

          {/* Theater Mode, Miniplayer & Picture-in-Picture quick switches (great on mobile too) */}
          {(props.onToggleTheater ||
            props.onToggleMiniplayer ||
            (props.pipSupported && props.onTogglePip)) && (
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
              {props.pipSupported && props.onTogglePip && (
                <button
                  type="button"
                  onClick={() => {
                    props.onTogglePip?.();
                    onClose();
                  }}
                  aria-pressed={Boolean(props.isPip)}
                  className={`press flex min-h-[38px] items-center justify-center gap-1.5 rounded-xl px-2.5 text-[11.5px] font-semibold transition ${
                    props.onToggleTheater && props.onToggleMiniplayer ? "col-span-2" : ""
                  } ${
                    props.isPip
                      ? "bg-[var(--accent)]/22 text-[var(--accent)] ring-1 ring-[var(--accent)]/40"
                      : "bg-white/[0.08] text-white/85 hover:bg-white/15"
                  }`}
                >
                  <BsPip size={12} />
                  <span>Picture-in-Picture</span>
                </button>
              )}
            </div>
          )}

          {/* Perceptual Safety, Hype Heatmap & Liquid Watch Party */}
          {(props.onToggleFlashGuard || props.onToggleHypeHeatmap || props.onOpenWatchParty) && (
            <div className="grid grid-cols-2 gap-1.5">
              {props.onToggleFlashGuard && (
                <button
                  type="button"
                  onClick={props.onToggleFlashGuard}
                  aria-pressed={Boolean(props.flashGuard)}
                  className={`press flex min-h-[38px] items-center justify-between rounded-xl px-2.5 text-[11.5px] font-semibold transition ${
                    props.flashGuard
                      ? "bg-[var(--accent)]/22 text-[var(--accent)] ring-1 ring-[var(--accent)]/40"
                      : "bg-white/[0.08] text-white/85 hover:bg-white/15"
                  }`}
                >
                  <span>Flash Guard</span>
                  <span className="text-[10.5px] uppercase tracking-wider opacity-85">
                    {props.flashGuard ? "On" : "Off"}
                  </span>
                </button>
              )}
              {props.onToggleHypeHeatmap && (
                <button
                  type="button"
                  onClick={props.onToggleHypeHeatmap}
                  aria-pressed={Boolean(props.hypeHeatmap)}
                  className={`press flex min-h-[38px] items-center justify-between rounded-xl px-2.5 text-[11.5px] font-semibold transition ${
                    props.hypeHeatmap
                      ? "bg-[var(--accent)]/22 text-[var(--accent)] ring-1 ring-[var(--accent)]/40"
                      : "bg-white/[0.08] text-white/85 hover:bg-white/15"
                  }`}
                >
                  <span>Hype Curve</span>
                  <span className="text-[10.5px] uppercase tracking-wider opacity-85">
                    {props.hypeHeatmap ? "On" : "Off"}
                  </span>
                </button>
              )}
              {props.onOpenWatchParty && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    props.onOpenWatchParty?.();
                  }}
                  aria-pressed={Boolean(props.watchPartyActive)}
                  className={`press col-span-2 flex min-h-[38px] items-center justify-between rounded-xl px-3 text-[12px] font-semibold transition ${
                    props.watchPartyActive
                      ? "bg-[var(--accent)]/22 text-[var(--accent)] ring-1 ring-[var(--accent)]/40"
                      : "bg-white/[0.08] text-white/90 hover:bg-white/15"
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <span>Liquid Watch Party</span>
                    {(props.watchPartyUnreadCount ?? 0) > 0 && (
                      <span className="wave-c-unread-badge">
                        {props.watchPartyUnreadCount}
                      </span>
                    )}
                  </span>
                  <span className="text-[10.5px] uppercase tracking-wider opacity-85">
                    {props.watchPartyActive ? "Live" : "Open"}
                  </span>
                </button>
              )}
            </div>
          )}

          {/* Skip & Auto-Skip Controls */}
          {props.playbackPrefs && props.onUpdatePlayback && (
            <div>
              <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-white/55">
                <BsSkipForwardFill size={11} />
                <span>Skip &amp; Auto-Skip</span>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    props.onUpdatePlayback?.({ showSkipButtons: !props.playbackPrefs?.showSkipButtons })
                  }
                  aria-pressed={props.playbackPrefs.showSkipButtons}
                  className={`press flex min-h-[38px] items-center justify-between rounded-xl px-2.5 text-[11.5px] font-semibold transition ${
                    props.playbackPrefs.showSkipButtons
                      ? "bg-[var(--accent)]/22 text-[var(--accent)] ring-1 ring-[var(--accent)]/40"
                      : "bg-white/[0.08] text-white/85 hover:bg-white/15"
                  }`}
                >
                  <span>Skip Buttons</span>
                  <span className="text-[10.5px] uppercase tracking-wider opacity-85">
                    {props.playbackPrefs.showSkipButtons ? "On" : "Off"}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    props.onUpdatePlayback?.({ autoSkipIntro: !props.playbackPrefs?.autoSkipIntro })
                  }
                  aria-pressed={props.playbackPrefs.autoSkipIntro}
                  className={`press flex min-h-[38px] items-center justify-between rounded-xl px-2.5 text-[11.5px] font-semibold transition ${
                    props.playbackPrefs.autoSkipIntro
                      ? "bg-amber-400/20 text-amber-200 ring-1 ring-amber-300/40"
                      : "bg-white/[0.08] text-white/85 hover:bg-white/15"
                  }`}
                >
                  <span>Auto Intro</span>
                  <span className="text-[10.5px] uppercase tracking-wider opacity-85">
                    {props.playbackPrefs.autoSkipIntro ? "On" : "Off"}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    props.onUpdatePlayback?.({ autoSkipOutro: !props.playbackPrefs?.autoSkipOutro })
                  }
                  aria-pressed={props.playbackPrefs.autoSkipOutro}
                  className={`press flex min-h-[38px] items-center justify-between rounded-xl px-2.5 text-[11.5px] font-semibold transition ${
                    props.playbackPrefs.autoSkipOutro
                      ? "bg-violet-400/20 text-violet-200 ring-1 ring-violet-300/40"
                      : "bg-white/[0.08] text-white/85 hover:bg-white/15"
                  }`}
                >
                  <span>Auto Outro</span>
                  <span className="text-[10.5px] uppercase tracking-wider opacity-85">
                    {props.playbackPrefs.autoSkipOutro ? "On" : "Off"}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    props.onUpdatePlayback?.({ autoSkipRecap: !props.playbackPrefs?.autoSkipRecap })
                  }
                  aria-pressed={props.playbackPrefs.autoSkipRecap}
                  className={`press flex min-h-[38px] items-center justify-between rounded-xl px-2.5 text-[11.5px] font-semibold transition ${
                    props.playbackPrefs.autoSkipRecap
                      ? "bg-emerald-400/20 text-emerald-200 ring-1 ring-emerald-300/40"
                      : "bg-white/[0.08] text-white/85 hover:bg-white/15"
                  }`}
                >
                  <span>Auto Recap</span>
                  <span className="text-[10.5px] uppercase tracking-wider opacity-85">
                    {props.playbackPrefs.autoSkipRecap ? "On" : "Off"}
                  </span>
                </button>
              </div>
            </div>
          )}

          {/* Audio Volume Boost */}
          <div>
            <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-white/55">
              <BsSoundwave size={12} />
              <span>Audio Boost</span>
            </div>
            <div
              role="group"
              aria-label="Audio Boost"
              className="liquid-segmented liquid-segmented--light liquid-segmented--sm liquid-segmented--fill"
            >
              {([1, 1.5, 2] as const).map((boost) => (
                <button
                  key={boost}
                  type="button"
                  aria-pressed={props.audioBoost === boost}
                  onClick={() => props.onChangeAudioBoost(boost)}
                  className="press liquid-segment"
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
            <div
              role="group"
              aria-label="Screen Fit"
              className="liquid-segmented liquid-segmented--light liquid-segmented--sm liquid-segmented--fill"
            >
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
                  aria-pressed={props.fitMode === opt.id}
                  onClick={() => props.onChangeFitMode(opt.id)}
                  className="press liquid-segment"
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
              <PlayerSleepBadge
                sleepTimer={props.sleepTimer}
                sleepEndsAt={props.sleepEndsAt}
                variant="menu"
              />
            </div>
            <div
              role="group"
              aria-label="Sleep Timer"
              className="liquid-segmented liquid-segmented--light liquid-segmented--sm liquid-segmented--fill"
            >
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
                  aria-pressed={props.sleepTimer === opt.id}
                  onClick={() => props.onChangeSleepTimer(opt.id)}
                  className="press liquid-segment"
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
            <div
              role="group"
              aria-label="Picture Profile"
              className="liquid-segmented liquid-segmented--light liquid-segmented--sm liquid-segmented--fill"
            >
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
                  aria-pressed={props.colorProfile === opt.id}
                  onClick={() => props.onChangeColorProfile(opt.id)}
                  className="press liquid-segment"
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
                aria-pressed={props.abLoop.a !== null}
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
                title="Previous frame (,)"
                className="press flex min-h-[40px] items-center justify-center gap-1 rounded-xl bg-white/[0.09] px-2 text-[11.5px] font-semibold text-white hover:bg-white/16"
              >
                <BsSkipBackwardFill size={10} />
                −1f
              </button>
              <button
                type="button"
                onClick={() => props.onStepFrame(1)}
                aria-label="Step forward 1 frame"
                title="Next frame (.)"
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
            <div className="flex items-stretch gap-1">
              <button
                type="button"
                onClick={() => {
                  props.onScreenshot();
                  onClose();
                }}
                title="Capture screenshot (Shift+S)"
                className="press flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-xl bg-white/[0.09] px-2.5 text-[12px] font-semibold text-white hover:bg-white/16"
              >
                <BsCamera size={13} />
                Screenshot
              </button>
              {props.onToggleScreenshotBurnSubs && (
                <button
                  type="button"
                  onClick={props.onToggleScreenshotBurnSubs}
                  aria-pressed={Boolean(props.screenshotBurnSubs)}
                  aria-label="Burn subtitles into screenshot"
                  title={
                    props.screenshotBurnSubs
                      ? "Subtitles burned into screenshot (click to disable)"
                      : "Raw video screenshot (click to burn subtitles)"
                  }
                  className={`press flex h-[40px] w-9 shrink-0 items-center justify-center rounded-xl transition ${
                    props.screenshotBurnSubs
                      ? "bg-[var(--accent)]/22 text-[var(--accent)] ring-1 ring-[var(--accent)]/40"
                      : "bg-white/[0.09] text-white/65 hover:bg-white/16 hover:text-white"
                  }`}
                >
                  {props.screenshotBurnSubs ? <BsBadgeCcFill size={14} /> : <BsBadgeCc size={14} />}
                </button>
              )}
            </div>
            <button
              type="button"
              aria-pressed={props.pinControls}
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
              aria-pressed={props.showStats}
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
            {props.onOpenImmersionStudio && (
              <button
                type="button"
                data-testid="open-immersion-studio-btn"
                onClick={() => {
                  onClose();
                  props.onOpenImmersionStudio?.();
                }}
                className="press flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl bg-white/[0.09] px-3 text-[12px] font-semibold text-white hover:bg-white/16"
              >
                Immersion Studio
              </button>
            )}
            {props.onOpenSpoilerSafeRecap && (
              <button
                type="button"
                data-testid="open-recap-sheet-btn"
                onClick={() => {
                  onClose();
                  props.onOpenSpoilerSafeRecap?.();
                }}
                className="press flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl bg-white/[0.09] px-3 text-[12px] font-semibold text-white hover:bg-white/16"
              >
                Recap &amp; Cast
              </button>
            )}
            {props.onOpenTranslateFrame && (
              <button
                type="button"
                data-testid="open-sign-lens-btn"
                onClick={() => {
                  onClose();
                  props.onOpenTranslateFrame?.();
                }}
                className="press col-span-2 flex min-h-[38px] items-center justify-center gap-1.5 rounded-xl bg-sky-500/15 px-3 text-[12px] font-semibold text-sky-100 ring-1 ring-sky-400/30 hover:bg-sky-500/25"
              >
                AI Sign Lens · Translate Frame
              </button>
            )}
            {props.onOpenQuoteCardMaker && (
              <button
                type="button"
                data-testid="open-quote-card-btn"
                onClick={() => {
                  onClose();
                  props.onOpenQuoteCardMaker?.();
                }}
                className="press flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl bg-white/[0.09] px-3 text-[12px] font-semibold text-white hover:bg-white/16"
              >
                Quote Card
              </button>
            )}
            {props.onToggleAudioOnlyMode && (
              <button
                type="button"
                data-testid="toggle-audio-only-btn"
                aria-pressed={Boolean(props.audioOnlyMode)}
                onClick={() => {
                  props.onToggleAudioOnlyMode?.();
                  onClose();
                }}
                className={`press flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl px-3 text-[12px] font-semibold transition ${
                  props.audioOnlyMode
                    ? "bg-[var(--accent)]/22 text-[var(--accent)] ring-1 ring-[var(--accent)]/40"
                    : "bg-white/[0.09] text-white hover:bg-white/16"
                }`}
              >
                {props.audioOnlyMode ? "Audio-Only: On" : "Audio-Only"}
              </button>
            )}
            {props.onOpenCompanionRemote && (
              <button
                type="button"
                data-testid="open-companion-remote-btn"
                onClick={() => {
                  onClose();
                  props.onOpenCompanionRemote?.();
                }}
                className="press flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl bg-white/[0.09] px-3 text-[12px] font-semibold text-white hover:bg-white/16"
              >
                TV Remote
              </button>
            )}
            {props.onPromptRemotePlayback && props.remotePlaybackLabel && (
              <button
                type="button"
                data-testid="prompt-remote-playback-btn"
                onClick={() => {
                  onClose();
                  props.onPromptRemotePlayback?.();
                }}
                className="press flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl bg-white/[0.09] px-3 text-[12px] font-semibold text-white hover:bg-white/16"
              >
                {props.remotePlaybackLabel}
              </button>
            )}
            {props.onLaunchNativeAndroidPlayer && (
              <button
                type="button"
                data-testid="native-android-zerocopy-btn"
                onClick={() => {
                  onClose();
                  props.onLaunchNativeAndroidPlayer?.();
                }}
                className="press col-span-2 flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl border border-indigo-400/25 bg-indigo-500/15 px-3 text-[12px] font-semibold text-indigo-100 hover:bg-indigo-500/25"
              >
                Zero-Copy Fullscreen (Native HyperRes-2×)
              </button>
            )}
            {props.onOpenExternalPlayer && (
              <div className="col-span-2 rounded-xl border border-white/10 bg-white/[0.05] p-2.5">
                <p className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-[0.12em] text-white/55">
                  Open in External Player (Android)
                </p>
                <div className="grid grid-cols-4 gap-1.5">
                  {(
                    [
                      { pkg: "is.xyz.mpv", label: "MPV" },
                      { pkg: "org.videolan.vlc", label: "VLC" },
                      { pkg: "com.mxtech.videoplayer.ad", label: "MX" },
                      { pkg: "", label: "Other" },
                    ] as const
                  ).map((player) => (
                    <button
                      key={player.label}
                      type="button"
                      data-testid={`external-player-${player.label.toLowerCase()}`}
                      onClick={() => {
                        onClose();
                        props.onOpenExternalPlayer?.(player.pkg);
                      }}
                      className="press min-h-[34px] rounded-lg bg-white/10 px-2 text-[11px] font-semibold text-white hover:bg-white/20"
                    >
                      {player.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {props.onChangeAnime4kPreset && props.onChangeAnime4kSplit && (
              <div className="col-span-2 pt-1">
                <Suspense
                  fallback={
                    <div className="rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-[11px] text-white/60">
                      Loading Anime4K controls…
                    </div>
                  }
                >
                  <Anime4KControls
                    preset={props.anime4kPreset ?? "off"}
                    onChangePreset={props.onChangeAnime4kPreset}
                    splitPosition={props.anime4kSplit ?? 0}
                    onChangeSplitPosition={props.onChangeAnime4kSplit}
                    backend={props.anime4kBackend ?? "noop"}
                    tainted={Boolean(props.anime4kTainted)}
                    contextLost={Boolean(props.anime4kContextLost)}
                    thermalThrottled={Boolean(props.anime4kThermalThrottled)}
                    loupeEnabled={Boolean(props.anime4kLoupeEnabled)}
                    onToggleLoupe={props.onToggleAnime4kLoupe}
                    presetSource={props.anime4kPresetSource}
                    hasPerAnimeOverride={Boolean(props.anime4kHasPerAnimeOverride)}
                    canSavePerAnime={Boolean(props.anime4kCanSavePerAnime)}
                    onTogglePerAnimeOverride={props.onToggleAnime4kPerAnimeOverride}
                    srcHeight={props.anime4kSrcHeight}
                    outHeight={props.anime4kOutHeight}
                    frameTimeMs={props.anime4kFrameTimeMs}
                    drsBypassed={Boolean(props.anime4kDrsBypassed)}
                    drsScaled={Boolean(props.anime4kDrsScaled)}
                    scaleRegime={props.anime4kScaleRegime}
                    effectivePreset={props.anime4kEffectivePreset}
                  />
                </Suspense>
              </div>
            )}
            <button
              type="button"
              data-testid="player-shortcuts-btn"
              onClick={() => {
                onClose();
                props.onShowShortcuts();
              }}
              className="press col-span-2 hidden min-h-[38px] items-center justify-center gap-1.5 rounded-xl bg-white/[0.06] px-3 text-[11.5px] font-semibold text-white/80 hover:bg-white/14 hover:text-white [@media(hover:hover)_and_(pointer:fine)]:flex"
            >
              <BsKeyboard size={13} />
              Keyboard Shortcuts (?)
            </button>
          </div>
        </div>
      )}
    </>
  );

  // Short viewports (<=520px), coarse-pointer landscape, and CSS-rotated
  // .watch-player--landscape fallback: portal a height-safe right-aligned side
  // drawer so tall lists scroll cleanly with a persistent close header and
  // leave the left side of the video visible.
  if (presentationMode === "drawer" && typeof document !== "undefined") {
    const portalTarget = resolveMenuPortalTarget(document, playerContainer);
    if (!portalTarget) return null;
    const isScopedContainer = portalTarget !== document.body;
    const overlayPos = isScopedContainer ? "absolute inset-0" : "fixed inset-0";
    return createPortal(
      <div
        data-player-overlay="true"
        className={`liquid-dialog-backdrop ${overlayPos} z-[90] flex justify-end`}
        onClick={onClose}
        role="presentation"
      >
        <div
          ref={dialogRef}
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-label={MENU_TITLE[menu]}
          data-menu-presentation="drawer"
          onClick={(e) => e.stopPropagation()}
          className="glass-strong liquid-player-menu flex h-full max-h-full w-[min(320px,85%)] max-w-full flex-col rounded-none border-l border-white/18 pl-4 pr-[max(1rem,var(--player-safe-right,env(safe-area-inset-right,0px)))] pt-[max(0.75rem,var(--player-safe-top,env(safe-area-inset-top,0px)))] pb-[max(0.75rem,var(--player-safe-bottom,env(safe-area-inset-bottom,0px)))] shadow-[-18px_0_50px_rgba(0,0,0,0.75)]"
        >
          <div className="mb-2.5 flex shrink-0 items-center justify-between gap-2">
            <h3 className="text-[14px] font-bold tracking-[-0.01em] text-[var(--ink)]">
              {MENU_TITLE[menu]}
            </h3>
            <button
              type="button"
              onClick={onClose}
              aria-label={`Close ${MENU_TITLE[menu]}`}
              className="press flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20"
            >
              <BsX size={20} />
            </button>
          </div>
          <div className="liquid-surface-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain !p-0 pb-1">{content}</div>
        </div>
      </div>,
      portalTarget
    );
  }

  // Portrait narrow screens (<640px): portal an unclipped bottom sheet into the
  // active fullscreen element, rotated player wrapper, or document.body.
  if (presentationMode === "sheet" && typeof document !== "undefined") {
    const portalTarget = resolveMenuPortalTarget(document, playerContainer);
    if (!portalTarget) return null;
    const isScopedContainer = portalTarget !== document.body;
    const overlayPos = isScopedContainer ? "absolute inset-0" : "fixed inset-0";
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
          aria-label={MENU_TITLE[menu]}
          data-menu-presentation="sheet"
          onClick={(e) => e.stopPropagation()}
          className="player-mobile-sheet glass-strong liquid-sheet liquid-player-menu flex max-h-[85dvh] w-full max-w-lg flex-col rounded-t-[26px] border-t border-white/18 shadow-[0_-18px_50px_rgba(0,0,0,0.75)]"
        >
          <div className="mx-auto mb-3 h-1 w-10 shrink-0 rounded-full bg-white/25" aria-hidden="true" />
          <div className="mb-3 flex shrink-0 items-center justify-between gap-2">
            <h3 className="text-[14px] font-bold tracking-[-0.01em] text-white">
              {MENU_TITLE[menu]}
            </h3>
            <button
              type="button"
              onClick={onClose}
              aria-label={`Close ${MENU_TITLE[menu]}`}
              className="press flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20"
            >
              <BsX size={20} />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-1">{content}</div>
        </div>
      </div>,
      portalTarget
    );
  }

  // Tall fine-pointer viewports: crisp anchored glass popover bounded to the
  // player frame height so embedded short players never clip the header.
  const widthClass =
    menu === "tools"
      ? "w-[320px]"
      : menu === "cc"
        ? "w-[295px]"
        : menu === "servers" || menu === "chapters"
          ? "w-[270px]"
          : menu === "audio"
            ? "w-[260px]"
            : menu === "speed"
              ? "w-[235px]"
              : "w-[190px]";

  const popoverMaxHeight =
    playerHeight && playerHeight > 0 ? `${Math.max(140, playerHeight - 116)}px` : "calc(100% - 116px)";

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-label={MENU_TITLE[menu]}
      data-menu-presentation="popover"
      data-player-overlay="true"
      onClick={(e) => e.stopPropagation()}
      style={{ maxHeight: popoverMaxHeight }}
      className={`player-desktop-popover glass-strong liquid-popover liquid-player-menu absolute bottom-24 right-3 z-[50] flex flex-col ${widthClass} p-3.5 shadow-[0_20px_50px_rgba(0,0,0,0.72)] sm:bottom-[104px] sm:right-6`}
    >
      <div className="mb-2.5 flex shrink-0 items-center justify-between gap-2">
        <p className="text-[11.5px] font-bold tracking-[0.03em] text-white/75">{MENU_TITLE[menu]}</p>
        <button
          type="button"
          onClick={onClose}
          aria-label={`Close ${MENU_TITLE[menu]}`}
          className="-mr-1.5 -my-1.5 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-white/60 hover:bg-white/12 hover:text-white"
        >
          <BsX size={16} />
        </button>
      </div>
      <div className="liquid-surface-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain !p-0">{content}</div>
    </div>
  );
});

export default PlayerMenus;
