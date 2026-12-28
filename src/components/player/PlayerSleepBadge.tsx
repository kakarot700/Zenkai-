import { memo, useEffect, useState } from "react";
import { BsMoonStarsFill } from "react-icons/bs";
import { formatClock } from "@/lib/clip";
import type { SleepTimerOption } from "@/components/player/PlayerMenus";

export interface PlayerSleepBadgeProps {
  sleepTimer: SleepTimerOption;
  sleepEndsAt: number | null;
  variant?: "header" | "menu";
}

// eslint-disable-next-line react-refresh/only-export-components
export function formatSleepRemainingLabel(
  sleepTimer: SleepTimerOption,
  sleepEndsAt: number | null,
  nowMs: number = Date.now()
): string | null {
  if (sleepTimer === "off") return null;
  if (sleepTimer === "ep") return "End of Ep";
  if (!sleepEndsAt) return null;
  const sec = Math.max(0, Math.ceil((sleepEndsAt - nowMs) / 1000));
  return formatClock(sec);
}

const PlayerSleepBadge = memo(function PlayerSleepBadge({
  sleepTimer,
  sleepEndsAt,
  variant = "header",
}: PlayerSleepBadgeProps) {
  const [, setTick] = useState(0);

  useEffect(() => {
    if (sleepTimer === "off" || sleepTimer === "ep" || !sleepEndsAt) return;
    const id = window.setInterval(() => {
      setTick((t) => t + 1);
    }, 1_000);
    return () => window.clearInterval(id);
  }, [sleepTimer, sleepEndsAt]);

  const label = formatSleepRemainingLabel(sleepTimer, sleepEndsAt);
  if (!label) return null;

  if (variant === "menu") {
    return <span className="font-mono text-[11px] text-[var(--accent)]">{label}</span>;
  }

  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-[var(--accent)]">
      · <BsMoonStarsFill size={9} /> {label}
    </span>
  );
});

export default PlayerSleepBadge;
