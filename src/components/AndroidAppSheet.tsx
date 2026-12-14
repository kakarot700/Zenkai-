import React, { useCallback, useEffect, useState } from "react";
import {
  BsArrowRepeat,
  BsCheck2,
  BsCheckCircleFill,
  BsClipboard,
  BsCloudArrowDown,
  BsDownload,
  BsPhone,
  BsShieldCheck,
  BsTerminal,
} from "react-icons/bs";
import { useAndroidAppStore, usePWAInstall } from "@/hooks/usePWAInstall";
import {
  BUNDLED_ANDROID_VERSION,
  FALLBACK_ANDROID_RELEASE,
  fetchLatestAndroidRelease,
  formatApkSize,
  getInstalledAndroidVersion,
  getOneClickApkDownloadUrl,
  isUpdateAvailable,
  subscribeAndroidUpdateProgress,
  triggerNativeApkUpdate,
  type AndroidReleaseInfo,
  type AndroidUpdateProgress,
  type InstalledAndroidVersion,
} from "@/lib/androidUpdater";
import { ANDROID_APK_COMMANDS } from "@/lib/pwa";
import useToasts from "@/lib/toast";
import Sheet from "./Sheet";
import { IconBadge, Segmented } from "./ui";

const TABS = [
  { id: "install" as const, label: "Download APK & Updates" },
  { id: "apk" as const, label: "Developer Build" },
];

const FEATURES = [
  {
    title: "Direct APK · No Play Store",
    detail: "One-click sideloadable APK with automatic in-app update checks and installer.",
  },
  {
    title: "Built-in Ad & Popup Shield",
    detail: "Native WebView firewall blocks ad networks, redirects, and popups before loading.",
  },
  {
    title: "Picture-in-Picture & Fullscreen",
    detail: "Auto-rotates episodes to landscape, honors hardware Back, and floats in PiP.",
  },
  {
    title: "Native Turbo Downloads",
    detail: "Saves episodes and anime songs directly to your phone's Downloads folder.",
  },
];

const AndroidAppSheet: React.FC = () => {
  const open = useAndroidAppStore((s) => s.open);
  const tab = useAndroidAppStore((s) => s.tab);
  const closeSheet = useAndroidAppStore((s) => s.closeSheet);
  const setTab = useAndroidAppStore((s) => s.setTab);
  const { isInstallable, isInstalled, isCapacitor, isIOS, install } = usePWAInstall();
  const push = useToasts((s) => s.push);

  const [installingPwa, setInstallingPwa] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [release, setRelease] = useState<AndroidReleaseInfo>(FALLBACK_ANDROID_RELEASE);
  const [installedVer, setInstalledVer] = useState<InstalledAndroidVersion>(BUNDLED_ANDROID_VERSION);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [lastChecked, setLastChecked] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<AndroidUpdateProgress | null>(null);

  const refreshRelease = useCallback(async (announce = false) => {
    setCheckingUpdate(true);
    try {
      const [latest, current] = await Promise.all([
        fetchLatestAndroidRelease(),
        getInstalledAndroidVersion(),
      ]);
      setRelease(latest);
      setInstalledVer(current);
      setLastChecked(true);
      if (announce) {
        if (isUpdateAvailable(current, latest)) {
          push(`Zenkai v${latest.versionName} is available to install`, "success");
        } else {
          push(`You are on the latest version (v${current.versionName})`, "info");
        }
      }
    } finally {
      setCheckingUpdate(false);
    }
  }, [push]);

  useEffect(() => {
    if (!open) return;
    void refreshRelease(false);
    const onNav = () => closeSheet();
    window.addEventListener("hashchange", onNav);
    window.addEventListener("popstate", onNav);
    return () => {
      window.removeEventListener("hashchange", onNav);
      window.removeEventListener("popstate", onNav);
    };
  }, [open, refreshRelease, closeSheet]);

  useEffect(() => {
    if (!open || !isCapacitor) return;
    let dispose: (() => void) | undefined;
    void subscribeAndroidUpdateProgress((event) => {
      setUpdateProgress(event);
      if (event.phase === "error") {
        setUpdating(false);
      }
    }).then((fn) => {
      dispose = fn;
    });
    return () => {
      dispose?.();
    };
  }, [open, isCapacitor]);

  const hasUpdate = isUpdateAvailable(installedVer, release);
  const oneClickHref = getOneClickApkDownloadUrl(release, isCapacitor);

  const handleInstallPwa = async () => {
    setInstallingPwa(true);
    try {
      const accepted = await install();
      if (accepted) closeSheet();
    } finally {
      setInstallingPwa(false);
    }
  };

  const handleUpdateNow = async () => {
    setUpdating(true);
    setUpdateProgress({ phase: "downloading", progress: 5, downloadedBytes: 0, totalBytes: 0 });
    try {
      const res = await triggerNativeApkUpdate(release);
      if (res.status === "permission_required") {
        push("Enable 'Allow from this source' in Android settings, then tap Update again", "info");
        setUpdating(false);
        setUpdateProgress(null);
      } else if (res.status === "installing") {
        push("Opening Android installer…", "success");
        setUpdating(false);
      } else {
        push(`Downloading ${release.apkFileName}…`, "success");
        setUpdating(false);
        setUpdateProgress(null);
      }
    } catch (err) {
      push("Update download failed — try the direct APK link", "error", {
        detail: err instanceof Error ? err.message : undefined,
      });
      setUpdating(false);
      setUpdateProgress(null);
    }
  };

  const copyCommand = async (key: string, command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2000);
    } catch {
      // Clipboard blocked in restricted contexts
    }
  };

  return (
    <Sheet
      open={open}
      onClose={closeSheet}
      eyebrow="Direct APK · No Play Store"
      title="Zenkai Android App"
      icon={
        <IconBadge tone="accent">
          <BsPhone size={15} />
        </IconBadge>
      }
      className="w-full max-w-[560px]"
    >
      <div className="space-y-4">
        <div className="flex justify-start">
          <Segmented
            label="Android app section"
            segments={TABS}
            value={tab}
            onChange={setTab}
          />
        </div>

        {tab === "install" ? (
          <div className="space-y-4">
            {/* Primary Always-Available One-Click Android APK Download */}
            <div className="rounded-[22px] border border-white/15 bg-gradient-to-br from-white/[0.08] via-white/[0.04] to-transparent p-4">
              <div className="flex flex-col gap-3.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-[15px] font-semibold tracking-[-0.015em] text-[var(--ink)]">
                      Zenkai for Android
                    </p>
                    <span className="rounded-full bg-[var(--accent)]/20 px-2.5 py-0.5 text-[10.5px] font-semibold text-[var(--accent)]">
                      v{release.versionName}
                    </span>
                    <span className="rounded-full bg-white/[0.08] px-2 py-0.5 text-[10.5px] font-medium text-[var(--ink-soft)]">
                      Android {release.minAndroid} · {formatApkSize(release.sizeBytes)}
                    </span>
                  </div>
                  <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--ink-soft)]">
                    Direct sideloadable APK — never needs Google Play Store and checks for new
                    releases automatically inside the app.
                  </p>
                </div>

                {isCapacitor ? (
                  <button
                    type="button"
                    onClick={() => void handleUpdateNow()}
                    disabled={updating}
                    className="press inline-flex shrink-0 items-center justify-center gap-2 rounded-full bg-[var(--ink)] px-5 py-2.5 text-[13px] font-semibold text-[#0a0b0e] shadow-[0_10px_28px_rgba(0,0,0,0.35)] transition hover:brightness-95 disabled:opacity-60"
                  >
                    <BsCloudArrowDown size={15} />
                    {updating
                      ? `Downloading ${updateProgress?.progress ?? 0}%`
                      : hasUpdate
                        ? `Update to v${release.versionName}`
                        : "Reinstall APK"}
                  </button>
                ) : (
                  <a
                    href={oneClickHref}
                    download={release.apkFileName}
                    onClick={() =>
                      push(`Downloading ${release.apkFileName} (v${release.versionName})`, "success")
                    }
                    className="press inline-flex shrink-0 items-center justify-center gap-2 rounded-full bg-[var(--ink)] px-5 py-2.5 text-[13px] font-semibold text-[#0a0b0e] shadow-[0_10px_28px_rgba(0,0,0,0.35)] transition hover:brightness-95"
                  >
                    <BsDownload size={14} />
                    Download APK
                  </a>
                )}
              </div>

              {updateProgress && updating && (
                <div className="mt-3 space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] text-[var(--ink-soft)]">
                    <span>
                      {updateProgress.phase === "installing"
                        ? "Launching Android Package Installer…"
                        : "Downloading signed APK package…"}
                    </span>
                    <span className="tnum font-semibold text-[var(--ink)]">
                      {updateProgress.progress}%
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                    <div
                      className="h-full rounded-full bg-[var(--accent)] transition-all duration-200"
                      style={{ width: `${Math.max(4, updateProgress.progress)}%` }}
                    />
                  </div>
                </div>
              )}

              <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.08] pt-3 text-[11.5px] text-[var(--ink-soft)]">
                <span className="inline-flex items-center gap-1.5">
                  <BsShieldCheck size={13} className="text-[var(--success)]" />
                  1. Tap Download APK · 2. Open file &amp; allow unknown apps once
                </span>
                <a
                  href={release.releasePageUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-medium text-[var(--ink)] underline decoration-white/25 underline-offset-4 transition hover:text-[var(--accent)]"
                >
                  Release notes
                </a>
              </div>
            </div>

            {/* In-App Self-Updater Status Card */}
            <div className="rounded-[20px] border border-white/10 bg-white/[0.03] p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-start gap-2.5">
                  <BsCheckCircleFill
                    size={16}
                    className={`mt-0.5 shrink-0 ${
                      hasUpdate ? "text-[var(--accent)]" : "text-[var(--success)]"
                    }`}
                    aria-hidden="true"
                  />
                  <div>
                    <p className="text-[13.5px] font-semibold text-[var(--ink)]">
                      {hasUpdate
                        ? `Update ready: v${release.versionName} (build ${release.versionCode})`
                        : isCapacitor
                          ? `Up to date · v${installedVer.versionName} (build ${installedVer.versionCode})`
                          : `Auto-updates built in · Latest v${release.versionName}`}
                    </p>
                    <p className="mt-0.5 text-[12px] leading-relaxed text-[var(--ink-soft)]">
                      {lastChecked
                        ? hasUpdate
                          ? "Download and install directly inside Zenkai — no Play Store required."
                          : "Checked against the live release channel. Your app will notify you automatically when a new build ships."
                        : "Checks our live release feed so sideloaded phones always stay up to date."}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void refreshRelease(true)}
                  disabled={checkingUpdate}
                  className="press inline-flex shrink-0 items-center gap-1.5 rounded-full bg-white/[0.08] px-3.5 py-2 text-[12px] font-semibold text-[var(--ink)] transition hover:bg-white/15 disabled:opacity-60"
                >
                  <BsArrowRepeat
                    size={13}
                    className={checkingUpdate ? "animate-spin" : undefined}
                  />
                  {checkingUpdate ? "Checking…" : "Check for updates"}
                </button>
              </div>
            </div>

            {/* Secondary: Lightweight PWA Install (Chrome / iOS) */}
            {!isCapacitor && (
              <div className="rounded-[20px] border border-white/10 bg-white/[0.03] p-4">
                {isInstalled ? (
                  <p className="text-[12.5px] text-[var(--ink-soft)]">
                    <strong className="text-[var(--ink)]">Web App installed:</strong> You can also
                    download the full native Android APK above for native PiP, DownloadManager, and
                    network-layer ad blocking.
                  </p>
                ) : isInstallable ? (
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div>
                      <p className="text-[13.5px] font-semibold text-[var(--ink)]">
                        Or add as lightweight Web App
                      </p>
                      <p className="mt-0.5 text-[12px] text-[var(--ink-soft)]">
                        Instant 1-tap home screen install with zero download size.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleInstallPwa()}
                      disabled={installingPwa}
                      className="press inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full bg-white/10 px-4 py-2 text-[12.5px] font-semibold text-[var(--ink)] transition hover:bg-white/20 disabled:opacity-60"
                    >
                      <BsPhone size={13} />
                      {installingPwa ? "Installing…" : "Install Web App"}
                    </button>
                  </div>
                ) : isIOS ? (
                  <p className="text-[12.5px] leading-relaxed text-[var(--ink-soft)]">
                    <strong className="text-[var(--ink)]">On iPhone / iPad:</strong> Tap{" "}
                    <strong className="text-[var(--ink)]">Share → Add to Home Screen</strong> in
                    Safari to install Zenkai full-screen.
                  </p>
                ) : (
                  <p className="text-[12.5px] leading-relaxed text-[var(--ink-soft)]">
                    <strong className="text-[var(--ink)]">Prefer no APK?</strong> Open Chrome menu (
                    <strong className="text-[var(--ink)]">⋮</strong>) →{" "}
                    <strong className="text-[var(--ink)]">Install app</strong> to run Zenkai as a
                    standalone web app.
                  </p>
                )}
              </div>
            )}

            <div className="grid gap-2.5 sm:grid-cols-2">
              {FEATURES.map((item) => (
                <div
                  key={item.title}
                  className="rounded-[16px] border border-white/[0.08] bg-white/[0.03] p-3"
                >
                  <p className="text-[12.5px] font-semibold text-[var(--ink)]">{item.title}</p>
                  <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--ink-soft)]">
                    {item.detail}
                  </p>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="rounded-[20px] border border-white/12 bg-white/[0.04] p-4">
              <div className="flex items-start gap-3">
                <BsTerminal
                  size={16}
                  className="mt-0.5 shrink-0 text-[var(--accent)]"
                  aria-hidden="true"
                />
                <div className="min-w-0">
                  <p className="text-[14px] font-semibold text-[var(--ink)]">
                    Automated Release Pipeline + Full Android Studio Project
                  </p>
                  <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--ink-soft)]">
                    Pushing to GitHub automatically compiles a signed sideloadable{" "}
                    <code className="rounded bg-white/10 px-1.5 py-0.5 text-[11.5px] text-[var(--ink)]">
                      zenkai-latest.apk
                    </code>{" "}
                    and updates the GitHub Release so the 1-click download button and in-app
                    updater serve the new build immediately.
                  </p>
                </div>
              </div>
            </div>

            <div className="space-y-2.5">
              {(
                [
                  {
                    key: "sync",
                    label: "1. Build web bundle & sync into Android",
                    cmd: ANDROID_APK_COMMANDS.sync,
                  },
                  {
                    key: "apk",
                    label: "2. Compile release APK locally (JDK 21 + Android SDK)",
                    cmd: "cd android && ./gradlew assembleRelease",
                  },
                  {
                    key: "open",
                    label: "Or open in Android Studio",
                    cmd: ANDROID_APK_COMMANDS.open,
                  },
                ] as const
              ).map((step) => (
                <div
                  key={step.key}
                  className="rounded-[16px] border border-white/[0.08] bg-white/[0.03] p-3"
                >
                  <p className="text-[11.5px] font-medium text-[var(--ink-soft)]">{step.label}</p>
                  <div className="mt-2 flex items-center justify-between gap-2 rounded-xl bg-black/25 px-3 py-2">
                    <code className="truncate font-mono text-[12px] text-[var(--ink)]">
                      {step.cmd}
                    </code>
                    <button
                      type="button"
                      onClick={() => void copyCommand(step.key, step.cmd)}
                      aria-label={`Copy command ${step.cmd}`}
                      className="press inline-flex shrink-0 items-center gap-1 rounded-full bg-white/10 px-2.5 py-1 text-[11px] font-medium text-[var(--ink)] transition hover:bg-white/20"
                    >
                      {copiedKey === step.key ? (
                        <>
                          <BsCheck2 size={12} className="text-[var(--success)]" />
                          Copied
                        </>
                      ) : (
                        <>
                          <BsClipboard size={11} />
                          Copy
                        </>
                      )}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </Sheet>
  );
};

export default AndroidAppSheet;
