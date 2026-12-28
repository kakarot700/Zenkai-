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
  rewatches?: number;
  progress?: number;
  aniListId?: number | null;
  malId?: number | null;
  updatedAt?: number;
  tags?: string[];
  rewatchCount?: number;
  notes?: string;
}

export interface BulkImportEntryInput {
  id: string;
  status: ListStatus | null;
  rating: number | null;
  progress: number;
  rewatches?: number;
  aniListId?: number | null;
  malId?: number | null;
}

export type ImportMergeStrategy = "merge" | "overwrite" | "keep-existing";

interface UserListStore {
  entries: Record<string, ListEntry>;
  watched: Record<string, number[]>; // key `${id}:${lang}` -> watched ep numbers
  events: number[]; // timestamps of watch events (for stats/achievements)
  setStatus: (id: string, status: ListStatus | null) => void;
  setRating: (id: string, rating: number | null) => void;
  setRewatches: (id: string, rewatches: number) => void;
  setTags: (id: string, tags: string[]) => void;
  addTag: (id: string, tag: string) => void;
  removeTag: (id: string, tag: string) => void;
  setRewatchCount: (id: string, count: number) => void;
  incrementRewatch: (id: string) => void;
  setNotes: (id: string, notes: string) => void;
  markWatched: (id: string, lang: string, ep: number) => void;
  clearWatched: (id: string) => void;
  bulkImportEntries: (
    items: BulkImportEntryInput[],
    strategy?: ImportMergeStrategy
  ) => { added: number; updated: number; skipped: number };
}

function normalizeTag(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").slice(0, 32);
}

function sanitizeTags(tags: string[] | undefined): string[] | undefined {
  if (!Array.isArray(tags) || tags.length === 0) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < tags.length; i += 1) {
    const clean = normalizeTag(String(tags[i] ?? ""));
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 12) break;
  }
  return out.length > 0 ? out : undefined;
}

function hasExtraMetadata(entry: ListEntry | undefined): boolean {
  if (!entry) return false;
  return Boolean(
    (entry.tags && entry.tags.length > 0) ||
      (typeof entry.rewatchCount === "number" && entry.rewatchCount > 0) ||
      (entry.notes && entry.notes.trim().length > 0)
  );
}

/** Merge two entries that point at the same title (legacy + canonical key). */
const mergeEntry = (a: ListEntry, b: ListEntry): ListEntry => {
  const mergedTags = sanitizeTags([...(a.tags ?? []), ...(b.tags ?? [])]);
  const rewatchCount = Math.max(a.rewatchCount ?? 0, b.rewatchCount ?? 0);
  const rewatches = Math.max(a.rewatches ?? 0, b.rewatches ?? 0);
  const progress = Math.max(a.progress ?? 0, b.progress ?? 0);
  const aniListId = a.aniListId ?? b.aniListId ?? undefined;
  const malId = a.malId ?? b.malId ?? undefined;
  const notes = (a.notes && a.notes.trim()) || (b.notes && b.notes.trim()) || undefined;
  const updatedAt = Math.max(a.updatedAt ?? a.addedAt ?? 0, b.updatedAt ?? b.addedAt ?? 0);
  const out: ListEntry = {
    status: a.status ?? b.status,
    rating: a.rating ?? b.rating,
    addedAt: Math.min(a.addedAt || Date.now(), b.addedAt || Date.now()),
  };
  if (rewatches > 0) out.rewatches = rewatches;
  if (progress > 0) out.progress = progress;
  if (aniListId !== undefined) out.aniListId = aniListId;
  if (malId !== undefined) out.malId = malId;
  if (updatedAt > 0) out.updatedAt = updatedAt;
  if (mergedTags) out.tags = mergedTags;
  if (rewatchCount > 0) out.rewatchCount = rewatchCount;
  if (notes) out.notes = notes;
  return out;
};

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
            if (prev && (prev.rating !== null || hasExtraMetadata(prev))) {
              entries[id] = { ...prev, status: null };
            } else {
              delete entries[id];
            }
          } else {
            const prev = entries[id];
            entries[id] = {
              ...prev,
              status,
              rating: prev?.rating ?? null,
              addedAt: prev?.addedAt ?? Date.now(),
            };
          }
          return { entries };
        }),
      setRating: (id, rating) =>
        set((state) => {
          id = canonicalId(id);
          const entries = { ...state.entries };
          const prev = entries[id];
          if (rating === null && !prev?.status && !hasExtraMetadata(prev)) {
            delete entries[id];
            return { entries };
          }
          entries[id] = {
            ...prev,
            status: prev?.status ?? null,
            rating,
            addedAt: prev?.addedAt ?? Date.now(),
          };
          return { entries };
        }),
      setRewatches: (id, rewatches) =>
        set((state) => {
          id = canonicalId(id);
          const safe = Math.max(0, Math.floor(rewatches));
          const entries = { ...state.entries };
          const prev = entries[id];
          entries[id] = {
            ...(prev ?? {}),
            status: prev?.status ?? null,
            rating: prev?.rating ?? null,
            addedAt: prev?.addedAt ?? Date.now(),
            rewatches: safe,
            updatedAt: Date.now(),
          };
          return { entries };
        }),
      setTags: (id, tags) =>
        set((state) => {
          id = canonicalId(id);
          const entries = { ...state.entries };
          const prev = entries[id];
          const cleanTags = sanitizeTags(tags);
          if (!prev && !cleanTags) return state;
          const nextEntry: ListEntry = {
            ...(prev ?? { status: null, rating: null, addedAt: Date.now() }),
            updatedAt: Date.now(),
          };
          if (cleanTags) nextEntry.tags = cleanTags;
          else delete nextEntry.tags;
          if (!nextEntry.status && nextEntry.rating === null && !hasExtraMetadata(nextEntry)) {
            delete entries[id];
          } else {
            entries[id] = nextEntry;
          }
          return { entries };
        }),
      addTag: (id, tag) =>
        set((state) => {
          const clean = normalizeTag(tag);
          if (!clean) return state;
          id = canonicalId(id);
          const entries = { ...state.entries };
          const prev = entries[id];
          const cleanTags = sanitizeTags([...(prev?.tags ?? []), clean]);
          entries[id] = {
            ...(prev ?? { status: null, rating: null, addedAt: Date.now() }),
            tags: cleanTags,
            updatedAt: Date.now(),
          };
          return { entries };
        }),
      removeTag: (id, tag) =>
        set((state) => {
          id = canonicalId(id);
          const prev = state.entries[id];
          if (!prev?.tags?.length) return state;
          const target = tag.trim().toLowerCase();
          const remaining = prev.tags.filter((t) => t.toLowerCase() !== target);
          const entries = { ...state.entries };
          const nextEntry: ListEntry = { ...prev, updatedAt: Date.now() };
          if (remaining.length > 0) nextEntry.tags = remaining;
          else delete nextEntry.tags;
          if (!nextEntry.status && nextEntry.rating === null && !hasExtraMetadata(nextEntry)) {
            delete entries[id];
          } else {
            entries[id] = nextEntry;
          }
          return { entries };
        }),
      setRewatchCount: (id, count) =>
        set((state) => {
          id = canonicalId(id);
          const clean = Math.max(0, Math.min(999, Math.floor(Number.isFinite(count) ? count : 0)));
          const entries = { ...state.entries };
          const prev = entries[id];
          if (!prev && clean === 0) return state;
          const nextEntry: ListEntry = {
            ...(prev ?? { status: null, rating: null, addedAt: Date.now() }),
            updatedAt: Date.now(),
          };
          if (clean > 0) nextEntry.rewatchCount = clean;
          else delete nextEntry.rewatchCount;
          if (!nextEntry.status && nextEntry.rating === null && !hasExtraMetadata(nextEntry)) {
            delete entries[id];
          } else {
            entries[id] = nextEntry;
          }
          return { entries };
        }),
      incrementRewatch: (id) =>
        set((state) => {
          id = canonicalId(id);
          const prev = state.entries[id];
          const nextCount = Math.min(999, (prev?.rewatchCount ?? 0) + 1);
          const entries = {
            ...state.entries,
            [id]: {
              ...(prev ?? { status: null, rating: null, addedAt: Date.now() }),
              rewatchCount: nextCount,
              updatedAt: Date.now(),
            },
          };
          return { entries };
        }),
      setNotes: (id, notes) =>
        set((state) => {
          id = canonicalId(id);
          const clean = notes.slice(0, 500);
          const trimmed = clean.trim();
          const entries = { ...state.entries };
          const prev = entries[id];
          if (!prev && !trimmed) return state;
          const nextEntry: ListEntry = {
            ...(prev ?? { status: null, rating: null, addedAt: Date.now() }),
            updatedAt: Date.now(),
          };
          if (trimmed) nextEntry.notes = clean;
          else delete nextEntry.notes;
          if (!nextEntry.status && nextEntry.rating === null && !hasExtraMetadata(nextEntry)) {
            delete entries[id];
          } else {
            entries[id] = nextEntry;
          }
          return { entries };
        }),
      markWatched: (id, lang, ep) =>
        set((state) => {
          const cid = canonicalId(id);
          const key = `${cid}:${lang}`;
          const list = state.watched[key] ?? [];
          if (list.includes(ep)) return state;
          const nextList = [...list, ep];
          const prevEntry = state.entries[cid];
          const nextEntries = prevEntry
            ? {
                ...state.entries,
                [cid]: {
                  ...prevEntry,
                  progress: Math.max(prevEntry.progress ?? 0, ep),
                  updatedAt: Date.now(),
                },
              }
            : state.entries;
          return {
            entries: nextEntries,
            watched: { ...state.watched, [key]: nextList },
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
      bulkImportEntries: (items, strategy = "merge") => {
        let added = 0;
        let updated = 0;
        let skipped = 0;
        const now = Date.now();
        set((state) => {
          const entries = { ...state.entries };
          const watched = { ...state.watched };

          for (const item of items) {
            const cid = canonicalId(item.id);
            if (!cid) continue;
            const prev = entries[cid];
            const importedProgress = Math.max(0, Math.floor(item.progress || 0));
            const importedRewatches = Math.max(0, Math.floor(item.rewatches ?? 0));
            const importedRating =
              typeof item.rating === "number" && Number.isFinite(item.rating) && item.rating > 0
                ? Math.min(10, Math.max(1, Math.round(item.rating)))
                : null;

            if (prev && strategy === "keep-existing") {
              skipped += 1;
              continue;
            }

            if (!prev) {
              entries[cid] = {
                status: item.status,
                rating: importedRating,
                addedAt: now,
                progress: importedProgress || undefined,
                rewatches: importedRewatches || undefined,
                aniListId: item.aniListId ?? undefined,
                malId: item.malId ?? undefined,
                updatedAt: now,
              };
              added += 1;
            } else if (strategy === "overwrite") {
              entries[cid] = {
                status: item.status ?? prev.status,
                rating: importedRating !== null ? importedRating : prev.rating,
                addedAt: prev.addedAt,
                progress: importedProgress || prev.progress,
                rewatches: importedRewatches || prev.rewatches,
                aniListId: item.aniListId ?? prev.aniListId,
                malId: item.malId ?? prev.malId,
                updatedAt: now,
              };
              updated += 1;
            } else {
              const mergedStatus = prev.status ?? item.status;
              const mergedRating = prev.rating ?? importedRating;
              const mergedProgress = Math.max(prev.progress ?? 0, importedProgress);
              const mergedRewatches = Math.max(prev.rewatches ?? 0, importedRewatches);
              const mergedAniListId = prev.aniListId ?? item.aniListId ?? undefined;
              const mergedMalId = prev.malId ?? item.malId ?? undefined;
              const changed =
                mergedStatus !== prev.status ||
                mergedRating !== prev.rating ||
                mergedProgress !== (prev.progress ?? 0) ||
                mergedRewatches !== (prev.rewatches ?? 0) ||
                mergedAniListId !== prev.aniListId ||
                mergedMalId !== prev.malId;
              if (changed) {
                entries[cid] = {
                  ...prev,
                  status: mergedStatus,
                  rating: mergedRating,
                  progress: mergedProgress || undefined,
                  rewatches: mergedRewatches || undefined,
                  aniListId: mergedAniListId,
                  malId: mergedMalId,
                  updatedAt: now,
                };
                updated += 1;
              } else {
                skipped += 1;
              }
            }

            if (importedProgress > 0) {
              const wKey = `${cid}:sub`;
              const existingEps = new Set<number>(watched[wKey] ?? []);
              const cap = Math.min(importedProgress, 2000);
              for (let ep = 1; ep <= cap; ep += 1) {
                existingEps.add(ep);
              }
              watched[wKey] = Array.from(existingEps).sort((a, b) => a - b);
            }
          }

          return { entries, watched };
        });
        return { added, updated, skipped };
      },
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
