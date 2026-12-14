import React from "react";
import { BsBell, BsBellFill } from "react-icons/bs";
import useNotifications, {
  findReminderEntry,
  type AnimeIdentity,
} from "@/lib/notifications";
import { formatBroadcastDateTime } from "@/server/schedule";
import useToasts from "@/lib/toast";
import { cn } from "@/utils/cn";

interface RemindButtonProps {
  target: AnimeIdentity;
  variant?: "icon" | "pill";
  /** "light" = inside a glass card (thin overlay), "glass" = standalone floating control */
  tone?: "light" | "glass";
  label?: string;
  activeLabel?: string;
  className?: string;
}

const RemindButton: React.FC<RemindButtonProps> = ({
  target,
  variant = "icon",
  tone = "light",
  label = "Remind me",
  activeLabel = "Reminded",
  className,
}) => {
  const reminders = useNotifications((s) => s.reminders);
  const toggleReminder = useNotifications((s) => s.toggleReminder);
  const push = useToasts((s) => s.push);

  const active = Boolean(findReminderEntry(reminders, target));

  const onClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    event.preventDefault();
    const added = toggleReminder(target);
    if (added) {
      const detail =
        target.nextAiringAt && target.nextAiringAt > Date.now() / 1000
          ? `${target.nextEpisode ? `Ep ${target.nextEpisode} · ` : ""}${formatBroadcastDateTime(target.nextAiringAt)}`
          : "Episode alerts active in this browser";
      push(`Reminder on · ${target.title}`, "success", { detail });
    } else {
      push(`Reminder off · ${target.title}`, "info", {
        action: {
          label: "Undo",
          onClick: () => {
            toggleReminder(target);
          },
        },
      });
    }
  };

  if (variant === "pill") {
    return (
      <button
        type="button"
        onClick={onClick}
        aria-pressed={active}
        aria-label={active ? `Remove episode reminder for ${target.title}` : `Set episode reminder for ${target.title}`}
        className={cn(
          "press inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full px-3.5 py-2 text-[12.5px] font-semibold transition",
          tone === "glass"
            ? active
              ? "glass liquid-primary text-white"
              : "glass text-white/90 hover:bg-white/20"
            : active
              ? "bg-[var(--accent)]/20 text-white ring-1 ring-[var(--accent)]/45"
              : "bg-white/[0.07] text-[var(--ink-soft)] hover:bg-white/[0.13] hover:text-[var(--ink)]",
          className
        )}
      >
        {active ? <BsBellFill size={12} className="text-[var(--accent)]" /> : <BsBell size={12} />}
        <span>{active ? activeLabel : label}</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      aria-label={active ? `Remove episode reminder for ${target.title}` : `Remind me about ${target.title}`}
      title={active ? "Episode reminder active — click to turn off" : "Notify me when episodes air"}
      className={cn(
        "press flex h-10 w-10 shrink-0 items-center justify-center rounded-full transition",
        tone === "glass"
          ? active
            ? "glass liquid-primary text-[var(--accent)]"
            : "glass text-white/80 hover:bg-white/20 hover:text-white"
          : active
            ? "bg-[var(--accent)]/20 text-[var(--accent)] ring-1 ring-[var(--accent)]/45"
            : "bg-white/[0.06] text-[var(--ink-soft)] hover:bg-white/[0.13] hover:text-[var(--ink)]",
        className
      )}
    >
      {active ? <BsBellFill size={13} /> : <BsBell size={13} />}
    </button>
  );
};

export default RemindButton;
