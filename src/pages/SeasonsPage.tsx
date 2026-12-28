import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  BsCalendarWeek,
  BsChevronLeft,
  BsChevronRight,
  BsLightningChargeFill,
} from "react-icons/bs";
import { findCatalogMatch } from "@/lib/animeIdentity";
import AnimeCard from "@/components/AnimeCard";
import PageShell from "@/components/PageShell";
import { BlackPill, Card, PosterSkeleton, Segmented } from "@/components/ui";
import { getAniListSeasonPage, type AniListSeasonName } from "@/server/anilist";
import { createAbortController } from "@/lib/browserCompat";
import { searchShows, type ShowSummary } from "@/server/allanime";
import { formatRelativeAiring } from "@/server/schedule";

const SEASONS = ["Winter", "Spring", "Summer", "Fall"] as const;
type Season = (typeof SEASONS)[number];

const CURRENT_YEAR = new Date().getFullYear();
const MAX_YEAR = CURRENT_YEAR + 2;
const YEARS = Array.from({ length: MAX_YEAR - 2015 + 1 }, (_, i) => MAX_YEAR - i);
const LIMIT = 24;

const currentSeason = (): Season => {
  const m = new Date().getMonth();
  if (m <= 2) return "Winter";
  if (m <= 5) return "Spring";
  if (m <= 8) return "Summer";
  return "Fall";
};

function isValidSeason(val: string | null): val is Season {
  return Boolean(val && (SEASONS as readonly string[]).includes(val));
}

function computeUpcomingQuickSeasons(): {
  label: string;
  season: Season;
  year: number;
  isCurrent: boolean;
}[] {
  const curSeason = currentSeason();
  const startIdx = SEASONS.indexOf(curSeason);
  const out: { label: string; season: Season; year: number; isCurrent: boolean }[] = [];
  for (let step = 0; step < 4; step++) {
    const idx = (startIdx + step) % 4;
    const yr = CURRENT_YEAR + Math.floor((startIdx + step) / 4);
    const s = SEASONS[idx];
    out.push({
      label: step === 0 ? `This season · ${s} ${yr}` : `Upcoming · ${s} ${yr}`,
      season: s,
      year: yr,
      isCurrent: step === 0,
    });
  }
  return out;
}

export default function SeasonsPage() {
  const [params, setParams] = useSearchParams();
  const paramSeason = params.get("season");
  const paramYear = Number(params.get("year"));

  const [season, setSeason] = useState<Season>(
    isValidSeason(paramSeason) ? paramSeason : currentSeason()
  );
  const [year, setYear] = useState<number>(
    Number.isFinite(paramYear) && paramYear >= 2015 && paramYear <= MAX_YEAR
      ? paramYear
      : CURRENT_YEAR
  );
  const [page, setPage] = useState(1);
  const [shows, setShows] = useState<ShowSummary[]>([]);
  const [hasNext, setHasNext] = useState(false);
  const [notice, setNotice] = useState("");
  const [retry, setRetry] = useState(0);
  const [loading, setLoading] = useState(true);

  const quickSeasons = useMemo(() => computeUpcomingQuickSeasons(), []);

  useEffect(() => {
    if (isValidSeason(paramSeason) && paramSeason !== season) {
      setSeason(paramSeason);
      setPage(1);
    }
    if (
      Number.isFinite(paramYear) &&
      paramYear >= 2015 &&
      paramYear <= MAX_YEAR &&
      paramYear !== year
    ) {
      setYear(paramYear);
      setPage(1);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paramSeason, paramYear]);

  const isFutureSelection = useMemo(() => {
    const curIdx = SEASONS.indexOf(currentSeason());
    const selIdx = SEASONS.indexOf(season);
    return year > CURRENT_YEAR || (year === CURRENT_YEAR && selIdx > curIdx);
  }, [season, year]);

  useEffect(() => {
    let alive = true;
    const controller = createAbortController();
    setLoading(true);

    const aniSeason = season.toUpperCase() as AniListSeasonName;

    setNotice("");
    Promise.all([
      searchShows({ season, year, sortBy: "Popular", page, limit: LIMIT }, { signal: controller.signal }).catch(() => null),
      getAniListSeasonPage({ season: aniSeason, year, page, perPage: LIMIT }).catch(() => null),
    ])
      .then(([catalog, aniList]) => {
        if (!alive) return;
        if (!catalog || !aniList) setNotice("Season data is unavailable from one or more sources.");
        else if (aniList.fromCache) setNotice("Showing a saved seasonal lineup.");
        const catalogRes = catalog ?? { total: 0, shows: [] };
        const aniRes = aniList ?? { hasNextPage: false, items: [] };
        const merged: ShowSummary[] = [];
        const seenIds = new Set<string>();

        // For future/upcoming seasons, lead with AniList's comprehensive lineup while
        // preserving streaming catalog IDs whenever a title is already indexed.
        if (aniRes.items.length > 0 && (isFutureSelection || catalogRes.shows.length < 8)) {
          for (const item of aniRes.items) {
            const cat = findCatalogMatch(catalogRes.shows, item);
            if (cat) {
              if (seenIds.has(cat._id)) continue;
              seenIds.add(cat._id);
              merged.push({
                ...cat,
                status: cat.status ?? item.status,
                nextAiringEpisode:
                  item.nextAiringEpisode?.airingAt ?? cat.nextAiringEpisode,
                nextAiringEpisodeNumber:
                  item.nextAiringEpisode?.episode ?? cat.nextAiringEpisodeNumber,
              });
            } else {
              const alKey = `al-${item.aniListId}`;
              if (!seenIds.has(alKey)) {
                seenIds.add(alKey);
                merged.push({
                  _id: alKey,
                  name: item.title,
                  malId: item.malId,
                  aniListId: item.aniListId,
                  episodeCount: item.episodes,
                  thumbnail: item.cover,
                  score: item.score,
                  type: item.format,
                  rating: null,
                  status: item.status,
                  nextAiringEpisode: item.nextAiringEpisode?.airingAt ?? null,
                  nextAiringEpisodeNumber: item.nextAiringEpisode?.episode ?? null,
                });
              }
            }
          }
          for (const cat of catalogRes.shows) {
            if (!seenIds.has(cat._id)) {
              seenIds.add(cat._id);
              merged.push(cat);
            }
          }
        } else {
          // For aired/current seasons with rich streaming catalogs, keep catalog order
          // and append any unreleased/announced seasonal titles from AniList.
          for (const cat of catalogRes.shows) {
            if (!seenIds.has(cat._id)) {
              seenIds.add(cat._id);
              merged.push(cat);
            }
          }
          for (const item of aniRes.items) {
            const exists = findCatalogMatch(catalogRes.shows, item);
            const alKey = `al-${item.aniListId}`;
            if (!exists && !seenIds.has(alKey)) {
              seenIds.add(alKey);
              merged.push({
                _id: alKey,
                name: item.title,
                malId: item.malId,
                aniListId: item.aniListId,
                episodeCount: item.episodes,
                thumbnail: item.cover,
                score: item.score,
                type: item.format,
                rating: null,
                status: item.status,
                nextAiringEpisode: item.nextAiringEpisode?.airingAt ?? null,
                nextAiringEpisodeNumber: item.nextAiringEpisode?.episode ?? null,
              });
            }
          }
        }

        setShows(merged);
        setHasNext(aniRes.hasNextPage || page * LIMIT < catalogRes.total);
      })
      .catch(() => {
        if (alive) { setNotice("Season data is unavailable."); setShows([]); setHasNext(false); }
      })
      .finally(() => alive && setLoading(false));

    return () => {
      alive = false;
      controller.abort();
    };
  }, [season, year, page, isFutureSelection, retry]);

  const pick = (s: Season, y: number) => {
    setSeason(s);
    setYear(y);
    setPage(1);
    setParams({ season: s, year: String(y) }, { replace: true });
  };

  const shiftSeason = (dir: number) => {
    const idx = SEASONS.indexOf(season);
    let ni = idx + dir;
    let ny = year;
    if (ni < 0) {
      ni = SEASONS.length - 1;
      ny -= 1;
    }
    if (ni >= SEASONS.length) {
      ni = 0;
      ny += 1;
    }
    if (ny < 2015 || ny > MAX_YEAR) return;
    pick(SEASONS[ni], ny);
  };

  const nowSec = Math.floor(Date.now() / 1000);

  return (
    <PageShell
      eyebrow={isFutureSelection ? "Upcoming seasonal lineup" : "Seasonal archive"}
      title={
        <>
          {season} <span className="text-white/45">{year}</span>
        </>
      }
      subtitle={
        loading
          ? "Loading the season…"
          : isFutureSelection
            ? `${shows.length} titles on this page — open a poster for premiere details`
            : `${shows.length} titles on this page`
      }
      action={
        <div className="flex flex-wrap items-center gap-2">
          <Link
            data-tour="seasons-schedule"
            to="/schedule?tab=upcoming"
            className="glass press inline-flex h-10 items-center gap-1.5 rounded-full px-3.5 text-[12.5px] font-semibold text-white/90 transition hover:bg-white/20 hover:text-white"
          >
            <BsCalendarWeek size={12} />
            Schedule
          </Link>
          <button
            onClick={() => shiftSeason(-1)}
            aria-label="Previous season"
            className="glass press flex h-10 w-10 items-center justify-center rounded-full text-white/85 transition hover:bg-white/20 hover:text-white"
          >
            <BsChevronLeft size={14} />
          </button>
          <button
            onClick={() => shiftSeason(1)}
            aria-label="Next season"
            className="glass press flex h-10 w-10 items-center justify-center rounded-full text-white/85 transition hover:bg-white/20 hover:text-white"
          >
            <BsChevronRight size={14} />
          </button>
        </div>
      }
    >
      <div className="mb-6 space-y-3">
        {/* Quick jump pills for current & upcoming seasons */}
        <div data-tour="seasons-quick" className="no-scrollbar flex gap-2 overflow-x-auto pb-1">
          {quickSeasons.map((qs) => {
            const active = qs.season === season && qs.year === year;
            return (
              <button
                key={`${qs.season}-${qs.year}`}
                type="button"
                onClick={() => pick(qs.season, qs.year)}
                className={`press inline-flex shrink-0 items-center gap-1.5 rounded-full px-3.5 py-2 text-[12px] font-semibold transition ${
                  active
                    ? "glass liquid-primary text-white"
                    : "glass text-white/75 hover:bg-white/15 hover:text-white"
                }`}
              >
                {!qs.isCurrent && (
                  <BsLightningChargeFill size={10} className="text-[var(--accent)]" />
                )}
                <span>{qs.label}</span>
              </button>
            );
          })}
        </div>

        <div data-tour="seasons-picker" className="space-y-3">
          <Segmented
            segments={SEASONS.map((s) => ({ id: s, label: s }))}
            value={season}
            onChange={(s) => pick(s, year)}
          />

          <div className="no-scrollbar flex gap-1.5 overflow-x-auto pb-1">
          {YEARS.map((y) => (
            <button
              key={y}
              onClick={() => pick(season, y)}
              className={`press tnum shrink-0 rounded-full px-3.5 py-1.5 text-[12px] font-medium transition ${
                y === year
                  ? "glass liquid-primary text-[var(--ink)]"
                  : "glass text-white/70 hover:bg-white/20 hover:text-white"
              }`}
            >
              {y}
            </button>
          ))}
        </div>
        </div>
      </div>

      {!loading && notice && <Card className="mb-4" title={notice}>
        <BlackPill onClick={() => setRetry((v) => v + 1)}>Retry season</BlackPill>
      </Card>}
      {loading ? (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
          {Array.from({ length: 18 }).map((_, i) => (
            <PosterSkeleton key={i} />
          ))}
        </div>
      ) : shows.length === 0 && notice ? null : shows.length === 0 ? (
        <Card>
          <p className="pt-8 text-center text-[14px] font-semibold text-[var(--ink)]">
            Nothing catalogued for {season} {year}
          </p>
          <p className="mt-1 text-center text-[13px] text-[var(--ink-soft)]">
            Try a different season or check announced upcoming premieres.
          </p>
          <div className="mt-5 flex justify-center pb-6">
            <Link to="/schedule?tab=upcoming">
              <BlackPill>View upcoming premieres</BlackPill>
            </Link>
          </div>
        </Card>
      ) : (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
          {shows.map((s, idx) => {
            const isUpcoming = /upcoming|not yet/i.test(s.status ?? "");
            const nextAt =
              s.nextAiringEpisode && s.nextAiringEpisode > nowSec
                ? `Ep ${s.nextAiringEpisodeNumber ?? 1} · ${formatRelativeAiring(s.nextAiringEpisode, nowSec).text}`
                : isUpcoming
                  ? "Upcoming"
                  : undefined;
            return <AnimeCard key={s._id} show={s} tag={nextAt} priority={idx < 4} />;
          })}
        </div>
      )}

      {!loading && (page > 1 || hasNext) && (
        <div className="mt-10 flex items-center justify-center gap-1.5">
          <button
            disabled={page === 1}
            onClick={() => setPage((p) => p - 1)}
            className="glass press flex h-9 w-9 items-center justify-center rounded-full text-white/80 transition hover:bg-white/20 disabled:opacity-30"
            aria-label="Previous page"
          >
            <BsChevronLeft size={13} />
          </button>
          <span className="px-3 text-sm" aria-live="polite">Page {page}</span>
          <button
            disabled={!hasNext}
            onClick={() => setPage((p) => p + 1)}
            className="glass press flex h-9 w-9 items-center justify-center rounded-full text-white/80 transition hover:bg-white/20 disabled:opacity-30"
            aria-label="Next page"
          >
            <BsChevronRight size={13} />
          </button>
        </div>
      )}
    </PageShell>
  );
}
