export interface AnimeIds {
  catalogId?: string | null;
  aniListId?: number | null;
  malId?: number | null;
  title?: string | null;
}

// Keep letters, combining marks and numbers in every script, not just ASCII.
export const titleKey = (name?: string | null) =>
  (name ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();

export function sameAnime(a: AnimeIds, b: AnimeIds) {
  // Prefer the strongest namespace both sources actually know. A title match
  // must never overrule conflicting IDs (e.g. a remake with the same name).
  for (const field of ["aniListId", "malId", "catalogId"] as const) {
    if (a[field] && b[field]) return a[field] === b[field];
  }
  const name = titleKey(a.title);
  return name !== "" && name === titleKey(b.title);
}

/** Resolve by a shared ID first. A spelling (including an alternate title)
 * may stand in for missing IDs only when it identifies a unique candidate. */
export function findCatalogMatch<T extends AnimeIds & { name: string }>(rows: T[], target: AnimeIds & { altTitle?: string }) {
  const byId = target.aniListId && rows.find((r) => r.aniListId === target.aniListId);
  if (byId) return byId;
  const compatible = rows.filter((r) => !(r.aniListId && target.aniListId && r.aniListId !== target.aniListId));
  const byMal = target.malId && compatible.find((r) => r.malId === target.malId);
  if (byMal) return byMal;
  const titles = [titleKey(target.title), titleKey(target.altTitle)].filter(Boolean);
  const matches = compatible.filter((r) => !(r.malId && target.malId && r.malId !== target.malId) && titles.includes(titleKey(r.name)));
  return matches.length === 1 ? matches[0] : undefined;
}
