import { findCatalogMatch } from "@/lib/animeIdentity";
import React, { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  BsArrowRight,
  BsCheckCircleFill,
  BsCircle,
  BsCollectionPlayFill,
  BsLightningChargeFill,
  BsStarFill,
} from "react-icons/bs";
import RemindButton from "./RemindButton";
import { Card, IconBadge, LightSegmented } from "./ui";
import useUserList, { STATUS_META } from "@/lib/userlist";
import {
  computeFranchiseProgress,
  lookupFranchiseUserEntry,
  sortFranchiseEntries,
  type WatchOrderMode,
} from "@/lib/watchOrder";
import type { AniListDossier } from "@/server/anilist";
import type { RelatedShow, ShowDetail } from "@/server/allanime";
import { formatRelativeAiring, formatReleaseWindow } from "@/server/schedule";

interface SeasonsSectionProps {
  currentShow: ShowDetail;
  dossier: AniListDossier | null;
  catalogRelated: RelatedShow[];
}

interface UnifiedSeasonEntry {
  key: string;
  routeId: string;
  catalogId: string | null;
  aniListId: number | null;
  malId: number | null;
  title: string;
  cover: string | null;
  format: string | null;
  status: string | null;
  isUpcoming: boolean;
  isAiring: boolean;
  isCurrent: boolean;
  relationLabel: string;
  relationOrder: number;
  year: number | null;
  seasonIndex: number;
  releaseLabel: string | null;
  episodes: number | null;
  score: number | null;
  nextEpisode: number | null;
  nextAiringAt: number | null;
}

const SEASON_ORDER: Record<string, number> = {
  WINTER: 1,
  SPRING: 2,
  SUMMER: 3,
  FALL: 4,
};

const INDEX_TO_SEASON: Record<number, "WINTER" | "SPRING" | "SUMMER" | "FALL"> = {
  1: "WINTER",
  2: "SPRING",
  3: "SUMMER",
  4: "FALL",
};

function relationRank(rel: string, isCurrent: boolean): number {
  if (isCurrent) return 20;
  const u = rel.toUpperCase().replace(/\s+/g, "_");
  if (u === "PREQUEL") return 10;
  if (u === "PARENT") return 15;
  if (u === "SEQUEL") return 30;
  if (u === "SIDE_STORY") return 40;
  if (u === "SPIN_OFF") return 45;
  if (u === "ALTERNATIVE") return 50;
  if (u === "SUMMARY") return 60;
  return 55;
}

function prettyRelation(rel: string, isCurrent: boolean): string {
  if (isCurrent) return "Viewing";
  const clean = rel.replace(/_/g, " ").toLowerCase();
  return clean.replace(/\b\w/g, (c) => c.toUpperCase());
}

const SeasonsSection: React.FC<SeasonsSectionProps> = ({
  currentShow,
  dossier,
  catalogRelated,
}) => {
  const [orderMode, setOrderMode] = useState<WatchOrderMode>("chronological");
  const userEntries = useUserList((s) => s.entries);
  const setStatus = useUserList((s) => s.setStatus);

  const rawEntries = useMemo<UnifiedSeasonEntry[]>(() => {
    const catalogShows = catalogRelated.map((r) => r.show);

    const usedCatalogIds = new Set<string>([currentShow._id]);
    if (currentShow.canonicalCatalogId) {
      usedCatalogIds.add(currentShow.canonicalCatalogId);
    }
    const usedAniIds = new Set<number>();
    if (currentShow.aniListId) usedAniIds.add(currentShow.aniListId);
    if (dossier?.aniListId) usedAniIds.add(dossier.aniListId);

    const list: UnifiedSeasonEntry[] = [];

    /* 1. Current anime entry for clear franchise orientation */
    const curSeasonKey =
      dossier?.season ??
      (currentShow.season?.season
        ? INDEX_TO_SEASON[currentShow.season.season] ?? null
        : null);
    const curYear = dossier?.seasonYear ?? currentShow.season?.year ?? null;
    const curUpcoming =
      dossier?.rawStatus === "NOT_YET_RELEASED" ||
      /upcoming|not yet/i.test(currentShow.status ?? "");
    const curAiring =
      dossier?.rawStatus === "RELEASING" ||
      /airing|releasing|ongoing/i.test(currentShow.status ?? "");

    list.push({
      key: `current-${currentShow._id}`,
      routeId: currentShow._id,
      catalogId: currentShow.canonicalCatalogId ?? (currentShow._id.startsWith("al-") ? null : currentShow._id),
      aniListId: dossier?.aniListId ?? currentShow.aniListId,
      malId: dossier?.malId ?? currentShow.malId,
      title: currentShow.englishName || currentShow.name,
      cover: currentShow.thumbnail,
      format: dossier?.format ?? currentShow.type ?? "TV",
      status: dossier?.status ?? currentShow.status,
      isUpcoming: curUpcoming,
      isAiring: curAiring,
      isCurrent: true,
      relationLabel: "Current",
      relationOrder: relationRank("CURRENT", true),
      year: curYear ?? dossier?.startDate?.year ?? null,
      seasonIndex: curSeasonKey ? SEASON_ORDER[curSeasonKey] ?? 5 : 5,
      releaseLabel:
        curSeasonKey || curYear || dossier?.startDate?.year
          ? formatReleaseWindow({
              season: curSeasonKey,
              seasonYear: curYear,
              startDate: dossier?.startDate ?? null,
            })
          : null,
      episodes: dossier?.episodes ?? currentShow.episodeCount,
      score: currentShow.score ?? dossier?.score ?? null,
      nextEpisode:
        dossier?.nextAiringEpisode?.episode ??
        currentShow.nextAiringEpisodeNumber ??
        null,
      nextAiringAt:
        dossier?.nextAiringEpisode?.airingAt ??
        currentShow.nextAiringEpisode ??
        null,
    });

    /* 2. AniList franchise relations (includes unreleased upcoming seasons!) */
    for (const rel of dossier?.relations ?? []) {
      if (usedAniIds.has(rel.aniListId)) continue;
      usedAniIds.add(rel.aniListId);

      const matchedShow = findCatalogMatch(catalogShows, rel);
      const matchedCatalogId = matchedShow && !matchedShow._id.startsWith("al-") ? matchedShow._id : null;
      if (matchedCatalogId) usedCatalogIds.add(matchedCatalogId);

      const isUpcoming = rel.rawStatus === "NOT_YET_RELEASED";
      const isAiring = rel.rawStatus === "RELEASING";
      const relYear = rel.seasonYear ?? rel.startDate?.year ?? null;

      list.push({
        key: `al-${rel.aniListId}`,
        routeId: matchedCatalogId ?? `al-${rel.aniListId}`,
        catalogId: matchedCatalogId,
        aniListId: rel.aniListId,
        malId: rel.malId ?? matchedShow?.malId ?? null,
        title: rel.title,
        cover: rel.cover ?? matchedShow?.thumbnail ?? null,
        format: rel.format ?? matchedShow?.type ?? null,
        status: rel.status,
        isUpcoming,
        isAiring,
        isCurrent: false,
        relationLabel: prettyRelation(rel.relationType, false),
        relationOrder: relationRank(rel.relationType, false),
        year: relYear,
        seasonIndex: rel.season ? SEASON_ORDER[rel.season] ?? 5 : 5,
        releaseLabel:
          rel.season || relYear || rel.startDate
            ? formatReleaseWindow({
                season: rel.season,
                seasonYear: rel.seasonYear,
                startDate: rel.startDate,
              })
            : isUpcoming
              ? "Announced"
              : null,
        episodes: rel.episodes ?? matchedShow?.episodeCount ?? null,
        score: matchedShow?.score ?? rel.score,
        nextEpisode:
          rel.nextAiringEpisode?.episode ??
          matchedShow?.nextAiringEpisodeNumber ??
          null,
        nextAiringAt:
          rel.nextAiringEpisode?.airingAt ??
          matchedShow?.nextAiringEpisode ??
          null,
      });
    }

    /* 3. Any remaining AllAnime relations not already merged */
    for (const rel of catalogRelated) {
      if (usedCatalogIds.has(rel.show._id)) continue;
      if (rel.show.aniListId && usedAniIds.has(rel.show.aniListId)) continue;
      usedCatalogIds.add(rel.show._id);

      const isUpcoming = /upcoming|not yet/i.test(rel.show.status ?? "");
      const isAiring = /airing|releasing|ongoing/i.test(rel.show.status ?? "");

      list.push({
        key: `cat-${rel.show._id}`,
        routeId: rel.show._id,
        catalogId: rel.show._id.startsWith("al-") ? null : rel.show._id,
        aniListId: rel.show.aniListId,
        malId: rel.show.malId,
        title: rel.show.name,
        cover: rel.show.thumbnail,
        format: rel.show.type,
        status: rel.show.status,
        isUpcoming,
        isAiring,
        isCurrent: false,
        relationLabel: prettyRelation(rel.relation, false),
        relationOrder: relationRank(rel.relation, false),
        year: null,
        seasonIndex: 5,
        releaseLabel: isUpcoming ? "Upcoming" : null,
        episodes: rel.show.episodeCount,
        score: rel.show.score,
        nextEpisode: rel.show.nextAiringEpisodeNumber ?? null,
        nextAiringAt: rel.show.nextAiringEpisode ?? null,
      });
    }

    return list;
  }, [currentShow, dossier, catalogRelated]);

  const entries = useMemo(
    () => sortFranchiseEntries(rawEntries, orderMode),
    [rawEntries, orderMode]
  );

  const progress = useMemo(
    () => computeFranchiseProgress(entries, userEntries),
    [entries, userEntries]
  );

  // Only show when there is at least one related season/movie/entry besides the current show
  if (entries.length <= 1) return null;

  const upcomingSequel = entries.find(
    (e) => !e.isCurrent && e.isUpcoming && e.relationOrder <= 35
  );

  const nonCurrentCount = entries.length - 1;
  const upcomingCount = entries.filter((e) => !e.isCurrent && e.isUpcoming).length;

  const toggleCompleted = (entry: UnifiedSeasonEntry, event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const targetId = entry.catalogId ?? entry.routeId;
    const existing = lookupFranchiseUserEntry(entry, userEntries);
    setStatus(targetId, existing?.status === "completed" ? null : "completed");
  };

  return (
    <Card
      title="Seasons & Watch Order"
      meta={`${entries.length} entries · ${progress.completedCount}/${progress.totalCount} completed${upcomingCount > 0 ? ` · ${upcomingCount} upcoming` : ""}`}
      badge={
        <IconBadge tone={upcomingSequel ? "accent" : "ink"}>
          <BsCollectionPlayFill size={13} />
        </IconBadge>
      }
      action={
        <LightSegmented
          segments={[
            { id: "chronological" as const, label: "Chronological" },
            { id: "release" as const, label: "Release" },
          ]}
          value={orderMode}
          onChange={setOrderMode}
        />
      }
    >
      {/* Franchise completion progress bar */}
      <div className="mb-4 flex items-center gap-3" data-testid="watch-order-progress">
        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-white/[0.08]">
          <div
            className="h-full rounded-full bg-gradient-to-r from-[var(--accent)] to-[#34c759] transition-all duration-500"
            style={{ width: `${progress.percent}%` }}
          />
        </div>
        <span className="tnum text-[11px] font-semibold text-[var(--ink-soft)]">
          {progress.percent}% complete
        </span>
      </div>
      {/* Prominent banner when an upcoming sequel / next season is announced */}
      {upcomingSequel && (
        <div className="mb-4 flex flex-col justify-between gap-3.5 rounded-[18px] border border-[var(--accent)]/30 bg-[var(--accent)]/[0.08] p-3.5 sm:flex-row sm:items-center sm:p-4">
          <Link
            to={`/anime/${upcomingSequel.routeId}`}
            className="group flex min-w-0 items-center gap-3.5"
          >
            <div className="h-16 w-12 shrink-0 overflow-hidden rounded-[10px] bg-white/[0.06] ring-1 ring-white/[0.12]">
              {upcomingSequel.cover ? (
                <img
                  src={upcomingSequel.cover}
                  alt={upcomingSequel.title}
                  loading="lazy"
                  className="h-full w-full object-cover transition duration-500 group-hover:scale-105"
                  decoding="async" />
              ) : null}
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent)]/22 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-[0.08em] text-[var(--accent)]">
                  <BsLightningChargeFill size={9} />
                  Upcoming {upcomingSequel.relationLabel}
                </span>
                {upcomingSequel.releaseLabel && (
                  <span className="text-[11.5px] font-medium text-[var(--ink-soft)]">
                    {upcomingSequel.releaseLabel}
                  </span>
                )}
              </div>
              <p className="mt-1 line-clamp-1 text-[14.5px] font-semibold tracking-[-0.015em] text-[var(--ink)] transition group-hover:text-[var(--accent)]">
                {upcomingSequel.title}
              </p>
              <p className="mt-0.5 text-[11.5px] text-[var(--ink-muted)]">
                {upcomingSequel.nextAiringAt
                  ? `Episode ${upcomingSequel.nextEpisode ?? 1} ${formatRelativeAiring(upcomingSequel.nextAiringAt).text}`
                  : "Dedicated season page with synopsis, cast & release alerts"}
              </p>
            </div>
          </Link>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <RemindButton
              variant="pill"
              tone="light"
              label="Notify me"
              activeLabel="Alert set"
              target={{
                catalogId: upcomingSequel.catalogId,
                aniListId: upcomingSequel.aniListId,
                malId: upcomingSequel.malId,
                title: upcomingSequel.title,
                cover: upcomingSequel.cover,
                nextEpisode: upcomingSequel.nextEpisode ?? 1,
                nextAiringAt: upcomingSequel.nextAiringAt,
              }}
            />
            <Link
              to={`/anime/${upcomingSequel.routeId}`}
              className="press inline-flex items-center gap-1.5 rounded-full bg-white px-3.5 py-2 text-[12px] font-semibold text-[#0a0b0e] transition hover:bg-white/90"
            >
              Season page
              <BsArrowRight size={11} />
            </Link>
          </div>
        </div>
      )}

      {/* Chronological season & franchise cards */}
      <div
        className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3"
        aria-label={`${nonCurrentCount} related seasons and entries`}
      >
        {entries.map((entry, idx) => {
          const userEntry = lookupFranchiseUserEntry(entry, userEntries);
          const isDone = userEntry?.status === "completed";
          const badgeClass = entry.isCurrent
            ? "bg-white text-[#0a0b0e]"
            : entry.isUpcoming
              ? "bg-[var(--accent)]/22 text-[var(--accent)]"
              : entry.isAiring
                ? "bg-[#30d158]/20 text-[#30d158]"
                : "bg-white/[0.09] text-[var(--ink-soft)]";

          const statusTag = entry.isCurrent
            ? entry.isUpcoming
              ? "Viewing · Upcoming"
              : "Viewing"
            : entry.isUpcoming
              ? `Upcoming · ${entry.relationLabel}`
              : entry.isAiring
                ? `Airing · ${entry.relationLabel}`
                : entry.relationLabel;

          const inner = (
            <>
              <button
                type="button"
                aria-label={isDone ? `Unmark ${entry.title} as completed` : `Mark ${entry.title} as completed`}
                title={isDone ? "Completed — click to uncheck" : "Mark completed in My List"}
                onClick={(ev) => toggleCompleted(entry, ev)}
                className={`press flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition ${
                  isDone
                    ? "text-[#34c759] hover:bg-[#34c759]/15"
                    : "text-white/35 hover:bg-white/10 hover:text-white/80"
                }`}
              >
                {isDone ? <BsCheckCircleFill size={16} /> : <BsCircle size={15} />}
              </button>

              <div className="h-[78px] w-[56px] shrink-0 overflow-hidden rounded-[11px] bg-white/[0.05] ring-1 ring-white/[0.08]">
                {entry.cover ? (
                  <img
                    src={entry.cover}
                    alt={entry.title}
                    loading="lazy"
                    className="h-full w-full object-cover transition duration-500 group-hover:scale-105"
                    decoding="async" />
                ) : null}
              </div>

              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="tnum text-[10px] font-bold text-white/45">#{idx + 1}</span>
                  <span
                    className={`inline-flex items-center rounded-full px-2 py-0.5 text-[9.5px] font-bold uppercase tracking-[0.07em] ${badgeClass}`}
                  >
                    {statusTag}
                  </span>
                  {userEntry?.status && (
                    <span className="rounded-full bg-[#34c759]/18 px-2 py-0.5 text-[9.5px] font-semibold text-[#34c759]">
                      {STATUS_META[userEntry.status].label}
                    </span>
                  )}
                  {entry.format && (
                    <span className="text-[10.5px] font-medium text-[var(--ink-faint)]">
                      {entry.format}
                    </span>
                  )}
                </div>

                <p className="mt-1 line-clamp-2 text-[13px] font-semibold leading-snug tracking-[-0.01em] text-[var(--ink)] transition group-hover:text-white">
                  {entry.title}
                </p>

                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[var(--ink-muted)]">
                  {entry.releaseLabel && <span>{entry.releaseLabel}</span>}
                  {entry.episodes ? (
                    <span className="tnum">
                      {entry.episodes} {entry.episodes === 1 ? "ep" : "eps"}
                    </span>
                  ) : null}
                  {entry.score ? (
                    <span className="tnum inline-flex items-center gap-0.5 text-[#ffd479]">
                      <BsStarFill size={9} />
                      {entry.score.toFixed(1)}
                    </span>
                  ) : null}
                </div>
              </div>
            </>
          );

          if (entry.isCurrent) {
            return (
              <div
                key={entry.key}
                aria-current="page"
                className="flex items-center gap-3 rounded-[16px] border border-white/[0.22] bg-white/[0.08] p-2.5"
              >
                {inner}
              </div>
            );
          }

          return (
            <Link
              key={entry.key}
              to={`/anime/${entry.routeId}`}
              className={`group press flex items-center gap-3 rounded-[16px] border p-2.5 transition ${
                entry.isUpcoming
                  ? "border-[var(--accent)]/25 bg-[var(--accent)]/[0.05] hover:border-[var(--accent)]/45 hover:bg-[var(--accent)]/[0.1]"
                  : "border-white/[0.07] bg-white/[0.03] hover:border-white/[0.16] hover:bg-white/[0.065]"
              }`}
            >
              {inner}
            </Link>
          );
        })}
      </div>
    </Card>
  );
};

export default SeasonsSection;
