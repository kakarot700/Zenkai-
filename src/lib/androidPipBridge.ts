// ─────────────────────────────────────────────────────────────
//  Android Picture-in-Picture RemoteAction Bridge
//
//  Syncs playback state (playing / hasSkipIntro) from NativePlayer
//  to MainActivity's `ZenkaiPipBridge` @JavascriptInterface and
//  subscribes to `zenkai:pip-action` CustomEvents dispatched when
//  the user taps Play/Pause, +10s Forward, or Skip Intro in Android PiP.
// ─────────────────────────────────────────────────────────────

import {
  postAndroidNativeMessage,
  type AndroidNativeBridgeWindow,
} from "./androidNativeBridge";

export type AndroidPipAction = "toggle-play" | "forward-10" | "skip-intro" | "pip-dismissed";

export interface AndroidPipBridgeWindow extends AndroidNativeBridgeWindow {
  __ZENKAI_PIP__?: boolean;
  location?: {
    pathname?: string;
    hash?: string;
  };
  ZenkaiPipBridge?: {
    updateState?: (playing: boolean, hasSkipIntro: boolean) => void;
  };
}

export function isAndroidPipEligibleRoute(pathname: string): boolean {
  if (!pathname) return false;
  return /^\/(watch|play)(\/|$)/i.test(pathname);
}

export function resolveCurrentRoutePathname(
  win: AndroidPipBridgeWindow | null = typeof window !== "undefined"
    ? (window as unknown as AndroidPipBridgeWindow)
    : null
): string {
  const loc = win?.location;
  if (!loc) return "";
  const hash = typeof loc.hash === "string" ? loc.hash : "";
  if (hash.startsWith("#")) {
    const raw = hash.slice(1).split("?")[0] ?? "";
    if (!raw) return "/";
    return raw.startsWith("/") ? raw : `/${raw}`;
  }
  const pathname = typeof loc.pathname === "string" ? loc.pathname : "";
  if (!pathname) return "/";
  return pathname.startsWith("/") ? pathname : `/${pathname}`;
}

export interface AndroidPipDocumentLike {
  documentElement?: {
    classList?: {
      contains: (cls: string) => boolean;
      toggle: (cls: string, force?: boolean) => boolean;
    };
    getAttribute?: (name: string) => string | null;
    setAttribute?: (name: string, value: string) => void;
    removeAttribute?: (name: string) => void;
    dataset?: Record<string, string | undefined>;
  } | null;
}

const PIP_ACTION_EVENT = "zenkai:pip-action";
export const ANDROID_PIP_MODE_EVENT = "zenkai:pip-mode";
export const ANDROID_PIP_ROOT_CLASS = "zenkai-android-pip";
export const ANDROID_PIP_DATA_ATTR = "data-android-pip";
const VALID_ACTIONS = new Set<string>([
  "toggle-play",
  "forward-10",
  "skip-intro",
  "pip-dismissed",
]);

export function isAndroidPipActive(
  win: AndroidPipBridgeWindow | null = typeof window !== "undefined"
    ? (window as unknown as AndroidPipBridgeWindow)
    : null,
  doc: AndroidPipDocumentLike | null = typeof document !== "undefined"
    ? (document as unknown as AndroidPipDocumentLike)
    : null
): boolean {
  if (win?.__ZENKAI_PIP__ === true) return true;
  const root = doc?.documentElement;
  if (!root) return false;
  if (root.dataset?.androidPip === "true") return true;
  if (root.getAttribute?.(ANDROID_PIP_DATA_ATTR) === "true") return true;
  if (root.classList?.contains(ANDROID_PIP_ROOT_CLASS)) return true;
  return false;
}

export function applyAndroidPipDocumentState(
  active: boolean,
  win: AndroidPipBridgeWindow | null = typeof window !== "undefined"
    ? (window as unknown as AndroidPipBridgeWindow)
    : null,
  doc: AndroidPipDocumentLike | null = typeof document !== "undefined"
    ? (document as unknown as AndroidPipDocumentLike)
    : null
): void {
  const flag = Boolean(active);
  if (win) {
    win.__ZENKAI_PIP__ = flag;
  }
  const root = doc?.documentElement;
  if (root) {
    root.classList?.toggle(ANDROID_PIP_ROOT_CLASS, flag);
    if (flag) {
      root.setAttribute?.(ANDROID_PIP_DATA_ATTR, "true");
    } else {
      root.removeAttribute?.(ANDROID_PIP_DATA_ATTR);
    }
  }
}

export function syncAndroidPipState(
  playing: boolean,
  hasSkipIntro: boolean,
  win: AndroidPipBridgeWindow | null = typeof window !== "undefined"
    ? (window as unknown as AndroidPipBridgeWindow)
    : null
): void {
  const pathname = resolveCurrentRoutePathname(win);
  const watchRoute = pathname ? isAndroidPipEligibleRoute(pathname) : false;
  const effectivePlaying = Boolean(playing) && watchRoute;
  const effectiveSkipIntro = effectivePlaying && Boolean(hasSkipIntro);
  try {
    if (
      postAndroidNativeMessage(
        {
          type: "updateState",
          playing: effectivePlaying,
          hasSkipIntro: effectiveSkipIntro,
          watchRoute,
        },
        win
      )
    ) {
      return;
    }
    win?.ZenkaiPipBridge?.updateState?.(effectivePlaying, effectiveSkipIntro);
  } catch {
    /* ignore bridge errors on non-Android or older WebViews */
  }
}

export function subscribeAndroidPipActions(
  onAction: (action: AndroidPipAction) => void
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<{ action?: unknown }>).detail;
    const action = detail && typeof detail.action === "string" ? detail.action : "";
    if (VALID_ACTIONS.has(action)) {
      onAction(action as AndroidPipAction);
    }
  };
  window.addEventListener(PIP_ACTION_EVENT, handler);
  return () => window.removeEventListener(PIP_ACTION_EVENT, handler);
}

export function subscribeAndroidPipMode(
  onChange: (active: boolean) => void
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<{ active?: unknown }>).detail;
    const active =
      detail && typeof detail.active === "boolean"
        ? detail.active
        : isAndroidPipActive();
    applyAndroidPipDocumentState(active);
    onChange(active);
  };
  window.addEventListener(ANDROID_PIP_MODE_EVENT, handler);
  return () => window.removeEventListener(ANDROID_PIP_MODE_EVENT, handler);
}
