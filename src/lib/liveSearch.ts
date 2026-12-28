// ─────────────────────────────────────────────────────────────
//  Instant live search engine:
//   - Bounded in-memory local title index (300 entries, 30m TTL)
//   - <1ms normalized title + alt/English title matching & ranking
//   - Flicker-free local + remote deduplication & merging
//   - Safe match-segment highlighting (no HTML injection)
//   - Debounced, cancelable (AbortSignal) remote type-ahead controller
//     with monotonic sequence stale-response protection
// ─────────────────────────────────────────────────────────────

import { BoundedTtlCache } from "./boundedCache";
import { createAbortController } from "./browserCompat";
import type { ShowSummary } from "@/server/allanime";

export const LOCAL_INDEX_MAX_ENTRIES = 300;
const LOCAL_INDEX_TTL_MS = 30 * 60_000;
const HISTORY_KEY = "otaku-search-history";
const MAX_HISTORY_ITEMS = 8;

interface IndexedShow {
  show: ShowSummary;
  normName: string;
  normAlt: string;
  nameWords: string[];
  altWords: string[];
}

export interface HighlightSegment {
  text: string;
  match: boolean;
}

export interface LiveSearchState {
  query: string;
  results: ShowSummary[];
  localCount: number;
  remoteLoaded: boolean;
  isUpdating: boolean;
  hasError: boolean;
}

export interface LiveSearchControllerOptions {
  debounceMs?: number;
  limit?: number;
  /**
   * When true (default), aborts the previous in-flight remote request as soon
   * as the query changes or the controller is cleared/disposed.
   */
  abortPrevious?: boolean;
  fetchRemote: (query: string, signal?: AbortSignal) => Promise<ShowSummary[]>;
  onState: (state: LiveSearchState) => void;
  hydrate?: () => void;
  now?: () => number;
}

const localIndex = new BoundedTtlCache<string, IndexedShow>(
  LOCAL_INDEX_MAX_ENTRIES,
  LOCAL_INDEX_TTL_MS
);
let hydrated = false;

/** Normalize text for accent/case/punctuation-insensitive matching. */
export function normalizeSearchText(value: string | null | undefined): string {
  if (!value) return "";
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
}

function mergeShowMetadata(existing: ShowSummary | undefined, incoming: ShowSummary): ShowSummary {
  if (!existing) return incoming;
  return {
    ...existing,
    ...incoming,
    name: incoming.name || existing.name,
    englishName: incoming.englishName ?? existing.englishName ?? null,
    year: incoming.year ?? existing.year ?? null,
    thumbnail: incoming.thumbnail ?? existing.thumbnail ?? null,
    score: incoming.score ?? existing.score ?? null,
    episodeCount: incoming.episodeCount ?? existing.episodeCount ?? null,
    type: incoming.type ?? existing.type ?? null,
    rating: incoming.rating ?? existing.rating ?? null,
    status: incoming.status ?? existing.status ?? null,
    malId: incoming.malId ?? existing.malId ?? null,
    aniListId: incoming.aniListId ?? existing.aniListId ?? null,
    nextAiringEpisode: incoming.nextAiringEpisode ?? existing.nextAiringEpisode ?? null,
    nextAiringEpisodeNumber:
      incoming.nextAiringEpisodeNumber ?? existing.nextAiringEpisodeNumber ?? null,
  };
}

/** Insert or update a single show in the bounded local title index. */
export function indexShow(show: ShowSummary | null | undefined, now = Date.now()): void {
  if (!show || !show._id || !show.name) return;
  const prev = localIndex.get(show._id, now, true)?.show;
  const merged = mergeShowMetadata(prev, show);
  const normName = normalizeSearchText(merged.name);
  const normAlt =
    merged.englishName && merged.englishName !== merged.name
      ? normalizeSearchText(merged.englishName)
      : "";
  if (!normName && !normAlt) return;
  localIndex.set(
    merged._id,
    {
      show: merged,
      normName,
      normAlt,
      nameWords: normName ? normName.split(" ") : [],
      altWords: normAlt ? normAlt.split(" ") : [],
    },
    now
  );
}

/** Batch-index an array of shows into the bounded local title index. */
export function indexShows(shows: readonly (ShowSummary | null | undefined)[], now = Date.now()): void {
  for (let i = 0; i < shows.length; i += 1) {
    indexShow(shows[i], now);
  }
}

export function clearLocalSearchIndex(): void {
  localIndex.clear();
  hydrated = false;
}

export function getLocalSearchIndexSize(): number {
  return localIndex.size;
}

/** Run one-time lazy hydration from persisted caches (localStorage / history). */
export function ensureLocalIndexHydrated(loader: () => void): void {
  if (hydrated) return;
  hydrated = true;
  try {
    loader();
  } catch {
    /* ignore storage errors */
  }
}

function scoreFieldMatch(
  normTitle: string,
  words: string[],
  normQuery: string,
  tokens: string[]
): number {
  if (!normTitle || !normQuery) return 0;
  if (normTitle === normQuery) return 500;
  if (normTitle.startsWith(normQuery)) return 400;
  for (let i = 0; i < words.length; i += 1) {
    if (words[i].startsWith(normQuery)) return 300;
  }
  if (tokens.length > 1) {
    let allPrefix = true;
    let allFound = true;
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (!normTitle.includes(token)) {
        allFound = false;
        allPrefix = false;
        break;
      }
      let wordHit = false;
      for (let j = 0; j < words.length; j += 1) {
        if (words[j].startsWith(token)) {
          wordHit = true;
          break;
        }
      }
      if (!wordHit) allPrefix = false;
    }
    if (allPrefix) return 260;
    if (allFound) return 200;
  }
  if (normTitle.includes(normQuery)) return 120;
  return 0;
}

export function scoreShowMatch(show: ShowSummary, normQuery: string, tokens: string[]): number {
  const normName = normalizeSearchText(show.name);
  const normAlt =
    show.englishName && show.englishName !== show.name ? normalizeSearchText(show.englishName) : "";
  const primary = scoreFieldMatch(
    normName,
    normName ? normName.split(" ") : [],
    normQuery,
    tokens
  );
  const alt = normAlt
    ? scoreFieldMatch(normAlt, normAlt.split(" "), normQuery, tokens)
    : 0;
  if (primary === 0 && alt === 0) return 0;
  // Slightly prefer primary title matches on tie
  return primary >= alt ? primary + 10 : alt;
}

function compareRanked(
  a: { show: ShowSummary; rank: number; order: number },
  b: { show: ShowSummary; rank: number; order: number }
): number {
  if (b.rank !== a.rank) return b.rank - a.rank;
  const scoreA = typeof a.show.score === "number" ? a.show.score : 0;
  const scoreB = typeof b.show.score === "number" ? b.show.score : 0;
  if (scoreB !== scoreA) return scoreB - scoreA;
  const epA = typeof a.show.episodeCount === "number" ? a.show.episodeCount : 0;
  const epB = typeof b.show.episodeCount === "number" ? b.show.episodeCount : 0;
  if (epB !== epA) return epB - epA;
  if (a.show.name.length !== b.show.name.length) {
    return a.show.name.length - b.show.name.length;
  }
  return a.order - b.order;
}

/**
 * Synchronously match cached/loaded anime titles in <1ms.
 * Returns ranked matches without touching the network.
 */
export function matchLocalShows(query: string, limit = 7, now = Date.now()): ShowSummary[] {
  const normQuery = normalizeSearchText(query);
  if (!normQuery) return [];
  const tokens = normQuery.split(" ").filter(Boolean);
  const matches: Array<{ show: ShowSummary; rank: number; order: number }> = [];
  let order = 0;

  for (const [, entry] of localIndex.entries()) {
    const ttl = entry.ttlMs ?? LOCAL_INDEX_TTL_MS;
    if (ttl > 0 && now - entry.at >= ttl) continue;
    const indexed = entry.value;
    const primary = scoreFieldMatch(indexed.normName, indexed.nameWords, normQuery, tokens);
    const alt = indexed.normAlt
      ? scoreFieldMatch(indexed.normAlt, indexed.altWords, normQuery, tokens)
      : 0;
    const rank = primary === 0 && alt === 0 ? 0 : primary >= alt ? primary + 10 : alt;
    if (rank > 0) {
      matches.push({ show: indexed.show, rank, order: order++ });
    }
  }

  matches.sort(compareRanked);
  return matches.slice(0, Math.max(1, limit)).map((m) => m.show);
}

function dedupeKeyForShow(show: ShowSummary): string[] {
  const keys = [`id:${show._id}`];
  if (show.aniListId) keys.push(`al:${show.aniListId}`);
  if (show.malId) keys.push(`mal:${show.malId}`);
  return keys;
}

/**
 * Deduplicate and merge instant local matches with remote results without
 * wiping or flickering already-visible matching titles.
 */
export function mergeLiveSearchResults(
  local: readonly ShowSummary[],
  remote: readonly ShowSummary[],
  query: string,
  limit = 7
): ShowSummary[] {
  const normQuery = normalizeSearchText(query);
  const tokens = normQuery ? normQuery.split(" ").filter(Boolean) : [];
  const seenKeyToIndex = new Map<string, number>();
  const combined: Array<{ show: ShowSummary; rank: number; order: number }> = [];

  const upsert = (incoming: ShowSummary, remoteBonus: number) => {
    if (!incoming || !incoming._id) return;
    const keys = dedupeKeyForShow(incoming);
    let existingIdx = -1;
    for (let i = 0; i < keys.length; i += 1) {
      const hit = seenKeyToIndex.get(keys[i]);
      if (hit !== undefined) {
        existingIdx = hit;
        break;
      }
    }

    if (existingIdx !== -1) {
      const current = combined[existingIdx];
      const merged = mergeShowMetadata(current.show, incoming);
      const nextRank = Math.max(
        current.rank,
        (normQuery ? scoreShowMatch(merged, normQuery, tokens) : 0) + remoteBonus
      );
      combined[existingIdx] = { ...current, show: merged, rank: nextRank };
      for (let i = 0; i < keys.length; i += 1) {
        seenKeyToIndex.set(keys[i], existingIdx);
      }
      return;
    }

    const baseScore = normQuery ? scoreShowMatch(incoming, normQuery, tokens) : 0;
    const idx = combined.length;
    combined.push({
      show: incoming,
      rank: baseScore + remoteBonus,
      order: idx,
    });
    for (let i = 0; i < keys.length; i += 1) {
      seenKeyToIndex.set(keys[i], idx);
    }
  };

  // Remote results are authoritative for the query; add them first with a mild
  // tie-break bonus so server relevance wins on equal local scores, while
  // strong local matches (e.g. exact/prefix matches) stay visible seamlessly.
  for (let i = 0; i < remote.length; i += 1) {
    upsert(remote[i], 25);
  }
  for (let i = 0; i < local.length; i += 1) {
    upsert(local[i], 0);
  }

  combined.sort(compareRanked);
  return combined.slice(0, Math.max(1, limit)).map((entry) => entry.show);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Split a title into highlighted/non-highlighted segments for safe JSX rendering.
 */
export function highlightMatchSegments(text: string, query: string): HighlightSegment[] {
  if (!text) return [];
  const trimmed = query.trim();
  if (!trimmed) return [{ text, match: false }];

  // First try exact case-insensitive substring match; otherwise highlight individual tokens.
  const rawTokens = trimmed
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (rawTokens.length === 0) return [{ text, match: false }];

  const lowerText = text.toLowerCase();
  const lowerTrimmed = trimmed.toLowerCase();
  const patternParts = lowerText.includes(lowerTrimmed)
    ? [escapeRegExp(trimmed)]
    : Array.from(new Set(rawTokens))
        .sort((a, b) => b.length - a.length)
        .map(escapeRegExp);

  const regex = new RegExp(`(${patternParts.join("|")})`, "gi");
  const segments: HighlightSegment[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null = regex.exec(text);

  while (match !== null) {
    if (match[0].length === 0) {
      regex.lastIndex += 1;
      match = regex.exec(text);
      continue;
    }
    if (match.index > lastIndex) {
      segments.push({ text: text.slice(lastIndex, match.index), match: false });
    }
    segments.push({ text: match[0], match: true });
    lastIndex = match.index + match[0].length;
    match = regex.exec(text);
  }

  if (lastIndex < text.length) {
    segments.push({ text: text.slice(lastIndex), match: false });
  }

  return segments.length > 0 ? segments : [{ text, match: false }];
}

export function getSearchHistory(): string[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function pushSearchHistory(query: string): void {
  const clean = query.trim();
  if (!clean) return;
  try {
    const list = [clean, ...getSearchHistory().filter((x) => x !== clean)].slice(
      0,
      MAX_HISTORY_ITEMS
    );
    localStorage.setItem(HISTORY_KEY, JSON.stringify(list));
  } catch {
    /* ignore */
  }
}

/**
 * Pure controller for instant local + debounced cancelable remote live search.
 * Used by `useLiveSearch` and directly testable in Node unit tests.
 */
export function createLiveSearchController(options: LiveSearchControllerOptions) {
  const debounceMs = options.debounceMs ?? 135;
  const limit = options.limit ?? 7;
  const abortPrevious = options.abortPrevious ?? true;
  const nowFn = options.now ?? (() => Date.now());

  let timer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let activeController: ReturnType<typeof createAbortController> | null = null;
  let seq = 0;
  let currentQuery = "";
  let disposed = false;

  const cancelPending = (abortInflight: boolean) => {
    if (timer !== null) {
      globalThis.clearTimeout(timer);
      timer = null;
    }
    if (abortInflight && activeController) {
      activeController.abort();
      activeController = null;
    }
  };

  const setQuery = (rawQuery: string, enabled = true) => {
    if (disposed) return;
    const q = rawQuery.trim();
    currentQuery = q;
    seq += 1;
    const requestSeq = seq;

    cancelPending(abortPrevious);

    if (!enabled || !q) {
      options.onState({
        query: q,
        results: [],
        localCount: 0,
        remoteLoaded: false,
        isUpdating: false,
        hasError: false,
      });
      return;
    }

    if (options.hydrate) {
      ensureLocalIndexHydrated(options.hydrate);
    }

    // Step 1: 0ms synchronous local matches from bounded index
    const localMatches = matchLocalShows(q, limit, nowFn());
    options.onState({
      query: q,
      results: localMatches,
      localCount: localMatches.length,
      remoteLoaded: false,
      isUpdating: true,
      hasError: false,
    });

    // Step 2: Fast debounced remote type-ahead with AbortSignal + seq guard
    timer = globalThis.setTimeout(() => {
      timer = null;
      if (disposed || requestSeq !== seq || currentQuery !== q) return;
      const controller = abortPrevious
        ? createAbortController()
        : (activeController ?? createAbortController());
      activeController = controller;

      options
        .fetchRemote(q, controller.signal)
        .then((remoteRows) => {
          if (disposed || requestSeq !== seq || currentQuery !== q) return;
          const rows = Array.isArray(remoteRows) ? remoteRows : [];
          indexShows(rows, nowFn());
          const merged = mergeLiveSearchResults(localMatches, rows, q, limit);
          options.onState({
            query: q,
            results: merged,
            localCount: localMatches.length,
            remoteLoaded: true,
            isUpdating: false,
            hasError: false,
          });
        })
        .catch((err) => {
          if (disposed || requestSeq !== seq || currentQuery !== q) return;
          if (err && typeof err === "object" && (err as { name?: string }).name === "AbortError") {
            return;
          }
          // Preserve instant local matches on remote error instead of wiping them
          options.onState({
            query: q,
            results: localMatches,
            localCount: localMatches.length,
            remoteLoaded: true,
            isUpdating: false,
            hasError: true,
          });
        });
    }, debounceMs);
  };

  const dispose = () => {
    disposed = true;
    seq += 1;
    cancelPending(true);
  };

  return { setQuery, dispose };
}
