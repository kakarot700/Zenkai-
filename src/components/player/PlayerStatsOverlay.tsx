import { memo, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type HlsType from "hls.js";
import { BsClipboard, BsX } from "react-icons/bs";
import type { PlaybackClockStore } from "@/lib/playbackClockStore";
import { formatBitrateMbps, formatFrameDropSummary } from "@/lib/youtubePlayerLogic";
import type {
  HlsTelemetrySnapshot,
  QualityLevelOption,
  VideoFitMode,
} from "@/components/player/types";

export interface PlayerStatsOverlayProps {
  clockStore: PlaybackClockStore;
  videoRef: RefObject<HTMLVideoElement | null>;
  containerRef: RefObject<HTMLDivElement | null>;
  hlsRef?: RefObject<HlsType | null>;
  hlsTelemetryRef?: RefObject<HlsTelemetrySnapshot>;
  sourceLabel?: string;
  backupCount: number;
  selectedLevel: number;
  levels: QualityLevelOption[];
  activeHeight: number | null;
  muted: boolean;
  volume: number;
  audioBoost: 1 | 1.5 | 2;
  stableVolume: boolean;
  speed: number;
  fitMode: VideoFitMode;
  loopVideo: boolean;
  onClose: () => void;
  onFlashBadge: (text: string, side?: "left" | "right" | "center") => void;
}

const PlayerStatsOverlay = memo(function PlayerStatsOverlay({
  clockStore,
  videoRef,
  containerRef,
  hlsRef,
  hlsTelemetryRef,
  sourceLabel,
  backupCount,
  selectedLevel,
  levels,
  activeHeight,
  muted,
  volume,
  audioBoost,
  stableVolume,
  speed,
  fitMode,
  loopVideo,
  onClose,
  onFlashBadge,
}: PlayerStatsOverlayProps) {
  const [statsTick, setStatsTick] = useState(0);
  const [measuredFps, setMeasuredFps] = useState<number | null>(null);
  const prevFrameSampleRef = useRef<{ frames: number; timeMs: number } | null>(null);

  /* Refresh Stats for Nerds live metrics every 1s while mounted */
  useEffect(() => {
    const sampleFrames = () => {
      const total = videoRef.current?.getVideoPlaybackQuality?.()?.totalVideoFrames;
      const now = performance.now();
      if (typeof total === "number" && Number.isFinite(total)) {
        const prev = prevFrameSampleRef.current;
        if (prev && total > prev.frames && now - prev.timeMs >= 250) {
          const fps = Math.round(((total - prev.frames) / ((now - prev.timeMs) / 1000)) * 10) / 10;
          setMeasuredFps(fps);
        }
        prevFrameSampleRef.current = { frames: total, timeMs: now };
      }
    };
    sampleFrames();
    const id = window.setInterval(() => {
      sampleFrames();
      setStatsTick((t) => t + 1);
    }, 1000);
    return () => window.clearInterval(id);
  }, [videoRef]);

  const statsSnapshot = useMemo(() => {
    void statsTick;
    const { currentTime, bufferedEnd } = clockStore.getSnapshot();
    const bufferAheadSec = Math.max(0, Math.round((bufferedEnd - currentTime) * 10) / 10);
    const video = videoRef.current;
    const hls = hlsRef?.current ?? null;
    const telemetry: HlsTelemetrySnapshot = hlsTelemetryRef?.current ?? {
      throughRelay: false,
      lastFragLoadMs: null,
      lastFragTtfbMs: null,
      isProgressive: false,
    };
    const quality = video?.getVideoPlaybackQuality?.();
    const activeLvl =
      selectedLevel >= 0
        ? levels.find((l) => l.index === selectedLevel)
        : levels.find((l) => l.height === activeHeight);

    const hlsLevels = hls?.levels ?? [];
    const liveLevelIndex =
      hls && hls.currentLevel >= 0
        ? hls.currentLevel
        : hls && hls.loadLevel >= 0
          ? hls.loadLevel
          : selectedLevel >= 0
            ? selectedLevel
            : -1;
    const liveHlsLevel = liveLevelIndex >= 0 ? hlsLevels[liveLevelIndex] : undefined;

    const videoCodec = liveHlsLevel?.videoCodec?.trim() || null;
    const audioCodec = liveHlsLevel?.audioCodec?.trim() || null;
    const codecs =
      videoCodec || audioCodec ? `${videoCodec ?? "—"} / ${audioCodec ?? "—"}` : "—";

    const bandwidthEstimateBps =
      hls && typeof hls.bandwidthEstimate === "number" && Number.isFinite(hls.bandwidthEstimate) && hls.bandwidthEstimate > 0
        ? hls.bandwidthEstimate
        : null;
    const bandwidthEstimate = bandwidthEstimateBps ? formatBitrateMbps(bandwidthEstimateBps) : "—";

    const autoLevelCapping =
      hls && typeof hls.autoLevelCapping === "number" ? hls.autoLevelCapping : -1;
    const cappedLevel = autoLevelCapping >= 0 ? hlsLevels[autoLevelCapping] : undefined;
    const cappedHeight = cappedLevel?.height ?? null;

    let abrSummary = "—";
    if (hls) {
      const modeLabel = selectedLevel < 0 || hls.autoLevelEnabled ? "Auto" : "Manual";
      const levelHeight = liveHlsLevel?.height ?? activeHeight;
      const levelTag =
        liveLevelIndex >= 0
          ? `L${liveLevelIndex}${levelHeight ? ` (${levelHeight}p)` : ""}`
          : levelHeight
            ? `${levelHeight}p`
            : "Auto";
      const capTag =
        autoLevelCapping >= 0
          ? cappedHeight
            ? ` · Cap ${cappedHeight}p`
            : ` · Cap L${autoLevelCapping}`
          : "";
      abrSummary = `${modeLabel} · ${levelTag}${capTag}`;
    }

    const lastFragLoadMs = telemetry?.lastFragLoadMs ?? null;
    const lastFragTtfbMs = telemetry?.lastFragTtfbMs ?? null;
    const hlsTtfbMs =
      hls && typeof hls.ttfbEstimate === "number" && Number.isFinite(hls.ttfbEstimate) && hls.ttfbEstimate >= 0
        ? Math.round(hls.ttfbEstimate)
        : null;
    const segmentLatencyMs = lastFragLoadMs ?? lastFragTtfbMs ?? hlsTtfbMs;
    const segmentLatency =
      lastFragLoadMs !== null && lastFragTtfbMs !== null
        ? `${lastFragLoadMs} ms (TTFB ${lastFragTtfbMs} ms)`
        : lastFragLoadMs !== null
          ? `${lastFragLoadMs} ms`
          : lastFragTtfbMs !== null
            ? `${lastFragTtfbMs} ms TTFB`
            : hlsTtfbMs !== null
              ? `${hlsTtfbMs} ms TTFB`
              : "—";

    const transportMode = telemetry?.throughRelay
      ? "Relay"
      : hls
        ? "Direct"
        : telemetry?.isProgressive
          ? "Direct"
          : "Native";

    const levelFps =
      liveHlsLevel && Number.isFinite(liveHlsLevel.frameRate) && liveHlsLevel.frameRate > 0
        ? Math.round(liveHlsLevel.frameRate * 10) / 10
        : null;
    const videoFps = levelFps ?? measuredFps;
    const fpsLabel = videoFps !== null ? `${videoFps} fps` : "—";

    const dpr =
      typeof window !== "undefined" && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
        ? Number(window.devicePixelRatio.toFixed(2))
        : 1;
    const dprLabel = `${dpr}×`;

    return {
      bufferAheadSec,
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
      bitrate: formatBitrateMbps(activeLvl?.bitrate ?? liveHlsLevel?.bitrate ?? null),
      videoCodec,
      audioCodec,
      codecs,
      bandwidthEstimateBps,
      bandwidthEstimate,
      abrSummary,
      autoLevelCapping,
      cappedHeight,
      segmentLatencyMs,
      lastFragLoadMs,
      lastFragTtfbMs,
      segmentLatency,
      transportMode,
      throughRelay: Boolean(telemetry?.throughRelay),
      videoFps,
      fpsLabel,
      dpr,
      dprLabel,
    };
  }, [statsTick, clockStore, videoRef, containerRef, hlsRef, hlsTelemetryRef, selectedLevel, levels, activeHeight, measuredFps]);

  return (
    <div
      data-testid="player-stream-stats"
      onClick={(e) => e.stopPropagation()}
      className="player-stats-card glass-strong liquid-player-pill absolute z-40 rounded-2xl p-3 font-mono text-[10.5px] leading-relaxed text-[var(--ink)] shadow-2xl"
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
                  transport: statsSnapshot.transportMode,
                  throughRelay: statsSnapshot.throughRelay,
                  viewport: statsSnapshot.viewport,
                  dpr: statsSnapshot.dpr,
                  resolution: statsSnapshot.resolution,
                  fps: statsSnapshot.videoFps,
                  frames: statsSnapshot.frames,
                  bitrate: statsSnapshot.bitrate,
                  bandwidthEstimate: statsSnapshot.bandwidthEstimate,
                  bandwidthEstimateBps: statsSnapshot.bandwidthEstimateBps,
                  abr: statsSnapshot.abrSummary,
                  autoLevelCapping: statsSnapshot.autoLevelCapping,
                  cappedHeight: statsSnapshot.cappedHeight,
                  codecs: statsSnapshot.codecs,
                  videoCodec: statsSnapshot.videoCodec,
                  audioCodec: statsSnapshot.audioCodec,
                  segmentLatency: statsSnapshot.segmentLatency,
                  segmentLatencyMs: statsSnapshot.segmentLatencyMs,
                  lastFragLoadMs: statsSnapshot.lastFragLoadMs,
                  lastFragTtfbMs: statsSnapshot.lastFragTtfbMs,
                  bufferAheadSec: statsSnapshot.bufferAheadSec,
                  speed,
                  stableVolume,
                  audioBoost,
                },
                null,
                2
              );
              void navigator.clipboard?.writeText(payload).catch(() => undefined);
              onFlashBadge("Debug info copied", "center");
            }}
            aria-label="Copy debug info"
            className="flex h-11 min-w-11 items-center justify-center gap-1.5 rounded-lg bg-white/10 px-3 font-sans text-[11px] font-semibold text-white hover:bg-white/20"
          >
            <BsClipboard size={11} />
            Copy
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Stats for nerds"
            className="flex h-11 w-11 items-center justify-center rounded-lg bg-white/10 text-white hover:bg-white/20"
          >
            <BsX size={16} />
          </button>
        </div>
      </div>
      <div className="grid grid-cols-[106px_1fr] gap-y-0.5">
        <span className="text-white/50">Engine / Mode</span>
        <span className="truncate text-white">
          {sourceLabel ?? "Direct"} · {statsSnapshot.transportMode} ({backupCount} backups)
        </span>
        <span className="text-white/50">Viewport / DPR</span>
        <span className="tnum">
          {statsSnapshot.viewport} · {statsSnapshot.dprLabel}
        </span>
        <span className="text-white/50">Current / FPS</span>
        <span className="tnum">
          {statsSnapshot.resolution} · {statsSnapshot.fpsLabel}
        </span>
        <span className="text-white/50">Frames</span>
        <span className="tnum">{statsSnapshot.frames}</span>
        <span className="text-white/50">Codecs</span>
        <span className="truncate tnum">{statsSnapshot.codecs}</span>
        <span className="text-white/50">Bitrate / BW</span>
        <span className="tnum">
          {statsSnapshot.bitrate} · {statsSnapshot.bandwidthEstimate}
        </span>
        <span className="text-white/50">ABR / Cap</span>
        <span className="truncate tnum">{statsSnapshot.abrSummary}</span>
        <span className="text-white/50">Seg Latency</span>
        <span className="truncate tnum">{statsSnapshot.segmentLatency}</span>
        <span className="text-white/50">Volume / Audio</span>
        <span className="tnum">
          {muted ? "Muted" : `${Math.round(volume * 100)}%`} · {Math.round(audioBoost * 100)}%
          {stableVolume ? " (Stable)" : ""}
        </span>
        <span className="text-white/50">Buffer Health</span>
        <span className="flex items-center gap-1.5 tnum">
          <span className="inline-block h-1.5 w-16 overflow-hidden rounded-full bg-white/15">
            <span
              className="block h-full w-full origin-left rounded-full bg-[var(--success)]"
              style={{ transform: `scaleX(${Math.max(0, Math.min(1, statsSnapshot.bufferAheadSec / 30))})` }}
            />
          </span>
          {statsSnapshot.bufferAheadSec}s
        </span>
        <span className="text-white/50">Speed / Fit</span>
        <span className="tnum">
          {speed}× · {fitMode}
          {loopVideo ? " · Loop" : ""}
        </span>
      </div>
    </div>
  );
});

export default PlayerStatsOverlay;
