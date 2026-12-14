import React from "react";
import { BsDownload, BsPhone, BsX } from "react-icons/bs";
import { usePWAInstall } from "@/hooks/usePWAInstall";
import { cn } from "@/utils/cn";

interface PWAInstallButtonProps {
  variant?: "toolbar" | "menu" | "footer";
  className?: string;
}

/**
 * Always-accessible Android APK download & app install entry point across
 * toolbar, profile menu, and footer. Inside the native Capacitor APK, it opens
 * the in-app Updater view instead of hiding.
 */
export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({
  variant = "toolbar",
  className,
}) => {
  const { isCapacitor, isIOS, openSheet } = usePWAInstall();

  if (variant === "menu") {
    return (
      <button
        type="button"
        onClick={() => openSheet("install")}
        className={cn(
          "flex w-full items-center justify-between gap-2.5 rounded-xl px-2 py-2 text-left text-[13px] font-medium text-[var(--ink)] transition hover:bg-white/[0.05]",
          className
        )}
      >
        <span className="flex items-center gap-2.5">
          <span className="text-[var(--accent)]">
            <BsPhone size={13} />
          </span>
          {isCapacitor
            ? "Android App & Updates"
            : isIOS
              ? "Install on iOS"
              : "Download Android APK"}
        </span>
        <span className="rounded-full bg-[var(--accent)]/20 px-2 py-0.5 text-[10px] font-semibold text-[var(--accent)]">
          {isCapacitor ? "Updates" : "APK"}
        </span>
      </button>
    );
  }

  if (variant === "footer") {
    return (
      <button
        type="button"
        onClick={() => openSheet("install")}
        className={cn(
          "glass press inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-[11.5px] font-medium text-white/85 transition hover:bg-white/20 hover:text-white",
          className
        )}
      >
        <BsDownload size={12} className="text-[var(--accent)]" />
        <span>{isCapacitor ? "Check Android Updates" : "Download Android APK"}</span>
      </button>
    );
  }

  const label = isCapacitor
    ? "Android App & Updates"
    : isIOS
      ? "Install on iOS"
      : "Download Android APK";

  return (
    <button
      type="button"
      onClick={() => openSheet("install")}
      aria-label={label}
      title={label}
      className={cn("liquid-toolbar__button relative", className)}
    >
      <BsPhone size={15} />
      {!isCapacitor && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute right-2 top-1.5 h-1.5 w-1.5 rounded-full bg-[var(--accent)]"
        />
      )}
    </button>
  );
};

/**
 * Dismissible mobile/desktop banner offering 1-click Android APK download
 * (or iOS install guide) sitting cleanly above the floating mobile dock.
 */
export const AndroidInstallBanner: React.FC = () => {
  const { isCapacitor, isIOS, showBanner, dismissBanner, openSheet } = usePWAInstall();

  if (isCapacitor || !showBanner) return null;

  return (
    <aside
      aria-label="Download Zenkai Android APK"
      className="fixed inset-x-3 bottom-[88px] z-40 mx-auto max-w-[440px] md:bottom-5 md:left-5 md:right-auto md:mx-0 md:w-[375px]"
    >
      <div className="glass-strong liquid-light flex items-center gap-3 rounded-[22px] p-3 pr-2.5 shadow-xl">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-[var(--accent)]/20 text-[var(--accent)]">
          <BsPhone size={18} />
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[13px] font-semibold text-[var(--ink)]">
            {isIOS ? "Add Zenkai to Home Screen" : "Get Zenkai Android APK"}
          </p>
          <p className="truncate text-[11.5px] text-[var(--ink-soft)]">
            {isIOS
              ? "Full-screen player & offline library"
              : "1-click direct APK · Auto-updates · No Play Store"}
          </p>
        </div>
        {isIOS ? (
          <button
            type="button"
            onClick={() => openSheet("install")}
            className="press glass liquid-primary shrink-0 rounded-full px-3.5 py-1.5 text-[12px] font-semibold text-[var(--ink)] transition hover:bg-white/20"
          >
            How
          </button>
        ) : (
          <a
            href="/api/android-release?download=1"
            download="zenkai-latest.apk"
            className="press glass liquid-primary inline-flex shrink-0 items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[12px] font-semibold text-[var(--ink)] transition hover:bg-white/20"
          >
            <BsDownload size={12} />
            APK
          </a>
        )}
        <button
          type="button"
          onClick={dismissBanner}
          aria-label="Dismiss install banner"
          className="press flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--ink-soft)] transition hover:bg-white/10 hover:text-[var(--ink)]"
        >
          <BsX size={18} />
        </button>
      </div>
    </aside>
  );
};

export default PWAInstallButton;
