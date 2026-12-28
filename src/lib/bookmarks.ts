// ─────────────────────────────────────────────────────────────
//  Personal Timestamped Episode Bookmarks
//
//  Persisted locally in localStorage (`zenkai-bookmarks-v1`) and
//  synced across devices via `cloudSyncModel.ts`.
// ─────────────────────────────────────────────────────────────

import { create } from "zustand";
import { persist } from "zustand/middleware";

export interface EpisodeBookmark {
  id: string;
  animeId: string;
  episodeNumber: number;
  timestampSec: number;
  note: string;
  createdAt: number;
}

export const MAX_BOOKMARKS = 300;
export const SEEK_PLAYER_EVENT = "zenkai:seek-player";

export function formatBookmarkTimestamp(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds >= 0 ? Math.floor(seconds) : 0;
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const mm = hrs > 0 ? String(mins).padStart(2, "0") : String(mins);
  const ss = String(secs).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function sanitizeBookmarkNote(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/\s+/g, " ").trim().slice(0, 140);
}

export function normalizeBookmarks(list: readonly EpisodeBookmark[] | null | undefined): EpisodeBookmark[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: EpisodeBookmark[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item || typeof item.id !== "string" || !item.id || seen.has(item.id)) continue;
    if (typeof item.animeId !== "string" || !item.animeId) continue;
    if (!Number.isFinite(item.episodeNumber) || item.episodeNumber < 1) continue;
    seen.add(item.id);
    out.push({
      id: item.id,
      animeId: item.animeId,
      episodeNumber: Math.floor(item.episodeNumber),
      timestampSec: Math.max(0, Math.floor(Number.isFinite(item.timestampSec) ? item.timestampSec : 0)),
      note: sanitizeBookmarkNote(item.note),
      createdAt: Number.isFinite(item.createdAt) ? item.createdAt : Date.now(),
    });
    if (out.length >= MAX_BOOKMARKS) break;
  }
  return out;
}

export function requestPlayerSeek(seconds: number): void {
  if (typeof window === "undefined" || !Number.isFinite(seconds) || seconds < 0) return;
  try {
    window.dispatchEvent(
      new CustomEvent<{ timeSec: number }>(SEEK_PLAYER_EVENT, {
        detail: { timeSec: Math.max(0, seconds) },
      })
    );
  } catch {
    /* ignore CustomEvent failures in restricted runtimes */
  }
}

export function subscribePlayerSeek(listener: (timeSec: number) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<{ timeSec?: number }>).detail;
    if (detail && typeof detail.timeSec === "number" && Number.isFinite(detail.timeSec)) {
      listener(Math.max(0, detail.timeSec));
    }
  };
  window.addEventListener(SEEK_PLAYER_EVENT, handler);
  return () => window.removeEventListener(SEEK_PLAYER_EVENT, handler);
}

interface BookmarksState {
  items: EpisodeBookmark[];
  addBookmark: (input: {
    animeId: string;
    episodeNumber: number;
    timestampSec: number;
    note?: string;
  }) => EpisodeBookmark;
  removeBookmark: (id: string) => void;
  updateBookmarkNote: (id: string, note: string) => void;
  replaceAll: (items: readonly EpisodeBookmark[]) => void;
  reset: () => void;
}

const useBookmarks = create<BookmarksState>()(
  persist(
    (set) => ({
      items: [],
      addBookmark: ({ animeId, episodeNumber, timestampSec, note }) => {
        const entry: EpisodeBookmark = {
          id: `bm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          animeId,
          episodeNumber: Math.max(1, Math.floor(episodeNumber)),
          timestampSec: Math.max(0, Math.floor(Number.isFinite(timestampSec) ? timestampSec : 0)),
          note: sanitizeBookmarkNote(note),
          createdAt: Date.now(),
        };
        set((state) => ({
          items: [entry, ...state.items].slice(0, MAX_BOOKMARKS),
        }));
        return entry;
      },
      removeBookmark: (id) =>
        set((state) => ({
          items: state.items.filter((item) => item.id !== id),
        })),
      updateBookmarkNote: (id, note) =>
        set((state) => ({
          items: state.items.map((item) =>
            item.id === id ? { ...item, note: sanitizeBookmarkNote(note) } : item
          ),
        })),
      replaceAll: (items) => set({ items: normalizeBookmarks(items) }),
      reset: () => set({ items: [] }),
    }),
    {
      name: "zenkai-bookmarks-v1",
      version: 1,
    }
  )
);

export default useBookmarks;
