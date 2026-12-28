import React from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { BsArrowClockwise, BsCheck2Circle, BsDownload, BsPauseFill, BsWifiOff, BsX } from "react-icons/bs";
import { useDownloadStore } from "@/lib/downloadStore";
import { formatBytes } from "@/lib/progress";

/**
 * Compact floating progress pill shown whenever an episode download is
 * running, paused for connectivity, or ready to save while DownloadSheet
 * is closed. Sits bottom-right, clear of OfflineIndicator and mobile nav.
 */
const DownloadMiniBar: React.FC = () => {
  const active = useDownloadStore((s) => s.active);
  const ready = useDownloadStore((s) => s.ready);
  const sheetOpen = useDownloadStore((s) => s.sheetOpen);
  const requestOpenSheet = useDownloadStore((s) => s.requestOpenSheet);
  const triggerPause = useDownloadStore((s) => s.triggerPause);
  const triggerResume = useDownloadStore((s) => s.triggerResume);
  const cancelJob = useDownloadStore((s) => s.cancelJob);
  const clearReady = useDownloadStore((s) => s.clearReady);
  const location = useLocation();
  const navigate = useNavigate();

  if (sheetOpen || (!active && !ready)) return null;

  const openTargetSheet = (routePath: string | null) => {
    if (routePath && location.pathname !== routePath.split("?")[0]) {
      const separator = routePath.includes("?") ? "&" : "?";
      navigate(`${routePath}${separator}download=1`);
      return;
    }
    requestOpenSheet();
  };

  if (active) {
    const paused = active.stage === "paused";
    const percent = active.percent;
    const statusLabel = paused
      ? active.pauseReason ?? "Waiting for connection…"
      : active.stage === "saving"
        ? "Finalizing MP4…"
        : active.stage === "downloading" && percent !== null
          ? `Downloading · ${percent}%`
          : active.stage === "preparing"
            ? "Preparing quality…"
            : "Connecting…";

    return (
      <div
        role="status"
        aria-live="polite"
        data-testid="download-mini-bar"
        className={`glass-strong fixed bottom-[92px] right-4 z-50 w-[272px] max-w-[calc(100vw-2rem)] rounded-[18px] border p-2.5 shadow-xl md:bottom-5 ${
          paused
            ? "border-amber-300/35 bg-[#1e1d2b]/95 text-amber-50"
            : "border-white/15 bg-[#121624]/92 text-white"
        }`}
      >
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => openTargetSheet(active.routePath)}
            className="flex min-w-0 flex-1 items-center gap-2 text-left"
            aria-label="Open download progress"
          >
            <span
              className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${
                paused ? "bg-amber-400/20 text-amber-200" : "bg-white/10 text-white"
              }`}
            >
              {paused ? <BsWifiOff size={13} /> : <BsDownload size={13} />}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[12px] font-semibold leading-tight text-white">
                {active.title} · Ep {active.ep}
              </span>
              <span className="mt-0.5 block truncate text-[10.5px] tabular-nums text-white/70">
                {statusLabel}
                {!paused && active.speed ? ` · ${formatBytes(active.speed)}/s` : ""}
              </span>
            </span>
          </button>

          {!paused && active.canPause && active.stage === "downloading" && (
            <button
              type="button"
              onClick={triggerPause}
              aria-label="Pause download"
              title="Pause download"
              className="press flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-white/10 text-white/85 transition hover:bg-white/20 hover:text-white"
            >
              <BsPauseFill size={13} />
            </button>
          )}

          {paused && (
            <button
              type="button"
              onClick={triggerResume}
              aria-label="Resume download"
              title="Resume download"
              className="press flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-amber-300/20 text-amber-100 transition hover:bg-amber-300/30"
            >
              <BsArrowClockwise size={13} />
            </button>
          )}

          <button
            type="button"
            onClick={cancelJob}
            aria-label="Cancel background download"
            title="Cancel download"
            className="press flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-white/10 text-white/80 transition hover:bg-white/20 hover:text-white"
          >
            <BsX size={16} />
          </button>
        </div>

        <div
          className="mt-2 h-1 overflow-hidden rounded-full bg-white/12"
          role="progressbar"
          aria-label="Background download progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent ?? undefined}
        >
          <div
            className={`h-full w-full origin-left rounded-full transition-transform duration-300 ${
              paused ? "bg-amber-300" : "bg-[var(--success)]"
            }`}
            style={{ transform: `scaleX(${Math.max(0, Math.min(1, (percent ?? 6) / 100))})` }}
          />
        </div>
      </div>
    );
  }

  if (ready) {
    return (
      <div
        role="status"
        aria-live="polite"
        data-testid="download-mini-bar-ready"
        className="glass-strong fixed bottom-[92px] right-4 z-50 flex w-[272px] max-w-[calc(100vw-2rem)] items-center gap-2 rounded-full border border-[var(--success)]/40 bg-[#10221c]/95 px-3 py-2 text-white shadow-xl md:bottom-5"
      >
        <button
          type="button"
          onClick={() => openTargetSheet(ready.routePath)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
          aria-label="Open ready MP4 download"
        >
          <BsCheck2Circle size={15} className="shrink-0 text-[var(--success)]" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[12px] font-semibold leading-tight text-white">
              MP4 Ready · Ep {ready.ep}
            </span>
            <span className="block truncate text-[10.5px] text-white/75">
              {formatBytes(ready.bytes)}
              {ready.height ? ` · ${ready.height}p` : ""} · Tap to save
            </span>
          </span>
        </button>
        <button
          type="button"
          onClick={clearReady}
          aria-label="Dismiss ready download"
          className="press flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-white/10 text-white/80 transition hover:bg-white/20 hover:text-white"
        >
          <BsX size={16} />
        </button>
      </div>
    );
  }

  return null;
};

export default DownloadMiniBar;
