// ─────────────────────────────────────────────────────────────
//  Phase 5 — LivingRoom Engine (Strictly Lazy-Loaded)
//
//  1. Document Picture-in-Picture (Document PiP) with live ASS /
//     subtitle overlay + 1-tap Skip OP/ED HUD, falling back to
//     standard `video.requestPictureInPicture()`.
//  2. AirPlay MMS -> Native HLS Hot-Swap preserving timestamp,
//     playbackRate, and playing state.
//  3. Real Bandwidth-Saving Audio-Only Mode selecting audio-only
//     or lowest-bitrate HLS renditions + Android foreground media
//     playback service bridge.
// ─────────────────────────────────────────────────────────────

export interface DocumentPipApi {
  requestWindow: (options?: { width?: number; height?: number }) => Promise<Window>;
  window?: Window | null;
}

interface LivingRoomWindow extends Window {
  documentPictureInPicture?: DocumentPipApi;
  ZenkaiPipBridge?: {
    setAudioOnlyForegroundService?: (active: boolean, title: string) => void;
  };
}

export interface DocumentPipHandle {
  readonly mode: "document-pip" | "video-pip";
  readonly pipWindow: Window | null;
  updateSkipHud: (label: string | null) => void;
  close: () => void;
}

export interface OpenDocumentPipOptions {
  video: HTMLVideoElement;
  stageContainer?: HTMLElement | null;
  width?: number;
  height?: number;
  skipLabel?: string | null;
  onSkip?: () => void;
  onClose?: () => void;
}

export function isDocumentPipSupported(winOverride?: Window): boolean {
  const win = (winOverride ?? (typeof window !== "undefined" ? window : undefined)) as
    | LivingRoomWindow
    | undefined;
  return Boolean(
    win?.documentPictureInPicture &&
      typeof win.documentPictureInPicture.requestWindow === "function"
  );
}

/**
 * Opens a Document PiP window carrying the active video + live ASS/subtitle
 * stage container and a 1-tap Skip OP/ED HUD pill. Cleanly restores the moved
 * DOM node back into its original parent on `pagehide` or `close()`.
 * Falls back to standard `video.requestPictureInPicture()` when Document PiP
 * is unavailable.
 */
export async function openLivingRoomPip(
  options: OpenDocumentPipOptions
): Promise<DocumentPipHandle | null> {
  const { video, stageContainer, onSkip, onClose } = options;
  const win = (typeof window !== "undefined" ? window : undefined) as LivingRoomWindow | undefined;

  if (isDocumentPipSupported(win) && stageContainer && stageContainer.parentNode) {
    try {
      const pipWin = await win!.documentPictureInPicture!.requestWindow({
        width: Math.max(320, Math.min(800, options.width ?? 480)),
        height: Math.max(180, Math.min(480, options.height ?? 270)),
      });

      const originalParent = stageContainer.parentNode;
      const originalNextSibling = stageContainer.nextSibling;

      const doc = pipWin.document;
      doc.body.style.margin = "0";
      doc.body.style.background = "#000";
      doc.body.style.overflow = "hidden";
      doc.body.style.position = "relative";
      doc.body.style.width = "100vw";
      doc.body.style.height = "100vh";

      // Copy stylesheet links so subtitles and Glass HUD pills keep their styling
      if (typeof document !== "undefined") {
        const sheets = document.querySelectorAll('link[rel="stylesheet"], style');
        for (let i = 0; i < sheets.length; i += 1) {
          try {
            doc.head.appendChild(sheets[i].cloneNode(true));
          } catch {
            /* ignore cross-origin style clone errors */
          }
        }
      }

      doc.body.appendChild(stageContainer);

      const skipBtn = doc.createElement("button");
      skipBtn.type = "button";
      skipBtn.setAttribute("data-testid", "doc-pip-skip-hud");
      skipBtn.style.position = "fixed";
      skipBtn.style.right = "12px";
      skipBtn.style.bottom = "12px";
      skipBtn.style.zIndex = "9999";
      skipBtn.style.padding = "6px 12px";
      skipBtn.style.borderRadius = "9999px";
      skipBtn.style.border = "1px solid rgba(255,255,255,0.28)";
      skipBtn.style.background = "rgba(15, 23, 42, 0.78)";
      skipBtn.style.color = "#fff";
      skipBtn.style.fontSize = "12px";
      skipBtn.style.fontWeight = "600";
      skipBtn.style.cursor = "pointer";
      skipBtn.style.display = options.skipLabel ? "inline-flex" : "none";
      skipBtn.textContent = options.skipLabel || "Skip";
      skipBtn.addEventListener("click", () => {
        onSkip?.();
      });
      doc.body.appendChild(skipBtn);

      let restored = false;
      const restore = () => {
        if (restored) return;
        restored = true;
        try {
          if (originalParent) {
            if (originalNextSibling && originalNextSibling.parentNode === originalParent) {
              originalParent.insertBefore(stageContainer, originalNextSibling);
            } else {
              originalParent.appendChild(stageContainer);
            }
          }
        } catch {
          /* ignore restore errors */
        }
        onClose?.();
      };

      pipWin.addEventListener("pagehide", restore, { once: true });

      return {
        mode: "document-pip",
        pipWindow: pipWin,
        updateSkipHud(label: string | null) {
          if (label) {
            skipBtn.textContent = label;
            skipBtn.style.display = "inline-flex";
          } else {
            skipBtn.style.display = "none";
          }
        },
        close() {
          restore();
          try {
            pipWin.close();
          } catch {
            /* ignore close errors */
          }
        },
      };
    } catch {
      // Fall through to standard video PiP
    }
  }

  // Standard HTMLVideoElement PiP fallback
  if (typeof video.requestPictureInPicture === "function") {
    try {
      await video.requestPictureInPicture();
      return {
        mode: "video-pip",
        pipWindow: null,
        updateSkipHud() {
          /* standard video PiP has no custom DOM HUD */
        },
        close() {
          if (typeof document !== "undefined" && document.pictureInPictureElement === video) {
            void document.exitPictureInPicture().catch(() => undefined);
          }
          onClose?.();
        },
      };
    } catch {
      return null;
    }
  }

  return null;
}

// ── AirPlay MMS -> Native HLS Hot-Swap ───────────────────────

export interface HlsInstanceLike {
  levels?: Array<{
    bitrate?: number;
    height?: number;
    width?: number;
    audioCodec?: string;
    videoCodec?: string;
  }>;
  currentLevel: number;
  autoLevelCapping: number;
  detachMedia?: () => void;
  destroy?: () => void;
}

export interface AirPlaySwapState {
  swapped: boolean;
  previousTime: number;
  wasPlaying: boolean;
  playbackRate: number;
  nativeHlsUrl: string;
}

/**
 * When casting to AirPlay from a ManagedMediaSource (`hls.js`) session on
 * Safari/iOS, `hls.js` MediaSource buffers cannot stream over AirPlay (black
 * screen). This helper detaches `hls.js` and hot-swaps `<video src>` to the
 * native HLS `.m3u8` URL while preserving exact timestamp, rate, and play state.
 */
export function prepareAirPlayNativeHlsSwap(params: {
  video: HTMLVideoElement;
  hls: HlsInstanceLike | null;
  nativeHlsUrl: string;
}): AirPlaySwapState {
  const { video, hls, nativeHlsUrl } = params;
  const previousTime = Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0;
  const wasPlaying = !video.paused && !video.ended;
  const playbackRate =
    Number.isFinite(video.playbackRate) && video.playbackRate > 0 ? video.playbackRate : 1;

  if (!nativeHlsUrl || (!nativeHlsUrl.startsWith("https://") && !nativeHlsUrl.startsWith("http://"))) {
    return { swapped: false, previousTime, wasPlaying, playbackRate, nativeHlsUrl };
  }

  if (hls) {
    try {
      hls.detachMedia?.();
      hls.destroy?.();
    } catch {
      /* ignore teardown errors */
    }
  }

  video.src = nativeHlsUrl;
  const restorePosition = () => {
    try {
      if (previousTime > 0) {
        video.currentTime = previousTime;
      }
      video.playbackRate = playbackRate;
      if (wasPlaying) {
        void Promise.resolve(video.play()).catch(() => undefined);
      }
    } catch {
      /* ignore seek/play errors */
    }
  };

  if (video.readyState >= 1) {
    restorePosition();
  } else if (typeof video.addEventListener === "function") {
    video.addEventListener("loadedmetadata", restorePosition, { once: true });
  }

  return {
    swapped: true,
    previousTime,
    wasPlaying,
    playbackRate,
    nativeHlsUrl,
  };
}

// ── Real Bandwidth-Saving Audio-Only Mode ────────────────────

export interface AudioOnlyTrackSelection {
  levelIndex: number;
  isTrueAudioOnly: boolean;
  savedBandwidth: boolean;
  bitrate: number;
}

/**
 * Picks the best bandwidth-saving HLS level for Audio-Only mode:
 *  1. True audio-only rendition (`height === 0` or missing videoCodec) if present.
 *  2. Otherwise, the lowest-bitrate video rendition so playback genuinely saves
 *     bandwidth instead of downloading 1080p video behind a hidden `<video>`.
 */
export function selectAudioOnlyHlsLevel(
  levels: ReadonlyArray<{
    bitrate?: number;
    height?: number;
    width?: number;
    audioCodec?: string;
    videoCodec?: string;
  }>
): AudioOnlyTrackSelection {
  if (!levels || levels.length === 0) {
    return { levelIndex: -1, isTrueAudioOnly: false, savedBandwidth: false, bitrate: 0 };
  }

  let bestAudioOnlyIdx = -1;
  let bestAudioOnlyBitrate = Infinity;
  let lowestIdx = 0;
  let lowestBitrate = Infinity;

  for (let i = 0; i < levels.length; i += 1) {
    const lvl = levels[i];
    const br = typeof lvl.bitrate === "number" && Number.isFinite(lvl.bitrate) && lvl.bitrate > 0
      ? lvl.bitrate
      : (lvl.height ?? 1080) * 1000;
    const isAudioOnly =
      (lvl.height === 0 && (!lvl.width || lvl.width === 0)) ||
      (Boolean(lvl.audioCodec) && !lvl.videoCodec && !lvl.height);

    if (isAudioOnly && br < bestAudioOnlyBitrate) {
      bestAudioOnlyBitrate = br;
      bestAudioOnlyIdx = i;
    }
    if (br < lowestBitrate) {
      lowestBitrate = br;
      lowestIdx = i;
    }
  }

  if (bestAudioOnlyIdx >= 0) {
    return {
      levelIndex: bestAudioOnlyIdx,
      isTrueAudioOnly: true,
      savedBandwidth: true,
      bitrate: bestAudioOnlyBitrate,
    };
  }

  return {
    levelIndex: lowestIdx,
    isTrueAudioOnly: false,
    savedBandwidth: levels.length > 1,
    bitrate: lowestBitrate,
  };
}

/**
 * Applies or restores Audio-Only track selection on an active `hls.js` instance.
 */
export function applyAudioOnlyTrackSelection(
  hls: HlsInstanceLike | null | undefined,
  enabled: boolean,
  previousAutoCap = -1
): AudioOnlyTrackSelection {
  if (!hls || !Array.isArray(hls.levels) || hls.levels.length === 0) {
    return { levelIndex: -1, isTrueAudioOnly: false, savedBandwidth: false, bitrate: 0 };
  }
  if (!enabled) {
    hls.autoLevelCapping = previousAutoCap;
    hls.currentLevel = -1; // return to ABR auto
    return { levelIndex: -1, isTrueAudioOnly: false, savedBandwidth: false, bitrate: 0 };
  }
  const choice = selectAudioOnlyHlsLevel(hls.levels);
  if (choice.levelIndex >= 0) {
    hls.autoLevelCapping = choice.levelIndex;
    hls.currentLevel = choice.levelIndex;
  }
  return choice;
}

/**
 * Notifies Android's `ZenkaiAudioPlaybackService` (`FOREGROUND_SERVICE_MEDIA_PLAYBACK`)
 * so Audio-Only playback continues smoothly when the screen turns off.
 */
export function syncAndroidAudioForegroundService(
  active: boolean,
  title: string,
  winOverride?: Window
): boolean {
  const win = (winOverride ?? (typeof window !== "undefined" ? window : undefined)) as
    | (LivingRoomWindow & {
        ZenkaiNativeBridge?: { postMessage?: (msg: string) => void };
      })
    | undefined;
  const safeTitle = (title || "Zenkai Audio").slice(0, 100);
  if (typeof win?.ZenkaiNativeBridge?.postMessage === "function") {
    try {
      win.ZenkaiNativeBridge.postMessage(
        JSON.stringify({
          type: "setAudioOnlyForegroundService",
          active: Boolean(active),
          title: safeTitle,
        })
      );
      return true;
    } catch {
      return false;
    }
  }
  const bridge = win?.ZenkaiPipBridge;
  if (!bridge || typeof bridge.setAudioOnlyForegroundService !== "function") {
    return false;
  }
  try {
    bridge.setAudioOnlyForegroundService(Boolean(active), safeTitle);
    return true;
  } catch {
    return false;
  }
}
