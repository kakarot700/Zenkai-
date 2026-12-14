// ─────────────────────────────────────────────────────────────
//  Getting the picture to fill the phone — on the phones that allow it.
//
//  Fullscreen on the web is three APIs wearing one hat:
//
//  · Chrome/Android has the Fullscreen API *and* an orientation lock,
//    so a tap really does turn the episode sideways;
//  · iOS Safari has neither for a <div> — the video element can go
//    full screen, but the player here lives in a cross-origin frame
//    the page cannot touch, so `requestFullscreen` does not exist;
//  · in-app browsers (Instagram, Facebook, some ad blockers) ship it
//    off or refuse the request.
//
//  A control that only asks the first API does nothing on the other
//  two — which looks exactly like a broken button. So: try fullscreen,
//  ask for landscape, and report honestly whether anything happened so
//  the caller can rotate the screen itself when it has to.
// ─────────────────────────────────────────────────────────────

type MaybePromise = Promise<unknown> | unknown;

interface FullscreenCapable {
  requestFullscreen?: () => MaybePromise;
  webkitRequestFullscreen?: () => MaybePromise;
}

interface FullscreenDocument {
  fullscreenElement?: Element | null;
  webkitFullscreenElement?: Element | null;
  webkitCurrentFullScreenElement?: Element | null;
  exitFullscreen?: () => MaybePromise;
  webkitExitFullscreen?: () => MaybePromise;
}

interface OrientationCapable {
  lock?: (orientation: "landscape") => Promise<void>;
  unlock?: () => void;
}

const documentLike = (): FullscreenDocument | null =>
  typeof document === "undefined" ? null : (document as unknown as FullscreenDocument);

const orientationLike = (): OrientationCapable | null => {
  if (typeof window === "undefined") return null;
  const candidate = (window.screen as unknown as { orientation?: unknown } | undefined)?.orientation;
  return candidate && typeof candidate === "object" ? (candidate as OrientationCapable) : null;
};

/** Whichever element is full screen right now, prefixes included. */
export function fullscreenElement(): Element | null {
  const doc = documentLike();
  if (!doc) return null;
  return (
    doc.fullscreenElement ?? doc.webkitFullscreenElement ?? doc.webkitCurrentFullScreenElement ?? null
  );
}

/** True when this browser can make that element full screen at all. */
export function canGoFullscreen(el?: FullscreenCapable | null): boolean {
  const target = (el ?? (typeof document === "undefined" ? null : document.documentElement)) as
    | FullscreenCapable
    | null;
  if (!target) return false;
  return (
    typeof target.requestFullscreen === "function" ||
    typeof target.webkitRequestFullscreen === "function"
  );
}

/**
 * Asks for full screen and says whether it worked. A refusal (iOS, an
 * embedded frame without `allowfullscreen`, a browser that turned it off) is
 * an answer, not an error: the caller rotates the screen instead.
 */
export async function requestFullscreen(el: FullscreenCapable | null): Promise<boolean> {
  if (!el) return false;
  try {
    if (typeof el.requestFullscreen === "function") {
      await el.requestFullscreen();
      return true;
    }
    if (typeof el.webkitRequestFullscreen === "function") {
      await el.webkitRequestFullscreen();
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export async function exitFullscreen(): Promise<void> {
  const doc = documentLike();
  if (!doc) return;
  try {
    if (typeof doc.exitFullscreen === "function") await doc.exitFullscreen();
    else if (typeof doc.webkitExitFullscreen === "function") await doc.webkitExitFullscreen();
  } catch {
    // Already out, or refused: either way there is nothing to do.
  }
}

/**
 * Turns the phone sideways. Android Chrome allows this only once something is
 * full screen; desktop and iOS reject it. A refusal is not a failure — it just
 * means the picture stays as it is.
 */
export async function lockLandscape(): Promise<boolean> {
  const orientation = orientationLike();
  if (!orientation || typeof orientation.lock !== "function") return false;
  try {
    await orientation.lock("landscape");
    return true;
  } catch {
    return false;
  }
}

/** Gives the phone back to its owner, whichever way up they want it. */
export function unlockOrientation(): void {
  const orientation = orientationLike();
  try {
    orientation?.unlock?.();
  } catch {
    // Nothing to unlock, or the browser says no: harmless.
  }
}

/** Small screens with a finger are the ones that want landscape. */
export function prefersLandscape(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.matchMedia("(pointer: coarse)").matches;
  } catch {
    return false;
  }
}
