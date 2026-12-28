import React, { useMemo } from "react";
import { useNavigate } from "react-router-dom";
import {
  BsCalendar2Plus,
  BsFillPlayFill,
  BsLightningChargeFill,
} from "react-icons/bs";
import { BlackPill, Card, GhostPill, IconBadge, ListRow } from "@/components/ui";
import {
  buildWatchingIcsCalendar,
  computeCatchUpItems,
  downloadWatchingIcs,
  totalCatchUpEpisodes,
} from "@/lib/catchUpInbox";
import usePerAnimePrefs from "@/lib/perAnimePrefs";
import usePlayerSettings from "@/lib/playerSettings";
import useToasts from "@/lib/toast";
import useUserList from "@/lib/userlist";
import type { ShowSummary } from "@/server/allanime";
import type { ScheduleItem } from "@/server/schedule";

interface CatchUpInboxCardProps {
  shows: Map<string, ShowSummary>;
  schedule: readonly ScheduleItem[];
  className?: string;
}

const CatchUpInboxCard: React.FC<CatchUpInboxCardProps> = ({
  shows,
  schedule,
  className,
}) => {
  const navigate = useNavigate();
  const push = useToasts((s) => s.push);
  const entries = useUserList((s) => s.entries);
  const watched = useUserList((s) => s.watched);
  const defaultLang = usePlayerSettings((s) => s.playback.defaultLang);
  const perAnimePrefs = usePerAnimePrefs((s) => s.prefs);

  const items = useMemo(
    () =>
      computeCatchUpItems({
        entries,
        watched,
        shows,
        schedule,
      }),
    [entries, watched, shows, schedule]
  );

  const watchingCount = useMemo(
    () => Object.values(entries).filter((e) => e.status === "watching").length,
    [entries]
  );

  const totalNew = useMemo(() => totalCatchUpEpisodes(items), [items]);

  const handleExportIcs = () => {
    const { ics, eventCount } = buildWatchingIcsCalendar({
      entries,
      shows,
      schedule,
    });
    const ok = downloadWatchingIcs(ics);
    if (ok) {
      push(
        eventCount > 0 ? "Calendar exported (.ics)" : "Watching calendar exported",
        "success",
        {
          detail:
            eventCount > 0
              ? `${eventCount} upcoming episode${eventCount === 1 ? "" : "s"} added to your .ics file.`
              : "No upcoming airing slots found this week, exported empty calendar.",
        }
      );
    } else {
      push("Could not export calendar", "error", {
        detail: "Your browser blocked the .ics download.",
      });
    }
  };

  if (items.length === 0 && watchingCount === 0) return null;
  if (items.length === 0) {
    // Still offer the 1-click .ics export bar if the user has watching shows
    return (
      <div className={className} data-testid="catchup-inbox">
        <Card
          title="New episodes for you"
          meta="All caught up on your Watching shelf"
          badge={
            <IconBadge tone="accent">
              <BsLightningChargeFill size={13} />
            </IconBadge>
          }
          action={
            <GhostPill onClick={handleExportIcs}>
              <BsCalendar2Plus size={12} />
              Export .ics
            </GhostPill>
          }
        >
          <p className="text-[12.5px] text-[var(--ink-soft)]">
            No unwatched aired episodes right now. Export your Watching shelf to any calendar app with one click.
          </p>
        </Card>
      </div>
    );
  }

  return (
    <div className={className} data-testid="catchup-inbox">
      <Card
        title={
          <span className="inline-flex items-center gap-2">
            <span>New episodes for you</span>
            <span
              data-testid="catchup-badge"
              className="tnum inline-flex items-center rounded-full bg-[var(--accent)] px-2 py-0.5 text-[11px] font-bold text-[#080d1a]"
            >
              {totalNew}
            </span>
          </span>
        }
        meta={`${items.length} watching ${items.length === 1 ? "series" : "series"} with new episodes`}
        badge={
          <IconBadge tone="accent">
            <BsLightningChargeFill size={13} />
          </IconBadge>
        }
        action={
          <GhostPill onClick={handleExportIcs}>
            <BsCalendar2Plus size={12} />
            Export .ics
          </GhostPill>
        }
        flush
        className="rise"
      >
        <div className="divide-y divide-white/[0.06] px-2 pb-2">
          {items.slice(0, 6).map((item) => {
            const preferredLang = perAnimePrefs[item.id]?.lang ?? defaultLang;
            return (
              <ListRow
                key={item.id}
                thumb={item.cover}
                title={item.title}
                meta={
                  item.unwatchedCount === 1
                    ? `Episode ${item.nextEpisode} ready · ${item.watchedMax}/${item.latestAired} watched`
                    : `${item.unwatchedCount} new episodes (Ep ${item.nextEpisode}–${item.latestAired})`
                }
                className="cursor-pointer"
                onClick={() => navigate(`/watch/${item.id}/${item.nextEpisode}?lang=${preferredLang}`)}
                right={
                  <BlackPill
                    onClick={(e) => {
                      e.stopPropagation();
                      navigate(`/watch/${item.id}/${item.nextEpisode}?lang=${preferredLang}`);
                    }}
                  >
                    <BsFillPlayFill size={12} />
                    Play Next
                  </BlackPill>
                }
              />
            );
          })}
        </div>
      </Card>
    </div>
  );
};

export default CatchUpInboxCard;
