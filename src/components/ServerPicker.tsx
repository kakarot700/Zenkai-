import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BsArrowRepeat, BsCheck2, BsChevronDown, BsStars } from "react-icons/bs";
import Sheet from "./Sheet";
import {
  availableServers,
  familyLabel,
  getServer,
  groupByFamily,
  type ServerHealth,
  type StreamLang,
  type StreamServer,
} from "@/server/stream";
import { directExtractorFor } from "@/lib/nativeSource";

interface ServerPickerProps {
  ids: { malId: number | null; aniListId: number | null };
  ep: number | string;
  lang: StreamLang;
  mode: string; // "auto" or a specific server id
  activeId: string | null; // the server actually in the player right now
  onSelect: (mode: string) => void;
  results: ServerHealth[];
  /** sources that were tried for this episode and did not play it */
  failed?: string[];
  probing: boolean;
  rescan: () => void;
}

const ServerPicker: React.FC<ServerPickerProps> = ({
  ids,
  ep,
  lang,
  mode,
  activeId,
  onSelect,
  results, failed = [], probing, rescan,
}) => {
  const [open, setOpen] = useState(false);
  const [compactOpen, setCompactOpen] = useState(false);
  const [anchor, setAnchor] = useState<{ right: number; top?: number; bottom?: number } | null>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!compactOpen) return;
    const place = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const below = window.innerHeight - rect.bottom > 400;
      setAnchor({
        right: Math.max(12, window.innerWidth - rect.right),
        ...(below ? { top: rect.bottom + 10 } : { bottom: window.innerHeight - rect.top + 10 }),
      });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [compactOpen]);

  useEffect(() => {
    if (!compactOpen) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!popRef.current?.contains(target) && !triggerRef.current?.contains(target)) {
        setCompactOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setCompactOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    popRef.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus({ preventScroll: true });
    document.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, [compactOpen]);

  const byId = (id: string) => results.find((r) => r.id === id);

  const offered = availableServers(ids, ep, lang);
  const rank = (server: StreamServer) => {
    const health = byId(server.id);
    if (!health) return 1e9;
    return health.ok ? (health.latency ?? 5000) : 5e8;
  };
  const rows = groupByFamily(offered).map((group) => {
    const best = [...group.servers].sort((a, b) => rank(a) - rank(b))[0];
    const health = byId(best.id);
    const live = group.servers.some((server) => server.id === activeId);
    const pinned = group.servers.some((server) => server.id === mode);
    const direct = group.servers.some((server) => Boolean(directExtractorFor(server.id)));
    const dead = group.servers.every((server) => failed.includes(server.id));
    const route = best.keyed === "mal" ? "MAL" : "AniList";
    const mirrors = group.servers.length;
    const note = dead
      ? "didn't play this episode — tap to try again"
      : [
          direct ? "Direct HLS · Own Player" : "Own Player · Direct Pool",
          `${route} route`,
          mirrors > 1 ? `${mirrors} mirrors` : null,
        ]
          .filter(Boolean)
          .join(" · ");
    return {
      key: group.family,
      label: familyLabel(group.family),
      note,
      health,
      live,
      pinned,
      direct,
      dead,
      target: best.id,
    };
  });
  const current = activeId ? getServer(activeId) : null;
  const activeHealth = activeId ? byId(activeId) : undefined;
  const auto = mode === "auto";
  const unprobed = !probing && results.length === 0;
  const label = current ? current.label : auto ? "Auto-pilot" : "Choose server";
  const summary = probing
    ? `Checking sources…`
    : unprobed
      ? `Own Player ready · ${rows.filter((r) => r.direct).length} direct engines`
      : `${rows.length} ${rows.length === 1 ? "source" : "sources"} for this episode · ${rows.filter((row) => row.health?.ok).length} reachable`;

  const dotClass = !activeHealth
    ? unprobed
      ? "bg-[var(--success)]"
      : "bg-white/40"
    : activeHealth.ok
      ? (activeHealth.latency ?? 9999) < 900
        ? "bg-[var(--success)]"
        : "bg-amber-300"
      : "bg-rose-300";

  type Row = (typeof rows)[number];

  const rowButton = (row: Row, surface: "popover" | "sheet") => (
    <button
      key={row.key}
      type="button"
      data-choice
      role="menuitemradio"
      aria-checked={row.pinned}
      onClick={() => choose(row.target)}
      className={`press flex w-full items-center text-left transition hover:bg-white/[0.05] ${
        surface === "popover"
          ? "gap-2.5 rounded-[13px] px-3 py-2"
          : "gap-3 rounded-[16px] px-3.5 py-2.5"
      } ${row.pinned ? "bg-white/[0.08] font-semibold text-[var(--accent)]" : "text-[var(--ink)]"} ${
        row.dead ? "opacity-60" : ""
      }`}
    >
      <span
        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
          row.dead
            ? "bg-rose-300"
            : row.health?.ok
              ? (row.health.latency ?? 9999) < 900
                ? "bg-[var(--success)]"
                : "bg-amber-300"
              : row.health
                ? "bg-rose-300"
                : unprobed
                  ? row.direct
                    ? "bg-emerald-400/80"
                    : "bg-white/35"
                  : "animate-pulse bg-white/35"
        }`}
      />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 truncate text-[13px] font-medium">
          <span className="truncate">{row.label}</span>
          {row.direct && !row.dead && (
            <span className="shrink-0 rounded-full bg-emerald-400/15 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-[0.06em] text-[#a6f2c8]">
              Direct
            </span>
          )}
        </span>
        <span className="mt-0.5 block truncate text-[10px] font-normal text-[var(--ink-faint)]">
          {row.note}
        </span>
      </span>
      {row.live && (
        <span className="shrink-0 rounded-full bg-[var(--success)]/20 px-2 py-0.5 text-[9.5px] font-bold uppercase tracking-[0.06em] text-[#a6f2c8]">
          {surface === "popover" ? "live" : "Selected"}
        </span>
      )}
      {row.pinned && <BsCheck2 size={14} className="shrink-0 text-[var(--accent)]" />}
      <span className="tnum shrink-0 text-[11px] text-[var(--ink-faint)]">
        {row.dead
          ? "none"
          : row.health
            ? row.health.ok
              ? `${row.health.latency}ms`
              : "unreachable"
            : unprobed
              ? row.direct
                ? "ready"
                : "pool"
              : "…"}
      </span>
    </button>
  );

  const choose = (target: string) => {
    onSelect(target);
    setCompactOpen(false);
    setOpen(false);
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          if (window.matchMedia("(min-width: 768px)").matches) setCompactOpen((v) => !v);
          else setOpen(true);
        }}
        className="glass watch-server-trigger press"
        aria-haspopup="dialog"
        aria-expanded={open || compactOpen}
        aria-label={`Playback source: ${label}. Open the server list`}
        title={auto ? "Auto-pilot server choice" : `Pinned: ${label}`}
      >
        {auto ? (
          <BsStars size={14} className="shrink-0 text-[var(--accent)]" />
        ) : (
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
        )}
        <span className="watch-server-trigger__name">{label}</span>
        <span className={`watch-server-trigger__status ${dotClass}`} aria-hidden="true" />
        <BsChevronDown size={10} className="watch-server-trigger__chevron" />
      </button>

      {compactOpen && createPortal(
        <div
          key="server-popover"
          ref={popRef}
          role="dialog"
          aria-label="Playback source"
          tabIndex={-1}
          onKeyDown={(event) => {
            if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
            const items = [...(popRef.current?.querySelectorAll<HTMLElement>("[data-choice]") ?? [])];
            const at = items.indexOf(document.activeElement as HTMLElement);
            const next =
              event.key === "Home" ? 0
                : event.key === "End" ? items.length - 1
                  : (at + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
            event.preventDefault();
            items[next]?.focus({ preventScroll: true });
          }}
          style={{ right: anchor?.right ?? 16, top: anchor?.top, bottom: anchor?.bottom }}
          className="glass-strong liquid-light liquid-popover fixed z-[70] w-[288px] max-w-[calc(100vw-24px)] p-1.5 outline-none"
        >
          <p className="px-3 pb-1.5 pt-2 text-[10.5px] font-semibold uppercase tracking-[0.1em] text-[var(--ink-faint)]">
            {summary}
          </p>
          <button
            type="button"
            data-choice
            role="menuitemradio"
            aria-checked={auto}
            onClick={() => choose("auto")}
            className={`flex w-full items-center gap-2.5 rounded-[13px] px-3 py-2 text-left text-[13px] transition hover:bg-white/[0.06] ${
              auto ? "font-semibold text-[var(--accent)]" : "text-[var(--ink)]"
            }`}
          >
            <BsStars size={13} className="shrink-0" />
            Auto-pilot
            {auto && <BsCheck2 size={13} className="ml-auto shrink-0" />}
          </button>
          <div className="my-1 h-px bg-white/[0.08]" />
          <div className="light-scroll max-h-[300px] overflow-y-auto">
            {rows.map((row) => rowButton(row, "popover"))}
          </div>
          <div className="mt-1 flex items-center justify-between gap-2 border-t border-white/[0.08] px-2 pt-1.5">
            <p className="text-[10.5px] text-[var(--ink-faint)]">Auto falls back on its own</p>
            <button
              type="button"
              onClick={rescan}
              disabled={probing}
              className="press inline-flex items-center gap-1 rounded-full bg-white/[0.06] px-2.5 py-1 text-[11px] font-semibold text-[var(--ink)] transition hover:bg-white/10 disabled:opacity-50"
            >
              <BsArrowRepeat size={10} className={probing ? "animate-spin" : undefined} />
              Rescan
            </button>
          </div>
        </div>,
        document.body
      )}

      <Sheet
        open={open}
        onClose={() => setOpen(false)}
        eyebrow="Playback source"
        title="Servers"
        icon={
          <span className="icon-badge bg-white/10 text-white">
            <BsStars size={15} />
          </span>
        }
        footer={
          <div className="flex items-center justify-between gap-3">
            <p className="text-[11.5px] leading-snug text-[var(--ink-soft)]">{summary}</p>
            <button
              type="button"
              onClick={rescan}
              disabled={probing}
              className="press inline-flex items-center gap-1.5 rounded-full bg-white/[0.06] px-3.5 py-2 text-[12px] font-semibold text-[var(--ink)] transition hover:bg-white/10 disabled:opacity-50"
            >
              <BsArrowRepeat size={11} className={probing ? "animate-spin" : undefined} />
              Rescan
            </button>
          </div>
        }
      >
        {/* Auto-pilot is the default, so it leads the sheet as a choice. */}
        <button
          type="button"
          onClick={() => choose("auto")}
          className={`press mb-2 flex w-full items-center gap-3 rounded-[18px] px-3.5 py-3 text-left transition ${
            auto ? "bg-white/[0.09] ring-1 ring-white/20" : "hover:bg-white/[0.05]"
          }`}
        >
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--accent)]/20 text-[var(--accent)]">
            <BsStars size={15} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[13.5px] font-semibold text-[var(--ink)]">Auto-pilot</span>
            <span className="mt-0.5 block text-[11.5px] leading-snug text-[var(--ink-soft)]">
              Fastest reachable source, and it falls back on its own if one drops
            </span>
          </span>
          {auto && <BsCheck2 size={16} className="shrink-0 text-[var(--accent)]" />}
        </button>

        <p className="px-3.5 pb-1 pt-2 text-[10.5px] font-semibold uppercase tracking-[0.1em] text-[var(--ink-faint)]">
          {auto ? "Selected source" : "Pinned by you"}
        </p>

        <div className="space-y-1">
          {rows.map((row) => rowButton(row, "sheet"))}
        </div>
      </Sheet>
    </>
  );
};

export default ServerPicker;
