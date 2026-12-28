import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { LiveSearchResults } from "@/components/LiveSearchResults";
import { Composer } from "@/components/ui";
import { useLiveSearch } from "@/hooks/useLiveSearch";
import { pushSearchHistory } from "@/lib/liveSearch";
import type { ShowSummary } from "@/server/allanime";

export default function HomeHeroSearch() {
  const navigate = useNavigate();
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listboxId = useId();
  const [query, setQuery] = useState("");
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [active, setActive] = useState(-1);

  const trimmed = query.trim();
  const showDropdown = dropdownOpen && trimmed.length > 0;

  const { results, isUpdating } = useLiveSearch({
    query,
    enabled: showDropdown,
    limit: 7,
    debounceMs: 135,
  });

  // Total selectable rows = results + "Search the full catalog" footer
  const itemCount = results.length + 1;

  // Clamp active index if result count shrinks while navigating
  useEffect(() => {
    setActive((prev) => (prev >= itemCount ? itemCount - 1 : prev));
  }, [itemCount]);

  // Close on outside click/tap
  useEffect(() => {
    if (!showDropdown) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setDropdownOpen(false);
        setActive(-1);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [showDropdown]);

  const selectShow = useCallback(
    (show: ShowSummary) => {
      pushSearchHistory(show.name);
      setDropdownOpen(false);
      setActive(-1);
      navigate(`/anime/${show._id}`);
    },
    [navigate]
  );

  const fullSearch = useCallback(() => {
    const q = query.trim();
    setDropdownOpen(false);
    setActive(-1);
    if (q) {
      pushSearchHistory(q);
      navigate(`/browse?q=${encodeURIComponent(q)}`);
    } else {
      navigate("/surprise");
    }
  }, [query, navigate]);

  const handleChange = (next: string) => {
    setQuery(next);
    setActive(-1);
    setDropdownOpen(next.trim().length > 0);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!showDropdown) {
      if (e.key === "ArrowDown" && trimmed.length > 0) {
        e.preventDefault();
        setDropdownOpen(true);
        setActive(0);
      }
      return;
    }

    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((prev) => (prev + 1 >= itemCount ? 0 : prev + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((prev) => (prev <= 0 ? itemCount - 1 : prev - 1));
    } else if (e.key === "Escape") {
      e.preventDefault();
      setDropdownOpen(false);
      setActive(-1);
    } else if (e.key === "Enter" && active >= 0) {
      e.preventDefault();
      if (active < results.length) {
        selectShow(results[active]);
      } else {
        fullSearch();
      }
    }
  };

  const activeDescendant =
    showDropdown && active >= 0 ? `${listboxId}-option-${active}` : undefined;

  return (
    <div
      ref={containerRef}
      data-tour="home-search"
      className="home-hero__composer relative z-30 mx-auto w-full rounded-full"
    >
      <Composer
        value={query}
        onChange={handleChange}
        onSubmit={fullSearch}
        placeholder="Search anime titles…"
        inputRef={inputRef}
        inputRole="combobox"
        ariaExpanded={showDropdown}
        ariaControls={showDropdown ? listboxId : undefined}
        ariaActiveDescendant={activeDescendant}
        onFocus={() => {
          if (trimmed.length > 0) setDropdownOpen(true);
        }}
        onKeyDown={handleKeyDown}
      />

      {showDropdown && (
        <div
          id={listboxId}
          data-testid="home-live-search-dropdown"
          className="glass-strong liquid-light liquid-search liquid-popover absolute left-0 right-0 top-full z-40 mt-2.5 overflow-hidden rounded-[24px] bg-[#0c1a2b]/88 text-left shadow-2xl"
        >
          <div className="light-scroll max-h-[55vh] overflow-y-auto py-1.5">
            <LiveSearchResults
              query={query}
              results={results}
              isUpdating={isUpdating}
              activeIndex={active}
              onActiveChange={setActive}
              onSelectShow={selectShow}
              onFullSearch={fullSearch}
              idPrefix={listboxId}
            />
          </div>
        </div>
      )}
    </div>
  );
}
