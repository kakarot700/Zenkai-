import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  BsArrowRight,
  BsBookHalf,
  BsCalendar3,
  BsCalendarEvent,
  BsCalendarWeek,
  BsClockHistory,
  BsGraphUpArrow,
  BsHouseDoorFill,
  BsMicFill,
  BsMicMuteFill,
  BsSearch,
  BsShuffle,
  BsStarFill,
  BsX,
} from "react-icons/bs";
import { LiveSearchResults } from "@/components/LiveSearchResults";
import { useLiveSearch } from "@/hooks/useLiveSearch";
import useFocusTrap from "@/hooks/useFocusTrap";
import { useVoiceInput } from "@/hooks/useVoiceInput";
import { getSearchHistory, pushSearchHistory } from "@/lib/liveSearch";
import usePalette from "@/lib/palette";
import type { ShowSummary } from "@/server/allanime";

interface Action {
  id: string;
  label: string;
  icon: React.ReactNode;
  run: () => void;
}

const CommandPalette: React.FC = () => {
  const open = usePalette((s) => s.open);
  const setOpen = usePalette((s) => s.setOpen);
  const navigate = useNavigate();

  const trapRef = useFocusTrap<HTMLDivElement>(open);
  const inputRef = useRef<HTMLInputElement>(null);
  const listboxId = useId();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [history, setHistory] = useState<string[]>([]);
  const { supported: voiceSupported, listening, toggle: toggleVoice, stop: stopVoice } = useVoiceInput(setQuery);

  const q = query.trim();
  const isSearching = q.length > 0;

  const { results, isUpdating } = useLiveSearch({
    query,
    enabled: open && isSearching,
    limit: 7,
    debounceMs: 135,
    abortPrevious: false,
  });

  const actions: Action[] = useMemo(
    () => [
      { id: "home", label: "Home", icon: <BsHouseDoorFill size={14} />, run: () => navigate("/") },
      { id: "schedule", label: "Broadcast schedule", icon: <BsCalendarWeek size={14} />, run: () => navigate("/schedule") },
      { id: "upcoming", label: "Upcoming premieres", icon: <BsCalendarEvent size={14} />, run: () => navigate("/schedule?tab=upcoming") },
      { id: "browse", label: "Browse catalog", icon: <BsSearch size={14} />, run: () => navigate("/browse") },
      { id: "seasons", label: "Seasonal archive", icon: <BsCalendar3 size={14} />, run: () => navigate("/seasons") },
      { id: "popular", label: "Most popular", icon: <BsStarFill size={13} />, run: () => navigate("/browse?sort=Popular") },
      { id: "mylist", label: "My list", icon: <BsBookHalf size={14} />, run: () => navigate("/mylist") },
      { id: "history", label: "Watch history", icon: <BsClockHistory size={14} />, run: () => navigate("/history") },
      { id: "stats", label: "Stats & achievements", icon: <BsGraphUpArrow size={14} />, run: () => navigate("/stats") },
      { id: "surprise", label: "Surprise me", icon: <BsShuffle size={14} />, run: () => navigate("/surprise") },
    ],
    [navigate]
  );

  useEffect(() => {
    if (open) {
      setQuery("");
      setActive(0);
      setHistory(getSearchHistory());
      const t = window.setTimeout(() => inputRef.current?.focus(), 40);
      return () => window.clearTimeout(t);
    } else {
      stopVoice();
    }
  }, [open, stopVoice]);

  const itemCount = isSearching ? results.length + 1 : actions.length;

  useEffect(() => {
    setActive((prev) => (prev >= itemCount ? Math.max(0, itemCount - 1) : prev));
  }, [itemCount]);

  const selectResult = useCallback(
    (s: ShowSummary) => {
      pushSearchHistory(s.name);
      stopVoice();
      setOpen(false);
      navigate(`/anime/${s._id}`);
    },
    [navigate, setOpen, stopVoice]
  );

  const fullSearch = useCallback(() => {
    const trimmed = query.trim();
    if (!trimmed) return;
    pushSearchHistory(trimmed);
    stopVoice();
    setOpen(false);
    navigate(`/browse?q=${encodeURIComponent(trimmed)}`);
  }, [query, navigate, setOpen, stopVoice]);

  const selectIndex = useCallback(
    (idx: number) => {
      if (isSearching) {
        if (idx < results.length) selectResult(results[idx]);
        else fullSearch();
      } else {
        const a = actions[idx];
        if (a) {
          stopVoice();
          setOpen(false);
          a.run();
        }
      }
    },
    [isSearching, results, actions, selectResult, fullSearch, setOpen, stopVoice]
  );

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      // Keep native Enter/Space behavior on the voice/close/result buttons.
      if (e.key !== "Escape" && e.target !== inputRef.current) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActive((a) => Math.min(a + 1, itemCount - 1));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActive((a) => Math.max(a - 1, 0));
      } else if (e.key === "Enter") {
        e.preventDefault();
        selectIndex(active);
      } else if (e.key === "Escape") {
        setOpen(false);
      }
    },
    [itemCount, active, selectIndex, setOpen]
  );

  if (!open) return null;

  return (
    <div
      onClick={() => setOpen(false)}
      className="fixed inset-0 z-[90] flex items-start justify-center liquid-dialog-backdrop liquid-search-backdrop px-4 pt-[12vh]"
    >
      <div
        ref={trapRef}
        role="dialog"
        aria-modal="true"
        aria-label="Search and navigation"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
        className="glass-strong liquid-light liquid-search liquid-popover liquid-dialog w-full max-w-2xl outline-none"
      >
        {/* input */}
        <div className="flex shrink-0 items-center gap-2 border-b border-white/[0.12] px-4 py-3 sm:gap-3 sm:px-5">
          <BsSearch size={16} className="hidden shrink-0 text-[var(--ink-faint)] sm:block" />
          <input
            ref={inputRef}
            value={query}
            autoComplete="off"
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            placeholder="Search anime…"
            aria-label="Search anime and navigation"
            aria-activedescendant={isSearching ? `${listboxId}-option-${active}` : undefined}
            className="min-w-0 flex-1 bg-transparent text-[15px] sm:text-[16px] text-[var(--ink)] placeholder-[var(--ink-faint)] outline-none"
          />
          {voiceSupported && (
            <button
              type="button"
              data-testid="palette-voice-button"
              onClick={toggleVoice}
              aria-label={listening ? "Stop voice search" : "Voice search"}
              aria-pressed={listening}
              className={`press flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition ${
                listening
                  ? "animate-pulse bg-[var(--accent)]/30 text-white ring-2 ring-[var(--accent)]/60"
                  : "bg-white/[0.06] text-[var(--ink-soft)] hover:bg-white/10 hover:text-[var(--ink)]"
              }`}
            >
              {listening ? <BsMicMuteFill size={14} /> : <BsMicFill size={14} />}
            </button>
          )}
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-label="Close search"
            title="Close search (Esc)"
            className="material-inset press flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[var(--ink-soft)] transition hover:bg-white/15 hover:text-white"
          >
            <BsX size={21} />
          </button>
        </div>

        <div className="light-scroll min-h-0 max-h-[52vh] overflow-y-auto py-2">
          {!isSearching && (
            <>
              {history.length > 0 && (
                <div className="px-5 pb-3 pt-1">
                  <p className="mb-2 text-[11px] font-semibold uppercase tracking-[0.1em] text-[var(--ink-faint)]">
                    Recent
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {history.map((h) => (
                      <button
                        key={h}
                        onClick={() => {
                          setQuery(h);
                          setActive(0);
                        }}
                        className="press rounded-full bg-white/[0.05] px-3 py-1 text-[12px] text-[var(--ink-soft)] transition hover:bg-white/10 hover:text-[var(--ink)]"
                      >
                        {h}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <p className="px-5 pb-1 pt-1 text-[11px] font-semibold uppercase tracking-[0.1em] text-[var(--ink-faint)]">
                Jump to
              </p>
              {actions.map((a, i) => (
                <button
                  key={a.id}
                  onClick={() => selectIndex(i)}
                  onMouseEnter={() => setActive(i)}
                  data-active={i === active}
                  className={`flex w-full items-center gap-3 px-5 py-2.5 text-left transition ${
                    i === active ? "bg-white/[0.07]" : "hover:bg-white/[0.04]"
                  }`}
                >
                  <span
                    className={`flex h-8 w-8 items-center justify-center rounded-[10px] transition ${
                      i === active
                        ? "glass liquid-primary text-white"
                        : "bg-white/[0.06] text-[var(--ink-soft)]"
                    }`}
                  >
                    {a.icon}
                  </span>
                  <span className="flex-1 text-[13.5px] font-medium text-[var(--ink)]">
                    {a.label}
                  </span>
                  <BsArrowRight
                    size={12}
                    className={i === active ? "text-[var(--accent)]" : "text-[var(--ink-faint)]"}
                  />
                </button>
              ))}
            </>
          )}

          {isSearching && (
            <LiveSearchResults
              query={query}
              results={results}
              isUpdating={isUpdating}
              activeIndex={active}
              onActiveChange={setActive}
              onSelectShow={selectResult}
              onFullSearch={fullSearch}
              idPrefix={listboxId}
            />
          )}
        </div>
      </div>
    </div>
  );
};

export default CommandPalette;
