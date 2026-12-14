// ─────────────────────────────────────────────────────────────
//  My List — hianime/9anime/MAL-style tracking, stored locally.
//  Statuses, ratings and per-episode watch progress.
// ─────────────────────────────────────────────────────────────
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { canonicalId } from "./catalogIds";
import { deviceJSONStorage } from "@/lib/deviceStorage";

export type ListStatus = "watching" | "plan" | "completed" | "dropped" | "hold";

export const STATUS_META: Record<ListStatus, { label: string; jp: string }> = {
  watching: { label: "Watching", jp: "視聴中" },
  plan: { label: "Plan to Watch", jp: "見る予定" },
  completed: { label: "Completed", jp: "見終わった" },
  hold: { label: "On Hold", jp: "保留中" },
  dropped: { label: "Dropped", jp: "中断" },
};

export interface ListEntry {
  status: ListStatus | null;
  rating: number | null; // 1–10
  addedAt: number;
}

interface UserListStore {
  entries: Record<string, ListEntry>;
  watched: Record<string, number[]>; // key `${id}:${lang}` -> watched ep numbers
  events: number[]; // timestamps of watch events (for stats/achievements)
  setStatus: (id: string, status: ListStatus | null) => void;
  setRating: (id: string, rating: number | null) => void;
  markWatched: (id: string, lang: string, ep: number) => void;
  clearWatched: (id: string) => void;
}

/** Merge two entries that point at the same title (legacy + canonical key). */
const mergeEntry = (a: ListEntry, b: ListEntry): ListEntry => ({
  status: a.status ?? b.status,
  rating: a.rating ?? b.rating,
  addedAt: Math.min(a.addedAt || Date.now(), b.addedAt || Date.now()),
});

const useUserList = create<UserListStore>()(
  persist(
    (set) => ({
      entries: {},
      watched: {},
      events: [],
      setStatus: (id, status) =>
        set((state) => {
          id = canonicalId(id);
          const entries = { ...state.entries };
          if (status === null) {
            const prev = entries[id];
            if (prev && prev.rating !== null) {
              entries[id] = { ...prev, status: null };
            } else {
              delete entries[id];
            }
          } else {
            entries[id] = {
              status,
              rating: entries[id]?.rating ?? null,
              addedAt: entries[id]?.addedAt ?? Date.now(),
            };
          }
          return { entries };
        }),
      setRating: (id, rating) =>
        set((state) => {
          id = canonicalId(id);
          const entries = { ...state.entries };
          if (rating === null && !entries[id]?.status) {
            delete entries[id];
            return { entries };
          }
          entries[id] = {
            status: entries[id]?.status ?? null,
            rating,
            addedAt: entries[id]?.addedAt ?? Date.now(),
          };
          return { entries };
        }),
      markWatched: (id, lang, ep) =>
        set((state) => {
          const key = `${canonicalId(id)}:${lang}`;
          const list = state.watched[key] ?? [];
          if (list.includes(ep)) return state;
          return {
            watched: { ...state.watched, [key]: [...list, ep] },
            events: [...state.events.slice(-499), Date.now()],
          };
        }),
      clearWatched: (id) =>
        set((state) => {
          const watched: Record<string, number[]> = {};
          for (const [key, value] of Object.entries(state.watched)) {
            if (!key.startsWith(`${canonicalId(id)}:`)) watched[key] = value;
          }
          return { watched };
        }),
    }),
    {
      storage: deviceJSONStorage(),
      name: "otaku-userlist",
      // v1 — older builds persisted list entries under an AniList-style
      // "al:<id>" prefix while every writer (TrackingPanel) stores the raw
      // catalog id, so My List / Stats never saw them. Normalise on load so
      // already-saved data (in either shape) becomes visible again.
      version: 1,
      migrate: (persisted) => {
        const state = (persisted ?? {}) as Partial<UserListStore>;
        const entries: Record<string, ListEntry> = {};
        for (const [key, value] of Object.entries(state.entries ?? {})) {
          if (!value) continue;
          const id = key.startsWith("al:") ? key.slice(3) : key;
          entries[id] = entries[id] ? mergeEntry(entries[id], value) : value;
        }
        return { ...state, entries };
      },
    }
  )
);

/** Canonical ids of every tracked title — tolerant of the legacy "al:" prefix. */
export const listIds = (entries: Record<string, ListEntry>): string[] => {
  const ids = new Set<string>();
  for (const key of Object.keys(entries)) {
    ids.add(key.startsWith("al:") ? key.slice(3) : key);
  }
  return [...ids];
};

/** Entry lookup that also finds legacy "al:"-prefixed keys. */
export const getEntry = (
  entries: Record<string, ListEntry>,
  id: string
): ListEntry | undefined => entries[canonicalId(id)] ?? entries[id] ?? entries[`al:${id}`];

/** Upgrade saved AniList-only entries once the provider identifies their catalog ID.
 * Keep canonical fields on conflict; union episode sets without logging new activity. */
export function reconcileListAlias(alias: string, id: string) {
  const { entries, watched } = useUserList.getState();
  const keys = Object.keys(watched).filter((k) => k.startsWith(`${alias}:`));
  if (alias === id || (!entries[alias] && !keys.length)) return;
  const nextEntries = { ...entries };
  if (entries[alias]) {
    nextEntries[id] = entries[id] ? mergeEntry(entries[id], entries[alias]) : entries[alias];
    delete nextEntries[alias];
  }
  const nextWatched = { ...watched };
  for (const k of keys) {
    const target = id + k.slice(alias.length);
    nextWatched[target] = [...new Set([...(watched[target] ?? []), ...watched[k]])];
    delete nextWatched[k];
  }
  useUserList.setState({ entries: nextEntries, watched: nextWatched });
}

export default useUserList;
