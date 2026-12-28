// ─────────────────────────────────────────────────────────────
//  Shared browser compatibility helpers for the declared
//  Chrome 64+ (Android 7/8 WebView) and Safari 13+ support floor.
//
//  Keep this module dependency-free and tiny (< 2 KB minified).
// ─────────────────────────────────────────────────────────────

export interface CompatAbortController {
  readonly signal: AbortSignal | undefined;
  abort: (reason?: unknown) => void;
}

type MediaQueryListener = (event: MediaQueryListEvent) => void;

interface LegacyMediaQueryList {
  addEventListener?: (type: "change", listener: MediaQueryListener) => void;
  removeEventListener?: (type: "change", listener: MediaQueryListener) => void;
  addListener?: (listener: MediaQueryListener) => void;
  removeListener?: (listener: MediaQueryListener) => void;
}

interface PointerCaptureTarget {
  setPointerCapture?: (pointerId: number) => void;
  releasePointerCapture?: (pointerId: number) => void;
  hasPointerCapture?: (pointerId: number) => boolean;
}

/**
 * Subscribes to a MediaQueryList "change" event with Safari 13 `addListener`
 * / `removeListener` fallback. Returns an unsubscribe function.
 */
export function subscribeMediaQuery(
  mq: MediaQueryList | LegacyMediaQueryList | null | undefined,
  listener: MediaQueryListener
): () => void {
  if (!mq) return () => {};
  const list = mq as LegacyMediaQueryList;
  if (typeof list.addEventListener === "function") {
    list.addEventListener("change", listener);
    return () => {
      if (typeof list.removeEventListener === "function") {
        list.removeEventListener("change", listener);
      }
    };
  }
  if (typeof list.addListener === "function") {
    list.addListener(listener);
    return () => {
      if (typeof list.removeListener === "function") {
        list.removeListener(listener);
      }
    };
  }
  return () => {};
}

/**
 * Creates a native `AbortController` when available (preserving exact
 * cancellation semantics), or a safe no-op shim on Chrome 64–65 WebViews.
 */
export function createAbortController(): CompatAbortController {
  if (typeof AbortController !== "undefined") {
    return new AbortController();
  }
  return {
    signal: undefined,
    abort() {},
  };
}

export interface TimeoutAbortHandle {
  readonly signal: AbortSignal | undefined;
  abort: (reason?: unknown) => void;
  cleanup: () => void;
}

/**
 * Composes an internal timeout with an optional parent `AbortSignal` without
 * relying on `AbortSignal.any` or `AbortSignal.timeout` (Chrome 64+ safe).
 */
export function createTimeoutAbortController(
  timeoutMs: number,
  parentSignal?: AbortSignal | null
): TimeoutAbortHandle {
  const controller = createAbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let cleaned = false;

  const onParentAbort = () => {
    controller.abort(parentSignal?.reason);
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  if (timeoutMs > 0 && Number.isFinite(timeoutMs) && !parentSignal?.aborted) {
    timer = globalThis.setTimeout(() => {
      timer = null;
      controller.abort();
    }, timeoutMs);
  }

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (timer !== null) {
      globalThis.clearTimeout(timer);
      timer = null;
    }
    if (parentSignal) {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  };

  return {
    signal: controller.signal,
    abort: (reason?: unknown) => {
      cleanup();
      controller.abort(reason);
    },
    cleanup,
  };
}

/**
 * Returns the standard or `webkitAudioContext` constructor, or `null` when
 * Web Audio is unavailable.
 */
export function getAudioContextConstructor(): typeof AudioContext | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return win.AudioContext ?? win.webkitAudioContext ?? null;
}

/**
 * Safely calls `setPointerCapture` when supported, catching errors from
 * synthetic events or older WebViews without active OS pointer capture.
 */
export function safeSetPointerCapture(
  target: PointerCaptureTarget | null | undefined,
  pointerId: number
): boolean {
  if (!target || typeof target.setPointerCapture !== "function") return false;
  try {
    target.setPointerCapture(pointerId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Safely checks `hasPointerCapture` when supported.
 */
export function safeHasPointerCapture(
  target: PointerCaptureTarget | null | undefined,
  pointerId: number
): boolean {
  if (!target || typeof target.hasPointerCapture !== "function") return false;
  try {
    return target.hasPointerCapture(pointerId);
  } catch {
    return false;
  }
}

/**
 * Safely releases pointer capture when supported, ignoring errors if capture
 * was never acquired or was already released by the browser.
 */
export function safeReleasePointerCapture(
  target: PointerCaptureTarget | null | undefined,
  pointerId: number
): void {
  if (!target || typeof target.releasePointerCapture !== "function") return;
  try {
    if (
      typeof target.hasPointerCapture !== "function" ||
      target.hasPointerCapture(pointerId)
    ) {
      target.releasePointerCapture(pointerId);
    }
  } catch {
    // Ignore if capture was already released or unsupported for this pointer.
  }
}
