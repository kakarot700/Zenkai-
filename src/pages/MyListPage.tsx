import { Suspense, lazy, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import AnimeCard from "@/components/AnimeCard";
import PageShell from "@/components/PageShell";
import { BlackPill, Card, Composer, EmptyState, IconBadge, Panel, PosterSkeleton, Segmented } from "@/components/ui";
import {
  BsArrowRepeat,
  BsBookmarkHeartFill,
  BsCalendarWeek,
  BsCheckLg,
  BsClock,
  BsCloudArrowDown,
  BsFillPlayFill,
  BsGraphUpArrow,
  BsGrid3X3GapFill,
  BsJournalText,
  BsPencilSquare,
  BsPlusLg,
  BsTagsFill,
} from "react-icons/bs";
import { getShowSummaries, type LibraryShowSummary } from "@/server/allanime";
import useUserList, { STATUS_META, getEntry, listIds } from "@/lib/userlist";
import { collectAllTags, filterAndSortMyList, type MyListSort, type MyListTab } from "@/lib/myListUtils";
import type { ShareCardMode } from "@/components/ShareCardModal";

const SyncImportPanel = lazy(() => import("@/components/SyncImportPanel"));
const MyListItemModal = lazy(() => import("@/components/MyListItemModal"));
const ShareCardModal = lazy(() => import("@/components/ShareCardModal"));

type Tab = MyListTab;

const SORT_OPTIONS: { id: MyListSort; label: string }[] = [
  { id: "updated", label: "Recently updated" },
  { id: "rating", label: "Highest rated" },
  { id: "unwatched", label: "Unwatched eps" },
  { id: "title", label: "Title A–Z" },
];

const TABS: { id: Tab; label: string }[] = [
  { id: "all", label: "All" },
  { id: "watching", label: "Watching" },
  { id: "plan", label: "Plan" },
  { id: "completed", label: "Done" },
  { id: "hold", label: "Hold" },
  { id: "dropped", label: "Dropped" },
];

const INITIAL_VISIBLE_CARDS = 24;
const CARD_BATCH_SIZE = 24;

export default function MyListPage() {
  const entries = useUserList((s) => s.entries);
  const watched = useUserList((s) => s.watched);
  const [retry, setRetry] = useState(0);
  const [failed, setFailed] = useState<string[]>([]);
  const [tab, setTab] = useState<Tab>("all");
  const [showSyncImport, setShowSyncImport] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [sortBy, setSortBy] = useState<MyListSort>("updated");
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [editingItem, setEditingItem] = useState<{ id: string; title: string; cover: string | null } | null>(null);
  const [shareModalMode, setShareModalMode] = useState<ShareCardMode | null>(null);
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_CARDS);
  const [shows, setShows] = useState<Map<string, LibraryShowSummary>>(new Map());

  useEffect(() => {
    setVisibleCount(INITIAL_VISIBLE_CARDS);
  }, [tab, searchQuery, sortBy, tagFilter]);

  const listedIds = useMemo(() => listIds(entries), [entries]);

  useEffect(() => {
    let alive = true;
    if (listedIds.length === 0) {
      setShows(new Map());
      setFailed([]);
      return;
    }
    setFailed([]);
    void getShowSummaries(listedIds, {
      cancelled: () => !alive,
      onBatch: (batch) => {
        if (!alive || batch.size === 0) return;
        setShows((prev) => {
          const next = new Map(prev);
          batch.forEach((show, id) => next.set(id, show));
          return next;
        });
      },
    }).then((resolved) => {
      if (!alive) return;
      const map = new Map<string, LibraryShowSummary>();
      const missing: string[] = [];
      for (const id of listedIds) {
        const show = resolved.get(id);
        if (show) map.set(id, show);
        else missing.push(id);
      }
      setShows(map);
      setFailed(missing);
    });
    return () => {
      alive = false;
    };
  }, [listedIds, retry]);

  const allTags = useMemo(() => collectAllTags(entries), [entries]);

  const filtered = useMemo(
    () =>
      filterAndSortMyList({
        ids: listedIds,
        entries,
        shows,
        watched,
        tab,
        query: searchQuery,
        tagFilter,
        sortBy,
      }),
    [listedIds, entries, shows, watched, tab, searchQuery, tagFilter, sortBy]
  );

  const totalWatchedEps = useMemo(
    () => Object.values(watched).reduce((acc, list) => acc + list.length, 0),
    [watched]
  );

  const counts = useMemo(() => {
    const c: Record<string, number> = { all: listedIds.length };
    for (const id of listedIds) {
      const s = getEntry(entries, id)?.status;
      if (s) c[s] = (c[s] ?? 0) + 1;
    }
    return c;
  }, [listedIds, entries]);

  return (
    <PageShell
      eyebrow="Your library"
      title="My List"
      subtitle="Everything you've saved, kept on this device."
      width="wide"
      action={
        <div className="flex flex-wrap items-center gap-2">
          <Link
            to="/browse"
            className="glass liquid-primary press inline-flex h-10 items-center gap-1.5 rounded-full px-4 text-[12.5px] font-semibold text-[var(--ink)]"
          >
            <BsPlusLg size={12} />
            Add anime
          </Link>
          <button
            type="button"
            data-testid="mylist-open-share-btn"
            onClick={() => setShareModalMode("grid3x3")}
            className="glass press inline-flex h-10 items-center gap-1.5 rounded-full px-4 text-[12.5px] font-semibold text-white/90 transition hover:bg-white/20 hover:text-white"
          >
            <BsGrid3X3GapFill size={12} />
            3×3 & Wrapped
          </button>
          <Link
            data-tour="mylist-following"
            to="/schedule?scope=following"
            className="glass press inline-flex h-10 items-center gap-1.5 rounded-full px-4 text-[12.5px] font-semibold text-white/90 transition hover:bg-white/20 hover:text-white"
          >
            <BsCalendarWeek size={12} />
            Following schedule
          </Link>
          <Link
            to="/downloads"
            className="glass press inline-flex h-10 items-center gap-1.5 rounded-full px-4 text-[12.5px] font-semibold text-white/90 transition hover:bg-white/20 hover:text-white"
          >
            <BsCloudArrowDown size={13} />
            Offline Vault
          </Link>
          <button
            type="button"
            data-testid="mylist-sync-import-btn"
            onClick={() => setShowSyncImport((open) => !open)}
            className="glass press inline-flex h-10 items-center gap-1.5 rounded-full px-4 text-[12.5px] font-semibold text-white/90 transition hover:bg-white/20 hover:text-white"
          >
            <BsArrowRepeat size={13} />
            Sync &amp; Import
          </button>
        </div>
      }
    >
      {showSyncImport && (
        <div className="mb-6">
          <Suspense fallback={null}>
            <SyncImportPanel compact />
          </Suspense>
        </div>
      )}
      {/* summary panels */}
      <section data-tour="mylist-summary" className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Panel
          icon={<BsBookmarkHeartFill size={13} />}
          label="Titles"
          value={listedIds.length}
          meta="Saved to your list"
        />
        <Panel
          icon={<BsFillPlayFill size={13} />}
          label="Episodes"
          value={totalWatchedEps}
          meta="Watched on this device"
        />
        <Panel
          icon={<BsCheckLg size={13} />}
          label="Finished"
          value={counts.completed ?? 0}
          meta="Completed titles"
        />
        <Panel
          icon={<BsGraphUpArrow size={13} />}
          label="In progress"
          value={counts.watching ?? 0}
          meta="Currently watching"
        />
      </section>

      <div data-tour="mylist-tabs" className="mb-4 flex flex-wrap items-center gap-2">
        <div className="no-scrollbar min-w-0 max-w-full overflow-x-auto [mask-image:linear-gradient(to_right,black_88%,transparent)]">
          <Segmented
            className="w-max"
            segments={TABS}
            value={tab}
            onChange={setTab}
          />
        </div>
        <span className="text-[12.5px] text-white/50">
          {filtered.length} title{filtered.length === 1 ? "" : "s"}
        </span>
      </div>

      {/* In-list search, sort & custom collection tag filters */}
      {listedIds.length > 0 && (
        <div className="mb-6 space-y-3" data-testid="mylist-power-controls">
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
            <Composer
              value={searchQuery}
              onChange={setSearchQuery}
              onSubmit={() => undefined}
              placeholder="Search your list by title, tag, or note…"
              className="flex-1"
            />
            <div className="no-scrollbar flex shrink-0 items-center gap-1.5 overflow-x-auto pb-0.5">
              {SORT_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={sortBy === opt.id}
                  onClick={() => setSortBy(opt.id)}
                  className={`press shrink-0 rounded-full px-3 py-1.5 text-[12px] font-medium transition ${
                    sortBy === opt.id
                      ? "glass liquid-primary text-[var(--ink)]"
                      : "glass-soft text-white/80 hover:bg-white/18 hover:text-white"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {allTags.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5" data-testid="mylist-tag-filters">
              <span className="inline-flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wider text-white/45">
                <BsTagsFill size={10} />
                Tags:
              </span>
              <button
                type="button"
                onClick={() => setTagFilter(null)}
                className={`press rounded-full px-2.5 py-1 text-[11.5px] font-medium transition ${
                  tagFilter === null
                    ? "glass liquid-primary text-[var(--ink)]"
                    : "glass-soft text-white/75 hover:bg-white/15"
                }`}
              >
                All
              </button>
              {allTags.map((t) => (
                <button
                  key={t.tag}
                  type="button"
                  onClick={() => setTagFilter(tagFilter === t.tag ? null : t.tag)}
                  className={`press rounded-full px-2.5 py-1 text-[11.5px] font-medium transition ${
                    tagFilter === t.tag
                      ? "glass liquid-primary text-[var(--ink)]"
                      : "glass-soft text-white/75 hover:bg-white/15"
                  }`}
                >
                  {t.tag} ({t.count})
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {filtered.length === 0 ? (
        <EmptyState
          title={tab === "all" ? "Nothing here yet" : `No ${tab} titles`}
          description="Open any anime and tap “Add to My List” to start tracking it. Ratings, progress and status are saved in this browser."
          action={
            <Link to="/browse">
              <BlackPill className="glass liquid-primary text-[var(--ink)] hover:bg-white/15">
                Browse anime
              </BlackPill>
            </Link>
          }
        />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
            {filtered.slice(0, visibleCount).map((id, idx) => {
              const s = shows.get(id);
              const entry = getEntry(entries, id);
              if (failed.includes(id)) return (
                <Card key={id} title="Title unavailable" meta={id}>
                  <p className="mb-2 text-sm">Your saved entry is still here.</p>
                  <BlackPill onClick={() => setRetry((n) => n + 1)}>Retry</BlackPill>
                </Card>
              );
              if (!s) return <PosterSkeleton key={id} />;
              return (
                <div key={id} className="relative">
                  <AnimeCard show={s} priority={idx < 4} />
                  {entry?.status && (
                    <span className="media-badge absolute left-2 top-2 rounded-full px-2 py-0.5 text-[10px] font-semibold text-white">
                      {STATUS_META[entry.status].label}
                    </span>
                  )}
                  <button
                    type="button"
                    aria-label={`Edit tags, rewatch & notes for ${s.name}`}
                    title="Edit tags, rewatch counter & notes"
                    onClick={(ev) => {
                      ev.preventDefault();
                      ev.stopPropagation();
                      setEditingItem({ id, title: s.name, cover: s.thumbnail });
                    }}
                    className="press media-badge absolute right-2 top-10 flex h-7 w-7 items-center justify-center rounded-full text-white/90 transition hover:bg-white/25"
                  >
                    <BsPencilSquare size={11} />
                  </button>
                  <div className="pointer-events-none absolute bottom-16 left-2 right-2 flex flex-wrap items-center gap-1">
                    {typeof entry?.rating === "number" && (
                      <span className="media-badge rounded-full px-2 py-0.5 text-[10px] font-semibold text-white">
                        ★ {entry.rating}/10
                      </span>
                    )}
                    {typeof entry?.rewatchCount === "number" && entry.rewatchCount > 0 && (
                      <span className="media-badge inline-flex items-center gap-0.5 rounded-full px-2 py-0.5 text-[10px] font-semibold text-[#9eeeff]">
                        <BsArrowRepeat size={9} />
                        {entry.rewatchCount}x
                      </span>
                    )}
                    {entry?.notes && (
                      <span className="media-badge inline-flex items-center rounded-full px-1.5 py-0.5 text-[10px] text-amber-200">
                        <BsJournalText size={9} />
                      </span>
                    )}
                    {(entry?.tags ?? []).slice(0, 2).map((tg) => (
                      <span
                        key={tg}
                        className="media-badge max-w-[92px] truncate rounded-full px-2 py-0.5 text-[9.5px] font-semibold text-white/90"
                      >
                        {tg}
                      </span>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
          {filtered.length > visibleCount && (
            <div className="mt-6 flex justify-center">
              <BlackPill onClick={() => setVisibleCount((c) => c + CARD_BATCH_SIZE)}>
                Show more ({filtered.length - visibleCount} remaining)
              </BlackPill>
            </div>
          )}
        </>
      )}

      {listedIds.length > 0 && (
        <Card
          className="mt-8"
          title="Keep going"
          meta="Jump back into the series you were watching"
          badge={<IconBadge tone="ink"><BsClock size={13} /></IconBadge>}
        >
          <div className="flex flex-wrap gap-2">
            {listedIds.slice(0, 8).map((id) => (
              <Link key={id} to={`/anime/${id}`} className="press">
                <span className="chip-dark">{shows.get(id)?.name ?? (failed.includes(id) ? id : "Loading…")}</span>
              </Link>
            ))}
          </div>
        </Card>
      )}
      {editingItem && (
        <Suspense fallback={null}>
          <MyListItemModal item={editingItem} onClose={() => setEditingItem(null)} />
        </Suspense>
      )}

      {shareModalMode && (
        <Suspense fallback={null}>
          <ShareCardModal
            open={Boolean(shareModalMode)}
            initialMode={shareModalMode}
            shows={shows}
            onClose={() => setShareModalMode(null)}
          />
        </Suspense>
      )}
    </PageShell>
  );
}
