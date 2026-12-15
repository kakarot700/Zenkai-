import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  BsArrowRepeat,
  BsArrowRight,
  BsBookmarkHeart,
  BsCalendarEvent,
  BsCalendarWeek,
  BsCheckLg,
  BsChevronDown,
  BsClock,
  BsFillPlayFill,
  BsGraphUpArrow,
  BsLightningChargeFill,
  BsShuffle,
  BsStarFill,
} from "react-icons/bs";
import AnimeCard from "@/components/AnimeCard";
import Footer from "@/components/Footer";
import Img from "@/components/Img";
import RemindButton from "@/components/RemindButton";
import Reveal from "@/components/Reveal";
import TrendingCarousel from "@/components/TrendingCarousel";
import Row from "@/components/Row";
import SectionHeader from "@/components/SectionHeader";
import {
  ActionCard,
  BlackPill,
  Card,
  Composer,
  GhostPill,
  IconBadge,
  ListRow,
  Panel,
  PosterSkeleton,
  SuccessChip,
} from "@/components/ui";
import useConnectivity from "@/lib/connectivity";
import useUserList from "@/lib/userlist";
import {
  GENRES,
  searchShows,
  type SearchParams,
  type ShowSummary,
} from "@/server/allanime";
import {
  buildScheduleDays,
  formatBroadcastTime,
  formatRelativeAiring,
  formatReleaseWindow,
  getUpcomingAnime,
  getWeeklySchedule,
  resolveAnimeId,
  type ScheduleItem,
  type UpcomingAnime,
} from "@/server/schedule";
import { getWatchProgress } from "@/server/stream";

/* ── data helpers ──────────────────────────────────────────── */

function useRail(params: SearchParams, limit = 18) {
  const key = JSON.stringify({ ...params, limit });
  const [shows, setShows] = useState<ShowSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(false);
    searchShows({ ...params, limit })
      .then((p) => alive && setShows(p.shows))
      .catch(() => alive && setError(true))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return { shows, loading, error };
}

function Rail({
  title,
  to,
  params,
  limit = 18,
}: {
  title: string;
  to?: string;
  params: SearchParams;
  limit?: number;
}) {
  const { shows, loading, error } = useRail(params, limit);
  if (error && shows.length === 0) return null;
  const items = shows.filter((s) => s.thumbnail).slice(0, limit);
  if (!loading && items.length === 0) return null;

  return (
    <Reveal>
      <Row title={title} to={to}>
        {loading && items.length === 0
          ? Array.from({ length: 7 }).map((_, i) => (
              <PosterSkeleton key={i} className="w-36 shrink-0 md:w-44" />
            ))
          : items.map((s) => (
              <div key={s._id} className="w-36 shrink-0 md:w-44">
                <AnimeCard show={s} />
              </div>
            ))}
      </Row>
    </Reveal>
  );
}

const greetingFor = (h: number) =>
  h < 5 ? "Still up" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";

/* ── page ──────────────────────────────────────────────────── */

export default function Home() {
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [trending, setTrending] = useState<ShowSummary[]>([]);
  const [schedule, setSchedule] = useState<ScheduleItem[]>([]);
  const [upcomingPremieres, setUpcomingPremieres] = useState<UpcomingAnime[]>([]);
  const [continueWatching] = useState(getWatchProgress);
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));
  const offline = useConnectivity((s) => s.offline);
  const servedFromCache = useConnectivity((s) => s.servedFromCache);

  const entries = useUserList((s) => s.entries);
  const watched = useUserList((s) => s.watched);
  const events = useUserList((s) => s.events);

  useEffect(() => {
    const t = window.setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 30_000);
    return () => window.clearInterval(t);
  }, []);

  const dayStart = new Date(nowSec * 1000).setHours(0, 0, 0, 0);
  const today = new Date(dayStart);
  const season = (["Winter", "Spring", "Summer", "Fall"] as const)[Math.floor(today.getMonth() / 3)];
  const { shows: topShows } = useRail({ sortBy: "Top" }, 1);
  useEffect(() => {
    let alive = true;
    searchShows({ sortBy: "Trending", dateRangeStart: 1, limit: 12 })
      .then((p) => alive && setTrending(p.shows.filter((s) => s.thumbnail)))
      .catch(() => undefined);
    getWeeklySchedule()
      .then((res) => alive && setSchedule(res.items))
      .catch(() => undefined);
    getUpcomingAnime()
      .then((res) => alive && setUpcomingPremieres(res.items.slice(0, 10)))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [dayStart]);

  const openScheduleTarget = useCallback(
    async (target: {
      catalogId: string | null;
      aniListId: number | null;
      title: string;
      altTitle: string;
    }) => {
      if (target.catalogId) {
        navigate(`/anime/${target.catalogId}`);
        return;
      }
      const id = await resolveAnimeId(target);
      if (id) navigate(`/anime/${id}`);
      else navigate(`/browse?q=${encodeURIComponent(target.title)}`);
    },
    [navigate]
  );

  const submit = () => {
    const q = query.trim();
    navigate(q ? `/browse?q=${encodeURIComponent(q)}` : "/surprise");
  };

  const activity = useMemo(() => {
    const uniqueEps = new Set<string>();
    for (const [key, list] of Object.entries(watched)) {
      const showId = key.replace(/:(sub|dub)$/, "");
      for (const epNum of list) uniqueEps.add(`${showId}:${epNum}`);
    }
    const episodes = uniqueEps.size;
    const titles = Object.keys(entries).filter((k) => entries[k]?.status).length;
    const days = new Set(events.map((ts) => new Date(ts).toDateString())).size;
    return { episodes, titles, days, hours: Math.round((episodes * 24) / 60) };
  }, [entries, watched, events]);

  const todayBounds = useMemo(() => buildScheduleDays(new Date(dayStart))[0], [dayStart]);
  const airingToday = useMemo(
    () =>
      schedule.filter(
        (e) => e.airingAt >= todayBounds.startSec && e.airingAt <= todayBounds.endSec
      ),
    [schedule, todayBounds]
  );
  const upcomingToday = useMemo(
    () => airingToday.filter((e) => e.airingAt > nowSec - 15 * 60),
    [airingToday, nowSec]
  );
  const nextUp = useMemo(
    () => schedule.find((e) => e.airingAt > nowSec - 120) ?? airingToday[0] ?? schedule[0],
    [schedule, airingToday, nowSec]
  );
  const displaySlots = useMemo(
    () =>
      (upcomingToday.length > 0
        ? upcomingToday
        : airingToday.length > 0
          ? airingToday
          : schedule
      ).slice(0, 5),
    [upcomingToday, airingToday, schedule]
  );

  const last = continueWatching[0];
  const topRated = topShows[0];
  const greeting = greetingFor(new Date().getHours());

  const quickFilters = [
    { label: "Trending", to: "/browse?sort=Trending" },
    { label: "Schedule", to: "/schedule" },
    { label: "Upcoming", to: "/schedule?tab=upcoming" },
    { label: "Top rated", to: "/browse?sort=Top" },
    { label: "Movies", to: "/browse?types=Movie" },
  ];

  return (
    <>
      <main className="home-page-content mx-auto w-full max-w-[1400px] px-4 md:px-6">
        {/* ══════════════ the canvas — one centred column ══════════════ */}
        <div className="mx-auto max-w-[880px]">
          {/* ── hero ── */}
          <section className="home-hero flex flex-col justify-center text-center">
            <p className="home-hero__greeting">{greeting}</p>
            <h1 className="mx-auto mt-3 text-white">
              What do you want to watch?
            </h1>
            <div data-tour="home-search" className="home-hero__composer mx-auto w-full rounded-full">
              <Composer
                value={query}
                onChange={setQuery}
                onSubmit={submit}
                placeholder="Search anime titles…"
              />
            </div>

            <div className="home-hero__filters flex flex-wrap justify-center gap-2">
              {quickFilters.map((c) => (
                <Link
                  key={c.label}
                  to={c.to}
                  className="glass liquid-chip press"
                >
                  {c.label}
                </Link>
              ))}
              <Link to="/surprise" className="glass liquid-chip press">
                <BsShuffle size={10} />
                Surprise me
              </Link>
            </div>

            {(offline || servedFromCache) && (
              <p className="home-offline-note mx-auto mt-6 rounded-2xl px-4 py-2.5">
                {servedFromCache
                  ? "Showing your saved catalog. Live updates will return when you’re online."
                  : "The catalog is taking a moment. Your local library is still here."}
              </p>
            )}

            <button
              onClick={() =>
                window.scrollTo({ top: window.innerHeight * 0.88, behavior: "smooth" })
              }
              aria-label="Scroll to your dashboard"
              className="home-hero__scroll press mx-auto flex flex-col items-center gap-2 text-white/55 transition hover:text-white/90"
            >
              <span className="hidden text-[10.5px] font-semibold uppercase tracking-[0.14em] sm:block">
                Your dashboard
              </span>
              <BsChevronDown size={13} />
            </button>
          </section>

          {/* ── panels ── */}
          <section className="mt-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Panel
              icon={<BsLightningChargeFill size={13} />}
              label="Airing today"
              value={airingToday.length || "—"}
              meta={
                nextUp
                  ? `Next ${formatBroadcastTime(nextUp.airingAt)}`
                  : "Open schedule"
              }
              onClick={() => navigate("/schedule")}
            />
            <Panel
              icon={<BsFillPlayFill size={13} />}
              label="Episodes"
              value={activity.episodes}
              meta={activity.episodes ? "Watched on this device" : "Start watching"}
              onClick={() => navigate("/history")}
            />
            <Panel
              icon={<BsClock size={13} />}
              label="Time"
              value={`${activity.hours}h`}
              meta="≈ 24 min per episode"
              onClick={() => navigate("/stats")}
            />
            <Panel
              icon={<BsGraphUpArrow size={13} />}
              label="Tracked"
              value={activity.titles}
              meta={activity.days ? `Active ${activity.days} days` : "In your list"}
              onClick={() => navigate("/mylist")}
            />
          </section>

          {/* ── continue watching ── */}
          {continueWatching.length > 0 && (
            <div className="mt-5">
              <Card
                title="Continue watching"
                meta={`${continueWatching.length} in progress`}
                badge={
                  <IconBadge tone="accent">
                    <BsFillPlayFill size={14} />
                  </IconBadge>
                }
                action={
                  <GhostPill onClick={() => navigate("/history")}>
                    History
                    <BsArrowRight size={10} />
                  </GhostPill>
                }
                flush
                className="rise"
              >
                <div className="px-2 pb-2">
                  {continueWatching.slice(0, 4).map((p) => (
                    <ListRow
                      key={`${p.id}-${p.ep}`}
                      thumb={p.poster}
                      title={p.title}
                      meta={`Episode ${p.ep} · ${p.lang.toUpperCase()}`}
                      className="cursor-pointer"
                      onClick={() => navigate(`/watch/${p.id}/${p.ep}?lang=${p.lang}`)}
                      right={
                        <BlackPill
                          onClick={(e) => {
                            e.stopPropagation();
                            navigate(`/watch/${p.id}/${p.ep}?lang=${p.lang}`);
                          }}
                        >
                          Resume
                        </BlackPill>
                      }
                    />
                  ))}
                </div>
              </Card>
            </div>
          )}

          {/* ── trending carousel ── */}
          <div className="mt-5">
            <TrendingCarousel fallback={trending} />
          </div>

          {/* ── for you ── */}
          <section className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {last ? (
              <ActionCard
                icon={<BsArrowRepeat size={14} />}
                title="Pick up where you left off"
                description={`${last.title} · episode ${last.ep} (${last.lang.toUpperCase()})`}
                action={
                  <button
                    onClick={() => navigate(`/watch/${last.id}/${last.ep}?lang=${last.lang}`)}
                    className="press glass-strong inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-[13px] font-semibold text-white transition hover:bg-white/25"
                  >
                    <BsFillPlayFill size={12} />
                    Resume
                  </button>
                }
              />
            ) : (
              <ActionCard
                icon={<BsShuffle size={14} />}
                title="Nothing in progress"
                description="Let us pick something for you, or browse the catalog."
                action={
                  <button
                    onClick={() => navigate("/surprise")}
                    className="press glass-strong inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-[13px] font-semibold text-white transition hover:bg-white/25"
                  >
                    Surprise me
                  </button>
                }
              />
            )}

            {nextUp ? (
              <ActionCard
                icon={<BsClock size={14} />}
                title={`${nextUp.title} ${formatRelativeAiring(nextUp.airingAt, nowSec).text}`}
                description={`Episode ${nextUp.episode} · ${formatBroadcastTime(nextUp.airingAt)}`}
                action={
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      onClick={() => void openScheduleTarget(nextUp)}
                      className="press glass-strong inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-[13px] font-semibold text-white transition hover:bg-white/25"
                    >
                      Open series
                    </button>
                    <RemindButton
                      target={{
                        catalogId: nextUp.catalogId,
                        aniListId: nextUp.aniListId,
                        malId: nextUp.malId,
                        title: nextUp.title,
                        altTitle: nextUp.altTitle,
                        cover: nextUp.cover,
                        nextEpisode: nextUp.episode,
                        nextAiringAt: nextUp.airingAt,
                      }}
                    />
                  </div>
                }
              />
            ) : (
              <ActionCard
                icon={<BsCalendarWeek size={14} />}
                title="Broadcast timetable"
                description="Check simulcast release times and upcoming seasonal anime."
                action={
                  <button
                    onClick={() => navigate("/schedule")}
                    className="press glass-strong inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-[13px] font-semibold text-white transition hover:bg-white/25"
                  >
                    Open schedule
                  </button>
                }
              />
            )}

            <ActionCard
              icon={<BsBookmarkHeart size={14} />}
              title="Your list"
              description={
                activity.titles > 0
                  ? `${activity.titles} title${activity.titles > 1 ? "s" : ""} saved on this device.`
                  : "Save titles and they'll show up here."
              }
              action={
                activity.titles > 0 ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <SuccessChip>{activity.episodes} watched</SuccessChip>
                    <button
                      onClick={() => navigate("/mylist")}
                      className="press glass-strong inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[12px] font-semibold text-white transition hover:bg-white/25"
                    >
                      Open
                    </button>
                  </div>
                ) : (
                  <button
                    onClick={() => navigate("/browse")}
                    className="press glass-strong inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-[13px] font-semibold text-white transition hover:bg-white/25"
                  >
                    Browse catalog
                  </button>
                )
              }
            />
          </section>

          {/* ── airing + top rated ── */}
          <section className="mt-5 grid gap-5 md:grid-cols-[minmax(0,1fr)_260px]">
            {displaySlots.length > 0 && (
              <Card
                title="Airing today"
                meta={
                  airingToday.length
                    ? `${airingToday.length} episodes today`
                    : "Next up this week"
                }
                badge={
                  <IconBadge tone="ink">
                    <BsClock size={14} />
                  </IconBadge>
                }
                action={
                  <GhostPill onClick={() => navigate("/schedule")}>
                    Full schedule
                    <BsArrowRight size={10} />
                  </GhostPill>
                }
                flush
                className="rise"
              >
                <div className="divide-y divide-white/[0.06] px-2 pb-2">
                  {displaySlots.map((slot) => {
                    const rel = formatRelativeAiring(slot.airingAt, nowSec);
                    return (
                      <div
                        key={slot.key}
                        className="flex items-center gap-3 rounded-[16px] px-2.5 py-2.5 transition hover:bg-white/[0.04]"
                      >
                        <button
                          type="button"
                          onClick={() => void openScheduleTarget(slot)}
                          className="flex min-w-0 flex-1 items-center gap-3 text-left"
                        >
                          <Img
                            src={slot.cover}
                            alt={slot.title}
                            className="h-12 w-9 shrink-0 rounded-[9px]"
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[13px] font-semibold text-[var(--ink)]">
                              {slot.title}
                            </span>
                            <span className="tnum mt-0.5 flex flex-wrap items-center gap-1.5 text-[11.5px] text-[var(--ink-soft)]">
                              <span>Ep {slot.episode}</span>
                              <span className="text-white/25">·</span>
                              <span>{formatBroadcastTime(slot.airingAt)}</span>
                              <span className="chip-dark px-2 py-0 text-[10px]">
                                {rel.text}
                              </span>
                            </span>
                          </span>
                        </button>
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
                      </div>
                    );
                  })}
                </div>
              </Card>
            )}

            {topRated && (
              <div className="card-light rise flex flex-col rounded-[22px] p-4">
                <p className="flex items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-[0.11em] text-[var(--ink-faint)]">
                  <BsStarFill size={9} className="text-amber-400" />
                  Top rated
                </p>
                <div className="mt-3 flex items-center gap-3">
                  <img
                    src={topRated.thumbnail ?? undefined}
                    alt=""
                    className="h-[74px] w-[52px] shrink-0 rounded-[12px] object-cover"
                  />
                  <div className="min-w-0">
                    <p className="truncate text-[13.5px] font-semibold tracking-[-0.015em] text-[var(--ink)]">
                      {topRated.name}
                    </p>
                    <p className="mt-0.5 text-[12px] text-[var(--ink-soft)]">
                      {topRated.type ?? "TV"}
                      {topRated.score ? ` · ★ ${topRated.score.toFixed(1)}` : ""}
                    </p>
                  </div>
                </div>
                <div className="mt-auto pt-4">
                  <BlackPill
                    className="w-full"
                    onClick={() => navigate(`/anime/${topRated._id}`)}
                  >
                    View series
                    <BsArrowRight size={10} />
                  </BlackPill>
                </div>
              </div>
            )}
          </section>
        </div>

        {/* ══════════════ rails ══════════════ */}
        <div className="mt-16 space-y-10">
          {upcomingPremieres.length > 0 && (
            <Reveal>
              <Row title="Upcoming premieres" to="/schedule?tab=upcoming">
                {upcomingPremieres.map((item) => (
                  <div
                    key={item.key}
                    className="card-light flex w-[272px] shrink-0 gap-3 rounded-[22px] p-3 transition hover:ring-1 hover:ring-white/20 sm:w-[300px]"
                  >
                    <button
                      type="button"
                      onClick={() => void openScheduleTarget(item)}
                      className="relative aspect-[2/3] w-[82px] shrink-0 overflow-hidden rounded-[14px]"
                    >
                      <Img src={item.cover} alt={item.title} className="h-full w-full" />
                    </button>
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="inline-flex w-fit items-center gap-1 rounded-full bg-[var(--accent)]/16 px-2 py-0.5 text-[10px] font-semibold text-[var(--accent)]">
                        <BsCalendarEvent size={9} />
                        {formatReleaseWindow(item)}
                      </span>
                      <button
                        type="button"
                        onClick={() => void openScheduleTarget(item)}
                        className="mt-1.5 text-left"
                      >
                        <p className="line-clamp-2 text-[13.5px] font-semibold leading-snug text-[var(--ink)] transition hover:text-[var(--accent)]">
                          {item.title}
                        </p>
                      </button>
                      <p className="mt-0.5 truncate text-[11px] text-[var(--ink-soft)]">
                        {[item.format, item.studio].filter(Boolean).join(" · ") || "Upcoming"}
                      </p>
                      <div className="mt-auto pt-2.5">
                        <RemindButton
                          variant="pill"
                          label="Notify me"
                          activeLabel="Notifying"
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
                      </div>
                    </div>
                  </div>
                ))}
              </Row>
            </Reveal>
          )}

          <Rail
            title="Recently updated"
            to="/browse?sort=Latest_Update"
            params={{ sortBy: "Latest_Update" }}
          />
          <Rail title="New releases" to="/browse?sort=Recent" params={{ sortBy: "Recent" }} />
          <Rail
            title="This season"
            to="/seasons"
            params={{ season, year: today.getFullYear(), sortBy: "Popular" }}
          />
          <Rail
            title="Top movies"
            to="/browse?types=Movie"
            params={{ types: "Movie", sortBy: "Popular" }}
          />
        </div>

        {/* ══════════════ genres ══════════════ */}
        <Reveal>
          <section className="mt-16">
            <SectionHeader title="Browse by genre" to="/browse" />
            <div className="flex flex-wrap gap-2">
              {GENRES.slice(0, 20).map((g) => (
                <Link
                  key={g}
                  to={`/browse?genres=${encodeURIComponent(g)}`}
                  className="glass press rounded-full px-3.5 py-1.5 text-[12.5px] font-medium text-white/80 transition hover:bg-white/20 hover:text-white"
                >
                  {g}
                </Link>
              ))}
            </div>
          </section>
        </Reveal>

        <div className="mt-8 flex flex-wrap items-center gap-2.5">
          <SuccessChip>Catalog live</SuccessChip>
          <Link
            to="/browse"
            className="press glass inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[12px] font-semibold text-white transition hover:bg-white/20"
          >
            <BsCheckLg size={10} strokeWidth={1.2} />
            Browse everything
          </Link>
          <Link
            to="/schedule"
            className="press glass inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[12px] font-semibold text-white transition hover:bg-white/20"
          >
            <BsCalendarWeek size={11} />
            Weekly schedule
          </Link>
        </div>
      </main>

      <Footer />
    </>
  );
}
