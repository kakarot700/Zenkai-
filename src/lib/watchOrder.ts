// ─────────────────────────────────────────────────────────────
//  Franchise Watch-Order Checklist Logic
//
//  Supports Release Order vs. Chronological Order sorting and
//  computes franchise completion progress against the user's My List.
// ─────────────────────────────────────────────────────────────

import { getEntry, type ListEntry } from "@/lib/userlist";

export type WatchOrderMode = "release" | "chronological";

export interface WatchOrderEntryLike {
  key: string;
  routeId: string;
  catalogId: string | null;
  aniListId: number | null;
  relationOrder: number;
  year: number | null;
  seasonIndex: number;
  title: string;
}

export function sortFranchiseEntries<T extends WatchOrderEntryLike>(
  entries: readonly T[],
  mode: WatchOrderMode
): T[] {
  const copy = [...entries];

  if (mode === "release") {
    return copy.sort((a, b) => {
      const yA = a.year ?? 9999;
      const yB = b.year ?? 9999;
      if (yA !== yB) return yA - yB;
      if (a.seasonIndex !== b.seasonIndex) return a.seasonIndex - b.seasonIndex;
      if (a.relationOrder !== b.relationOrder) return a.relationOrder - b.relationOrder;
      return a.title.localeCompare(b.title);
    });
  }

  // Chronological / narrative watch order:
  // Prequels -> Parent -> Current -> Sequels -> Side Stories / Spin-offs / Movies / Summaries
  return copy.sort((a, b) => {
    const aMain = a.relationOrder <= 30 ? 0 : 1;
    const bMain = b.relationOrder <= 30 ? 0 : 1;
    if (aMain !== bMain) return aMain - bMain;
    if (a.relationOrder !== b.relationOrder) return a.relationOrder - b.relationOrder;
    const yA = a.year ?? 9999;
    const yB = b.year ?? 9999;
    if (yA !== yB) return yA - yB;
    if (a.seasonIndex !== b.seasonIndex) return a.seasonIndex - b.seasonIndex;
    return a.title.localeCompare(b.title);
  });
}

export function lookupFranchiseUserEntry(
  entry: Pick<WatchOrderEntryLike, "routeId" | "catalogId" | "aniListId">,
  userEntries: Record<string, ListEntry>
): ListEntry | undefined {
  if (entry.catalogId) {
    const hit = getEntry(userEntries, entry.catalogId);
    if (hit) return hit;
  }
  const byRoute = getEntry(userEntries, entry.routeId);
  if (byRoute) return byRoute;
  if (entry.aniListId) {
    return (
      getEntry(userEntries, `al-${entry.aniListId}`) ??
      getEntry(userEntries, String(entry.aniListId))
    );
  }
  return undefined;
}

export interface FranchiseProgressSummary {
  completedCount: number;
  inListCount: number;
  totalCount: number;
  percent: number;
}

export function computeFranchiseProgress(
  entries: readonly WatchOrderEntryLike[],
  userEntries: Record<string, ListEntry>
): FranchiseProgressSummary {
  let completedCount = 0;
  let inListCount = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const hit = lookupFranchiseUserEntry(entries[i], userEntries);
    if (!hit || !hit.status) continue;
    inListCount += 1;
    if (hit.status === "completed") completedCount += 1;
  }
  const totalCount = entries.length;
  const percent = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;
  return { completedCount, inListCount, totalCount, percent };
}
