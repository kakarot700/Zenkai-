import { memo, useCallback, useMemo, useRef, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { isGlassSubtitlePreset, isSubtitleGlassBox, subtitleBoxStyle, type SubtitleSettings } from "@/lib/playerSettings";
import type {
  AdaptiveSubtitleVisionResult,
  SubtitleVisionStore,
} from "@/lib/adaptiveSubtitleVision";
import type { PlaybackClockStore } from "@/lib/playbackClockStore";
import {
  activeCueObjectsAt,
  type SubtitleSegment,
  type SubtitleVerticalBand,
  type VttCue,
} from "@/lib/subtitles";

const EMPTY_CUES: readonly VttCue[] = [];

// eslint-disable-next-line react-refresh/only-export-components
export function areCueListsEqual(a: readonly VttCue[], b: readonly VttCue[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// eslint-disable-next-line react-refresh/only-export-components
export function createActiveCuesSnapshotSelector(
  clockStore: PlaybackClockStore,
  cues: VttCue[],
  offset: number,
  enabled: boolean
): () => readonly VttCue[] {
  let prev: readonly VttCue[] = EMPTY_CUES;
  return () => {
    if (!enabled || cues.length === 0) {
      if (prev.length === 0) return prev;
      prev = EMPTY_CUES;
      return EMPTY_CUES;
    }
    const next = activeCueObjectsAt(cues, clockStore.getCurrentTime() - offset);
    if (next.length === 0) {
      if (prev.length === 0) return prev;
      prev = EMPTY_CUES;
      return EMPTY_CUES;
    }
    if (areCueListsEqual(prev, next)) {
      return prev;
    }
    prev = next;
    return next;
  };
}

export interface ImmersionOverlayToken {
  surface: string;
  reading?: string;
  mineable: boolean;
}

export interface PlayerSubtitleOverlayProps {
  clockStore: PlaybackClockStore;
  activeTrackUrl: string;
  cues: VttCue[];
  subtitlesPrefs: SubtitleSettings;
  /** Optional per-episode session timing offset (seconds). Defaults to `subtitlesPrefs.offset`. */
  timingOffset?: number;
  /** Optional Smart Adaptive Subtitle Vision analysis from the shared 16×9 sampler. */
  subtitleVision?: AdaptiveSubtitleVisionResult | null;
  /** Isolated external store for Adaptive Subtitle Vision (prevents NativePlayer root re-renders). */
  subtitleVisionStore?: SubtitleVisionStore;
  controlsVisible: boolean;
  locked: boolean;
  isPip?: boolean;
  isAndroidPip?: boolean;
  containerWidth?: number;
  /** Enables clickable on-stage `<ruby>` tokenized subtitles for Immersion Mode. */
  immersionMode?: boolean;
  /** Optional tokenizer callback (lazy-injected from immersionStudio to keep core bundle lean). */
  tokenizeLine?: (text: string) => readonly ImmersionOverlayToken[];
  /** Called when the viewer clicks a mineable on-stage Japanese word token. */
  onSelectImmersionToken?: (token: ImmersionOverlayToken, cueText: string) => void;
}

function renderSegmentNode(seg: SubtitleSegment, key: number): ReactNode {
  let content: ReactNode = seg.text;
  if (seg.underline) {
    content = <u className="underline">{content}</u>;
  }
  if (seg.italic) {
    content = <em className="italic">{content}</em>;
  }
  if (seg.bold) {
    content = <strong className="font-extrabold">{content}</strong>;
  }
  if (seg.ruby) {
    content = (
      <ruby className="ruby-align-center">
        {content}
        <rt className="text-[0.54em] font-semibold leading-none tracking-normal">{seg.ruby}</rt>
      </ruby>
    );
  }
  if (seg.color) {
    return (
      <span key={key} style={{ color: seg.color }}>
        {content}
      </span>
    );
  }
  return <span key={key}>{content}</span>;
}

function renderCueBox(
  cue: VttCue,
  key: string,
  baseStyle: CSSProperties,
  isGlassSub: boolean,
  immersion?: {
    enabled: boolean;
    tokenizeLine?: (text: string) => readonly ImmersionOverlayToken[];
    onSelectToken?: (token: ImmersionOverlayToken, cueText: string) => void;
  }
): ReactNode {
  const structuredLines = cue.lines;
  const alignStyle: CSSProperties | undefined =
    cue.align || cue.size !== undefined
      ? {
          textAlign: cue.align,
          maxWidth: cue.size !== undefined ? `${cue.size}%` : undefined,
        }
      : undefined;

  if (immersion?.enabled && immersion.tokenizeLine) {
    const tokens = immersion.tokenizeLine(cue.text);
    return (
      <span
        key={key}
        data-testid="immersion-ruby-cue"
        style={alignStyle ? { ...baseStyle, ...alignStyle } : baseStyle}
        className={`pointer-events-auto max-w-[90%] whitespace-pre-line break-words sm:max-w-[84%]${isGlassSub ? " liquid-subtitle-glass subtitle-box--glass" : ""}`}
      >
        {tokens.map((tok, idx) => {
          const showRuby = Boolean(tok.reading && tok.reading !== tok.surface);
          const inner = showRuby ? (
            <ruby className="ruby-align-center">
              {tok.surface}
              <rt className="text-[0.52em] font-semibold leading-none tracking-normal text-sky-200/95">
                {tok.reading}
              </rt>
            </ruby>
          ) : (
            tok.surface
          );
          if (!tok.mineable) {
            return <span key={idx}>{inner}</span>;
          }
          return (
            <button
              key={idx}
              type="button"
              data-testid="immersion-stage-token"
              onClick={(e) => {
                e.stopPropagation();
                immersion.onSelectToken?.(tok, cue.text);
              }}
              className="inline cursor-pointer rounded px-0.5 transition hover:bg-sky-400/30 focus-visible:bg-sky-400/35 focus-visible:outline-none"
            >
              {inner}
            </button>
          );
        })}
      </span>
    );
  }

  return (
    <span
      key={key}
      style={alignStyle ? { ...baseStyle, ...alignStyle } : baseStyle}
      className={`max-w-[90%] whitespace-pre-line break-words sm:max-w-[84%]${isGlassSub ? " liquid-subtitle-glass subtitle-box--glass" : ""}`}
    >
      {structuredLines && structuredLines.length > 0
        ? structuredLines.map((lineSegs, lineIdx) => (
            <span key={lineIdx} className="block">
              {lineSegs.map((seg, segIdx) => renderSegmentNode(seg, segIdx))}
            </span>
          ))
        : cue.text}
    </span>
  );
}

function bandForCue(cue: VttCue, defaultPosition: SubtitleSettings["position"]): SubtitleVerticalBand {
  if (cue.band) return cue.band;
  if (defaultPosition === "high") return "top";
  if (defaultPosition === "mid") return "middle";
  return "bottom";
}

function horizontalAlignClass(cue: VttCue): string {
  if (cue.align === "left") return "items-start text-left";
  if (cue.align === "right") return "items-end text-right";
  return "items-center text-center";
}

const PlayerSubtitleOverlay = memo(function PlayerSubtitleOverlay({
  clockStore,
  activeTrackUrl,
  cues,
  subtitlesPrefs,
  timingOffset,
  subtitleVision,
  subtitleVisionStore,
  controlsVisible,
  locked,
  isPip = false,
  isAndroidPip = false,
  containerWidth,
  immersionMode = false,
  tokenizeLine,
  onSelectImmersionToken,
}: PlayerSubtitleOverlayProps) {
  const enabled = !isPip && activeTrackUrl !== "off" && cues.length > 0;
  const effectiveOffset = timingOffset !== undefined ? timingOffset : subtitlesPrefs.offset;
  const lastSnapshotRef = useRef<readonly VttCue[]>(EMPTY_CUES);

  const subscribe = useCallback(
    (listener: () => void) => {
      if (!enabled) return () => {};
      return clockStore.subscribeTime(listener);
    },
    [enabled, clockStore]
  );

  const getActiveCuesSnapshot = useCallback((): readonly VttCue[] => {
    if (!enabled) {
      if (lastSnapshotRef.current.length === 0) return lastSnapshotRef.current;
      lastSnapshotRef.current = EMPTY_CUES;
      return EMPTY_CUES;
    }
    const next = activeCueObjectsAt(cues, clockStore.getCurrentTime() - effectiveOffset);
    if (next.length === 0) {
      if (lastSnapshotRef.current.length === 0) return lastSnapshotRef.current;
      lastSnapshotRef.current = EMPTY_CUES;
      return EMPTY_CUES;
    }
    if (areCueListsEqual(lastSnapshotRef.current, next)) {
      return lastSnapshotRef.current;
    }
    lastSnapshotRef.current = next;
    return next;
  }, [enabled, cues, clockStore, effectiveOffset]);

  const visibleCues = useSyncExternalStore(
    subscribe,
    getActiveCuesSnapshot,
    getActiveCuesSnapshot
  );

  const adaptiveContrastEnabled = Boolean(subtitlesPrefs.adaptiveContrast);

  const subscribeVision = useCallback(
    (listener: () => void) => {
      if (!enabled || !adaptiveContrastEnabled || !subtitleVisionStore || subtitleVision !== undefined) {
        return () => {};
      }
      return subtitleVisionStore.subscribe(listener);
    },
    [enabled, adaptiveContrastEnabled, subtitleVisionStore, subtitleVision]
  );

  const getVisionSnapshot = useCallback((): AdaptiveSubtitleVisionResult | null => {
    if (!enabled || !adaptiveContrastEnabled || !subtitleVisionStore || subtitleVision !== undefined) {
      return null;
    }
    return subtitleVisionStore.getSnapshot();
  }, [enabled, adaptiveContrastEnabled, subtitleVisionStore, subtitleVision]);

  const subscribedVision = useSyncExternalStore(
    subscribeVision,
    getVisionSnapshot,
    getVisionSnapshot
  );

  const effectiveVision = adaptiveContrastEnabled
    ? subtitleVision !== undefined
      ? subtitleVision
      : subscribedVision
    : null;

  const subStyle = useMemo(() => {
    const base = subtitleBoxStyle(subtitlesPrefs, false, containerWidth);
    const pipAdjusted = isAndroidPip
      ? {
          ...base,
          fontSize: "11px",
          lineHeight: 1.25,
          padding: "2px 6px",
          maxWidth: "94%",
        }
      : base;
    if (!effectiveVision) return pipAdjusted;
    // Subtle, discrete text-shadow legibility boost on very bright or high-contrast scenes.
    // Never override user-configured backgroundColor (transparent or Liquid Glass presets stay intact).
    const isBright = effectiveVision.contrastMode === "bright-scene";
    const isHighContrast = effectiveVision.contrastMode === "high-contrast";
    if (!isBright && !isHighContrast) return pipAdjusted;
    const subtleHalo = isBright
      ? "0 2px 10px rgba(0, 0, 0, 0.72), 0 0 4px rgba(0, 0, 0, 0.65)"
      : "0 2px 8px rgba(0, 0, 0, 0.56)";
    const baseShadow =
      typeof pipAdjusted.textShadow === "string" && pipAdjusted.textShadow !== "none"
        ? pipAdjusted.textShadow
        : "";
    return {
      ...pipAdjusted,
      textShadow: baseShadow ? `${baseShadow}, ${subtleHalo}` : subtleHalo,
    };
  }, [subtitlesPrefs, containerWidth, effectiveVision, isAndroidPip]);
  // Default subtitles never use backdrop-filter; only explicit user Liquid Glass opt-in applies glass styling.
  const isGlassSub = isGlassSubtitlePreset(subtitlesPrefs) || isSubtitleGlassBox(subtitlesPrefs);

  if (isPip || visibleCues.length === 0) return null;

  const topCues: VttCue[] = [];
  const middleCues: VttCue[] = [];
  const bottomCues: VttCue[] = [];
  const positionedCues: VttCue[] = [];

  for (const cue of visibleCues) {
    const hasExplicitCoords =
      (cue.line !== undefined && cue.line > 25 && cue.line < 75) ||
      (cue.position !== undefined && Math.abs(cue.position - 50) > 1);
    if (hasExplicitCoords) {
      positionedCues.push(cue);
      continue;
    }
    const band = bandForCue(cue, subtitlesPrefs.position);
    if (band === "top") topCues.push(cue);
    else if (band === "middle") middleCues.push(cue);
    else bottomCues.push(cue);
  }

  /* On compact mobile frames (<640px), sit bottom subtitles cleanly above the
     safe-area timeline scrub bar while top signs stay clear of the top HUD bar.
     In Android PiP, keep subtitles tucked cleanly at the bottom/top edge so they
     never collide with Android's centered native PiP transport controls. */
  const topClass = isAndroidPip
    ? "player-subtitle-overlay--android-pip-top"
    : controlsVisible && !locked
      ? "player-subtitle-overlay--high-hud"
      : "player-subtitle-overlay--high";
  const bottomClass = isAndroidPip
    ? "player-subtitle-overlay--android-pip-bottom"
    : controlsVisible && !locked
      ? "player-subtitle-overlay--bottom-hud"
      : "player-subtitle-overlay--bottom";

  const immersionConfig =
    immersionMode && !isAndroidPip
      ? { enabled: true, tokenizeLine, onSelectToken: onSelectImmersionToken }
      : undefined;

  return (
    <div
      aria-live="off"
      data-testid="player-subtitles"
      data-subtitle-vision={effectiveVision ? effectiveVision.contrastMode : undefined}
      className="pointer-events-none absolute inset-0 z-[18]"
    >
      {topCues.length > 0 && (
        <div
          data-testid="player-subtitles-top"
          className={`player-subtitle-overlay absolute flex flex-col gap-0.5 transition-[top] duration-200 ${topClass} ${horizontalAlignClass(topCues[0])}`}
        >
          {topCues.map((cue, idx) =>
            renderCueBox(cue, `top-${cue.start}-${idx}`, subStyle, isGlassSub, immersionConfig)
          )}
        </div>
      )}

      {middleCues.length > 0 && (
        <div
          data-testid="player-subtitles-middle"
          className={`player-subtitle-overlay absolute top-1/2 flex -translate-y-1/2 flex-col gap-0.5 ${horizontalAlignClass(middleCues[0])}`}
        >
          {middleCues.map((cue, idx) =>
            renderCueBox(cue, `mid-${cue.start}-${idx}`, subStyle, isGlassSub, immersionConfig)
          )}
        </div>
      )}

      {bottomCues.length > 0 && (
        <div
          data-testid="player-subtitles-bottom"
          className={`player-subtitle-overlay absolute flex flex-col gap-0.5 transition-[bottom] duration-200 ${bottomClass} ${horizontalAlignClass(bottomCues[0])}`}
        >
          {bottomCues.map((cue, idx) =>
            renderCueBox(cue, `bot-${cue.start}-${idx}`, subStyle, isGlassSub, immersionConfig)
          )}
        </div>
      )}

      {positionedCues.map((cue, idx) => {
        const linePct = cue.line !== undefined ? Math.max(6, Math.min(90, cue.line)) : undefined;
        const posPct = cue.position !== undefined ? Math.max(8, Math.min(92, cue.position)) : 50;
        const wrapStyle: CSSProperties = {
          left: `${posPct}%`,
          transform: "translateX(-50%)",
          ...(linePct !== undefined
            ? { top: `${linePct}%` }
            : cue.band === "top"
              ? { top: controlsVisible && !locked ? "3.5rem" : "1.5rem" }
              : { bottom: controlsVisible && !locked ? "5.5rem" : "1.5rem" }),
        };
        return (
          <div
            key={`pos-${cue.start}-${idx}`}
            data-testid="player-subtitles-positioned"
            style={wrapStyle}
            className={`absolute flex max-w-[90%] flex-col gap-0.5 sm:max-w-[84%] ${horizontalAlignClass(cue)}`}
          >
            {renderCueBox(cue, `pos-box-${cue.start}-${idx}`, subStyle, isGlassSub, immersionConfig)}
          </div>
        );
      })}
    </div>
  );
});

export default PlayerSubtitleOverlay;
