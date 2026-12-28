import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
  BsArrowRepeat,
  BsArrowRight,
  BsBellFill,
  BsCalendarEvent,
  BsCalendarWeek,
  BsChevronDown,
  BsClock,
  BsLightningChargeFill,
  BsSearch,
  BsStars,
  BsStarFill,
  BsX,
} from "react-icons/bs";
import Img from "@/components/Img";
import PageShell from "@/components/PageShell";
import RelativeAiringLabel from "@/components/RelativeAiringLabel";
import RemindButton from "@/components/RemindButton";
import {
  BlackPill,
  Card,
  EmptyState,
  GhostPill,
  Panel,
  Segmented,
} from "@/components/ui";
import { AnimeIndex } from "@/lib/animeIdentity";
import useNotifications from "@/lib/notifications";
import useUserList, { STATUS_META, getEntry, listIds, type ListStatus } from "@/lib/userlist";
import { getShowSummaries } from "@/server/allanime";
import { getWatchProgress } from "@/server/stream";
import {
  buildScheduleDays,
  formatBroadcastTime,
  formatReleaseWindow,
  getLocalTimezoneLabel,
  getUpcomingAnime,
  getUpcomingSeasonTabs,
  getWeeklySchedule,
  localDateKey,
  resolveAnimeId,
  type AiringRelativeState,
  type ScheduleDay,
  type ScheduleItem,
  type UpcomingAnime,
  type UpcomingFormatFilter,
} from "@/server/schedule";
import { useBoundaryNowSec } from "@/hooks/useBoundaryNowSec";

type ScheduleTab = "simulcast" | "upcoming";
type SimulcastScope = "all" | "following";

const FORMAT_OPTIONS: { id: UpcomingFormatFilter; label: string }[] = [
  { id: "ALL", label: "All formats" },
  { id: "TV", label: "TV" },
  { id: "MOVIE", label: "Movies" },
  { id: "OVA_ONA", label: "ONA · OVA" },
];

export default function SchedulePage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const initialTab: ScheduleTab =
    searchParams.get("tab") === "upcoming" ? "upcoming" : "simulcast";
  const initialDay = Math.min(6, Math.max(0, Math.trunc(Number(searchParams.get("day"))) || 0));

  const [tab, setTab] = useState<ScheduleTab>(initialTab);
  const [dayIndex, setDayIndex] = useState<number>(initialDay);
  const [scope, setScope] = useState<SimulcastScope>(
    searchParams.get("scope") === "following" ? "following" : "all"
  );
  const [query, setQuery] = useState("");
  const [showEarlierToday, setShowEarlierToday] = useState(true);

  /* Keep state synchronized when navigating between /schedule and /schedule?tab=upcoming */
  useEffect(() => {
    const nextTab: ScheduleTab =
      searchParams.get("tab") === "upcoming" ? "upcoming" : "simulcast";
    const nextDay = Math.min(6, Math.max(0, Math.trunc(Number(searchParams.get("day"))) || 0));
    const nextScope: SimulcastScope =
      searchParams.get("scope") === "following" ? "following" : "all";
    setTab(nextTab);
    setDayIndex(nextDay);
    setScope(nextScope);
  }, [searchParams]);

  const [scheduleItems, setScheduleItems] = useState<ScheduleItem[]>([]);
  const [scheduleLoading, setScheduleLoading] = useState(true);
  const [scheduleError, setScheduleError] = useState(false);
  const [fromCache, setFromCache] = useState(false);

  // +120s matches `nextAiringGlobal`/`nextToday` cutoffs; +24m intentionally matches
  // `todayUpcoming`/`todayAiredEarlier` (full episode broadcast window) rather than Home's 15m cutoff.
  const scheduleBoundaries = useMemo(
    () => scheduleItems.flatMap((slot) => [slot.airingAt + 120, slot.airingAt + 24 * 60]),
    [scheduleItems]
  );
  const nowSec = useBoundaryNowSec(scheduleBoundaries);
  const dayStart = new Date(nowSec * 1000).setHours(0, 0, 0, 0);
  const seasonTabs = useMemo(() => getUpcomingSeasonTabs(new Date(dayStart)), [dayStart]);
  const [seasonTabId, setSeasonTabId] = useState<string>("ALL");
  const [formatFilter, setFormatFilter] = useState<UpcomingFormatFilter>("ALL");
  const [upcomingItems, setUpcomingItems] = useState<UpcomingAnime[]>([]);
  const [upcomingLoading, setUpcomingLoading] = useState(false);
  const [upcomingError, setUpcomingError] = useState(false);
  const [upcomingCached, setUpcomingCached] = useState(false);

  const [resolvingKey, setResolvingKey] = useState<string | null>(null);

  const remindersMap = useNotifications((s) => s.reminders);
  const entries = useUserList((s) => s.entries);
  const [cwList] = useState(getWatchProgress);

  const days = useMemo(() => buildScheduleDays(new Date(dayStart)), [dayStart]);
  const tzLabel = useMemo(() => getLocalTimezoneLabel(), []);

  const [weeklyRetry, retryWeekly] = useState(0);
  const [upcomingRetry, retryUpcoming] = useState(0);
  const [catalogFallback, setCatalogFallback] = useState(false);
  useEffect(() => {
    let alive = true;
    setScheduleLoading(true);
    setScheduleError(false);
    getWeeklySchedule({ force: weeklyRetry > 0 })
      .then((res) => {
        if (!alive) return;
        setScheduleItems(res.items);
        setFromCache(res.fromCache);
        setCatalogFallback(res.source === "catalog");
      })
      .catch(() => {
        if (alive) setScheduleError(true);
      })
      .finally(() => {
        if (alive) setScheduleLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [dayStart, weeklyRetry]);

  const activeSeasonOpt = useMemo(
    () => seasonTabs.find((s) => s.id === seasonTabId) ?? seasonTabs[0],
    [seasonTabs, seasonTabId]
  );

  useEffect(() => {
      if (tab !== "upcoming") return;
      let alive = true;
      setUpcomingLoading(true);
      setUpcomingError(false);
      getUpcomingAnime({
        season: activeSeasonOpt.season,
        year: activeSeasonOpt.year,
        format: formatFilter,
        force: upcomingRetry > 0,
      })
        .then((res) => {
          if (!alive) return;
          setUpcomingItems(res.items);
          setUpcomingCached(res.fromCache);
        })
        .catch(() => {
          if (alive) setUpcomingError(true);
        })
        .finally(() => {
          if (alive) setUpcomingLoading(false);
        });
      return () => {
        alive = false;
      };
  }, [tab, activeSeasonOpt, formatFilter, upcomingRetry]);

  const switchTab = (next: ScheduleTab) => {
    setTab(next);
    const params = new URLSearchParams(searchParams);
    if (next === "upcoming") params.set("tab", "upcoming");
    else params.delete("tab");
    setSearchParams(params, { replace: true });
  };

  const selectDay = (idx: number) => {
    setDayIndex(idx);
    const params = new URLSearchParams(searchParams);
    if (idx === 0) params.delete("day");
    else params.set("day", String(idx));
    setSearchParams(params, { replace: true });
  };

  const switchScope = (next: SimulcastScope) => {
    setScope(next);
    const params = new URLSearchParams(searchParams);
    if (next === "following") params.set("scope", "following");
    else params.delete("scope");
    setSearchParams(params, { replace: true });
  };

  /* Build the set of anime identities the user follows (reminders + My List + CW) */
  const trackedIdsList = useMemo(() => listIds(entries), [entries]);
  const trackedCatalogIds = useMemo(() => new Set(trackedIdsList), [trackedIdsList]);
  const remindersList = useMemo(() => Object.values(remindersMap), [remindersMap]);
  const [hydratedTracked, setHydratedTracked] = useState<
    {
      catalogId: string;
      aniListId: number | null;
      malId: number | null;
      title: string;
    }[]
  >([]);

  useEffect(() => {
    let alive = true;
    const activeIds = trackedIdsList
      .filter((id) => {
        const st = getEntry(entries, id)?.status;
        return Boolean(st && st !== "dropped");
      });
    if (activeIds.length === 0) {
      setHydratedTracked([]);
      return;
    }
    void getShowSummaries(activeIds, {
      cancelled: () => !alive,
    }).then((resolved) => {
      if (!alive) return;
      const list: {
        catalogId: string;
        aniListId: number | null;
        malId: number | null;
        title: string;
      }[] = [];
      for (const id of activeIds) {
        const s = resolved.get(id);
        if (!s) continue;
        list.push({
          catalogId: s._id,
          aniListId: s.aniListId,
          malId: s.malId,
          title: s.englishName || s.name,
        });
      }
      setHydratedTracked(list);
    });
    return () => {
      alive = false;
    };
  }, [trackedIdsList, entries]);

  const remindersIndex = useMemo(() => new AnimeIndex(remindersList), [remindersList]);
  const hydratedTrackedIndex = useMemo(() => new AnimeIndex(hydratedTracked), [hydratedTracked]);
  const cwIndex = useMemo(
    () => new AnimeIndex(cwList, (cw) => ({ catalogId: cw.id, malId: cw.malId, title: cw.title })),
    [cwList]
  );

  const resolveListStatus = useCallback(
    (slot: {
      catalogId: string | null;
      aniListId: number | null;
      malId: number | null;
      title: string;
    }): ListStatus | null => {
      if (slot.catalogId && trackedCatalogIds.has(slot.catalogId)) {
        return getEntry(entries, slot.catalogId)?.status ?? null;
      }
      if (slot.aniListId && trackedCatalogIds.has(`al-${slot.aniListId}`)) {
        return getEntry(entries, `al-${slot.aniListId}`)?.status ?? null;
      }
      const matched = hydratedTrackedIndex.findFirst(slot);
      if (matched) return getEntry(entries, matched.catalogId)?.status ?? null;
      return null;
    },
    [trackedCatalogIds, entries, hydratedTrackedIndex]
  );

  const isFollowingSlot = useCallback(
    (slot: {
      catalogId: string | null;
      aniListId: number | null;
      malId: number | null;
      title: string;
    }) => {
      if (remindersIndex.findFirst(slot)) return true;
      const st = resolveListStatus(slot);
      if (st && st !== "dropped") return true;
      if (cwIndex.findFirst(slot)) return true;
      return false;
    },
    [remindersIndex, resolveListStatus, cwIndex]
  );

  /* Restrict items to the 7 visible local calendar days */
  const weekItems = useMemo(() => {
    const start = days[0].startSec;
    const end = days[days.length - 1].endSec;
    return scheduleItems.filter((item) => item.airingAt >= start && item.airingAt <= end);
  }, [scheduleItems, days]);

  const byDayKey = useMemo(() => {
    const map = new Map<string, ScheduleItem[]>();
    for (const d of days) map.set(d.key, []);
    for (const item of weekItems) {
      const k = localDateKey(item.airingAt);
      const bucket = map.get(k);
      if (bucket) bucket.push(item);
    }
    return map;
  }, [weekItems, days]);

  const todaySlots = useMemo(() => byDayKey.get(days[0].key) ?? [], [byDayKey, days]);
  const followingWeekItems = useMemo(
    () => weekItems.filter((slot) => isFollowingSlot(slot)),
    [weekItems, isFollowingSlot]
  );
  const nextAiringGlobal = useMemo(
    () => weekItems.find((slot) => slot.airingAt > nowSec - 120) ?? null,
    [weekItems, nowSec]
  );
  const nextToday = useMemo(
    () => todaySlots.find((slot) => slot.airingAt > nowSec - 120) ?? null,
    [todaySlots, nowSec]
  );

  const normalizedQuery = query.trim().toLowerCase();

  const matchesSearch = useCallback(
    (item: { title: string; altTitle: string; studio: string | null; genres: string[] }) => {
      if (!normalizedQuery) return true;
      return (
        item.title.toLowerCase().includes(normalizedQuery) ||
        item.altTitle.toLowerCase().includes(normalizedQuery) ||
        (item.studio?.toLowerCase().includes(normalizedQuery) ?? false) ||
        item.genres.some((g) => g.toLowerCase().includes(normalizedQuery))
      );
    },
    [normalizedQuery]
  );

  const selectedDay: ScheduleDay = days[dayIndex] ?? days[0];

  const dayCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const day of days) {
      const slots = byDayKey.get(day.key) ?? [];
      counts.set(
        day.key,
        scope === "following" ? slots.filter((slot) => isFollowingSlot(slot)).length : slots.length
      );
    }
    return counts;
  }, [days, byDayKey, scope, isFollowingSlot]);

  const activeDaySlots = useMemo(() => {
    const list = byDayKey.get(selectedDay.key) ?? [];
    return list.filter((slot) => (scope === "following" ? isFollowingSlot(slot) : true));
  }, [byDayKey, selectedDay, scope, isFollowingSlot]);

  /* When searching, match across all 7 days so "When does X air?" is instant */
  const searchGroupedDays = useMemo(() => {
    if (!normalizedQuery) return [];
    return days
      .map((day) => {
        const matches = (byDayKey.get(day.key) ?? []).filter(
          (slot) =>
            (scope === "following" ? isFollowingSlot(slot) : true) && matchesSearch(slot)
        );
        return { day, matches };
      })
      .filter((g) => g.matches.length > 0);
  }, [normalizedQuery, days, byDayKey, scope, isFollowingSlot, matchesSearch]);

  const filteredUpcoming = useMemo(
    () => upcomingItems.filter(matchesSearch),
    [upcomingItems, matchesSearch]
  );

  const openItem = useCallback(
    async (target: {
      key: string;
      catalogId: string | null;
      aniListId: number | null;
      title: string;
      altTitle: string;
    }) => {
      if (resolvingKey) return;
      if (target.catalogId) {
        navigate(`/anime/${target.catalogId}`);
        return;
      }
      setResolvingKey(target.key);
      try {
        const id = await resolveAnimeId(target);
        if (id) navigate(`/anime/${id}`);
        else navigate(`/browse?q=${encodeURIComponent(target.title)}`);
      } finally {
        setResolvingKey(null);
      }
    },
    [navigate, resolvingKey]
  );

  const onDayKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    let next = dayIndex;
    if (event.key === "ArrowRight") next = (dayIndex + 1) % days.length;
    else if (event.key === "ArrowLeft") next = (dayIndex - 1 + days.length) % days.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = days.length - 1;
    else return;
    event.preventDefault();
    selectDay(next);
    const tabs = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    tabs[next]?.focus({ preventScroll: true });
  };

  /* Split Today into "Up next today" (live + upcoming) and "Aired earlier today" */
  const todayUpcoming = useMemo(
    () =>
      selectedDay.isToday
        ? activeDaySlots.filter((s) => s.airingAt > nowSec - 24 * 60)
        : activeDaySlots,
    [selectedDay.isToday, activeDaySlots, nowSec]
  );
  const todayAiredEarlier = useMemo(
    () =>
      selectedDay.isToday
        ? activeDaySlots.filter((s) => s.airingAt <= nowSec - 24 * 60)
        : [],
    [selectedDay.isToday, activeDaySlots, nowSec]
  );

  return (
    <PageShell
      eyebrow={`Broadcast calendar · ${tzLabel}`}
      title="Schedule"
      subtitle="Simulcast episode broadcast times converted to your local clock, plus upcoming seasonal premieres."
      width="wide"
      action={
        <div data-tour="schedule-mode">
          <Segmented
            label="Schedule mode"
            segments={[
              { id: "simulcast" as const, label: "Simulcast week" },
              { id: "upcoming" as const, label: "Upcoming" },
            ]}
            value={tab}
            onChange={switchTab}
          />
        </div>
      }
    >
      {/* ── live summary panels ── */}
      <section className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Panel
          icon={<BsLightningChargeFill size={13} />}
          label="Airing today"
          value={scheduleLoading && !weekItems.length ? "—" : todaySlots.length}
          meta={
            nextToday
              ? `Next at ${formatBroadcastTime(nextToday.airingAt)}`
              : todaySlots.length
                ? "All aired for today"
                : "Checking lineup"
          }
          onClick={() => {
            setTab("simulcast");
            setDayIndex(0);
            const params = new URLSearchParams(searchParams);
            params.delete("tab");
            params.delete("day");
            setSearchParams(params, { replace: true });
          }}
        />
        <Panel
          icon={<BsClock size={13} />}
          label="Up next"
          value={
            nextAiringGlobal ? (
              <RelativeAiringLabel airingAt={nextAiringGlobal.airingAt} />
            ) : (
              "—"
            )
          }
          meta={
            nextAiringGlobal
              ? `${nextAiringGlobal.title} · Ep ${nextAiringGlobal.episode}`
              : "Next scheduled drop"
          }
          onClick={
            nextAiringGlobal
              ? () => void openItem(nextAiringGlobal)
              : undefined
          }
        />
        <Panel
          icon={<BsCalendarWeek size={13} />}
          label="7-day lineup"
          value={scheduleLoading && !weekItems.length ? "—" : weekItems.length}
          meta="Scheduled broadcasts"
          onClick={() => switchTab("simulcast")}
        />
        <Panel
          icon={<BsBellFill size={12} />}
          label="Following"
          value={followingWeekItems.length}
          meta={
            remindersList.length > 0
              ? `${remindersList.length} reminder${remindersList.length === 1 ? "" : "s"} active`
              : "Tap any bell for alerts"
          }
          onClick={() => {
            const nextScope: SimulcastScope = scope === "following" ? "all" : "following";
            setTab("simulcast");
            setScope(nextScope);
            const params = new URLSearchParams(searchParams);
            params.delete("tab");
            if (nextScope === "following") params.set("scope", "following");
            else params.delete("scope");
            setSearchParams(params, { replace: true });
          }}
        />
      </section>

      {(tab === "simulcast" ? fromCache || catalogFallback : upcomingCached) && (
        <div className="glass mb-5 flex flex-wrap items-center justify-between gap-3 rounded-[20px] px-4 py-2.5 text-[12.5px] text-[var(--ink-soft)]">
          <span>
            {tab === "simulcast" && catalogFallback && !fromCache ? "Weekly schedule unavailable. Showing the limited catalog lineup." : "Showing your saved schedule snapshot while live broadcast servers reconnect."}
          </span>
          <GhostPill
            onClick={() => (tab === "simulcast" ? retryWeekly((v) => v + 1) : retryUpcoming((v) => v + 1))}
          >
            <BsArrowRepeat size={11} />
            Refresh
          </GhostPill>
        </div>
      )}

      {tab === "simulcast" ? (
        <>
          {/* ── 7-day rolling selector ── */}
          <div data-tour="schedule-days" className="schedule-day-rail mb-4">
            <div
              role="tablist"
              aria-label="Broadcast days"
              onKeyDown={onDayKeyDown}
              className="no-scrollbar flex gap-2 overflow-x-auto pb-1"
            >
              {days.map((day, idx) => {
                const dayCount = dayCounts.get(day.key) ?? 0;
                const selected = idx === dayIndex && !normalizedQuery;
                return (
                  <button
                    key={day.key}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => {
                      if (normalizedQuery) setQuery("");
                      selectDay(idx);
                    }}
                    className={`press flex min-w-[104px] shrink-0 items-center justify-between gap-2.5 rounded-[18px] px-3.5 py-2.5 text-left transition sm:min-w-[126px] ${
                      selected
                        ? "glass liquid-primary text-white"
                        : "glass text-white/75 hover:bg-white/15 hover:text-white"
                    }`}
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-[12.5px] font-semibold leading-tight">
                        {day.shortLabel}
                      </span>
                      <span className="mt-0.5 block text-[11px] text-white/60">
                        {day.monthShort} {day.dateNum}
                      </span>
                    </span>
                    <span
                      className={`tnum rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                        selected ? "bg-white/20 text-white" : "bg-white/[0.08] text-white/75"
                      }`}
                    >
                      {scheduleLoading && !weekItems.length ? "…" : dayCount}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* ── scope + search controls ── */}
          <div data-tour="schedule-filter" className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-wrap items-center gap-2">
              <Segmented
                size="sm"
                label="Filter broadcasts"
                segments={[
                  { id: "all" as const, label: "All shows" },
                  {
                    id: "following" as const,
                    label: `Following (${followingWeekItems.length})`,
                  },
                ]}
                value={scope}
                onChange={switchScope}
              />
              <button
                type="button"
                onClick={() => retryWeekly((v) => v + 1)}
                disabled={scheduleLoading}
                aria-label="Refresh schedule"
                title="Refresh schedule"
                className="glass press flex h-9 w-9 items-center justify-center rounded-full text-white/80 transition hover:bg-white/20 hover:text-white disabled:opacity-45"
              >
                <BsArrowRepeat size={13} className={scheduleLoading ? "animate-spin" : undefined} />
              </button>
            </div>

            <div className="glass flex h-10 w-full items-center gap-2 rounded-full px-3.5 sm:max-w-xs">
              <BsSearch size={13} className="shrink-0 text-white/65" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search week by title, studio…"
                aria-label="Filter weekly schedule"
                className="h-full min-w-0 flex-1 bg-transparent text-[13px] text-white placeholder-white/60 outline-none"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  aria-label="Clear schedule filter"
                  className="press flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-white/75 hover:bg-white/15 hover:text-white"
                >
                  <BsX size={16} />
                </button>
              )}
            </div>
          </div>

          {/* ── simulcast content ── */}
          {scheduleLoading && weekItems.length === 0 ? (
            <div className="space-y-3">
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className="shimmer h-24 rounded-[22px]" />
              ))}
            </div>
          ) : scheduleError && weekItems.length === 0 ? (
            <EmptyState
              icon={<BsCalendarWeek size={15} />}
              title="Broadcast schedule unreachable"
              description="Couldn't load the live airing timetable right now. Check your connection or try refreshing in a moment."
              action={
                <BlackPill onClick={() => retryWeekly((v) => v + 1)}>
                  <BsArrowRepeat size={13} />
                  Try again
                </BlackPill>
              }
            />
          ) : normalizedQuery ? (
            searchGroupedDays.length === 0 ? (
              <EmptyState
                icon={<BsSearch size={14} />}
                title={`No broadcasts matching “${query.trim()}”`}
                description="Try another title, studio, or switch to Upcoming to check unreleased premieres."
                action={
                  <div className="flex flex-wrap justify-center gap-2">
                    <GhostPill onClick={() => setQuery("")}>Clear filter</GhostPill>
                    <BlackPill onClick={() => switchTab("upcoming")}>
                      Check Upcoming
                    </BlackPill>
                  </div>
                }
              />
            ) : (
              <div className="space-y-6">
                {searchGroupedDays.map(({ day, matches }) => (
                  <section key={day.key}>
                    <div className="mb-2.5 flex items-center gap-2 px-1">
                      <span className="label-pill">
                        {day.label} · {day.monthShort} {day.dateNum}
                      </span>
                      <span className="text-[11.5px] text-white/50">
                        {matches.length} broadcast{matches.length === 1 ? "" : "s"}
                      </span>
                    </div>
                    <Card flush>
                      <div className="divide-y divide-white/[0.06] px-2 py-1">
                        {matches.map((slot) => (
                          <ScheduleSlotRow
                            key={slot.key}
                            slot={slot}
                            highlightNext={nextAiringGlobal?.key === slot.key}
                            busy={resolvingKey === slot.key}
                            listStatus={resolveListStatus(slot)}
                            onOpen={() => void openItem(slot)}
                          />
                        ))}
                      </div>
                    </Card>
                  </section>
                ))}
              </div>
            )
          ) : activeDaySlots.length === 0 ? (
            <EmptyState
              icon={<BsBellFill size={14} />}
              title={
                scope === "following"
                  ? `Nothing you follow airs ${selectedDay.isToday ? "today" : `on ${selectedDay.label}`}`
                  : `No episodes listed for ${selectedDay.label}`
              }
              description={
                scope === "following"
                  ? "Tap the bell icon on any anime in All shows, or add series to Watching in My List, to build your personal timetable."
                  : "Pick another broadcast day above or browse upcoming seasonal premieres."
              }
              action={
                scope === "following" ? (
                  <BlackPill onClick={() => switchScope("all")}>Show all broadcasts</BlackPill>
                ) : undefined
              }
            />
          ) : (
            <div className="space-y-6">
              {/* Up next / main day list */}
              {todayUpcoming.length > 0 && (
                <section>
                  <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 px-1">
                    <div className="flex items-center gap-2">
                      <span className="label-pill">
                        {selectedDay.isToday
                          ? "Up next today"
                          : `${selectedDay.label} · ${selectedDay.monthShort} ${selectedDay.dateNum}`}
                      </span>
                      <span className="text-[12px] text-white/50">
                        {todayUpcoming.length} episode{todayUpcoming.length === 1 ? "" : "s"}
                      </span>
                    </div>
                  </div>
                  <Card flush>
                    <div className="divide-y divide-white/[0.06] px-2 py-1">
                      {todayUpcoming.map((slot) => (
                        <ScheduleSlotRow
                          key={slot.key}
                          slot={slot}
                          highlightNext={nextAiringGlobal?.key === slot.key}
                          busy={resolvingKey === slot.key}
                          listStatus={resolveListStatus(slot)}
                          onOpen={() => void openItem(slot)}
                        />
                      ))}
                    </div>
                  </Card>
                </section>
              )}

              {/* Aired earlier today */}
              {selectedDay.isToday && todayAiredEarlier.length > 0 && (
                <section>
                  <div className="mb-2.5 flex items-center justify-between gap-2 px-1">
                    <div className="flex items-center gap-2">
                      <span className="label-pill">Aired earlier today</span>
                      <span className="text-[12px] text-white/50">
                        {todayAiredEarlier.length} released
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setShowEarlierToday((v) => !v)}
                      aria-expanded={showEarlierToday}
                      className="press inline-flex items-center gap-1 rounded-full px-3 py-1 text-[11.5px] font-semibold text-white/70 transition hover:bg-white/10 hover:text-white"
                    >
                      {showEarlierToday ? "Hide" : "Show"}
                      <BsChevronDown
                        size={10}
                        className={`transition-transform ${showEarlierToday ? "rotate-180" : ""}`}
                      />
                    </button>
                  </div>

                  {showEarlierToday && (
                    <Card flush>
                      <div className="divide-y divide-white/[0.06] px-2 py-1">
                        {todayAiredEarlier.map((slot) => (
                          <ScheduleSlotRow
                            key={slot.key}
                            slot={slot}
                            highlightNext={false}
                            busy={resolvingKey === slot.key}
                            listStatus={resolveListStatus(slot)}
                            onOpen={() => void openItem(slot)}
                          />
                        ))}
                      </div>
                    </Card>
                  )}
                </section>
              )}
            </div>
          )}
        </>
      ) : (
        /* ══════════════ UPCOMING ANIME RELEASES ══════════════ */
        <>
          <div className="mb-6 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
            <div className="no-scrollbar flex gap-2 overflow-x-auto pb-1">
              {seasonTabs.map((opt) => {
                const active = opt.id === seasonTabId;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setSeasonTabId(opt.id)}
                    className={`press shrink-0 rounded-full px-4 py-2 text-[12.5px] font-semibold transition ${
                      active
                        ? "glass liquid-primary text-white"
                        : "glass text-white/75 hover:bg-white/15 hover:text-white"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Segmented
                size="sm"
                label="Filter format"
                segments={FORMAT_OPTIONS}
                value={formatFilter}
                onChange={setFormatFilter}
              />

              <div className="glass flex h-9 flex-1 items-center gap-2 rounded-full px-3.5 sm:w-56 sm:flex-initial">
                <BsSearch size={12} className="shrink-0 text-white/65" />
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Filter upcoming…"
                  aria-label="Filter upcoming anime"
                  className="h-full min-w-0 flex-1 bg-transparent text-[12.5px] text-white placeholder-white/60 outline-none"
                />
                {query && (
                  <button
                    type="button"
                    onClick={() => setQuery("")}
                    aria-label="Clear filter"
                    className="press flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-white/75 hover:bg-white/15"
                  >
                    <BsX size={14} />
                  </button>
                )}
              </div>
            </div>
          </div>

          {upcomingLoading && upcomingItems.length === 0 ? (
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {Array.from({ length: 9 }).map((_, i) => (
                <div key={i} className="shimmer h-44 rounded-[24px]" />
              ))}
            </div>
          ) : upcomingError && upcomingItems.length === 0 ? (
            <EmptyState
              icon={<BsStars size={15} />}
              title="Couldn't load upcoming premieres"
              description="The upcoming anime directory didn't respond. Try refreshing in a moment."
              action={
                <BlackPill onClick={() => retryUpcoming((v) => v + 1)}>
                  <BsArrowRepeat size={13} />
                  Retry
                </BlackPill>
              }
            />
          ) : filteredUpcoming.length === 0 ? (
            <EmptyState
              icon={<BsCalendarEvent size={15} />}
              title="No upcoming anime matched"
              description="Try another season window or loosen the format filter."
              action={
                query ? (
                  <GhostPill onClick={() => setQuery("")}>Clear search</GhostPill>
                ) : undefined
              }
            />
          ) : (
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {filteredUpcoming.map((item) => (
                <UpcomingAnimeCard
                  key={item.key}
                  item={item}
                  busy={resolvingKey === item.key}
                  onOpen={() => void openItem(item)}
                />
              ))}
            </div>
          )}
        </>
      )}
    </PageShell>
  );
}

/* ── Simulcast row component ───────────────────────────────── */

function getStateChipClass(state: AiringRelativeState): string {
  return state === "live"
    ? "bg-[var(--success)]/20 text-[#9af0c0] border border-[var(--success)]/35"
    : state === "soon"
      ? "bg-amber-400/20 text-amber-200 border border-amber-300/30"
      : state === "aired"
        ? "bg-white/[0.06] text-[var(--ink-faint)] border border-white/[0.08]"
        : "bg-white/[0.09] text-[var(--ink)] border border-white/[0.14]";
}

const ScheduleSlotRow: React.FC<{
  slot: ScheduleItem;
  highlightNext: boolean;
  busy: boolean;
  listStatus: keyof typeof STATUS_META | null;
  onOpen: () => void;
}> = ({ slot, highlightNext, busy, listStatus, onOpen }) => {
  const timeStr = formatBroadcastTime(slot.airingAt);

  return (
    <article
      className={`rounded-[18px] px-2.5 py-3 transition sm:px-3.5 ${
        highlightNext
          ? "bg-[var(--accent)]/[0.08] ring-1 ring-[var(--accent)]/30"
          : "hover:bg-white/[0.04]"
      }`}
    >
      {/* Mobile compact time header (< sm) */}
      <div className="mb-2.5 flex items-center justify-between gap-2 sm:hidden">
        <div className="flex items-center gap-2">
          <span className="tnum text-[14px] font-semibold tracking-[-0.015em] text-[var(--ink)]">
            {timeStr}
          </span>
          <RelativeAiringLabel airingAt={slot.airingAt}>
            {(rel) => (
              <span
                className={`tnum inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10.5px] font-semibold ${getStateChipClass(rel.state)}`}
              >
                {rel.state === "live" && (
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--success)]" />
                )}
                {rel.text}
              </span>
            )}
          </RelativeAiringLabel>
        </div>
        <span className="tnum chip-dark">
          Ep {slot.episode}
          {slot.totalEpisodes ? ` / ${slot.totalEpisodes}` : ""}
        </span>
      </div>

      {/* Main row */}
      <div className="flex items-center gap-3 sm:gap-4">
        {/* Desktop/tablet time column */}
        <div className="hidden w-[108px] shrink-0 flex-col items-start sm:flex">
          <span className="tnum text-[15px] font-semibold tracking-[-0.02em] text-[var(--ink)]">
            {timeStr}
          </span>
          <RelativeAiringLabel airingAt={slot.airingAt}>
            {(rel) => (
              <span
                className={`tnum mt-1 inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10.5px] font-semibold ${getStateChipClass(rel.state)}`}
              >
                {rel.state === "live" && (
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--success)]" />
                )}
                {rel.text}
              </span>
            )}
          </RelativeAiringLabel>
        </div>

        {/* Clickable poster + info */}
        <button
          type="button"
          onClick={onOpen}
          disabled={busy}
          className="group flex min-w-0 flex-1 items-center gap-3 text-left disabled:opacity-65"
        >
          <Img
            src={slot.cover}
            alt={slot.title}
            eager
            className="h-[68px] w-12 shrink-0 rounded-[12px] ring-1 ring-white/10 sm:h-[74px] sm:w-[52px]"
            imgClassName="transition duration-300 group-hover:scale-105"
          />

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              {highlightNext && (
                <span className="rounded-full bg-[var(--accent)]/20 px-2 py-0.5 text-[9.5px] font-bold uppercase tracking-[0.08em] text-[var(--accent)]">
                  Next up
                </span>
              )}
              {listStatus && (
                <span className="rounded-full bg-white/[0.1] px-2 py-0.5 text-[9.5px] font-semibold text-white/90">
                  {STATUS_META[listStatus].label}
                </span>
              )}
              <span className="tnum hidden rounded-full bg-white/[0.08] px-2 py-0.5 text-[11px] font-semibold text-[var(--ink)] sm:inline-flex">
                Episode {slot.episode}
                {slot.totalEpisodes ? ` of ${slot.totalEpisodes}` : ""}
              </span>
            </div>

            <p className="mt-1 line-clamp-1 text-[14px] font-semibold tracking-[-0.015em] text-[var(--ink)] transition group-hover:text-[var(--accent)] sm:text-[14.5px]">
              {slot.title}
            </p>

            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-[var(--ink-soft)]">
              {slot.format && <span>{slot.format}</span>}
              {slot.studio && (
                <>
                  <span className="text-white/25">·</span>
                  <span className="truncate">{slot.studio}</span>
                </>
              )}
              {typeof slot.score === "number" && slot.score > 0 && (
                <>
                  <span className="text-white/25">·</span>
                  <span className="tnum inline-flex items-center gap-1 text-amber-300">
                    <BsStarFill size={9} />
                    {slot.score.toFixed(1)}
                  </span>
                </>
              )}
              {slot.genres.slice(0, 2).map((g) => (
                <span
                  key={g}
                  className="hidden rounded-full bg-white/[0.06] px-2 py-0.5 text-[10.5px] text-[var(--ink-soft)] md:inline-block"
                >
                  {g}
                </span>
              ))}
            </div>
          </div>
        </button>

        {/* Actions */}
        <div className="flex shrink-0 items-center gap-2">
          <RemindButton
            target={{
              catalogId: slot.catalogId,
              aniListId: slot.aniListId,
              malId: slot.malId,
              title: slot.title,
              altTitle: slot.altTitle,
              cover: slot.cover,
              nextEpisode: slot.episode,
              nextAiringAt: slot.airingAt,
            }}
          />
          <button
            type="button"
            onClick={onOpen}
            disabled={busy}
            aria-label={`Open ${slot.title}`}
            className="press hidden h-10 items-center gap-1.5 rounded-full bg-white/[0.08] px-3.5 text-[12px] font-semibold text-[var(--ink)] transition hover:bg-white/[0.15] sm:inline-flex"
          >
            <span>
              <RelativeAiringLabel airingAt={slot.airingAt}>
                {(rel) => (rel.state === "aired" || rel.state === "live" ? "Watch" : "Series")}
              </RelativeAiringLabel>
            </span>
            <BsArrowRight size={11} />
          </button>
        </div>
      </div>
    </article>
  );
};

/* ── Upcoming anime card component ─────────────────────────── */

const UpcomingAnimeCard: React.FC<{
  item: UpcomingAnime;
  busy: boolean;
  onOpen: () => void;
}> = ({ item, busy, onOpen }) => {
  const windowLabel = formatReleaseWindow(item);

  return (
    <article className="card-light flex gap-3 rounded-[24px] p-3 transition hover:ring-1 hover:ring-white/20 sm:gap-3.5 sm:p-4">
      <button
        type="button"
        onClick={onOpen}
        disabled={busy}
        aria-label={`Open ${item.title}`}
        className="group relative aspect-[2/3] w-[80px] shrink-0 overflow-hidden rounded-[16px] ring-1 ring-white/12 sm:w-[104px]"
      >
        <Img
          src={item.cover}
          alt={item.title}
          eager
          className="h-full w-full"
          imgClassName="transition duration-500 group-hover:scale-105"
        />
        {item.format && (
          <span className="media-badge absolute left-1.5 top-1.5 rounded-full px-2 py-0.5 text-[9.5px] font-semibold">
            {item.format}
          </span>
        )}
      </button>

      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent)]/16 px-2.5 py-0.5 text-[10.5px] font-semibold text-[var(--accent)]">
            <BsCalendarEvent size={9} />
            {windowLabel}
          </span>
          {item.airingAt && (
            <RelativeAiringLabel airingAt={item.airingAt} hideWhenPast>
              {(rel) => (
                <span className="tnum rounded-full bg-white/[0.07] px-2 py-0.5 text-[10.5px] font-medium text-[var(--ink-soft)]">
                  {rel.text}
                </span>
              )}
            </RelativeAiringLabel>
          )}
        </div>

        <button
          type="button"
          onClick={onOpen}
          disabled={busy}
          className="mt-1.5 text-left"
        >
          <h3 className="line-clamp-2 text-[14.5px] font-semibold leading-snug tracking-[-0.015em] text-[var(--ink)] transition hover:text-[var(--accent)]">
            {item.title}
          </h3>
        </button>

        <p className="mt-1 truncate text-[11.5px] text-[var(--ink-soft)]">
          {[
            item.studio,
            item.episodes
              ? `${item.episodes} ${item.episodes === 1 ? "ep" : "eps"}`
              : null,
          ]
            .filter(Boolean)
            .join(" · ") || "Upcoming release"}
        </p>

        {item.genres.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1">
            {item.genres.slice(0, 2).map((g) => (
              <span
                key={g}
                className="rounded-full bg-white/[0.06] px-2 py-0.5 text-[10.5px] font-medium text-[var(--ink-soft)]"
              >
                {g}
              </span>
            ))}
          </div>
        )}

        <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-3 sm:gap-2">
          <RemindButton
            variant="pill"
            label="Notify me"
            activeLabel="Notifying"
            className="px-3 py-1.5 text-[12px] sm:px-3.5 sm:py-2 sm:text-[12.5px]"
            target={{
              catalogId: item.catalogId,
              aniListId: item.aniListId,
              malId: item.malId,
              title: item.title,
              altTitle: item.altTitle,
              cover: item.cover,
              nextEpisode: 1,
              nextAiringAt: item.airingAt,
            }}
          />
          <button
            type="button"
            onClick={onOpen}
            disabled={busy}
            className="press inline-flex h-[32px] items-center gap-1 rounded-full bg-white/[0.06] px-2.5 text-[12px] font-semibold text-[var(--ink-soft)] transition hover:bg-white/[0.12] hover:text-[var(--ink)] sm:h-[34px] sm:px-3"
          >
            Details
            <span className="tight-hide">
              <BsArrowRight size={10} />
            </span>
          </button>
        </div>
      </div>
    </article>
  );
};
