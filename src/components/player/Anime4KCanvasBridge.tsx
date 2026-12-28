// ─────────────────────────────────────────────────────────────
//  Lazy-Loaded Zankai HyperRes-2× Canvas Bridge
//
//  Mounted only when the user enables an upscaler preset so the
//  WebGPU/WebGL2/WebGL1 shaders and engine remain in an on-demand
//  chunk with zero impact on initial player or WatchAnime load time.
//
//  Features:
//   - 16px-aligned Dynamic Resolution Scaling (ResizeObserver 150ms debounce
//     + `<video>` resize/loadedmetadata + tier pixel caps + `< 0.12 Mpx` bypass)
//   - Exact `fitMode` (`contain`/`cover`/`fill`) UV crop + video opacity occlusion
//   - 24fps phase-locked cadence (`rVFC` primary + Bresenham 3:2 `rAF` fallback)
//   - Immediate paused-seek redraw (`seeked`, `loadeddata`, preset/filter changes)
//   - Gapless binge `rebindVideo()` without tearing down the GPU pipeline
//   - Pure CSS color/contrast fallback (no SVG convolution filter)
//   - Non-black `captureFrame()` screenshot bridge
// ─────────────────────────────────────────────────────────────

import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  createBresenhamCadence,
  detectAnime4KCapabilities,
  type Anime4KBackend,
  type Anime4KFitMode,
  type Anime4KPreset,
  type DrsDeviceTier,
  type HyperResLoupeConfig,
  type HyperResScaleRegime,
} from "@/lib/anime4kEngine";
import { scheduleCalib3 } from "@/lib/hyperResCalib";
import { useAnime4K } from "@/lib/useAnime4K";
import { getSharedZenkaiGpuHub, type GpuPacingMode } from "@/lib/zenkaiGpuHub";

type VideoWithRVFC = HTMLVideoElement & {
  requestVideoFrameCallback?: (
    cb: (now: number, metadata?: { presentedFrames?: number; mediaTime?: number }) => void
  ) => number;
  cancelVideoFrameCallback?: (id: number) => void;
};

const RESIZE_DEBOUNCE_MS = 150;

export interface Anime4KBridgeStatus {
  backend: Anime4KBackend;
  tainted: boolean;
  contextLost: boolean;
  effectivePreset?: Anime4KPreset;
  thermalThrottled?: boolean;
  cssFilter?: string | null;
  /** True when GPU canvas is actively presenting verified frames (signals `<video>` opacity: 0.0001). */
  gpuPresenting?: boolean;
  drsBypassed?: boolean;
  drsScaled?: boolean;
  scaleRegime?: HyperResScaleRegime;
  srcHeight?: number;
  outHeight?: number;
  lastFrameTimeMs?: number;
  pacingMode?: GpuPacingMode;
}

export interface Anime4KCanvasBridgeProps {
  video: HTMLVideoElement | null;
  preset: Anime4KPreset;
  splitPosition: number;
  loupe?: Partial<HyperResLoupeConfig>;
  fitMode?: Anime4KFitMode;
  playing: boolean;
  /** Forwarded CSS filter from Flash Guard / Cinema color profiles. */
  videoFilter?: string;
  onStatusChange?: (status: Anime4KBridgeStatus) => void;
  /** Exposes synchronous `captureFrame()` for non-black screenshots. */
  onCaptureFrameReady?: (capture: (() => HTMLCanvasElement | null) | null) => void;
}

const Anime4KCanvasBridge = memo(function Anime4KCanvasBridge({
  video,
  preset,
  splitPosition,
  loupe,
  fitMode = "contain",
  playing,
  videoFilter,
  onStatusChange,
  onCaptureFrameReady,
}: Anime4KCanvasBridgeProps) {
  const gpuHub = getSharedZenkaiGpuHub();
  const [pacingMode, setPacingMode] = useState<GpuPacingMode>(() => gpuHub.pacing.getMode());
  const [calibDrsTier, setCalibDrsTier] = useState<DrsDeviceTier | undefined>(undefined);
  const [calibQualityTier, setCalibQualityTierState] = useState<"hyperres-2x" | "easu" | "fast" | null>(null);
  const [calibFastProfile, setCalibFastProfile] = useState<
    import("@/lib/anime4kEngine").FastTierShaderProfileId | undefined
  >(undefined);
  const [hudFrameTimeMs, setHudFrameTimeMs] = useState<number | undefined>(undefined);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(video);
  videoRef.current = video;
  const hasVideo = Boolean(video);
  const mountedCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const onStatusRef = useRef(onStatusChange);
  onStatusRef.current = onStatusChange;
  const onCaptureReadyRef = useRef(onCaptureFrameReady);
  onCaptureReadyRef.current = onCaptureFrameReady;

  // Probe preferred backend once before mounting so WebGPU vs WebGL context swap is isolated
  const [targetBackend, setTargetBackend] = useState<Anime4KBackend>(() => {
    const caps = detectAnime4KCapabilities();
    return caps.preferredBackend === "noop" ? "css" : caps.preferredBackend;
  });

  const {
    state,
    preset: effectivePreset,
    thermalThrottled,
    thermalLadder,
    pidDrsScale,
    canvasKey,
    mount,
    rebindVideo,
    renderFrame,
    captureFrame,
    setPreset,
    setSplitPosition,
    setFitMode,
    setLoupe,
    setFastTierProfile,
    setCalibQualityTier,
    setInteractiveYield,
    resetTemporalHistory,
    setVideoFilter,
    resizeToStage,
    dispose,
  } = useAnime4K({
    initialPreset: preset,
    initialSplitPosition: splitPosition,
    initialFitMode: fitMode,
    initialVideoFilter: videoFilter ?? null,
    preferredBackend: targetBackend,
    allowCssFallback: true,
    gpuHub,
    onTainted: () => {
      onStatusRef.current?.({
        backend: "css",
        tainted: true,
        contextLost: false,
        gpuPresenting: false,
      });
    },
    onContextLost: () => {
      onStatusRef.current?.({
        backend: state.backend,
        tainted: false,
        contextLost: true,
        gpuPresenting: false,
      });
    },
    onContextRecoveryFailed: () => {
      onStatusRef.current?.({
        backend: "css",
        tainted: false,
        contextLost: true,
        gpuPresenting: false,
      });
    },
  });

  // Subscribe to 120Hz Liquid Glass Pacing state machine (`FULL` / `PACED` / `DEFERRED`)
  // and engage interactive Nano yield during timeline scrub or drawer interaction.
  useEffect(() => {
    return gpuHub.pacing.subscribe((snap) => {
      setPacingMode(snap.mode);
      setInteractiveYield(snap.mode !== "FULL");
    });
  }, [gpuHub, setInteractiveYield]);

  // Run non-blocking <15ms Calib-3 auto-calibration once after playback starts when Auto AI is active
  useEffect(() => {
    if (preset !== "auto" || !playing) return;
    let alive = true;
    void scheduleCalib3({ hasWebGPU: targetBackend === "webgpu" }).then((res) => {
      if (alive) {
        setCalibDrsTier(res.drsTier);
        setCalibQualityTierState(res.qualityTier);
        setCalibFastProfile(
          res.qualityTier === "fast"
            ? (res.recommendedFastProfile ?? "hyperres-2x-fast")
            : res.recommendedFastProfile
        );
      }
    });
    return () => {
      alive = false;
    };
  }, [preset, playing, targetBackend]);

  // Scope Calib-3 fast profile and quality tier strictly to "auto" so manual presets
  // (crisp / classic-90s / cam) never inherit Calib-3 throttling.
  useEffect(() => {
    if (preset === "auto") {
      setCalibQualityTier(calibQualityTier);
      setFastTierProfile(calibFastProfile);
    } else {
      setCalibQualityTier(null);
      setFastTierProfile(undefined);
    }
  }, [preset, calibQualityTier, calibFastProfile, setCalibQualityTier, setFastTierProfile]);

  const measureAndApplyDrs = useCallback(() => {
    const canvas = canvasRef.current;
    const currentVideo = videoRef.current;
    if (!canvas) return;
    const prevW = canvas.width;
    const prevH = canvas.height;
    const parent = canvas.parentElement;
    const rect = parent?.getBoundingClientRect() ?? canvas.getBoundingClientRect();
    const stageW = rect.width || canvas.clientWidth || currentVideo?.videoWidth || 1280;
    const stageH = rect.height || canvas.clientHeight || currentVideo?.videoHeight || 720;
    const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    const isMobile =
      typeof navigator !== "undefined" && /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
    const isFullscreen =
      typeof document !== "undefined" && Boolean(document.fullscreenElement);

    const drs = resizeToStage(stageW, stageH, {
      dpr,
      tier: preset === "auto" ? calibDrsTier : undefined,
      isMobile,
      isTheaterOrFullscreen: isFullscreen || stageW >= 1200,
      srcWidth: currentVideo?.videoWidth || undefined,
      srcHeight: currentVideo?.videoHeight || undefined,
    });
    const dimensionsChanged = canvas.width !== prevW || canvas.height !== prevH;
    if (
      drs &&
      !drs.bypassed &&
      dimensionsChanged &&
      currentVideo &&
      currentVideo.readyState >= 2 &&
      currentVideo.videoWidth > 0
    ) {
      renderFrame(currentVideo);
    }
  }, [resizeToStage, renderFrame, preset, calibDrsTier]);
  const measureAndApplyDrsRef = useRef(measureAndApplyDrs);
  measureAndApplyDrsRef.current = measureAndApplyDrs;

  // Re-apply DRS immediately when the 5-step thermal ladder or PID governor changes resolution scale
  useEffect(() => {
    if (!state.mounted) return;
    measureAndApplyDrs();
  }, [thermalLadder.drsRungDrop, thermalLadder.force544p, pidDrsScale, state.mounted, measureAndApplyDrs]);

  // Expose synchronous non-black captureFrame() to NativePlayer screenshot compositor
  useEffect(() => {
    onCaptureReadyRef.current?.(() => captureFrame(videoRef.current ?? undefined));
    return () => {
      onCaptureReadyRef.current?.(null);
    };
  }, [captureFrame]);

  // Uniform-only preset switch (~0.001ms, zero teardown or black flash)
  useEffect(() => {
    setPreset(preset);
    if (video && video.readyState >= 2 && video.videoWidth > 0) {
      renderFrame(video);
    }
  }, [preset, setPreset, video, renderFrame]);

  // Uniform-only split-screen position update
  useEffect(() => {
    setSplitPosition(splitPosition);
    if (video && video.readyState >= 2 && video.videoWidth > 0) {
      renderFrame(video);
    }
  }, [splitPosition, setSplitPosition, video, renderFrame]);

  // Uniform-only 4× in-shader magnifier loupe update
  useEffect(() => {
    if (!loupe) return;
    setLoupe(loupe);
    if (video && video.readyState >= 2 && video.videoWidth > 0) {
      renderFrame(video);
    }
  }, [loupe, setLoupe, video, renderFrame]);

  // Uniform-only fitMode UV crop update (`contain`, `cover`, `fill`)
  useEffect(() => {
    setFitMode(fitMode);
    if (video && video.readyState >= 2 && video.videoWidth > 0) {
      renderFrame(video);
    }
  }, [fitMode, setFitMode, video, renderFrame]);

  // Forward Flash Guard / Cinema `videoFilter` to W3C 3×4 color matrix / CSS tier
  useEffect(() => {
    setVideoFilter(videoFilter ?? null);
    if (video && video.readyState >= 2 && video.videoWidth > 0) {
      renderFrame(video);
    }
  }, [videoFilter, setVideoFilter, video, renderFrame]);

  // Zero-Black-Frame CORS Gate: keep canvas invisible until first GPU frame is verified clean
  const isGpuCanvasVisible =
    effectivePreset !== "off" &&
    (state.backend === "webgpu" || state.backend === "webgl2" || state.backend === "webgl1") &&
    state.firstFrameVerified &&
    !state.tainted &&
    !state.contextLost &&
    !state.drsBypassed;

  const drsScaled = pidDrsScale < 0.99 || thermalLadder.drsRungDrop > 0 || thermalLadder.force544p;
  const latestFrameTimeRef = useRef<number | undefined>(undefined);
  latestFrameTimeRef.current = state.lastGpuTimeMs ?? state.lastFrameTimeMs;

  // Throttle-sync GPU/frame timing to Telemetry HUD at ~1 Hz while actively presenting
  useEffect(() => {
    if (!isGpuCanvasVisible) {
      setHudFrameTimeMs(undefined);
      return;
    }
    setHudFrameTimeMs(latestFrameTimeRef.current);
    const id = window.setInterval(() => {
      setHudFrameTimeMs(latestFrameTimeRef.current);
    }, 1000);
    return () => window.clearInterval(id);
  }, [isGpuCanvasVisible]);

  // Reset gpuPresenting: false cleanly on unmount so <video> is never left invisible
  useEffect(() => {
    return () => {
      onStatusRef.current?.({
        backend: "noop",
        tainted: false,
        contextLost: false,
        gpuPresenting: false,
      });
    };
  }, []);

  useEffect(() => {
    onStatusRef.current?.({
      backend: state.backend,
      tainted: state.tainted,
      contextLost: state.contextLost,
      effectivePreset,
      thermalThrottled,
      cssFilter: state.cssFilter,
      gpuPresenting: isGpuCanvasVisible,
      drsBypassed: state.drsBypassed,
      drsScaled,
      scaleRegime: state.scaleRegime,
      srcHeight: state.srcHeight ?? video?.videoHeight ?? 0,
      outHeight: state.height,
      lastFrameTimeMs: hudFrameTimeMs ?? state.lastGpuTimeMs ?? state.lastFrameTimeMs,
      pacingMode,
    });
  }, [
    state.backend,
    state.tainted,
    state.contextLost,
    state.drsBypassed,
    drsScaled,
    state.scaleRegime,
    state.srcHeight,
    state.height,
    hudFrameTimeMs,
    state.lastGpuTimeMs,
    state.lastFrameTimeMs,
    effectivePreset,
    thermalThrottled,
    state.cssFilter,
    isGpuCanvasVisible,
    pacingMode,
    video,
  ]);

  // Mount GPU pipeline ONCE per (targetBackend, canvasKey, hasVideo) — NEVER unmount on preset switch or gapless video swap!
  useEffect(() => {
    const canvas = canvasRef.current;
    const initialVideo = videoRef.current;
    if (!hasVideo || !initialVideo || !canvas) return;
    let alive = true;
    mountedCanvasRef.current = canvas;

    void mount(initialVideo, canvas).then((backend) => {
      if (!alive) return;
      // If WebGPU probe succeeded earlier but runtime adapter/device/validation failed on this canvas,
      // swap cleanly to WebGL2 so we never call getContext("webgl2") on a claimed WebGPU canvas.
      if (targetBackend === "webgpu" && backend !== "webgpu") {
        setTargetBackend(backend === "noop" ? "css" : backend);
        return;
      }
      if (backend !== "noop" && backend !== "css") {
        measureAndApplyDrsRef.current();
        if (videoRef.current && videoRef.current.readyState >= 2 && videoRef.current.videoWidth > 0) {
          renderFrame(videoRef.current);
        }
      }
    });

    return () => {
      alive = false;
      mountedCanvasRef.current = null;
      dispose();
    };
  }, [targetBackend, canvasKey, hasVideo, mount, renderFrame, dispose]);

  // Gapless binge swap: when `video` prop changes (slot A <-> slot B), rebind without tearing down GPU context
  useEffect(() => {
    if (!video || !mountedCanvasRef.current) return;
    if (state.mounted) {
      rebindVideo(video);
      measureAndApplyDrsRef.current();
      if (video.readyState >= 2 && video.videoWidth > 0) {
        renderFrame(video);
      }
    }
  }, [video, state.mounted, rebindVideo, renderFrame]);

  // Dynamic 16px-aligned DRS: ResizeObserver (150ms debounce) + `<video>` resize/loadedmetadata/emptied + visibility/fullscreen
  useEffect(() => {
    const canvas = canvasRef.current;
    const parent = canvas?.parentElement ?? canvas;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const scheduleResize = () => {
      if (timerId !== null) clearTimeout(timerId);
      timerId = setTimeout(() => {
        timerId = null;
        measureAndApplyDrsRef.current();
      }, RESIZE_DEBOUNCE_MS);
    };

    const observer =
      typeof ResizeObserver !== "undefined" && parent
        ? new ResizeObserver(scheduleResize)
        : null;
    if (observer && parent) {
      observer.observe(parent);
    }

    const handleVideoResizeOrMetadata = () => {
      measureAndApplyDrsRef.current();
    };
    const handlePausedRedraw = () => {
      resetTemporalHistory();
      const v = videoRef.current;
      if (v && v.readyState >= 2 && v.videoWidth > 0) {
        renderFrame(v);
      }
    };
    const handleVideoEmptied = () => {
      const v = videoRef.current;
      if (v) {
        rebindVideo(v);
      } else {
        resetTemporalHistory();
      }
    };
    const handleVisibilityOrFullscreen = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      measureAndApplyDrsRef.current();
      const v = videoRef.current;
      if (v && v.readyState >= 2 && v.videoWidth > 0) {
        renderFrame(v);
      }
    };

    if (video) {
      video.addEventListener("resize", handleVideoResizeOrMetadata);
      video.addEventListener("loadedmetadata", handleVideoResizeOrMetadata);
      video.addEventListener("seeked", handlePausedRedraw);
      video.addEventListener("loadeddata", handlePausedRedraw);
      video.addEventListener("emptied", handleVideoEmptied);
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityOrFullscreen);
      document.addEventListener("fullscreenchange", handleVisibilityOrFullscreen);
    }

    return () => {
      if (timerId !== null) clearTimeout(timerId);
      observer?.disconnect();
      if (video) {
        video.removeEventListener("resize", handleVideoResizeOrMetadata);
        video.removeEventListener("loadedmetadata", handleVideoResizeOrMetadata);
        video.removeEventListener("seeked", handlePausedRedraw);
        video.removeEventListener("loadeddata", handlePausedRedraw);
        video.removeEventListener("emptied", handleVideoEmptied);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityOrFullscreen);
        document.removeEventListener("fullscreenchange", handleVisibilityOrFullscreen);
      }
    };
  }, [video, rebindVideo, renderFrame, resetTemporalHistory]);

  // 24fps phase-locked cadence: `rVFC` primary + Bresenham 3:2 fractional-accumulator `rAF` fallback
  useEffect(() => {
    const isGpuBackend =
      state.backend === "webgpu" || state.backend === "webgl2" || state.backend === "webgl1";
    if (
      !video ||
      effectivePreset === "off" ||
      !isGpuBackend ||
      state.tainted ||
      state.contextLost ||
      state.drsBypassed
    ) {
      return;
    }

    const videoRVFC = video as VideoWithRVFC;
    const hasRVFC = typeof videoRVFC.requestVideoFrameCallback === "function";
    const targetFps = pacingMode === "PACED" ? 12 : 24;
    const pacedMinIntervalMs = pacingMode === "PACED" ? 1000 / 12 - 6 : 0;
    const cadence = createBresenhamCadence(targetFps);
    let rvfcId = 0;
    let rafId = 0;
    let stopped = false;
    let lastPresentedFrames = -1;
    let lastMediaTime = -1;
    let lastRvfcRenderMs = -Infinity;

    if (pacingMode === "DEFERRED") {
      return;
    }

    // Zero-stall hot playback render: rVFC already gates on new decoded video frames
    // (`presentedFrames` / `mediaTime`), so never execute synchronous 2D `drawImage(video)` + `getImageData()`.
    const renderCurrentVideoFrame = () => {
      if (video.readyState < 2 || video.videoWidth <= 0) return;
      renderFrame(video);
    };

    const scheduleNext = () => {
      if (stopped || !playing || video.paused || video.ended) return;
      if (hasRVFC) {
        if (rvfcId) return;
        rvfcId = videoRVFC.requestVideoFrameCallback!((now, metadata) => {
          rvfcId = 0;
          if (stopped) return;
          const presented = metadata?.presentedFrames ?? -1;
          const mediaTime = metadata?.mediaTime ?? video.currentTime;
          if (
            (presented >= 0 && presented === lastPresentedFrames) ||
            (presented < 0 && mediaTime === lastMediaTime)
          ) {
            scheduleNext();
            return;
          }
          // Honor PACED (~12fps) cadence even on rVFC
          if (pacedMinIntervalMs > 0 && now - lastRvfcRenderMs < pacedMinIntervalMs) {
            scheduleNext();
            return;
          }
          lastPresentedFrames = presented;
          lastMediaTime = mediaTime;
          lastRvfcRenderMs = now;
          renderCurrentVideoFrame();
          scheduleNext();
        });
      } else {
        if (rafId) return;
        rafId = window.requestAnimationFrame((now) => {
          rafId = 0;
          if (stopped) return;
          if (cadence.shouldRender(now, video.currentTime)) {
            renderCurrentVideoFrame();
          }
          scheduleNext();
        });
      }
    };

    const handleResumePlayback = () => {
      renderCurrentVideoFrame();
      scheduleNext();
    };
    video.addEventListener("play", handleResumePlayback);
    video.addEventListener("playing", handleResumePlayback);

    if (video.readyState >= 2 && video.videoWidth > 0) {
      renderFrame(video);
    }
    scheduleNext();

    return () => {
      stopped = true;
      video.removeEventListener("play", handleResumePlayback);
      video.removeEventListener("playing", handleResumePlayback);
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (rvfcId && typeof videoRVFC.cancelVideoFrameCallback === "function") {
        try {
          videoRVFC.cancelVideoFrameCallback(rvfcId);
        } catch {
          // ignore
        }
        rvfcId = 0;
      }
    };
  }, [
    video,
    effectivePreset,
    playing,
    state.backend,
    state.tainted,
    state.contextLost,
    state.drsBypassed,
    pacingMode,
    renderFrame,
  ]);

  return (
    <canvas
      key={`${targetBackend}-${canvasKey}`}
      ref={canvasRef}
      aria-hidden="true"
      data-testid="anime4k-canvas"
      data-anime4k-backend={state.backend}
      data-anime4k-regime={state.scaleRegime}
      data-anime4k-drs-bypassed={state.drsBypassed ? "true" : "false"}
      className={`pointer-events-none absolute inset-0 z-[2] h-full w-full transition-opacity duration-150 ${
        isGpuCanvasVisible ? "opacity-100" : "opacity-0"
      }`}
    />
  );
});

export default Anime4KCanvasBridge;
