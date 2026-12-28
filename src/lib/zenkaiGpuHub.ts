// ─────────────────────────────────────────────────────────────
//  ZenkaiGpuHub — Single Shared GPU Context & 120Hz Pacing Hub
//
//  Consolidates `anime4kEngine` (HyperRes-2× upscaler),
//  `playerVideoBackdrop` (ambient glow / 1/8-res Dual-Kawase),
//  and `videoAnalysisBus` (luma / 24 Hz BT.1702 Flash Guard /
//  Subtitle Vision / Ambilight) onto a single shared WebGL2
//  context and a single deduplicated video texture upload per
//  video frame.
//
//  Also owns the 120Hz Liquid Glass Pacing state machine:
//   - FULL     : normal 24fps rVFC / Bresenham playback cadence
//   - PACED    : reduced cadence (~12fps) during UI transitions
//                or medium thermal pressure
//   - DEFERRED : temporarily pauses non-essential upscaler &
//                backdrop GPU work during timeline scrubbing,
//                rapid scrolling, or 300ms Liquid Glass sheet
//                spring animations, resuming immediately on settle.
// ─────────────────────────────────────────────────────────────

export type GpuPacingMode = "FULL" | "PACED" | "DEFERRED";

export type GpuPacingReason =
  | "scrubbing"
  | "scrolling"
  | "sheet-transition"
  | "thermal-medium"
  | "ui-transition";

export interface GpuPacingSnapshot {
  mode: GpuPacingMode;
  targetFps: number;
  shouldRenderUpscaler: boolean;
  shouldRenderBackdrop: boolean;
  activeReasons: GpuPacingReason[];
  deferredUntilMs: number;
}

export interface GpuPacingController {
  getMode: () => GpuPacingMode;
  getSnapshot: () => GpuPacingSnapshot;
  setScrubbing: (active: boolean) => GpuPacingMode;
  setScrolling: (active: boolean, settleMs?: number) => GpuPacingMode;
  setThermalMedium: (active: boolean) => GpuPacingMode;
  setUiTransition: (active: boolean) => GpuPacingMode;
  /** Temporarily enters DEFERRED mode for `durationMs` (default 300ms Liquid Glass spring). */
  deferForTransition: (durationMs?: number, reason?: GpuPacingReason) => GpuPacingMode;
  subscribe: (listener: (snapshot: GpuPacingSnapshot) => void) => () => void;
  reset: () => void;
  dispose: () => void;
}

export interface GpuPacingOptions {
  nowFn?: () => number;
  setTimeoutFn?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
  fullFps?: number;
  pacedFps?: number;
}

export const DEFAULT_SHEET_DEFER_MS = 300;
export const DEFAULT_SCROLL_SETTLE_MS = 180;

/**
 * Pure 120Hz Liquid Glass Pacing state machine (`FULL` | `PACED` | `DEFERRED`).
 */
export function createGpuPacingController(options: GpuPacingOptions = {}): GpuPacingController {
  const nowFn = options.nowFn ?? (() => Date.now());
  const setTimeoutFn = options.setTimeoutFn ?? ((cb, ms) => globalThis.setTimeout(cb, ms));
  const clearTimeoutFn = options.clearTimeoutFn ?? ((id) => globalThis.clearTimeout(id));
  const fullFps = options.fullFps ?? 24;
  const pacedFps = options.pacedFps ?? 12;

  let scrubbing = false;
  let scrolling = false;
  let thermalMedium = false;
  let uiTransition = false;
  let deferredUntilMs = 0;
  let deferReason: GpuPacingReason = "sheet-transition";
  let deferTimer: ReturnType<typeof setTimeout> | null = null;
  let scrollTimer: ReturnType<typeof setTimeout> | null = null;
  let lastEmittedKey = "";

  const listeners = new Set<(snapshot: GpuPacingSnapshot) => void>();

  const computeSnapshot = (): GpuPacingSnapshot => {
    const now = nowFn();
    const reasons: GpuPacingReason[] = [];
    if (scrubbing) reasons.push("scrubbing");
    if (scrolling) reasons.push("scrolling");
    const timedDeferActive = deferredUntilMs > now;
    if (timedDeferActive && reasons.indexOf(deferReason) === -1) {
      reasons.push(deferReason);
    }
    if (uiTransition) reasons.push("ui-transition");
    if (thermalMedium) reasons.push("thermal-medium");

    let mode: GpuPacingMode = "FULL";
    if (scrubbing || scrolling || timedDeferActive) {
      mode = "DEFERRED";
    } else if (uiTransition || thermalMedium) {
      mode = "PACED";
    }

    return {
      mode,
      targetFps: mode === "DEFERRED" ? 0 : mode === "PACED" ? pacedFps : fullFps,
      shouldRenderUpscaler: mode !== "DEFERRED",
      shouldRenderBackdrop: mode !== "DEFERRED",
      activeReasons: reasons,
      deferredUntilMs: timedDeferActive ? deferredUntilMs : 0,
    };
  };

  const emitIfChanged = (): GpuPacingMode => {
    const snap = computeSnapshot();
    const key = `${snap.mode}:${snap.activeReasons.join(",")}`;
    if (key !== lastEmittedKey) {
      lastEmittedKey = key;
      listeners.forEach((fn) => {
        try {
          fn(snap);
        } catch {
          // isolate subscriber errors
        }
      });
    }
    return snap.mode;
  };

  const clearDeferTimer = () => {
    if (deferTimer !== null) {
      clearTimeoutFn(deferTimer);
      deferTimer = null;
    }
  };

  const clearScrollTimer = () => {
    if (scrollTimer !== null) {
      clearTimeoutFn(scrollTimer);
      scrollTimer = null;
    }
  };

  return {
    getMode: () => computeSnapshot().mode,
    getSnapshot: computeSnapshot,

    setScrubbing(active: boolean): GpuPacingMode {
      scrubbing = Boolean(active);
      return emitIfChanged();
    },

    setScrolling(active: boolean, settleMs = DEFAULT_SCROLL_SETTLE_MS): GpuPacingMode {
      clearScrollTimer();
      scrolling = Boolean(active);
      if (scrolling && settleMs > 0) {
        scrollTimer = setTimeoutFn(() => {
          scrollTimer = null;
          scrolling = false;
          emitIfChanged();
        }, settleMs);
      }
      return emitIfChanged();
    },

    setThermalMedium(active: boolean): GpuPacingMode {
      thermalMedium = Boolean(active);
      return emitIfChanged();
    },

    setUiTransition(active: boolean): GpuPacingMode {
      uiTransition = Boolean(active);
      return emitIfChanged();
    },

    deferForTransition(
      durationMs = DEFAULT_SHEET_DEFER_MS,
      reason: GpuPacingReason = "sheet-transition"
    ): GpuPacingMode {
      const clampedMs = Math.max(0, Math.min(2000, durationMs));
      if (clampedMs === 0) {
        deferredUntilMs = 0;
        clearDeferTimer();
        return emitIfChanged();
      }
      const targetUntil = nowFn() + clampedMs;
      if (targetUntil > deferredUntilMs) {
        deferredUntilMs = targetUntil;
      }
      deferReason = reason;
      clearDeferTimer();
      deferTimer = setTimeoutFn(() => {
        deferTimer = null;
        if (nowFn() >= deferredUntilMs) {
          deferredUntilMs = 0;
        }
        emitIfChanged();
      }, clampedMs);
      return emitIfChanged();
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    reset() {
      clearDeferTimer();
      clearScrollTimer();
      scrubbing = false;
      scrolling = false;
      thermalMedium = false;
      uiTransition = false;
      deferredUntilMs = 0;
      emitIfChanged();
    },

    dispose() {
      clearDeferTimer();
      clearScrollTimer();
      listeners.clear();
    },
  };
}

// ── Shared GPU Context & Deduplicated Video Texture Hub ───────

export type ZenkaiGpuConsumerRole = "upscaler" | "backdrop" | "analysis" | "custom";

export interface ZenkaiGpuConsumer {
  id: string;
  role: ZenkaiGpuConsumerRole;
  onContextLost?: () => void;
  onContextRestored?: () => void;
  onPacingChange?: (snapshot: GpuPacingSnapshot) => void;
}

export interface ZenkaiGpuVideoLike {
  readonly videoWidth: number;
  readonly videoHeight: number;
  readonly readyState: number;
  readonly currentTime?: number;
  readonly paused?: boolean;
}

export interface ZenkaiSharedGlLike {
  readonly TEXTURE_2D: number;
  readonly TEXTURE0: number;
  readonly TEXTURE_MIN_FILTER: number;
  readonly TEXTURE_MAG_FILTER: number;
  readonly TEXTURE_WRAP_S: number;
  readonly TEXTURE_WRAP_T: number;
  readonly LINEAR: number;
  readonly CLAMP_TO_EDGE: number;
  readonly RGBA: number;
  readonly RGBA8?: number;
  readonly UNSIGNED_BYTE: number;
  readonly UNPACK_FLIP_Y_WEBGL?: number;
  createTexture: () => unknown;
  activeTexture: (unit: number) => void;
  bindTexture: (target: number, texture: unknown) => void;
  texParameteri: (target: number, pname: number, param: number) => void;
  texImage2D: (...args: unknown[]) => void;
  texSubImage2D?: (...args: unknown[]) => void;
  texStorage2D?: (...args: unknown[]) => void;
  pixelStorei?: (pname: number, param: number) => void;
  deleteTexture: (texture: unknown) => void;
  isContextLost?: () => boolean;
  getExtension?: (name: string) => unknown;
}

export interface SharedVideoTextureResult {
  texture: unknown;
  uploaded: boolean;
  width: number;
  height: number;
  frameKey: string;
}

export interface HubAnalysisTapFrame {
  readonly rgba: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly timestampMs: number;
  readonly frameKey: string;
}

export type HubAnalysisTapListener = (frame: HubAnalysisTapFrame) => void;

export interface ZenkaiGpuHubStats {
  contextCount: number;
  consumerCount: number;
  consumerIds: string[];
  totalUploadRequests: number;
  actualUploads: number;
  deduplicatedUploads: number;
  pacingMode: GpuPacingMode;
  hasSharedContext: boolean;
}

export interface ZenkaiGpuHubOptions {
  gl?: ZenkaiSharedGlLike | null;
  canvas?: HTMLCanvasElement | null;
  pacing?: GpuPacingController;
  nowFn?: () => number;
}

export interface ZenkaiGpuHub {
  readonly pacing: GpuPacingController;
  /** Attaches or replaces the shared WebGL2/WebGL1 context (usually owned by the upscaler canvas). */
  attachSharedContext: (gl: ZenkaiSharedGlLike | null, canvas?: HTMLCanvasElement | null) => void;
  /** Detaches the shared context ONLY if it still matches `gl` (safe on unmount / teardown). */
  detachSharedContext: (gl: ZenkaiSharedGlLike | null) => void;
  getSharedContext: () => ZenkaiSharedGlLike | null;
  getSharedCanvas: () => HTMLCanvasElement | null;
  registerConsumer: (consumer: ZenkaiGpuConsumer) => () => void;
  getConsumerCount: () => number;
  /**
   * Ensures `video` has been uploaded to the shared GPU texture for `frameKey`.
   * If another consumer already uploaded the exact same `(video, frameKey, w, h)` on this
   * context, skips `texImage2D`/`texSubImage2D` and returns `{ uploaded: false }`.
   */
  ensureVideoTexture: (
    video: ZenkaiGpuVideoLike,
    frameKey?: string
  ) => SharedVideoTextureResult | null;
  /** Publishes a 16×10 analysis frame (e.g. from Triple-PBO or 24 Hz tap) to all hub listeners with 0 extra readbacks. */
  publishAnalysisFrame: (frame: HubAnalysisTapFrame) => void;
  subscribeAnalysisTap: (listener: HubAnalysisTapListener) => () => void;
  notifyContextLost: () => void;
  notifyContextRestored: () => void;
  getStats: () => ZenkaiGpuHubStats;
  dispose: () => void;
}

/**
 * Computes a deterministic frame deduplication key for a `<video>` element.
 */
export function buildVideoFrameKey(
  video: ZenkaiGpuVideoLike,
  explicitKey?: string
): string {
  if (explicitKey) return explicitKey;
  const t = typeof video.currentTime === "number" && Number.isFinite(video.currentTime)
    ? Math.round(video.currentTime * 1000)
    : -1;
  return `${video.videoWidth}x${video.videoHeight}@${t}`;
}

export function createZenkaiGpuHub(options: ZenkaiGpuHubOptions = {}): ZenkaiGpuHub {
  const pacing = options.pacing ?? createGpuPacingController({ nowFn: options.nowFn });
  const consumers = new Map<string, ZenkaiGpuConsumer>();
  const analysisListeners = new Set<HubAnalysisTapListener>();

  let sharedGl: ZenkaiSharedGlLike | null = options.gl ?? null;
  let sharedCanvas: HTMLCanvasElement | null = options.canvas ?? null;
  let sharedVideoTex: unknown = null;
  let texWidth = 0;
  let texHeight = 0;
  let lastVideoRef: ZenkaiGpuVideoLike | null = null;
  let lastFrameKey = "";

  let totalUploadRequests = 0;
  let actualUploads = 0;
  let deduplicatedUploads = 0;

  const unsubPacing = pacing.subscribe((snap) => {
    consumers.forEach((consumer) => {
      try {
        consumer.onPacingChange?.(snap);
      } catch {
        // isolate consumer errors
      }
    });
  });

  const releaseTexture = () => {
    if (sharedGl && sharedVideoTex) {
      try {
        sharedGl.deleteTexture(sharedVideoTex);
      } catch {
        // ignore GL cleanup errors
      }
    }
    sharedVideoTex = null;
    texWidth = 0;
    texHeight = 0;
    lastVideoRef = null;
    lastFrameKey = "";
  };

  return {
    pacing,

    attachSharedContext(gl: ZenkaiSharedGlLike | null, canvas?: HTMLCanvasElement | null) {
      if (sharedGl === gl && (canvas === undefined || sharedCanvas === canvas)) {
        return;
      }
      releaseTexture();
      sharedGl = gl;
      if (canvas !== undefined) {
        sharedCanvas = canvas;
      }
    },

    detachSharedContext(gl: ZenkaiSharedGlLike | null) {
      if (!gl || sharedGl !== gl) return;
      releaseTexture();
      sharedGl = null;
      sharedCanvas = null;
    },

    getSharedContext() {
      if (sharedGl && typeof sharedGl.isContextLost === "function" && sharedGl.isContextLost()) {
        return null;
      }
      return sharedGl;
    },

    getSharedCanvas() {
      return sharedCanvas;
    },

    registerConsumer(consumer: ZenkaiGpuConsumer): () => void {
      consumers.set(consumer.id, consumer);
      return () => {
        consumers.delete(consumer.id);
      };
    },

    getConsumerCount() {
      return consumers.size;
    },

    ensureVideoTexture(
      video: ZenkaiGpuVideoLike,
      explicitFrameKey?: string
    ): SharedVideoTextureResult | null {
      const gl = this.getSharedContext();
      if (!gl || !video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
        return null;
      }

      totalUploadRequests += 1;
      const frameKey = buildVideoFrameKey(video, explicitFrameKey);
      // Do NOT deduplicate at t = 0 (initial keyframe decode or MediaStream/captureStream where currentTime stays 0)
      const canDeduplicate =
        Boolean(explicitFrameKey) ||
        (typeof video.currentTime === "number" &&
          Number.isFinite(video.currentTime) &&
          video.currentTime > 0);

      if (
        canDeduplicate &&
        sharedVideoTex &&
        lastVideoRef === video &&
        lastFrameKey === frameKey &&
        texWidth === video.videoWidth &&
        texHeight === video.videoHeight
      ) {
        deduplicatedUploads += 1;
        return {
          texture: sharedVideoTex,
          uploaded: false,
          width: texWidth,
          height: texHeight,
          frameKey,
        };
      }

      const needsAlloc =
        !sharedVideoTex || texWidth !== video.videoWidth || texHeight !== video.videoHeight;

      if (!sharedVideoTex) {
        sharedVideoTex = gl.createTexture();
        if (!sharedVideoTex) return null;
      }

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, sharedVideoTex);
      if (typeof gl.pixelStorei === "function") {
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL ?? 0x9240, 0);
      }
      if (needsAlloc) {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      }

      if (needsAlloc && typeof gl.texStorage2D === "function" && typeof gl.RGBA8 === "number") {
        // Recreate immutable storage on dimension change
        if (texWidth > 0 && texHeight > 0) {
          try {
            gl.deleteTexture(sharedVideoTex);
          } catch {
            // ignore
          }
          sharedVideoTex = gl.createTexture();
          if (!sharedVideoTex) return null;
          gl.bindTexture(gl.TEXTURE_2D, sharedVideoTex);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        }
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, video.videoWidth, video.videoHeight);
        if (typeof gl.texSubImage2D === "function") {
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, video);
        } else {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
        }
      } else if (!needsAlloc && typeof gl.texSubImage2D === "function") {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, video);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
      }

      texWidth = video.videoWidth;
      texHeight = video.videoHeight;
      lastVideoRef = video;
      lastFrameKey = frameKey;
      actualUploads += 1;

      return {
        texture: sharedVideoTex,
        uploaded: true,
        width: texWidth,
        height: texHeight,
        frameKey,
      };
    },

    publishAnalysisFrame(frame: HubAnalysisTapFrame) {
      analysisListeners.forEach((listener) => {
        try {
          listener(frame);
        } catch {
          // isolate subscriber errors
        }
      });
    },

    subscribeAnalysisTap(listener: HubAnalysisTapListener): () => void {
      analysisListeners.add(listener);
      return () => {
        analysisListeners.delete(listener);
      };
    },

    notifyContextLost() {
      releaseTexture();
      consumers.forEach((consumer) => {
        try {
          consumer.onContextLost?.();
        } catch {
          // isolate errors
        }
      });
    },

    notifyContextRestored() {
      releaseTexture();
      consumers.forEach((consumer) => {
        try {
          consumer.onContextRestored?.();
        } catch {
          // isolate errors
        }
      });
    },

    getStats(): ZenkaiGpuHubStats {
      const hasSharedContext = this.getSharedContext() !== null;
      return {
        contextCount: hasSharedContext ? 1 : 0,
        consumerCount: consumers.size,
        consumerIds: Array.from(consumers.keys()),
        totalUploadRequests,
        actualUploads,
        deduplicatedUploads,
        pacingMode: pacing.getMode(),
        hasSharedContext,
      };
    },

    dispose() {
      unsubPacing();
      releaseTexture();
      consumers.clear();
      analysisListeners.clear();
      sharedGl = null;
      sharedCanvas = null;
      pacing.dispose();
    },
  };
}

let singletonHub: ZenkaiGpuHub | null = null;

/**
 * Returns the process-wide shared `ZenkaiGpuHub` singleton so `anime4kEngine`,
 * `playerVideoBackdrop`, and `videoAnalysisBus` coordinate through one shared hub.
 */
export function getSharedZenkaiGpuHub(): ZenkaiGpuHub {
  if (!singletonHub) {
    singletonHub = createZenkaiGpuHub();
  }
  return singletonHub;
}

export function resetSharedZenkaiGpuHub(): void {
  if (singletonHub) {
    singletonHub.dispose();
    singletonHub = null;
  }
}
