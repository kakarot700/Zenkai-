import { useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import useNotifications, {
  dispatchBrowserNotification,
  refreshNotificationPermission,
  type FollowedShowRef,
  type NotificationItem,
} from "@/lib/notifications";
import { mapInBatches } from "@/lib/batches";
import useToasts from "@/lib/toast";
import useUserList, { STATUS_META } from "@/lib/userlist";
import { getShow } from "@/server/allanime";
import { getWeeklySchedule, resolveAnimeId } from "@/server/schedule";
import { getWatchProgress } from "@/server/stream";

const POLL_INTERVAL_MS = 3 * 60 * 1000;

/**
 * Headless background synchronizer mounted once in AppShell.
 * Cross-matches the live 7-day broadcast timetable against explicit reminders,
 * My List (Watching / Plan to Watch), and Continue Watching history to populate
 * the Notification Center, fire non-spammy actionable toasts, and trigger
 * optional native browser or Android notifications.
 */
export default function NotificationBootstrap() {
  const navigate = useNavigate();
  const entries = useUserList((s) => s.entries);
  const watched = useUserList((s) => s.watched);
  const reminders = useNotifications((s) => s.reminders);
  const autoNotifyWatching = useNotifications((s) => s.autoNotifyWatching);
  const headsUpAlerts = useNotifications((s) => s.headsUpAlerts);
  const browserAlerts = useNotifications((s) => s.browserAlerts);
  const reconcileSchedule = useNotifications((s) => s.reconcileSchedule);
  const pushToast = useToasts((s) => s.push);

  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  useEffect(() => {
    void refreshNotificationPermission();
  }, []);

  useEffect(() => {
    let cancelled = false;
    let syncing = false;

    const openNotificationTarget = async (item: NotificationItem) => {
      let id = item.catalogId;
      if (!id) {
        id = await resolveAnimeId({
          catalogId: item.catalogId,
          aniListId: item.aniListId,
          title: item.title,
          altTitle: item.altTitle,
        });
      }
      if (id) {
        if (
          !id.startsWith("al-") &&
          (item.kind === "aired" || item.kind === "premiere") &&
          item.episode
        ) {
          navigateRef.current(`/watch/${id}/${item.episode}`);
        } else {
          navigateRef.current(`/anime/${id}`);
        }
      } else {
        navigateRef.current("/schedule");
      }
    };

    const syncNow = async (liveSession: boolean) => {
      if (syncing) return;
      syncing = true;
      try {
        const { items: schedule } = await getWeeklySchedule();
        if (cancelled || schedule.length === 0) return;

        const cwList = getWatchProgress();
        const cwById = new Map(cwList.map((c) => [c.id, c]));
        const followed: FollowedShowRef[] = [];

        /* Continue Watching entries act as followed series unless dropped/completed */
        for (const cw of cwList.slice(0, 20)) {
          const st = entries[cw.id]?.status;
          if (st === "dropped" || st === "completed") continue;
          followed.push({
            catalogId: cw.id,
            malId: cw.malId,
            title: cw.title,
            sourceLabel: st ? STATUS_META[st].label : "Continue watching",
          });
        }

        /* Hydrate My List entries (watching / plan) not already in CW */
        const extraIds = Object.entries(entries)
          .filter(
            ([id, entry]) =>
              (entry.status === "watching" || entry.status === "plan") && !cwById.has(id)
          );

        if (autoNotifyWatching) {
          const resolved = await mapInBatches(extraIds, ([id, entry]) =>
              getShow(id)
                .then((show) => (show ? { entry, show } : null))
                .catch(() => null),
            () => cancelled
          );
          for (const pair of resolved) {
            if (!pair) continue;
            followed.push({
              catalogId: pair.show.canonicalCatalogId ?? (pair.show._id.startsWith("al-") ? null : pair.show._id),
              aniListId: pair.show.aniListId,
              malId: pair.show.malId,
              title: pair.show.englishName || pair.show.name,
              sourceLabel: pair.entry.status
                ? STATUS_META[pair.entry.status].label
                : "My List",
            });
          }
        }

        if (cancelled) return;

        const freshBatch: NotificationItem[] = [];
        reconcileSchedule({
          schedule,
          followed,
          watchedEpisodes: watched,
          liveSession,
          onNewAlert: (item) => freshBatch.push(item),
        });

        if (freshBatch.length > 0) {
          const first = freshBatch[0];
          if (freshBatch.length === 1) {
            pushToast(first.title, "info", {
              detail: first.headline,
              duration: 5400,
              action: {
                label: first.kind === "airing-soon" ? "Series" : "Watch",
                onClick: () => void openNotificationTarget(first),
              },
            });
          } else {
            pushToast(`${freshBatch.length} new episode alerts`, "info", {
              detail: `${first.title} · ${first.headline}`,
              duration: 5600,
              action: {
                label: "Schedule",
                onClick: () => navigateRef.current("/schedule"),
              },
            });
          }

          if (browserAlerts) {
            for (const item of freshBatch.slice(0, 2)) {
              dispatchBrowserNotification(item, () => {
                void openNotificationTarget(item);
              });
            }
          }
        }
      } catch {
        /* Keep existing notifications during an outage. */
      } finally {
        syncing = false;
      }
    };

    void syncNow(false);

    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void syncNow(true);
      }
    }, POLL_INTERVAL_MS);

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void syncNow(true);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [
    entries,
    watched,
    reminders,
    autoNotifyWatching,
    headsUpAlerts,
    browserAlerts,
    reconcileSchedule,
    pushToast,
  ]);

  return null;
}
