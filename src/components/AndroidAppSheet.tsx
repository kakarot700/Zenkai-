import React, { useCallback, useEffect, useState } from "react";
import {
  BsArrowRepeat,
  BsCheckCircleFill,
  BsDownload,
  BsPhone,
  BsShieldCheck,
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
  type AndroidReleaseInfo,
  type InstalledAndroidVersion,
} from "@/lib/androidUpdater";
import useToasts from "@/lib/toast";
import Sheet from "./Sheet";
import { IconBadge } from "./ui";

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
  const closeSheet = useAndroidAppStore((s) => s.closeSheet);
  const { isInstallable, isInstalled, isCapacitor, isIOS, install, markApkDownloaded } =
    usePWAInstall();
  const push = useToasts((s) => s.push);

  const [installingPwa, setInstallingPwa] = useState(false);
  const [release, setRelease] = useState<AndroidReleaseInfo>(FALLBACK_ANDROID_RELEASE);
  const [installedVer, setInstalledVer] = useState<InstalledAndroidVersion>(BUNDLED_ANDROID_VERSION);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [lastChecked, setLastChecked] = useState(false);

  const refreshRelease = useCallback(
    async (announce = false) => {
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
            push(`Zenkai · v${latest.versionName} is available to install`, "success");
          } else {
            push(`Latest Android build is v${latest.versionName}`, "info");
          }
        }
      } finally {
        setCheckingUpdate(false);
      }
    },
    [push]
  );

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

  const hasUpdate = isUpdateAvailable(installedVer, release);
  const oneClickHref = getOneClickApkDownloadUrl(release, false);

  const handleInstallPwa = async () => {
    setInstallingPwa(true);
    try {
      const accepted = await install();
      if (accepted) {
        markApkDownloaded();
        closeSheet();
      }
    } finally {
      setInstallingPwa(false);
    }
  };

  if (isCapacitor) return null;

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
        {/* Primary Always-Available One-Click Android APK Download */}
        <div className="rounded-[22px] border border-white/15 bg-gradient-to-br from-white/[0.08] via-white/[0.04] to-transparent p-4">
          <div className="flex flex-col gap-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-[15px] font-semibold tracking-[-0.015em] text-[var(--ink)]">
                  Zenkai for Android
                </p>
                <span className="text-[11.5px] font-semibold text-[var(--accent)]">
                  v{release.versionName}
                </span>
                <span className="text-[11px] text-[var(--ink-soft)]">
                  · Android {release.minAndroid} · {formatApkSize(release.sizeBytes)}
                </span>
              </div>
              <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--ink-soft)]">
                Direct sideloadable APK — no Play Store needed, with automatic update checks built
                into the app.
              </p>
            </div>

            <a
              href={oneClickHref}
              download={release.apkFileName}
              onClick={() => {
                markApkDownloaded();
                push(`Downloading ${release.apkFileName} (v${release.versionName})`, "success");
              }}
              className="press inline-flex shrink-0 items-center justify-center gap-2 rounded-full bg-[var(--ink)] px-5 py-2.5 text-[13px] font-semibold text-[#0a0b0e] shadow-[0_10px_28px_rgba(0,0,0,0.35)] transition hover:brightness-95"
            >
              <BsDownload size={14} />
              Download APK
            </a>
          </div>

          <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.08] pt-3 text-[11.5px] text-[var(--ink-soft)]">
            <span className="inline-flex items-center gap-1.5">
              <BsShieldCheck size={13} className="shrink-0 text-[var(--success)]" />
              1. Tap Download APK · 2. Open the file · 3. Allow this source if Android asks · 4. Tap
              Install
            </span>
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
                  Auto-updates built in · Latest v{release.versionName}
                </p>
                <p className="mt-0.5 text-[12px] leading-relaxed text-[var(--ink-soft)]">
                  {lastChecked
                    ? "Checked against the live release channel. The Android app notifies you automatically when a new build ships."
                    : "Checks our live release feed so your phone always stays on the newest version."}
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
              {checkingUpdate ? "Checking…" : "Check latest"}
            </button>
          </div>
        </div>

        {/* Secondary: Lightweight Web App Install (Chrome / iOS) */}
        <div className="rounded-[20px] border border-white/10 bg-white/[0.03] p-4">
          {isInstalled ? (
            <p className="text-[12.5px] text-[var(--ink-soft)]">
              <strong className="text-[var(--ink)]">Web App installed:</strong> You can also
              download the full Android APK above for native PiP, faster offline downloads, and
              built-in ad blocking.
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
              <strong className="text-[var(--ink)]">Share → Add to Home Screen</strong> in Safari to
              install Zenkai full-screen.
            </p>
          ) : (
            <p className="text-[12.5px] leading-relaxed text-[var(--ink-soft)]">
              <strong className="text-[var(--ink)]">Prefer no APK?</strong> Open your browser menu (
              <strong className="text-[var(--ink)]">⋮</strong>) →{" "}
              <strong className="text-[var(--ink)]">Install app</strong> to run Zenkai as a
              standalone web app.
            </p>
          )}
        </div>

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
    </Sheet>
  );
};

export default AndroidAppSheet;
