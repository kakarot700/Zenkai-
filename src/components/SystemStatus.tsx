import React from "react";
import useApiHealth from "@/server/health";
import { cn } from "@/utils/cn";

const SystemStatus: React.FC<{ className?: string; compact?: boolean }> = ({
  className,
  compact,
}) => {
  const { status, catalog, servers, checkedAt, runChecks } = useApiHealth();
  const measured = servers.filter((s) => s.measured);
  const failedCount = measured.filter((s) => !s.ok).length;

  const dot =
    status === "online"
      ? "bg-[var(--success)]"
      : status === "degraded"
        ? "bg-amber-400"
        : status === "offline"
          ? "bg-rose-400"
          : "bg-white/50";

  const short =
    status === "online"
      ? "Online"
      : status === "degraded"
        ? "Degraded"
        : status === "offline"
          ? "Offline"
          : "Checking";

  const label =
    status === "online"
      ? measured.length > 0
        ? "All active engines healthy"
        : "Systems online"
      : status === "degraded"
        ? `${failedCount} engine${failedCount > 1 ? "s" : ""} degraded`
        : status === "offline"
          ? catalog === false
            ? "Catalog unreachable"
            : "Streaming engines unavailable"
          : "Checking systems…";

  return (
    <button
      onClick={() => void runChecks({ force: true })}
      title={[
        `Catalog: ${catalog === null ? "checking" : catalog ? "online" : "offline"}`,
        ...servers.map((s) =>
          !s.measured
            ? `${s.label}: unmeasured`
            : s.ok
              ? `${s.label}: healthy${s.latency ? ` (${s.latency}ms)` : ""}`
              : `${s.label}: degraded`
        ),
        checkedAt ? `Last check ${new Date(checkedAt).toLocaleTimeString()}` : "",
        "Click to re-check",
      ]
        .filter(Boolean)
        .join("\n")}
      className={cn(
        "glass inline-flex items-center gap-2.5 rounded-full py-1.5 pl-3 pr-3.5 transition hover:bg-white/20",
        compact && "mt-0 shrink-0 py-1 pl-2.5 pr-3",
        className
      )}
    >
      <span className="relative flex h-2 w-2">
        {status !== "offline" && status !== "checking" && (
          <span className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-60 ${dot}`} />
        )}
        <span className={`relative inline-flex h-2 w-2 rounded-full ${dot}`} />
      </span>
      <span className="whitespace-nowrap text-[11.5px] font-medium text-white/75">
        {compact ? (
          <>
            <span className="narrow-only">{short}</span>
            <span className="hidden min-[400px]:inline">{label}</span>
          </>
        ) : (
          label
        )}
      </span>
    </button>
  );
};

export default SystemStatus;
