// ─────────────────────────────────────────────────────────────
//  Otaku Notification & Episode Reminder Store
//  Local-first inbox, episode reminders, Watching/Plan list
//  reconciliation, and optional Web Notification API alerts.
// ─────────────────────────────────────────────────────────────

import { titleKey, sameAnime } from "./animeIdentity";
export { sameAnime } from "./animeIdentity";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { deviceJSONStorage } from "@/lib/deviceStorage";
import {
  formatBroadcastTime,
  type ScheduleItem,
} from "@/server/schedule";

export type NotificationKind = "aired" | "airing-soon" | "premiere";

export interface AnimeIdentity {
  catalogId?: string | null;
  aniListId?: number | null;
  malId?: number | null;
  title: string;
  altTitle?: string;
  cover?: string | null;
  nextEpisode?: number | null;
  nextAiringAt?: number | null;
}

export interface ReminderSubscription {
  key: string;
  catalogId: string | null;
  aniListId: number | null;
  malId: number | null;
  title: string;
  altTitle: string;
  cover: string | null;
  addedAt: number;
  nextEpisode: number | null;
  nextAiringAt: number | null;
}

export interface NotificationItem {
  id: string;
  dedupKey: string;
  showKey: string;
  kind: NotificationKind;
  title: string;
  altTitle: string;
  headline: string;
  meta: string;
  cover: string | null;
  episode: number;
  createdAt: number;
  airingAt: number;
  read: boolean;
  catalogId: string | null;
  aniListId: number | null;
  malId: number | null;
}

export interface FollowedShowRef {
  catalogId?: string | null;
  aniListId?: number | null;
  malId?: number | null;
  title: string;
  sourceLabel: string;
}

interface NotificationsState {
  items: NotificationItem[];
  reminders: Record<string, ReminderSubscription>;
  seenKeys: string[];
  autoNotifyWatching: boolean;
  headsUpAlerts: boolean;
  browserAlerts: boolean;

  toggleReminder: (target: AnimeIdentity) => boolean;
  removeReminder: (key: string) => void;
  markRead: (id: string) => void;
  markAllRead: () => void;
  dismiss: (id: string) => void;
  clearRead: () => void;
  clearAll: () => void;
  setAutoNotifyWatching: (on: boolean) => void;
  setHeadsUpAlerts: (on: boolean) => void;
  setBrowserAlerts: (on: boolean) => void;
  reconcileSchedule: (params: {
    schedule: ScheduleItem[];
    followed?: FollowedShowRef[];
    watchedEpisodes?: Record<string, number[]>;
    liveSession?: boolean;
    onNewAlert?: (item: NotificationItem) => void;
  }) => void;
}

const MAX_ITEMS = 60;
const MAX_SEEN = 280;

export function makeAnimeKey(target: {
  catalogId?: string | null;
  aniListId?: number | null;
  malId?: number | null;
  title?: string | null;
}): string {
  if (target.aniListId && target.aniListId > 0) return `al:${target.aniListId}`;
  if (target.malId && target.malId > 0) return `mal:${target.malId}`;
  if (target.catalogId) return `id:${target.catalogId}`;
  return `title:${titleKey(target.title)}`;
}

export function findReminderEntry(
  reminders: Record<string, ReminderSubscription>,
  target: { catalogId?: string | null; aniListId?: number | null; malId?: number | null; title?: string | null }
): ReminderSubscription | undefined {
  const direct = reminders[makeAnimeKey(target)];
  if (direct && sameAnime(direct, target)) return direct;
  for (const sub of Object.values(reminders)) {
    if (sameAnime(sub, target)) return sub;
  }
  return undefined;
}

export type BrowserPermissionState = "granted" | "denied" | "default" | "unsupported";

export function getBrowserNotificationPermission(): BrowserPermissionState {
  if (typeof window === "undefined" || !("Notification" in window)) return "unsupported";
  try {
    return Notification.permission;
  } catch {
    return "unsupported";
  }
}

export async function requestBrowserNotificationPermission(): Promise<BrowserPermissionState> {
  if (typeof window === "undefined" || !("Notification" in window)) return "unsupported";
  try {
    const result = await Notification.requestPermission();
    return result;
  } catch {
    return getBrowserNotificationPermission();
  }
}

export function dispatchBrowserNotification(
  item: NotificationItem,
  onActivate?: () => void
): void {
  if (getBrowserNotificationPermission() !== "granted") return;
  try {
    const n = new Notification(item.title, {
      body: `${item.headline} · ${item.meta}`,
      icon: item.cover ?? undefined,
      tag: item.dedupKey,
    });
    if (onActivate) {
      n.onclick = () => {
        window.focus();
        onActivate();
        n.close();
      };
    }
  } catch {
    /* Mobile browsers without SW Notification support fail silently */
  }
}

const useNotifications = create<NotificationsState>()(
  persist(
    (set, get) => ({
      items: [],
      reminders: {},
      seenKeys: [],
      autoNotifyWatching: true,
      headsUpAlerts: true,
      browserAlerts: false,

      toggleReminder: (target) => {
        const current = get().reminders;
        const existing = findReminderEntry(current, target);
        if (existing) {
          const next = { ...current };
          delete next[existing.key];
          set({ reminders: next });
          return false;
        }
        const key = makeAnimeKey(target);
        const sub: ReminderSubscription = {
          key,
          catalogId: target.catalogId ?? null,
          aniListId: target.aniListId ?? null,
          malId: target.malId ?? null,
          title: target.title,
          altTitle: target.altTitle ?? target.title,
          cover: target.cover ?? null,
          addedAt: Date.now(),
          nextEpisode: target.nextEpisode ?? null,
          nextAiringAt: target.nextAiringAt ?? null,
        };
        set({ reminders: { ...current, [key]: sub } });
        return true;
      },

      removeReminder: (key) =>
        set((state) => {
          if (!state.reminders[key]) return state;
          const reminders = { ...state.reminders };
          delete reminders[key];
          return { reminders };
        }),

      markRead: (id) =>
        set((state) => ({
          items: state.items.map((item) => (item.id === id ? { ...item, read: true } : item)),
        })),

      markAllRead: () =>
        set((state) => ({
          items: state.items.map((item) => (item.read ? item : { ...item, read: true })),
        })),

      dismiss: (id) =>
        set((state) => ({
          items: state.items.filter((item) => item.id !== id),
        })),

      clearRead: () =>
        set((state) => ({
          items: state.items.filter((item) => !item.read),
        })),

      clearAll: () => set({ items: [] }),

      setAutoNotifyWatching: (autoNotifyWatching) => set({ autoNotifyWatching }),
      setHeadsUpAlerts: (headsUpAlerts) => set({ headsUpAlerts }),
      setBrowserAlerts: (browserAlerts) => set({ browserAlerts }),

      reconcileSchedule: ({
        schedule,
        followed = [],
        watchedEpisodes = {},
        liveSession = false,
        onNewAlert,
      }) => {
        if (!schedule.length) return;
        const state = get();
        const nowSec = Math.floor(Date.now() / 1000);
        const seen = new Set(state.seenKeys);
        let remindersChanged = false;
        const nextReminders = { ...state.reminders };
        let nextItems = [...state.items];
        const freshAlerts: NotificationItem[] = [];

        // Refresh next upcoming episode info on saved reminders
        for (const [remKey, rem] of Object.entries(nextReminders)) {
          const matchingSlots = schedule
            .filter((slot) => sameAnime(rem, slot))
            .sort((a, b) => a.airingAt - b.airingAt);
          if (matchingSlots.length === 0) continue;
          const upcomingSlot =
            matchingSlots.find((s) => s.airingAt > nowSec) ?? matchingSlots[matchingSlots.length - 1];
          const nextCatalogId = rem.catalogId ?? upcomingSlot.catalogId ?? null;
          const nextAniListId = rem.aniListId ?? upcomingSlot.aniListId ?? null;
          const nextMalId = rem.malId ?? upcomingSlot.malId ?? null;
          const nextCover = rem.cover ?? upcomingSlot.cover ?? null;
          if (
            rem.nextEpisode !== upcomingSlot.episode ||
            rem.nextAiringAt !== upcomingSlot.airingAt ||
            rem.catalogId !== nextCatalogId ||
            rem.aniListId !== nextAniListId ||
            rem.malId !== nextMalId ||
            rem.cover !== nextCover
          ) {
            remindersChanged = true;
            nextReminders[remKey] = {
              ...rem,
              catalogId: nextCatalogId,
              aniListId: nextAniListId,
              malId: nextMalId,
              cover: nextCover,
              nextEpisode: upcomingSlot.episode,
              nextAiringAt: upcomingSlot.airingAt,
            };
          }
        }

        const isWatched = (catalogId: string | null, ep: number): boolean => {
          if (!catalogId) return false;
          return Boolean(
            watchedEpisodes[`${catalogId}:sub`]?.includes(ep) ||
              watchedEpisodes[`${catalogId}:dub`]?.includes(ep)
          );
        };

        for (const slot of schedule) {
          const reminderMatch = findReminderEntry(nextReminders, slot);
          const followedMatch = state.autoNotifyWatching
            ? followed.find((f) => sameAnime(f, slot))
            : undefined;
          if (!reminderMatch && !followedMatch) continue;

          const catalogId = slot.catalogId ?? reminderMatch?.catalogId ?? followedMatch?.catalogId ?? null;
          if (isWatched(catalogId, slot.episode)) continue;

          const showKey = makeAnimeKey({
            catalogId,
            aniListId: slot.aniListId ?? reminderMatch?.aniListId ?? followedMatch?.aniListId,
            malId: slot.malId ?? reminderMatch?.malId ?? followedMatch?.malId,
            title: slot.title,
          });
          const sourceLabel = reminderMatch ? "Reminder" : followedMatch?.sourceLabel ?? "Following";
          const diff = slot.airingAt - nowSec;

          // 1. Episode has aired within the last 48 hours
          if (diff <= 0 && -diff <= 48 * 3600) {
            const dedupKey = `aired:${showKey}:ep:${slot.episode}`;
            if (seen.has(dedupKey)) continue;
            seen.add(dedupKey);

            const kind: NotificationKind = slot.episode === 1 ? "premiere" : "aired";
            const headline =
              slot.episode === 1
                ? "Episode 1 premiere has aired"
                : `Episode ${slot.episode} is out now`;
            const notif: NotificationItem = {
              id: `n-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              dedupKey,
              showKey,
              kind,
              title: slot.title,
              altTitle: slot.altTitle,
              headline,
              meta: `${sourceLabel} · ${formatBroadcastTime(slot.airingAt)}`,
              cover: slot.cover ?? reminderMatch?.cover ?? null,
              episode: slot.episode,
              createdAt: Math.min(Date.now(), slot.airingAt * 1000),
              airingAt: slot.airingAt,
              read: false,
              catalogId,
              aniListId: slot.aniListId ?? reminderMatch?.aniListId ?? null,
              malId: slot.malId ?? reminderMatch?.malId ?? null,
            };

            // Replace any earlier "airing-soon" card for the same episode
            const soonDedup = `soon:${showKey}:ep:${slot.episode}`;
            nextItems = [
              notif,
              ...nextItems.filter((existing) => existing.dedupKey !== soonDedup),
            ];

            if (liveSession || -diff <= 300) {
              freshAlerts.push(notif);
            }
            continue;
          }

          // 2. Episode is airing within the next 60 minutes
          if (state.headsUpAlerts && diff > 0 && diff <= 3600) {
            const dedupKey = `soon:${showKey}:ep:${slot.episode}`;
            if (seen.has(dedupKey)) continue;
            seen.add(dedupKey);

            const mins = Math.max(1, Math.ceil(diff / 60));
            const notif: NotificationItem = {
              id: `n-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              dedupKey,
              showKey,
              kind: "airing-soon",
              title: slot.title,
              altTitle: slot.altTitle,
              headline: `Episode ${slot.episode} airs in ${mins}m`,
              meta: `${sourceLabel} · ${formatBroadcastTime(slot.airingAt)}`,
              cover: slot.cover ?? reminderMatch?.cover ?? null,
              episode: slot.episode,
              createdAt: Date.now(),
              airingAt: slot.airingAt,
              read: false,
              catalogId,
              aniListId: slot.aniListId ?? reminderMatch?.aniListId ?? null,
              malId: slot.malId ?? reminderMatch?.malId ?? null,
            };

            nextItems = [notif, ...nextItems];
            if (liveSession) {
              freshAlerts.push(notif);
            }
          }
        }

        nextItems.sort((a, b) => b.createdAt - a.createdAt);
        const trimmedItems = nextItems.slice(0, MAX_ITEMS);
        const trimmedSeen = [...seen].slice(-MAX_SEEN);

        if (
          remindersChanged ||
          trimmedItems.length !== state.items.length ||
          trimmedSeen.length !== state.seenKeys.length ||
          trimmedItems.some((it, i) => it.id !== state.items[i]?.id)
        ) {
          set({
            reminders: remindersChanged ? nextReminders : state.reminders,
            items: trimmedItems,
            seenKeys: trimmedSeen,
          });
        }

        if (onNewAlert) {
          freshAlerts.slice(0, 2).forEach((alert) => onNewAlert(alert));
        }
      },
    }),
    {
      storage: deviceJSONStorage(),
      name: "otaku-notifications-v1",
      version: 1,
      merge: (saved, current) => {
        const raw = (saved ?? {}) as Partial<NotificationsState>;
        const items = Array.isArray(raw.items)
          ? raw.items.filter((i): i is NotificationItem => Boolean(i && typeof i.id === "string" && typeof i.title === "string"))
          : [];
        const reminders: Record<string, ReminderSubscription> = {};
        if (raw.reminders && typeof raw.reminders === "object") {
          for (const [k, v] of Object.entries(raw.reminders)) {
            if (v && typeof v === "object" && typeof v.title === "string") {
              reminders[k] = v;
            }
          }
        }
        const seenKeys = Array.isArray(raw.seenKeys)
          ? raw.seenKeys.filter((k): k is string => typeof k === "string")
          : [];
        return {
          ...current,
          items: items.slice(0, MAX_ITEMS),
          reminders,
          seenKeys: seenKeys.slice(-MAX_SEEN),
          autoNotifyWatching:
            typeof raw.autoNotifyWatching === "boolean" ? raw.autoNotifyWatching : true,
          headsUpAlerts:
            typeof raw.headsUpAlerts === "boolean" ? raw.headsUpAlerts : true,
          browserAlerts:
            typeof raw.browserAlerts === "boolean" ? raw.browserAlerts : false,
        };
      },
    }
  )
);

export default useNotifications;
