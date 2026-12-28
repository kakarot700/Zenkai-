import React, { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  BsArrowRight,
  BsBookmarkCheckFill,
  BsBookmarkPlus,
  BsCalendarEvent,
  BsClock,
  BsFillPlayFill,
  BsLightningChargeFill,
} from "react-icons/bs";
import RemindButton from "./RemindButton";
import { BlackPill, Card, GhostPill, IconBadge } from "./ui";
import useToasts from "@/lib/toast";
import useUserList, { STATUS_META, getEntry } from "@/lib/userlist";
import type { AniListDossier, AniListEpisodeSlot } from "@/server/anilist";
import type { ShowDetail } from "@/server/allanime";
import {
  formatBroadcastDateTime,
  formatBroadcastTime,
  formatReleaseWindow,
  getLocalTimezoneLabel,
  splitCountdown,
} from "@/server/schedule";

interface UpcomingEpisodesCardProps {
  show: ShowDetail;
  dossier: AniListDossier | null;
  nextBroadcast: { episode: number; airingAt: number } | null;
  playableEpisodes: number[];
  onWatchEpisode: (ep: number) => void;
}

interface TimelineSlot {
  episode: number;
  airingAt: number;
  estimated?: boolean;
}

const pad2 = (n: number) => String(Math.max(0, n)).padStart(2, "0");

const SEASON_FROM_INDEX: Record<number, "WINTER" | "SPRING" | "SUMMER" | "FALL"> = {
  1: "WINTER",
  2: "SPRING",
  3: "SUMMER",
  4: "FALL",
};

const UpcomingEpisodesCard: React.FC<UpcomingEpisodesCardProps> = ({
  show,
  dossier,
  nextBroadcast,
  playableEpisodes,
  onWatchEpisode,
}) => {
  const navigate = useNavigate();
  const pushToast = useToasts((s) => s.push);
  const entries = useUserList((s) => s.entries);
  const setStatus = useUserList((s) => s.setStatus);

  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    const t = window.setInterval(() => {
      setNowSec(Math.floor(Date.now() / 1000));
    }, 1000);
    return () => window.clearInterval(t);
  }, []);

  const isUnreleased =
    dossier?.rawStatus === "NOT_YET_RELEASED" ||
    /upcoming|not yet/i.test(show.status ?? "") ||
    (playableEpisodes.length === 0 &&
      Boolean(
        dossier?.seasonYear &&
          dossier.seasonYear >= new Date().getFullYear() &&
          !/finish|complete/i.test(show.status ?? "")
      ));

  const tzLabel = useMemo(() => getLocalTimezoneLabel(), []);
  const playableSet = useMemo(() => new Set(playableEpisodes), [playableEpisodes]);

  const totalEpisodes = dossier?.episodes ?? show.episodeCount ?? null;

  // A calendar date is not a broadcast instant in the viewer's timezone.
  const premiereTargetSec = nextBroadcast?.airingAt ?? null;

  const releaseWindowText = useMemo(() => {
    const seasonKey =
      dossier?.season ??
      (show.season?.season ? SEASON_FROM_INDEX[show.season.season] ?? null : null);
    const seasonYear = dossier?.seasonYear ?? show.season?.year ?? null;
    return formatReleaseWindow({
      season: seasonKey,
      seasonYear,
      startDate: dossier?.startDate ?? null,
    });
  }, [dossier, show.season]);

  /* Build chronological episode broadcast timeline around the next episode */
  const timelineSlots = useMemo<TimelineSlot[]>(() => {
    const map = new Map<number, TimelineSlot>();
    for (const s of dossier?.airingSchedule ?? []) {
      map.set(s.episode, { episode: s.episode, airingAt: s.airingAt });
    }
    if (nextBroadcast && !map.has(nextBroadcast.episode)) {
      map.set(nextBroadcast.episode, {
        episode: nextBroadcast.episode,
        airingAt: nextBroadcast.airingAt,
      });
    }

    // For weekly TV series where only the single nextAiringEpisode is published,
    // project up to 3 weekly slots so viewers can see upcoming episode dates.
    if (
      nextBroadcast &&
      (show.type ?? dossier?.format ?? "TV") === "TV" &&
      !isUnreleased
    ) {
      for (let step = 1; step <= 3; step++) {
        const epNum = nextBroadcast.episode + step;
        if (totalEpisodes && epNum > totalEpisodes) break;
        if (!map.has(epNum)) {
          map.set(epNum, {
            episode: epNum,
            airingAt: nextBroadcast.airingAt + step * 7 * 86400,
            estimated: true,
          });
        }
      }
    }

    const sorted = [...map.values()].sort((a, b) => a.episode - b.episode);
    if (!nextBroadcast) return sorted.slice(0, 5);

    const nextIdx = sorted.findIndex((s) => s.episode >= nextBroadcast.episode);
    if (nextIdx <= 0) return sorted.slice(0, 5);
    const start = Math.max(0, nextIdx - 1);
    return sorted.slice(start, start + 5);
  }, [dossier?.airingSchedule, dossier?.format, nextBroadcast, show.type, isUnreleased, totalEpisodes]);

  const listId = show.canonicalCatalogId ?? show._id;
  const listEntry = getEntry(entries, listId);
  const currentStatus = listEntry?.status ?? null;

  const togglePlanToWatch = () => {
    if (currentStatus === "plan") {
      setStatus(listId, null);
      pushToast("Removed from Plan to Watch", "info");
    } else {
      setStatus(listId, "plan");
      pushToast(`Added to ${STATUS_META.plan.label}`, "success");
    }
  };

  if (!isUnreleased && !nextBroadcast && timelineSlots.length === 0) {
    return null;
  }

  const countdown = premiereTargetSec ? splitCountdown(premiereTargetSec, nowSec) : null;

  /* ── UNRELEASED / UPCOMING ANIME VIEW ────────────────────── */
  if (isUnreleased) {
    const infoChips = [
      dossier?.format ?? show.type ?? "TV",
      totalEpisodes
        ? `${totalEpisodes} ${totalEpisodes === 1 ? "episode" : "episodes"} planned`
        : null,
      dossier?.duration ? `${dossier.duration}m` : null,
      dossier?.source ? `Source: ${dossier.source}` : null,
      (dossier?.studios[0] ?? show.studios[0]) || null,
    ].filter((x): x is string => Boolean(x));

    return (
      <Card
        title="Premiere Schedule"
        meta={premiereTargetSec ? `${releaseWindowText} · ${tzLabel}` : `${releaseWindowText} · Time unconfirmed`}
        badge={
          <IconBadge tone="accent">
            <BsCalendarEvent size={14} />
          </IconBadge>
        }
        action={
          <GhostPill onClick={() => navigate("/schedule?tab=upcoming")}>
            Upcoming
            <BsArrowRight size={10} />
          </GhostPill>
        }
      >
        <div className="rounded-[18px] border border-white/[0.1] bg-white/[0.045] p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--accent)]/18 px-3 py-1 text-[11px] font-semibold text-[var(--accent)]">
              <BsLightningChargeFill size={10} />
              Upcoming Premiere · {releaseWindowText}
            </span>
            {nextBroadcast?.airingAt && (
              <span className="tnum text-[12px] text-[var(--ink-soft)]">
                {formatBroadcastDateTime(nextBroadcast.airingAt)}
              </span>
            )}
          </div>

          {countdown && !countdown.passed ? (
            <div className="mt-4 grid grid-cols-4 gap-2 sm:gap-3" aria-label="Countdown to premiere">
              {[
                { label: "Days", short: "Days", val: String(countdown.days) },
                { label: "Hours", short: "Hours", val: pad2(countdown.hours) },
                { label: "Minutes", short: "Mins", val: pad2(countdown.minutes) },
                { label: "Seconds", short: "Secs", val: pad2(countdown.seconds) },
              ].map((cell) => (
                <div
                  key={cell.label}
                  className="flex flex-col items-center rounded-[14px] border border-white/[0.08] bg-white/[0.05] px-2 py-2.5 text-center sm:py-3"
                >
                  <span className="tnum text-[20px] font-semibold leading-none tracking-[-0.03em] text-[var(--ink)] sm:text-[24px]">
                    {cell.val}
                  </span>
                  <span className="mt-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--ink-faint)]">
                    <span className="sm:hidden">{cell.short}</span>
                    <span className="hidden sm:inline">{cell.label}</span>
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <p className="mt-3 text-[13.5px] leading-relaxed text-[var(--ink-soft)]">
              Announced for <strong className="font-semibold text-[var(--ink)]">{releaseWindowText}</strong>.
              Turn on episode alerts below and Zenkai will notify you as soon as Episode 1 gets a broadcast slot.
            </p>
          )}

          {infoChips.length > 0 && (
            <div className="mt-4 flex flex-wrap gap-1.5">
              {infoChips.map((chip) => (
                <span key={chip} className="chip-dark">
                  {chip}
                </span>
              ))}
            </div>
          )}

          <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-white/[0.07] pt-4">
            <RemindButton
              variant="pill"
              tone="light"
              label="Notify me on Episode 1"
              activeLabel="Premiere alert on"
              target={{
                catalogId: show.canonicalCatalogId ?? (show._id.startsWith("al-") ? null : show._id),
                aniListId: show.aniListId,
                malId: show.malId,
                title: show.englishName || show.name,
                altTitle: show.name,
                cover: show.thumbnail,
                nextEpisode: 1,
                nextAiringAt: premiereTargetSec,
              }}
            />

            <button
              type="button"
              onClick={togglePlanToWatch}
              aria-pressed={currentStatus === "plan"}
              className={`press inline-flex items-center gap-1.5 rounded-full px-3.5 py-2 text-[12.5px] font-semibold transition ${
                currentStatus
                  ? "bg-white/[0.12] text-[var(--ink)] ring-1 ring-white/20"
                  : "bg-white/[0.07] text-[var(--ink-soft)] hover:bg-white/[0.13] hover:text-[var(--ink)]"
              }`}
            >
              {currentStatus ? (
                <>
                  <BsBookmarkCheckFill size={11} className="text-[var(--accent)]" />
                  <span>{STATUS_META[currentStatus].label}</span>
                </>
              ) : (
                <>
                  <BsBookmarkPlus size={12} />
                  <span>Plan to Watch</span>
                </>
              )}
            </button>

            {show.trailerId && (
              <BlackPill
                onClick={() =>
                  document
                    .getElementById("trailer")
                    ?.scrollIntoView({ behavior: "smooth", block: "start" })
                }
              >
                <BsFillPlayFill size={13} />
                Watch trailer
              </BlackPill>
            )}
          </div>
        </div>

        {timelineSlots.length > 0 && (
          <div className="mt-4 space-y-1.5">
            <p className="px-1 text-[10.5px] font-semibold uppercase tracking-[0.11em] text-[var(--ink-faint)]">
              Scheduled broadcast dates
            </p>
            {timelineSlots.map((slot) => (
              <div
                key={slot.episode}
                className="flex items-center justify-between gap-3 rounded-[14px] bg-white/[0.035] px-3.5 py-2.5 text-[12.5px]"
              >
                <span className="font-semibold text-[var(--ink)]">
                  Episode {slot.episode}
                </span>
                <span className="tnum text-[var(--ink-soft)]">
                  {formatBroadcastDateTime(slot.airingAt)}
                </span>
              </div>
            ))}
          </div>
        )}
      </Card>
    );
  }

  /* ── CURRENTLY AIRING ANIME: UPCOMING EPISODE SCHEDULE ──── */
  const weekdayLong = nextBroadcast
    ? new Date(nextBroadcast.airingAt * 1000).toLocaleDateString(undefined, {
        weekday: "long",
      })
    : null;

  const releasedCount = Math.max(
    playableEpisodes.length,
    nextBroadcast ? Math.max(0, nextBroadcast.episode - 1) : 0
  );
  const progressPct =
    totalEpisodes && totalEpisodes > 0
      ? Math.min(100, Math.round((releasedCount / totalEpisodes) * 100))
      : null;

  return (
    <Card
      title="Upcoming Episode"
      meta={
        nextBroadcast
          ? `Episode ${nextBroadcast.episode}${totalEpisodes ? ` of ${totalEpisodes}` : ""}${weekdayLong ? ` · ${weekdayLong}s` : ""}`
          : "Broadcast schedule"
      }
      badge={
        <IconBadge tone="accent">
          <BsClock size={14} />
        </IconBadge>
      }
      action={
        <GhostPill onClick={() => navigate("/schedule")}>
          Schedule
          <BsArrowRight size={10} />
        </GhostPill>
      }
    >
      {nextBroadcast && (
        <div className="rounded-[18px] border border-white/[0.1] bg-white/[0.045] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-[0.09em] text-[var(--accent)]">
                Next broadcast · {tzLabel}
              </p>
              <p className="mt-0.5 text-[15px] font-semibold tracking-[-0.015em] text-[var(--ink)]">
                Episode {nextBroadcast.episode} · {formatBroadcastDateTime(nextBroadcast.airingAt)}
              </p>
            </div>
            <RemindButton
              variant="pill"
              tone="light"
              label="Remind me"
              activeLabel="Reminded"
              target={{
                catalogId: show.canonicalCatalogId ?? (show._id.startsWith("al-") ? null : show._id),
                aniListId: show.aniListId,
                malId: show.malId,
                title: show.englishName || show.name,
                altTitle: show.name,
                cover: show.thumbnail,
                nextEpisode: nextBroadcast.episode,
                nextAiringAt: nextBroadcast.airingAt,
              }}
            />
          </div>

          {countdown && !countdown.passed && (
            <div className="mt-3.5 grid grid-cols-4 gap-2 sm:gap-2.5" aria-label="Time until next episode">
              {[
                { label: "Days", val: String(countdown.days) },
                { label: "Hours", val: pad2(countdown.hours) },
                { label: "Mins", val: pad2(countdown.minutes) },
                { label: "Secs", val: pad2(countdown.seconds) },
              ].map((cell) => (
                <div
                  key={cell.label}
                  className="flex flex-col items-center rounded-[13px] border border-white/[0.08] bg-white/[0.05] px-2 py-2 text-center"
                >
                  <span className="tnum text-[18px] font-semibold leading-none tracking-[-0.025em] text-[var(--ink)] sm:text-[21px]">
                    {cell.val}
                  </span>
                  <span className="mt-1 text-[9.5px] font-semibold uppercase tracking-[0.08em] text-[var(--ink-faint)]">
                    {cell.label}
                  </span>
                </div>
              ))}
            </div>
          )}

          {progressPct !== null && totalEpisodes && (
            <div className="mt-3.5">
              <div className="flex items-center justify-between text-[11.5px] text-[var(--ink-soft)]">
                <span>Season progress</span>
                <span className="tnum">
                  {releasedCount} / {totalEpisodes} aired ({progressPct}%)
                </span>
              </div>
              <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-white/[0.08]">
                <div
                  className="h-full w-full origin-left rounded-full bg-[var(--accent)] transition-transform duration-500"
                  style={{ transform: `scaleX(${Math.max(0, Math.min(1, progressPct / 100))})` }}
                />
              </div>
            </div>
          )}
        </div>
      )}

      {timelineSlots.length > 0 && (
        <div className="mt-4 space-y-1.5">
          <p className="px-1 text-[10.5px] font-semibold uppercase tracking-[0.11em] text-[var(--ink-faint)]">
            Episode broadcast timetable
          </p>
          {timelineSlots.map((slot: TimelineSlot | AniListEpisodeSlot) => {
            const isNext = nextBroadcast?.episode === slot.episode;
            const aired = slot.airingAt <= nowSec;
            const canWatch = aired && playableSet.has(slot.episode);
            const estimated = "estimated" in slot && Boolean(slot.estimated);
            return (
              <div
                key={slot.episode}
                className={`flex flex-wrap items-center justify-between gap-2 rounded-[14px] px-3 py-2.5 text-[12.5px] transition ${
                  isNext
                    ? "bg-[var(--accent)]/[0.1] ring-1 ring-[var(--accent)]/35"
                    : "bg-white/[0.03] hover:bg-white/[0.055]"
                }`}
              >
                <div className="flex items-center gap-2">
                  <span className="tnum font-semibold text-[var(--ink)]">
                    Episode {slot.episode}
                  </span>
                  {isNext && (
                    <span className="rounded-full bg-[var(--accent)]/20 px-2 py-0.5 text-[9.5px] font-bold uppercase tracking-[0.07em] text-[var(--accent)]">
                      Next up
                    </span>
                  )}
                  {aired && !isNext && (
                    <span className="rounded-full bg-white/[0.07] px-2 py-0.5 text-[10px] font-medium text-[var(--ink-faint)]">
                      Aired
                    </span>
                  )}
                  {estimated && (
                    <span className="rounded-full bg-white/[0.06] px-2 py-0.5 text-[10px] text-[var(--ink-faint)]">
                      Weekly
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  <span className="tnum text-[12px] text-[var(--ink-soft)]">
                    {aired
                      ? new Date(slot.airingAt * 1000).toLocaleDateString(undefined, {
                          month: "short",
                          day: "numeric",
                        }) + ` · ${formatBroadcastTime(slot.airingAt)}`
                      : formatBroadcastDateTime(slot.airingAt)}
                  </span>
                  {canWatch && (
                    <button
                      type="button"
                      onClick={() => onWatchEpisode(slot.episode)}
                      className="press inline-flex items-center gap-1 rounded-full bg-white/[0.1] px-2.5 py-1 text-[11px] font-semibold text-white transition hover:bg-white/[0.18]"
                    >
                      <BsFillPlayFill size={10} />
                      Watch
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
};

export default UpcomingEpisodesCard;
