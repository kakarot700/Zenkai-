// ─────────────────────────────────────────────────────────────
//  Origin-pinned Android Native Bridge (WebMessageListener)
//
//  Wraps `window.ZenkaiNativeBridge.postMessage(...)` registered via
//  `WebViewCompat.addWebMessageListener` in MainActivity (pinned to the
//  Capacitor app origin), with a graceful fallback to legacy
//  `window.ZenkaiPipBridge` for unit tests and older WebViews.
// ─────────────────────────────────────────────────────────────

export interface NativeWebMessageBridge {
  postMessage?: (message: string) => void;
  onmessage?: ((event: { data?: string }) => void) | null;
}

export interface LegacyZenkaiPipBridge {
  updateState?: (playing: boolean, hasSkipIntro: boolean) => void;
  notifyFirstPaint?: () => void;
  setVideoPlaybackActive?: (active: boolean) => void;
  getLocalProxyConfig?: () => string;
  setAudioOnlyForegroundService?: (active: boolean, title: string) => void;
}

export interface AndroidNativeBridgeWindow {
  ZenkaiNativeBridge?: NativeWebMessageBridge;
  ZenkaiPipBridge?: LegacyZenkaiPipBridge;
  __ZENKAI_LOCAL_PROXY__?: { baseUrl?: string; token?: string };
  __ZENKAI_RECOVERY_TIMESTAMP_SEC__?: number;
  __ZENKAI_RENDER_RECOVERY__?: { timestampSec?: number };
}

let listenerAttached = false;

function getBridgeWindow(
  winOverride?: AndroidNativeBridgeWindow | null
): AndroidNativeBridgeWindow | null {
  if (winOverride !== undefined) return winOverride;
  if (typeof window === "undefined") return null;
  return window as unknown as AndroidNativeBridgeWindow;
}

function attachReplyListener(win: AndroidNativeBridgeWindow): void {
  if (listenerAttached) return;
  const bridge = win.ZenkaiNativeBridge;
  if (!bridge) return;
  listenerAttached = true;
  try {
    bridge.onmessage = (event) => {
      const raw = event?.data;
      if (typeof raw !== "string" || !raw) return;
      try {
        const parsed = JSON.parse(raw) as {
          type?: string;
          baseUrl?: string;
          token?: string;
        };
        if (
          parsed.type === "localProxyConfig" &&
          typeof parsed.baseUrl === "string" &&
          parsed.baseUrl.startsWith("http://127.0.0.1:") &&
          typeof parsed.token === "string" &&
          parsed.token.length >= 16
        ) {
          win.__ZENKAI_LOCAL_PROXY__ = {
            baseUrl: parsed.baseUrl,
            token: parsed.token,
          };
        }
      } catch {
        // Ignore malformed native reply
      }
    };
  } catch {
    // Ignore read-only bridge objects in tests
  }
}

export function postAndroidNativeMessage(
  payload: Record<string, unknown>,
  winOverride?: AndroidNativeBridgeWindow | null
): boolean {
  const win = getBridgeWindow(winOverride);
  if (!win) return false;
  const nativeBridge = win.ZenkaiNativeBridge;
  if (nativeBridge && typeof nativeBridge.postMessage === "function") {
    try {
      attachReplyListener(win);
      nativeBridge.postMessage(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function notifyAndroidFirstPaint(
  winOverride?: AndroidNativeBridgeWindow | null
): boolean {
  if (postAndroidNativeMessage({ type: "notifyFirstPaint" }, winOverride)) {
    return true;
  }
  const win = getBridgeWindow(winOverride);
  const fn = win?.ZenkaiPipBridge?.notifyFirstPaint;
  if (typeof fn === "function") {
    try {
      fn.call(win?.ZenkaiPipBridge);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function notifyAndroidVideoPlaybackActive(
  active: boolean,
  winOverride?: AndroidNativeBridgeWindow | null
): boolean {
  if (
    postAndroidNativeMessage(
      { type: "setVideoPlaybackActive", active: Boolean(active) },
      winOverride
    )
  ) {
    return true;
  }
  const win = getBridgeWindow(winOverride);
  const fn = win?.ZenkaiPipBridge?.setVideoPlaybackActive;
  if (typeof fn === "function") {
    try {
      fn.call(win?.ZenkaiPipBridge, Boolean(active));
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function notifyAndroidPlaybackTimestamp(
  timestampSec: number,
  winOverride?: AndroidNativeBridgeWindow | null
): boolean {
  if (!Number.isFinite(timestampSec) || timestampSec < 0) return false;
  return postAndroidNativeMessage(
    { type: "updatePlaybackTimestamp", timestampSec: Math.floor(timestampSec) },
    winOverride
  );
}

export function requestAndroidLocalProxyConfig(
  winOverride?: AndroidNativeBridgeWindow | null
): boolean {
  return postAndroidNativeMessage({ type: "getLocalProxyConfig" }, winOverride);
}

export function consumeAndroidRecoveryTimestampSec(
  winOverride?: AndroidNativeBridgeWindow | null
): number | null {
  const win = getBridgeWindow(winOverride);
  if (!win) return null;
  const direct = win.__ZENKAI_RECOVERY_TIMESTAMP_SEC__;
  const nested = win.__ZENKAI_RENDER_RECOVERY__?.timestampSec;
  const candidate =
    typeof direct === "number" && Number.isFinite(direct) && direct > 0
      ? direct
      : typeof nested === "number" && Number.isFinite(nested) && nested > 0
        ? nested
        : null;
  if (candidate !== null) {
    try {
      delete win.__ZENKAI_RECOVERY_TIMESTAMP_SEC__;
      delete win.__ZENKAI_RENDER_RECOVERY__;
    } catch {
      // Ignore non-configurable globals
    }
  }
  return candidate;
}
