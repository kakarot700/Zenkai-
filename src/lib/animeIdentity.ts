export interface AnimeIds {
  catalogId?: string | null;
  aniListId?: number | null;
  malId?: number | null;
  title?: string | null;
}

// Keep letters, combining marks and numbers in every script, not just ASCII.
export const titleKey = (name?: string | null) =>
  (name ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();

const TITLE_STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "of",
  "to",
  "in",
  "on",
  "at",
  "no",
  "wa",
  "ga",
  "wo",
  "movie",
  "film",
  "gekijouban",
  "gekijoban",
  "ova",
  "ona",
  "tv",
  "special",
  "animation",
]);

const ROMAN_TO_ARABIC: Record<string, string> = {
  ii: "2",
  iii: "3",
  iv: "4",
  v: "5",
  vi: "6",
  vii: "7",
  viii: "8",
  ix: "9",
  x: "10",
};

/**
 * Extract canonical, deduplicated title tokens for resilient cross-provider
 * matching across romaji/English/synonyms, punctuation, diacritics, and
 * movie/season suffixes.
 */
export function canonicalTitleTokens(name?: string | null): string[] {
  if (!name) return [];
  const normalized = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/\b(?:season|part|cour)\s*(\d+)\b/g, "s$1")
    .replace(/\b(\d+)(?:st|nd|rd|th)\s+season\b/g, "s$1")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

  if (!normalized) return [];
  const rawTokens = normalized.split(/\s+/);
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawTokens.length; i += 1) {
    let tok = rawTokens[i];
    if (!tok) continue;
    if (ROMAN_TO_ARABIC[tok]) tok = ROMAN_TO_ARABIC[tok];
    if (TITLE_STOPWORDS.has(tok)) continue;
    if (!seen.has(tok)) {
      seen.add(tok);
      out.push(tok);
    }
  }
  // If every word was a stopword (e.g. a very short title), fall back to raw tokens
  if (!out.length) {
    for (let i = 0; i < rawTokens.length; i += 1) {
      if (rawTokens[i] && !seen.has(rawTokens[i])) {
        seen.add(rawTokens[i]);
        out.push(rawTokens[i]);
      }
    }
  }
  return out;
}

/** Jaccard similarity (0..1) over `canonicalTitleTokens`. */
export function titleTokenSimilarity(a?: string | null, b?: string | null): number {
  const ta = canonicalTitleTokens(a);
  const tb = canonicalTitleTokens(b);
  if (!ta.length || !tb.length) return 0;
  const setB = new Set(tb);
  let overlap = 0;
  for (let i = 0; i < ta.length; i += 1) {
    if (setB.has(ta[i])) overlap += 1;
  }
  const union = ta.length + tb.length - overlap;
  return union > 0 ? overlap / union : 0;
}

export function sameAnime(a: AnimeIds, b: AnimeIds) {
  // Prefer the strongest namespace both sources actually know. A title match
  // must never overrule conflicting IDs (e.g. a remake with the same name).
  for (const field of ["aniListId", "malId", "catalogId"] as const) {
    if (a[field] && b[field]) return a[field] === b[field];
  }
  const name = titleKey(a.title);
  return name !== "" && name === titleKey(b.title);
}

function sameAnimeWithKeys(a: AnimeIds, aKey: string, b: AnimeIds, bKey: string): boolean {
  for (const field of ["aniListId", "malId", "catalogId"] as const) {
    if (a[field] && b[field]) return a[field] === b[field];
  }
  return aKey !== "" && aKey === bKey;
}

interface IndexedEntry<T> {
  index: number;
  item: T;
  ids: AnimeIds;
  titleKey: string;
}

function pushBucket<K, V>(map: Map<K, V[]>, key: K, entry: V) {
  const list = map.get(key);
  if (list) list.push(entry);
  else map.set(key, [entry]);
}

/** O(1) lookup index over anime records preserving exact `sameAnime` precedence,
 * conflict semantics, and insertion order. */
export class AnimeIndex<T = AnimeIds> {
  private readonly byAniListId = new Map<number, IndexedEntry<T>[]>();
  private readonly byMalId = new Map<number, IndexedEntry<T>[]>();
  private readonly byCatalogId = new Map<string, IndexedEntry<T>[]>();
  private readonly byTitle = new Map<string, IndexedEntry<T>[]>();

  constructor(
    items: Iterable<T>,
    getIds: (item: T) => AnimeIds = (item) => item as AnimeIds
  ) {
    let index = 0;
    for (const item of items) {
      const ids = getIds(item);
      const tk = titleKey(ids.title);
      const entry: IndexedEntry<T> = { index: index++, item, ids, titleKey: tk };
      if (ids.aniListId) pushBucket(this.byAniListId, ids.aniListId, entry);
      if (ids.malId) pushBucket(this.byMalId, ids.malId, entry);
      if (ids.catalogId) pushBucket(this.byCatalogId, ids.catalogId, entry);
      if (tk) pushBucket(this.byTitle, tk, entry);
    }
  }

  findFirst(target: AnimeIds): T | undefined {
    const targetKey = titleKey(target.title);
    let best: IndexedEntry<T> | undefined;

    const scan = (bucket: IndexedEntry<T>[] | undefined) => {
      if (!bucket) return;
      for (const entry of bucket) {
        if (best && entry.index >= best.index) break;
        if (sameAnimeWithKeys(entry.ids, entry.titleKey, target, targetKey)) {
          best = entry;
          break;
        }
      }
    };

    if (target.aniListId) scan(this.byAniListId.get(target.aniListId));
    if (target.malId) scan(this.byMalId.get(target.malId));
    if (target.catalogId) scan(this.byCatalogId.get(target.catalogId));
    if (targetKey) scan(this.byTitle.get(targetKey));

    return best?.item;
  }

  findAll(target: AnimeIds): T[] {
    const targetKey = titleKey(target.title);
    const seen = new Set<number>();
    const matches: IndexedEntry<T>[] = [];

    const scan = (bucket: IndexedEntry<T>[] | undefined) => {
      if (!bucket) return;
      for (const entry of bucket) {
        if (seen.has(entry.index)) continue;
        if (sameAnimeWithKeys(entry.ids, entry.titleKey, target, targetKey)) {
          seen.add(entry.index);
          matches.push(entry);
        }
      }
    };

    if (target.aniListId) scan(this.byAniListId.get(target.aniListId));
    if (target.malId) scan(this.byMalId.get(target.malId));
    if (target.catalogId) scan(this.byCatalogId.get(target.catalogId));
    if (targetKey) scan(this.byTitle.get(targetKey));

    if (matches.length > 1) {
      matches.sort((a, b) => a.index - b.index);
    }
    return matches.map((m) => m.item);
  }
}

/** Resolve by a shared ID first. A spelling (including an alternate title)
 * may stand in for missing IDs only when it identifies a unique candidate. */
export function findCatalogMatch<T extends AnimeIds & { name: string; englishName?: string | null }>(
  rows: T[],
  target: AnimeIds & { altTitle?: string; synonyms?: readonly string[] }
) {
  const byId = target.aniListId && rows.find((r) => r.aniListId === target.aniListId);
  if (byId) return byId;
  const compatible = rows.filter((r) => !(r.aniListId && target.aniListId && r.aniListId !== target.aniListId));
  const byMal = target.malId && compatible.find((r) => r.malId === target.malId);
  if (byMal) return byMal;

  const malCompatible = compatible.filter((r) => !(r.malId && target.malId && r.malId !== target.malId));
  const candidateTitles = [target.title, target.altTitle, ...(target.synonyms ?? [])].filter(
    (v): v is string => Boolean(v && v.trim())
  );
  const titles = candidateTitles.map((t) => titleKey(t)).filter(Boolean);
  const exactMatches = malCompatible.filter((r) => {
    const rowKeys = [titleKey(r.name), titleKey(r.englishName)].filter(Boolean);
    return rowKeys.some((k) => titles.includes(k));
  });
  if (exactMatches.length === 1) return exactMatches[0];
  if (exactMatches.length > 1) return undefined;

  // Fallback: canonical token overlap (handles punctuation, romaji/english, movie/season suffixes)
  let bestScore = 0;
  let bestMatches: T[] = [];
  for (let i = 0; i < malCompatible.length; i += 1) {
    const row = malCompatible[i];
    const rowNames = [row.name, row.englishName].filter((v): v is string => Boolean(v && v.trim()));
    let score = 0;
    for (let t = 0; t < candidateTitles.length; t += 1) {
      for (let rn = 0; rn < rowNames.length; rn += 1) {
        const sim = titleTokenSimilarity(candidateTitles[t], rowNames[rn]);
        if (sim > score) score = sim;
      }
    }
    if (score >= 0.75) {
      if (score > bestScore + 1e-6) {
        bestScore = score;
        bestMatches = [row];
      } else if (Math.abs(score - bestScore) <= 1e-6) {
        bestMatches.push(row);
      }
    }
  }
  return bestMatches.length === 1 ? bestMatches[0] : undefined;
}
