import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import {
  BsCalendarWeek,
  BsClock,
  BsDownload,
  BsFillPlayFill,
  BsLightningChargeFill,
  BsStarFill,
} from "react-icons/bs";
import { AiOutlineLeft } from "react-icons/ai";
import { createAbortController } from "@/lib/browserCompat";
import Footer from "@/components/Footer";
import RelativeAiringLabel from "@/components/RelativeAiringLabel";
import RemindButton from "@/components/RemindButton";
import Reveal from "@/components/Reveal";
import AnimeCard from "@/components/AnimeCard";
import SeasonsSection from "@/components/SeasonsSection";
import UpcomingEpisodesCard from "@/components/UpcomingEpisodesCard";
import SectionHeader from "@/components/SectionHeader";
import TrackingPanel from "@/components/TrackingPanel";
import BatchDownloadControl from "@/components/BatchDownloadControl";
import {
  BlackPill,
  Card,
  DarkChip,
  GhostPill,
  IconBadge,
  InfoRow,
  LightSegmented,
  SuccessChip,
} from "@/components/ui";
import useUserList from "@/lib/userlist";
import { stripHtml } from "@/utils/text";
import { getAniListDossier, type AniListDossier } from "@/server/anilist";
import {
  getRecommendations,
  getRelatedShows,
  getShow,
  type RelatedShow,
  type ShowDetail,
  type ShowSummary,
} from "@/server/allanime";
import { sameAnime } from "@/lib/notifications";
import {
  formatBroadcastDateTime,
  formatReleaseWindow,
  getWeeklySchedule,
  shouldFetchScheduleFallback,
  type ScheduleItem,
} from "@/server/schedule";
import { useBoundaryNowSec } from "@/hooks/useBoundaryNowSec";
import { getWatchProgress, type StreamLang } from "@/server/stream";
import { prefetchDirectStream } from "@/lib/directStream";
import usePlayerSettings from "@/lib/playerSettings";
import { preloadWatchBundle } from "@/lib/routePreload";
import type { ExplorerTarget } from "@/lib/anilistExplorer";

const ExplorerSheet = lazy(() => import("@/components/ExplorerSheet"));
const TrailerSection = lazy(() => import("@/components/TrailerSection"));
const CharacterRail = lazy(() => import("@/components/CharacterRail"));
const VoiceActorsRail = lazy(() => import("@/components/VoiceActorsRail"));
const ThemeSongsSection = lazy(() => import("@/components/ThemeSongsSection"));
const ReviewsSection = lazy(() => import("@/components/ReviewsSection"));

const SEASON_NAMES_BY_INDEX: Record<number, "WINTER" | "SPRING" | "SUMMER" | "FALL"> = {
  1: "WINTER",
  2: "SPRING",
  3: "SUMMER",
  4: "FALL",
};

export default function AnimeDetail() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const routePreview = useMemo(() => {
    const raw = (location.state as { preview?: Partial<ShowSummary> } | null)?.preview;
    if (!raw || (raw._id && raw._id !== id)) return null;
    return raw;
  }, [location.state, id]);
  const [show, setShow] = useState<ShowDetail | null>(null);
  const [dossier, setDossier] = useState<AniListDossier | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const defaultLang = usePlayerSettings((s) => s.playback.defaultLang);
  const [tab, setTab] = useState<StreamLang>(defaultLang);
  const [showAllSynopsis, setShowAllSynopsis] = useState(false);
  const [related, setRelated] = useState<RelatedShow[]>([]);
  const [similar, setSimilar] = useState<ShowSummary[]>([]);
  const [scheduleSlot, setScheduleSlot] = useState<ScheduleItem | null>(null);
  const [epRange, setEpRange] = useState(0);
  const [jumpEp, setJumpEp] = useState("");
  const [explorerTarget, setExplorerTarget] = useState<ExplorerTarget | null>(null);
  const watchedMap = useUserList((s) => s.watched);

  const broadcastBoundaries = useMemo(() => {
    const list: number[] = [];
    if (dossier?.nextAiringEpisode?.airingAt) {
      list.push(dossier.nextAiringEpisode.airingAt + 15 * 60);
    }
    if (show?.nextAiringEpisode) {
      list.push(show.nextAiringEpisode + 15 * 60);
    }
    return list;
  }, [dossier?.nextAiringEpisode?.airingAt, show?.nextAiringEpisode]);
  const nowSec = useBoundaryNowSec(broadcastBoundaries, { includeMidnight: false });

  useEffect(() => {
    let alive = true;
    const controller = createAbortController();
    setLoading(true);
    setError(false);
    setDossier(null);
    setRelated([]);
    setSimilar([]);
    setScheduleSlot(null);
    setShowAllSynopsis(false);

    getShow(id, {
      signal: controller.signal,
      onRevalidate: (fresh) => {
        if (alive) setShow(fresh);
      },
    })
      .then((s) => {
        if (!alive) return;
        setShow(s);
        const preferred = defaultLang === "dub" ? "dub" : "sub";
        const fallback = preferred === "dub" ? "sub" : "dub";
        setTab(
          s.episodes[preferred].length > 0
            ? preferred
            : s.episodes[fallback].length > 0
              ? fallback
              : preferred
        );

        getRelatedShows(id)
          .then((r) => alive && setRelated(r))
          .catch(() => undefined);

        const catalogRefId = s.canonicalCatalogId ?? (s._id.startsWith("al-") ? null : s._id);

        const maybeLoadScheduleFallback = (resolvedDossier: AniListDossier | null) => {
          if (!alive) return;
          const now = Math.floor(Date.now() / 1000);
          if (!shouldFetchScheduleFallback(s, resolvedDossier, now)) return;
          getWeeklySchedule()
            .then((res) => {
              if (!alive) return;
              const matchNow = Math.floor(Date.now() / 1000);
              const match =
                res.items.find(
                  (slot) =>
                    slot.airingAt > matchNow - 15 * 60 &&
                    sameAnime(
                      {
                        catalogId: catalogRefId,
                        aniListId: s.aniListId,
                        malId: s.malId,
                        title: s.englishName || s.name,
                      },
                      slot
                    )
                ) ?? null;
              setScheduleSlot(match);
            })
            .catch(() => undefined);
        };

        getAniListDossier({
          aniListId: s.aniListId,
          malId: s.malId,
          search: s.englishName || s.name,
        })
          .then((d) => {
            if (!alive) return;
            if (d) {
              setDossier(d);
              // Seed recommendations from AniList when catalog recommendations aren't available
              if (d.recommendations.length > 0) {
                setSimilar((prev) =>
                  prev.length > 0
                    ? prev
                    : d.recommendations.map((rec) => ({
                        _id: `al-${rec.aniListId}`,
                        name: rec.title,
                        malId: rec.malId,
                        aniListId: rec.aniListId,
                        episodeCount: rec.episodes,
                        thumbnail: rec.cover,
                        score: rec.score,
                        type: rec.format,
                        rating: null,
                        status: rec.status,
                        nextAiringEpisode: null,
                        nextAiringEpisodeNumber: null,
                      }))
                );
              }
            }
            maybeLoadScheduleFallback(d);
          })
          .catch(() => {
            maybeLoadScheduleFallback(null);
          });

        if (s.genres[0] && catalogRefId) {
          getRecommendations(s.genres[0], catalogRefId)
            .then((r) => {
              if (alive && r.length > 0) setSimilar(r);
            })
            .catch(() => undefined);
        }
      })
      .catch(() => alive && setError(true))
      .finally(() => alive && setLoading(false));

    return () => {
      alive = false;
      controller.abort();
    };
  }, [id]);

  const episodeList = useMemo(() => {
    if (!show) return [];
    return [...show.episodes[tab]]
      .map(Number)
      .filter((n) => Number.isFinite(n))
      .sort((a, b) => a - b);
  }, [show, tab]);

  const watchKeyId = show?.canonicalCatalogId ?? id;

  const watchedSet = useMemo(() => {
    const merged = new Set<number>();
    for (const num of watchedMap[`${watchKeyId}:sub`] ?? watchedMap[`${id}:sub`] ?? []) merged.add(num);
    for (const num of watchedMap[`${watchKeyId}:dub`] ?? watchedMap[`${id}:dub`] ?? []) merged.add(num);
    return merged;
  }, [watchedMap, watchKeyId, id]);

  const ranges = useMemo(() => {
    if (episodeList.length <= 100) return [];
    const chunks: { label: string; from: number; to: number }[] = [];
    for (let i = 0; i < episodeList.length; i += 100) {
      const from = episodeList[i];
      const to = episodeList[Math.min(i + 99, episodeList.length - 1)];
      chunks.push({ label: `${from}–${to}`, from, to });
    }
    return chunks;
  }, [episodeList]);

  const visibleEpisodes = useMemo(() => {
    const r = ranges[epRange];
    if (!r) return episodeList;
    return episodeList.filter((n) => n >= r.from && n <= r.to);
  }, [episodeList, ranges, epRange]);

  useEffect(() => setEpRange(0), [tab]);

  const progress = useMemo(() => {
    if (!show) return undefined;
    const list = getWatchProgress();
    return list.find(
      (p) => p.id === show._id || (show.canonicalCatalogId && p.id === show.canonicalCatalogId)
    );
  }, [show]);

  /** Synopsis as plain text — prefer catalog or AniList dossier description. */
  const description = useMemo(
    () => stripHtml(show?.description || dossier?.description),
    [show?.description, dossier?.description]
  );

  // Pre-warm the primary watch episode & hls.js engine the instant this page opens
  // so clicking "Watch Episode 1" or "Continue" starts playing with near-zero wait.
  useEffect(() => {
    if (!show || !episodeList.length) return;
    const targetEp = progress?.ep ?? episodeList[0];
    const targetLang = progress?.lang ?? tab;
    preloadWatchBundle();
    if (show.malId || show.aniListId) {
      prefetchDirectStream({ malId: show.malId, aniListId: show.aniListId }, targetEp, targetLang);
    }
  }, [show, episodeList, progress, tab]);

  const startWatching = useCallback(
    (ep: number, lang: StreamLang) => {
      if (!show) return;
      const targetId = show.canonicalCatalogId ?? show._id;
      navigate(`/watch/${targetId}/${ep}?lang=${lang}`, { state: { show } });
    },
    [navigate, show]
  );

  /* Download opens the episode's own sheet on the watch page — the sources,
     the direct files and the audio track all live with the episode. */
  const downloadEpisode = useCallback(
    (ep: number, lang: StreamLang) => {
      if (!show) return;
      const targetId = show.canonicalCatalogId ?? show._id;
      navigate(`/watch/${targetId}/${ep}?lang=${lang}&download=1`, { state: { show } });
    },
    [navigate, show]
  );

  if (loading) {
    return (
      <main
        data-testid="anime-detail-skeleton"
        className="page-content-compact mx-auto w-full max-w-[1180px] overflow-x-clip px-4 pb-24 md:px-6 md:pb-12"
      >
        <button
          onClick={() => navigate(-1)}
          className="glass press mb-4 ml-1 inline-flex h-9 items-center gap-1.5 rounded-full pl-3 pr-4 text-[12.5px] font-medium text-white/80 transition hover:bg-white/20 hover:text-white"
        >
          <AiOutlineLeft size={14} />
          Back
        </button>

        <section className="card-light relative overflow-hidden rounded-[26px] p-5 md:p-7">
          <div className="flex flex-col gap-6 md:flex-row">
            <div className="relative mx-auto w-[176px] shrink-0 md:mx-0 md:w-[232px]">
              {routePreview?.thumbnail ? (
                <img
                  src={routePreview.thumbnail}
                  alt={routePreview.name ?? ""}
                  className="aspect-[2/3] w-full rounded-[20px] object-cover shadow-[0_20px_50px_-22px_rgba(10,12,24,0.7)] ring-1 ring-white/10 md:aspect-auto md:h-[330px]"
                  decoding="async"
                />
              ) : (
                <div className="shimmer aspect-[2/3] w-full rounded-[20px] md:aspect-auto md:h-[330px]" />
              )}
              {typeof routePreview?.score === "number" && routePreview.score > 0 && (
                <span className="tnum absolute left-3 top-3 flex items-center gap-1.5 rounded-full media-badge px-2.5 py-1 text-[11.5px] font-semibold">
                  <BsStarFill size={9} className="text-amber-300" />
                  {routePreview.score.toFixed(1)}
                </span>
              )}
            </div>
            <div className="min-w-0 flex-1 space-y-3 pt-1">
              {routePreview?.name ? (
                <h1 className="text-2xl font-bold tracking-[-0.025em] text-[var(--ink)] md:text-3xl">
                  {routePreview.name}
                </h1>
              ) : (
                <div className="shimmer h-8 w-2/3 rounded-xl" />
              )}
              <div className="flex flex-wrap gap-2">
                <div className="shimmer h-6 w-20 rounded-full" />
                <div className="shimmer h-6 w-24 rounded-full" />
                <div className="shimmer h-6 w-16 rounded-full" />
              </div>
              <div className="space-y-2 pt-2">
                <div className="shimmer h-3.5 w-full rounded-lg" />
                <div className="shimmer h-3.5 w-11/12 rounded-lg" />
                <div className="shimmer h-3.5 w-3/4 rounded-lg" />
              </div>
              <div className="flex gap-2.5 pt-3">
                <div className="shimmer h-10 w-36 rounded-full" />
                <div className="shimmer h-10 w-28 rounded-full" />
              </div>
            </div>
          </div>
        </section>

        <div className="mt-6 grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_340px]">
          <div className="card-light rounded-[24px] p-5">
            <div className="shimmer mb-4 h-5 w-32 rounded-lg" />
            <div className="grid grid-cols-4 gap-2 sm:grid-cols-6">
              {Array.from({ length: 12 }).map((_, i) => (
                <div key={i} className="shimmer h-10 rounded-xl" />
              ))}
            </div>
          </div>
          <div className="card-light space-y-3 rounded-[24px] p-5">
            <div className="shimmer h-5 w-28 rounded-lg" />
            <div className="shimmer h-10 w-full rounded-xl" />
            <div className="shimmer h-10 w-full rounded-xl" />
          </div>
        </div>
      </main>
    );
  }

  if (error || !show) {
    return (
      <>
        <div className="flex min-h-screen items-center justify-center px-4">
          <div className="card-light rounded-[24px] p-10 text-center">
            <p className="text-[17px] font-semibold text-[var(--ink)]">
              Couldn't load this title
            </p>
            <p className="mt-1.5 text-[13px] text-[var(--ink-soft)]">
              The catalog may be rate-limiting. Try again in a moment.
            </p>
            <div className="mt-5 flex justify-center">
              <BlackPill onClick={() => window.location.reload()}>Retry</BlackPill>
            </div>
          </div>
        </div>
      </>
    );
  }

  const isUnreleased =
    dossier?.rawStatus === "NOT_YET_RELEASED" ||
    /upcoming|not yet/i.test(show.status ?? "") ||
    (episodeList.length === 0 &&
      Boolean(
        dossier?.seasonYear &&
          dossier.seasonYear >= new Date().getFullYear() &&
          !/finish|complete/i.test(show.status ?? "")
      ));

  const totalEps = dossier?.episodes ?? show.episodeCount ?? (episodeList.length || null);
  const epLabel = totalEps
    ? isUnreleased
      ? `${totalEps} ${totalEps === 1 ? "episode" : "episodes"} planned`
      : `${totalEps} ${totalEps === 1 ? "episode" : "episodes"}`
    : isUnreleased
      ? "Episodes TBA"
      : `${episodeList.length} episodes`;

  const seasonKey =
    dossier?.season ??
    (show.season?.season ? SEASON_NAMES_BY_INDEX[show.season.season] ?? null : null);
  const seasonYear = dossier?.seasonYear ?? show.season?.year ?? null;
  const prettySeasonWord = seasonKey
    ? seasonKey.charAt(0) + seasonKey.slice(1).toLowerCase()
    : null;
  const seasonLabel =
    prettySeasonWord && seasonYear
      ? `${prettySeasonWord} ${seasonYear}`
      : seasonYear
        ? String(seasonYear)
        : dossier?.startDate?.year
          ? String(dossier.startDate.year)
          : null;
  const premiereDateLabel =
    dossier?.startDate?.year && dossier?.startDate?.month
      ? formatReleaseWindow({ startDate: dossier.startDate })
      : null;

  const genres = (show.genres.length ? show.genres : dossier?.genres ?? []).slice(0, 4);
  const allGenres = show.genres.length ? show.genres : dossier?.genres ?? [];
  const studios = show.studios.length ? show.studios : dossier?.studios ?? [];
  const trailerId = show.trailerId ?? dossier?.trailerId ?? null;
  const statusDisplay = dossier?.status ?? show.status;

  const nextBroadcast = scheduleSlot
    ? { episode: scheduleSlot.episode, airingAt: scheduleSlot.airingAt }
    : dossier?.nextAiringEpisode && dossier.nextAiringEpisode.airingAt > nowSec - 15 * 60
      ? {
          episode: dossier.nextAiringEpisode.episode,
          airingAt: dossier.nextAiringEpisode.airingAt,
        }
      : show.nextAiringEpisode && show.nextAiringEpisode > nowSec - 15 * 60
        ? {
            episode:
              show.nextAiringEpisodeNumber ??
              (episodeList.length > 0 ? episodeList[episodeList.length - 1] + 1 : 1),
            airingAt: show.nextAiringEpisode,
          }
        : null;

  const isReleasingOrUpcoming =
    isUnreleased ||
    Boolean(nextBroadcast) ||
    /releas|ongoing|airing|not yet|upcoming/i.test(statusDisplay ?? "");

  const catalogRefId =
    show.canonicalCatalogId ?? (show._id.startsWith("al-") ? null : show._id);

  return (
    <>
      <main className="page-content-compact mx-auto w-full max-w-[1180px] overflow-x-clip px-4 pb-24 md:px-6 md:pb-12">
        <button
          onClick={() => navigate(-1)}
          className="glass press mb-4 ml-1 inline-flex h-9 items-center gap-1.5 rounded-full pl-3 pr-4 text-[12.5px] font-medium text-white/80 transition hover:bg-white/20 hover:text-white"
        >
          <AiOutlineLeft size={14} />
          Back
        </button>

        {/* ── hero ─────────────────────────────────────────── */}
        <section className="card-light rise relative z-20 overflow-visible rounded-[26px] p-5 md:p-7">
          <div className="flex flex-col gap-6 md:flex-row">
            {show.thumbnail && (
              <div className="relative mx-auto w-[176px] shrink-0 md:mx-0 md:w-[232px]">
                <img
                  src={show.thumbnail}
                  alt={show.name}
                  className="aspect-[2/3] w-full rounded-[20px] object-cover shadow-[0_20px_50px_-22px_rgba(10,12,24,0.7)] ring-1 ring-white/10 md:aspect-auto md:h-[330px]"
                  decoding="async" />
                {typeof show.score === "number" && show.score > 0 && (
                  <span className="tnum absolute left-3 top-3 flex items-center gap-1.5 rounded-full media-badge px-2.5 py-1 text-[11.5px] font-semibold">
                    <BsStarFill size={9} className="text-amber-300" />
                    {show.score.toFixed(1)}
                  </span>
                )}
              </div>
            )}

            <div className="flex min-w-0 flex-1 flex-col">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-[10.5px] font-semibold uppercase tracking-[0.11em] text-[var(--ink-faint)]">
                  {dossier?.format ?? show.type ?? "Series"}
                  {seasonLabel ? ` · ${seasonLabel}` : ""}
                </p>
                {isUnreleased && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent)]/20 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-[0.08em] text-[var(--accent)]">
                    <BsLightningChargeFill size={9} />
                    Upcoming
                  </span>
                )}
              </div>

              <h1 className="mt-1.5 break-words text-[28px] font-semibold leading-[1.08] tracking-[-0.035em] text-[var(--ink)] md:text-[36px]">
                {show.name}
              </h1>
              {(show.englishName || show.nativeName) && (
                <p className="mt-1.5 truncate text-[13px] text-[var(--ink-soft)]">
                  {[show.englishName, show.nativeName].filter(Boolean).join(" · ")}
                </p>
              )}

              <div className="mt-3.5 flex flex-wrap gap-1.5">
                <span className="chip-dark">{epLabel}</span>
                {statusDisplay && <span className="chip-dark">{statusDisplay}</span>}
                {show.rating && <span className="chip-dark">{show.rating}</span>}
                {genres.map((g) => (
                  <span key={g} className="chip-dark">
                    {g}
                  </span>
                ))}
              </div>

              {description && (
                <p
                  className={`mt-4 whitespace-pre-line break-words text-[13.5px] leading-relaxed text-[var(--ink-soft)] ${
                    showAllSynopsis ? "" : "line-clamp-3"
                  }`}
                >
                  {description}
                </p>
              )}
              {description.length > 260 && (
                <button
                  onClick={() => setShowAllSynopsis((c) => !c)}
                  className="mt-1.5 self-start text-[12.5px] font-semibold text-[var(--accent)] transition hover:underline"
                >
                  {showAllSynopsis ? "Show less" : "Show more"}
                </button>
              )}

              {nextBroadcast && (
                <div className="mt-4 flex flex-wrap items-center justify-between gap-2.5 rounded-[16px] border border-white/[0.1] bg-white/[0.05] px-3.5 py-2.5">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12.5px]">
                    <span className="inline-flex items-center gap-1.5 whitespace-nowrap font-semibold text-[var(--ink)]">
                      <BsClock size={13} className="shrink-0 text-[var(--accent)]" />
                      Episode {nextBroadcast.episode}
                    </span>
                    <span className="text-white/30">·</span>
                    <span className="text-[var(--ink-soft)]">
                      {formatBroadcastDateTime(nextBroadcast.airingAt)}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="tnum chip-dark">
                      <RelativeAiringLabel airingAt={nextBroadcast.airingAt} />
                    </span>
                    <Link
                      to="/schedule"
                      className="text-[11.5px] font-semibold text-[var(--accent)] transition hover:underline"
                    >
                      Schedule →
                    </Link>
                  </div>
                </div>
              )}

              <div data-tour="anime-actions" className="mt-5 flex flex-wrap items-center gap-2.5 pb-0.5">
                {progress ? (
                  <BlackPill onClick={() => startWatching(progress.ep, progress.lang)}>
                    <BsFillPlayFill size={14} />
                    Resume episode {progress.ep}
                  </BlackPill>
                ) : episodeList.length > 0 ? (
                  <BlackPill onClick={() => startWatching(episodeList[0], tab)}>
                    <BsFillPlayFill size={14} />
                    Watch episode 1
                  </BlackPill>
                ) : null}

                <TrackingPanel id={watchKeyId} controls="status" />

                {isReleasingOrUpcoming && (
                  <RemindButton
                    variant="pill"
                    tone="light"
                    label={isUnreleased ? "Premiere alert" : "Episode alerts"}
                    activeLabel="Alerts on"
                    target={{
                      catalogId: catalogRefId,
                      aniListId: show.aniListId,
                      malId: show.malId,
                      title: show.englishName || show.name,
                      altTitle: show.name,
                      cover: show.thumbnail,
                      nextEpisode: nextBroadcast?.episode ?? (isUnreleased ? 1 : null),
                      nextAiringAt: nextBroadcast?.airingAt ?? null,
                    }}
                  />
                )}

                {(episodeList.length > 0 || progress) && (
                  <GhostPill
                    onClick={() => downloadEpisode(progress?.ep ?? episodeList[0], tab)}
                  >
                    <BsDownload size={11} />
                    Download
                  </GhostPill>
                )}

                {show.episodes.dub.length > 0 && show.episodes.sub.length > 0 && (
                  <LightSegmented
                    label="Audio"
                    segments={[
                      { id: "sub" as const, label: "Sub" },
                      { id: "dub" as const, label: "Dub" },
                    ]}
                    value={tab}
                    onChange={(t) => setTab(t)}
                  />
                )}

                {trailerId && (
                  <GhostPill
                    onClick={() =>
                      document
                        .getElementById("trailer")
                        ?.scrollIntoView({ behavior: "smooth", block: "start" })
                    }
                  >
                    <BsFillPlayFill size={11} />
                    Trailer
                  </GhostPill>
                )}
                {progress && <SuccessChip>Continue where you left off</SuccessChip>}
              </div>
            </div>
          </div>
        </section>

        {/* ── body ─────────────────────────────────────────── */}
        <div className="mt-6 grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_340px]">
          <div className="min-w-0 space-y-5">
            {/* Upcoming Episode / Premiere Schedule */}
            <UpcomingEpisodesCard
              show={show}
              dossier={dossier}
              nextBroadcast={nextBroadcast}
              playableEpisodes={episodeList}
              onWatchEpisode={(ep) => startWatching(ep, tab)}
            />

            {/* Playable Episodes (hidden only when unreleased with 0 episodes, where Premiere card leads) */}
            {(!isUnreleased || episodeList.length > 0) && (
              <div data-tour="anime-episodes">
              <Card
                title="Episodes"
                meta={
                  watchedSet.size > 0
                    ? `${watchedSet.size} of ${episodeList.length} watched`
                    : `${episodeList.length} available`
                }
                badge={
                  <IconBadge tone="ink">
                    <BsFillPlayFill size={14} />
                  </IconBadge>
                }
                action={
                  show.episodes.dub.length > 0 && show.episodes.sub.length > 0 ? (
                    <LightSegmented
                      segments={[
                        { id: "sub" as const, label: "Sub" },
                        { id: "dub" as const, label: "Dub" },
                      ]}
                      value={tab}
                      onChange={(t) => setTab(t)}
                    />
                  ) : undefined
                }
              >
                {episodeList.length === 0 ? (
                  <p className="py-6 text-center text-[13px] text-[var(--ink-soft)]">
                    No episodes found on the streaming servers yet.
                  </p>
                ) : (
                  <>
                    <BatchDownloadControl
                      showId={watchKeyId}
                      title={show.name}
                      poster={show.thumbnail}
                      episodes={episodeList}
                      watched={watchedSet}
                      lang={tab}
                      ids={{ malId: show.malId, aniListId: show.aniListId }}
                    />
                    {(ranges.length > 0 || episodeList.length > 24) && (
                      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                        {ranges.length > 0 ? (
                          <div className="light-scroll flex min-w-0 flex-1 gap-1.5 overflow-x-auto pb-1">
                            {ranges.map((r, i) => (
                              <button
                                key={r.label}
                                onClick={() => setEpRange(i)}
                                className={`tnum shrink-0 rounded-full px-3 py-1.5 text-[11.5px] font-semibold transition ${
                                  i === epRange
                                    ? "glass liquid-primary text-white"
                                    : "bg-white/[0.05] text-[var(--ink-soft)] hover:bg-white/10"
                                }`}
                              >
                                {r.label}
                              </button>
                            ))}
                          </div>
                        ) : (
                          <span className="text-[11.5px] text-[var(--ink-soft)]">
                            Jump directly to any episode
                          </span>
                        )}

                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            const target = Number(jumpEp.trim());
                            if (!Number.isFinite(target) || target <= 0) return;
                            const lastEpisode =
                              episodeList.length > 0 ? episodeList[episodeList.length - 1] : undefined;
                            const exact = episodeList.includes(target)
                              ? target
                              : episodeList.find((n) => n >= target) ?? lastEpisode;
                            if (exact !== undefined) {
                              setJumpEp("");
                              startWatching(exact, tab);
                            }
                          }}
                          className="flex shrink-0 items-center gap-1.5"
                        >
                          <input
                            type="number"
                            min={episodeList[0] ?? 1}
                            max={(episodeList.length > 0 ? episodeList[episodeList.length - 1] : undefined) ?? 9999}
                            inputMode="numeric"
                            value={jumpEp}
                            onChange={(e) => setJumpEp(e.target.value)}
                            placeholder={`Ep 1–${(episodeList.length > 0 ? episodeList[episodeList.length - 1] : undefined) ?? episodeList.length}`}
                            aria-label="Jump to episode number"
                            className="tnum h-9 w-28 rounded-full border border-white/15 bg-white/[0.06] px-3 text-[12px] text-white placeholder:text-white/40 focus:border-[var(--accent)] focus:outline-none"
                          />
                          <button
                            type="submit"
                            className="press h-9 rounded-full bg-white/12 px-3 text-[11.5px] font-semibold text-white transition hover:bg-white/22"
                          >
                            Go
                          </button>
                        </form>
                      </div>
                    )}

                    <div className="light-scroll grid max-h-[320px] grid-cols-5 gap-1.5 overflow-y-auto sm:grid-cols-8 md:grid-cols-10">
                      {visibleEpisodes.map((ep) => {
                        const isWatched = watchedSet.has(ep);
                        const isCurrent = progress?.ep === ep;
                        return (
                          <button
                            key={ep}
                            onClick={() => startWatching(ep, tab)}
                            onPointerEnter={() => {
                              if (show.malId || show.aniListId) {
                                prefetchDirectStream({ malId: show.malId, aniListId: show.aniListId }, ep, tab);
                              }
                            }}
                            className={`press tnum relative rounded-[12px] py-2.5 text-[12.5px] font-semibold transition ${
                              isCurrent
                                ? "glass liquid-primary text-white"
                                : isWatched
                                  ? "bg-[var(--accent)]/15 text-[var(--accent)] hover:bg-[var(--accent)]/25"
                                  : "bg-white/[0.05] text-[var(--ink)] hover:bg-white/10"
                            }`}
                          >
                            {ep}
                            {isWatched && !isCurrent && (
                              <span className="absolute bottom-1 left-1/2 h-1 w-1 -translate-x-1/2 rounded-full bg-[var(--accent)]" />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </>
                )}
              </Card>
              </div>
            )}

            {/* Seasons, Sequels, Movies & Upcoming Franchise Entries */}
            <SeasonsSection
              currentShow={show}
              dossier={dossier}
              catalogRelated={related}
            />

            {trailerId && (
              <Reveal>
                <Suspense fallback={null}>
                  <TrailerSection
                    trailerId={trailerId}
                    title={show.name}
                    banner={show.banner ?? dossier?.banner}
                    poster={show.thumbnail}
                  />
                </Suspense>
              </Reveal>
            )}

            <Reveal>
              <Suspense fallback={null}>
                <CharacterRail
                  characters={show.characters}
                  onSelectCharacter={(c) =>
                    setExplorerTarget({
                      kind: "character",
                      name: c.name,
                      native: c.native,
                      image: c.image,
                      role: c.role,
                    })
                  }
                />
              </Suspense>
            </Reveal>

            <Reveal>
              <Suspense fallback={null}>
                <VoiceActorsRail
                  show={show}
                  onSelectActor={(va) =>
                    setExplorerTarget({
                      kind: "va",
                      staffId: va.aniListId,
                      name: va.name,
                      native: va.native,
                      image: va.image,
                    })
                  }
                  onSelectCharacter={(c) =>
                    setExplorerTarget({
                      kind: "character",
                      name: c.name,
                      native: c.native,
                      image: c.image,
                      role: c.role,
                    })
                  }
                />
              </Suspense>
            </Reveal>

            <Reveal>
              <Suspense fallback={null}>
                <ThemeSongsSection
                  malId={show.malId}
                  title={show.name}
                  englishName={show.englishName}
                  nativeName={show.nativeName}
                  poster={show.thumbnail ?? undefined}
                  themes={show.themes}
                />
              </Suspense>
            </Reveal>

            <Reveal>
              <Suspense fallback={null}>
                <ReviewsSection animeId={show._id} title={show.name} />
              </Suspense>
            </Reveal>
          </div>

          {/* ── right column ───────────────────────────────── */}
          <aside className="min-w-0 space-y-5">
            <Card
              title="Rating and share"
              className="relative z-10 overflow-visible"
              meta="Saved on this device"
              badge={
                <IconBadge tone="success">
                  <span className="text-[13px] font-bold">✓</span>
                </IconBadge>
              }
            >
              <TrackingPanel id={watchKeyId} controls="rating-share" />
            </Card>

            <Card
              title="Details"
              badge={
                <IconBadge tone="ink">
                  <span className="text-[13px] font-bold">i</span>
                </IconBadge>
              }
            >
              <InfoRow
                label="Score"
                value={show.score ? show.score.toFixed(1) : isUnreleased ? "Unreleased" : "—"}
              />
              <InfoRow label="Format" value={dossier?.format ?? show.type ?? "TV"} />
              <InfoRow label="Episodes" value={epLabel} />
              {dossier?.duration && (
                <InfoRow label="Duration" value={`${dossier.duration} min`} />
              )}
              <InfoRow label="Status" value={statusDisplay ?? "—"} />
              {nextBroadcast && (
                <InfoRow
                  label="Next broadcast"
                  value={
                    <>
                      Ep {nextBroadcast.episode} ·{" "}
                      <RelativeAiringLabel airingAt={nextBroadcast.airingAt} />
                    </>
                  }
                />
              )}
              <InfoRow label="Season" value={seasonLabel ?? "—"} />
              {premiereDateLabel && (
                <InfoRow label="Premiere" value={premiereDateLabel} />
              )}
              {dossier?.source && <InfoRow label="Source" value={dossier.source} />}
              <InfoRow
                label="Studios"
                value={
                  studios.length ? (
                    <button
                      type="button"
                      data-testid="studio-explorer-btn"
                      onClick={() => setExplorerTarget({ kind: "studio", name: studios[0] })}
                      className="press inline-flex items-center gap-1 rounded-full bg-white/[0.08] px-2.5 py-0.5 text-[12px] font-semibold text-[var(--accent)] transition hover:bg-white/15"
                    >
                      {studios[0]}
                    </button>
                  ) : (
                    "—"
                  )
                }
              />
              {!isUnreleased && (
                <InfoRow
                  label="Sub / Dub"
                  value={`${show.episodes.sub.length} / ${show.episodes.dub.length}`}
                />
              )}
            </Card>

            {allGenres.length > 0 && (
              <Card title="Genres">
                <div className="flex flex-wrap gap-1.5">
                  {allGenres.map((g) => (
                    <button
                      key={g}
                      onClick={() => navigate(`/browse?genres=${encodeURIComponent(g)}`)}
                      className="press"
                    >
                      <DarkChip>{g}</DarkChip>
                    </button>
                  ))}
                </div>
              </Card>
            )}

            <Card
              title="Jump to"
              badge={
                <IconBadge tone="warm">
                  <BsFillPlayFill size={13} />
                </IconBadge>
              }
            >
              <div className="space-y-2">
                {episodeList.length > 0 && (
                  <GhostPill
                    className="w-full"
                    onClick={() => startWatching(progress?.ep ?? episodeList[0], tab)}
                  >
                    {progress ? `Episode ${progress.ep}` : "Episode 1"}
                  </GhostPill>
                )}
                <GhostPill
                  className="w-full"
                  onClick={() =>
                    navigate(isUnreleased ? "/schedule?tab=upcoming" : "/schedule")
                  }
                >
                  <BsCalendarWeek size={11} />
                  {isUnreleased ? "Upcoming premieres" : "Broadcast schedule"}
                </GhostPill>
                <GhostPill
                  className="w-full"
                  onClick={() =>
                    navigate(
                      prettySeasonWord && seasonYear
                        ? `/seasons?season=${prettySeasonWord}&year=${seasonYear}`
                        : "/seasons"
                    )
                  }
                >
                  {seasonLabel ? `${seasonLabel} lineup` : "Seasonal archive"}
                </GhostPill>
                <GhostPill className="w-full" onClick={() => navigate("/mylist")}>
                  My list
                </GhostPill>
              </div>
            </Card>
          </aside>
        </div>

        {/* ── recommendations rail ─────────────────────────── */}
        {similar.length > 0 && (
          <div className="mt-14">
            <Reveal>
              <div>
                <SectionHeader title="You may also like" />
                <div className="no-scrollbar flex gap-3 overflow-x-auto pb-1">
                  {similar.map((s) => (
                    <div key={s._id} className="w-36 shrink-0 md:w-44">
                      <AnimeCard show={s} />
                    </div>
                  ))}
                </div>
              </div>
            </Reveal>
          </div>
        )}
      </main>

      <Footer />

      {explorerTarget && (
        <Suspense fallback={null}>
          <ExplorerSheet target={explorerTarget} onClose={() => setExplorerTarget(null)} />
        </Suspense>
      )}
    </>
  );
}
