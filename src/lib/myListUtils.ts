// ─────────────────────────────────────────────────────────────
//  My List Power Upgrades — Search, Sort & Custom Tag Helpers
// ─────────────────────────────────────────────────────────────

import { getMaxWatchedEpisode } from "@/lib/catchUpInbox";
import { getEntry, type ListEntry, type ListStatus } from "@/lib/userlist";
import type { ShowSummary } from "@/server/allanime";

export type MyListTab = "all" | ListStatus;
export type MyListSort = "updated" | "rating" | "unwatched" | "title";

export interface TagCount {
  tag: string;
  count: number;
}

export function collectAllTags(entries: Record<string, ListEntry>): TagCount[] {
  const counts = new Map<string, { label: string; count: number }>();
  const values = Object.values(entries);
  for (let i = 0; i < values.length; i += 1) {
    const tags = values[i]?.tags;
    if (!tags) continue;
    for (let j = 0; j < tags.length; j += 1) {
      const label = tags[j].trim();
      if (!label) continue;
      const key = label.toLowerCase();
      const existing = counts.get(key);
      if (existing) existing.count += 1;
      else counts.set(key, { label, count: 1 });
    }
  }
  return [...counts.values()]
    .map((v) => ({ tag: v.label, count: v.count }))
    .sort((a, b) => {
      if (a.count !== b.count) return b.count - a.count;
      return a.tag.localeCompare(b.tag);
    });
}

export function getUnwatchedEpisodeCount(
  id: string,
  show: ShowSummary | undefined,
  watched: Record<string, number[]>
): number {
  const total = show?.episodeCount ?? 0;
  if (!total || total <= 0) return 0;
  const maxWatched = getMaxWatchedEpisode(watched, id);
  return Math.max(0, total - maxWatched);
}

export interface FilterSortMyListInput {
  ids: readonly string[];
  entries: Record<string, ListEntry>;
  shows: Map<string, ShowSummary>;
  watched: Record<string, number[]>;
  tab: MyListTab;
  query: string;
  tagFilter: string | null;
  sortBy: MyListSort;
}

export function filterAndSortMyList(input: FilterSortMyListInput): string[] {
  const q = input.query.trim().toLowerCase();
  const targetTag = input.tagFilter ? input.tagFilter.trim().toLowerCase() : null;

  const matched = input.ids.filter((id) => {
    const entry = getEntry(input.entries, id);
    const status = entry?.status ?? null;
    if (input.tab !== "all" && status !== input.tab) return false;

    if (targetTag) {
      const hasTag = (entry?.tags ?? []).some((t) => t.toLowerCase() === targetTag);
      if (!hasTag) return false;
    }

    if (q) {
      const show = input.shows.get(id);
      const name = (show?.name ?? id).toLowerCase();
      const notes = (entry?.notes ?? "").toLowerCase();
      const tagsMatch = (entry?.tags ?? []).some((t) => t.toLowerCase().includes(q));
      if (!name.includes(q) && !notes.includes(q) && !tagsMatch) {
        return false;
      }
    }

    return true;
  });

  return matched.sort((a, b) => {
    const entryA = getEntry(input.entries, a);
    const entryB = getEntry(input.entries, b);
    const showA = input.shows.get(a);
    const showB = input.shows.get(b);

    if (input.sortBy === "rating") {
      const rA = entryA?.rating ?? -1;
      const rB = entryB?.rating ?? -1;
      if (rA !== rB) return rB - rA;
    } else if (input.sortBy === "unwatched") {
      const uA = getUnwatchedEpisodeCount(a, showA, input.watched);
      const uB = getUnwatchedEpisodeCount(b, showB, input.watched);
      if (uA !== uB) return uB - uA;
    } else if (input.sortBy === "title") {
      const nA = showA?.name ?? a;
      const nB = showB?.name ?? b;
      return nA.localeCompare(nB);
    }

    const tA = entryA?.updatedAt ?? entryA?.addedAt ?? 0;
    const tB = entryB?.updatedAt ?? entryB?.addedAt ?? 0;
    if (tA !== tB) return tB - tA;
    return (showA?.name ?? a).localeCompare(showB?.name ?? b);
  });
}
