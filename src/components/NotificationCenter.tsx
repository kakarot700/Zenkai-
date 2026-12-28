import { useEffect, useId, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  BsArrowRight,
  BsBell,
  BsBellSlash,
  BsCalendarWeek,
  BsCheck2All,
  BsClock,
  BsGear,
  BsLightningChargeFill,
  BsStars,
  BsTrash,
  BsX,
} from "react-icons/bs";
import useFocusTrap from "@/hooks/useFocusTrap";
import useNotifications, {
  getBrowserNotificationPermission,
  refreshNotificationPermission,
  requestBrowserNotificationPermission,
  sendTestNotification,
  type BrowserPermissionState,
  type NotificationItem,
} from "@/lib/notifications";
import { isNativeNotificationsAvailable } from "@/lib/androidNotifications";
import useToasts from "@/lib/toast";
import {
  buildScheduleDays,
  formatBroadcastDateTime,
  formatBroadcastTime,
  formatRelativeAiring,
  getWeeklySchedule,
  resolveAnimeId,
  type ScheduleItem,
} from "@/server/schedule";
import RemindButton from "./RemindButton";
import { LightSegmented } from "./ui";

type CenterTab = "inbox" | "reminders" | "settings";

const timeAgoShort = (ts: number) => {
  const diff = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "now";
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
};

export default function NotificationCenter({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const titleId = useId();
  const trapRef = useFocusTrap<HTMLDivElement>(true);
  const push = useToasts((s) => s.push);

  const items = useNotifications((s) => s.items);
  const remindersMap = useNotifications((s) => s.reminders);
  const autoNotifyWatching = useNotifications((s) => s.autoNotifyWatching);
  const headsUpAlerts = useNotifications((s) => s.headsUpAlerts);
  const browserAlerts = useNotifications((s) => s.browserAlerts);
  const markRead = useNotifications((s) => s.markRead);
  const markAllRead = useNotifications((s) => s.markAllRead);
  const dismiss = useNotifications((s) => s.dismiss);
  const clearRead = useNotifications((s) => s.clearRead);
  const setAutoNotifyWatching = useNotifications((s) => s.setAutoNotifyWatching);
  const setHeadsUpAlerts = useNotifications((s) => s.setHeadsUpAlerts);
  const setBrowserAlerts = useNotifications((s) => s.setBrowserAlerts);

  const [tab, setTab] = useState<CenterTab>("inbox");
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [todayPicks, setTodayPicks] = useState<ScheduleItem[]>([]);
  const [scheduleLoading, setScheduleLoading] = useState(false);
  const [permission, setPermission] = useState<BrowserPermissionState>(() =>
    getBrowserNotificationPermission()
  );
  const [testingAlert, setTestingAlert] = useState(false);
  const nativeAndroidAlerts = isNativeNotificationsAvailable();
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    let alive = true;
    void refreshNotificationPermission().then((next) => {
      if (alive) setPermission(next);
    });
    return () => {
      alive = false;
    };
  }, [tab]);

  useEffect(() => {
    const t = window.setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 30_000);
    return () => window.clearInterval(t);
  }, []);

  useEffect(() => {
    let alive = true;
    setScheduleLoading(true);
    getWeeklySchedule()
      .then((res) => {
        if (!alive) return;
        const today = buildScheduleDays()[0];
        const upcomingToday = res.items.filter(
          (i) => i.airingAt >= today.startSec && i.airingAt <= today.endSec
        );
        const picks = (upcomingToday.length ? upcomingToday : res.items)
          .sort((a, b) => {
            const aFuture = a.airingAt >= nowSec ? 0 : 1;
            const bFuture = b.airingAt >= nowSec ? 0 : 1;
            if (aFuture !== bFuture) return aFuture - bFuture;
            return a.airingAt - b.airingAt;
          })
          .slice(0, 6);
        setTodayPicks(picks);
      })
      .catch(() => {
        if (alive) setTodayPicks([]);
      })
      .finally(() => {
        if (alive) setScheduleLoading(false);
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const unreadCount = useMemo(() => items.filter((i) => !i.read).length, [items]);
  const readCount = items.length - unreadCount;

  const visibleItems = useMemo(
    () => (unreadOnly ? items.filter((i) => !i.read) : items),
    [items, unreadOnly]
  );

  const reminders = useMemo(
    () =>
      Object.values(remindersMap).sort((a, b) => {
        const aTime = a.nextAiringAt && a.nextAiringAt > nowSec ? a.nextAiringAt : Infinity;
        const bTime = b.nextAiringAt && b.nextAiringAt > nowSec ? b.nextAiringAt : Infinity;
        if (aTime !== bTime) return aTime - bTime;
        return b.addedAt - a.addedAt;
      }),
    [remindersMap, nowSec]
  );

  const openAnime = async (target: {
    catalogId?: string | null;
    aniListId?: number | null;
    title: string;
    altTitle?: string;
  }) => {
    onClose();
    const id = await resolveAnimeId(target);
    if (id) navigate(`/anime/${id}`);
    else navigate(`/browse?q=${encodeURIComponent(target.title)}`);
  };

  const onActivateNotification = (item: NotificationItem) => {
    markRead(item.id);
    void openAnime({
      catalogId: item.catalogId,
      aniListId: item.aniListId,
      title: item.title,
      altTitle: item.altTitle,
    });
  };

  const toggleBrowserAlerts = async () => {
    if (permission === "unsupported" || permission === "denied") return;
    const label = nativeAndroidAlerts ? "App notifications" : "Browser alerts";
    if (browserAlerts) {
      setBrowserAlerts(false);
      push(`${label} turned off`, "info");
      return;
    }
    if (permission === "granted") {
      setBrowserAlerts(true);
      push(`${label} enabled`, "success");
      return;
    }
    const nextPerm = await requestBrowserNotificationPermission();
    setPermission(nextPerm);
    if (nextPerm === "granted") {
      setBrowserAlerts(true);
      push(`${label} enabled`, "success");
    } else {
      setBrowserAlerts(false);
      push(
        nativeAndroidAlerts
          ? "Allow notifications for Zenkai in Android settings"
          : "Browser notification permission wasn't granted",
        "error"
      );
    }
  };

  const handleSendTestAlert = async () => {
    if (testingAlert) return;
    setTestingAlert(true);
    try {
      const outcome = await sendTestNotification();
      setPermission(outcome.permission);
      if (outcome.ok) {
        if (!browserAlerts) setBrowserAlerts(true);
        push("Test notification sent", "success", {
          detail:
            outcome.via === "android"
              ? "Check your Android notification shade."
              : "Check your system notifications.",
        });
      } else {
        push("Couldn't send notification", "error", {
          detail: outcome.reason,
        });
      }
    } finally {
      setTestingAlert(false);
    }
  };

  return (
    <div
      ref={trapRef}
      role="dialog"
      aria-labelledby={titleId}
      tabIndex={-1}
      className="glass-strong liquid-light liquid-popover notification-center absolute right-0 top-[calc(100%+14px)] z-50 outline-none"
    >
      {/* ── stationary header ── */}
      <header className="shrink-0 px-4 pb-3 pt-4 sm:px-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="glass-settings__eyebrow">Broadcast alerts</p>
            <div className="mt-1 flex items-center gap-2">
              <h2 id={titleId} className="text-[20px] font-semibold leading-tight tracking-[-0.035em] text-[var(--ink)]">
                Notifications
              </h2>
              {unreadCount > 0 && (
                <span className="tnum inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-[var(--accent)]/25 px-1.5 text-[11px] font-bold text-white ring-1 ring-[var(--accent)]/40">
                  {unreadCount}
                </span>
              )}
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close notifications"
            className="press -mr-1 -mt-1 flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/[0.05] text-[var(--ink-soft)] transition hover:bg-white/10 hover:text-white"
          >
            <BsX size={21} />
          </button>
        </div>

        <div className="mt-3 flex items-center justify-between gap-2">
          <LightSegmented
            label="Notification views"
            className="w-full"
            segments={[
              {
                id: "inbox" as const,
                label: unreadCount > 0 ? `Inbox · ${unreadCount}` : "Inbox",
              },
              {
                id: "reminders" as const,
                label: reminders.length > 0 ? `Reminders · ${reminders.length}` : "Reminders",
              },
              {
                id: "settings" as const,
                label: (
                  <span className="inline-flex items-center gap-1">
                    <BsGear size={11} />
                    <span className="tight-hide">Prefs</span>
                  </span>
                ),
              },
            ]}
            value={tab}
            onChange={setTab}
          />
        </div>
      </header>

      {/* ── scrollable body ── */}
      <div className="liquid-surface-scroll light-scroll border-t border-white/[0.08] px-3 py-2.5 sm:px-3.5">
        {tab === "inbox" && (
          <>
            {items.length > 0 && (
              <div className="mb-2 flex items-center justify-between gap-2 px-1.5">
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setUnreadOnly(false)}
                    aria-pressed={!unreadOnly}
                    className={`rounded-full px-2.5 py-1 text-[11px] font-semibold transition ${
                      !unreadOnly
                        ? "bg-white/[0.14] text-white"
                        : "text-[var(--ink-soft)] hover:bg-white/[0.06]"
                    }`}
                  >
                    All ({items.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setUnreadOnly(true)}
                    aria-pressed={unreadOnly}
                    className={`rounded-full px-2.5 py-1 text-[11px] font-semibold transition ${
                      unreadOnly
                        ? "bg-white/[0.14] text-white"
                        : "text-[var(--ink-soft)] hover:bg-white/[0.06]"
                    }`}
                  >
                    Unread ({unreadCount})
                  </button>
                </div>

                {unreadCount > 0 && (
                  <button
                    type="button"
                    onClick={markAllRead}
                    className="press inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold text-[var(--accent)] transition hover:bg-white/[0.06]"
                  >
                    <BsCheck2All size={13} />
                    Mark all read
                  </button>
                )}
              </div>
            )}

            {visibleItems.length > 0 ? (
              <div className="space-y-1">
                {visibleItems.map((item) => {
                  const badge =
                    item.kind === "premiere"
                      ? { label: "Premiere", cls: "bg-[var(--accent)]/20 text-[var(--accent)]" }
                      : item.kind === "aired"
                        ? { label: "Out now", cls: "bg-[var(--success)]/18 text-[#9af0c0]" }
                        : { label: "Soon", cls: "bg-amber-400/20 text-amber-200" };

                  return (
                    <div
                      key={item.id}
                      className={`group relative flex items-start gap-3 rounded-[18px] p-2.5 transition ${
                        item.read
                          ? "opacity-80 hover:bg-white/[0.04] hover:opacity-100"
                          : "bg-white/[0.055] ring-1 ring-white/[0.09] hover:bg-white/[0.085]"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => onActivateNotification(item)}
                        className="flex min-w-0 flex-1 items-start gap-3 text-left"
                      >
                        <span className="relative h-[58px] w-[42px] shrink-0 overflow-hidden rounded-[10px] bg-white/[0.07]">
                          {item.cover ? (
                            <img
                              src={item.cover}
                              alt=""
                              loading="lazy"
                              className="h-full w-full object-cover"
                              decoding="async" />
                          ) : (
                            <span className="flex h-full items-center justify-center text-[10px] text-white/45">
                              EP
                            </span>
                          )}
                          {!item.read && (
                            <span
                              className="absolute left-1 top-1 h-2 w-2 rounded-full bg-[var(--accent)] ring-2 ring-[#0c1d31]"
                              aria-label="Unread"
                            />
                          )}
                        </span>

                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span
                              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[9.5px] font-semibold uppercase tracking-[0.06em] ${badge.cls}`}
                            >
                              {item.kind === "premiere" ? (
                                <BsStars size={9} />
                              ) : item.kind === "aired" ? (
                                <BsLightningChargeFill size={8} />
                              ) : (
                                <BsClock size={8} />
                              )}
                              {badge.label}
                            </span>
                            <span className="tnum text-[10.5px] text-[var(--ink-faint)]">
                              {timeAgoShort(item.createdAt)}
                            </span>
                          </span>
                          <span className="mt-1 block truncate text-[13px] font-semibold text-[var(--ink)]">
                            {item.title}
                          </span>
                          <span className="mt-0.5 block truncate text-[12px] font-medium text-white/90">
                            {item.headline}
                          </span>
                          <span className="mt-0.5 block truncate text-[11px] text-[var(--ink-soft)]">
                            {item.meta}
                          </span>
                        </span>
                      </button>

                      <button
                        type="button"
                        onClick={() => dismiss(item.id)}
                        aria-label={`Dismiss ${item.title} notification`}
                        className="press flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--ink-faint)] transition hover:bg-white/10 hover:text-white"
                      >
                        <BsX size={16} />
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="py-2">
                <div className="material-inset rounded-[20px] px-4 py-5 text-center">
                  <span className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-white/[0.08] text-[var(--accent)]">
                    <BsBell size={16} />
                  </span>
                  <p className="mt-2.5 text-[13.5px] font-semibold text-[var(--ink)]">
                    {unreadOnly ? "No unread notifications" : "You're all caught up"}
                  </p>
                  <p className="mx-auto mt-1 max-w-[260px] text-[11.5px] leading-relaxed text-[var(--ink-soft)]">
                    {unreadOnly
                      ? "Switch back to All to see earlier alerts."
                      : "Tap the bell on any scheduled show or track anime in Watching to get episode alerts here."}
                  </p>
                  {unreadOnly && (
                    <button
                      type="button"
                      onClick={() => setUnreadOnly(false)}
                      className="press mt-3 rounded-full bg-white/[0.1] px-3.5 py-1.5 text-[11.5px] font-semibold text-white transition hover:bg-white/[0.16]"
                    >
                      Show all
                    </button>
                  )}
                </div>

                {/* Live quick-subscribe suggestions from today's schedule */}
                {!unreadOnly && (todayPicks.length > 0 || scheduleLoading) && (
                  <div className="mt-3">
                    <p className="px-2 pb-1.5 text-[10.5px] font-semibold uppercase tracking-[0.11em] text-[var(--ink-faint)]">
                      Airing today · Tap bell to follow
                    </p>
                    {scheduleLoading && todayPicks.length === 0 ? (
                      <p className="px-2 py-4 text-center text-[12px] text-[var(--ink-soft)]">
                        Loading today's broadcast lineup…
                      </p>
                    ) : (
                      <div className="space-y-1">
                        {todayPicks.slice(0, 4).map((slot) => {
                          const rel = formatRelativeAiring(slot.airingAt, nowSec);
                          return (
                            <div
                              key={slot.key}
                              className="flex items-center gap-2.5 rounded-[16px] px-2 py-1.5 transition hover:bg-white/[0.045]"
                            >
                              <button
                                type="button"
                                onClick={() =>
                                  void openAnime({
                                    catalogId: slot.catalogId,
                                    aniListId: slot.aniListId,
                                    title: slot.title,
                                    altTitle: slot.altTitle,
                                  })
                                }
                                className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                              >
                                <img
                                  src={slot.cover ?? undefined}
                                  alt=""
                                  loading="lazy"
                                  className="h-12 w-9 shrink-0 rounded-[9px] object-cover"
                                  decoding="async" />
                                <span className="min-w-0 flex-1">
                                  <span className="block truncate text-[12.5px] font-semibold text-[var(--ink)]">
                                    {slot.title}
                                  </span>
                                  <span className="tnum mt-0.5 block truncate text-[11px] text-[var(--ink-soft)]">
                                    Ep {slot.episode} · {formatBroadcastTime(slot.airingAt)} · {rel.text}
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
                    )}
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {tab === "reminders" && (
          <>
            {reminders.length === 0 ? (
              <div className="material-inset my-1 rounded-[20px] px-4 py-6 text-center">
                <span className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-white/[0.08] text-[var(--ink-soft)]">
                  <BsBellSlash size={16} />
                </span>
                <p className="mt-2.5 text-[13.5px] font-semibold text-[var(--ink)]">
                  No episode reminders yet
                </p>
                <p className="mx-auto mt-1 max-w-[250px] text-[11.5px] leading-relaxed text-[var(--ink-soft)]">
                  Open the weekly schedule or any anime page and tap the bell to get notified when episodes air.
                </p>
                <Link
                  to="/schedule"
                  onClick={onClose}
                  className="press glass liquid-primary mt-3.5 inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-[12px] font-semibold text-white"
                >
                  <BsCalendarWeek size={12} />
                  Browse schedule
                </Link>
              </div>
            ) : (
              <div className="space-y-1">
                {reminders.map((rem) => {
                  const hasUpcoming = Boolean(rem.nextAiringAt && rem.nextAiringAt > nowSec - 1800);
                  const rel = rem.nextAiringAt
                    ? formatRelativeAiring(rem.nextAiringAt, nowSec)
                    : null;
                  return (
                    <div
                      key={rem.key}
                      className="flex items-center gap-2.5 rounded-[16px] px-2 py-2 transition hover:bg-white/[0.045]"
                    >
                      <button
                        type="button"
                        onClick={() =>
                          void openAnime({
                            catalogId: rem.catalogId,
                            aniListId: rem.aniListId,
                            title: rem.title,
                            altTitle: rem.altTitle,
                          })
                        }
                        className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                      >
                        <span className="h-[52px] w-9 shrink-0 overflow-hidden rounded-[9px] bg-white/[0.07]">
                          {rem.cover && (
                            <img
                              src={rem.cover}
                              alt=""
                              loading="lazy"
                              className="h-full w-full object-cover"
                              decoding="async" />
                          )}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[13px] font-semibold text-[var(--ink)]">
                            {rem.title}
                          </span>
                          <span className="tnum mt-0.5 block truncate text-[11px] text-[var(--ink-soft)]">
                            {hasUpcoming && rem.nextAiringAt
                              ? `${rem.nextEpisode ? `Ep ${rem.nextEpisode} · ` : ""}${formatBroadcastDateTime(rem.nextAiringAt)}`
                              : "Waiting for next broadcast slot"}
                          </span>
                          {rel && hasUpcoming && (
                            <span className="tnum mt-0.5 inline-block text-[10.5px] font-semibold text-[var(--accent)]">
                              {rel.text}
                            </span>
                          )}
                        </span>
                      </button>

                      <RemindButton
                        target={{
                          catalogId: rem.catalogId,
                          aniListId: rem.aniListId,
                          malId: rem.malId,
                          title: rem.title,
                          altTitle: rem.altTitle,
                          cover: rem.cover,
                          nextEpisode: rem.nextEpisode,
                          nextAiringAt: rem.nextAiringAt,
                        }}
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}

        {tab === "settings" && (
          <div className="px-1.5 py-1">
            <div className="flex items-center justify-between gap-4 py-3">
              <div className="min-w-0">
                <p id={`${titleId}-watching`} className="text-[12.5px] font-semibold text-[var(--ink)]">
                  My List episode alerts
                </p>
                <p className="mt-0.5 text-[11px] leading-snug text-[var(--ink-soft)]">
                  Alert when anime in Watching or Plan air new episodes
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-labelledby={`${titleId}-watching`}
                aria-checked={autoNotifyWatching}
                onClick={() => setAutoNotifyWatching(!autoNotifyWatching)}
                className="liquid-switch"
              >
                <span className="liquid-switch__thumb" />
              </button>
            </div>

            <div className="flex items-center justify-between gap-4 border-t border-white/[0.1] py-3">
              <div className="min-w-0">
                <p id={`${titleId}-soon`} className="text-[12.5px] font-semibold text-[var(--ink)]">
                  60-minute heads-up
                </p>
                <p className="mt-0.5 text-[11px] leading-snug text-[var(--ink-soft)]">
                  Notify before a reminded episode starts airing
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-labelledby={`${titleId}-soon`}
                aria-checked={headsUpAlerts}
                onClick={() => setHeadsUpAlerts(!headsUpAlerts)}
                className="liquid-switch"
              >
                <span className="liquid-switch__thumb" />
              </button>
            </div>

            <div className="flex items-center justify-between gap-4 border-t border-white/[0.1] py-3">
              <div className="min-w-0">
                <p id={`${titleId}-browser`} className="text-[12.5px] font-semibold text-[var(--ink)]">
                  {nativeAndroidAlerts ? "App notifications" : "Browser notifications"}
                </p>
                <p className="mt-0.5 text-[11px] leading-snug text-[var(--ink-soft)]">
                  {permission === "unsupported"
                    ? "Not supported on this device"
                    : permission === "denied"
                      ? nativeAndroidAlerts
                        ? "Blocked in Android app notification settings"
                        : "Blocked in browser site settings"
                      : browserAlerts && permission === "granted"
                        ? nativeAndroidAlerts
                          ? "Android episode alerts active"
                          : "System alerts active while Zenkai is open"
                        : "Show system alerts when episodes drop"}
                </p>
              </div>
              <button
                type="button"
                role="switch"
                data-testid="system-notifications-switch"
                aria-labelledby={`${titleId}-browser`}
                aria-checked={browserAlerts && permission === "granted"}
                disabled={permission === "unsupported" || permission === "denied"}
                onClick={() => void toggleBrowserAlerts()}
                className="liquid-switch disabled:cursor-not-allowed disabled:opacity-45"
              >
                <span className="liquid-switch__thumb" />
              </button>
            </div>

            {permission !== "unsupported" && (
              <div className="flex items-center justify-between gap-3 border-t border-white/[0.1] py-3">
                <div className="min-w-0">
                  <p className="text-[12.5px] font-semibold text-[var(--ink)]">
                    Test system alert
                  </p>
                  <p className="mt-0.5 text-[11px] leading-snug text-[var(--ink-soft)]">
                    {nativeAndroidAlerts
                      ? "Send a sample alert to your Android notification bar"
                      : "Verify system notifications work in this browser"}
                  </p>
                </div>
                <button
                  type="button"
                  data-testid="send-test-notification"
                  disabled={testingAlert || permission === "denied"}
                  onClick={() => void handleSendTestAlert()}
                  className="press shrink-0 rounded-full bg-white/[0.1] px-3 py-1.5 text-[11.5px] font-semibold text-white transition hover:bg-white/[0.16] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {testingAlert ? "Sending…" : "Send test"}
                </button>
              </div>
            )}

            {items.length > 0 && (
              <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-white/[0.1] pt-3">
                {readCount > 0 && (
                  <button
                    type="button"
                    onClick={clearRead}
                    className="press inline-flex items-center gap-1.5 rounded-full bg-white/[0.07] px-3 py-1.5 text-[11.5px] font-semibold text-[var(--ink-soft)] transition hover:bg-white/[0.13] hover:text-white"
                  >
                    <BsTrash size={11} />
                    Clear read ({readCount})
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* ── stationary footer ── */}
      <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-white/[0.1] px-4 py-3 sm:px-5">
        <Link
          to="/schedule"
          onClick={onClose}
          className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[var(--accent)] transition hover:text-white"
        >
          <BsCalendarWeek size={12} />
          Full broadcast schedule
          <BsArrowRight size={11} />
        </Link>

        {tab === "inbox" && readCount > 0 && (
          <button
            type="button"
            onClick={clearRead}
            className="text-[11.5px] font-medium text-[var(--ink-faint)] transition hover:text-white"
          >
            Clear read
          </button>
        )}
      </footer>
    </div>
  );
}
