import React, { useEffect, useRef, useState } from "react";
import { BsBookmark, BsBookmarkCheckFill, BsShareFill, BsStarFill } from "react-icons/bs";
import useToasts from "@/lib/toast";
import useUserList, { STATUS_META, type ListStatus } from "@/lib/userlist";
import { BlackPill, GhostPill } from "./ui";

interface TrackingPanelProps {
  id: string;
  /** light = thin controls inside a glass card, glass = standalone controls */
  tone?: "light" | "glass";
  controls: "status" | "rating-share";
}

const STATUSES: (ListStatus | null)[] = [null, "watching", "plan", "completed", "hold", "dropped"];

const TrackingPanel: React.FC<TrackingPanelProps> = ({ id, tone = "light", controls }) => {
  const push = useToasts((s) => s.push);
  const entries = useUserList((s) => s.entries);
  const setStatus = useUserList((s) => s.setStatus);
  const setRating = useUserList((s) => s.setRating);
  const [open, setOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const container = dropdownRef.current;
    container?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')?.focus();
    const onOutside = (event: PointerEvent) => {
      if (!container?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" || event.key === "Tab") {
        setOpen(false);
        container?.querySelector("button")?.focus();
        if (event.key === "Escape") event.preventDefault();
        return;
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const items = [...(container?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? [])];
      if (!items.length) return;
      event.preventDefault();
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
        : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    };
    document.addEventListener("pointerdown", onOutside);
    container?.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onOutside);
      container?.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const entry = entries[id];
  const status = entry?.status ?? null;
  const rating = entry?.rating ?? null;

  const onStatus = (next: ListStatus | null) => {
    setStatus(id, next);
    setOpen(false);
    dropdownRef.current?.querySelector("button")?.focus();
    if (next) push(`${STATUS_META[next].label} — saved to My List`, "success");
    else push(rating ? "Status cleared — rating kept" : "Removed from My List", "info");
  };

  const onRate = (r: number) => {
    const next = r === rating ? null : r;
    setRating(id, next);
    if (next) push(`Rated ${next}/10`, "success");
  };

  const share = () => {
    const url = window.location.href;
    // Clipboard access is not universal: without it, showing the URL is the
    // only thing that can still help. Written as `if` because a ternary used
    // as a statement hides the side effects from a reader.
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText(url)
        .then(() => push("Link copied", "success"))
        .catch(() => push("Couldn't copy link", "error"));
      return;
    }
    push(url, "info");
  };

  const light = tone === "light";

  if (controls === "status") {
    return (
      <div ref={dropdownRef} className="relative" data-tour="anime-tracking">
        {light ? (
          <BlackPill onClick={() => setOpen((o) => !o)} aria-haspopup="menu" aria-expanded={open}>
            {status ? <BsBookmarkCheckFill size={13} /> : <BsBookmark size={13} />}
            {status ? STATUS_META[status].label : "Add to My List"}
          </BlackPill>
        ) : (
          <button
            onClick={() => setOpen((o) => !o)}
            aria-haspopup="menu" aria-expanded={open}
            className={`press flex items-center gap-2 rounded-full px-4 py-2 text-[13px] font-semibold transition ${
              status
                ? "glass liquid-primary text-[var(--ink)]"
                : "glass text-white/90 hover:bg-white/20"
            }`}
          >
            {status ? <BsBookmarkCheckFill size={13} /> : <BsBookmark size={13} />}
            {status ? STATUS_META[status].label : "Add to My List"}
          </button>
        )}

        {open && (
          <div role="menu" aria-label="Tracking status" className="glass-strong liquid-light liquid-popover absolute left-0 top-12 z-30 w-[220px] p-1.5">
            {STATUSES.map((s) => (
              <button
                key={s ?? "remove"}
                type="button" role="menuitemradio" aria-checked={status === s}
                onClick={() => onStatus(s)}
                className={`flex w-full items-center justify-between rounded-[14px] px-3 py-2 text-left text-[13px] transition hover:bg-white/[0.05] ${
                  status === s ? "font-semibold text-[var(--accent)]" : "text-[var(--ink)]"
                }`}
              >
                {s ? STATUS_META[s].label : <span className="text-[var(--ink-soft)]">{rating ? "Clear status" : "Remove from list"}</span>}
                {status === s && <span className="text-[var(--accent)]">✓</span>}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-2.5">
      <div
        className={
          light
            ? "flex items-center gap-0.5 rounded-full bg-white/[0.06] px-2.5 py-1.5"
            : "glass flex items-center gap-0.5 rounded-full px-2.5 py-1.5"
        }
      >
        {Array.from({ length: 10 }, (_, i) => i + 1).map((r) => (
          <button
            key={r}
            onClick={() => onRate(r)}
            aria-label={`Rate ${r} out of 10`}
            className="press p-0.5"
          >
            <BsStarFill
              size={12}
              className={
                r <= (rating ?? 0)
                  ? light
                    ? "text-amber-400"
                    : "text-amber-300"
                  : light
                    ? "text-white/25"
                    : "text-white/25"
              }
            />
          </button>
        ))}
      </div>

      {light ? (
        <GhostPill onClick={share}>
          <BsShareFill size={11} />
          Share
        </GhostPill>
      ) : (
        <button
          onClick={share}
          className="press glass flex items-center gap-2 rounded-full px-4 py-2 text-[13px] font-semibold text-white/90 transition hover:bg-white/20"
        >
          <BsShareFill size={11} />
          Share
        </button>
      )}
    </div>
  );
};

export default TrackingPanel;
