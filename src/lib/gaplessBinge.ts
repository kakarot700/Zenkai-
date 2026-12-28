// ─────────────────────────────────────────────────────────────
//  Dual-<video> Pre-Warm & 0ms Crossfade/Swap Controller
//
//  Manages two <video> element slots (A & B): while the active
//  slot plays the current episode, the standby slot pre-warms the
//  next episode in the background (optionally fed by opfsPreCache).
//  At episode end, executes a 0ms instant swap (or smooth opacity
//  crossfade) by starting standby playback BEFORE hiding the old
//  active element — eliminating black flashes while preserving
//  playbackRate, volume, muted, audio mastering, Fullscreen, and PiP.
//
//  Chrome 64+ / Android WebView / Safari 13+ safe:
//    - Uses createAbortController() from src/lib/browserCompat.ts
//    - Uses Fullscreen helpers from src/lib/landscape.ts
//    - Feature-guards Picture-in-Picture & Safari presentationMode
// ─────────────────────────────────────────────────────────────

import type { AudioMasteringSettings } from "@/lib/audioMastering";
import { createAbortController, type CompatAbortController } from "@/lib/browserCompat";
import {
  fullscreenElement,
  isVideoFullscreen,
  requestFullscreen,
  requestVideoFullscreen,
  type VideoFullscreenCapable,
} from "@/lib/landscape";

export type GaplessSlotId = "A" | "B";

export type GaplessBingeState =
  | "idle"
  | "prewarming"
  | "ready"
  | "swapping"
  | "swapped"
  | "error";

export interface BingeVideoStyleLike {
  opacity: string;
  zIndex: string;
  pointerEvents: string;
  transition?: string;
}

/**
 * Minimal structural subset of HTMLVideoElement so the controller works
 * identically with real DOM <video> elements and lightweight test doubles.
 */
export interface BingeVideoElement extends VideoFullscreenCapable {
  src: string;
  preload: string;
  currentTime: number;
  readonly duration: number;
  readonly readyState: number;
  readonly paused: boolean;
  readonly ended?: boolean;
  playbackRate: number;
  volume: number;
  muted: boolean;
  style?: BingeVideoStyleLike;
  play(): Promise<void> | void;
  pause(): void;
  load(): void;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeAttribute?: (name: string) => void;
  requestPictureInPicture?: () => Promise<unknown>;
  webkitPresentationMode?: string;
  webkitSetPresentationMode?: (mode: string) => void;
  webkitSupportsPresentationMode?: (mode: string) => boolean;
}

export interface PrewarmSourceSpec {
  /** Stable identifier for the next episode (e.g. `${animeId}:${ep}`). */
  episodeKey: string;
  /** Stream URL (HLS playlist, progressive MP4, or object URL). */
  url: string;
  /** Optional start position in seconds (default `0`). */
  startTime?: number;
  /** Optional arbitrary metadata forwarded to `attachSource` and swap results. */
  meta?: Record<string, unknown>;
}

export interface PreservedPlaybackState {
  playbackRate: number;
  volume: number;
  muted: boolean;
  wasPlaying: boolean;
  wasFullscreen: boolean;
  wasContainerFullscreen: boolean;
  wasPictureInPicture: boolean;
  audioMastering?: AudioMasteringSettings;
}

export interface AudioMasteringTransferContext {
  previousVideo: BingeVideoElement;
  nextVideo: BingeVideoElement;
  settings?: AudioMasteringSettings;
}

export interface GaplessBingeError {
  code:
    | "INVALID_STATE"
    | "PREWARM_TIMEOUT"
    | "PREWARM_ABORTED"
    | "MEDIA_ERROR"
    | "ATTACH_FAILED"
    | "SWAP_FAILED";
  message: string;
  episodeKey?: string;
}

export interface GaplessSwapResult {
  swapped: boolean;
  previousSlot: GaplessSlotId;
  activeSlot: GaplessSlotId;
  episodeKey: string;
  swapDurationMs: number;
  preserved: PreservedPlaybackState;
  fullscreenPreserved: boolean;
  pipPreserved: boolean;
  audioMasteringTransferred: boolean;
  playRejected: boolean;
}

export interface GaplessBingeEvent {
  type:
    | "statechange"
    | "prewarm-start"
    | "prewarm-ready"
    | "swap-start"
    | "swap-complete"
    | "error"
    | "reset";
  state: GaplessBingeState;
  previousState: GaplessBingeState;
  activeSlot: GaplessSlotId;
  standbySlot: GaplessSlotId;
  episodeKey: string | null;
  error?: GaplessBingeError;
  swapResult?: GaplessSwapResult;
}

export type GaplessBingeListener = (event: GaplessBingeEvent) => void;

export interface GaplessBingeOptions {
  /** Primary video slot (initially active unless `initialActiveSlot === "B"`). */
  slotA: BingeVideoElement;
  /** Secondary video slot (initially standby). */
  slotB: BingeVideoElement;
  /** Optional container wrapping both <video> elements (keeps fullscreen intact on swap). */
  container?: Element | null;
  /** Initial active slot. Default `"A"`. */
  initialActiveSlot?: GaplessSlotId;
  /** Minimum `readyState` required for pre-warm completion. Default `3` (`HAVE_FUTURE_DATA`). */
  minReadyState?: number;
  /** Timeout in ms while waiting for standby video to pre-warm. Default `15000`. */
  prewarmTimeoutMs?: number;
  /** Crossfade duration in ms. Default `0` (instant 0ms swap). */
  crossfadeMs?: number;
  /** Optional audio crossfade ramp duration in ms (e.g. `25`). Defaults to `0` unless set. */
  audioCrossfadeMs?: number;
  /**
   * Optional custom source attachment hook (e.g. HLS.js instance with OPFS loader).
   * When omitted, sets `standby.src = source.url` and calls `standby.load()`.
   */
  attachSource?: (
    video: BingeVideoElement,
    source: PrewarmSourceSpec,
    signal: AbortSignal | undefined
  ) => Promise<void> | void;
  /** Optional cleanup hook called on the previous active video after swap or cancel. */
  detachSource?: (video: BingeVideoElement) => Promise<void> | void;
  /** Optional getter for current audio mastering settings to preserve across swaps. */
  getAudioMasteringSettings?: () => AudioMasteringSettings | undefined;
  /**
   * Optional callback invoked during swap to re-attach/transfer the Web Audio
   * mastering graph from the outgoing active video to the incoming standby video.
   */
  onTransferAudioMastering?: (
    ctx: AudioMasteringTransferContext
  ) => Promise<boolean | void> | boolean | void;
  /** Optional clock provider for deterministic timing tests. */
  now?: () => number;
}

export interface SwapOptions {
  /** Override crossfade duration in ms for this swap (default uses controller option). */
  crossfadeMs?: number;
  /** Override audio crossfade ramp duration in ms for this swap (e.g. `25`). */
  audioCrossfadeMs?: number;
  /** Override whether the incoming video should call `play()`. Defaults to `true` when active was playing or ended. */
  autoplay?: boolean;
  /** Allow swapping even if standby has not yet reached `ready` (best-effort). */
  allowForceSwap?: boolean;
}

const HAVE_CURRENT_DATA = 2;
const HAVE_FUTURE_DATA = 3;
const DEFAULT_PREWARM_TIMEOUT_MS = 15_000;
export const DEFAULT_AUDIO_CROSSFADE_MS = 25;
const MIN_PLAYBACK_RATE = 0.25;
const MAX_PLAYBACK_RATE = 4.0;

interface PipDocumentLike {
  pictureInPictureElement?: Element | null;
  pictureInPictureEnabled?: boolean;
}

function clampPlaybackRate(rate: number): number {
  if (!Number.isFinite(rate) || rate <= 0) return 1;
  return Math.max(MIN_PLAYBACK_RATE, Math.min(MAX_PLAYBACK_RATE, rate));
}

function clampVolume(vol: number): number {
  if (!Number.isFinite(vol)) return 1;
  return Math.max(0, Math.min(1, vol));
}

function oppositeSlot(slot: GaplessSlotId): GaplessSlotId {
  return slot === "A" ? "B" : "A";
}

function applySlotStyles(
  active: BingeVideoElement,
  standby: BingeVideoElement,
  crossfadeMs = 0
): void {
  const transition = crossfadeMs > 0 ? `opacity ${crossfadeMs}ms linear` : "";
  if (active.style) {
    active.style.opacity = "1";
    active.style.zIndex = "2";
    active.style.pointerEvents = "auto";
    if (transition) active.style.transition = transition;
  }
  if (standby.style) {
    standby.style.opacity = "0";
    standby.style.zIndex = "1";
    standby.style.pointerEvents = "none";
    if (transition) standby.style.transition = transition;
  }
}

function isStandardPipActive(video: BingeVideoElement): boolean {
  if (typeof document === "undefined") return false;
  const doc = document as unknown as PipDocumentLike;
  return Boolean(doc.pictureInPictureElement && doc.pictureInPictureElement === (video as unknown));
}

function isSafariPipActive(video: BingeVideoElement): boolean {
  return video.webkitPresentationMode === "picture-in-picture";
}

async function transferPictureInPicture(
  previousVideo: BingeVideoElement,
  nextVideo: BingeVideoElement
): Promise<boolean> {
  // Standard Picture-in-Picture API (Chrome 70+)
  if (isStandardPipActive(previousVideo)) {
    if (typeof nextVideo.requestPictureInPicture === "function") {
      try {
        await nextVideo.requestPictureInPicture();
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  // Safari webkitPresentationMode PiP
  if (isSafariPipActive(previousVideo)) {
    if (
      typeof nextVideo.webkitSetPresentationMode === "function" &&
      (typeof nextVideo.webkitSupportsPresentationMode !== "function" ||
        nextVideo.webkitSupportsPresentationMode("picture-in-picture"))
    ) {
      try {
        nextVideo.webkitSetPresentationMode("picture-in-picture");
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  return false;
}

async function transferFullscreenState(
  previousVideo: BingeVideoElement,
  nextVideo: BingeVideoElement,
  container: Element | null
): Promise<{ wasFullscreen: boolean; wasContainerFullscreen: boolean; preserved: boolean }> {
  const currentFsEl = fullscreenElement();

  // Case 1: A shared wrapper container holds both <video> elements.
  // Fullscreen stays active automatically with zero API calls or flicker!
  if (container && currentFsEl === container) {
    return { wasFullscreen: true, wasContainerFullscreen: true, preserved: true };
  }

  // Case 2: The outgoing <video> element itself is the standard fullscreen element.
  if (currentFsEl && currentFsEl === (previousVideo as unknown)) {
    const ok = await requestFullscreen(nextVideo as unknown as Parameters<typeof requestFullscreen>[0]);
    return { wasFullscreen: true, wasContainerFullscreen: false, preserved: ok };
  }

  // Case 3: iOS Safari native <video> fullscreen (`webkitDisplayingFullscreen`).
  if (isVideoFullscreen(previousVideo)) {
    const ok = requestVideoFullscreen(nextVideo);
    return { wasFullscreen: true, wasContainerFullscreen: false, preserved: ok };
  }

  return { wasFullscreen: false, wasContainerFullscreen: false, preserved: false };
}

function waitMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

function safeResetStandbyVideo(video: BingeVideoElement): void {
  try {
    if (!video.paused) {
      video.pause();
    }
  } catch {
    /* ignore */
  }
  try {
    if (typeof video.removeAttribute === "function") {
      video.removeAttribute("src");
    } else {
      video.src = "";
    }
    video.load();
  } catch {
    /* ignore */
  }
}

export class GaplessBingeController {
  private readonly slots: Record<GaplessSlotId, BingeVideoElement>;
  private readonly container: Element | null;
  private readonly minReadyState: number;
  private readonly prewarmTimeoutMs: number;
  private readonly defaultCrossfadeMs: number;
  private readonly defaultAudioCrossfadeMs: number;
  private readonly attachSource?: GaplessBingeOptions["attachSource"];
  private readonly detachSource?: GaplessBingeOptions["detachSource"];
  private readonly getAudioMasteringSettings?: GaplessBingeOptions["getAudioMasteringSettings"];
  private readonly onTransferAudioMastering?: GaplessBingeOptions["onTransferAudioMastering"];
  private readonly now: () => number;

  private activeSlot: GaplessSlotId;
  private state: GaplessBingeState = "idle";
  private prewarmedSource: PrewarmSourceSpec | null = null;
  private lastError: GaplessBingeError | null = null;
  private prewarmController: CompatAbortController | null = null;
  private cleanupPrewarmWait: (() => void) | null = null;
  private readonly listeners = new Set<GaplessBingeListener>();
  private disposed = false;

  constructor(options: GaplessBingeOptions) {
    this.slots = { A: options.slotA, B: options.slotB };
    this.container = options.container ?? null;
    this.activeSlot = options.initialActiveSlot ?? "A";
    this.minReadyState = Math.max(
      HAVE_CURRENT_DATA,
      Math.min(4, Math.floor(options.minReadyState ?? HAVE_FUTURE_DATA))
    );
    this.prewarmTimeoutMs = Math.max(
      250,
      Math.floor(options.prewarmTimeoutMs ?? DEFAULT_PREWARM_TIMEOUT_MS)
    );
    this.defaultCrossfadeMs = Math.max(0, Math.floor(options.crossfadeMs ?? 0));
    this.defaultAudioCrossfadeMs = Math.max(0, Math.floor(options.audioCrossfadeMs ?? 0));
    this.attachSource = options.attachSource;
    this.detachSource = options.detachSource;
    this.getAudioMasteringSettings = options.getAudioMasteringSettings;
    this.onTransferAudioMastering = options.onTransferAudioMastering;
    this.now = options.now ?? (() => Date.now());

    applySlotStyles(this.getActiveVideo(), this.getStandbyVideo(), 0);
  }

  getState(): GaplessBingeState {
    return this.state;
  }

  getActiveSlot(): GaplessSlotId {
    return this.activeSlot;
  }

  getStandbySlot(): GaplessSlotId {
    return oppositeSlot(this.activeSlot);
  }

  getActiveVideo(): BingeVideoElement {
    return this.slots[this.activeSlot];
  }

  getStandbyVideo(): BingeVideoElement {
    return this.slots[oppositeSlot(this.activeSlot)];
  }

  getPrewarmedSource(): PrewarmSourceSpec | null {
    return this.prewarmedSource;
  }

  getLastError(): GaplessBingeError | null {
    return this.lastError;
  }

  /** Subscribes to FSM state changes and lifecycle events. Returns an unsubscribe function. */
  subscribe(listener: GaplessBingeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(
    type: GaplessBingeEvent["type"],
    previousState: GaplessBingeState,
    extra?: { error?: GaplessBingeError; swapResult?: GaplessSwapResult }
  ): void {
    const event: GaplessBingeEvent = {
      type,
      state: this.state,
      previousState,
      activeSlot: this.activeSlot,
      standbySlot: this.getStandbySlot(),
      episodeKey: this.prewarmedSource ? this.prewarmedSource.episodeKey : null,
      error: extra?.error,
      swapResult: extra?.swapResult,
    };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors so state machine stays consistent.
      }
    }
  }

  private transition(
    nextState: GaplessBingeState,
    eventType?: GaplessBingeEvent["type"],
    extra?: { error?: GaplessBingeError; swapResult?: GaplessSwapResult }
  ): void {
    const prev = this.state;
    this.state = nextState;
    if (prev !== nextState) {
      this.emit("statechange", prev, extra);
    }
    if (eventType && eventType !== "statechange") {
      this.emit(eventType, prev, extra);
    }
  }

  private fail(error: GaplessBingeError): void {
    this.lastError = error;
    this.transition("error", "error", { error });
  }

  private clearPrewarmRuntime(): void {
    const controller = this.prewarmController;
    this.prewarmController = null;
    if (controller) {
      controller.abort();
    }
    const cancelWait = this.cleanupPrewarmWait;
    this.cleanupPrewarmWait = null;
    if (cancelWait) {
      cancelWait();
    }
  }

  /**
   * Pre-warms the hidden standby `<video>` element with the upcoming episode
   * source and waits until it reaches `minReadyState` (default `HAVE_FUTURE_DATA`).
   * Returns `true` when standby is ready for a 0ms swap, `false` otherwise.
   */
  async prewarm(source: PrewarmSourceSpec): Promise<boolean> {
    if (this.disposed) return false;
    if (this.state === "swapping") {
      this.fail({
        code: "INVALID_STATE",
        message: "Cannot prewarm while a swap is in progress",
        episodeKey: source.episodeKey,
      });
      return false;
    }

    // Already ready for this exact episode
    if (
      this.state === "ready" &&
      this.prewarmedSource &&
      this.prewarmedSource.episodeKey === source.episodeKey &&
      this.prewarmedSource.url === source.url
    ) {
      return true;
    }

    // Cancel any existing prewarm before starting a new one
    this.clearPrewarmRuntime();
    this.lastError = null;
    this.prewarmedSource = source;

    const standby = this.getStandbyVideo();
    const controller = createAbortController();
    this.prewarmController = controller;

    // Keep standby hidden and muted while pre-warming to prevent audio/visual leaks
    if (standby.style) {
      standby.style.opacity = "0";
      standby.style.zIndex = "1";
      standby.style.pointerEvents = "none";
    }
    standby.muted = true;
    standby.preload = "auto";

    this.transition("prewarming", "prewarm-start");

    try {
      if (this.attachSource) {
        await this.attachSource(standby, source, controller.signal);
      } else {
        standby.src = source.url;
        standby.load();
      }
    } catch (err) {
      if (controller.signal && controller.signal.aborted) {
        return false;
      }
      this.fail({
        code: "ATTACH_FAILED",
        message: err instanceof Error ? err.message : String(err),
        episodeKey: source.episodeKey,
      });
      return false;
    }

    if (this.disposed || (controller.signal && controller.signal.aborted)) {
      return false;
    }

    // Wait for standby video to reach readyState >= minReadyState
    const ready = await this.waitForVideoReady(standby, controller, source.episodeKey);
    if (!ready) {
      return false;
    }

    if (
      typeof source.startTime === "number" &&
      Number.isFinite(source.startTime) &&
      source.startTime >= 0
    ) {
      try {
        standby.currentTime = source.startTime;
      } catch {
        // Seeking before full metadata may fail on some engines; safe to ignore.
      }
    }

    // Pre-warm succeeded; clear controller reference without aborting so swap() never aborts a ready source.
    if (this.prewarmController === controller) {
      this.prewarmController = null;
    }
    this.transition("ready", "prewarm-ready");
    return true;
  }

  private waitForVideoReady(
    video: BingeVideoElement,
    controller: CompatAbortController,
    episodeKey: string
  ): Promise<boolean> {
    if (video.readyState >= this.minReadyState) {
      return Promise.resolve(true);
    }

    return new Promise<boolean>((resolve) => {
      let settled = false;

      const finish = (ok: boolean, error?: GaplessBingeError) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) {
          this.fail(error);
        }
        resolve(ok);
      };

      const onReady = () => {
        if (video.readyState >= this.minReadyState) {
          finish(true);
        }
      };

      const onError = () => {
        finish(false, {
          code: "MEDIA_ERROR",
          message: "Standby video emitted an error during prewarm",
          episodeKey,
        });
      };

      const onAbort = () => {
        finish(false);
      };

      const timer = setTimeout(() => {
        finish(false, {
          code: "PREWARM_TIMEOUT",
          message: `Standby video did not reach readyState ${this.minReadyState} within ${this.prewarmTimeoutMs}ms`,
          episodeKey,
        });
      }, this.prewarmTimeoutMs);

      const cleanup = () => {
        clearTimeout(timer);
        video.removeEventListener("canplay", onReady);
        video.removeEventListener("canplaythrough", onReady);
        video.removeEventListener("loadeddata", onReady);
        video.removeEventListener("error", onError);
        if (controller.signal) {
          controller.signal.removeEventListener("abort", onAbort);
        }
        if (this.cleanupPrewarmWait === cancelWait) {
          this.cleanupPrewarmWait = null;
        }
      };

      const cancelWait = () => {
        finish(false);
      };

      this.cleanupPrewarmWait = cancelWait;
      video.addEventListener("canplay", onReady);
      video.addEventListener("canplaythrough", onReady);
      video.addEventListener("loadeddata", onReady);
      video.addEventListener("error", onError);
      if (controller.signal) {
        if (controller.signal.aborted) {
          onAbort();
          return;
        }
        controller.signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  /**
   * Executes the 0ms (or smooth crossfade) swap from the active `<video>` slot
   * to the pre-warmed standby `<video>` slot, preserving playback rate, volume,
   * muted state, audio mastering, Fullscreen, and Picture-in-Picture.
   */
  async swap(options: SwapOptions = {}): Promise<GaplessSwapResult> {
    const startTs = this.now();
    const previousSlot = this.activeSlot;
    const nextSlot = oppositeSlot(previousSlot);
    const episodeKey = this.prewarmedSource ? this.prewarmedSource.episodeKey : "";

    if (this.disposed) {
      throw new Error("GaplessBingeController has been disposed");
    }

    if (this.state !== "ready" && !(options.allowForceSwap && this.prewarmedSource)) {
      const err: GaplessBingeError = {
        code: "INVALID_STATE",
        message: `Cannot swap from state "${this.state}"`,
        episodeKey: episodeKey || undefined,
      };
      this.fail(err);
      throw new Error(err.message);
    }

    this.clearPrewarmRuntime();
    this.transition("swapping", "swap-start");

    const active = this.slots[previousSlot];
    const standby = this.slots[nextSlot];
    const crossfadeMs = Math.max(
      0,
      Math.floor(options.crossfadeMs ?? this.defaultCrossfadeMs)
    );
    const audioCrossfadeMs = Math.max(
      0,
      Math.floor(options.audioCrossfadeMs ?? this.defaultAudioCrossfadeMs)
    );

    // 1. Capture active playback & environment state
    const wasPlaying = !active.paused || Boolean(active.ended);
    const shouldPlay = options.autoplay !== undefined ? options.autoplay : wasPlaying;
    const masteringSettings = this.getAudioMasteringSettings
      ? this.getAudioMasteringSettings()
      : undefined;

    const preserved: PreservedPlaybackState = {
      playbackRate: clampPlaybackRate(active.playbackRate),
      volume: clampVolume(active.volume),
      muted: Boolean(active.muted),
      wasPlaying,
      wasFullscreen: false,
      wasContainerFullscreen: false,
      wasPictureInPicture: isStandardPipActive(active) || isSafariPipActive(active),
      audioMastering: masteringSettings,
    };

    // 2. Apply playback state to standby BEFORE revealing it
    standby.playbackRate = preserved.playbackRate;
    const doAudioCrossfade = audioCrossfadeMs > 0 && !preserved.muted && preserved.volume > 0;
    try {
      standby.volume = doAudioCrossfade ? 0 : preserved.volume;
    } catch {
      /* ignore read-only volume on iOS */
    }
    standby.muted = preserved.muted;

    // 3. Transfer Web Audio mastering graph safely if callback provided
    let audioMasteringTransferred = false;
    if (this.onTransferAudioMastering) {
      try {
        const res = await this.onTransferAudioMastering({
          previousVideo: active,
          nextVideo: standby,
          settings: masteringSettings,
        });
        audioMasteringTransferred = res !== false;
      } catch {
        audioMasteringTransferred = false;
      }
    }

    // 4. Start playback on standby BEFORE hiding active (zero black flash)
    let playRejected = false;
    if (shouldPlay) {
      try {
        await standby.play();
      } catch {
        playRejected = true;
      }
    }

    // 5. Preserve Fullscreen & Picture-in-Picture safely
    const fsOutcome = await transferFullscreenState(active, standby, this.container);
    preserved.wasFullscreen = fsOutcome.wasFullscreen;
    preserved.wasContainerFullscreen = fsOutcome.wasContainerFullscreen;

    const pipPreserved = preserved.wasPictureInPicture
      ? await transferPictureInPicture(active, standby)
      : false;

    // 6. Visual atomic opacity swap + optional 25ms audio crossfade
    const rampDurationMs = Math.max(crossfadeMs, doAudioCrossfade ? audioCrossfadeMs : 0);
    if (crossfadeMs > 0 && standby.style && active.style) {
      const transition = `opacity ${crossfadeMs}ms linear`;
      standby.style.transition = transition;
      active.style.transition = transition;
      standby.style.zIndex = "3";
      standby.style.opacity = "1";
      standby.style.pointerEvents = "auto";
      active.style.opacity = "0";
      active.style.pointerEvents = "none";
    } else {
      applySlotStyles(standby, active, 0);
    }

    if (doAudioCrossfade) {
      const steps = 3;
      const stepDelay = Math.max(1, Math.round(audioCrossfadeMs / steps));
      for (let s = 1; s <= steps; s += 1) {
        await waitMs(stepDelay);
        const progress = s / steps;
        try {
          standby.volume = clampVolume(preserved.volume * progress);
          active.volume = clampVolume(preserved.volume * (1 - progress));
        } catch {
          /* ignore read-only volume */
        }
      }
      try {
        standby.volume = preserved.volume;
      } catch {
        /* ignore */
      }
    } else if (rampDurationMs > 0) {
      await waitMs(rampDurationMs);
    }

    if (crossfadeMs > 0 && standby.style && active.style) {
      applySlotStyles(standby, active, 0);
    }

    // 7. Pause & detach the outgoing active video (now the new standby)
    try {
      active.pause();
    } catch {
      /* ignore */
    }
    if (this.detachSource) {
      try {
        await this.detachSource(active);
      } catch {
        // Non-fatal cleanup error.
      }
    } else {
      safeResetStandbyVideo(active);
    }

    // 8. Flip active slot and finalize state
    this.activeSlot = nextSlot;
    this.prewarmedSource = null;

    const result: GaplessSwapResult = {
      swapped: true,
      previousSlot,
      activeSlot: nextSlot,
      episodeKey,
      swapDurationMs: Math.max(0, this.now() - startTs),
      preserved,
      fullscreenPreserved: fsOutcome.preserved,
      pipPreserved,
      audioMasteringTransferred,
      playRejected,
    };

    this.transition("swapped", "swap-complete", { swapResult: result });
    return result;
  }

  /** Cancels any pending pre-warm and resets the standby video without touching active playback. */
  async cancelPrewarm(): Promise<void> {
    this.clearPrewarmRuntime();
    const standby = this.getStandbyVideo();
    if (this.detachSource) {
      try {
        await this.detachSource(standby);
      } catch {
        /* ignore */
      }
    } else {
      safeResetStandbyVideo(standby);
    }
    this.prewarmedSource = null;
    if (this.state === "prewarming" || this.state === "ready") {
      this.transition("idle", "reset");
    }
  }

  /** Resets the controller to `idle`, clearing errors and cancelling any standby pre-warm. */
  async reset(): Promise<void> {
    this.clearPrewarmRuntime();
    this.lastError = null;
    this.prewarmedSource = null;
    const standby = this.getStandbyVideo();
    if (this.detachSource) {
      try {
        await this.detachSource(standby);
      } catch {
        /* ignore */
      }
    } else {
      safeResetStandbyVideo(standby);
    }
    applySlotStyles(this.getActiveVideo(), standby, 0);
    this.transition("idle", "reset");
  }

  /** Disposes timers, listeners, and subscriptions, and cleanly resets the standby slot. */
  dispose(): void {
    this.disposed = true;
    this.clearPrewarmRuntime();
    this.prewarmedSource = null;
    const active = this.getActiveVideo();
    const standby = this.getStandbyVideo();
    try {
      standby.pause();
    } catch {
      /* ignore */
    }
    if (this.detachSource) {
      try {
        void Promise.resolve(this.detachSource(standby)).catch(() => undefined);
      } catch {
        /* ignore */
      }
    } else {
      safeResetStandbyVideo(standby);
    }
    applySlotStyles(active, standby, 0);
    this.listeners.clear();
  }
}

export interface PrefetchedEpisodeRecord {
  episodeKey: string;
  url: string;
}

/**
 * Resolves the next-episode pre-warm spec only when auto-next is enabled,
 * canon filler-skip routing is not active, a next episode exists, and the
 * prefetched URL is explicitly bound to that exact next episode key.
 */
export function resolveGaplessNextEpisodeSpec(params: {
  catalogId: string;
  nextEp: number | null;
  lang: string;
  autoNext: boolean;
  skipFiller: boolean;
  prefetched: PrefetchedEpisodeRecord | null;
}): { episodeKey: string; url: string } | null {
  if (!params.autoNext || params.skipFiller || params.nextEp === null || !params.prefetched) {
    return null;
  }
  const expectedKey = `${params.catalogId}:${params.nextEp}:${params.lang}`;
  if (params.prefetched.episodeKey !== expectedKey || !params.prefetched.url) {
    return null;
  }
  return { episodeKey: expectedKey, url: params.prefetched.url };
}

export function createGaplessBingeController(
  options: GaplessBingeOptions
): GaplessBingeController {
  return new GaplessBingeController(options);
}
