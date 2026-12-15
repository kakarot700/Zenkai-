// ─────────────────────────────────────────────────────────────
//  Otaku Own Player — Cinema-Grade Liquid Glass HLS Video Player
//
//  Zero third-party iframes, zero ad scripts, zero popups, zero clutter.
//  - Edge-to-edge cinema scrims (no heavy box blocking the picture)
//  - Smart persistent controls: never vanishes while hovered, focused, or using menus
//  - Bulletproof playback: extensionless HLS support, startup & stall watchdogs,
//    automatic relay failover, muted autoplay fallback with 1-tap unmute
//  - Broadcast-grade safe-text WebVTT subtitles with italic narration support,
//    vector stroke outlines, container-responsive sizing, and local .vtt/.srt upload
//  - Built-in in-player Server Switcher, +85s Anime OP Skip, Hold-to-2× speed,
//    cumulative double-tap seek, Prev/Next episode buttons, and mobile Screen Lock
// ─────────────────────────────────────────────────────────────

import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import type HlsType from "hls.js";
import {
  BsArrowCounterclockwise,
  BsArrowClockwise,
  BsArrowRepeat,
  BsBadgeCc,
  BsBadgeCcFill,
  BsBarChartLine,
  BsBrightnessAltHigh,
  BsBrightnessHighFill,
  BsCheck2,
  BsChevronRight,
  BsClipboard,
  BsFastForwardFill,
  BsFullscreen,
  BsFullscreenExit,
  BsHddStack,
  BsAspectRatio,
  BsKeyboard,
  BsLink45Deg,
  BsLockFill,
  BsMoonStarsFill,
  BsPauseFill,
  BsPip,
  BsPlayFill,
  BsSkipEndFill,
  BsSkipForwardFill,
  BsSkipStartFill,
  BsSliders,
  BsSpeedometer2,
  BsUnlockFill,
  BsVolumeMuteFill,
  BsVolumeUpFill,
  BsWindowStack,
  BsX,
} from "react-icons/bs";
import { apiUrl, isCrossOriginApi } from "@/lib/apiOrigin";
import { hostNeedsRelay, markHostNeedsRelay } from "@/lib/directStream";
import { saveBlob } from "@/lib/download";
import { isProgressiveVideoUrl, type SkipSpan } from "@/lib/nativeSource";
import { isCapacitorAndroid, type RuntimeWindowLike } from "@/lib/pwa";
import {
  activeCueObjectsAt,
  parseVttCues,
  pickSubtitleTrack,
  type VttCue,
} from "@/lib/subtitles";
import usePlayerSettings, {
  getResumeTime,
  saveResumeTime,
  subtitleBoxStyle,
} from "@/lib/playerSettings";
import { formatClock } from "@/lib/clip";
import {
  YOUTUBE_SPEED_STEPS,
  buildPlayerChapters,
  buildTimestampedWatchUrl,
  clampPlaybackSpeed,
  computeFineScrubRatio,
  findChapterAt,
  formatBitrateMbps,
  formatFrameDropSummary,
} from "@/lib/youtubePlayerLogic";
import PlayerMenus, {
  type AbLoopState,
  type ActiveMenu,
  type CinemaColorProfile,
  type QualityLevelOption,
  type SleepTimerOption,
  type VideoFitMode,
} from "@/components/player/PlayerMenus";

let hlsModulePromise: Promise<typeof import("hls.js")> | null = null;

/** Eagerly warm the hls.js chunk in parallel with stream discovery. */
export function preloadHlsEngine(): Promise<typeof import("hls.js")> {
  if (!hlsModulePromise) {
    hlsModulePromise = import("hls.js");
  }
  return hlsModulePromise;
}

export interface NativePlayerProps {
  playlist: string;
  tracks: { url: string; label: string }[];
  title: string;
  subtitleMeta?: string;
  lang?: "sub" | "dub";
  episodeKey?: string;
  sourceId?: string;
  sourceLabel?: string;
  /** Number of verified hot-standby backup engines ready for instant failover */
  backupCount?: number;
  /** Optional timestamp (seconds) to seek immediately upon hot-standby failover */
  initialTime?: number;
  serverMode?: string;
  onSelectServer?: (serverId: string) => void;
  poster?: string | null;
  banner?: string | null;
  intro?: SkipSpan | null;
  outro?: SkipSpan | null;
  /** Route through `/api/media` on request #1 for hotlink-gated CDNs */
  preferRelay?: boolean;
  isFullscreen?: boolean;
  onToggleFullscreen?: () => void;
  isTheater?: boolean;
  onToggleTheater?: () => void;
  isMiniplayer?: boolean;
  onToggleMiniplayer?: () => void;
  autoNext?: boolean;
  onToggleAutoNext?: () => void;
  ambientMode?: boolean;
  onToggleAmbientMode?: () => void;
  hasPrev?: boolean;
  hasNext?: boolean;
  onPrevEpisode?: () => void;
  onNextEpisode?: () => void;
  onPlayback: () => void;
  onProgress?: (seconds: number, duration: number) => void;
  onEnded: () => void;
  /** The playlist could not be played even after relay + recovery retries */
  onFatal: (resumeAtSec?: number) => void;
}

const SPEED_STEPS = YOUTUBE_SPEED_STEPS;
const DESKTOP_IDLE_MS = 6_000;
const TOUCH_IDLE_MS = 8_500;
const LEAVE_HIDE_MS = 1_600;
const MAX_LOCAL_SUB_BYTES = 2 * 1024 * 1024;

const relayedPlaylist = (url: string): string => apiUrl(`/api/media?pl=1&u=${encodeURIComponent(url)}`);
const relayedAsset = (url: string): string => apiUrl(`/api/media?u=${encodeURIComponent(url)}`);
const isSafeHttps = (url: string): boolean => /^https:\/\//i.test(url.trim());
const isCoarsePointer = (): boolean =>
  typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;

export default function NativePlayer({
  playlist,
  tracks,
  title,
  subtitleMeta,
  lang = "sub",
  episodeKey = "",
  sourceId,
  sourceLabel,
  backupCount = 0,
  initialTime = 0,
  serverMode = "auto",
  onSelectServer,
  poster,
  banner,
  intro,
  outro,
  preferRelay = false,
  isFullscreen = false,
  onToggleFullscreen,
  isTheater = false,
  onToggleTheater,
  isMiniplayer = false,
  onToggleMiniplayer,
  autoNext,
  onToggleAutoNext,
  ambientMode = true,
  onToggleAmbientMode,
  hasPrev = false,
  hasNext = false,
  onPrevEpisode,
  onNextEpisode,
  onPlayback,
  onProgress,
  onEnded,
  onFatal,
}: NativePlayerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<HlsType | null>(null);
  const progressRef = useRef<HTMLDivElement>(null);
  const subInputRef = useRef<HTMLInputElement>(null);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const compressorNodeRef = useRef<DynamicsCompressorNode | null>(null);

  const hideTimerRef = useRef<number | null>(null);
  const leaveTimerRef = useRef<number | null>(null);
  const seekFeedbackTimerRef = useRef<number | null>(null);
  const tapTimerRef = useRef<number | null>(null);
  const holdTimerRef = useRef<number | null>(null);
  const holdActiveRef = useRef(false);
  const preHoldSpeedRef = useRef(1);
  const suppressNextClickRef = useRef(false);
  const swipeStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    side: "left" | "right" | null;
    startVal: number;
    active: boolean;
  } | null>(null);

  const hoveringControlsRef = useRef(false);
  const focusedControlsRef = useRef(false);
  const lastTapRef = useRef<{ at: number; side: "left" | "center" | "right"; accum: number }>({
    at: 0,
    side: "center",
    accum: 0,
  });
  const autoSkippedRef = useRef<{ intro: boolean; outro: boolean }>({ intro: false, outro: false });
  const resumedRef = useRef(false);
  const onFatalRef = useRef(onFatal);
  onFatalRef.current = onFatal;
  const onProgressRef = useRef(onProgress);
  onProgressRef.current = onProgress;
  const hasPlayedFrameRef = useRef(false);

  const subtitlesPrefs = usePlayerSettings((s) => s.subtitles);
  const playbackPrefs = usePlayerSettings((s) => s.playback);
  const setSubtitlesPrefs = usePlayerSettings((s) => s.setSubtitles);
  const applySubtitlePreset = usePlayerSettings((s) => s.applySubtitlePreset);

  const [playing, setPlaying] = useState(false);
  const [hasFirstFrame, setHasFirstFrame] = useState(false);
  const [buffering, setBuffering] = useState(true);
  const [longBuffering, setLongBuffering] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [showRemaining, setShowRemaining] = useState(false);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [mutedByPolicy, setMutedByPolicy] = useState(false);
  const [speed, setSpeed] = useState<number>(playbackPrefs.defaultSpeed);
  const [holdBoost, setHoldBoost] = useState(false);
  const [levels, setLevels] = useState<QualityLevelOption[]>([]);
  const [selectedLevel, setSelectedLevel] = useState<number>(-1);
  const [activeHeight, setActiveHeight] = useState<number | null>(null);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [pinControls, setPinControls] = useState(false);
  const [locked, setLocked] = useState(false);
  const [lockHint, setLockHint] = useState(false);
  const [menu, setMenu] = useState<ActiveMenu>(null);
  const [hoverTime, setHoverTime] = useState<{ pct: number; sec: number; chapter?: string } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [seekBadge, setSeekBadge] = useState<{ text: string; side: "left" | "right" | "center" } | null>(null);
  const [skipPrompt, setSkipPrompt] = useState<{ label: string; to: number } | null>(null);
  const [pipSupported, setPipSupported] = useState(false);
  const [customSubTrack, setCustomSubTrack] = useState<{ label: string; cues: VttCue[] } | null>(null);

  // Advanced cinema & YouTube-grade player features
  const [audioBoost, setAudioBoost] = useState<1 | 1.5 | 2>(1);
  const [stableVolume, setStableVolume] = useState(false);
  const [loopVideo, setLoopVideo] = useState(false);
  const [localAmbient, setLocalAmbient] = useState(ambientMode);
  const [ambientRgb, setAmbientRgb] = useState<string | null>(null);
  const [fitMode, setFitMode] = useState<VideoFitMode>("contain");
  const [colorProfile, setColorProfile] = useState<CinemaColorProfile>("standard");
  const [abLoop, setAbLoop] = useState<AbLoopState>({ a: null, b: null });
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [brightness, setBrightness] = useState(1);
  const [swipeHud, setSwipeHud] = useState<{ kind: "brightness" | "volume"; pct: number } | null>(null);
  const [sleepTimer, setSleepTimer] = useState<SleepTimerOption>("off");
  const [sleepEndsAt, setSleepEndsAt] = useState<number | null>(null);
  const [sleepTick, setSleepTick] = useState(0);
  const [showStats, setShowStats] = useState(false);
  const [statsTick, setStatsTick] = useState(0);
  const [rippleSeek, setRippleSeek] = useState<{ side: "left" | "right"; accum: number; key: number } | null>(null);
  const [bezelFlash, setBezelFlash] = useState<{ kind: "play" | "pause" | "mute" | "unmute"; key: number } | null>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  const [fineScrubbing, setFineScrubbing] = useState(false);
  const scrubAnchorRef = useRef<{ ratio: number; startY: number } | null>(null);
  const rippleTimerRef = useRef<number | null>(null);
  const bezelTimerRef = useRef<number | null>(null);

  const effectiveAmbient = onToggleAmbientMode ? ambientMode : localAmbient;
  const toggleAmbient = useCallback(() => {
    if (onToggleAmbientMode) {
      onToggleAmbientMode();
    } else {
      setLocalAmbient((v) => !v);
    }
  }, [onToggleAmbientMode]);

  const abLoopRef = useRef(abLoop);
  abLoopRef.current = abLoop;

  const chapters = useMemo(
    () => buildPlayerChapters(duration, intro, outro),
    [duration, intro, outro]
  );
  const activeChapter = useMemo(
    () => findChapterAt(chapters, currentTime),
    [chapters, currentTime]
  );

  const safeTracks = useMemo(() => tracks.filter((t) => isSafeHttps(t.url)), [tracks]);

  const defaultTrackUrl = useMemo(() => {
    if (subtitlesPrefs.enabledMode === "off" || !safeTracks.length) return "off";
    if (subtitlesPrefs.enabledMode === "sub" && lang === "dub") return "off";
    return pickSubtitleTrack(safeTracks, lang)?.url ?? "off";
  }, [safeTracks, lang, subtitlesPrefs.enabledMode]);

  const [activeTrackUrl, setActiveTrackUrl] = useState<string>(defaultTrackUrl);
  const [cues, setCues] = useState<VttCue[]>([]);

  useEffect(() => {
    setActiveTrackUrl(defaultTrackUrl);
  }, [defaultTrackUrl]);

  useEffect(() => {
    setPipSupported(
      typeof document !== "undefined" &&
        "pictureInPictureEnabled" in document &&
        Boolean(document.pictureInPictureEnabled)
    );
  }, []);

  /* Delay showing buffering label so quick 100ms seeks never flicker */
  useEffect(() => {
    if (!buffering) {
      setLongBuffering(false);
      return;
    }
    const timer = window.setTimeout(() => setLongBuffering(true), 900);
    return () => window.clearTimeout(timer);
  }, [buffering]);

  /* Fetch & parse active WebVTT track into safe structured cues */
  useEffect(() => {
    if (!activeTrackUrl || activeTrackUrl === "off") {
      setCues([]);
      return;
    }
    if (activeTrackUrl === "__local__" && customSubTrack) {
      setCues(customSubTrack.cues);
      return;
    }
    let alive = true;
    const controller = new AbortController();
    fetch(relayedAsset(activeTrackUrl), {
      signal: controller.signal,
      ...(isCrossOriginApi() ? { credentials: "omit", mode: "cors" } : {}),
    })
      .then((res) => (res.ok ? res.text() : ""))
      .then((text) => {
        if (!alive) return;
        setCues(text ? parseVttCues(text) : []);
      })
      .catch(() => {
        if (alive) setCues([]);
      });
    return () => {
      alive = false;
      controller.abort();
    };
  }, [activeTrackUrl, customSubTrack]);

  /* Smart persistent auto-hide: NEVER vanishes while paused, pinned, hovered (desktop),
     focused, dragging, or while any menu/sheet is open. Ignores synthetic touch mouseleave! */
  const clearHideTimers = useCallback(() => {
    if (hideTimerRef.current) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
    if (leaveTimerRef.current) {
      window.clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
  }, []);

  const scheduleHide = useCallback(
    (forcePlaying?: boolean) => {
      if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
      const isNowPlaying = forcePlaying ?? playing;
      if (
        !isNowPlaying ||
        pinControls ||
        menu !== null ||
        dragging ||
        hoveringControlsRef.current ||
        focusedControlsRef.current
      ) {
        return;
      }
      const delay = isCoarsePointer() ? TOUCH_IDLE_MS : DESKTOP_IDLE_MS;
      hideTimerRef.current = window.setTimeout(() => {
        if (pinControls || hoveringControlsRef.current || focusedControlsRef.current) return;
        setControlsVisible(false);
      }, delay);
    },
    [playing, pinControls, menu, dragging]
  );

  const revealControls = useCallback(() => {
    if (leaveTimerRef.current) {
      window.clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
    setControlsVisible(true);
    scheduleHide();
  }, [scheduleHide]);

  useEffect(() => {
    if (!playing || pinControls || menu !== null || dragging) {
      clearHideTimers();
      setControlsVisible(true);
      return;
    }
    scheduleHide(true);
    return clearHideTimers;
  }, [playing, pinControls, menu, dragging, scheduleHide, clearHideTimers]);

  const onControlsPointerEnter = useCallback(
    (event: React.PointerEvent) => {
      if (event.pointerType === "touch" || isCoarsePointer()) {
        revealControls();
        return;
      }
      hoveringControlsRef.current = true;
      clearHideTimers();
      setControlsVisible(true);
    },
    [clearHideTimers, revealControls]
  );

  const onControlsPointerLeave = useCallback(
    (event: React.PointerEvent) => {
      if (event.pointerType === "touch" || isCoarsePointer()) return;
      hoveringControlsRef.current = false;
      scheduleHide();
    },
    [scheduleHide]
  );

  const onControlsFocusCapture = useCallback(() => {
    focusedControlsRef.current = true;
    clearHideTimers();
    setControlsVisible(true);
  }, [clearHideTimers]);

  const onControlsBlurCapture = useCallback(
    (event: React.FocusEvent<HTMLDivElement>) => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
      focusedControlsRef.current = false;
      scheduleHide();
    },
    [scheduleHide]
  );

  /* Transient visual feedback badge for seeks, volume, speed & auto-skips */
  const flashBadge = useCallback((text: string, side: "left" | "right" | "center" = "center") => {
    setSeekBadge({ text, side });
    if (seekFeedbackTimerRef.current) window.clearTimeout(seekFeedbackTimerRef.current);
    seekFeedbackTimerRef.current = window.setTimeout(() => setSeekBadge(null), 850);
  }, []);

  const flashBezel = useCallback((kind: "play" | "pause" | "mute" | "unmute") => {
    setBezelFlash({ kind, key: Date.now() });
    if (bezelTimerRef.current) window.clearTimeout(bezelTimerRef.current);
    bezelTimerRef.current = window.setTimeout(() => setBezelFlash(null), 460);
  }, []);

  const flashRipple = useCallback((side: "left" | "right", accum: number) => {
    setRippleSeek({ side, accum, key: Date.now() });
    if (rippleTimerRef.current) window.clearTimeout(rippleTimerRef.current);
    rippleTimerRef.current = window.setTimeout(() => setRippleSeek(null), 700);
  }, []);

  /* Refresh Stats for Nerds live metrics every 1s when open */
  useEffect(() => {
    if (!showStats) return;
    const id = window.setInterval(() => setStatsTick((t) => t + 1), 1000);
    return () => window.clearInterval(id);
  }, [showStats]);

  /* Ambient Mode live canvas color sampler (~3fps, ultra-lightweight 16x9 sample) */
  useEffect(() => {
    if (!effectiveAmbient || !playing || isFullscreen) {
      if (!effectiveAmbient) setAmbientRgb(null);
      return;
    }
    const video = videoRef.current;
    if (!video) return;
    const canvas = document.createElement("canvas");
    canvas.width = 16;
    canvas.height = 9;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return;

    const sample = () => {
      if (video.paused || video.readyState < 2 || video.videoWidth <= 0) return;
      try {
        ctx.drawImage(video, 0, 0, 16, 9);
        const data = ctx.getImageData(0, 0, 16, 9).data;
        let r = 0;
        let g = 0;
        let b = 0;
        const pixels = data.length / 4;
        for (let i = 0; i < data.length; i += 4) {
          r += data[i];
          g += data[i + 1];
          b += data[i + 2];
        }
        setAmbientRgb(`rgb(${Math.round(r / pixels)}, ${Math.round(g / pixels)}, ${Math.round(b / pixels)})`);
      } catch {
        // Cross-origin video streams disallow getImageData; poster fallback stays active.
      }
    };

    const id = window.setInterval(sample, 340);
    return () => window.clearInterval(id);
  }, [effectiveAmbient, playing, isFullscreen]);

  /* Attach HLS / progressive stream to <video> with startup & stall watchdogs */
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !playlist || !isSafeHttps(playlist)) return;

    const nativeAndroid = isCapacitorAndroid(
      typeof window !== "undefined" ? (window as unknown as RuntimeWindowLike) : null
    );
    const crossOriginApi = isCrossOriginApi();
    let disposed = false;
    let hls: HlsType | null = null;
    let directFileRetried = false;
    let relayWatchdogTimer: number | null = null;
    let fatalWatchdogTimer: number | null = null;
    let throughRelay = preferRelay || nativeAndroid || hostNeedsRelay(playlist);
    resumedRef.current = false;
    hasPlayedFrameRef.current = false;
    autoSkippedRef.current = { intro: false, outro: false };

    setHasFirstFrame(false);
    setBuffering(true);
    setMutedByPolicy(false);
    setLevels([]);
    setSelectedLevel(-1);
    setActiveHeight(null);

    const clearWatchdogs = () => {
      if (relayWatchdogTimer) {
        window.clearTimeout(relayWatchdogTimer);
        relayWatchdogTimer = null;
      }
      if (fatalWatchdogTimer) {
        window.clearTimeout(fatalWatchdogTimer);
        fatalWatchdogTimer = null;
      }
    };

    const tryAutoplay = () => {
      if (disposed || !video) return;
      void video.play().catch(() => {
        if (disposed || !video) return;
        // Browser autoplay policy blocked unmuted playback: start muted immediately
        // so the viewer sees moving anime instead of a black paused screen.
        video.muted = true;
        setMuted(true);
        setMutedByPolicy(true);
        void video.play().catch(() => {
          if (!disposed) setBuffering(false);
        });
      });
    };

    const applyInitialSettings = () => {
      if (disposed || !video) return;
      video.playbackRate = playbackPrefs.defaultSpeed;
      setSpeed(playbackPrefs.defaultSpeed);
      if (!resumedRef.current) {
        resumedRef.current = true;
        if (initialTime > 1 && (!Number.isFinite(video.duration) || initialTime < video.duration - 5)) {
          video.currentTime = initialTime;
          if (initialTime >= 5) {
            flashBadge(`Continued ${formatClock(initialTime)}`, "center");
          }
          return;
        }
        if (playbackPrefs.resumePosition && episodeKey) {
          const saved = getResumeTime(episodeKey);
          if (saved > 5 && (!Number.isFinite(video.duration) || saved < video.duration - 25)) {
            video.currentTime = saved;
            flashBadge(`Resumed ${formatClock(saved)}`, "center");
          }
        }
      }
    };

    const onFirstFrame = () => {
      hasPlayedFrameRef.current = true;
      setHasFirstFrame(true);
      clearWatchdogs();
      setBuffering(false);
    };

    const onLoadedMeta = () => applyInitialSettings();
    const onVideoError = () => {
      if (disposed || hls) return;
      if (!directFileRetried && video.src === playlist) {
        directFileRetried = true;
        markHostNeedsRelay(playlist);
        video.src = relayedPlaylist(playlist);
        video.load();
        tryAutoplay();
        return;
      }
      clearWatchdogs();
      onFatalRef.current(video.currentTime || initialTime);
    };

    video.addEventListener("loadedmetadata", onLoadedMeta);
    video.addEventListener("loadeddata", onFirstFrame);
    video.addEventListener("playing", onFirstFrame);
    video.addEventListener("error", onVideoError);

    const start = async () => {
      const startRelayed = throughRelay;

      // Only explicit progressive video files (.mp4/.webm/.m4v) bypass hls.js.
      // Extensionless anime playlists (MegaVid /uwu/..., Kuroko /p/...) MUST use hls.js!
      if (isProgressiveVideoUrl(playlist)) {
        video.src = startRelayed ? relayedPlaylist(playlist) : playlist;
        tryAutoplay();
        return;
      }

      const module = await preloadHlsEngine();
      const Hls = module.default;
      if (disposed) return;

      if (!Hls.isSupported()) {
        video.src = startRelayed ? relayedPlaylist(playlist) : playlist;
        tryAutoplay();
        return;
      }

      const normalizeRelayUrl = (rawUrl: string, asPlaylist: boolean): string => {
        let next = rawUrl;
        if (crossOriginApi && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/api\/media/i.test(next)) {
          try {
            const parsed = new URL(next);
            next = apiUrl(`${parsed.pathname}${parsed.search}`);
          } catch {
            // keep original URL
          }
        } else if (next.startsWith("/api/media")) {
          next = apiUrl(next);
        }
        if (asPlaylist && next.includes("/api/media?u=") && !next.includes("pl=1")) {
          next = next.replace("/api/media?u=", "/api/media?pl=1&u=");
        }
        return next;
      };

      const BaseLoader = Hls.DefaultConfig.loader;
      class RelayedPlaylistLoader extends BaseLoader {
        override load(
          context: Parameters<InstanceType<typeof BaseLoader>["load"]>[0],
          config: Parameters<InstanceType<typeof BaseLoader>["load"]>[1],
          callbacks: Parameters<InstanceType<typeof BaseLoader>["load"]>[2]
        ) {
          if (typeof context?.url === "string") {
            context.url = normalizeRelayUrl(context.url, true);
          }
          super.load(context, config, callbacks);
        }
      }

      class RelayedFragLoader extends BaseLoader {
        override load(
          context: Parameters<InstanceType<typeof BaseLoader>["load"]>[0],
          config: Parameters<InstanceType<typeof BaseLoader>["load"]>[1],
          callbacks: Parameters<InstanceType<typeof BaseLoader>["load"]>[2]
        ) {
          if (typeof context?.url === "string") {
            context.url = normalizeRelayUrl(context.url, false);
          }
          super.load(context, config, callbacks);
        }
      }

      hls = new Hls({
        // Android WebView OEM builds frequently stall or fail on blob: workers.
        enableWorker: !nativeAndroid,
        startFragPrefetch: true,
        pLoader: RelayedPlaylistLoader as unknown as NonNullable<typeof Hls.DefaultConfig.pLoader>,
        fLoader: RelayedFragLoader as unknown as NonNullable<typeof Hls.DefaultConfig.fLoader>,
        xhrSetup: (xhr) => {
          xhr.withCredentials = false;
        },
        startLevel: -1,
        capLevelToPlayerSize: false,
        maxBufferLength: 35,
        maxMaxBufferLength: 75,
        backBufferLength: 30,
        maxBufferHole: 0.6,
        manifestLoadingTimeOut: nativeAndroid ? 11_000 : 8_000,
        manifestLoadingMaxRetry: startRelayed ? 3 : 1,
        manifestLoadingRetryDelay: 250,
        levelLoadingTimeOut: nativeAndroid ? 11_000 : 8_000,
        levelLoadingMaxRetry: 3,
        levelLoadingRetryDelay: 250,
        fragLoadingTimeOut: nativeAndroid ? 16_000 : 12_000,
        fragLoadingMaxRetry: 4,
        fragLoadingRetryDelay: 300,
        nudgeMaxRetry: 8,
        nudgeOffset: 0.15,
        highBufferWatchdogPeriod: 1,
      });

      let mediaRecoveries = 0;
      let relayNetworkRetries = 0;

      const armFatalWatchdog = (timeoutMs: number) => {
        if (fatalWatchdogTimer) window.clearTimeout(fatalWatchdogTimer);
        fatalWatchdogTimer = window.setTimeout(() => {
          if (disposed || hasPlayedFrameRef.current) return;
          if (video.readyState < 2) {
            onFatalRef.current();
          }
        }, timeoutMs);
      };

      // Startup watchdog: if first frame doesn't paint fast, escalate to relay -> next server!
      if (!startRelayed) {
        relayWatchdogTimer = window.setTimeout(() => {
          if (disposed || hasPlayedFrameRef.current || !hls || throughRelay) return;
          throughRelay = true;
          markHostNeedsRelay(playlist);
          armFatalWatchdog(nativeAndroid ? 16_000 : 12_000);
          hls.loadSource(relayedPlaylist(playlist));
        }, 3_200);
      }

      armFatalWatchdog(nativeAndroid ? 18_000 : 14_000);

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (disposed || !hls) return;
        // Stream manifest parsed — give mobile networks fresh headroom to fetch first segment.
        if (!hasPlayedFrameRef.current) {
          armFatalWatchdog(nativeAndroid ? 16_000 : 12_000);
        }
        const rawLevels = hls.levels ?? [];
        const dedup = new Map<number, QualityLevelOption>();
        rawLevels.forEach((lvl, idx) => {
          const height = lvl.height || 0;
          if (!height) return;
          const prev = dedup.get(height);
          if (!prev || (lvl.bitrate ?? 0) > prev.bitrate) {
            dedup.set(height, {
              index: idx,
              height,
              bitrate: lvl.bitrate ?? 0,
              label: `${height}p`,
            });
          }
        });
        const sorted = [...dedup.values()].sort((a, b) => b.height - a.height);
        setLevels(sorted);

        const prefQ = playbackPrefs.preferredQuality;
        if (prefQ !== "auto" && sorted.length) {
          const match =
            sorted.find((l) => l.height === prefQ) ??
            sorted.find((l) => l.height <= prefQ) ??
            sorted[sorted.length - 1];
          if (match) {
            hls.currentLevel = match.index;
            setSelectedLevel(match.index);
            setActiveHeight(match.height);
          }
        }
        tryAutoplay();
      });

      hls.on(Hls.Events.LEVEL_LOADED, () => {
        if (disposed || hasPlayedFrameRef.current) return;
        armFatalWatchdog(nativeAndroid ? 15_000 : 11_000);
      });

      hls.on(Hls.Events.FRAG_LOADED, () => {
        if (disposed || hasPlayedFrameRef.current) return;
        armFatalWatchdog(nativeAndroid ? 12_000 : 9_000);
      });

      hls.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
        if (disposed || !hls) return;
        const level = hls.levels?.[data.level];
        if (level?.height) setActiveHeight(level.height);
      });

      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (disposed || !data.fatal || !hls) return;

        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          if (!throughRelay) {
            throughRelay = true;
            markHostNeedsRelay(playlist);
            armFatalWatchdog(nativeAndroid ? 16_000 : 12_000);
            hls.loadSource(relayedPlaylist(playlist));
            return;
          }
          if (relayNetworkRetries < 2) {
            relayNetworkRetries += 1;
            armFatalWatchdog(nativeAndroid ? 14_000 : 10_000);
            hls.startLoad();
            return;
          }
          clearWatchdogs();
          onFatalRef.current(video.currentTime || initialTime);
          return;
        }

        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          if (mediaRecoveries === 0) {
            mediaRecoveries += 1;
            hls.recoverMediaError();
            return;
          }
          if (mediaRecoveries === 1) {
            mediaRecoveries += 1;
            hls.swapAudioCodec();
            hls.recoverMediaError();
            return;
          }
        }

        clearWatchdogs();
        onFatalRef.current(video.currentTime || initialTime);
      });

      hls.attachMedia(video);
      hls.loadSource(startRelayed ? relayedPlaylist(playlist) : playlist);
      hlsRef.current = hls;
    };

    start().catch(() => {
      if (!disposed) onFatalRef.current(video.currentTime || initialTime);
    });

    return () => {
      disposed = true;
      clearWatchdogs();
      if (
        episodeKey &&
        video &&
        hasPlayedFrameRef.current &&
        video.currentTime >= 5 &&
        Number.isFinite(video.duration) &&
        video.duration > 30
      ) {
        saveResumeTime(episodeKey, video.currentTime, video.duration);
      }
      video.removeEventListener("loadedmetadata", onLoadedMeta);
      video.removeEventListener("loadeddata", onFirstFrame);
      video.removeEventListener("playing", onFirstFrame);
      video.removeEventListener("error", onVideoError);
      hls?.destroy();
      hlsRef.current = null;
      video.removeAttribute("src");
      video.load();
    };
  }, [
    playlist,
    preferRelay,
    episodeKey,
    initialTime,
    playbackPrefs.defaultSpeed,
    playbackPrefs.preferredQuality,
    playbackPrefs.resumePosition,
    flashBadge,
  ]);

  /* Mid-playback stall watchdog + playback event synchronization */
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    let lastSaved = 0;
    let stallTimer: number | null = null;
    let stallEscalationTimer: number | null = null;

    const clearStallTimers = () => {
      if (stallTimer) {
        window.clearTimeout(stallTimer);
        stallTimer = null;
      }
      if (stallEscalationTimer) {
        window.clearTimeout(stallEscalationTimer);
        stallEscalationTimer = null;
      }
    };

    const onTime = () => {
      clearStallTimers();
      if (video.videoWidth > 0 && video.readyState >= 2) {
        hasPlayedFrameRef.current = true;
        setHasFirstFrame(true);
      }
      const t = video.currentTime;
      const d = Number.isFinite(video.duration) ? video.duration : 0;
      const loop = abLoopRef.current;
      if (loop.a !== null && loop.b !== null && loop.b > loop.a + 0.25 && t >= loop.b) {
        video.currentTime = loop.a;
        setCurrentTime(loop.a);
        return;
      }
      setCurrentTime(t);
      if (d > 0) setDuration(d);
      if (t > 1) onProgressRef.current?.(t, d);

      if (video.buffered.length) {
        setBufferedEnd(video.buffered.end(video.buffered.length - 1));
      }

      if (playbackPrefs.resumePosition && episodeKey && d > 30 && Math.abs(t - lastSaved) >= 5) {
        lastSaved = t;
        saveResumeTime(episodeKey, t, d);
      }

      if (intro && t >= intro.start && t < intro.end - 1) {
        if (playbackPrefs.autoSkipIntro && !autoSkippedRef.current.intro) {
          autoSkippedRef.current.intro = true;
          video.currentTime = intro.end;
          flashBadge("Intro skipped", "center");
          setSkipPrompt(null);
          return;
        }
        if (playbackPrefs.showSkipButtons) {
          setSkipPrompt((prev) =>
            prev?.label === "Skip intro" && prev.to === intro.end ? prev : { label: "Skip intro", to: intro.end }
          );
          return;
        }
      }
      if (outro && t >= outro.start && t < outro.end - 1) {
        if (playbackPrefs.autoSkipOutro && !autoSkippedRef.current.outro) {
          autoSkippedRef.current.outro = true;
          video.currentTime = outro.end;
          flashBadge("Outro skipped", "center");
          setSkipPrompt(null);
          return;
        }
        if (playbackPrefs.showSkipButtons) {
          setSkipPrompt((prev) =>
            prev?.label === "Skip outro" && prev.to === outro.end ? prev : { label: "Skip outro", to: outro.end }
          );
          return;
        }
      }
      setSkipPrompt((prev) => (prev === null ? prev : null));
    };

    const onPlay = () => {
      clearStallTimers();
      setPlaying(true);
      setBuffering(false);
    };
    const onPause = () => {
      clearStallTimers();
      setPlaying(false);
      if (playbackPrefs.resumePosition && episodeKey && Number.isFinite(video.duration)) {
        saveResumeTime(episodeKey, video.currentTime, video.duration);
      }
    };
    const onWaiting = () => {
      setBuffering(true);
      clearStallTimers();
      if (video.paused) return;
      // Soft recovery after 5.5s stall: nudge & restart HLS loader
      stallTimer = window.setTimeout(() => {
        if (video.paused || !hasPlayedFrameRef.current) return;
        hlsRef.current?.startLoad();
        if (Number.isFinite(video.duration) && video.currentTime + 0.12 < video.duration) {
          video.currentTime += 0.1;
        }
      }, 5_500);
      // Hard failover after 11s frozen mid-episode: preserve exact position & swap CDN
      stallEscalationTimer = window.setTimeout(() => {
        if (video.paused || !hasPlayedFrameRef.current) return;
        if (episodeKey && Number.isFinite(video.duration) && video.duration > 30) {
          saveResumeTime(episodeKey, video.currentTime, video.duration);
        }
        onFatalRef.current(video.currentTime);
      }, 11_000);
    };
    const onCanPlay = () => {
      clearStallTimers();
      setBuffering(false);
    };
    const onVolume = () => {
      setVolume(video.volume);
      const isMutedNow = video.muted || video.volume === 0;
      setMuted(isMutedNow);
      if (!isMutedNow) setMutedByPolicy(false);
    };
    const onDuration = () => {
      if (Number.isFinite(video.duration)) setDuration(video.duration);
    };

    video.addEventListener("timeupdate", onTime);
    video.addEventListener("progress", onTime);
    video.addEventListener("play", onPlay);
    video.addEventListener("playing", onPlay);
    video.addEventListener("pause", onPause);
    video.addEventListener("waiting", onWaiting);
    video.addEventListener("canplay", onCanPlay);
    video.addEventListener("volumechange", onVolume);
    video.addEventListener("durationchange", onDuration);

    return () => {
      clearStallTimers();
      video.removeEventListener("timeupdate", onTime);
      video.removeEventListener("progress", onTime);
      video.removeEventListener("play", onPlay);
      video.removeEventListener("playing", onPlay);
      video.removeEventListener("pause", onPause);
      video.removeEventListener("waiting", onWaiting);
      video.removeEventListener("canplay", onCanPlay);
      video.removeEventListener("volumechange", onVolume);
      video.removeEventListener("durationchange", onDuration);
    };
  }, [
    intro,
    outro,
    episodeKey,
    playbackPrefs.autoSkipIntro,
    playbackPrefs.autoSkipOutro,
    playbackPrefs.showSkipButtons,
    playbackPrefs.resumePosition,
    flashBadge,
  ]);

  /* Actions */
  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      flashBezel("play");
      void video.play().catch(() => undefined);
    } else {
      flashBezel("pause");
      video.pause();
    }
  }, [flashBezel]);

  const seekBy = useCallback(
    (delta: number, labelOverride?: string) => {
      const video = videoRef.current;
      if (!video) return;
      const limit = Number.isFinite(video.duration) ? video.duration : Infinity;
      video.currentTime = Math.max(0, Math.min(limit, video.currentTime + delta));
      flashBadge(
        labelOverride ?? (delta > 0 ? `+${delta}s` : `${delta}s`),
        delta > 0 ? "right" : "left"
      );
    },
    [flashBadge]
  );

  const seekToRatio = useCallback((ratio: number) => {
    const video = videoRef.current;
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return;
    const clamped = Math.max(0, Math.min(1, ratio));
    video.currentTime = clamped * video.duration;
    setCurrentTime(video.currentTime);
  }, []);

  const skipOpening = useCallback(() => {
    if (skipPrompt) {
      if (videoRef.current) videoRef.current.currentTime = skipPrompt.to;
      flashBadge(skipPrompt.label === "Skip intro" ? "Intro skipped" : "Outro skipped", "center");
      setSkipPrompt(null);
      return;
    }
    seekBy(85, "+85s OP Skip");
  }, [skipPrompt, seekBy, flashBadge]);

  const toggleMute = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.muted || video.volume === 0) {
      video.muted = false;
      if (video.volume === 0) video.volume = 0.85;
      setMutedByPolicy(false);
      flashBezel("unmute");
    } else {
      video.muted = true;
      flashBezel("mute");
    }
  }, [flashBezel]);

  const changeVolume = useCallback((next: number, showToast = false) => {
    const video = videoRef.current;
    if (!video) return;
    const clamped = Math.max(0, Math.min(1, next));
    video.volume = clamped;
    video.muted = clamped === 0;
    if (clamped > 0) setMutedByPolicy(false);
    if (showToast) flashBadge(`Volume ${Math.round(clamped * 100)}%`, "center");
  }, [flashBadge]);

  const chooseSpeed = useCallback((next: number, keepOpen = false) => {
    const clean = clampPlaybackSpeed(next);
    const video = videoRef.current;
    if (video) video.playbackRate = clean;
    setSpeed(clean);
    if (!keepOpen) setMenu(null);
  }, []);

  const chooseQuality = useCallback(
    (levelIndex: number) => {
      const hls = hlsRef.current;
      if (hls) hls.currentLevel = levelIndex;
      setSelectedLevel(levelIndex);
      if (levelIndex >= 0) {
        const found = levels.find((l) => l.index === levelIndex);
        if (found) setActiveHeight(found.height);
      }
      setMenu(null);
    },
    [levels]
  );

  const handleLocalSubtitleFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || file.size > MAX_LOCAL_SUB_BYTES) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === "string" ? reader.result : "";
      const parsed = parseVttCues(text);
      if (!parsed.length) return;
      const cleanName = file.name.replace(/\.(vtt|srt)$/i, "").slice(0, 32) || "Custom file";
      setCustomSubTrack({ label: cleanName, cues: parsed });
      setActiveTrackUrl("__local__");
      setMenu(null);
      flashBadge(`Loaded ${cleanName}`, "center");
    };
    reader.readAsText(file);
  };

  const togglePip = useCallback(async () => {
    const video = videoRef.current;
    if (!video || !document.pictureInPictureEnabled) return;
    try {
      if (document.pictureInPictureElement === video) {
        await document.exitPictureInPicture();
      } else {
        await video.requestPictureInPicture();
      }
    } catch {
      /* ignore browser rejection */
    }
  }, []);

  const handleFullscreen = useCallback(() => {
    if (onToggleFullscreen) {
      onToggleFullscreen();
      return;
    }
    const el = containerRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    } else {
      void el.requestFullscreen().catch(() => undefined);
    }
  }, [onToggleFullscreen]);

  const stepFrame = useCallback(
    (direction: -1 | 1) => {
      const video = videoRef.current;
      if (!video) return;
      if (!video.paused) video.pause();
      const limit = Number.isFinite(video.duration) ? video.duration : Infinity;
      const step = 1 / 24;
      video.currentTime = Math.max(0, Math.min(limit, video.currentTime + direction * step));
      setCurrentTime(video.currentTime);
      flashBadge(direction > 0 ? "+1 frame" : "−1 frame", direction > 0 ? "right" : "left");
    },
    [flashBadge]
  );

  const cycleAbLoop = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    const now = video.currentTime;
    setAbLoop((prev) => {
      if (prev.a === null) {
        flashBadge(`Loop A set (${formatClock(now)})`, "center");
        return { a: now, b: null };
      }
      if (prev.b === null) {
        const a = Math.min(prev.a, now);
        const b = Math.max(prev.a, now);
        if (b - a < 0.5) {
          flashBadge("Set point B at least 0.5s after A", "center");
          return prev;
        }
        flashBadge(`Loop ${formatClock(a)} – ${formatClock(b)}`, "center");
        video.currentTime = a;
        return { a, b };
      }
      flashBadge("Loop cleared", "center");
      return { a: null, b: null };
    });
  }, [flashBadge]);

  const clearAbLoop = useCallback(() => {
    setAbLoop({ a: null, b: null });
    flashBadge("Loop cleared", "center");
  }, [flashBadge]);

  /* Full YouTube Keyboard Shortcuts */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable=true], dialog[open]")) return;
      const key = event.key.toLowerCase();

      if (event.shiftKey && key === "n" && hasNext && onNextEpisode) {
        event.preventDefault();
        onNextEpisode();
        return;
      }
      if (event.shiftKey && key === "p" && hasPrev && onPrevEpisode) {
        event.preventDefault();
        onPrevEpisode();
        return;
      }

      if (key === " " || key === "k") {
        event.preventDefault();
        togglePlay();
        revealControls();
      } else if (key === "arrowright") {
        event.preventDefault();
        seekBy(playbackPrefs.seekStep);
      } else if (key === "arrowleft") {
        event.preventDefault();
        seekBy(-playbackPrefs.seekStep);
      } else if (key === "l") {
        event.preventDefault();
        seekBy(10);
        flashRipple("right", 10);
      } else if (key === "j") {
        event.preventDefault();
        seekBy(-10);
        flashRipple("left", 10);
      } else if (key === "home") {
        event.preventDefault();
        seekToRatio(0);
        flashBadge("Start (0:00)", "center");
      } else if (key === "end") {
        event.preventDefault();
        seekToRatio(0.995);
        flashBadge("End", "center");
      } else if (key === "s") {
        event.preventDefault();
        skipOpening();
      } else if (key === "arrowup") {
        event.preventDefault();
        changeVolume((videoRef.current?.volume ?? 1) + 0.05, true);
        revealControls();
      } else if (key === "arrowdown") {
        event.preventDefault();
        changeVolume((videoRef.current?.volume ?? 1) - 0.05, true);
        revealControls();
      } else if (key === "m") {
        event.preventDefault();
        toggleMute();
        revealControls();
      } else if (key === "f") {
        event.preventDefault();
        handleFullscreen();
      } else if (key === "t" && onToggleTheater) {
        event.preventDefault();
        onToggleTheater();
        flashBadge(isTheater ? "Default view" : "Theater mode", "center");
      } else if (key === "i" && onToggleMiniplayer) {
        event.preventDefault();
        onToggleMiniplayer();
        flashBadge(isMiniplayer ? "Expanded player" : "Miniplayer", "center");
      } else if (key === "c") {
        event.preventDefault();
        if (safeTracks.length || customSubTrack) {
          setActiveTrackUrl((prev) =>
            prev === "off"
              ? customSubTrack
                ? "__local__"
                : pickSubtitleTrack(safeTracks, lang)?.url ?? safeTracks[0].url
              : "off"
          );
          flashBadge(activeTrackUrl === "off" ? "Subtitles on" : "Subtitles off", "center");
        }
      } else if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        const nextSize = Math.min(200, subtitlesPrefs.size + 10);
        setSubtitlesPrefs({ size: nextSize });
        flashBadge(`Captions ${nextSize}%`, "center");
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        const nextSize = Math.max(75, subtitlesPrefs.size - 10);
        setSubtitlesPrefs({ size: nextSize });
        flashBadge(`Captions ${nextSize}%`, "center");
      } else if (key === "." && videoRef.current?.paused) {
        event.preventDefault();
        stepFrame(1);
      } else if (key === "," && videoRef.current?.paused) {
        event.preventDefault();
        stepFrame(-1);
      } else if (key === ">" || key === ".") {
        const idx = SPEED_STEPS.findIndex((s) => s > speed + 0.01);
        if (idx >= 0) {
          chooseSpeed(SPEED_STEPS[idx]);
          flashBadge(`${SPEED_STEPS[idx]}×`, "center");
        }
      } else if (key === "<" || key === ",") {
        let prevIdx = -1;
        for (let i = SPEED_STEPS.length - 1; i >= 0; i--) {
          if (SPEED_STEPS[i] < speed - 0.01) {
            prevIdx = i;
            break;
          }
        }
        if (prevIdx >= 0) {
          chooseSpeed(SPEED_STEPS[prevIdx]);
          flashBadge(`${SPEED_STEPS[prevIdx]}×`, "center");
        }
      } else if (key === "a") {
        event.preventDefault();
        cycleAbLoop();
      } else if (event.key === "?") {
        event.preventDefault();
        setShowShortcuts((v) => !v);
      } else if (/^[0-9]$/.test(key)) {
        event.preventDefault();
        seekToRatio(Number(key) / 10);
        revealControls();
      } else if (key === "escape" && contextMenu) {
        event.preventDefault();
        setContextMenu(null);
      } else if (key === "escape" && showShortcuts) {
        event.preventDefault();
        setShowShortcuts(false);
      } else if (key === "escape" && menu !== null) {
        event.preventDefault();
        setMenu(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    togglePlay,
    seekBy,
    skipOpening,
    changeVolume,
    toggleMute,
    handleFullscreen,
    onToggleTheater,
    isTheater,
    onToggleMiniplayer,
    isMiniplayer,
    hasNext,
    onNextEpisode,
    hasPrev,
    onPrevEpisode,
    chooseSpeed,
    seekToRatio,
    stepFrame,
    cycleAbLoop,
    revealControls,
    flashBadge,
    flashRipple,
    playbackPrefs.seekStep,
    subtitlesPrefs.size,
    setSubtitlesPrefs,
    safeTracks,
    customSubTrack,
    lang,
    activeTrackUrl,
    speed,
    menu,
    contextMenu,
    showShortcuts,
  ]);

  /* Shared Web Audio pipeline for Audio Boost (100/150/200%) + YouTube Stable Volume */
  const ensureAudioPipeline = useCallback(() => {
    const video = videoRef.current;
    if (!video || typeof AudioContext === "undefined") return false;
    if (!audioCtxRef.current) {
      const ctx = new AudioContext();
      const source = ctx.createMediaElementSource(video);
      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = 0;
      compressor.knee.value = 0;
      compressor.ratio.value = 1;
      compressor.attack.value = 0.005;
      compressor.release.value = 0.25;
      const gain = ctx.createGain();
      gain.gain.value = 1;
      source.connect(compressor);
      compressor.connect(gain);
      gain.connect(ctx.destination);
      audioCtxRef.current = ctx;
      compressorNodeRef.current = compressor;
      gainNodeRef.current = gain;
    }
    if (audioCtxRef.current.state === "suspended") {
      void audioCtxRef.current.resume().catch(() => undefined);
    }
    return true;
  }, []);

  const handleAudioBoost = useCallback(
    (boost: 1 | 1.5 | 2) => {
      setAudioBoost(boost);
      try {
        if (boost > 1 || gainNodeRef.current) {
          ensureAudioPipeline();
        }
        if (gainNodeRef.current) {
          gainNodeRef.current.gain.value = boost;
        }
        flashBadge(`Audio ${Math.round(boost * 100)}%`, "center");
      } catch {
        flashBadge("Audio boost unavailable on this stream", "center");
      }
    },
    [ensureAudioPipeline, flashBadge]
  );

  const toggleStableVolume = useCallback(() => {
    setStableVolume((prev) => {
      const next = !prev;
      try {
        if (next || compressorNodeRef.current) {
          ensureAudioPipeline();
        }
        const comp = compressorNodeRef.current;
        if (comp) {
          comp.threshold.value = next ? -24 : 0;
          comp.knee.value = next ? 28 : 0;
          comp.ratio.value = next ? 8 : 1;
        }
        flashBadge(next ? "Stable Volume on" : "Stable Volume off", "center");
      } catch {
        flashBadge("Stable Volume unavailable on this stream", "center");
      }
      return next;
    });
  }, [ensureAudioPipeline, flashBadge]);

  const toggleLoopVideo = useCallback(() => {
    setLoopVideo((prev) => {
      const next = !prev;
      if (videoRef.current) videoRef.current.loop = next;
      flashBadge(next ? "Loop video on" : "Loop video off", "center");
      return next;
    });
  }, [flashBadge]);

  const copyShareUrl = useCallback(
    async (withCurrentTime: boolean) => {
      const url = buildTimestampedWatchUrl(
        window.location.href,
        withCurrentTime ? videoRef.current?.currentTime ?? currentTime : undefined
      );
      try {
        await navigator.clipboard.writeText(url);
        flashBadge(
          withCurrentTime
            ? `Copied link at ${formatClock(videoRef.current?.currentTime ?? currentTime)}`
            : "Episode link copied",
          "center"
        );
      } catch {
        flashBadge("Copy blocked by browser", "center");
      }
      setContextMenu(null);
    },
    [currentTime, flashBadge]
  );

  useEffect(
    () => () => {
      if (audioCtxRef.current) {
        void audioCtxRef.current.close().catch(() => undefined);
        audioCtxRef.current = null;
        compressorNodeRef.current = null;
        gainNodeRef.current = null;
      }
    },
    []
  );

  /* Sleep Timer countdown & auto-pause */
  const handleSleepTimer = useCallback(
    (opt: SleepTimerOption) => {
      setSleepTimer(opt);
      if (opt === "off") {
        setSleepEndsAt(null);
        flashBadge("Sleep timer off", "center");
      } else if (opt === "ep") {
        setSleepEndsAt(null);
        flashBadge("Stops at episode end", "center");
      } else {
        setSleepEndsAt(Date.now() + opt * 60_000);
        flashBadge(`Sleep in ${opt} min`, "center");
      }
    },
    [flashBadge]
  );

  useEffect(() => {
    if (!sleepEndsAt) return;
    const id = window.setInterval(() => {
      const rem = sleepEndsAt - Date.now();
      if (rem <= 0) {
        videoRef.current?.pause();
        setSleepTimer("off");
        setSleepEndsAt(null);
        flashBadge("Sleep timer paused video", "center");
        return;
      }
      setSleepTick((t) => t + 1);
    }, 1_000);
    return () => window.clearInterval(id);
  }, [sleepEndsAt, flashBadge]);

  const sleepRemainingLabel = useMemo(() => {
    void sleepTick;
    if (sleepTimer === "off") return null;
    if (sleepTimer === "ep") return "End of Ep";
    if (!sleepEndsAt) return null;
    const sec = Math.max(0, Math.ceil((sleepEndsAt - Date.now()) / 1000));
    return formatClock(sec);
  }, [sleepTimer, sleepEndsAt, sleepTick]);

  /* 1-Tap Frame Screenshot capture */
  const captureScreenshot = useCallback(() => {
    const video = videoRef.current;
    if (!video || video.videoWidth <= 0 || video.videoHeight <= 0) {
      flashBadge("Wait for video frame", "center");
      return;
    }
    try {
      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const filename = `${title.replace(/[^\w\s-]+/g, "").trim() || "zenkai-frame"}_${Math.floor(video.currentTime)}s.png`;
      canvas.toBlob((blob) => {
        if (!blob) {
          flashBadge("Screenshot failed", "center");
          return;
        }
        saveBlob(blob, filename);
        flashBadge("Screenshot saved", "center");
      }, "image/png");
    } catch {
      flashBadge("Screenshot blocked by CDN CORS", "center");
    }
  }, [title, flashBadge]);

  /* Press & Hold to temporarily boost to 2× speed + Touch Vertical Brightness/Volume Swipe */
  const handleStagePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (locked || menu !== null) return;

    if (event.pointerType === "touch") {
      const rect = event.currentTarget.getBoundingClientRect();
      const relX = (event.clientX - rect.left) / Math.max(1, rect.width);
      const side: "left" | "right" | null = relX < 0.35 ? "left" : relX > 0.65 ? "right" : null;
      swipeStateRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        side,
        startVal: side === "left" ? brightness : volume,
        active: false,
      };
    }

    if (!playing) return;
    if (holdTimerRef.current) window.clearTimeout(holdTimerRef.current);
    holdTimerRef.current = window.setTimeout(() => {
      const video = videoRef.current;
      if (!video || video.paused || swipeStateRef.current?.active) return;
      holdActiveRef.current = true;
      suppressNextClickRef.current = true;
      preHoldSpeedRef.current = video.playbackRate;
      video.playbackRate = 2;
      setHoldBoost(true);
    }, 450);
  };

  const handleStagePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const swipe = swipeStateRef.current;
    if (!swipe || swipe.pointerId !== event.pointerId || !swipe.side) return;
    const dx = event.clientX - swipe.startX;
    const dy = swipe.startY - event.clientY;
    if (!swipe.active) {
      if (Math.abs(dy) > 18 && Math.abs(dy) > Math.abs(dx) * 1.4) {
        swipe.active = true;
        suppressNextClickRef.current = true;
        if (holdTimerRef.current) {
          window.clearTimeout(holdTimerRef.current);
          holdTimerRef.current = null;
        }
      } else {
        return;
      }
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const delta = dy / Math.max(140, rect.height * 0.72);
    if (swipe.side === "left") {
      const nextB = Math.max(0.45, Math.min(1.3, swipe.startVal + delta));
      setBrightness(nextB);
      setSwipeHud({ kind: "brightness", pct: Math.round(((nextB - 0.45) / 0.85) * 100) });
    } else {
      const nextV = Math.max(0, Math.min(1, swipe.startVal + delta));
      changeVolume(nextV, false);
      setSwipeHud({ kind: "volume", pct: Math.round(nextV * 100) });
    }
  };

  const endHoldBoost = () => {
    if (holdTimerRef.current) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    if (holdActiveRef.current) {
      holdActiveRef.current = false;
      if (videoRef.current) videoRef.current.playbackRate = preHoldSpeedRef.current;
      setHoldBoost(false);
    }
    if (swipeStateRef.current) {
      swipeStateRef.current = null;
      setSwipeHud(null);
    }
  };

  /* Stage click & cumulative YouTube double-tap ripple seek gestures */
  const handleStageClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (contextMenu) {
      setContextMenu(null);
      return;
    }
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    if (locked) {
      setLockHint(true);
      window.setTimeout(() => setLockHint(false), 2600);
      return;
    }
    if (menu !== null) {
      setMenu(null);
      revealControls();
      return;
    }

    const rect = event.currentTarget.getBoundingClientRect();
    const relX = (event.clientX - rect.left) / Math.max(1, rect.width);
    const side: "left" | "center" | "right" = relX < 0.3 ? "left" : relX > 0.7 ? "right" : "center";
    const now = Date.now();
    const isTouch =
      event.detail === 0 || (typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches);

    if (now - lastTapRef.current.at < 320 && lastTapRef.current.side === side) {
      if (tapTimerRef.current) window.clearTimeout(tapTimerRef.current);
      const nextAccum = lastTapRef.current.accum + playbackPrefs.seekStep;
      lastTapRef.current = { at: now, side, accum: nextAccum };
      if (side === "left") {
        const video = videoRef.current;
        if (video) {
          video.currentTime = Math.max(0, video.currentTime - playbackPrefs.seekStep);
        }
        flashRipple("left", nextAccum);
      } else if (side === "right") {
        const video = videoRef.current;
        if (video) {
          const limit = Number.isFinite(video.duration) ? video.duration : Infinity;
          video.currentTime = Math.min(limit, video.currentTime + playbackPrefs.seekStep);
        }
        flashRipple("right", nextAccum);
      } else {
        lastTapRef.current = { at: 0, side: "center", accum: 0 };
        handleFullscreen();
      }
      return;
    }

    lastTapRef.current = { at: now, side, accum: 0 };

    if (isTouch) {
      if (tapTimerRef.current) window.clearTimeout(tapTimerRef.current);
      tapTimerRef.current = window.setTimeout(() => {
        setControlsVisible((v) => {
          const next = !v;
          if (next) scheduleHide();
          return next;
        });
      }, 220);
    } else {
      togglePlay();
      revealControls();
    }
  };

  const handleContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
    if (locked) return;
    event.preventDefault();
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const x = Math.min(rect.width - 224, Math.max(10, event.clientX - rect.left));
    const y = Math.min(rect.height - 265, Math.max(10, event.clientY - rect.top));
    setMenu(null);
    setContextMenu({ x, y });
  };

  /* Progress bar scrubbing + YouTube Slide-Up Fine Scrubbing */
  const ratioFromPointer = (clientX: number): number => {
    const rect = progressRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };

  const chapterAt = (sec: number): string | undefined => {
    const ch = findChapterAt(chapters, sec);
    if (ch) return ch.label;
    if (intro && sec >= intro.start && sec <= intro.end) return "Intro";
    if (outro && sec >= outro.start && sec <= outro.end) return "Outro";
    return undefined;
  };

  const handleScrubPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
    const ratio = ratioFromPointer(event.clientX);
    scrubAnchorRef.current = { ratio, startY: event.clientY };
    setFineScrubbing(false);
    seekToRatio(ratio);
    if (duration > 0) {
      const sec = ratio * duration;
      setHoverTime({ pct: ratio * 100, sec, chapter: chapterAt(sec) });
    }
  };

  const handleScrubPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const rawRatio = ratioFromPointer(event.clientX);
    let effectiveRatio = rawRatio;
    if (dragging && scrubAnchorRef.current) {
      const verticalLiftPx = scrubAnchorRef.current.startY - event.clientY;
      const result = computeFineScrubRatio({
        pointerRatio: rawRatio,
        anchorRatio: scrubAnchorRef.current.ratio,
        verticalLiftPx,
      });
      effectiveRatio = result.ratio;
      setFineScrubbing(result.fineScrubbing);
      if (!result.fineScrubbing) {
        scrubAnchorRef.current.ratio = rawRatio;
      }
    }
    if (duration > 0) {
      const sec = effectiveRatio * duration;
      setHoverTime({ pct: effectiveRatio * 100, sec, chapter: chapterAt(sec) });
    }
    if (dragging) seekToRatio(effectiveRatio);
  };

  const handleScrubPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (dragging) {
      setDragging(false);
      setFineScrubbing(false);
      scrubAnchorRef.current = null;
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  /* Active custom subtitle cue objects (with safe italic segments) */
  const visibleCues = useMemo(
    () => (activeTrackUrl === "off" ? [] : activeCueObjectsAt(cues, currentTime + subtitlesPrefs.offset)),
    [activeTrackUrl, cues, currentTime, subtitlesPrefs.offset]
  );

  const subStyle = useMemo(() => subtitleBoxStyle(subtitlesPrefs), [subtitlesPrefs]);

  /* On compact mobile frames (<640px), sit subtitles cleanly at bottom-[76px] ABOVE
     the timeline scrub bar while the paused center play medallion sits at -translate-y-7
     so neither the scrub bar nor the play controls EVER touch the subtitle text! */
  const subtitleVerticalClass =
    subtitlesPrefs.position === "high"
      ? controlsVisible && !locked
        ? "top-12 sm:top-16"
        : "top-5 sm:top-8"
      : subtitlesPrefs.position === "mid"
        ? "top-1/2 -translate-y-1/2"
        : controlsVisible && !locked
          ? "bottom-[76px] sm:bottom-[98px]"
          : "bottom-3.5 sm:bottom-8";

  const playedPct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;
  const bufferedPct = duration > 0 ? Math.min(100, (bufferedEnd / duration) * 100) : 0;
  const introStartPct = intro && duration > 0 ? (intro.start / duration) * 100 : null;
  const introWidthPct = intro && duration > 0 ? ((intro.end - intro.start) / duration) * 100 : null;
  const outroStartPct = outro && duration > 0 ? (outro.start / duration) * 100 : null;
  const outroWidthPct = outro && duration > 0 ? ((outro.end - outro.start) / duration) * 100 : null;
  const abStartPct = abLoop.a !== null && duration > 0 ? (abLoop.a / duration) * 100 : null;
  const abWidthPct =
    abLoop.a !== null && abLoop.b !== null && duration > 0
      ? Math.max(0.5, ((abLoop.b - abLoop.a) / duration) * 100)
      : null;

  const videoFilter = useMemo(() => {
    const parts: string[] = [];
    if (brightness !== 1) parts.push(`brightness(${brightness.toFixed(2)})`);
    if (colorProfile === "vivid") parts.push("saturate(1.24) contrast(1.07)");
    else if (colorProfile === "cinema") parts.push("contrast(1.09) saturate(1.06) sepia(0.08)");
    else if (colorProfile === "night") parts.push("brightness(0.88) sepia(0.16) contrast(0.96)");
    return parts.length ? parts.join(" ") : undefined;
  }, [brightness, colorProfile]);

  const qualityButtonLabel =
    selectedLevel === -1
      ? activeHeight
        ? `${activeHeight}p`
        : "Auto"
      : levels.find((l) => l.index === selectedLevel)?.label ?? "Auto";

  const hudShown = controlsVisible && !locked;
  const fitClass =
    fitMode === "cover" ? "object-cover" : fitMode === "fill" ? "object-fill" : "object-contain";
  const bufferAheadSec = Math.max(0, Math.round((bufferedEnd - currentTime) * 10) / 10);

  const statsSnapshot = useMemo(() => {
    void statsTick;
    const video = videoRef.current;
    const quality = video?.getVideoPlaybackQuality?.();
    const activeLvl =
      selectedLevel >= 0
        ? levels.find((l) => l.index === selectedLevel)
        : levels.find((l) => l.height === activeHeight);
    return {
      viewport: containerRef.current
        ? `${Math.round(containerRef.current.clientWidth)}×${Math.round(containerRef.current.clientHeight)}`
        : "—",
      resolution:
        video && video.videoWidth > 0
          ? `${video.videoWidth}×${video.videoHeight}`
          : activeHeight
            ? `${activeHeight}p`
            : "Auto",
      frames: formatFrameDropSummary(quality?.droppedVideoFrames ?? 0, quality?.totalVideoFrames ?? 0),
      bitrate: formatBitrateMbps(activeLvl?.bitrate ?? null),
    };
  }, [statsTick, selectedLevel, levels, activeHeight]);

  return (
    <div
      ref={containerRef}
      style={{ containerType: "inline-size" }}
      data-testid="zenkai-native-player"
      onContextMenu={handleContextMenu}
      className={`native-player group/player relative h-full w-full select-none overflow-hidden bg-black ${
        !hudShown && playing ? "cursor-none" : ""
      }`}
      onMouseMove={(e) => {
        if (isCoarsePointer()) return;
        void e;
        revealControls();
      }}
      onMouseLeave={() => {
        // NEVER hide on synthetic touch mouseleave — only desktop mouse leave triggers idle fade!
        if (isCoarsePointer()) return;
        if (playing && !pinControls && menu === null && !dragging && !focusedControlsRef.current) {
          hoveringControlsRef.current = false;
          if (leaveTimerRef.current) window.clearTimeout(leaveTimerRef.current);
          leaveTimerRef.current = window.setTimeout(() => {
            if (!pinControls && !hoveringControlsRef.current && !focusedControlsRef.current) {
              setControlsVisible(false);
            }
          }, LEAVE_HIDE_MS);
        }
      }}
    >
      {/* YouTube Ambient Mode subtle live edge bleed inside letterboxed frames */}
      {effectiveAmbient && ambientRgb && !isFullscreen && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-[1] opacity-35 transition-colors duration-700"
          style={{
            background: `radial-gradient(ellipse at center, ${ambientRgb} 0%, rgba(0,0,0,0) 78%)`,
          }}
        />
      )}

      <video
        ref={videoRef}
        loop={loopVideo}
        style={videoFilter ? { filter: videoFilter } : undefined}
        className={`relative z-[2] h-full w-full bg-transparent transition-[filter] duration-150 ${fitClass}`}
        playsInline
        preload="auto"
        aria-label={title}
        onPlaying={onPlayback}
        onEnded={() => {
          if (loopVideo && videoRef.current) {
            videoRef.current.currentTime = 0;
            void videoRef.current.play().catch(() => undefined);
            return;
          }
          if (sleepTimer === "ep") {
            setSleepTimer("off");
            flashBadge("Sleep timer stopped playback", "center");
            return;
          }
          onEnded();
        }}
      />

      {/* Full-bleed cinema startup backdrop (replaces narrow portrait <video poster> black bars) */}
      <div
        aria-hidden="true"
        data-testid="player-cinema-backdrop"
        className={`pointer-events-none absolute inset-0 z-[10] overflow-hidden bg-[#060b16] transition-opacity duration-500 ${
          hasFirstFrame ? "opacity-0" : "opacity-100"
        }`}
      >
        {banner ? (
          <img
            src={banner}
            alt=""
            className="h-full w-full scale-[1.03] object-cover brightness-[0.72] saturate-110"
          />
        ) : poster ? (
          <img
            src={poster}
            alt=""
            className="h-full w-full scale-115 object-cover blur-2xl brightness-[0.52] saturate-125"
          />
        ) : null}
        <div className="absolute inset-0 bg-gradient-to-t from-[#060b16]/90 via-[#060b16]/25 to-[#060b16]/60" />
      </div>

      {/* Subtle full-frame cinema scrim while controls are visible for crisp contrast over bright frames */}
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute inset-0 z-[12] bg-black/28 transition-opacity duration-200 ${
          hudShown ? "opacity-100" : "opacity-0"
        }`}
      />

      {/* Interactive click / double-tap / hold-to-2x / vertical-swipe stage layer */}
      <div
        className="absolute inset-0 z-[15] touch-pan-x"
        onClick={handleStageClick}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={endHoldBoost}
        onPointerCancel={endHoldBoost}
        onPointerLeave={endHoldBoost}
        aria-hidden="true"
      />

      {/* Hidden local subtitle file input (.vtt / .srt) */}
      <input
        ref={subInputRef}
        type="file"
        accept=".vtt,.srt,text/vtt"
        className="sr-only"
        aria-label="Upload local subtitle file"
        onChange={handleLocalSubtitleFile}
      />

      {/* Broadcast-Grade Safe-Text WebVTT Subtitle Overlay (with <em> italics) */}
      {visibleCues.length > 0 && (
        <div
          aria-live="off"
          data-testid="player-subtitles"
          className={`pointer-events-none absolute inset-x-3 z-[32] flex flex-col items-center gap-0.5 text-center transition-[bottom,top] duration-200 sm:inset-x-10 ${subtitleVerticalClass}`}
        >
          {visibleCues.map((cue, cueIndex) => {
            const structuredLines = cue.lines;
            return (
              <span
                key={`${cue.start}-${cueIndex}`}
                style={subStyle}
                className="max-w-[90%] whitespace-pre-line break-words sm:max-w-[84%]"
              >
                {structuredLines && structuredLines.length > 0
                  ? structuredLines.map((lineSegs, lineIdx) => (
                      <span key={lineIdx} className="block">
                        {lineSegs.map((seg, segIdx) =>
                          seg.italic ? (
                            <em key={segIdx} className="italic">
                              {seg.text}
                            </em>
                          ) : (
                            <span key={segIdx}>{seg.text}</span>
                          )
                        )}
                      </span>
                    ))
                  : cue.text}
              </span>
            );
          })}
        </div>
      )}

      {/* YouTube Signature Double-Tap Semicircle Ripple Overlay */}
      {rippleSeek && (
        <div
          key={rippleSeek.key}
          aria-hidden="true"
          className={`pointer-events-none absolute inset-y-0 z-30 flex w-[42%] flex-col items-center justify-center bg-white/14 backdrop-blur-[2px] animate-pulse ${
            rippleSeek.side === "left"
              ? "left-0 rounded-r-[999px]"
              : "right-0 rounded-l-[999px]"
          }`}
        >
          <span className="text-[18px] font-bold tracking-[0.18em] text-white drop-shadow">
            {rippleSeek.side === "left" ? "«««" : "»»»"}
          </span>
          <span className="mt-1 text-[13px] font-bold text-white drop-shadow tnum">
            {rippleSeek.accum} seconds
          </span>
        </div>
      )}

      {/* YouTube Center Play / Pause / Mute Bezel Micro-Animation */}
      {bezelFlash && (
        <div
          key={bezelFlash.key}
          aria-hidden="true"
          className="pointer-events-none absolute left-1/2 top-1/2 z-30 flex h-16 w-16 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-black/55 text-white ring-1 ring-white/20 backdrop-blur-md animate-ping"
          style={{ animationDuration: "440ms", animationIterationCount: 1 }}
        >
          {bezelFlash.kind === "play" ? (
            <BsPlayFill size={30} className="ml-0.5" />
          ) : bezelFlash.kind === "pause" ? (
            <BsPauseFill size={30} />
          ) : bezelFlash.kind === "mute" ? (
            <BsVolumeMuteFill size={26} />
          ) : (
            <BsVolumeUpFill size={26} />
          )}
        </div>
      )}

      {/* Vertical Touch Swipe Brightness / Volume Glass Indicator */}
      {swipeHud && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute left-1/2 top-1/2 z-30 flex -translate-x-1/2 -translate-y-1/2 items-center gap-2.5 rounded-full bg-[#0b1224]/88 px-4 py-2 text-[12.5px] font-semibold text-white shadow-2xl ring-1 ring-white/20 backdrop-blur-xl"
        >
          {swipeHud.kind === "brightness" ? (
            <BsBrightnessHighFill size={15} className="text-amber-300" />
          ) : (
            <BsVolumeUpFill size={15} className="text-[var(--accent)]" />
          )}
          <div className="h-1.5 w-20 overflow-hidden rounded-full bg-white/20">
            <div
              className="h-full rounded-full bg-white"
              style={{ width: `${Math.max(0, Math.min(100, swipeHud.pct))}%` }}
            />
          </div>
          <span className="tnum w-8 text-right text-[11.5px]">{swipeHud.pct}%</span>
        </div>
      )}

      {/* YouTube Stats for Nerds Interactive Panel */}
      {showStats && !locked && (
        <div
          data-testid="player-stream-stats"
          onClick={(e) => e.stopPropagation()}
          className="absolute left-3 top-14 z-40 w-[min(320px,calc(100%-24px))] rounded-2xl bg-[#090f1e]/90 p-3 font-mono text-[10.5px] leading-relaxed text-white/85 shadow-2xl ring-1 ring-white/18 backdrop-blur-2xl sm:left-5 sm:top-16"
        >
          <div className="mb-1.5 flex items-center justify-between gap-2 border-b border-white/10 pb-1.5">
            <span className="font-sans text-[11.5px] font-bold text-white">Stats for nerds</span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => {
                  const payload = JSON.stringify(
                    {
                      engine: sourceLabel ?? "Direct",
                      viewport: statsSnapshot.viewport,
                      resolution: statsSnapshot.resolution,
                      frames: statsSnapshot.frames,
                      bitrate: statsSnapshot.bitrate,
                      bufferAheadSec,
                      speed,
                      stableVolume,
                      audioBoost,
                    },
                    null,
                    2
                  );
                  void navigator.clipboard?.writeText(payload).catch(() => undefined);
                  flashBadge("Debug info copied", "center");
                }}
                aria-label="Copy debug info"
                className="flex h-6 items-center gap-1 rounded-md bg-white/10 px-2 font-sans text-[10px] font-semibold text-white hover:bg-white/20"
              >
                <BsClipboard size={10} />
                Copy
              </button>
              <button
                type="button"
                onClick={() => setShowStats(false)}
                aria-label="Close Stats for nerds"
                className="flex h-6 w-6 items-center justify-center rounded-md bg-white/10 text-white hover:bg-white/20"
              >
                <BsX size={14} />
              </button>
            </div>
          </div>
          <div className="grid grid-cols-[100px_1fr] gap-y-0.5">
            <span className="text-white/50">Engine</span>
            <span className="truncate text-white">{sourceLabel ?? "Direct"} ({backupCount} backups)</span>
            <span className="text-white/50">Viewport / Frames</span>
            <span className="tnum">{statsSnapshot.viewport} / {statsSnapshot.frames}</span>
            <span className="text-white/50">Current / Bitrate</span>
            <span className="tnum">{statsSnapshot.resolution} · {statsSnapshot.bitrate}</span>
            <span className="text-white/50">Volume / Audio</span>
            <span className="tnum">
              {muted ? "Muted" : `${Math.round(volume * 100)}%`} · {Math.round(audioBoost * 100)}%
              {stableVolume ? " (Stable)" : ""}
            </span>
            <span className="text-white/50">Buffer Health</span>
            <span className="flex items-center gap-1.5 tnum">
              <span className="inline-block h-1.5 w-16 overflow-hidden rounded-full bg-white/15">
                <span
                  className="block h-full rounded-full bg-emerald-400"
                  style={{ width: `${Math.min(100, Math.round((bufferAheadSec / 30) * 100))}%` }}
                />
              </span>
              {bufferAheadSec}s
            </span>
            <span className="text-white/50">Speed / Fit</span>
            <span className="tnum">{speed}× · {fitMode}{loopVideo ? " · Loop" : ""}</span>
          </div>
        </div>
      )}

      {/* YouTube Right-Click Context Menu */}
      {contextMenu && (
        <div
          role="menu"
          data-testid="player-context-menu"
          onClick={(e) => e.stopPropagation()}
          style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
          className="absolute z-50 w-[218px] rounded-2xl bg-[#0c1324]/96 p-1.5 text-[12px] font-medium text-white shadow-[0_20px_50px_rgba(0,0,0,0.78)] ring-1 ring-white/18 backdrop-blur-2xl"
        >
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={loopVideo}
            onClick={() => {
              toggleLoopVideo();
              setContextMenu(null);
            }}
            className="flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left hover:bg-white/10"
          >
            <span className="flex items-center gap-2">
              <BsArrowRepeat size={13} className="text-white/75" />
              Loop video
            </span>
            {loopVideo && <BsCheck2 size={14} className="text-[var(--accent)]" />}
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => void copyShareUrl(false)}
            className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left hover:bg-white/10"
          >
            <BsLink45Deg size={14} className="text-white/75" />
            Copy episode URL
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => void copyShareUrl(true)}
            className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left hover:bg-white/10"
          >
            <BsLink45Deg size={14} className="text-[var(--accent)]" />
            Copy URL at {formatClock(currentTime)}
          </button>
          <div className="my-1 h-px bg-white/10" />
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={effectiveAmbient}
            onClick={() => {
              toggleAmbient();
              setContextMenu(null);
            }}
            className="flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left hover:bg-white/10"
          >
            <span className="flex items-center gap-2">
              <BsBrightnessAltHigh size={14} className="text-white/75" />
              Ambient mode
            </span>
            {effectiveAmbient && <BsCheck2 size={14} className="text-[var(--accent)]" />}
          </button>
          {pipSupported && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                void togglePip();
                setContextMenu(null);
              }}
              className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left hover:bg-white/10"
            >
              <BsPip size={13} className="text-white/75" />
              Picture-in-Picture
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setShowStats((v) => !v);
              setContextMenu(null);
            }}
            className="flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left hover:bg-white/10"
          >
            <span className="flex items-center gap-2">
              <BsBarChartLine size={13} className="text-white/75" />
              Stats for nerds
            </span>
            {showStats && <BsCheck2 size={14} className="text-[var(--accent)]" />}
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setShowShortcuts(true);
              setContextMenu(null);
            }}
            className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left hover:bg-white/10"
          >
            <BsKeyboard size={13} className="text-white/75" />
            Keyboard shortcuts
          </button>
        </div>
      )}

      {/* Hold-to-2× speed floating indicator */}
      {holdBoost && (
        <div className="pointer-events-none absolute left-1/2 top-4 z-30 flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-black/78 px-3.5 py-1.5 text-[12px] font-semibold text-white ring-1 ring-white/20 backdrop-blur-xl">
          <BsFastForwardFill size={12} className="text-[var(--accent)]" />
          2× Speed
        </div>
      )}

      {/* Fine scrubbing slide-up indicator */}
      {fineScrubbing && (
        <div className="pointer-events-none absolute left-1/2 top-4 z-30 flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-[#0d1528]/90 px-3.5 py-1.5 text-[11.5px] font-semibold text-white ring-1 ring-white/20 backdrop-blur-xl">
          Fine scrubbing (0.25×) · Slide down for normal
        </div>
      )}

      {/* One-tap unmute pill if browser autoplay policy forced muted start */}
      {mutedByPolicy && playing && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            toggleMute();
          }}
          className="press absolute left-1/2 top-12 z-30 flex -translate-x-1/2 items-center gap-2 rounded-full bg-[#121c33]/92 px-4 py-2 text-[12.5px] font-semibold text-white shadow-xl ring-1 ring-white/25 backdrop-blur-xl transition hover:bg-[#1a2847] sm:top-4"
        >
          <BsVolumeMuteFill size={15} className="text-[var(--accent)]" />
          Tap for sound
        </button>
      )}

      {/* Screen Locked unlock pill */}
      {locked && (lockHint || !playing) && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setLocked(false);
            revealControls();
          }}
          aria-label="Unlock player controls"
          className="press absolute left-1/2 top-5 z-40 flex -translate-x-1/2 items-center gap-2 rounded-full bg-[#0e1628]/90 px-4 py-2.5 text-[12.5px] font-semibold text-white shadow-2xl ring-1 ring-white/25 backdrop-blur-xl"
        >
          <BsLockFill size={13} className="text-[var(--accent)]" />
          Locked · Tap to unlock
        </button>
      )}

      {/* Seek / Resume / Auto-Skip / Volume visual feedback */}
      {seekBadge && (
        <div
          className={`pointer-events-none absolute top-1/2 z-30 flex -translate-y-1/2 items-center gap-1.5 rounded-full bg-[#0d1528]/86 px-4 py-2 text-[13px] font-semibold text-white shadow-xl ring-1 ring-white/20 backdrop-blur-xl ${
            seekBadge.side === "left"
              ? "left-6"
              : seekBadge.side === "right"
                ? "right-6"
                : "left-1/2 -translate-x-1/2"
          }`}
        >
          {seekBadge.text}
        </div>
      )}

      {/* Center buffering spinner or refined Cinema Transport Medallion (positioned cleanly ABOVE subtitles!) */}
      {buffering ? (
        <div className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-2">
          <span className="h-10 w-10 animate-spin rounded-full border-[2.5px] border-white/15 border-t-[var(--accent)] sm:h-11 sm:w-11" />
          {longBuffering && (
            <span className="rounded-full bg-black/65 px-3 py-1 text-[11.5px] font-medium text-white/85 backdrop-blur-md">
              Buffering…
            </span>
          )}
        </div>
      ) : !playing && !dragging && !locked ? (
        <div className="pointer-events-none absolute inset-0 z-20 flex -translate-y-7 items-center justify-center gap-6 sm:translate-y-0 sm:gap-10">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              seekBy(-playbackPrefs.seekStep);
            }}
            aria-label={`Rewind ${playbackPrefs.seekStep} seconds`}
            className="pointer-events-auto press flex h-11 w-11 items-center justify-center rounded-full bg-black/55 text-white ring-1 ring-white/25 backdrop-blur-xl transition hover:bg-black/75 sm:hidden"
          >
            <BsArrowCounterclockwise size={18} />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              togglePlay();
            }}
            aria-label="Play episode"
            className="pointer-events-auto press flex h-13 w-13 items-center justify-center rounded-full bg-white/95 text-[#0e1424] shadow-[0_14px_38px_rgba(0,0,0,0.65)] transition hover:scale-105 sm:h-[68px] sm:w-[68px]"
          >
            <BsPlayFill size={28} className="ml-0.5 sm:hidden" />
            <BsPlayFill size={34} className="ml-1 hidden sm:block" />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              seekBy(playbackPrefs.seekStep);
            }}
            aria-label={`Forward ${playbackPrefs.seekStep} seconds`}
            className="pointer-events-auto press flex h-11 w-11 items-center justify-center rounded-full bg-black/55 text-white ring-1 ring-white/25 backdrop-blur-xl transition hover:bg-black/75 sm:hidden"
          >
            <BsArrowClockwise size={18} />
          </button>
        </div>
      ) : null}

      {/* Floating Chapter Skip Intro / Outro button */}
      {skipPrompt && !locked && (
        <button
          type="button"
          onPointerEnter={onControlsPointerEnter}
          onPointerLeave={onControlsPointerLeave}
          onClick={(e) => {
            e.stopPropagation();
            if (videoRef.current) videoRef.current.currentTime = skipPrompt.to;
            setSkipPrompt(null);
            flashBadge(skipPrompt.label === "Skip intro" ? "Intro skipped" : "Outro skipped", "center");
          }}
          className={`press absolute right-3 z-30 inline-flex min-h-[38px] items-center gap-2 rounded-full bg-[#121c34]/90 px-4 py-1.5 text-[12.5px] font-semibold text-white shadow-2xl ring-1 ring-white/25 backdrop-blur-2xl transition hover:bg-[#1c2b4f] sm:right-6 ${
            hudShown ? "bottom-[72px] sm:bottom-[104px]" : "bottom-5"
          }`}
        >
          <BsSkipForwardFill size={13} className="text-[var(--accent)]" />
          {skipPrompt.label}
        </button>
      )}

      {/* ── Top Cinema Scrim & Header Bar ── */}
      <div
        onClick={(e) => e.stopPropagation()}
        onPointerDownCapture={revealControls}
        onPointerEnter={onControlsPointerEnter}
        onPointerLeave={onControlsPointerLeave}
        onFocusCapture={onControlsFocusCapture}
        onBlurCapture={onControlsBlurCapture}
        className={`absolute inset-x-0 top-0 z-30 bg-gradient-to-b from-black/84 via-black/42 to-transparent transition-opacity duration-200 ${
          isMiniplayer ? "px-3 pb-4 pt-2.5" : "px-3.5 pb-6 pt-3 sm:px-6 sm:pt-4"
        } ${
          hudShown ? "opacity-100" : "pointer-events-none opacity-0"
        }`}
      >
        <div className="flex items-center justify-between gap-2.5">
          <div className={`min-w-0 ${isMiniplayer ? "pr-28" : ""}`}>
            <p className={`truncate font-bold tracking-[-0.015em] text-white drop-shadow-[0_1px_6px_rgba(0,0,0,0.8)] ${
              isMiniplayer ? "text-[12px]" : "text-[13.5px] sm:text-[15.5px]"
            }`}>
              {title}
            </p>
            {!isMiniplayer && (
              <p className="mt-0.5 flex items-center gap-1.5 truncate text-[11px] font-medium text-white/75 sm:text-[11.5px]">
                <span className="truncate">
                  {[subtitleMeta, lang.toUpperCase(), sourceLabel, activeHeight ? `${activeHeight}p` : null]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
                {sleepRemainingLabel && (
                  <span className="inline-flex shrink-0 items-center gap-1 text-[var(--accent)]">
                    · <BsMoonStarsFill size={9} /> {sleepRemainingLabel}
                  </span>
                )}
              </p>
            )}
          </div>

          {!isMiniplayer && (
            <div className="flex shrink-0 items-center gap-1.5">
              {/* +85s Anime OP Skip on Desktop (inside Tools sheet on compact phones to keep header clean!) */}
              {!skipPrompt && duration > 120 && (
                <button
                  type="button"
                  onClick={skipOpening}
                  title="Skip anime opening (+85s · shortcut S)"
                  aria-label="Skip opening 85 seconds"
                  className="press hidden h-9 items-center gap-1.5 rounded-full bg-white/12 px-3 text-[11.5px] font-semibold text-white ring-1 ring-white/15 backdrop-blur-md transition hover:bg-white/22 whitespace-nowrap sm:inline-flex"
                >
                  <BsSkipForwardFill size={11} className="text-[var(--accent)]" />
                  <span>+85s OP</span>
                </button>
              )}

              {/* Screen Lock toggle */}
              <button
                type="button"
                onClick={() => {
                  setMenu(null);
                  setLocked(true);
                  setLockHint(true);
                  window.setTimeout(() => setLockHint(false), 2000);
                }}
                aria-label="Lock player controls"
                title="Lock controls"
                className="press flex h-9 w-9 items-center justify-center rounded-full bg-black/45 text-white/90 ring-1 ring-white/15 backdrop-blur-md transition hover:bg-white/20 hover:text-white"
              >
                <BsUnlockFill size={13} />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* ── Bottom Cinema Scrim & Precision Control Bar ── */}
      <div
        data-testid="player-controls-dock"
        onClick={(e) => e.stopPropagation()}
        onPointerDownCapture={revealControls}
        onPointerEnter={onControlsPointerEnter}
        onPointerLeave={onControlsPointerLeave}
        onFocusCapture={onControlsFocusCapture}
        onBlurCapture={onControlsBlurCapture}
        className={`absolute inset-x-0 bottom-0 z-30 bg-gradient-to-t from-black/94 via-black/62 to-transparent transition-all duration-200 ${
          isMiniplayer ? "px-2.5 pb-2 pt-5" : "px-3 pb-2.5 pt-8 sm:px-6 sm:pb-4 sm:pt-12"
        } ${
          hudShown
            ? "translate-y-0 opacity-100"
            : "pointer-events-none translate-y-1.5 opacity-0"
        }`}
      >
        <div className="relative">
          {/* Interactive Cinema Timeline Scrub Bar */}
          <div
            ref={progressRef}
            role="slider"
            tabIndex={0}
            aria-label="Seek timeline"
            aria-valuemin={0}
            aria-valuemax={Math.round(duration || 0)}
            aria-valuenow={Math.round(currentTime)}
            aria-valuetext={`${formatClock(currentTime)} of ${formatClock(duration)}`}
            onPointerDown={handleScrubPointerDown}
            onPointerMove={handleScrubPointerMove}
            onPointerUp={handleScrubPointerUp}
            onPointerLeave={() => {
              if (!dragging) setHoverTime(null);
            }}
            className="group/scrub relative flex h-6 cursor-pointer items-center touch-none sm:h-7"
          >
            {hoverTime && (
              <span
                style={{ left: `${Math.max(8, Math.min(92, hoverTime.pct))}%` }}
                className="pointer-events-none absolute -top-8 -translate-x-1/2 whitespace-nowrap rounded-lg bg-[#0d1526]/95 px-2.5 py-1 font-mono text-[11px] font-semibold tabular-nums text-white shadow-lg ring-1 ring-white/20 backdrop-blur-xl"
              >
                {formatClock(hoverTime.sec)}
                {hoverTime.chapter ? ` · ${hoverTime.chapter}` : ""}
              </span>
            )}
            <div className="relative h-[3.5px] w-full overflow-hidden rounded-full bg-white/25 transition-[height] duration-150 group-hover/scrub:h-[5.5px]">
              <div
                className="absolute inset-y-0 left-0 rounded-full bg-white/35"
                style={{ width: `${bufferedPct}%` }}
              />
              {introStartPct !== null && introWidthPct !== null && (
                <div
                  className="absolute inset-y-0 bg-amber-300/85"
                  style={{ left: `${introStartPct}%`, width: `${introWidthPct}%` }}
                />
              )}
              {outroStartPct !== null && outroWidthPct !== null && (
                <div
                  className="absolute inset-y-0 bg-amber-300/85"
                  style={{ left: `${outroStartPct}%`, width: `${outroWidthPct}%` }}
                />
              )}
              {abStartPct !== null && abWidthPct !== null && (
                <div
                  className="absolute inset-y-0 bg-cyan-300/90"
                  style={{ left: `${abStartPct}%`, width: `${abWidthPct}%` }}
                />
              )}
              {/* Chapter dividers on the YouTube scrub bar */}
              {duration > 0 &&
                chapters.slice(1).map((ch) => (
                  <span
                    key={ch.id}
                    aria-hidden="true"
                    style={{ left: `${(ch.start / duration) * 100}%` }}
                    className="pointer-events-none absolute inset-y-0 z-[2] w-[2px] -translate-x-1/2 bg-black/80"
                  />
                ))}
              <div
                className="absolute inset-y-0 left-0 rounded-full bg-gradient-to-r from-[#8ea2ff] via-[#b8caff] to-white"
                style={{ width: `${playedPct}%` }}
              />
            </div>
            <span
              style={{ left: `${playedPct}%` }}
              className={`pointer-events-none absolute h-3 w-3 -translate-x-1/2 rounded-full bg-white shadow-[0_0_10px_rgba(182,202,255,0.95)] transition-transform duration-150 sm:h-3.5 sm:w-3.5 ${
                dragging ? "scale-125" : "scale-95 sm:scale-0 sm:group-hover/scrub:scale-100"
              }`}
            />
          </div>

          {/* Spacious Balanced Control Row */}
          <div className="mt-0.5 flex items-center justify-between gap-1 sm:gap-2">
            {/* Left cluster: Play, Prev/Next, Seek, Volume, Timecode, Chapter pill */}
            <div className="flex min-w-0 items-center gap-0.5 sm:gap-1">
              <button
                type="button"
                onClick={togglePlay}
                aria-label={playing ? "Pause" : "Play"}
                className="press flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-white transition hover:bg-white/15"
              >
                {playing ? <BsPauseFill size={22} /> : <BsPlayFill size={22} className="ml-0.5" />}
              </button>

              {!isMiniplayer && hasPrev && onPrevEpisode && (
                <button
                  type="button"
                  onClick={onPrevEpisode}
                  aria-label="Previous episode"
                  title="Previous episode (Shift+P)"
                  className="press hidden h-9 w-9 shrink-0 items-center justify-center rounded-full text-white/85 transition hover:bg-white/15 hover:text-white md:flex"
                >
                  <BsSkipStartFill size={18} />
                </button>
              )}

              {!isMiniplayer && hasNext && onNextEpisode && (
                <button
                  type="button"
                  onClick={onNextEpisode}
                  aria-label="Next episode"
                  title="Next episode (Shift+N)"
                  className="press hidden h-9 w-9 shrink-0 items-center justify-center rounded-full text-white/85 transition hover:bg-white/15 hover:text-white md:flex"
                >
                  <BsSkipEndFill size={18} />
                </button>
              )}

              {!isMiniplayer && (
                <button
                  type="button"
                  onClick={() => seekBy(-playbackPrefs.seekStep)}
                  aria-label={`Rewind ${playbackPrefs.seekStep} seconds`}
                  title={`Rewind ${playbackPrefs.seekStep}s`}
                  className="press hidden h-9 w-9 shrink-0 items-center justify-center rounded-full text-white/85 transition hover:bg-white/15 hover:text-white sm:flex"
                >
                  <BsArrowCounterclockwise size={16} />
                </button>
              )}

              {!isMiniplayer && (
                <button
                  type="button"
                  onClick={() => seekBy(playbackPrefs.seekStep)}
                  aria-label={`Forward ${playbackPrefs.seekStep} seconds`}
                  title={`Forward ${playbackPrefs.seekStep}s`}
                  className="press hidden h-9 w-9 shrink-0 items-center justify-center rounded-full text-white/85 transition hover:bg-white/15 hover:text-white sm:flex"
                >
                  <BsArrowClockwise size={16} />
                </button>
              )}

              {/* Volume cluster */}
              <div className="group/vol flex items-center">
                <button
                  type="button"
                  onClick={toggleMute}
                  aria-label={muted ? "Unmute" : "Mute"}
                  className="press flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-white/90 transition hover:bg-white/15 hover:text-white"
                >
                  {muted || volume === 0 ? <BsVolumeMuteFill size={18} /> : <BsVolumeUpFill size={18} />}
                </button>
                <div className="hidden w-0 overflow-hidden transition-[width] duration-200 group-hover/vol:w-20 group-focus-within/vol:w-20 sm:block">
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.05}
                    value={muted ? 0 : volume}
                    aria-label="Volume"
                    onChange={(e) => changeVolume(Number(e.target.value))}
                    className="mx-1.5 h-1.5 w-16 cursor-pointer accent-[var(--accent)]"
                  />
                </div>
              </div>

              {/* Clickable Timecode */}
              <button
                type="button"
                onClick={() => setShowRemaining((v) => !v)}
                aria-label="Toggle remaining time display"
                title="Click to toggle remaining time"
                className="tnum whitespace-nowrap rounded-full px-1.5 py-1 text-[11px] font-medium text-white/80 transition hover:bg-white/10 hover:text-white sm:ml-1 sm:px-2 sm:text-[12px]"
              >
                <span className="font-semibold text-white">{formatClock(currentTime)}</span>
                <span className="mx-0.5 text-white/40 sm:mx-1">/</span>
                <span>
                  {showRemaining && duration > currentTime
                    ? `−${formatClock(duration - currentTime)}`
                    : formatClock(duration)}
                </span>
              </button>

              {/* YouTube Active Chapter Pill (opens Chapters menu) */}
              {!isMiniplayer && activeChapter && chapters.length > 0 && (
                <button
                  type="button"
                  onClick={() => setMenu((m) => (m === "chapters" ? null : "chapters"))}
                  aria-label={`Chapter: ${activeChapter.label}`}
                  className="press hidden max-w-[140px] items-center gap-0.5 truncate rounded-full px-2 py-1 text-[11.5px] font-semibold text-white/80 transition hover:bg-white/12 hover:text-white lg:inline-flex"
                >
                  <span className="text-white/35">·</span>
                  <span className="truncate">{activeChapter.label}</span>
                  <BsChevronRight size={10} className="shrink-0 opacity-65" />
                </button>
              )}
            </div>

            {/* Right cluster: Autoplay switch, CC, Servers, Quality, Speed, Settings, Miniplayer, Theater, PiP, Fullscreen */}
            <div className="flex shrink-0 items-center gap-0.5 sm:gap-1">
              {/* YouTube Autoplay Next Switch */}
              {!isMiniplayer && onToggleAutoNext && typeof autoNext === "boolean" && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={autoNext}
                  onClick={() => {
                    onToggleAutoNext();
                    flashBadge(autoNext ? "Autoplay off" : "Autoplay on", "center");
                  }}
                  aria-label={autoNext ? "Autoplay is on" : "Autoplay is off"}
                  title={autoNext ? "Autoplay next episode is on" : "Autoplay next episode is off"}
                  className="press hidden h-10 items-center justify-center rounded-full px-2 transition hover:bg-white/15 md:flex"
                >
                  <span
                    className={`relative inline-flex h-4 w-8 items-center rounded-full transition-colors ${
                      autoNext ? "bg-[var(--accent)]/60" : "bg-white/25"
                    }`}
                  >
                    <span
                      className={`flex h-4 w-4 items-center justify-center rounded-full bg-white text-[#0b1224] shadow transition-transform ${
                        autoNext ? "translate-x-4" : "translate-x-0"
                      }`}
                    >
                      {autoNext ? <BsPlayFill size={10} className="ml-0.5" /> : <BsPauseFill size={10} />}
                    </span>
                  </span>
                </button>
              )}

              {/* Subtitles / CC */}
              {!isMiniplayer && (
                <button
                  type="button"
                  onClick={() => setMenu((m) => (m === "cc" ? null : "cc"))}
                  aria-label="Subtitles and captions"
                  aria-expanded={menu === "cc"}
                  className={`press flex h-10 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-semibold transition whitespace-nowrap ${
                    menu === "cc"
                      ? "bg-white/22 text-white"
                      : activeTrackUrl !== "off"
                        ? "text-[var(--accent)] hover:bg-white/15"
                        : "text-white/85 hover:bg-white/15 hover:text-white"
                  }`}
                >
                  {activeTrackUrl !== "off" ? <BsBadgeCcFill size={17} /> : <BsBadgeCc size={17} />}
                  <span className="hidden xl:inline">CC</span>
                </button>
              )}

              {/* Direct Server Switcher */}
              {!isMiniplayer && onSelectServer && (
                <button
                  type="button"
                  onClick={() => setMenu((m) => (m === "servers" ? null : "servers"))}
                  aria-label="Switch streaming server"
                  aria-expanded={menu === "servers"}
                  title="Switch ad-free server"
                  className={`press flex h-10 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-semibold transition whitespace-nowrap ${
                    menu === "servers"
                      ? "bg-white/22 text-white"
                      : "text-white/90 hover:bg-white/15 hover:text-white"
                  }`}
                >
                  <BsHddStack size={15} />
                  <span className="hidden xl:inline">{sourceLabel ?? "Server"}</span>
                </button>
              )}

              {/* Quality (Desktop direct button; accessible inside Tools on mobile) */}
              {!isMiniplayer && levels.length > 0 && (
                <button
                  type="button"
                  onClick={() => setMenu((m) => (m === "quality" ? null : "quality"))}
                  aria-label={`Video quality: ${qualityButtonLabel}`}
                  aria-expanded={menu === "quality"}
                  className={`press hidden h-10 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-semibold transition whitespace-nowrap sm:flex ${
                    menu === "quality"
                      ? "bg-white/22 text-white"
                      : "text-white/90 hover:bg-white/15"
                  }`}
                >
                  <span className="tnum">{qualityButtonLabel}</span>
                </button>
              )}

              {/* Speed (Desktop direct button; accessible inside Tools on mobile) */}
              {!isMiniplayer && (
                <button
                  type="button"
                  onClick={() => setMenu((m) => (m === "speed" ? null : "speed"))}
                  aria-label={`Playback speed: ${speed}x`}
                  aria-expanded={menu === "speed"}
                  className={`press hidden h-10 items-center gap-1 rounded-full px-2 text-[12px] font-semibold transition whitespace-nowrap md:flex ${
                    menu === "speed"
                      ? "bg-white/22 text-white"
                      : "text-white/85 hover:bg-white/15 hover:text-white"
                  }`}
                >
                  <BsSpeedometer2 size={14} />
                  <span className="tnum">{speed}×</span>
                </button>
              )}

              {/* Player Settings (YouTube Gear: Stable Vol, Ambient, Loop, Quality, Speed, Audio Boost, Fit, Sleep, Stats) */}
              {!isMiniplayer && (
                <button
                  type="button"
                  onClick={() => setMenu((m) => (m === "tools" ? null : "tools"))}
                  aria-label="Player tools and settings"
                  aria-expanded={menu === "tools"}
                  title="Settings"
                  className={`press flex h-10 w-10 items-center justify-center rounded-full transition ${
                    menu === "tools"
                      ? "bg-white/22 text-white"
                      : audioBoost > 1 || stableVolume || loopVideo || sleepTimer !== "off" || pinControls || colorProfile !== "standard" || abLoop.a !== null
                        ? "text-[var(--accent)] hover:bg-white/15"
                        : "text-white/90 hover:bg-white/15 hover:text-white"
                  }`}
                >
                  <BsSliders size={15} />
                </button>
              )}

              {/* YouTube Miniplayer (I) */}
              {onToggleMiniplayer && !isFullscreen && (
                <button
                  type="button"
                  onClick={() => {
                    onToggleMiniplayer();
                    flashBadge(isMiniplayer ? "Expanded player" : "Miniplayer", "center");
                  }}
                  aria-label={isMiniplayer ? "Expand miniplayer" : "Miniplayer"}
                  title={isMiniplayer ? "Expand (I)" : "Miniplayer (I)"}
                  className={`press flex h-9 w-9 items-center justify-center rounded-full transition sm:h-10 sm:w-10 ${
                    isMiniplayer
                      ? "bg-white/20 text-[var(--accent)]"
                      : "hidden text-white/85 hover:bg-white/15 hover:text-white sm:flex"
                  }`}
                >
                  <BsWindowStack size={15} />
                </button>
              )}

              {/* YouTube Theater Mode (T) */}
              {!isMiniplayer && onToggleTheater && !isFullscreen && (
                <button
                  type="button"
                  onClick={() => {
                    onToggleTheater();
                    flashBadge(isTheater ? "Default view" : "Theater mode", "center");
                  }}
                  aria-label={isTheater ? "Default view" : "Theater mode"}
                  title={isTheater ? "Default view (T)" : "Theater mode (T)"}
                  className={`press hidden h-10 w-10 items-center justify-center rounded-full transition lg:flex ${
                    isTheater
                      ? "bg-white/20 text-[var(--accent)]"
                      : "text-white/85 hover:bg-white/15 hover:text-white"
                  }`}
                >
                  <BsAspectRatio size={16} />
                </button>
              )}

              {/* Picture in Picture */}
              {!isMiniplayer && pipSupported && (
                <button
                  type="button"
                  onClick={() => void togglePip()}
                  aria-label="Picture in picture"
                  title="Picture in picture"
                  className="press hidden h-10 w-10 items-center justify-center rounded-full text-white/85 transition hover:bg-white/15 hover:text-white sm:flex"
                >
                  <BsPip size={15} />
                </button>
              )}

              {/* Fullscreen / Landscape */}
              <button
                type="button"
                onClick={handleFullscreen}
                aria-label={isFullscreen ? "Exit fullscreen" : "Fullscreen"}
                title={isFullscreen ? "Exit fullscreen (F)" : "Fullscreen (F)"}
                className="press flex h-9 w-9 items-center justify-center rounded-full text-white transition hover:bg-white/15 sm:h-10 sm:w-10"
              >
                {isFullscreen ? <BsFullscreenExit size={16} /> : <BsFullscreen size={16} />}
              </button>
            </div>
          </div>

          {/* Unclipped Modular Menus (Portaled Bottom Sheet on Mobile, Crisp Popover on Desktop) */}
          <PlayerMenus
            menu={menu}
            onClose={() => setMenu(null)}
            onSelectMenu={(next) => setMenu(next)}
            safeTracks={safeTracks}
            customSubTrack={customSubTrack}
            activeTrackUrl={activeTrackUrl}
            onSelectTrack={(url) => setActiveTrackUrl(url)}
            onTriggerLocalSub={() => subInputRef.current?.click()}
            subtitlesPrefs={subtitlesPrefs}
            onUpdateSubtitles={setSubtitlesPrefs}
            onApplySubPreset={applySubtitlePreset}
            onSelectServer={onSelectServer}
            serverMode={serverMode}
            sourceId={sourceId}
            backupCount={backupCount}
            levels={levels}
            selectedLevel={selectedLevel}
            activeHeight={activeHeight}
            onChooseQuality={chooseQuality}
            speed={speed}
            speedSteps={SPEED_STEPS}
            onChooseSpeed={chooseSpeed}
            chapters={chapters}
            activeChapterId={activeChapter?.id ?? null}
            onJumpToChapter={(sec) => {
              if (videoRef.current) {
                videoRef.current.currentTime = sec;
                setCurrentTime(sec);
              }
            }}
            loopVideo={loopVideo}
            onToggleLoopVideo={toggleLoopVideo}
            ambientMode={effectiveAmbient}
            onToggleAmbientMode={() => {
              toggleAmbient();
              flashBadge(effectiveAmbient ? "Ambient mode off" : "Ambient mode on", "center");
            }}
            stableVolume={stableVolume}
            onToggleStableVolume={toggleStableVolume}
            isTheater={isTheater}
            onToggleTheater={onToggleTheater}
            isMiniplayer={isMiniplayer}
            onToggleMiniplayer={onToggleMiniplayer}
            audioBoost={audioBoost}
            onChangeAudioBoost={handleAudioBoost}
            fitMode={fitMode}
            onChangeFitMode={(mode) => {
              setFitMode(mode);
              flashBadge(
                mode === "cover" ? "Zoom Fill" : mode === "fill" ? "Stretch" : "Fit Screen",
                "center"
              );
            }}
            colorProfile={colorProfile}
            onChangeColorProfile={(profile) => {
              setColorProfile(profile);
              flashBadge(
                profile === "standard"
                  ? "Standard picture"
                  : profile === "vivid"
                    ? "Anime Vivid picture"
                    : profile === "cinema"
                      ? "Warm Cinema picture"
                      : "Night Comfort picture",
                "center"
              );
            }}
            abLoop={abLoop}
            onCycleAbLoop={cycleAbLoop}
            onClearAbLoop={clearAbLoop}
            onStepFrame={stepFrame}
            sleepTimer={sleepTimer}
            sleepRemainingLabel={sleepRemainingLabel}
            onChangeSleepTimer={handleSleepTimer}
            pinControls={pinControls}
            onTogglePinControls={() => {
              setPinControls((v) => {
                const next = !v;
                flashBadge(next ? "Controls pinned open" : "Controls auto-hide", "center");
                return next;
              });
            }}
            showStats={showStats}
            onToggleStats={() => setShowStats((v) => !v)}
            onShowShortcuts={() => setShowShortcuts(true)}
            onScreenshot={captureScreenshot}
            onSkipOpening={duration > 120 ? skipOpening : undefined}
          />
        </div>
      </div>

      {/* Complete YouTube Keyboard Shortcuts Cheat-Sheet Overlay (? key) */}
      {showShortcuts && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Player keyboard shortcuts"
          onClick={(e) => {
            e.stopPropagation();
            setShowShortcuts(false);
          }}
          className="absolute inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-md"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-[420px] rounded-[22px] bg-[#0c1324]/96 p-4 shadow-2xl ring-1 ring-white/18"
          >
            <div className="mb-3 flex items-center justify-between">
              <p className="text-[13px] font-bold text-white">Player Keyboard Shortcuts</p>
              <button
                type="button"
                onClick={() => setShowShortcuts(false)}
                className="rounded-full bg-white/10 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-white/20"
              >
                Esc
              </button>
            </div>
            <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[11.5px]">
              {[
                ["Space / K", "Play · Pause"],
                ["← / →", "Seek ±5s"],
                ["J / L", "Seek ±10s"],
                ["Home / End", "Start / End"],
                ["0–9", "Jump 0–90%"],
                ["Shift+N / P", "Next / Prev ep"],
                ["T / I / F", "Theater / Mini / Full"],
                ["M / ↑ / ↓", "Mute · Volume"],
                ["C / + / −", "Captions · Size"],
                ["< / >", "Speed 0.25–2×"],
                [", / .", "Frame step (paused)"],
                ["S / A", "+85s OP · A–B Loop"],
              ].map(([k, desc]) => (
                <div key={k} className="flex items-center justify-between gap-2 py-0.5">
                  <span className="text-white/70">{desc}</span>
                  <kbd className="rounded-md bg-white/12 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
                    {k}
                  </kbd>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
