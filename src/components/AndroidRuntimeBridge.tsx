import { useEffect, useRef, useState } from "react";
import { BsCloudArrowDown, BsX } from "react-icons/bs";
import { useLocation, useNavigate } from "react-router-dom";
import { usePWAInstallLifecycle } from "@/hooks/usePWAInstall";
import {
  fetchLatestAndroidRelease,
  getInstalledAndroidVersion,
  isUpdateAvailable,
  subscribeAndroidUpdateProgress,
  triggerNativeApkUpdate,
  type AndroidReleaseInfo,
  type AndroidUpdateProgress,
} from "@/lib/androidUpdater";
import { isCapacitorAndroid, type RuntimeWindowLike } from "@/lib/pwa";
import { createAbortController } from "@/lib/browserCompat";
import { subscribeNativeDownloadStoreBridge } from "@/lib/nativeDownloadBridge";
import {
  consumeAndroidPendingDeepLink,
  syncAndroidWidgetAndShortcuts,
} from "@/lib/androidNativePolish";
import { getWatchHistory } from "@/server/stream";
import useToasts from "@/lib/toast";
import { normalizeListenerRegistration } from "@/lib/capacitorListener";
import {
  notifyAndroidFirstPaint,
  requestAndroidLocalProxyConfig,
  type AndroidNativeBridgeWindow,
} from "@/lib/androidNativeBridge";

interface CapacitorAppPlugin {
  addListener?: (
    eventName: "backButton",
    listenerFunc: (data: { canGoBack: boolean }) => void
  ) => Promise<{ remove: () => Promise<void> }>;
  exitApp?: () => Promise<void>;
}

interface CapacitorBridgeWindow extends RuntimeWindowLike {
  Capacitor?: RuntimeWindowLike["Capacitor"] & {
    Plugins?: {
      App?: CapacitorAppPlugin;
    };
  };
  ZenkaiPipBridge?: {
    notifyFirstPaint?: () => void;
  };
}

const UPDATE_CHECK_STORAGE_KEY = "zenkai_last_apk_update_check_v1";
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * Bridges browser PWA install lifecycle events, native Capacitor Android
 * hardware Back-button navigation, and automatic non-Play-Store APK update
 * checks with a 1-tap native installer prompt.
 */
export default function AndroidRuntimeBridge() {
  usePWAInstallLifecycle();
  const location = useLocation();
  const navigate = useNavigate();
  const push = useToasts((s) => s.push);

  const pathnameRef = useRef(location.pathname);
  const navigateRef = useRef(navigate);

  useEffect(() => {
    pathnameRef.current = location.pathname;
    navigateRef.current = navigate;
  }, [location.pathname, navigate]);

  // Signal native Android SplashScreen that the React tree has mounted and painted.
  useEffect(() => {
    const win = window as unknown as CapacitorBridgeWindow & AndroidNativeBridgeWindow;
    if (!isCapacitorAndroid(win)) return;
    requestAndroidLocalProxyConfig(win);
    const frameId = window.requestAnimationFrame(() => {
      notifyAndroidFirstPaint(win);
    });
    return () => window.cancelAnimationFrame(frameId);
  }, []);

  const [availableUpdate, setAvailableUpdate] = useState<AndroidReleaseInfo | null>(null);
  const [updating, setUpdating] = useState(false);
  const [progress, setProgress] = useState<AndroidUpdateProgress | null>(null);

  // Purge stale PWA Service Workers inside the native Capacitor Android APK so
  // fresh APK updates always run the newly bundled web code (never cached old bundles).
  useEffect(() => {
    const win = window as unknown as CapacitorBridgeWindow;
    if (!isCapacitorAndroid(win)) return;
    if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
      void navigator.serviceWorker
        .getRegistrations()
        .then((regs) => Promise.all(regs.map((r) => r.unregister())))
        .catch(() => undefined);
    }
    if (typeof caches !== "undefined") {
      void caches
        .keys()
        .then((keys) =>
          Promise.all(
            keys
              .filter((k) => /workbox|precache|vite-pwa/i.test(k))
              .map((k) => caches.delete(k))
          )
        )
        .catch(() => undefined);
    }
  }, []);

  // Native Android download engine event bridge & reload reconciliation
  useEffect(() => {
    const win = window as unknown as CapacitorBridgeWindow;
    if (!isCapacitorAndroid(win)) return;
    let active = true;
    let dispose: (() => void) | undefined;
    void subscribeNativeDownloadStoreBridge(win).then((unsub) => {
      if (!active) {
        unsub();
        return;
      }
      dispose = unsub;
    });
    return () => {
      active = false;
      dispose?.();
    };
  }, []);

  // Android Home Screen Widget mirror, Dynamic App Shortcuts, and deep-link handoff
  useEffect(() => {
    const win = window as unknown as CapacitorBridgeWindow;
    if (!isCapacitorAndroid(win)) return;

    const pushWidgetSnapshot = () => {
      const history = getWatchHistory();
      const continueWatching = history.slice(0, 4).map((item) => ({
        title: item.title,
        subtitle: `Episode ${item.ep} · ${item.lang.toUpperCase()}`,
        route: `/watch/${encodeURIComponent(item.id)}/${item.ep}`,
      }));
      void syncAndroidWidgetAndShortcuts(continueWatching, [], win);
    };

    pushWidgetSnapshot();
    void consumeAndroidPendingDeepLink(win).then((route) => {
      if (route && route !== location.pathname) {
        navigate(route);
      }
    });

    const onFocus = () => {
      void consumeAndroidPendingDeepLink(win).then((route) => {
        if (route && route !== location.pathname) {
          navigate(route);
        }
      });
    };

    window.addEventListener("zenkai:watch-history-updated", pushWidgetSnapshot);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("zenkai:watch-history-updated", pushWidgetSnapshot);
      window.removeEventListener("focus", onFocus);
    };
  }, [location.pathname, navigate]);

  // Native hardware Back-button handling
  useEffect(() => {
    const win = window as unknown as CapacitorBridgeWindow;
    if (!isCapacitorAndroid(win)) return;
    const appPlugin = win.Capacitor?.Plugins?.App;
    if (!appPlugin?.addListener) return;

    let active = true;
    let removeListener: (() => void) | undefined;

    // Some WebView/Capacitor bridge combinations expose a listener handle
    // synchronously, while others return a Promise. Normalize both shapes.
    void normalizeListenerRegistration(
      appPlugin.addListener("backButton", ({ canGoBack }) => {
        const openDialog = document.querySelector<HTMLDialogElement>("dialog[open]");
        if (openDialog) {
          openDialog.dispatchEvent(new Event("cancel", { cancelable: true }));
          return;
        }
        if (pathnameRef.current !== "/" && canGoBack) {
          navigateRef.current(-1);
        } else if (pathnameRef.current !== "/") {
          navigateRef.current("/", { replace: true });
        } else {
          void appPlugin.exitApp?.();
        }
      })
    )
      .then((handle) => {
        if (!active) {
          void handle.remove();
          return;
        }
        removeListener = () => {
          void handle.remove();
        };
      })
      .catch(() => {
        // Native App plugin unavailable
      });

    return () => {
      active = false;
      removeListener?.();
    };
  }, []);

  // Automatic background update check inside native Capacitor Android app
  useEffect(() => {
    const win = window as unknown as CapacitorBridgeWindow;
    if (!isCapacitorAndroid(win)) return;

    try {
      const last = Number(window.localStorage.getItem(UPDATE_CHECK_STORAGE_KEY) || "0");
      if (Number.isFinite(last) && Date.now() - last < UPDATE_CHECK_INTERVAL_MS) return;
      window.localStorage.setItem(UPDATE_CHECK_STORAGE_KEY, String(Date.now()));
    } catch {
      // ignore storage errors
    }

    const controller = createAbortController();
    void Promise.all([
      getInstalledAndroidVersion(),
      fetchLatestAndroidRelease(controller.signal),
    ])
      .then(([installed, remote]) => {
        if (isUpdateAvailable(installed, remote)) {
          setAvailableUpdate(remote);
        }
      })
      .catch(() => undefined);

    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!availableUpdate) return;
    let dispose: (() => void) | undefined;
    void subscribeAndroidUpdateProgress((evt) => {
      setProgress(evt);
      if (evt.phase === "error") setUpdating(false);
    }).then((fn) => {
      dispose = fn;
    });
    return () => {
      dispose?.();
    };
  }, [availableUpdate]);

  if (!availableUpdate) return null;

  const handleInstallUpdate = async () => {
    setUpdating(true);
    setProgress({ phase: "downloading", progress: 5, downloadedBytes: 0, totalBytes: 0 });
    try {
      const res = await triggerNativeApkUpdate(availableUpdate);
      if (res.status === "permission_required") {
        push("Enable 'Allow from this source' in Android Settings, then tap Update again", "info");
        setUpdating(false);
        setProgress(null);
      } else {
        push("Launching Android installer…", "success");
        setUpdating(false);
      }
    } catch (err) {
      push("Couldn't download update automatically", "error", {
        detail: err instanceof Error ? err.message : undefined,
      });
      setUpdating(false);
      setProgress(null);
    }
  };

  return (
    <aside
      aria-label="Zenkai Android update available"
      className="fixed inset-x-3 bottom-[88px] z-50 mx-auto max-w-[440px] md:bottom-5 md:left-5 md:right-auto md:mx-0 md:w-[380px]"
    >
      <div className="glass-strong liquid-light rounded-[22px] p-3.5 shadow-2xl">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-[var(--accent)]/20 text-[var(--accent)]">
            <BsCloudArrowDown size={18} />
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-[13px] font-semibold text-[var(--ink)]">
              Zenkai · v{availableUpdate.versionName} available
            </p>
            <p className="truncate text-[11.5px] text-[var(--ink-soft)]">
              {updating
                ? `Downloading update (${progress?.progress ?? 0}%)…`
                : "Tap to download & install directly"}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleInstallUpdate()}
            disabled={updating}
            className="press glass liquid-primary shrink-0 rounded-full px-3.5 py-1.5 text-[12px] font-semibold text-[var(--ink)] transition hover:bg-white/20 disabled:opacity-60"
          >
            {updating ? `${progress?.progress ?? 0}%` : "Update"}
          </button>
          <button
            type="button"
            onClick={() => setAvailableUpdate(null)}
            aria-label="Dismiss update banner"
            className="press flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--ink-soft)] transition hover:bg-white/10 hover:text-[var(--ink)]"
          >
            <BsX size={18} />
          </button>
        </div>
        {updating && progress && (
          <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-white/10">
            <div
              className="h-full w-full origin-left rounded-full bg-[var(--accent)] transition-transform duration-200"
              style={{ transform: `scaleX(${Math.max(0.05, Math.min(1, progress.progress / 100))})` }}
            />
          </div>
        )}
      </div>
    </aside>
  );
}
