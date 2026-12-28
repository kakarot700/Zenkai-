import React, { useEffect, useMemo, useRef, useState } from "react";
import { BsCheck2, BsChevronRight } from "react-icons/bs";
import { stripHtml } from "@/utils/text";
import type { EpisodeInfo } from "@/server/allanime";
import BatchDownloadControl, { type BatchDownloadControlProps } from "./BatchDownloadControl";

export type EpisodeView = "grid" | "list";

interface CommonProps {
  episodes: number[];
  ep: number;
  watched: Set<number>;
  onPick: (ep: number) => void;
}

/** 1–100, 101–200 … so a thousand-episode show stays navigable. */
export function episodeRanges(episodes: number[]): { label: string; from: number; to: number }[] {
  if (episodes.length <= 100) return [];
  const chunks: { label: string; from: number; to: number }[] = [];
  for (let i = 0; i < episodes.length; i += 100) {
    const from = episodes[i];
    const to = episodes[Math.min(i + 99, episodes.length - 1)];
    chunks.push({ label: `${from}–${to}`, from, to });
  }
  return chunks;
}

/** Bring the current episode into view inside its own scroller, never the page. */
function useScrollToCurrent(
  ref: React.RefObject<HTMLElement | null>,
  key: string,
  deps: unknown[]
) {
  useEffect(() => {
    const container = ref.current;
    if (!container) return;
    const node = container.querySelector<HTMLElement>("[data-current='true']");
    if (!node) return;
    const left = node.offsetLeft - container.clientWidth / 2 + node.offsetWidth / 2;
    const top = node.offsetTop - container.clientHeight / 2 + node.offsetHeight / 2;
    if (container.scrollWidth > container.clientWidth) container.scrollLeft = Math.max(0, left);
    if (container.scrollHeight > container.clientHeight + 24) container.scrollTop = Math.max(0, top);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ...deps]);
}

/** One episode chip, shared by the strip and the grid so state can never drift. */
const EpisodeChip: React.FC<{
  n: number;
  current: boolean;
  watched: boolean;
  onPick: (ep: number) => void;
  className?: string;
  label?: React.ReactNode;
}> = ({ n, current, watched, onPick, className = "", label }) => (
  <button
    type="button"
    onClick={() => onPick(n)}
    data-current={current}
    data-watched={watched && !current}
    aria-current={current ? "true" : undefined}
    aria-label={`Episode ${n}${watched ? ", watched" : ""}`}
    className={`watch-ep ${className}`}
  >
    {label ?? n}
  </button>
);

/** Phone-first horizontal episode jump. Opens the full sheet from its end cap. */
export const EpisodeStrip: React.FC<
  CommonProps & { onOpenAll: () => void; total: number }
> = ({ episodes, ep, watched, onPick, onOpenAll, total }) => {
  const ref = useRef<HTMLDivElement>(null);
  const index = episodes.indexOf(ep);

  /* A thousand chips in the DOM for a thousand-episode show is not a strip,
     it is a page. Keep a window around the current episode instead; the sheet
     always holds the complete list. */
  const windowed = useMemo(() => {
    if (episodes.length <= 60) return episodes;
    const start = Math.max(0, Math.min(index - 18, episodes.length - 36));
    return episodes.slice(start, start + 36);
  }, [episodes, index]);

  useScrollToCurrent(ref, `${ep}`, [windowed.length]);

  return (
    <div className="watch-strip-row">
      <div ref={ref} className="watch-strip">
        {windowed.map((n) => (
          <EpisodeChip
            key={n}
            n={n}
            current={n === ep}
            watched={watched.has(n)}
            onPick={onPick}
            className="h-10 w-10 shrink-0 text-[12.5px]"
          />
        ))}
      </div>
      <button
        type="button"
        onClick={onOpenAll}
        aria-label={`All ${total} episodes`}
        className="glass press flex h-10 shrink-0 items-center gap-1 rounded-full px-3.5 text-[11.5px] font-semibold text-white/85 transition hover:bg-white/20 hover:text-white"
      >
        All
        <BsChevronRight size={9} />
      </button>
    </div>
  );
};

/** The complete grid, with range chips for long shows. */
export const EpisodeGrid: React.FC<
  CommonProps & {
    className?: string;
    columns?: string;
    batchDownload?: Omit<BatchDownloadControlProps, "episodes" | "watched">;
  }
> = ({
  episodes,
  ep,
  watched,
  onPick,
  className = "",
  columns = "grid-cols-5 sm:grid-cols-8 lg:grid-cols-6 xl:grid-cols-8",
  batchDownload,
}) => {
  const ranges = useMemo(() => episodeRanges(episodes), [episodes]);
  const [range, setRange] = useState(0);
  useEffect(() => {
    const hit = ranges.findIndex((r) => ep >= r.from && ep <= r.to);
    if (hit >= 0) setRange(hit);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ep, episodes.length]);
  const active = ranges[range];
  const visible = active ? episodes.filter((n) => n >= active.from && n <= active.to) : episodes;
  const ref = useRef<HTMLDivElement>(null);
  const rangeRef = useRef<HTMLDivElement>(null);
  useScrollToCurrent(ref, `${ep}:${range}`, [visible.length]);

  /* Keep the selected range chip visible when the sheet opens on episode 640. */
  useEffect(() => {
    const strip = rangeRef.current;
    const chip = strip?.querySelector<HTMLElement>("[data-range-current='true']");
    if (!strip || !chip) return;
    strip.scrollLeft = Math.max(
      0,
      chip.offsetLeft - strip.clientWidth / 2 + chip.offsetWidth / 2
    );
  }, [range]);

  return (
    <div className={className}>
      {batchDownload && (
        <BatchDownloadControl
          {...batchDownload}
          episodes={episodes}
          watched={watched}
          compact
        />
      )}
      {ranges.length > 0 && (
        /* A hundred ranges must not become a second scrollbar: the strip fades
           at its edge and scrolls the active range into view on its own. */
        <div className="watch-range-row">
        <div ref={rangeRef} className="watch-range-strip">
          {ranges.map((r, i) => (
            <button
              key={r.label}
              type="button"
              onClick={() => setRange(i)}
              aria-pressed={i === range}
              data-range-current={i === range}
              className={`tnum shrink-0 rounded-full px-3 py-1.5 text-[11.5px] font-semibold transition ${
                i === range
                  ? "glass liquid-primary text-white"
                  : "bg-white/[0.05] text-[var(--ink-soft)] hover:bg-white/10"
              }`}
            >
              {r.label}
            </button>
          ))}
        </div>
        </div>
      )}
      <div
        ref={ref}
        className={`light-scroll grid gap-1.5 ${columns} ${
          className.includes("max-h") ? "overflow-y-auto" : ""
        }`}
      >
        {visible.map((n) => (
          <EpisodeChip
            key={n}
            n={n}
            current={n === ep}
            watched={watched.has(n)}
            onPick={onPick}
            className="h-11 text-[12.5px]"
          />
        ))}
      </div>
    </div>
  );
};

/** Episode list with artwork and titles, chunked into 100-episode ranges for long shows. */
export const EpisodeList: React.FC<
  CommonProps & { epInfos: Map<number, EpisodeInfo>; className?: string }
> = ({ episodes, ep, watched, onPick, epInfos, className = "" }) => {
  const ranges = useMemo(() => episodeRanges(episodes), [episodes]);
  const [range, setRange] = useState(() => {
    const hit = ranges.findIndex((r) => ep >= r.from && ep <= r.to);
    return hit >= 0 ? hit : 0;
  });
  useEffect(() => {
    const hit = ranges.findIndex((r) => ep >= r.from && ep <= r.to);
    if (hit >= 0) setRange(hit);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ep, episodes.length]);
  const active = ranges[range];
  const visible = active ? episodes.filter((n) => n >= active.from && n <= active.to) : episodes;
  const ref = useRef<HTMLDivElement>(null);
  const rangeRef = useRef<HTMLDivElement>(null);
  useScrollToCurrent(ref, `${ep}:${range}`, [visible.length]);

  useEffect(() => {
    const strip = rangeRef.current;
    const chip = strip?.querySelector<HTMLElement>("[data-range-current='true']");
    if (!strip || !chip) return;
    strip.scrollLeft = Math.max(
      0,
      chip.offsetLeft - strip.clientWidth / 2 + chip.offsetWidth / 2
    );
  }, [range]);

  return (
    <div className={className}>
      {ranges.length > 0 && (
        <div className="watch-range-row">
          <div ref={rangeRef} className="watch-range-strip">
            {ranges.map((r, i) => (
              <button
                key={r.label}
                type="button"
                onClick={() => setRange(i)}
                aria-pressed={i === range}
                data-range-current={i === range}
                className={`tnum shrink-0 rounded-full px-3 py-1.5 text-[11.5px] font-semibold transition ${
                  i === range
                    ? "glass liquid-primary text-white"
                    : "bg-white/[0.05] text-[var(--ink-soft)] hover:bg-white/10"
                }`}
              >
                {r.label}
              </button>
            ))}
          </div>
        </div>
      )}
      <div ref={ref} className="light-scroll space-y-1.5">
        {visible.map((n) => {
          const info = epInfos.get(n);
          const current = n === ep;
          return (
            <button
              key={n}
              type="button"
              onClick={() => onPick(n)}
              data-current={current}
              aria-current={current ? "true" : undefined}
              aria-label={`Episode ${n}${watched.has(n) ? ", watched" : ""}`}
              className={`press flex w-full gap-3 rounded-[16px] p-2 text-left transition ${
                current ? "bg-white/[0.09] ring-1 ring-white/15" : "hover:bg-white/[0.04]"
              }`}
            >
              <span className="relative h-14 w-24 shrink-0 overflow-hidden rounded-[11px] bg-white/[0.06]">
                {info?.thumbnail ? (
                  <img src={info.thumbnail} alt="" loading="lazy" className="h-full w-full object-cover" decoding="async" />
                ) : (
                  <span className="flex h-full items-center justify-center text-[10px] text-[var(--ink-faint)]">
                    EP {n}
                  </span>
                )}
                {watched.has(n) && (
                  <span className="absolute right-1 top-1 flex h-4 w-4 items-center justify-center rounded-full bg-[var(--success)] text-[#0b2419]">
                    <BsCheck2 size={10} />
                  </span>
                )}
              </span>
              <span className="min-w-0 flex-1">
                <span
                  className={`block truncate text-[12.5px] font-semibold ${
                    current ? "text-[var(--accent)]" : "text-[var(--ink)]"
                  }`}
                >
                  {info?.title ?? `Episode ${n}`}
                </span>
                <span className="mt-0.5 line-clamp-2 block text-[11px] leading-snug text-[var(--ink-soft)]">
                  {stripHtml(info?.description) || "No synopsis yet."}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
};
