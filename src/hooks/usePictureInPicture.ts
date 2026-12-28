// ─────────────────────────────────────────────────────────────
//  Unified Cross-Platform Video Picture-in-Picture & Native Caption Track
//
//  Supports:
//  - Standard PiP API (`document.pictureInPictureEnabled` / `requestPictureInPicture`)
//  - iOS Safari PiP (`webkitSupportsPresentationMode` / `webkitSetPresentationMode`)
//  - Safe disablement in Capacitor Android WebView and older engines
//  - Blob-backed native `<track kind="subtitles" default>` synced ONLY while in PiP
// ─────────────────────────────────────────────────────────────

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { isCapacitorAndroid, type RuntimeWindowLike } from "@/lib/pwa";
import { serializeCuesToVtt, type VttCue } from "@/lib/subtitles";

export type PictureInPictureMode = "standard" | "webkit" | "none";

export interface PipVideoLike {
  disablePictureInPicture?: boolean;
  requestPictureInPicture?: () => Promise<unknown> | unknown;
  webkitSupportsPresentationMode?: (mode: string) => boolean;
  webkitSetPresentationMode?: (mode: string) => void;
  webkitPresentationMode?: string;
}

export interface PipDocumentLike {
  pictureInPictureEnabled?: boolean;
  pictureInPictureElement?: unknown;
  exitPictureInPicture?: () => Promise<unknown> | unknown;
}

export interface PipTrackElementLike {
  kind: string;
  label: string;
  default: boolean;
  src: string;
  track?: { mode: TextTrackMode } | null;
  setAttribute?: (name: string, value: string) => void;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
  remove?: () => void;
}

export interface PipTrackHostLike {
  appendChild: (node: PipTrackElementLike) => unknown;
  removeChild?: (node: PipTrackElementLike) => unknown;
}

export interface PipTrackMountEnv {
  createTrackElement?: () => PipTrackElementLike;
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
}

export interface UsePictureInPictureOptions {
  videoRef: RefObject<HTMLVideoElement | null>;
  activeTrackUrl: string;
  cues: readonly VttCue[];
  subtitleOffset: number;
  subtitleLabel?: string;
}

export interface UsePictureInPictureResult {
  pipSupported: boolean;
  pipMode: PictureInPictureMode;
  isPip: boolean;
  togglePip: () => void;
}

/**
 * Detect Video Picture-in-Picture support across standard browsers, iOS Safari,
 * and Capacitor Android WebView / legacy runtimes.
 */
export function detectPictureInPictureMode(
  video: PipVideoLike | null | undefined,
  doc: PipDocumentLike | null | undefined,
  win: RuntimeWindowLike | null | undefined
): PictureInPictureMode {
  if (isCapacitorAndroid(win)) {
    return "none";
  }

  if (doc && Boolean(doc.pictureInPictureEnabled)) {
    if (!video) {
      return "standard";
    }
    if (!video.disablePictureInPicture && typeof video.requestPictureInPicture === "function") {
      return "standard";
    }
  }

  if (
    video &&
    typeof video.webkitSupportsPresentationMode === "function" &&
    typeof video.webkitSetPresentationMode === "function"
  ) {
    try {
      if (video.webkitSupportsPresentationMode("picture-in-picture")) {
        return "webkit";
      }
    } catch {
      return "none";
    }
  }

  return "none";
}

export function isVideoInPictureInPicture(
  video: PipVideoLike | null | undefined,
  doc: PipDocumentLike | null | undefined
): boolean {
  if (!video) return false;
  if (doc && doc.pictureInPictureElement === video) return true;
  if (video.webkitPresentationMode === "picture-in-picture") return true;
  return false;
}

/**
 * Synchronously trigger PiP enter/exit before any `await` so Safari and Chrome
 * user-activation checks succeed.
 */
export function toggleVideoPictureInPicture(
  video: PipVideoLike | null | undefined,
  mode: PictureInPictureMode,
  doc: PipDocumentLike | null | undefined
): boolean {
  if (!video || mode === "none") return false;

  if (mode === "standard") {
    try {
      if (doc && doc.pictureInPictureElement === video) {
        if (typeof doc.exitPictureInPicture === "function") {
          void Promise.resolve(doc.exitPictureInPicture()).catch(() => undefined);
          return true;
        }
        return false;
      }
      if (typeof video.requestPictureInPicture === "function") {
        void Promise.resolve(video.requestPictureInPicture()).catch(() => undefined);
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  if (mode === "webkit" && typeof video.webkitSetPresentationMode === "function") {
    try {
      const nextMode =
        video.webkitPresentationMode === "picture-in-picture" ? "inline" : "picture-in-picture";
      video.webkitSetPresentationMode(nextMode);
      return true;
    } catch {
      return false;
    }
  }

  return false;
}

/**
 * Attach a Blob-backed native `<track kind="subtitles" default>` to `video`
 * for Video PiP captions and return a cleanup function that disables the track,
 * removes the DOM node, and revokes the Blob URL.
 */
export function mountPipSubtitleTrack(
  video: PipTrackHostLike,
  cues: readonly VttCue[],
  offsetSeconds: number,
  label = "Subtitles",
  env?: PipTrackMountEnv
): (() => void) | null {
  if (!cues.length) return null;

  const createObjectURL =
    env?.createObjectURL ??
    (typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
      ? (blob: Blob) => URL.createObjectURL(blob)
      : null);
  const revokeObjectURL =
    env?.revokeObjectURL ??
    (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function"
      ? (url: string) => URL.revokeObjectURL(url)
      : null);
  const createTrackElement =
    env?.createTrackElement ??
    (typeof document !== "undefined"
      ? () => document.createElement("track") as unknown as PipTrackElementLike
      : null);

  if (!createObjectURL || !createTrackElement || typeof Blob === "undefined") {
    return null;
  }

  const vtt = serializeCuesToVtt(cues, offsetSeconds);
  const blob = new Blob([vtt], { type: "text/vtt;charset=utf-8" });
  const blobUrl = createObjectURL(blob);

  const trackEl = createTrackElement();
  trackEl.kind = "subtitles";
  trackEl.label = label || "Subtitles";
  trackEl.default = true;
  trackEl.src = blobUrl;
  trackEl.setAttribute?.("data-zenkai-pip-track", "true");

  let active = true;
  const ensureShowing = () => {
    if (!active) return;
    if (trackEl.track) {
      trackEl.track.mode = "showing";
    }
  };

  trackEl.addEventListener?.("load", ensureShowing);
  video.appendChild(trackEl);
  ensureShowing();

  return () => {
    if (!active) return;
    active = false;
    trackEl.removeEventListener?.("load", ensureShowing);
    if (trackEl.track) {
      trackEl.track.mode = "disabled";
    }
    if (typeof trackEl.remove === "function") {
      trackEl.remove();
    } else if (typeof video.removeChild === "function") {
      try {
        video.removeChild(trackEl);
      } catch {
        // Node already detached
      }
    }
    revokeObjectURL?.(blobUrl);
  };
}

export function usePictureInPicture({
  videoRef,
  activeTrackUrl,
  cues,
  subtitleOffset,
  subtitleLabel,
}: UsePictureInPictureOptions): UsePictureInPictureResult {
  const [pipMode, setPipMode] = useState<PictureInPictureMode>(() => {
    const doc = typeof document !== "undefined" ? (document as unknown as PipDocumentLike) : null;
    const win = typeof window !== "undefined" ? (window as unknown as RuntimeWindowLike) : null;
    return detectPictureInPictureMode(null, doc, win);
  });
  const [isPip, setIsPip] = useState(false);
  const pipModeRef = useRef<PictureInPictureMode>(pipMode);
  pipModeRef.current = pipMode;

  useEffect(() => {
    const video = videoRef.current as (HTMLVideoElement & PipVideoLike) | null;
    const doc = typeof document !== "undefined" ? (document as unknown as PipDocumentLike) : null;
    const win = typeof window !== "undefined" ? (window as unknown as RuntimeWindowLike) : null;

    const refreshMode = () => {
      const detected = detectPictureInPictureMode(video, doc, win);
      setPipMode(detected);
      pipModeRef.current = detected;
    };

    refreshMode();
    setIsPip(isVideoInPictureInPicture(video, doc));

    if (!video) return;

    const onEnterPip = () => setIsPip(true);
    const onLeavePip = () => setIsPip(false);
    const onWebkitModeChange = () => {
      setIsPip(video.webkitPresentationMode === "picture-in-picture");
    };

    video.addEventListener("enterpictureinpicture", onEnterPip);
    video.addEventListener("leavepictureinpicture", onLeavePip);
    video.addEventListener("webkitpresentationmodechanged", onWebkitModeChange);
    video.addEventListener("loadedmetadata", refreshMode);

    return () => {
      video.removeEventListener("enterpictureinpicture", onEnterPip);
      video.removeEventListener("leavepictureinpicture", onLeavePip);
      video.removeEventListener("webkitpresentationmodechanged", onWebkitModeChange);
      video.removeEventListener("loadedmetadata", refreshMode);
    };
  }, [videoRef]);

  const togglePip = useCallback(() => {
    const video = videoRef.current as (HTMLVideoElement & PipVideoLike) | null;
    const doc = typeof document !== "undefined" ? (document as unknown as PipDocumentLike) : null;
    const win = typeof window !== "undefined" ? (window as unknown as RuntimeWindowLike) : null;
    const mode = detectPictureInPictureMode(video, doc, win);
    if (mode !== pipModeRef.current) {
      setPipMode(mode);
      pipModeRef.current = mode;
    }
    toggleVideoPictureInPicture(video, mode, doc);
  }, [videoRef]);

  // Attach native <track kind="subtitles" default> ONLY while PiP is active with non-empty cues
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !isPip || activeTrackUrl === "off" || cues.length === 0) {
      return;
    }
    const cleanup = mountPipSubtitleTrack(
      video as unknown as PipTrackHostLike,
      cues,
      subtitleOffset,
      subtitleLabel || "Subtitles"
    );
    return () => {
      cleanup?.();
    };
  }, [videoRef, isPip, activeTrackUrl, cues, subtitleOffset, subtitleLabel]);

  return {
    pipSupported: pipMode !== "none",
    pipMode,
    isPip,
    togglePip,
  };
}
