import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import AnimeCard from "@/components/AnimeCard";
import PageShell from "@/components/PageShell";
import { BlackPill, Card, EmptyState, IconBadge, Panel, PosterSkeleton, Segmented } from "@/components/ui";
import { BsBookmarkHeartFill, BsCalendarWeek, BsCheckLg, BsClock, BsFillPlayFill, BsGraphUpArrow, BsPlusLg } from "react-icons/bs";
import { getShow, type ShowSummary } from "@/server/allanime";
import useUserList, { STATUS_META, getEntry, listIds, type ListStatus } from "@/lib/userlist";
import { mapInBatches } from "@/lib/batches";

type Tab = "all" | ListStatus;

const TABS: { id: Tab; label: string }[] = [
  { id: "all", label: "All" },
  { id: "watching", label: "Watching" },
  { id: "plan", label: "Plan" },
  { id: "completed", label: "Done" },
  { id: "hold", label: "Hold" },
  { id: "dropped", label: "Dropped" },
];

export default function MyListPage() {
  const entries = useUserList((s) => s.entries);
  const watched = useUserList((s) => s.watched);
  const [retry, setRetry] = useState(0);
  const [failed, setFailed] = useState<string[]>([]);
  const [tab, setTab] = useState<Tab>("all");
  const [shows, setShows] = useState<Map<string, ShowSummary>>(new Map());

  const listedIds = useMemo(() => listIds(entries), [entries]);

  useEffect(() => {
    let alive = true;
    if (listedIds.length === 0) return;
    setFailed([]);
    mapInBatches(
      listedIds,
      async (id) => [id, await getShow(id).catch(() => null)] as const,
      () => !alive
    ).then((list) => {
      if (!alive) return;
      const map = new Map<string, ShowSummary>();
      const missing = [];
      for (const [id, show] of list) {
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

  const filtered = useMemo(
    () =>
      listedIds.filter((id) => {
        const status = getEntry(entries, id)?.status ?? null;
        return tab === "all" || status === tab;
      }),
    [listedIds, entries, tab]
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
          <Link
            data-tour="mylist-following"
            to="/schedule?scope=following"
            className="glass press inline-flex h-10 items-center gap-1.5 rounded-full px-4 text-[12.5px] font-semibold text-white/90 transition hover:bg-white/20 hover:text-white"
          >
            <BsCalendarWeek size={12} />
            Following schedule
          </Link>
        </div>
      }
    >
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

      <div data-tour="mylist-tabs" className="mb-6 flex flex-wrap items-center gap-2">
        <div className="no-scrollbar min-w-0 max-w-full overflow-x-auto [mask-image:linear-gradient(to_right,black_88%,transparent)]">
          <Segmented
            className="w-max"
            segments={TABS}
            value={tab}
            onChange={setTab}
          />
        </div>
        <span className="text-[12.5px] text-white/50">
          {counts[tab] ?? 0} title{(counts[tab] ?? 0) === 1 ? "" : "s"}
        </span>
      </div>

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
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
          {filtered.map((id) => {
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
                <AnimeCard show={s} />
                {entry?.status && (
                  <span className="media-badge absolute left-2 top-2 rounded-full px-2 py-0.5 text-[10px] font-semibold text-white">
                    {STATUS_META[entry.status].label}
                  </span>
                )}
                {typeof entry?.rating === "number" && (
                  <span className="media-badge absolute bottom-16 left-2 rounded-full px-2 py-0.5 text-[10px] font-semibold text-white">
                    ★ {entry.rating}/10
                  </span>
                )}
              </div>
            );
          })}
        </div>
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
    </PageShell>
  );
}
