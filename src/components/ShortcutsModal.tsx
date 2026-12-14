import React from "react";
import { AiOutlineClose } from "react-icons/ai";
import useFocusTrap from "@/hooks/useFocusTrap";
import { DarkChip, IconBadge } from "./ui";

interface ShortcutsModalProps {
  open: boolean;
  onClose: () => void;
}

const GROUPS: { label: string; keys: { key: string; action: string }[] }[] = [
  {
    label: "Player",
    keys: [
      { key: "Space / K", action: "Play · pause" },
      { key: "J / L", action: "Back · forward 10s" },
      { key: "← / →", action: "Seek 5s" },
      { key: "↑ / ↓", action: "Volume" },
      { key: "M", action: "Mute" },
      { key: "C", action: "Cycle subtitles" },
      { key: "F", action: "Fullscreen" },
    ],
  },
  {
    label: "Episodes",
    keys: [
      { key: "N", action: "Next episode" },
      { key: "P", action: "Previous episode" },
      { key: "T", action: "Theater mode" },
      { key: "Esc", action: "Leave theater · lights" },
    ],
  },
  {
    label: "Site",
    keys: [
      { key: "/", action: "Focus search" },
      { key: "⌘K", action: "Command palette" },
      { key: "?", action: "Toggle this panel" },
      { key: "Esc", action: "Close overlays" },
    ],
  },
];

const ShortcutsModal: React.FC<ShortcutsModalProps> = ({ open, onClose }) => {
  const trapRef = useFocusTrap<HTMLDivElement>(open);
  if (!open) return null;

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-[80] flex items-center justify-center liquid-dialog-backdrop p-4"
    >
      <div
        ref={trapRef}
        role="dialog"
        aria-modal="true"
        aria-label="Keyboard shortcuts"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }}
        className="glass-strong liquid-light liquid-popover liquid-dialog w-full max-w-xl outline-none"
      >
        <header className="flex shrink-0 items-center gap-3 px-6 pb-4 pt-6">
          <IconBadge tone="ink">
            <span className="text-[13px] font-bold">⌘</span>
          </IconBadge>
          <div className="min-w-0 flex-1">
            <h2 className="text-[19px] font-semibold tracking-[-0.02em] text-[var(--ink)]">
              Keyboard shortcuts
            </h2>
            <p className="text-[12.5px] text-[var(--ink-soft)]">
              Everything is reachable without a mouse
            </p>
          </div>
          <button
            onClick={onClose}
            aria-label="Close"
            className="press flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/[0.06] text-[var(--ink-soft)] transition hover:bg-white/10 hover:text-[var(--ink)]"
          >
            <AiOutlineClose size={16} />
          </button>
        </header>

        <div className="liquid-surface-scroll grid gap-5 px-6 pb-6 sm:grid-cols-2">
          {GROUPS.map((g) => (
            <section key={g.label}>
              <p className="mb-2.5 text-[11.5px] font-semibold uppercase tracking-[0.1em] text-[var(--ink-faint)]">
                {g.label}
              </p>
              <div className="space-y-1">
                {g.keys.map((k) => (
                  <div
                    key={k.key}
                    className="flex items-center justify-between gap-3 border-t border-white/[0.07] py-2 first:border-t-0"
                  >
                    <span className="truncate text-[12.5px] text-[var(--ink-soft)]">
                      {k.action}
                    </span>
                    <DarkChip>{k.key}</DarkChip>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
};

export default ShortcutsModal;
