import React from "react";
import { BsArrowRight, BsSearch, BsStarFill } from "react-icons/bs";
import { highlightMatchSegments } from "@/lib/liveSearch";
import type { ShowSummary } from "@/server/allanime";

export const HighlightedTitle: React.FC<{
  text: string;
  query: string;
  className?: string;
}> = ({ text, query, className }) => {
  const segments = highlightMatchSegments(text, query);
  return (
    <span className={className}>
      {segments.map((seg, idx) =>
        seg.match ? (
          <mark
            key={idx}
            className="rounded-[3px] bg-[var(--accent)]/28 font-semibold text-white"
          >
            {seg.text}
          </mark>
        ) : (
          <React.Fragment key={idx}>{seg.text}</React.Fragment>
        )
      )}
    </span>
  );
};

export interface LiveSearchResultsProps {
  query: string;
  results: ShowSummary[];
  isUpdating: boolean;
  activeIndex: number;
  onActiveChange: (index: number) => void;
  onSelectShow: (show: ShowSummary) => void;
  onFullSearch: () => void;
  idPrefix?: string;
}

export const LiveSearchResults: React.FC<LiveSearchResultsProps> = ({
  query,
  results,
  isUpdating,
  activeIndex,
  onActiveChange,
  onSelectShow,
  onFullSearch,
  idPrefix = "live-search",
}) => {
  const trimmed = query.trim();
  if (!trimmed) return null;

  if (isUpdating && results.length === 0) {
    return (
      <div className="px-5 py-10 text-center text-[13.5px] text-[var(--ink-soft)]">
        <span className="inline-flex items-center gap-2">
          <span
            aria-hidden="true"
            className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/25 border-t-[var(--accent)]"
          />
          Searching…
        </span>
      </div>
    );
  }

  return (
    <div role="region" aria-label={`Live search results for ${trimmed}`}>
      {results.length > 0 && (
        <div className="flex items-center justify-between px-4 pb-1 pt-1.5 text-[11px] font-semibold uppercase tracking-[0.09em] text-[var(--ink-faint)]">
          <span>Titles</span>
          {isUpdating && (
            <span
              data-testid="live-search-updating"
              className="inline-flex items-center gap-1.5 normal-case tracking-normal text-[11px] font-medium text-[var(--ink-soft)]"
            >
              <span
                aria-hidden="true"
                className="inline-block h-2.5 w-2.5 animate-spin rounded-full border-[1.5px] border-white/25 border-t-[var(--accent)]"
              />
              Updating…
            </span>
          )}
        </div>
      )}

      {results.length === 0 && (
        <p className="px-5 py-8 text-center text-[13.5px] text-[var(--ink-soft)]">
          No titles matched "{trimmed}"
        </p>
      )}

      {results.map((r, i) => {
        const showAlt =
          Boolean(r.englishName) &&
          r.englishName!.trim().toLowerCase() !== r.name.trim().toLowerCase();
        const isActive = i === activeIndex;
        return (
          <button
            key={r._id}
            id={`${idPrefix}-option-${i}`}
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onSelectShow(r)}
            onMouseEnter={() => onActiveChange(i)}
            data-active={isActive}
            className={`flex min-h-[60px] w-full items-center gap-3 px-4 py-2 text-left transition ${
              isActive ? "bg-white/[0.08]" : "hover:bg-white/[0.04]"
            }`}
          >
            {r.thumbnail ? (
              <img
                src={r.thumbnail}
                alt=""
                loading="lazy"
                decoding="async"
                className="h-[54px] w-[38px] shrink-0 rounded-[10px] object-cover"
              />
            ) : (
              <span className="h-[54px] w-[38px] shrink-0 rounded-[10px] bg-white/[0.08]" />
            )}
            <span className="min-w-0 flex-1">
              <HighlightedTitle
                text={r.name}
                query={trimmed}
                className="block truncate text-[13.5px] font-medium text-[var(--ink)]"
              />
              {showAlt && (
                <HighlightedTitle
                  text={r.englishName!}
                  query={trimmed}
                  className="mt-0.5 block truncate text-[11.5px] text-[var(--ink-faint)]"
                />
              )}
              <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-[var(--ink-soft)]">
                <span>{r.type ?? "TV"}</span>
                {typeof r.year === "number" && r.year > 1900 && <span>{r.year}</span>}
                {typeof r.score === "number" && r.score > 0 && (
                  <span className="flex items-center gap-0.5 text-amber-200">
                    <BsStarFill size={8} />
                    {r.score.toFixed(1)}
                  </span>
                )}
                {r.episodeCount ? <span>{r.episodeCount} eps</span> : null}
                {!r.episodeCount && r.status ? <span>{r.status}</span> : null}
              </span>
            </span>
            <BsArrowRight
              size={12}
              className={isActive ? "shrink-0 text-[var(--accent)]" : "shrink-0 text-[var(--ink-faint)]"}
            />
          </button>
        );
      })}

      <button
        id={`${idPrefix}-option-${results.length}`}
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={onFullSearch}
        onMouseEnter={() => onActiveChange(results.length)}
        data-active={activeIndex === results.length}
        className={`flex w-full items-center gap-3 border-t border-white/[0.07] px-5 py-3.5 text-left text-[13px] font-medium transition ${
          activeIndex === results.length
            ? "bg-white/[0.06] text-[var(--accent)]"
            : "text-[var(--ink-soft)] hover:bg-white/[0.03]"
        }`}
      >
        <BsSearch size={14} className="shrink-0" />
        <span className="truncate">Search the full catalog for "{trimmed}"</span>
      </button>
    </div>
  );
};
