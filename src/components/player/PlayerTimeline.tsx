import { memo, useEffect, useMemo, useRef, useState } from "react";
import { safeReleasePointerCapture, safeSetPointerCapture } from "@/lib/browserCompat";
import { formatClock } from "@/lib/clip";
import {
  createScrubCoalescer,
  SCRUB_SEEK_THROTTLE_MS,
  type ScrubCoalescer,
} from "@/lib/scrubCoalescer";
import {
  isRotatedLandscapeElement,
  visualHorizontalRatio,
  visualPointerDelta,
} from "@/lib/landscape";
import {
  skipMarkersFromProviderSpans,
  type SkipMarker,
  type SkipMarkerType,
  type SkipSpan,
} from "@/lib/nativeSource";
import type { PlaybackClockStore } from "@/lib/playbackClockStore";
import type { ThumbnailCue } from "@/lib/thumbnails";
import {
  computeFineScrubRatio,
  findChapterAt,
  type PlayerChapter,
} from "@/lib/youtubePlayerLogic";
import type { AbLoopState } from "@/components/player/types";

export interface PlayerTimelineProps {
  clockStore: PlaybackClockStore;
  duration: number;
  intro?: SkipSpan | null;
  outro?: SkipSpan | null;
  skipMarkers?: readonly SkipMarker[];
  abLoop: AbLoopState;
  chapters: readonly PlayerChapter[];
  dragging: boolean;
  onDraggingChange: (dragging: boolean) => void;
  onFineScrubbingChange: (fineScrubbing: boolean) => void;
  onSeekToRatio: (ratio: number, isFinal?: boolean) => void;
  /** Lazily resolved storyboard lookup function (null when no storyboard is active). */
  lookupThumbnail?: ((sec: number) => ThumbnailCue | null) | null;
  /** Route cross-origin sprite sheets through `/api/media` first when active. */
  preferRelay?: boolean;
  /** Helper to build the `/api/media?u=...` relay URL for sprite fallback. */
  relayAssetUrl?: (url: string) => string;
  /** Notify parent on first timeline hover/scrub so lazy storyboard loading can begin. */
  onTimelineInteract?: () => void;
  /** Optional precomputed SVG path for the spoiler-free 100-bucket hype heatmap curve. */
  hypeHeatmapPath?: string | null;
}

type SpriteImageState =
  | { status: "loading" }
  | { status: "ready"; src: string; naturalWidth: number; naturalHeight: number }
  | { status: "error" };

const MAX_SPRITE_CACHE = 24;
const DESKTOP_PREVIEW_WIDTH = 160;
const MOBILE_PREVIEW_WIDTH = 128;

function escapeCssUrl(src: string): string {
  return src.replace(/["\\]/g, "\\$&");
}

function skipMarkerColorClass(type: SkipMarkerType): string {
  switch (type) {
    case "op":
    case "mixed-op":
      return "bg-[var(--warn)] opacity-85";
    case "ed":
    case "mixed-ed":
      return "bg-[var(--accent)] opacity-80";
    case "recap":
      return "bg-[var(--success)] opacity-85";
  }
}

const PlayerTimeline = memo(function PlayerTimeline({
  clockStore,
  duration,
  intro,
  outro,
  skipMarkers,
  abLoop,
  chapters,
  dragging,
  onDraggingChange,
  onFineScrubbingChange,
  onSeekToRatio,
  lookupThumbnail,
  preferRelay = false,
  relayAssetUrl,
  onTimelineInteract,
  hypeHeatmapPath,
}: PlayerTimelineProps) {
  const progressRef = useRef<HTMLDivElement>(null);
  const playedBarRef = useRef<HTMLDivElement>(null);
  const bufferedBarRef = useRef<HTMLDivElement>(null);
  const thumbTrackRef = useRef<HTMLSpanElement>(null);
  const hypeSvgRef = useRef<SVGSVGElement>(null);
  const maxWatchedRatioRef = useRef(0);
  const durationRef = useRef(duration);
  durationRef.current = duration;
  const lastAriaSecRef = useRef(-1);
  const lastDragTrackWidthRef = useRef(0);
  const onSeekToRatioRef = useRef(onSeekToRatio);
  onSeekToRatioRef.current = onSeekToRatio;
  const scrubCoalescerRef = useRef<ScrubCoalescer | null>(null);
  const scrubAnchorRef = useRef<{ ratio: number; startX: number; startY: number } | null>(null);
  const draggingRef = useRef(dragging);
  draggingRef.current = dragging;
  const spriteCacheRef = useRef<Map<string, SpriteImageState>>(new Map());
  const [, setSpriteTick] = useState(0);
  const [hoverTime, setHoverTime] = useState<{
    pct: number;
    sec: number;
    trackWidth: number;
    chapter?: string;
  } | null>(null);

  const resolvedMarkers = useMemo(
    () => (skipMarkers !== undefined ? skipMarkers : skipMarkersFromProviderSpans(intro, outro)),
    [skipMarkers, intro, outro]
  );

  const measurePointer = (clientX: number, clientY: number): { ratio: number; trackWidth: number } => {
    const el = progressRef.current;
    const rect = el?.getBoundingClientRect();
    if (!el || !rect) return { ratio: 0, trackWidth: 0 };
    const rotated = isRotatedLandscapeElement(el);
    return {
      ratio: visualHorizontalRatio(clientX, clientY, rect, rotated),
      trackWidth: rotated ? rect.height : rect.width,
    };
  };

  const chapterAtRef = useRef<(sec: number) => string | undefined>(() => undefined);
  const chapterAt = (sec: number): string | undefined => {
    const ch = findChapterAt(chapters, sec);
    if (ch) return ch.label;
    for (let i = 0; i < resolvedMarkers.length; i += 1) {
      const marker = resolvedMarkers[i];
      if (sec >= marker.start && sec <= marker.end) return marker.label;
    }
    if (intro && sec >= intro.start && sec <= intro.end) return "Opening";
    if (outro && sec >= outro.start && sec <= outro.end) return "Ending";
    return undefined;
  };
  chapterAtRef.current = chapterAt;

  const applyTimelineDom = (curTime: number, bufEnd: number, dur: number, force = false) => {
    const playedRatio = dur > 0 ? Math.max(0, Math.min(1, curTime / dur)) : 0;
    const bufferedRatio = dur > 0 ? Math.max(0, Math.min(1, bufEnd / dur)) : 0;
    if (playedBarRef.current) {
      playedBarRef.current.style.transform = `scaleX(${playedRatio})`;
    }
    if (bufferedBarRef.current) {
      bufferedBarRef.current.style.transform = `scaleX(${bufferedRatio})`;
    }
    if (thumbTrackRef.current) {
      thumbTrackRef.current.style.transform = `translate3d(${playedRatio * 100}%, 0, 0)`;
    }
    if (playedRatio > maxWatchedRatioRef.current) {
      maxWatchedRatioRef.current = playedRatio;
    }
    if (hypeSvgRef.current) {
      const unwatchedRightPct = Math.round((1 - maxWatchedRatioRef.current) * 10000) / 100;
      hypeSvgRef.current.style.clipPath = `inset(0 ${unwatchedRightPct}% 0 0)`;
    }
    const roundedSec = Math.round(curTime);
    if (progressRef.current && (force || roundedSec !== lastAriaSecRef.current)) {
      lastAriaSecRef.current = roundedSec;
      progressRef.current.setAttribute("aria-valuenow", String(roundedSec));
      progressRef.current.setAttribute(
        "aria-valuetext",
        `${formatClock(curTime)} of ${formatClock(dur)}`
      );
    }
  };

  // Zero-render steady-state timeline updates: subscribe directly to clockStore
  // and mutate GPU-composited transforms on the progress bar + thumb refs.
  useEffect(() => {
    const sync = (force = false) => {
      if (draggingRef.current) return;
      const snap = clockStore.getSnapshot();
      applyTimelineDom(snap.currentTime, snap.bufferedEnd, durationRef.current, force);
    };
    sync(true);
    return clockStore.subscribe(() => sync(false));
  }, [clockStore, duration]);

  useEffect(() => {
    const coalescer = createScrubCoalescer({
      throttleMs: SCRUB_SEEK_THROTTLE_MS,
      onVisualUpdate: (ratio) => {
        const dur = durationRef.current;
        if (playedBarRef.current) {
          playedBarRef.current.style.transform = `scaleX(${ratio})`;
        }
        if (thumbTrackRef.current) {
          thumbTrackRef.current.style.transform = `translate3d(${ratio * 100}%, 0, 0)`;
        }
        if (dur > 0) {
          const sec = ratio * dur;
          setHoverTime({
            pct: ratio * 100,
            sec,
            trackWidth: lastDragTrackWidthRef.current,
            chapter: chapterAtRef.current(sec),
          });
        }
      },
      onSeekCommit: (ratio, isFinal) => {
        onSeekToRatioRef.current(ratio, isFinal);
      },
    });
    scrubCoalescerRef.current = coalescer;
    return () => {
      coalescer.cancel();
      scrubCoalescerRef.current = null;
    };
  }, []);

  const handleScrubPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    onTimelineInteract?.();
    safeSetPointerCapture(event.currentTarget, event.pointerId);
    draggingRef.current = true;
    onDraggingChange(true);
    const { ratio, trackWidth } = measurePointer(event.clientX, event.clientY);
    lastDragTrackWidthRef.current = trackWidth;
    scrubAnchorRef.current = { ratio, startX: event.clientX, startY: event.clientY };
    onFineScrubbingChange(false);
    scrubCoalescerRef.current?.start(ratio);
  };

  const handleScrubPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    onTimelineInteract?.();
    const { ratio: rawRatio, trackWidth } = measurePointer(event.clientX, event.clientY);
    lastDragTrackWidthRef.current = trackWidth;
    let effectiveRatio = rawRatio;
    if (draggingRef.current && scrubAnchorRef.current) {
      const rotated = isRotatedLandscapeElement(progressRef.current);
      const { dy: verticalLiftPx } = visualPointerDelta(
        scrubAnchorRef.current.startX,
        scrubAnchorRef.current.startY,
        event.clientX,
        event.clientY,
        rotated
      );
      const result = computeFineScrubRatio({
        pointerRatio: rawRatio,
        anchorRatio: scrubAnchorRef.current.ratio,
        verticalLiftPx,
      });
      effectiveRatio = result.ratio;
      onFineScrubbingChange(result.fineScrubbing);
      if (!result.fineScrubbing) {
        scrubAnchorRef.current.ratio = rawRatio;
      }
      scrubCoalescerRef.current?.move(effectiveRatio);
      return;
    }
    if (duration > 0) {
      const sec = effectiveRatio * duration;
      setHoverTime({ pct: effectiveRatio * 100, sec, trackWidth, chapter: chapterAt(sec) });
    }
  };

  const handleScrubPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (draggingRef.current) {
      draggingRef.current = false;
      onDraggingChange(false);
      onFineScrubbingChange(false);
      scrubAnchorRef.current = null;
      scrubCoalescerRef.current?.end();
      safeReleasePointerCapture(event.currentTarget, event.pointerId);
      if (event.pointerType === "touch") {
        setHoverTime(null);
      }
    }
  };

  const activeCue = hoverTime && lookupThumbnail ? lookupThumbnail(hoverTime.sec) : null;
  const activeSpriteUrl = activeCue?.url ?? null;

  useEffect(() => {
    if (!activeSpriteUrl) return;
    const cache = spriteCacheRef.current;
    const cacheKey = `${preferRelay ? "relay" : "direct"}:${activeSpriteUrl}`;
    if (cache.has(cacheKey)) return;

    if (cache.size >= MAX_SPRITE_CACHE) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(cacheKey, { status: "loading" });

    let cancelled = false;
    const relaySrc = relayAssetUrl ? relayAssetUrl(activeSpriteUrl) : null;
    const firstSrc = preferRelay && relaySrc ? relaySrc : activeSpriteUrl;

    const loadImage = (src: string, allowRelayRetry: boolean) => {
      const img = new Image();
      img.decoding = "async";
      img.onload = () => {
        if (cancelled) return;
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          cache.set(cacheKey, {
            status: "ready",
            src,
            naturalWidth: img.naturalWidth,
            naturalHeight: img.naturalHeight,
          });
        } else {
          cache.set(cacheKey, { status: "error" });
        }
        setSpriteTick((t) => t + 1);
      };
      img.onerror = () => {
        if (cancelled) return;
        if (allowRelayRetry && relaySrc && relaySrc !== src) {
          loadImage(relaySrc, false);
          return;
        }
        cache.set(cacheKey, { status: "error" });
        setSpriteTick((t) => t + 1);
      };
      img.src = src;
    };

    loadImage(firstSrc, !preferRelay && Boolean(relaySrc));

    return () => {
      cancelled = true;
    };
  }, [activeSpriteUrl, preferRelay, relayAssetUrl]);

  const spriteState = activeSpriteUrl
    ? spriteCacheRef.current.get(`${preferRelay ? "relay" : "direct"}:${activeSpriteUrl}`)
    : undefined;
  const readySprite = spriteState?.status === "ready" ? spriteState : null;

  const previewWidth =
    hoverTime && hoverTime.trackWidth > 0 && hoverTime.trackWidth < 480
      ? MOBILE_PREVIEW_WIDTH
      : DESKTOP_PREVIEW_WIDTH;
  const hasSpriteRect =
    activeCue !== null &&
    typeof activeCue.x === "number" &&
    typeof activeCue.y === "number" &&
    typeof activeCue.w === "number" &&
    typeof activeCue.h === "number" &&
    activeCue.w > 0 &&
    activeCue.h > 0;
  const previewHeight = hasSpriteRect && activeCue.w && activeCue.h
    ? Math.max(56, Math.min(120, Math.round(previewWidth * (activeCue.h / activeCue.w))))
    : Math.round((previewWidth * 9) / 16);

  const spriteBgStyle = (() => {
    if (!readySprite || !activeCue) return null;
    const bgUrl = `url("${escapeCssUrl(readySprite.src)}")`;
    if (hasSpriteRect && activeCue.w && activeCue.h) {
      const scaleX = previewWidth / activeCue.w;
      const scaleY = previewHeight / activeCue.h;
      return {
        width: `${previewWidth}px`,
        height: `${previewHeight}px`,
        backgroundImage: bgUrl,
        backgroundRepeat: "no-repeat",
        backgroundPosition: `-${Math.round((activeCue.x ?? 0) * scaleX)}px -${Math.round(
          (activeCue.y ?? 0) * scaleY
        )}px`,
        backgroundSize: `${Math.round(readySprite.naturalWidth * scaleX)}px ${Math.round(
          readySprite.naturalHeight * scaleY
        )}px`,
      };
    }
    return {
      width: `${previewWidth}px`,
      height: `${previewHeight}px`,
      backgroundImage: bgUrl,
      backgroundRepeat: "no-repeat",
      backgroundPosition: "center",
      backgroundSize: "cover",
    };
  })();

  const bubbleLeftStyle = (() => {
    if (!hoverTime) return undefined;
    if (hoverTime.trackWidth > 0) {
      const labelLen = formatClock(hoverTime.sec).length + (hoverTime.chapter ? hoverTime.chapter.length + 3 : 0);
      const estimatedTextHalf = Math.min(hoverTime.trackWidth * 0.45, Math.max(44, labelLen * 3.8 + 16));
      const halfBubble = spriteBgStyle ? previewWidth / 2 + 6 : estimatedTextHalf;
      const rawX = (hoverTime.pct / 100) * hoverTime.trackWidth;
      const minX = Math.min(hoverTime.trackWidth / 2, halfBubble);
      const maxX = Math.max(hoverTime.trackWidth / 2, hoverTime.trackWidth - halfBubble);
      const clampedX = Math.max(minX, Math.min(maxX, rawX));
      return { left: `${clampedX}px` };
    }
    return { left: `${Math.max(8, Math.min(92, hoverTime.pct))}%` };
  })();

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const key = event.key;
    if (
      key !== "ArrowLeft" &&
      key !== "ArrowRight" &&
      key !== "ArrowUp" &&
      key !== "ArrowDown" &&
      key !== "PageUp" &&
      key !== "PageDown" &&
      key !== "Home" &&
      key !== "End"
    ) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    if (!Number.isFinite(duration) || duration <= 0) return;

    const currentTime = clockStore.getCurrentTime();
    const smallStep = Math.min(5, duration * 0.1);
    const largeStep = Math.max(smallStep * 2, duration * 0.1);
    let nextTime = currentTime;

    if (key === "ArrowRight" || key === "ArrowUp") {
      nextTime = Math.min(duration, currentTime + smallStep);
    } else if (key === "ArrowLeft" || key === "ArrowDown") {
      nextTime = Math.max(0, currentTime - smallStep);
    } else if (key === "PageUp") {
      nextTime = Math.min(duration, currentTime + largeStep);
    } else if (key === "PageDown") {
      nextTime = Math.max(0, currentTime - largeStep);
    } else if (key === "Home") {
      nextTime = 0;
    } else if (key === "End") {
      nextTime = duration;
    }

    const ratio = Math.max(0, Math.min(1, nextTime / duration));
    onSeekToRatio(ratio);
  };

  const initialSnap = clockStore.getSnapshot();
  const initialPlayedPct = duration > 0 ? Math.min(100, (initialSnap.currentTime / duration) * 100) : 0;
  const initialBufferedPct = duration > 0 ? Math.min(100, (initialSnap.bufferedEnd / duration) * 100) : 0;
  const markerSegments = useMemo(() => {
    if (duration <= 0 || !resolvedMarkers.length) return [];
    const out: { key: string; type: SkipMarkerType; leftPct: number; widthPct: number; colorClass: string }[] = [];
    for (let i = 0; i < resolvedMarkers.length; i += 1) {
      const m = resolvedMarkers[i];
      const clampedStart = Math.max(0, Math.min(duration, m.start));
      const clampedEnd = Math.max(0, Math.min(duration, m.end));
      if (clampedEnd <= clampedStart) continue;
      out.push({
        key: `${m.type}-${i}-${Math.round(clampedStart)}-${Math.round(clampedEnd)}`,
        type: m.type,
        leftPct: (clampedStart / duration) * 100,
        widthPct: ((clampedEnd - clampedStart) / duration) * 100,
        colorClass: skipMarkerColorClass(m.type),
      });
    }
    return out;
  }, [duration, resolvedMarkers]);
  const abStartPct = abLoop.a !== null && duration > 0 ? (abLoop.a / duration) * 100 : null;
  const abWidthPct =
    abLoop.a !== null && abLoop.b !== null && duration > 0
      ? Math.max(0.5, ((abLoop.b - abLoop.a) / duration) * 100)
      : null;

  return (
    <div
      ref={progressRef}
      role="slider"
      tabIndex={0}
      aria-label="Seek timeline"
      aria-valuemin={0}
      aria-valuemax={Math.round(duration || 0)}
      aria-valuenow={Math.round(initialSnap.currentTime)}
      aria-valuetext={`${formatClock(initialSnap.currentTime)} of ${formatClock(duration)}`}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={handleKeyDown}
      onPointerDown={handleScrubPointerDown}
      onPointerMove={handleScrubPointerMove}
      onPointerUp={handleScrubPointerUp}
      onPointerCancel={handleScrubPointerUp}
      onPointerLeave={() => {
        if (!draggingRef.current) setHoverTime(null);
      }}
      className="group/scrub relative flex h-11 cursor-pointer items-end pb-1.5 touch-none"
    >
      {hoverTime &&
        (spriteBgStyle ? (
          <div
            data-testid="timeline-thumbnail-preview"
            style={bubbleLeftStyle}
            className="glass-strong liquid-player-pill pointer-events-none absolute bottom-full mb-2 flex -translate-x-1/2 flex-col items-center rounded-xl p-1 text-[var(--ink)] shadow-xl"
          >
            <div
              data-testid="timeline-thumbnail-frame"
              style={spriteBgStyle}
              className="overflow-hidden rounded-lg bg-black/60"
            />
            <span className="mt-1 max-w-full truncate px-1.5 pb-0.5 font-mono text-[11px] font-semibold tabular-nums text-[var(--ink)]">
              {formatClock(hoverTime.sec)}
              {hoverTime.chapter ? ` · ${hoverTime.chapter}` : ""}
            </span>
          </div>
        ) : (
          <span
            data-testid="timeline-time-pill"
            style={bubbleLeftStyle}
            className="glass-strong liquid-player-pill pointer-events-none absolute bottom-full mb-1.5 -translate-x-1/2 whitespace-nowrap rounded-lg px-2.5 py-1 font-mono text-[11px] font-semibold tabular-nums text-[var(--ink)] shadow-lg"
          >
            {formatClock(hoverTime.sec)}
            {hoverTime.chapter ? ` · ${hoverTime.chapter}` : ""}
          </span>
        ))}
      {hypeHeatmapPath && (
        <svg
          ref={hypeSvgRef}
          data-testid="timeline-hype-heatmap"
          data-fog-of-war="true"
          aria-hidden="true"
          viewBox="0 0 1000 28"
          preserveAspectRatio="none"
          style={{
            clipPath: `inset(0 ${Math.round((1 - Math.max(maxWatchedRatioRef.current, initialPlayedPct / 100)) * 10000) / 100}% 0 0)`,
          }}
          className="pointer-events-none absolute bottom-1.5 left-0 h-5 w-full opacity-55 transition-opacity duration-200 will-change-[clip-path] group-hover/scrub:opacity-85"
        >
          <path
            d={hypeHeatmapPath}
            fill="rgba(182, 202, 255, 0.34)"
            stroke="rgba(216, 230, 255, 0.62)"
            strokeWidth="1.25"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      )}
      <div className="relative flex w-full items-center">
        <div
          className={`relative h-[3.5px] w-full overflow-hidden rounded-full bg-white/25 transition-transform duration-150 group-hover/scrub:scale-y-[1.57] group-focus-visible/scrub:scale-y-[1.57] ${
            dragging ? "scale-y-[1.57]" : ""
          }`}
        >
          <div
            ref={bufferedBarRef}
            className="absolute inset-y-0 left-0 w-full origin-left rounded-full bg-white/35"
            style={{ transform: `scaleX(${initialBufferedPct / 100})` }}
          />
          {markerSegments.map((seg) => (
            <div
              key={seg.key}
              data-skip-type={seg.type}
              className={`absolute inset-y-0 ${seg.colorClass}`}
              style={{ left: `${seg.leftPct}%`, width: `${seg.widthPct}%` }}
            />
          ))}
          {abStartPct !== null && abWidthPct !== null && (
            <div
              className="absolute inset-y-0 bg-[var(--player-marker-loop)]"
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
            ref={playedBarRef}
            className="absolute inset-y-0 left-0 w-full origin-left rounded-full bg-gradient-to-r from-[var(--accent)] to-[var(--ink)]"
            style={{ transform: `scaleX(${initialPlayedPct / 100})` }}
          />
        </div>
        <span
          ref={thumbTrackRef}
          aria-hidden="true"
          style={{ transform: `translate3d(${initialPlayedPct}%, 0, 0)` }}
          className="pointer-events-none absolute inset-0 flex items-center"
        >
          <span
            className={`h-3 w-3 -translate-x-1/2 rounded-full bg-white shadow-[0_0_10px_rgba(182,202,255,0.95)] transition-transform duration-150 sm:h-3.5 sm:w-3.5 ${
              dragging
                ? "scale-125"
                : "scale-95 sm:scale-0 sm:group-hover/scrub:scale-100 sm:group-focus-visible/scrub:scale-100"
            }`}
          />
        </span>
      </div>
    </div>
  );
});

export default PlayerTimeline;
