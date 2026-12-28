import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AiOutlineFullscreen,
  AiOutlineFullscreenExit,
} from "react-icons/ai";
import {
  BsArrowCounterclockwise,
  BsArrowClockwise,
  BsFillPauseFill,
  BsFillPlayFill,
  BsVolumeMuteFill,
  BsVolumeUpFill,
} from "react-icons/bs";
import { TbSettings, TbPictureInPictureTop } from "react-icons/tb";
import { HiOutlineChatAlt2 } from "react-icons/hi";
import { safeSetPointerCapture } from "@/lib/browserCompat";
import {
  isAndroidPipActive,
  subscribeAndroidPipActions,
  subscribeAndroidPipMode,
  syncAndroidPipState,
} from "@/lib/androidPipBridge";
import { exitFullscreen, fullscreenElement, requestFullscreen } from "@/lib/landscape";

export interface SubtitleTrack {
  label: string;
  lang: string;
  src: string;
}

export interface SkipMarker {
  start: number;
  end: number;
  label: string;
}

export interface OtakuPlayerError {
  message: string;
  code?: number;
  stalled?: boolean;
}

interface OtakuPlayerProps {
  src: string;
  poster?: string;
  title: string;
  subtitleTracks?: SubtitleTrack[];
  onEnded?: () => void;
  onError?: (error: OtakuPlayerError) => void;
  onFatal?: (error: OtakuPlayerError) => void;
  autoPlay?: boolean;
  initialTime?: number;
  onProgress?: (t: number) => void;
  skipMarkers?: SkipMarker[];
}

const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];
const STALL_FATAL_MS = 10_000;

function describeMediaError(error: MediaError | null): string {
  switch (error?.code) {
    case 1:
      return "Playback was aborted before the video finished loading.";
    case 2:
      return "A network error interrupted video playback.";
    case 3:
      return "The video could not be decoded by this browser.";
    case 4:
      return "This video source is unavailable or unsupported.";
    default:
      return "Video playback failed unexpectedly.";
  }
}

const formatTime = (t: number) => {
  if (!Number.isFinite(t) || t < 0) return "0:00";
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
};

const OtakuPlayer: React.FC<OtakuPlayerProps> = ({
  src,
  poster,
  title,
  subtitleTracks = [],
  onEnded,
  onError,
  onFatal,
  autoPlay = false,
  initialTime,
  onProgress,
  skipMarkers = [],
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const hideTimer = useRef<number | undefined>(undefined);
  const clickTimer = useRef<number | undefined>(undefined);
  const seekRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuScrollRef = useRef<HTMLDivElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);

  const [playing, setPlaying] = useState(false);
  const [duration, setDuration] = useState(0);
  const [current, setCurrent] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  const [buffering, setBuffering] = useState(true);
  const [fullscreen, setFullscreen] = useState(false);
  const [pip, setPip] = useState(false);
  const [isAndroidPip, setIsAndroidPip] = useState<boolean>(() => isAndroidPipActive());
  const [controlsVisible, setControlsVisible] = useState(true);
  const [menu, setMenu] = useState<null | "settings" | "subs">(null);
  const [menuPosition, setMenuPosition] = useState({ right: 20, bottom: 60 });
  const [activeTrack, setActiveTrack] = useState(-1); // -1 = off, 0..n index
  const [hoverTime, setHoverTime] = useState<number | null>(null);
  const [hoverX, setHoverX] = useState(0);
  const [flash, setFlash] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const activeMarker = skipMarkers.find((m) => current >= m.start && current < m.end && m.end <= duration);

  const ccAvailable = subtitleTracks.length > 0;
  const pipSupported =
    typeof document !== "undefined" && "pictureInPictureEnabled" in document;

  const closeMenu = () => {
    setMenu(null);
    menuTriggerRef.current?.focus({ preventScroll: true });
  };
  const toggleMenu = (next: "settings" | "subs", trigger: HTMLButtonElement) => {
    menuTriggerRef.current = trigger;
    setMenu((current) => current === next ? null : next);
  };

  useEffect(() => {
    if (!menu) return;
    const place = () => {
      const parent = containerRef.current?.getBoundingClientRect();
      const trigger = menuTriggerRef.current?.getBoundingClientRect();
      if (!parent || !trigger) return;
      const next = { right: Math.max(12, parent.right - trigger.right), bottom: parent.bottom - trigger.top + 7 };
      setMenuPosition((current) => current.right === next.right && current.bottom === next.bottom ? current : next);
      const selected = menuRef.current?.querySelector<HTMLElement>('[aria-checked="true"]');
      const panel = menuScrollRef.current;
      if (selected && panel && (selected.offsetTop < panel.scrollTop || selected.offsetTop + selected.offsetHeight > panel.scrollTop + panel.clientHeight)) {
        panel.scrollTop = Math.max(0, selected.offsetTop - (panel.clientHeight - selected.offsetHeight) / 2);
      }
    };
    place();
    const selected = menuRef.current?.querySelector<HTMLElement>('[aria-checked="true"]');
    selected?.focus({ preventScroll: true });
    const onOutside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menuRef.current?.contains(target) && !menuTriggerRef.current?.contains(target)) setMenu(null);
    };
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(place) : null;
    if (observer && containerRef.current) observer.observe(containerRef.current);
    document.addEventListener("pointerdown", onOutside);
    return () => { observer?.disconnect(); document.removeEventListener("pointerdown", onOutside); };
  }, [menu]);

  const onMenuKey = (event: React.KeyboardEvent<HTMLDivElement>) => {
    // A menu's Space/arrow keys must not also play, seek, or change volume.
    event.stopPropagation();
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") event.preventDefault();
      closeMenu();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? [])];
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
      : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  };

  // ── control visibility ─────────────────────────────────────
  const poke = useCallback(() => {
    setControlsVisible(true);
    window.clearTimeout(hideTimer.current);
    if (menu) return;
    hideTimer.current = window.setTimeout(() => {
      setControlsVisible(false);
      setMenu(null);
    }, 2600);
  }, [menu]);

  useEffect(() => {
    if (!playing || menu) setControlsVisible(true);
    else poke();
    return () => window.clearTimeout(hideTimer.current);
  }, [playing, menu, poke]);

  // ── fullscreen tracking ────────────────────────────────────
  useEffect(() => {
    const onChange = () =>
      setFullscreen(document.fullscreenElement === containerRef.current);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  // ── video element events ───────────────────────────────────
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    setErrorMessage(null);
    setBuffering(true);
    let stallTimer: number | undefined;
    const clearStallTimer = () => {
      if (stallTimer !== undefined) {
        window.clearTimeout(stallTimer);
        stallTimer = undefined;
      }
    };
    const syncDuration = () => {
      if (Number.isFinite(v.duration) && v.duration > 0) {
        setDuration(v.duration);
      }
    };
    const onTime = () => {
      clearStallTimer();
      setErrorMessage(null);
      syncDuration();
      if (!dragRef.current) setCurrent(v.currentTime);
      if (!v.ended) onProgress?.(v.currentTime);
      try {
        if (v.buffered.length) setBuffered(v.buffered.end(v.buffered.length - 1));
      } catch {
        /* ignore */
      }
    };
    const onMeta = () => {
      syncDuration();
      if (initialTime && initialTime > 0 && Number.isFinite(v.duration) && initialTime < v.duration - 5) {
        v.currentTime = initialTime;
        setCurrent(initialTime);
      }
    };
    if (v.readyState >= 1) onMeta();
    const onCanPlay = () => {
      clearStallTimer();
      setBuffering(false);
      setErrorMessage(null);
    };
    const onWait = () => setBuffering(true);
    const onPlaying = () => {
      clearStallTimer();
      setBuffering(false);
      setErrorMessage(null);
    };
    const onPlay = () => setPlaying(true);
    const onPause = () => {
      clearStallTimer();
      setPlaying(false);
    };
    const onEnded = () => {
      clearStallTimer();
      setBuffering(false);
      setPlaying(false);
      setControlsVisible(true);
    };
    const onVideoError = () => {
      clearStallTimer();
      setBuffering(false);
      setPlaying(false);
      setControlsVisible(true);
      const payload: OtakuPlayerError = {
        message: describeMediaError(v.error),
        code: v.error?.code,
        stalled: false,
      };
      setErrorMessage(payload.message);
      onError?.(payload);
      onFatal?.(payload);
    };
    const onStalled = () => {
      const stallPayload: OtakuPlayerError = {
        message: "Playback stalled while loading the video stream.",
        stalled: true,
      };
      setBuffering(true);
      onError?.(stallPayload);
      if (stallTimer === undefined) {
        stallTimer = window.setTimeout(() => {
          stallTimer = undefined;
          setBuffering(false);
          setPlaying(false);
          setControlsVisible(true);
          const fatalPayload: OtakuPlayerError = {
            message: "Video stream stalled and could not recover.",
            stalled: true,
          };
          setErrorMessage(fatalPayload.message);
          onFatal?.(fatalPayload);
        }, STALL_FATAL_MS);
      }
    };
    v.addEventListener("timeupdate", onTime);
    v.addEventListener("loadedmetadata", onMeta);
    v.addEventListener("durationchange", syncDuration);
    v.addEventListener("canplay", onCanPlay);
    v.addEventListener("waiting", onWait);
    v.addEventListener("playing", onPlaying);
    v.addEventListener("play", onPlay);
    v.addEventListener("pause", onPause);
    v.addEventListener("ended", onEnded);
    v.addEventListener("error", onVideoError);
    v.addEventListener("stalled", onStalled);
    return () => {
      clearStallTimer();
      v.removeEventListener("timeupdate", onTime);
      v.removeEventListener("loadedmetadata", onMeta);
      v.removeEventListener("durationchange", syncDuration);
      v.removeEventListener("canplay", onCanPlay);
      v.removeEventListener("waiting", onWait);
      v.removeEventListener("playing", onPlaying);
      v.removeEventListener("play", onPlay);
      v.removeEventListener("pause", onPause);
      v.removeEventListener("ended", onEnded);
      v.removeEventListener("error", onVideoError);
      v.removeEventListener("stalled", onStalled);
    };
  }, [src, initialTime, onProgress, onError, onFatal]);

  // ── subtitle tracks ────────────────────────────────────────
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const tracks = v.textTracks;
    for (let i = 0; i < tracks.length; i++) {
      tracks[i].mode = i === activeTrack ? "showing" : "hidden";
    }
  }, [activeTrack, src]);

  // ── actions ────────────────────────────────────────────────
  const flashTimer = useRef<number | undefined>(undefined);
  const showFlash = useCallback((text: string) => {
    setFlash(text);
    window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => setFlash(null), 700);
  }, []);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) void v.play();
    else v.pause();
  }, []);

  const seekBy = useCallback(
    (delta: number) => {
      const v = videoRef.current;
      if (!v) return;
      v.currentTime = Math.min(Math.max(0, v.currentTime + delta), v.duration || 0);
      setCurrent(v.currentTime);
      showFlash(`${delta > 0 ? "+" : ""}${delta}s`);
    },
    [showFlash]
  );

  const toggleMute = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !v.muted;
    setMuted(v.muted);
  }, []);

  const changeVolume = useCallback((value: number) => {
    const v = videoRef.current;
    if (!v) return;
    const next = Math.min(1, Math.max(0, value));
    v.volume = next;
    v.muted = next === 0;
    setVolume(next);
    setMuted(v.muted);
  }, []);

  const changeRate = useCallback((r: number) => {
    const v = videoRef.current;
    if (!v) return;
    v.playbackRate = r;
    setRate(r);
  }, []);

  const toggleFullscreen = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    if (fullscreenElement()) void exitFullscreen();
    else void requestFullscreen(el);
  }, []);

  const togglePip = useCallback(async () => {
    const v = videoRef.current;
    if (!v || !pipSupported) return;
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else {
        await v.requestPictureInPicture();
        setPip(true);
      }
    } catch {
      /* not allowed */
    }
  }, [pipSupported]);

  const cycleSubtitles = useCallback(() => {
    if (!ccAvailable) return;
    const next = activeTrack >= subtitleTracks.length - 1 ? -1 : activeTrack + 1;
    setActiveTrack(next);
    showFlash(next === -1 ? "Subtitles off" : `CC · ${subtitleTracks[next].label}`);
  }, [activeTrack, subtitleTracks, ccAvailable, showFlash]);

  // ── seek bar pointer handling ──────────────────────────────
  const timeFromEvent = useCallback((clientX: number) => {
    const el = seekRef.current;
    if (!el || !duration) return 0;
    const rect = el.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return ratio * duration;
  }, [duration]);

  const onSeekPointerDown = useCallback(
    (e: React.PointerEvent) => {
      dragRef.current = true;
      safeSetPointerCapture(e.target as HTMLElement, e.pointerId);
      const t = timeFromEvent(e.clientX);
      setCurrent(t);
      if (videoRef.current) videoRef.current.currentTime = t;
    },
    [timeFromEvent]
  );

  const onSeekPointerMove = useCallback(
    (e: React.PointerEvent) => {
      const el = seekRef.current;
      if (el) {
        const rect = el.getBoundingClientRect();
        setHoverX(e.clientX - rect.left);
      }
      setHoverTime(timeFromEvent(e.clientX));
      if (dragRef.current && videoRef.current) {
        const t = timeFromEvent(e.clientX);
        setCurrent(t);
        videoRef.current.currentTime = t;
      }
    },
    [timeFromEvent]
  );

  const onSeekPointerUp = useCallback(() => {
    dragRef.current = false;
  }, []);

  // ── keyboard shortcuts ─────────────────────────────────────
  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (
        e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey ||
        (e.target instanceof HTMLElement && (e.target.isContentEditable || e.target.closest("input, textarea, select"))) ||
        (e.key === " " && e.target instanceof Element && e.target.closest("button, a, [role=button]"))
      )
        return;
      switch (e.key.toLowerCase()) {
        case " ":
        case "k":
          e.preventDefault();
          togglePlay();
          break;
        case "arrowright":
          seekBy(5);
          break;
        case "arrowleft":
          seekBy(-5);
          break;
        case "l":
          seekBy(10);
          break;
        case "j":
          seekBy(-10);
          break;
        case "m":
          toggleMute();
          break;
        case "f":
          toggleFullscreen();
          break;
        case "c":
          cycleSubtitles();
          break;
        case "arrowup":
          e.preventDefault();
          changeVolume(volume + 0.1);
          break;
        case "arrowdown":
          e.preventDefault();
          changeVolume(volume - 0.1);
          break;
        default:
          break;
      }
      poke();
    },
    [togglePlay, seekBy, toggleMute, toggleFullscreen, cycleSubtitles, changeVolume, volume, poke]
  );

  const progress = duration ? (current / duration) * 100 : 0;
  const bufferedPct = duration ? (buffered / duration) * 100 : 0;

  useEffect(() => {
    syncAndroidPipState(playing, Boolean(activeMarker));
  }, [playing, activeMarker]);

  useEffect(() => {
    return () => {
      syncAndroidPipState(false, false);
    };
  }, []);

  useEffect(() => {
    return subscribeAndroidPipMode((active) => {
      setIsAndroidPip(active);
      if (active) {
        setMenu(null);
        setControlsVisible(false);
      } else {
        setControlsVisible(true);
      }
    });
  }, []);

  useEffect(() => {
    return subscribeAndroidPipActions((action) => {
      if (action === "toggle-play") {
        togglePlay();
      } else if (action === "forward-10") {
        seekBy(10);
      } else if (action === "skip-intro") {
        const v = videoRef.current;
        if (activeMarker && v) {
          v.currentTime = activeMarker.end;
          setCurrent(activeMarker.end);
        } else {
          seekBy(85);
        }
      } else if (action === "pip-dismissed") {
        const v = videoRef.current;
        if (v && !v.paused) {
          v.pause();
        }
      }
    });
  }, [togglePlay, seekBy, activeMarker]);

  const cursorClass = controlsVisible && !isAndroidPip ? "cursor-default" : "cursor-none";

  const menuBtn =
    "flex h-9 w-9 items-center justify-center rounded-md text-white/80 transition hover:bg-white/10 hover:text-white";

  return (
    <div
      ref={containerRef}
      data-native-cursor
      data-android-pip={isAndroidPip ? "true" : undefined}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onMouseMove={poke}
      onMouseLeave={() => playing && !menu && setControlsVisible(false)}
      className={`otaku-player-root group/player relative w-full overflow-hidden bg-black outline-none ${cursorClass} ${
        fullscreen || isAndroidPip ? "h-full" : "aspect-video"
      }`}
    >
      <video
        ref={videoRef}
        key={src}
        src={src}
        poster={poster}
        className="h-full w-full"
        autoPlay={autoPlay}
        playsInline
        onEnded={onEnded}
        onClick={() => {
          window.clearTimeout(clickTimer.current);
          clickTimer.current = window.setTimeout(togglePlay, 200);
        }}
        onDoubleClick={() => {
          window.clearTimeout(clickTimer.current);
          toggleFullscreen();
        }}
      >
        {subtitleTracks.map((t) => (
          <track
            key={t.lang}
            kind="subtitles"
            label={t.label}
            srcLang={t.lang}
            src={t.src}
          />
        ))}
      </video>

      {/* buffering spinner */}
      {!isAndroidPip && buffering && playing && !errorMessage && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="h-14 w-14 animate-spin rounded-full border-[3px] border-white/15 border-t-red-600" />
        </div>
      )}

      {/* built-in error fallback when parent doesn't render its own recovery overlay */}
      {!isAndroidPip && errorMessage && !onFatal && (
        <div role="alert" className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-black/80 px-6 text-center">
          <p className="text-sm font-semibold text-white">Playback failed</p>
          <p className="max-w-xs text-xs text-white/70">{errorMessage}</p>
        </div>
      )}

      {/* action flash */}
      {!isAndroidPip && flash && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <span className="glass-strong liquid-player-pill rounded-full px-5 py-2 text-sm font-bold text-[var(--ink)]">
            {flash}
          </span>
        </div>
      )}

      {/* OP/ED skip marker */}
      {!isAndroidPip && activeMarker && playing && (
        <button
          onClick={() => {
            const v = videoRef.current;
            if (v) {
              v.currentTime = activeMarker.end;
              setCurrent(activeMarker.end);
            }
          }}
          className="glass-strong liquid-primary liquid-player-pill absolute bottom-24 right-5 z-20 flex items-center gap-2 rounded-full px-4 py-2 text-sm font-bold text-[var(--ink)] shadow-[0_10px_28px_-10px_var(--red-glow)] transition hover:-translate-y-0.5 animate-[fadeup_0.3s_ease]"
        >
          Skip {activeMarker.label}
          <BsArrowClockwise size={15} />
        </button>
      )}

      {/* big center play state */}
      {!isAndroidPip && !playing && !buffering && !errorMessage && (
        <button
          onClick={togglePlay}
          aria-label="Play"
          className="press glass-strong liquid-primary liquid-player-pill absolute inset-0 m-auto flex h-20 w-20 items-center justify-center rounded-full text-[var(--ink)] shadow-[0_0_48px_var(--red-glow)] transition hover:scale-110"
        >
          <BsFillPlayFill size={38} className="ml-1" />
        </button>
      )}

      {/* top bar (fullscreen) */}
      {!isAndroidPip && fullscreen && (
        <div
          className={`absolute inset-x-0 top-0 flex items-center justify-between bg-gradient-to-b from-black/80 to-transparent px-5 py-4 transition-opacity duration-300 ${
            controlsVisible ? "opacity-100" : "opacity-0"
          }`}
        >
          <p className="truncate text-sm font-semibold text-white md:text-base">{title}</p>
          <span className="glass liquid-player-pill rounded-full px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-[var(--accent)]">
            Zenkai Player
          </span>
        </div>
      )}

      {/* bottom controls */}
      {!isAndroidPip && (
      <div
        className={`absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/95 via-black/60 to-transparent px-4 pb-3 pt-10 transition-opacity duration-300 ${
          controlsVisible || !playing ? "opacity-100" : "pointer-events-none opacity-0"
        }`}
      >
        {/* seek bar */}
        <div
          ref={seekRef}
          role="slider"
          aria-label="Seek"
          aria-valuemin={0}
          aria-valuemax={Math.floor(duration)}
          aria-valuenow={Math.floor(current)}
          onPointerDown={onSeekPointerDown}
          onPointerMove={onSeekPointerMove}
          onPointerUp={onSeekPointerUp}
          onPointerLeave={() => setHoverTime(null)}
          className="group/seek relative mb-2 h-4 cursor-pointer touch-none"
        >
          <div className="absolute inset-x-0 top-1/2 h-[3px] -translate-y-1/2 overflow-hidden rounded-full bg-white/20 transition-transform duration-150 group-hover/seek:scale-y-[1.65]">
            <div
              className="absolute inset-y-0 left-0 w-full origin-left rounded-full bg-white/30"
              style={{ transform: `scaleX(${bufferedPct / 100})` }}
            />
            <div
              className="absolute inset-y-0 left-0 w-full origin-left rounded-full bg-[var(--accent)]"
              style={{ transform: `scaleX(${progress / 100})` }}
            />
          </div>
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 flex items-center"
            style={{ transform: `translate3d(${progress}%, 0, 0)` }}
          >
            <div className="h-3.5 w-3.5 -translate-x-1/2 rounded-full bg-[var(--accent)] opacity-0 shadow transition-opacity group-hover/seek:opacity-100" />
          </div>
          {hoverTime !== null && (
            <div
              className="glass-strong liquid-player-pill pointer-events-none absolute bottom-5 -translate-x-1/2 rounded-lg px-2 py-1 text-[11px] font-bold text-[var(--ink)]"
              style={{ left: Math.min(Math.max(hoverX, 24), (seekRef.current?.clientWidth ?? 300) - 24) }}
            >
              {formatTime(hoverTime)}
            </div>
          )}
        </div>

        <div className="glass-soft liquid-clear liquid-player-toolbar flex items-center gap-1.5">
          <button onClick={togglePlay} aria-label="Play or pause" className={menuBtn}>
            {playing ? <BsFillPauseFill size={22} /> : <BsFillPlayFill size={22} />}
          </button>
          <button
            onClick={() => seekBy(-10)}
            aria-label="Back 10 seconds"
            className={`${menuBtn} max-[419px]:hidden`}
          >
            <BsArrowCounterclockwise size={17} />
          </button>
          <button
            onClick={() => seekBy(10)}
            aria-label="Forward 10 seconds"
            className={`${menuBtn} max-[419px]:hidden`}
          >
            <BsArrowClockwise size={17} />
          </button>

          {/* volume */}
          <div className="group/vol flex items-center">
            <button onClick={toggleMute} aria-label="Mute" className={menuBtn}>
              {muted || volume === 0 ? <BsVolumeMuteFill size={19} /> : <BsVolumeUpFill size={19} />}
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={muted ? 0 : volume}
              onChange={(e) => changeVolume(Number(e.target.value))}
              aria-label="Volume"
              className="vol-slider w-0 opacity-0 transition-all duration-300 group-hover/vol:w-20 group-hover/vol:opacity-100"
            />
          </div>

          <span className="ml-1 text-[11px] font-medium tabular-nums text-white/80 sm:text-xs">
            {formatTime(current)} <span className="text-white/45">/</span> {formatTime(duration)}
          </span>

          <div className="ml-auto flex items-center gap-0.5 sm:gap-1">
            {/* subtitles menu */}
            {ccAvailable && (
              <div className="relative">
                <button
                  onClick={(event) => toggleMenu("subs", event.currentTarget)}
                  aria-label="Subtitles" aria-haspopup="menu" aria-expanded={menu === "subs"}
                  className={`${menuBtn} ${activeTrack >= 0 ? "text-[var(--accent)]" : ""}`}
                >
                  <HiOutlineChatAlt2 size={18} />
                </button>
              </div>
            )}

            {/* settings (speed) */}
            <div className="relative">
              <button
                onClick={(event) => toggleMenu("settings", event.currentTarget)}
                aria-label="Playback settings" aria-haspopup="menu" aria-expanded={menu === "settings"}
                className={`${menuBtn} ${rate !== 1 ? "text-[var(--accent)]" : ""}`}
              >
                <TbSettings size={18} />
              </button>
            </div>

            {pipSupported && (
              <button
                onClick={() => void togglePip()}
                aria-label="Picture in picture"
                className={`${menuBtn} ${pip ? "text-[var(--accent)]" : ""}`}
              >
                <TbPictureInPictureTop size={18} />
              </button>
            )}

            <button onClick={toggleFullscreen} aria-label="Fullscreen" className={menuBtn}>
              {fullscreen ? (
                <AiOutlineFullscreenExit size={19} />
              ) : (
                <AiOutlineFullscreen size={19} />
              )}
            </button>
          </div>
        </div>
      </div>
      )}

      {/* A detached material, not glass nested inside another backdrop root. */}
      {!isAndroidPip && menu && (
        <div ref={menuRef} role="menu" aria-label={menu === "subs" ? "Subtitles" : "Playback speed"}
          onKeyDown={onMenuKey}
          className="glass-strong liquid-popover liquid-player-menu absolute z-30"
          style={{ ...menuPosition, width: menu === "subs" ? 176 : 144 }}>
          <div ref={menuScrollRef} className="liquid-surface-scroll">
            <p className="px-3 pb-1 pt-2 text-[10px] font-bold uppercase tracking-widest text-white/60">
              {menu === "subs" ? "Subtitles" : "Speed"}
            </p>
            {menu === "settings" ? RATES.map((r) => (
              <button key={r} type="button" role="menuitemradio" aria-checked={rate === r} tabIndex={-1}
                onClick={() => { changeRate(r); closeMenu(); }}
                className={`block w-full rounded-xl px-3 py-1.5 text-left text-[13px] transition hover:bg-white/10 ${rate === r ? "font-semibold text-[#c0dfff]" : "text-white/85"}`}>
                {r === 1 ? "Normal" : `${r}×`}
              </button>
            )) : [{ label: "Off", lang: "off" }, ...subtitleTracks].map((track, index) => (
              <button key={track.lang} type="button" role="menuitemradio" aria-checked={activeTrack === index - 1} tabIndex={-1}
                onClick={() => { setActiveTrack(index - 1); closeMenu(); }}
                className={`block w-full rounded-xl px-3 py-1.5 text-left text-[13px] transition hover:bg-white/10 ${activeTrack === index - 1 ? "font-semibold text-[#c0dfff]" : "text-white/85"}`}>
                {track.label}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

export default OtakuPlayer;
