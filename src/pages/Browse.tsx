import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { BsChevronLeft, BsChevronRight, BsSliders, BsX } from "react-icons/bs";
import AnimeCard from "@/components/AnimeCard";
import { SmartFilterBar } from "@/components/DiscoveryControls";
import PageShell from "@/components/PageShell";
import { Card, Composer, GhostPill, PosterSkeleton, Segmented } from "@/components/ui";
import { createAbortController } from "@/lib/browserCompat";
import {
  ensureLocalIndexHydrated,
  matchLocalShows,
  mergeLiveSearchResults,
} from "@/lib/liveSearch";
import {
  applySmartFilters,
  buildTasteProfile,
  computeTasteMatch,
  DEFAULT_SMART_FILTERS,
  type SmartFilterState,
  type TasteShowLike,
} from "@/lib/tasteEngine";
import useUserList, { listIds } from "@/lib/userlist";
import {
  GENRES,
  SORTS,
  STUDIOS,
  TYPES,
  getShowSummaries,
  hydrateSearchIndexFromCache,
  searchShows,
  type LibraryShowSummary,
  type ShowSummary,
} from "@/server/allanime";

const LIMIT = 24;
const thisYear = new Date().getFullYear();
const YEARS = Array.from({ length: thisYear - 1990 + 1 }, (_, i) => thisYear - i);

/** a pill that can be toggled on/off, used in the filter panel */
const FilterPill: React.FC<{
  label: string;
  active: boolean;
  onClick: () => void;
  tone?: "glass" | "light";
}> = ({ label, active, onClick, tone = "glass" }) => (
  <button
    onClick={onClick}
    className={`press rounded-full px-3 py-1.5 text-[12px] font-medium transition ${
      tone === "glass"
        ? active
          ? "glass liquid-primary text-[var(--ink)]"
          : "glass-soft text-white/85 hover:bg-white/20 hover:text-white"
        : active
          ? "glass liquid-primary text-white"
          : "bg-white/[0.05] text-[var(--ink-soft)] hover:bg-white/10 hover:text-[var(--ink)]"
    }`}
  >
    {label}
  </button>
);

export default function Browse() {
  const { key: locationKey } = useLocation();
  const timer = useRef<number | undefined>(undefined);
  const [params, setParams] = useSearchParams();
  const [results, setResults] = useState<ShowSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadedQueryKey, setLoadedQueryKey] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [qInput, setQInput] = useState(params.get("q") ?? "");
  const [view, setView] = useState<"grid" | "list">("grid");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [smartFilters, setSmartFilters] = useState<SmartFilterState>(DEFAULT_SMART_FILTERS);
  const entries = useUserList((s) => s.entries);
  const listedIds = useMemo(() => listIds(entries), [entries]);
  const [libraryShows, setLibraryShows] = useState<Map<string, LibraryShowSummary>>(new Map());

  useEffect(() => {
    let alive = true;
    if (listedIds.length === 0) {
      setLibraryShows(new Map());
      return;
    }
    void getShowSummaries(listedIds.slice(0, 60), {
      cancelled: () => !alive,
    }).then((resolved) => {
      if (alive) setLibraryShows(resolved);
    });
    return () => {
      alive = false;
    };
  }, [listedIds]);

  const tasteProfile = useMemo(
    () => buildTasteProfile(entries, libraryShows as Map<string, TasteShowLike>),
    [entries, libraryShows]
  );

  const q = params.get("q") ?? "";
  const types = params.get("types") ?? "";
  const genres = params.get("genres") ?? "";
  const season = params.get("season") ?? "";
  const year = params.get("year") ?? "";
  const studio = params.get("studio") ?? "";
  const sort = params.get("sort") ?? "Popular";
  const page = Math.min(100, Math.max(1, Math.trunc(Number(params.get("page"))) || 1));

  const patch = useCallback(
    (updates: Record<string, string>) => {
      const next = new URLSearchParams(params);
      for (const [k, v] of Object.entries(updates)) {
        if (v) next.set(k, v);
        else next.delete(k);
      }
      if (!("page" in updates)) next.delete("page");
      setParams(next, { replace: false });
    },
    [params, setParams]
  );

  // Only a user edit schedules a URL write. Back/Forward and navigation
  // from the palette cancel pending edits, never enqueue another search.
  useLayoutEffect(() => {
    setQInput(q);
    return () => window.clearTimeout(timer.current);
  }, [locationKey, q]);

  const editQuery = (text: string) => {
    setQInput(text);
    window.clearTimeout(timer.current);
    if (text !== q) timer.current = window.setTimeout(() => patch({ q: text }), 140);
  };

  const currentQueryKey = JSON.stringify([q, types, genres, season, year, studio, sort, page]);

  useEffect(() => {
    let alive = true;
    const controller = createAbortController();
    setLoading(true);
    setError(false);
    searchShows(
      {
        query: q || undefined,
        types: types || undefined,
        genres: genres || undefined,
        season: season ? (season as "Winter" | "Spring" | "Summer" | "Fall") : undefined,
        year: year ? Number(year) : undefined,
        studios: studio || undefined,
        sortBy: sort,
        page,
        limit: LIMIT,
      },
      { signal: controller.signal }
    )
      .then((p) => {
        if (!alive) return;
        setResults(p.shows);
        setTotal(p.total);
        setLoadedQueryKey(currentQueryKey);
      })
      .catch(() => {
        if (!alive) return;
        setError(true);
        setLoadedQueryKey(currentQueryKey);
      })
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
      controller.abort();
    };
  }, [currentQueryKey, q, types, genres, season, year, studio, sort, page]);

  const totalPages = useMemo(
    () => Math.min(100, Math.max(1, Math.ceil(total / LIMIT))),
    [total]
  );

  const pageWindow = useMemo(() => {
    const start = Math.max(1, Math.min(page - 2, totalPages - 4));
    const end = Math.min(totalPages, start + 4);
    return Array.from({ length: end - start + 1 }, (_, i) => start + i);
  }, [page, totalPages]);

  const toggle = (key: "types" | "genres", value: string, current: string) => {
    const list = current ? current.split(",") : [];
    const next = list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
    patch({ [key]: next.join(",") });
  };

  const activeCount =
    (types ? types.split(",").length : 0) +
    (genres ? genres.split(",").length : 0) +
    (season ? 1 : 0) +
    (year ? 1 : 0) +
    (studio ? 1 : 0);

  const trimmedDraft = qInput.trim();
  const isDraftAhead = trimmedDraft !== q.trim();
  const instantLocalMatches = useMemo(() => {
    if (!trimmedDraft || page !== 1 || activeCount > 0) return [];
    ensureLocalIndexHydrated(hydrateSearchIndexFromCache);
    return matchLocalShows(trimmedDraft, LIMIT);
  }, [trimmedDraft, page, activeCount]);

  const isFetching = loading || loadedQueryKey !== currentQueryKey;

  // Keep instant local matches visible immediately while the user types or while
  // remote results load, avoiding skeleton wipes on every keystroke.
  const displayResults = useMemo(() => {
    if (trimmedDraft && (isDraftAhead || isFetching)) {
      if (instantLocalMatches.length > 0) {
        return isDraftAhead
          ? instantLocalMatches
          : mergeLiveSearchResults(instantLocalMatches, results, trimmedDraft, LIMIT);
      }
      if (results.length > 0 && isDraftAhead) {
        return results;
      }
    }
    return results;
  }, [trimmedDraft, isDraftAhead, isFetching, instantLocalMatches, results]);

  const visibleResults = useMemo(
    () => applySmartFilters(displayResults, smartFilters, entries),
    [displayResults, smartFilters, entries]
  );

  // Never flash empty state ("0 titles" / "No titles matched") while a query or
  // filter change is still in flight.
  const hasStaleFilterResults = loadedQueryKey !== currentQueryKey && !(trimmedDraft && instantLocalMatches.length > 0);
  const showSkeletons = isFetching && (visibleResults.length === 0 || hasStaleFilterResults);
  const isUpdatingInline = (isFetching || isDraftAhead) && !showSkeletons && visibleResults.length > 0;

  const clearAll = () => {
    setQInput("");
    setParams(new URLSearchParams({ sort }), { replace: false });
  };

  const filterPanel = (
    <>
      <div>
        <p className="mb-2.5 text-[11.5px] font-semibold uppercase tracking-[0.1em] text-white/50">
          Type
        </p>
        <div className="flex flex-wrap gap-1.5">
          {TYPES.map((t) => (
            <FilterPill
              key={t}
              label={t}
              active={types.split(",").includes(t)}
              onClick={() => toggle("types", t, types)}
            />
          ))}
        </div>
      </div>

      <div>
        <p className="mb-2.5 text-[11.5px] font-semibold uppercase tracking-[0.1em] text-white/50">
          Genre
        </p>
        <div className="flex flex-wrap gap-1.5">
          {GENRES.map((g) => (
            <FilterPill
              key={g}
              label={g}
              active={genres.split(",").includes(g)}
              onClick={() => toggle("genres", g, genres)}
            />
          ))}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-4">
        <div>
          <p className="mb-2.5 text-[11.5px] font-semibold uppercase tracking-[0.1em] text-white/50">
            Season
          </p>
          <div className="flex flex-wrap gap-1.5">
            {["Winter", "Spring", "Summer", "Fall"].map((s) => (
              <FilterPill
                key={s}
                label={s}
                active={season === s}
                onClick={() => patch({ season: season === s ? "" : s })}
              />
            ))}
          </div>
        </div>
        <div>
          <p className="mb-2.5 text-[11.5px] font-semibold uppercase tracking-[0.1em] text-white/50">
            Year
          </p>
          <div className="no-scrollbar flex max-h-[92px] flex-wrap gap-1.5 overflow-y-auto overscroll-contain">
            {YEARS.slice(0, 24).map((y) => (
              <FilterPill
                key={y}
                label={String(y)}
                active={year === String(y)}
                onClick={() => patch({ year: year === String(y) ? "" : String(y) })}
              />
            ))}
          </div>
        </div>
      </div>

      <div>
        <p className="mb-2.5 text-[11.5px] font-semibold uppercase tracking-[0.1em] text-white/50">
          Studio
        </p>
        <div className="no-scrollbar flex max-h-[92px] flex-wrap gap-1.5 overflow-y-auto overscroll-contain">
          {STUDIOS.map((s) => (
            <FilterPill
              key={s}
              label={s}
              active={studio === s}
              onClick={() => patch({ studio: studio === s ? "" : s })}
            />
          ))}
        </div>
      </div>
    </>
  );

  return (
    <PageShell
      eyebrow="Catalog"
      title="Browse"
      subtitle={
        showSkeletons
          ? "Searching the catalog…"
          : isUpdatingInline
            ? `${displayResults.length.toLocaleString()} titles · Updating…`
            : `${total.toLocaleString()} ${total === 1 ? "title" : "titles"}${
                activeCount ? ` · ${activeCount} ${activeCount === 1 ? "filter" : "filters"} active` : ""
              }`
      }
      action={
        <div className="flex items-center gap-2">
          {activeCount > 0 && (
            <GhostPill onClick={clearAll}>
              <BsX size={12} />
              Clear
            </GhostPill>
          )}
          <Segmented
            segments={[
              { id: "grid" as const, label: "Grid" },
              { id: "list" as const, label: "List" },
            ]}
            value={view}
            onChange={setView}
          />
        </div>
      }
    >
      <div data-tour="browse-search">
        <Composer
          value={qInput}
          onChange={editQuery}
          onSubmit={() => { window.clearTimeout(timer.current); if (q !== qInput) patch({ q: qInput }); }}
          placeholder="Search by title, or pick filters below"
          className="mb-5 max-w-2xl"
        />
      </div>

      <div className="grid gap-6 lg:grid-cols-[300px_minmax(0,1fr)]">
        {/* filters */}
        <aside className="lg:sticky lg:top-24 lg:self-start">
          <button
            data-tour="browse-filters-toggle"
            onClick={() => setFiltersOpen((o) => !o)}
            className="glass mb-3 flex w-full items-center justify-between rounded-[20px] px-4 py-3 text-[13px] font-semibold text-white lg:hidden"
          >
            <span className="flex items-center gap-2">
              <BsSliders size={13} />
              Filters
              {activeCount > 0 && <span className="chip">{activeCount}</span>}
            </span>
            <span className="text-white/60">{filtersOpen ? "▲" : "▼"}</span>
          </button>

          <div
            data-tour="browse-filters"
            className={`material-panel space-y-6 rounded-[24px] p-5 ${
              filtersOpen ? "block" : "hidden lg:block"
            }`}
          >
            <div className="flex items-center justify-between">
              <p className="text-[14px] font-semibold text-white">Filters</p>
              {activeCount > 0 && (
                <button
                  onClick={clearAll}
                  className="text-[11.5px] font-medium text-white/55 transition hover:text-white"
                >
                  Reset
                </button>
              )}
            </div>
            {filterPanel}
          </div>
        </aside>

        {/* results */}
        <div className="min-w-0">
          <div data-tour="browse-sorts" className="no-scrollbar mb-3 flex gap-1.5 overflow-x-auto overscroll-x-contain pb-1">
            {SORTS.map((s) => (
              <FilterPill
                key={s.value}
                label={s.label}
                active={sort === s.value}
                onClick={() => patch({ sort: s.value })}
              />
            ))}
          </div>

          <SmartFilterBar
            filters={smartFilters}
            onChange={setSmartFilters}
            className="mb-4"
          />

          {showSkeletons ? (
            <div
              className={
                view === "grid"
                  ? "grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5"
                  : "space-y-3"
              }
            >
              {Array.from({ length: 15 }).map((_, i) => (
                <PosterSkeleton key={i} />
              ))}
            </div>
          ) : error && displayResults.length === 0 ? (
            <Card>
              <p className="py-10 text-center text-[13.5px] text-[var(--ink-soft)]">
                The catalog didn't respond. It may be rate-limiting — try again shortly.
              </p>
            </Card>
          ) : visibleResults.length === 0 ? (
            <Card>
              <p className="py-10 text-center text-[13.5px] text-[var(--ink-soft)]">
                No titles matched. Try loosening a filter.
              </p>
            </Card>
          ) : view === "grid" ? (
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5">
              {visibleResults.map((s, idx) => {
                const enriched: TasteShowLike = {
                  ...s,
                  genres: genres ? genres.split(",") : undefined,
                  studios: studio ? [studio] : undefined,
                };
                const match = computeTasteMatch(enriched, tasteProfile);
                return (
                  <AnimeCard
                    key={s._id}
                    show={s}
                    priority={idx < 8}
                    tasteMatch={match?.percent ?? null}
                  />
                );
              })}
            </div>
          ) : (
            <Card flush>
              <div className="px-2 py-2">
                {visibleResults.map((s) => (
                  <Link
                    key={s._id}
                    to={`/anime/${s._id}`}
                    className="flex items-center gap-3.5 rounded-[18px] px-3 py-2.5 transition hover:bg-white/[0.04]"
                  >
                    <img
                      src={s.thumbnail ?? undefined}
                      alt=""
                      loading="lazy"
                      decoding="async"
                      className="h-[66px] w-[46px] shrink-0 rounded-[12px] object-cover"
                    />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[13.5px] font-semibold tracking-[-0.01em] text-[var(--ink)]">
                        {s.name}
                      </p>
                      <p className="mt-0.5 truncate text-[12px] text-[var(--ink-soft)]">
                        {[s.type ?? "TV", s.episodeCount ? `${s.episodeCount} eps` : null, s.status]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                    </div>
                    {typeof s.score === "number" && s.score > 0 && (
                      <span className="chip-dark shrink-0">★ {s.score.toFixed(1)}</span>
                    )}
                  </Link>
                ))}
              </div>
            </Card>
          )}

          {/* pagination */}
          {!loading && totalPages > 1 && (
            <div className="mt-8 flex items-center justify-center gap-1.5">
              <button
                disabled={page === 1}
                onClick={() => patch({ page: String(page - 1) })}
                className="glass press flex h-9 w-9 items-center justify-center rounded-full text-white/80 transition hover:bg-white/20 disabled:opacity-30"
                aria-label="Previous page"
              >
                <BsChevronLeft size={13} />
              </button>
              {pageWindow.map((p) => (
                <button
                  key={p}
                  onClick={() => patch({ page: String(p) })}
                  className={`press tnum flex h-9 w-9 items-center justify-center rounded-full text-[12.5px] font-semibold transition ${
                    p === page
                      ? "glass liquid-primary text-[var(--ink)]"
                      : "glass text-white/70 hover:bg-white/20 hover:text-white"
                  }`}
                >
                  {p}
                </button>
              ))}
              <button
                disabled={page === totalPages}
                onClick={() => patch({ page: String(page + 1) })}
                className="glass press flex h-9 w-9 items-center justify-center rounded-full text-white/80 transition hover:bg-white/20 disabled:opacity-30"
                aria-label="Next page"
              >
                <BsChevronRight size={13} />
              </button>
            </div>
          )}
        </div>
      </div>
    </PageShell>
  );
}
