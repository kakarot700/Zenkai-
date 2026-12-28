// ─────────────────────────────────────────────────────────────
//  Otaku "anime server" — catalog & metadata layer
//  Primary source: AllAnime public GraphQL API (CORS-friendly).
//  Hydrates: relations, characters, voice actors, OP/ED theme
//  songs, trailers, per-episode info (title/thumb/synopsis),
//  sub/dub episode lists, airing timestamps, filters, sorting.
// ─────────────────────────────────────────────────────────────

import { findCatalogMatch } from "@/lib/animeIdentity";
import { mapInBatches } from "@/lib/batches";
import { BoundedTtlCache, setBoundedMapEntry } from "@/lib/boundedCache";
import { createAbortController, createTimeoutAbortController } from "@/lib/browserCompat";
import { createBufferedJsonStore } from "@/lib/bufferedStorage";
import { reconcileListAlias } from "@/lib/userlist";
import { saveIdMapping, getKnownCatalogId, getKnownAniListId } from "@/lib/catalogIds";
import useConnectivity from "@/lib/connectivity";
import { indexShow, indexShows } from "@/lib/liveSearch";
import {
  getAniListDossier,
  getAniListSummaries,
  type AniListBatchSummary,
  type AniListDossier,
} from "./anilist";
import { stripHtml } from "@/utils/text";

const ENDPOINT = "https://api.allanime.day/api";
export const THUMB_BASE = "https://wp.youtube-anime.com/aln.youtube-anime.com/";

export const resolveAsset = (path: string | null | undefined): string | null => {
  if (!path) return null;
  if (path.startsWith("http")) return path;
  return THUMB_BASE + path;
};

export interface ShowSummary {
  _id: string;
  name: string;
  englishName?: string | null;
  year?: number | null;
  malId: number | null;
  aniListId: number | null;
  episodeCount: number | null;
  thumbnail: string | null;
  score: number | null;
  type: string | null;
  rating: string | null;
  status: string | null;
  nextAiringEpisode?: number | null;
  nextAiringEpisodeNumber?: number | null;
}

export interface LibraryShowSummary extends ShowSummary {
  englishName: string | null;
  genres: string[];
  canonicalCatalogId?: string | null;
}

export interface GetShowSummariesOptions {
  onBatch?: (batch: Map<string, LibraryShowSummary>) => void;
  cancelled?: () => boolean;
}

export interface ShowsPage {
  total: number;
  shows: ShowSummary[];
}

export interface EpisodeDetails {
  sub: string[];
  dub: string[];
  raw: string[];
}

export interface RelatedEntry {
  relation: string;
  showId: string;
}

export interface CharacterInfo {
  name: string;
  native: string | null;
  role: string;
  image: string | null;
  vaIds: number[];
  va?: VoiceActor | null;
}

export interface VoiceActor {
  aniListId: number;
  name: string;
  native: string | null;
  language: string;
  image: string | null;
}

export interface RelatedShow {
  relation: string;
  show: ShowSummary;
}

export interface ThemeSong {
  type: "Opening" | "Ending" | string;
  title: string;
  audioUrl: string | null;
  cover: string | null;
}

export interface EpisodeInfo {
  num: number;
  title: string;
  description: string;
  thumbnail: string | null;
}

export interface AiringEntry {
  show: ShowSummary;
  episode: number | null;
  airingAt: number; // unix seconds
}

export interface ShowDetail extends ShowSummary {
  englishName: string | null;
  nativeName: string | null;
  description: string | null;
  banner: string | null;
  genres: string[];
  studios: string[];
  season: { season: number | null; year: number | null } | null;
  episodes: EpisodeDetails;
  related: RelatedEntry[];
  characters: CharacterInfo[];
  themes: ThemeSong[];
  trailerId: string | null;
  canonicalCatalogId?: string | null;
}

export interface SearchParams {
  query?: string;
  types?: string;
  genres?: string;
  season?: "Winter" | "Spring" | "Summer" | "Fall";
  year?: number;
  sortBy?: string;
  sortDirection?: string;
  dateRangeStart?: number;
  studios?: string;
  page?: number;
  limit?: number;
}

export interface GqlRequestOptions {
  signal?: AbortSignal;
}

export interface GetShowOptions extends GqlRequestOptions {
  /** Called if a stale-while-revalidate background refresh yields fresh data. */
  onRevalidate?: (fresh: ShowDetail) => void;
}

function createAbortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  return (error as { name?: unknown }).name === "AbortError";
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError());
  return new Promise((resolve, reject) => {
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      reject(createAbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface InflightEntry {
  promise: Promise<unknown>;
  controller: ReturnType<typeof createAbortController>;
  activeCallers: number;
}

// In-flight dedup: identical concurrent requests share one network call,
// while still allowing individual callers to abort without disrupting siblings.
const inflight = new Map<string, InflightEntry>();

function attachCallerSignal<T>(entry: InflightEntry, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  entry.activeCallers += 1;
  let released = false;
  const release = (aborted: boolean) => {
    if (released) return;
    released = true;
    entry.activeCallers = Math.max(0, entry.activeCallers - 1);
    if (aborted && entry.activeCallers === 0) {
      entry.controller.abort();
    }
  };

  if (!signal) {
    return (entry.promise as Promise<T>).finally(() => release(false));
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      release(true);
      reject(createAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    (entry.promise as Promise<T>).then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        release(false);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        release(false);
        reject(err);
      }
    );
  });
}

export async function gql<T>(
  query: string,
  variables?: Record<string, unknown>,
  signal?: AbortSignal
): Promise<T> {
  if (signal?.aborted) throw createAbortError();
  const key = query + JSON.stringify(variables ?? {});
  const existing = inflight.get(key);
  if (existing) return attachCallerSignal<T>(existing, signal);

  const sharedController = createAbortController();
  const attempt = async (): Promise<T> => {
    let lastError: unknown = new Error("Request failed");
    for (let i = 0; i < 3; i++) {
      if (sharedController.signal?.aborted) throw createAbortError();
      const timeoutHandle = createTimeoutAbortController(12000, sharedController.signal);
      try {
        const res = await fetch(ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query, variables }),
          signal: timeoutHandle.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as { data?: T; errors?: { message: string }[] };
        if (json.errors?.length) throw new Error(json.errors[0].message);
        if (!json.data) throw new Error("Empty response");
        timeoutHandle.cleanup();
        return json.data;
      } catch (e) {
        timeoutHandle.cleanup();
        if (sharedController.signal?.aborted) throw createAbortError();
        lastError = e;
        if (i < 2) {
          await sleepWithSignal(350 * (i + 1), sharedController.signal);
        }
      }
    }
    throw lastError;
  };

  const entry: InflightEntry = {
    controller: sharedController,
    activeCallers: 0,
    promise: Promise.resolve(),
  };
  entry.promise = attempt().finally(() => {
    if (inflight.get(key) === entry) inflight.delete(key);
  });
  inflight.set(key, entry);
  return attachCallerSignal<T>(entry, signal);
}

/** Lightweight reachability probe used by the system-health monitor. */
export function pingCatalog(): Promise<boolean> {
  return gql<{ shows: { pageInfo: { total: number } } }>(
    `query { shows(search: { query: "one piece" }, page: 1, limit: 1) { pageInfo { total } } }`
  )
    .then((d) => (d.shows.pageInfo?.total ?? 0) > 0)
    .catch(() => false);
}

// ── Cache-first persistence ─────────────────────────────────
// Every response is written to localStorage. If the network
// fails (rate limits, outages), the last good response is served
// so the UI keeps working — and the connectivity store is told
// we're in offline/cache mode.
const CACHE_KEY = "otaku-api-cache-v2";
const MAX_ENTRIES = 80;

interface StoreEntry {
  t: number;
  v: unknown;
}

const apiCacheStore = createBufferedJsonStore<Record<string, StoreEntry>>({
  key: CACHE_KEY,
  write: (storage, key, store) => {
    const keys = Object.keys(store).sort((a, b) => (store[a]?.t ?? 0) - (store[b]?.t ?? 0));
    while (keys.length > MAX_ENTRIES) delete store[keys.shift()!];
    while (keys.length) {
      try {
        storage.setItem(key, JSON.stringify(store));
        return;
      } catch {
        // Retry with less data. Never delete the last good persisted snapshot.
        for (const k of keys.splice(0, Math.ceil(keys.length / 2))) delete store[k];
      }
    }
  },
});

function readStore(): Record<string, StoreEntry> {
  return apiCacheStore.read();
}

function writeStore(immediate = false): void {
  apiCacheStore.markDirty({ immediate });
}

const CACHE_TTL = 5 * 60_000;
const memCache = new BoundedTtlCache<string, unknown>(MAX_ENTRIES, CACHE_TTL);
const MAX_SUMMARY_ENTRIES = 200;
const summaryCache = new BoundedTtlCache<string, LibraryShowSummary>(MAX_SUMMARY_ENTRIES, CACHE_TTL);
const cacheInflight = new Map<string, Promise<unknown>>();
const MAX_ANILIST_ID_CACHE = 200;
const CATALOG_SUMMARY_BATCH_SIZE = 30;
const ANILIST_SUMMARY_BATCH_SIZE = 50;

export function clearShowSummaryCache(): void {
  summaryCache.clear();
  memCache.clear();
}

function readPersistedCacheEntry<T>(key: string): T | undefined {
  let hit = readStore()[key];
  if (!hit || hit.v === undefined) {
    hit = apiCacheStore.mergeFromStorage()[key];
  }
  return hit && hit.v !== undefined ? (hit.v as T) : undefined;
}

function writeCacheValue<T>(key: string, value: T): void {
  const ts = Date.now();
  memCache.set(key, value, ts);
  const store = readStore();
  store[key] = { t: ts, v: value };
  const wasOffline = useConnectivity.getState().offline;
  useConnectivity.getState().setOffline(false, false);
  writeStore(wasOffline);
}

function cached<T>(key: string, loader: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(createAbortError());
  const now = Date.now();
  const mem = memCache.get(key, now);
  if (mem !== undefined) return Promise.resolve(mem as T);

  const pending = cacheInflight.get(key);
  if (pending) return pending as Promise<T>;

  const req = loader()
    .then((value) => {
      writeCacheValue(key, value);
      return value;
    })
    .catch((err) => {
      if (isAbortError(err) || signal?.aborted) {
        throw err;
      }
      const staleMem = memCache.get(key, Date.now(), true);
      if (staleMem !== undefined) {
        useConnectivity.getState().setOffline(true, true);
        return staleMem as T;
      }
      const persisted = readPersistedCacheEntry<T>(key);
      if (persisted !== undefined) {
        useConnectivity.getState().setOffline(true, true);
        return persisted;
      }
      useConnectivity.getState().setOffline(true, false);
      throw err;
    })
    .finally(() => {
      cacheInflight.delete(key);
    });

  cacheInflight.set(key, req);
  return req;
}

function parseObjectScalar(value: unknown): unknown {
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value;
}

const SHOW_FIELDS = `
  _id name malId aniListId episodeCount thumbnail score type rating status nextAiringEpisode
`;

const SEARCH_QUERY = `
  query($s: SearchInput, $page: Int, $limit: Int) {
    shows(search: $s, page: $page, limit: $limit, translationType: sub, countryOrigin: JP) {
      pageInfo { total }
      edges { ${SHOW_FIELDS} }
    }
  }
`;

function normalizeSummary(raw: Record<string, any>): ShowSummary {
  const nae = parseObjectScalar(raw.nextAiringEpisode) as Record<string, unknown> | null;
  let nextAiring: number | null = null;
  let nextAiringEp: number | null = null;
  if (nae && typeof nae === "object") {
    const t = (nae.airingAt ?? nae.timestamp ?? nae.unixTime ?? nae.time) as unknown;
    if (typeof t === "number" && Number.isFinite(t)) nextAiring = t;
    else if (typeof t === "string" && t.trim() !== "" && !Number.isNaN(Number(t))) nextAiring = Number(t);

    const epRaw = (nae.episode ?? nae.episodeNumber ?? nae.ep) as unknown;
    if (typeof epRaw === "number" && Number.isFinite(epRaw) && epRaw > 0) nextAiringEp = epRaw;
    else if (typeof epRaw === "string" && epRaw.trim() !== "" && Number(epRaw) > 0) nextAiringEp = Number(epRaw);
  }
  const seasonObj = parseObjectScalar(raw.season) as Record<string, unknown> | null;
  const rawYear =
    typeof raw.year === "number" && Number.isFinite(raw.year)
      ? raw.year
      : seasonObj && typeof seasonObj.year === "number" && Number.isFinite(seasonObj.year)
        ? seasonObj.year
        : null;
  return {
    _id: String(raw._id ?? ""),
    name: String(raw.name ?? ""),
    englishName:
      typeof raw.englishName === "string" && raw.englishName.trim() ? raw.englishName.trim() : null,
    year: rawYear,
    malId: raw.malId != null ? Number(raw.malId) || null : null,
    aniListId: raw.aniListId != null ? Number(raw.aniListId) || null : null,
    episodeCount: Number(raw.episodeCount) || null,
    thumbnail: (raw.thumbnail as string) ?? null,
    score: Number(raw.score) || null,
    type: (raw.type as string) ?? null,
    rating: (raw.rating as string) ?? null,
    status: (raw.status as string) ?? null,
    nextAiringEpisode: nextAiring,
    nextAiringEpisodeNumber: nextAiringEp,
  };
}

/**
 * Hydrate the bounded in-memory live search index from already-warm caches
 * (memory cache, summary cache, persisted localStorage API cache, and watch history).
 */
export function hydrateSearchIndexFromCache(): void {
  const now = Date.now();
  for (const [, entry] of summaryCache.entries()) {
    indexShow(entry.value, now);
  }
  const ingestValue = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj.shows)) {
      indexShows(obj.shows as ShowSummary[], now);
    } else if (typeof obj._id === "string" && typeof obj.name === "string") {
      const seasonObj = obj.season as { year?: number | null } | null | undefined;
      indexShow(
        {
          ...(obj as unknown as ShowSummary),
          year:
            typeof obj.year === "number"
              ? obj.year
              : typeof seasonObj?.year === "number"
                ? seasonObj.year
                : null,
        },
        now
      );
    }
  };
  for (const [, entry] of memCache.entries()) {
    ingestValue(entry.value);
  }
  const persisted = readStore();
  for (const key of Object.keys(persisted)) {
    ingestValue(persisted[key]?.v);
  }
  try {
    const rawHistory = localStorage.getItem("otaku-watch-history");
    if (rawHistory) {
      const parsed = JSON.parse(rawHistory) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (
            item &&
            typeof item === "object" &&
            typeof (item as { id?: unknown }).id === "string" &&
            typeof (item as { title?: unknown }).title === "string"
          ) {
            const p = item as { id: string; title: string; thumbnail?: string | null };
            indexShow(
              {
                _id: p.id,
                name: p.title,
                malId: null,
                aniListId: null,
                episodeCount: null,
                thumbnail: p.thumbnail ?? null,
                score: null,
                type: "TV",
                rating: null,
                status: null,
              },
              now
            );
          }
        }
      }
    }
  } catch {
    /* ignore storage errors */
  }
}

export function searchShows(
  params: SearchParams,
  options: GqlRequestOptions = {}
): Promise<ShowsPage> {
  const search: Record<string, unknown> = { denyEcchi: true };
  if (params.query) search.query = params.query;
  if (params.types) search.types = params.types;
  if (params.genres) search.genres = params.genres;
  if (params.season) search.season = params.season;
  if (params.year) search.year = params.year;
  if (params.sortBy) search.sortBy = params.sortBy;
  if (params.sortDirection) search.sortDirection = params.sortDirection;
  if (params.dateRangeStart) search.dateRangeStart = params.dateRangeStart;
  if (params.studios) search.studios = params.studios;

  const key = `search:${JSON.stringify(search)}:${params.page ?? 1}:${params.limit ?? 24}`;
  const load = () =>
    gql<{ shows: { pageInfo: { total: number }; edges: Record<string, any>[] } }>(
      SEARCH_QUERY,
      {
        s: search,
        page: params.page ?? 1,
        limit: params.limit ?? 24,
      },
      options.signal
    ).then((d) => {
      const page = {
        total: d.shows.pageInfo?.total ?? 0,
        shows: (d.shows.edges ?? []).filter((e) => e?._id).map(normalizeSummary),
      };
      indexShows(page.shows);
      return page;
    });
  return params.sortBy === "Random" ? load() : cached(key, load, options.signal);
}

const DETAIL_QUERY = `
  query($id: String!) {
    show(_id: $id) {
      _id name englishName nativeName malId aniListId episodeCount thumbnail banner score type rating status
      nextAiringEpisode description genres studios season availableEpisodesDetail relatedShows characters prevideos musics
    }
  }
`;

function asEpisodeDetails(value: unknown): EpisodeDetails {
  const parsed = parseObjectScalar(value);
  const arr = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
  if (parsed && typeof parsed === "object") {
    const o = parsed as Record<string, unknown>;
    return { sub: arr(o.sub), dub: arr(o.dub), raw: arr(o.raw) };
  }
  return { sub: [], dub: [], raw: [] };
}

/**
 * UPIRE `[1]` Episode Synthesizer for released Movies/OVAs/single-episode titles.
 * When upstream returns an empty episode list despite released status, synthesize
 * `["1"]` so stream resolution proceeds instead of failing early.
 */
export function synthesizeReleasedSingleEpisodes(params: {
  format?: string | null;
  status?: string | null;
  episodes: EpisodeDetails;
  episodeCount?: number | null;
}): EpisodeDetails {
  const hasAny =
    params.episodes.sub.length > 0 ||
    params.episodes.dub.length > 0 ||
    params.episodes.raw.length > 0;
  if (hasAny) return params.episodes;

  const statusUpper = (params.status ?? "").trim().toUpperCase();
  const isUnreleased =
    statusUpper === "NOT_YET_RELEASED" ||
    statusUpper === "UPCOMING" ||
    statusUpper === "ANNOUNCED" ||
    statusUpper === "CANCELLED";
  if (isUnreleased) return params.episodes;

  const formatUpper = (params.format ?? "").trim().toUpperCase();
  const isSingleRelease =
    formatUpper === "MOVIE" ||
    formatUpper === "OVA" ||
    formatUpper === "SPECIAL" ||
    params.episodeCount === 1;

  if (!isSingleRelease) return params.episodes;

  return {
    sub: ["1"],
    dub: [],
    raw: [],
  };
}

export interface UnreleasedDetectionResult {
  unreleased: boolean;
  theatricalOnly: boolean;
  reason: string | null;
}

/**
 * Detect clearly unreleased or theatrical-only anime titles so WatchAnime can
 * fail-fast with a crisp, helpful message instead of spinning through dead servers.
 */
export function detectUnreleasedOrTheatrical(
  show: Pick<
    ShowDetail,
    "status" | "type" | "season" | "episodes" | "nextAiringEpisode" | "nextAiringEpisodeNumber" | "episodeCount"
  > | null | undefined,
  nowMs = Date.now()
): UnreleasedDetectionResult {
  if (!show) return { unreleased: false, theatricalOnly: false, reason: null };

  const statusUpper = (show.status ?? "").trim().toUpperCase();
  const typeUpper = (show.type ?? "").trim().toUpperCase();
  const hasAnyEps =
    (show.episodes?.sub?.length ?? 0) > 0 || (show.episodes?.dub?.length ?? 0) > 0;

  if (
    statusUpper === "NOT_YET_RELEASED" ||
    statusUpper === "UPCOMING" ||
    statusUpper === "ANNOUNCED"
  ) {
    const isMovie = typeUpper === "MOVIE";
    return {
      unreleased: true,
      theatricalOnly: isMovie,
      reason: isMovie
        ? "This anime movie has not been released digitally yet. Check back after its home/streaming release."
        : "This anime has not aired yet. Streams will appear automatically once Episode 1 premieres.",
    };
  }

  if (
    !hasAnyEps &&
    show.nextAiringEpisodeNumber === 1 &&
    typeof show.nextAiringEpisode === "number" &&
    show.nextAiringEpisode * 1_000 > nowMs
  ) {
    const airDate = new Date(show.nextAiringEpisode * 1_000).toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
    return {
      unreleased: true,
      theatricalOnly: typeUpper === "MOVIE",
      reason: `Episode 1 premieres on ${airDate}. Streams will become available shortly after broadcast.`,
    };
  }

  const currentYear = new Date(nowMs).getUTCFullYear();
  if (
    typeUpper === "MOVIE" &&
    !hasAnyEps &&
    show.season?.year &&
    show.season.year > currentYear
  ) {
    return {
      unreleased: true,
      theatricalOnly: true,
      reason: `Scheduled for ${show.season.year} theatrical release. No digital streams are available yet.`,
    };
  }

  return { unreleased: false, theatricalOnly: false, reason: null };
}

function asSeason(value: unknown): ShowDetail["season"] {
  const parsed = parseObjectScalar(value);
  if (parsed && typeof parsed === "object") {
    const o = parsed as Record<string, unknown>;
    return {
      season: typeof o.season === "number" ? o.season : null,
      year: typeof o.year === "number" ? o.year : null,
    };
  }
  return null;
}

function asRelated(value: unknown): RelatedEntry[] {
  const parsed = parseObjectScalar(value);
  if (!Array.isArray(parsed)) return [];
  return (parsed as Record<string, unknown>[])
    .filter((r) => r && typeof r.showId === "string")
    .map((r) => ({
      relation: typeof r.relation === "string" ? r.relation : "other",
      showId: r.showId as string,
    }));
}

function asCharacters(value: unknown): CharacterInfo[] {
  const parsed = parseObjectScalar(value);
  if (!Array.isArray(parsed)) return [];
  return (parsed as Record<string, any>[])
    .filter((c) => c && c.name?.full)
    .map((c) => ({
      name: String(c.name.full),
      native: typeof c.name.native === "string" ? c.name.native : null,
      role: typeof c.role === "string" ? c.role : "",
      image: c.image?.large ?? c.image?.medium ?? null,
      vaIds: Array.isArray(c.voiceActors)
        ? c.voiceActors.map((v: any) => Number(v.aniListId)).filter((n: number) => n > 0)
        : [],
    }))
    .slice(0, 18);
}

function asThemes(value: unknown): ThemeSong[] {
  const parsed = parseObjectScalar(value);
  if (!Array.isArray(parsed)) return [];
  return (parsed as Record<string, any>[])
    .filter((m) => m && m.title)
    .map((m) => ({
      type: String(m.type ?? "Song"),
      title: String(m.title),
      audioUrl: resolveAsset(m.url as string | null),
      cover: resolveAsset(m.cover as string | null),
    }))
    .slice(0, 12);
}

const ANILIST_SEASON_INDEX: Record<string, number> = {
  WINTER: 1,
  SPRING: 2,
  SUMMER: 3,
  FALL: 4,
};

function buildShowDetailFromDossier(
  id: string,
  dossier: AniListDossier,
  catalogDetail: ShowDetail | null,
  canonicalCatalogId?: string | null
): ShowDetail {
  const primaryTitle = dossier.title;
  const secondaryRomaji =
    dossier.romajiTitle && dossier.romajiTitle !== primaryTitle
      ? dossier.romajiTitle
      : catalogDetail?.englishName && catalogDetail.englishName !== primaryTitle
        ? catalogDetail.englishName
        : null;

  const hasCatalogEps =
    (catalogDetail?.episodes.sub.length ?? 0) > 0 || (catalogDetail?.episodes.dub.length ?? 0) > 0;
  const fallbackEpCount = Math.min(
    2000,
    Math.max(
      0,
      dossier.episodes ??
        (dossier.nextAiringEpisode?.episode ? dossier.nextAiringEpisode.episode - 1 : 0)
    )
  );
  const fallbackEps =
    !hasCatalogEps && fallbackEpCount > 0
      ? Array.from({ length: fallbackEpCount }, (_, i) => String(i + 1))
      : !hasCatalogEps
        ? ["1"]
        : [];
  const episodes: EpisodeDetails = hasCatalogEps
    ? catalogDetail!.episodes
    : { sub: fallbackEps, dub: fallbackEps, raw: [] };

  return {
    _id: id,
    canonicalCatalogId: canonicalCatalogId ?? catalogDetail?._id ?? null,
    name: primaryTitle,
    englishName: secondaryRomaji,
    nativeName: dossier.nativeTitle ?? catalogDetail?.nativeName ?? null,
    malId: dossier.malId ?? catalogDetail?.malId ?? null,
    aniListId: dossier.aniListId,
    episodeCount: dossier.episodes ?? catalogDetail?.episodeCount ?? null,
    thumbnail: dossier.cover ?? catalogDetail?.thumbnail ?? null,
    banner: dossier.banner ?? catalogDetail?.banner ?? null,
    score: dossier.score ?? catalogDetail?.score ?? null,
    type: dossier.format ?? catalogDetail?.type ?? "TV",
    rating: catalogDetail?.rating ?? null,
    status: dossier.status,
    nextAiringEpisode:
      dossier.nextAiringEpisode?.airingAt ?? catalogDetail?.nextAiringEpisode ?? null,
    nextAiringEpisodeNumber:
      dossier.nextAiringEpisode?.episode ?? catalogDetail?.nextAiringEpisodeNumber ?? null,
    description: dossier.description ?? catalogDetail?.description ?? null,
    genres: dossier.genres.length ? dossier.genres : catalogDetail?.genres ?? [],
    studios: dossier.studios.length ? dossier.studios : catalogDetail?.studios ?? [],
    season:
      dossier.season || dossier.seasonYear
        ? {
            season: dossier.season ? ANILIST_SEASON_INDEX[dossier.season] ?? null : null,
            year: dossier.seasonYear,
          }
        : catalogDetail?.season ?? null,
    episodes,
    related: dossier.relations.map((r) => ({
      relation: r.relationType.toLowerCase().replace(/_/g, " "),
      showId: `al-${r.aniListId}`,
    })),
    characters: dossier.characters.length
      ? dossier.characters.map((c) => ({
          name: c.name,
          native: c.native,
          role: c.role,
          image: c.image,
          vaIds: c.va ? [c.va.aniListId] : [],
          va: c.va,
        }))
      : catalogDetail?.characters ?? [],
    themes: catalogDetail?.themes ?? [],
    trailerId: dossier.trailerId ?? catalogDetail?.trailerId ?? null,
  };
}

function findCachedShowHint(
  id: string
): { aniListId?: number | null; malId?: number | null; title?: string | null } | null {
  const inspect = (value: unknown): { aniListId?: number | null; malId?: number | null; title?: string | null } | null => {
    if (!value || typeof value !== "object") return null;
    const obj = value as Record<string, unknown>;
    if (obj._id === id) {
      return {
        aniListId: typeof obj.aniListId === "number" ? obj.aniListId : null,
        malId: typeof obj.malId === "number" ? obj.malId : null,
        title: typeof obj.name === "string" ? obj.name : null,
      };
    }
    if (Array.isArray(obj.shows)) {
      for (const item of obj.shows) {
        const hit = inspect(item);
        if (hit) return hit;
      }
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        const hit = inspect(item);
        if (hit) return hit;
      }
    }
    return null;
  };

  for (const [, entry] of memCache.entries()) {
    const hit = inspect(entry.value);
    if (hit) return hit;
  }
  const store = readStore();
  for (const entry of Object.values(store)) {
    const hit = inspect(entry?.v);
    if (hit) return hit;
  }
  return null;
}

async function getShowFromAniListKey(
  id: string,
  opts: { skipCatalogHydration?: boolean; canonicalCatalogId?: string | null } = {}
): Promise<ShowDetail> {
  const aniListId = Number(id.slice(3));
  if (!Number.isSafeInteger(aniListId) || aniListId <= 0) {
    throw new Error("Invalid AniList id");
  }

  /* Opportunistically attach AllAnime catalog details with a tight 1.5s cap so
     slow or challenged catalog responses never stall AniList playback. */
  const withCap = <T,>(promise: Promise<T>, ms: number): Promise<T | null> =>
    Promise.race([
      promise.catch(() => null),
      new Promise<null>((resolve) => globalThis.setTimeout(() => resolve(null), ms)),
    ]);

  const knownCatalog = opts.skipCatalogHydration ? null : getKnownCatalogId(aniListId);

  if (knownCatalog && !knownCatalog.startsWith("al-")) {
    const [dossier, catalogDetail] = await Promise.all([
      getAniListDossier({ aniListId }),
      withCap(getShow(knownCatalog), 1_500),
    ]);
    if (!dossier) throw new Error("Anime not found");
    return buildShowDetailFromDossier(id, dossier, catalogDetail);
  }

  const dossier = await getAniListDossier({ aniListId });
  if (!dossier) throw new Error("Anime not found");

  if (opts.skipCatalogHydration) {
    return buildShowDetailFromDossier(
      opts.canonicalCatalogId ?? id,
      dossier,
      null,
      opts.canonicalCatalogId ?? null
    );
  }

  /* No cached catalog ID yet: resolve the canonical catalog ID with a tight 1s
     cap so list/tracking unification works on first visit, and warm the full
     catalog detail in the background instead of blocking on a second serial RTT. */
  const catalogId = await withCap(
    resolveShowByAniListId(aniListId, dossier.title, dossier.romajiTitle ?? undefined),
    1_000
  );
  const canonicalId = catalogId && !catalogId.startsWith("al-") ? catalogId : null;
  if (canonicalId) {
    void getShow(canonicalId).catch(() => null);
  }

  return buildShowDetailFromDossier(id, dossier, null, canonicalId);
}

async function fallbackShowFromAniList(id: string): Promise<ShowDetail | null> {
  const knownAniListId = getKnownAniListId(id);
  if (knownAniListId) {
    return getShowFromAniListKey(`al-${knownAniListId}`, {
      skipCatalogHydration: true,
      canonicalCatalogId: id,
    }).catch(() => null);
  }

  const hint = findCachedShowHint(id);
  if (hint && (hint.aniListId || hint.malId || hint.title)) {
    const dossier = await getAniListDossier({
      aniListId: hint.aniListId,
      malId: hint.malId,
      search: hint.title,
    }).catch(() => null);
    if (dossier) {
      return buildShowDetailFromDossier(id, dossier, null, id);
    }
  }

  return null;
}

const ANILIST_RACE_GRACE_MS = 3_500;

function persistShowIdentity(show: ShowDetail): void {
  const catalogId = show.canonicalCatalogId ?? (show._id.startsWith("al-") ? null : show._id);
  if (show.aniListId && catalogId) {
    saveIdMapping(show.aniListId, catalogId);
    reconcileListAlias(`al-${show.aniListId}`, catalogId);
  }
}

async function fetchShowFromNetwork(id: string, signal?: AbortSignal): Promise<ShowDetail> {
  if (id.startsWith("al-")) {
    return getShowFromAniListKey(id);
  }

  const knownAniListId = getKnownAniListId(id);
  const hint = knownAniListId ? null : findCachedShowHint(id);
  const canRaceAniList = Boolean(knownAniListId || hint?.aniListId || hint?.malId);

  const primaryPromise = (async (): Promise<ShowDetail> => {
    const d = await gql<{ show: Record<string, unknown> | null }>(DETAIL_QUERY, { id }, signal);
    if (!d.show) throw new Error("Show not found");
    const s = d.show as Record<string, any>;
    const trailerRaw =
      Array.isArray(s.prevideos) && s.prevideos.length ? String(s.prevideos[0]) : null;
    const rawEpisodes = asEpisodeDetails(s.availableEpisodesDetail);
    const base = normalizeSummary(s);
    const episodes = synthesizeReleasedSingleEpisodes({
      format: base.type,
      status: base.status,
      episodes: rawEpisodes,
      episodeCount: base.episodeCount,
    });
    let malId = base.malId;
    let aniListId = base.aniListId;

    // Bi-directional AniList <-> MAL ID backfill when one ID is missing
    if ((aniListId && !malId) || (malId && !aniListId)) {
      try {
        const backfill = await getAniListDossier({
          aniListId: aniListId ?? undefined,
          malId: malId ?? undefined,
          search: base.name,
        });
        if (backfill) {
          if (!malId && backfill.malId) malId = backfill.malId;
          if (!aniListId && backfill.aniListId) aniListId = backfill.aniListId;
        }
      } catch {
        /* best-effort backfill */
      }
    }

    return {
      ...base,
      malId,
      aniListId,
      englishName: (s.englishName as string) ?? null,
      nativeName: (s.nativeName as string) ?? null,
      description: stripHtml(s.description as string) || null,
      banner: (s.banner as string) ?? null,
      genres: Array.isArray(s.genres) ? (s.genres as string[]) : [],
      studios: Array.isArray(s.studios) ? (s.studios as string[]) : [],
      season: asSeason(s.season),
      episodes,
      related: asRelated(s.relatedShows),
      characters: asCharacters(s.characters),
      themes: asThemes(s.musics),
      trailerId: trailerRaw,
    };
  })();

  if (!canRaceAniList) {
    try {
      return await primaryPromise;
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw err;
      const fallback = await fallbackShowFromAniList(id);
      if (fallback) return fallback;
      throw err;
    }
  }

  // When a known aniListId or malId exists, race AllAnime GraphQL against a
  // bounded 3.5s soft deadline so slow/down AllAnime responses transparently
  // fall back to getAniListDossier() without stalling WatchAnime.
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  try {
    const raced = await Promise.race<ShowDetail | "timeout">([
      primaryPromise,
      new Promise<"timeout">((resolve) => {
        graceTimer = globalThis.setTimeout(() => resolve("timeout"), ANILIST_RACE_GRACE_MS);
      }),
    ]);
    if (graceTimer !== null) globalThis.clearTimeout(graceTimer);
    if (raced !== "timeout") {
      return raced;
    }
    const fallback = await fallbackShowFromAniList(id);
    if (fallback) return fallback;
    return await primaryPromise;
  } catch (err) {
    if (graceTimer !== null) globalThis.clearTimeout(graceTimer);
    if (isAbortError(err) || signal?.aborted) throw err;
    const fallback = await fallbackShowFromAniList(id);
    if (fallback) return fallback;
    throw err;
  }
}

export async function getShow(id: string, options: GetShowOptions = {}): Promise<ShowDetail> {
  if (options.signal?.aborted) throw createAbortError();
  const key = `show:${id}`;
  const now = Date.now();

  // 1. Fresh memory hit
  const freshMem = memCache.get(key, now) as ShowDetail | undefined;
  if (freshMem !== undefined) {
    persistShowIdentity(freshMem);
    return freshMem;
  }

  // 2. Stale-while-revalidate: return stale memory or persisted localStorage hit
  //    immediately while refreshing in the background.
  const staleHit =
    (memCache.get(key, now, true) as ShowDetail | undefined) ??
    readPersistedCacheEntry<ShowDetail>(key);

  if (staleHit !== undefined) {
    persistShowIdentity(staleHit);
    if (!cacheInflight.has(key)) {
      const bg = fetchShowFromNetwork(id, options.signal)
        .then((fresh) => {
          writeCacheValue(key, fresh);
          persistShowIdentity(fresh);
          if (!options.signal?.aborted) {
            options.onRevalidate?.(fresh);
          }
          return fresh;
        })
        .catch(() => staleHit)
        .finally(() => {
          cacheInflight.delete(key);
        });
      cacheInflight.set(key, bg);
    }
    return staleHit;
  }

  // 3. Cold load with caching & AniList fallback
  const show = await cached(key, () => fetchShowFromNetwork(id, options.signal), options.signal);
  persistShowIdentity(show);
  indexShow({ ...show, year: show.season?.year ?? show.year ?? null });
  return show;
}

const BATCH_QUERY = `
  query($ids: [String!]!) {
    showsWithIds(ids: $ids, search: { denyEcchi: true }) {
      ${SHOW_FIELDS}
      englishName genres
    }
  }
`;

function normalizeLibrarySummary(raw: Record<string, any>): LibraryShowSummary {
  const base = normalizeSummary(raw);
  return {
    ...base,
    englishName: typeof raw.englishName === "string" && raw.englishName ? raw.englishName : null,
    genres: Array.isArray(raw.genres)
      ? raw.genres.filter((g: unknown): g is string => typeof g === "string")
      : [],
    canonicalCatalogId: base._id.startsWith("al-") ? null : base._id,
  };
}

function toLibraryShowSummary(detail: ShowDetail, id = detail._id): LibraryShowSummary {
  return {
    _id: id,
    name: detail.name,
    englishName: detail.englishName ?? null,
    malId: detail.malId ?? null,
    aniListId: detail.aniListId ?? null,
    episodeCount: detail.episodeCount ?? null,
    thumbnail: detail.thumbnail ?? null,
    score: detail.score ?? null,
    type: detail.type ?? null,
    rating: detail.rating ?? null,
    status: detail.status ?? null,
    nextAiringEpisode: detail.nextAiringEpisode ?? null,
    nextAiringEpisodeNumber: detail.nextAiringEpisodeNumber ?? null,
    genres: Array.isArray(detail.genres) ? detail.genres.slice() : [],
    canonicalCatalogId:
      detail.canonicalCatalogId ?? (detail._id.startsWith("al-") ? null : detail._id),
  };
}

function buildLibrarySummaryFromAniList(
  id: string,
  item: AniListBatchSummary
): LibraryShowSummary {
  const primaryTitle = item.title;
  const secondaryRomaji =
    item.romajiTitle && item.romajiTitle !== primaryTitle ? item.romajiTitle : null;
  return {
    _id: id,
    name: primaryTitle,
    englishName: secondaryRomaji,
    malId: item.malId,
    aniListId: item.aniListId,
    episodeCount: item.episodes,
    thumbnail: item.cover,
    score: item.score,
    type: item.format ?? "TV",
    rating: null,
    status: item.status,
    nextAiringEpisode: item.nextAiringEpisode?.airingAt ?? null,
    nextAiringEpisodeNumber: item.nextAiringEpisode?.episode ?? null,
    genres: item.genres.slice(),
    canonicalCatalogId: getKnownCatalogId(item.aniListId),
  };
}

/**
 * Hydrate lightweight library summaries in chunked batches (`showsWithIds` for
 * catalog IDs and AniList `Page { media(id_in: $ids) }` for `al-*` IDs).
 * Warm cache hits are returned immediately; only omitted or failed IDs fall
 * back to single-item `getShow` lookups.
 */
export async function getShowSummaries(
  ids: string[],
  options: GetShowSummariesOptions = {}
): Promise<Map<string, LibraryShowSummary>> {
  const result = new Map<string, LibraryShowSummary>();
  if (ids.length === 0) return result;

  const isCancelled = options.cancelled ?? (() => false);
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    uniqueIds.push(id);
  }
  if (uniqueIds.length === 0 || isCancelled()) return result;

  const now = Date.now();
  const warmHits = new Map<string, LibraryShowSummary>();
  const catalogIds: string[] = [];
  const aniListIds: string[] = [];

  for (const id of uniqueIds) {
    const cachedSummary = summaryCache.get(id, now);
    if (cachedSummary) {
      warmHits.set(id, cachedSummary);
      result.set(id, cachedSummary);
      continue;
    }
    const cachedDetail = memCache.get(`show:${id}`, now) as ShowDetail | undefined;
    if (cachedDetail) {
      const projected = toLibraryShowSummary(cachedDetail, id);
      summaryCache.set(id, projected, now);
      warmHits.set(id, projected);
      result.set(id, projected);
      continue;
    }
    if (id.startsWith("al-")) aniListIds.push(id);
    else catalogIds.push(id);
  }

  if (warmHits.size > 0 && !isCancelled()) {
    options.onBatch?.(new Map(warmHits));
  }

  const fallbackIds: string[] = [];

  const hydrateCatalogChunks = async () => {
    for (let i = 0; i < catalogIds.length && !isCancelled(); i += CATALOG_SUMMARY_BATCH_SIZE) {
      const chunk = catalogIds.slice(i, i + CATALOG_SUMMARY_BATCH_SIZE);
      try {
        const data = await gql<{ showsWithIds: (Record<string, any> | null)[] | null }>(
          BATCH_QUERY,
          { ids: chunk }
        );
        if (isCancelled()) return;
        const ts = Date.now();
        const batch = new Map<string, LibraryShowSummary>();
        const rows = Array.isArray(data.showsWithIds) ? data.showsWithIds : [];
        for (const row of rows) {
          if (!row || !row._id) continue;
          const summary = normalizeLibrarySummary(row);
          if (summary.aniListId && summary.canonicalCatalogId) {
            saveIdMapping(summary.aniListId, summary.canonicalCatalogId);
          }
          summaryCache.set(summary._id, summary, ts);
          indexShow(summary, ts);
          result.set(summary._id, summary);
          batch.set(summary._id, summary);
        }
        useConnectivity.getState().setOffline(false, false);
        if (batch.size > 0 && !isCancelled()) {
          options.onBatch?.(batch);
        }
        for (const id of chunk) {
          if (!batch.has(id)) fallbackIds.push(id);
        }
      } catch {
        for (const id of chunk) fallbackIds.push(id);
      }
    }
  };

  const hydrateAniListChunks = async () => {
    for (let i = 0; i < aniListIds.length && !isCancelled(); i += ANILIST_SUMMARY_BATCH_SIZE) {
      const chunk = aniListIds.slice(i, i + ANILIST_SUMMARY_BATCH_SIZE);
      const validPairs: { key: string; numericId: number }[] = [];
      for (const key of chunk) {
        const numericId = Number(key.slice(3));
        if (Number.isSafeInteger(numericId) && numericId > 0) {
          validPairs.push({ key, numericId });
        } else {
          fallbackIds.push(key);
        }
      }
      if (validPairs.length === 0) continue;

      try {
        const mediaById = await getAniListSummaries(validPairs.map((p) => p.numericId));
        if (isCancelled()) return;
        const ts = Date.now();
        const batch = new Map<string, LibraryShowSummary>();
        for (const { key, numericId } of validPairs) {
          const item = mediaById.get(numericId);
          if (!item) {
            fallbackIds.push(key);
            continue;
          }
          const summary = buildLibrarySummaryFromAniList(key, item);
          summaryCache.set(key, summary, ts);
          result.set(key, summary);
          batch.set(key, summary);
        }
        if (batch.size > 0 && !isCancelled()) {
          options.onBatch?.(batch);
        }
      } catch {
        for (const { key } of validPairs) fallbackIds.push(key);
      }
    }
  };

  await Promise.all([hydrateCatalogChunks(), hydrateAniListChunks()]);

  if (fallbackIds.length > 0 && !isCancelled()) {
    await mapInBatches(
      fallbackIds,
      async (id) => {
        if (isCancelled()) return null;
        try {
          const detail = await getShow(id);
          if (isCancelled()) return null;
          const summary = toLibraryShowSummary(detail, id);
          summaryCache.set(id, summary, Date.now());
          result.set(id, summary);
          options.onBatch?.(new Map([[id, summary]]));
          return summary;
        } catch {
          return null;
        }
      },
      isCancelled
    );
  }

  return result;
}

export function getRelatedShows(id: string): Promise<RelatedShow[]> {
  if (id.startsWith("al-")) {
    const aniListId = Number(id.slice(3));
    return cached(`related:${id}`, () =>
      getAniListDossier({ aniListId }).then((dossier) =>
        (dossier?.relations ?? []).map((r) => ({
          relation: r.relationType.toLowerCase().replace(/_/g, " "),
          show: {
            _id: `al-${r.aniListId}`,
            name: r.title,
            malId: r.malId,
            aniListId: r.aniListId,
            episodeCount: r.episodes,
            thumbnail: r.cover,
            score: r.score,
            type: r.format,
            rating: null,
            status: r.status,
            nextAiringEpisode: r.nextAiringEpisode?.airingAt ?? null,
            nextAiringEpisodeNumber: r.nextAiringEpisode?.episode ?? null,
          },
        }))
      )
    );
  }
  return cached(`related:${id}`, () =>
    getShow(id).then((detail) => {
      if (detail.related.length === 0) return [];
      const relationById = new Map<string, string>();
      detail.related.forEach((r) => {
        if (!relationById.has(r.showId)) relationById.set(r.showId, r.relation);
      });
      return gql<{ showsWithIds: (Record<string, any> | null)[] }>(BATCH_QUERY, {
        ids: [...relationById.keys()],
      }).then((d) =>
        (d.showsWithIds ?? [])
          .filter((s): s is Record<string, any> => !!s && !!s._id)
          .map((s) => ({ relation: relationById.get(String(s._id)) ?? "other", show: normalizeSummary(s) }))
      );
    })
  );
}

// ── Per-episode rich info (title / thumbnail / synopsis) ─────
const EPISODE_INFO_QUERY = `
  query($showId: String!, $from: Int!, $to: Int!) {
    episodeInfos(showId: $showId, episodeNumStart: $from, episodeNumEnd: $to) {
      episodeIdNum notes description thumbnails
    }
  }
`;

export function getEpisodeInfos(
  showId: string,
  from: number,
  to: number
): Promise<EpisodeInfo[]> {
  const key = `epinfo:${showId}:${from}:${to}`;
  return cached(key, () =>
    gql<{ episodeInfos: Record<string, any>[] | null }>(EPISODE_INFO_QUERY, {
      showId,
      from,
      to,
    }).then((d) => {
      const list = Array.isArray(d.episodeInfos) ? d.episodeInfos : [];
      return list
        .filter((e) => e && e.episodeIdNum != null)
        .map((e) => ({
          num: Number(e.episodeIdNum),
          title: typeof e.notes === "string" && e.notes ? e.notes : `Episode ${Number(e.episodeIdNum)}`,
          description: stripHtml(typeof e.description === "string" ? e.description : ""),
          thumbnail: resolveAsset(Array.isArray(e.thumbnails) ? (e.thumbnails[0] as string) : null),
        }));
    })
  );
}

// ── Voice actors (stuffs) ────────────────────────────────────
const STUFFS_QUERY = `
  query($ids: [Int!]!) {
    stuffs(staffAniListIds: $ids) {
      aniListId name image
    }
  }
`;

export function getVoiceActors(ids: number[]): Promise<VoiceActor[]> {
  if (ids.length === 0) return Promise.resolve([]);
  const key = `va:${ids.join(",")}`;
  return cached(key, () =>
    gql<{ stuffs: Record<string, any>[] | null }>(STUFFS_QUERY, { ids }).then((d) => {
      const list = Array.isArray(d.stuffs) ? d.stuffs : [];
      return list
        .filter((s) => s && s.aniListId != null)
        .map((s) => ({
          aniListId: Number(s.aniListId),
          name: s.name?.full ?? "Unknown",
          native: typeof s.name?.native === "string" ? s.name.native : null,
          language: "",
          image: s.image?.large ?? s.image?.medium ?? null,
        }));
    })
  );
}

// ── AniList → this catalog's ids ─────────────────────────────
// Trending is read from AniList, whose ids are not what the
// detail and watch routes take. Resolve by searching the title
// and trusting the row whose aniListId matches. If the catalog
// row carries no AniList id at all, an exact title match is the
// only honest fallback — anything else is rejected rather than
// guessed, because opening the wrong show is worse than a
// search page.
const anilistIdCache = new Map<number, Promise<string | null>>();

export function resolveShowByAniListId(
  aniListId: number,
  title: string,
  altTitle?: string
): Promise<string | null> {
  const hit = anilistIdCache.get(aniListId);
  if (hit) return hit;

  const attempt = async (q: string): Promise<string | null> => {
    if (!q.trim()) return null;
    const page = await searchShows({ query: q, limit: 12 });
    return findCatalogMatch(page.shows, { title: q, aniListId })?._id ?? null;
  };

  const promise = attempt(title)
    .catch(() => null)
    .then((found) =>
      found ? found : altTitle && altTitle !== title ? attempt(altTitle).catch(() => null) : null
    )
    .then((found) => {
      // Do not remember a miss: a rate-limited search should be
      // allowed to succeed on the next click.
      if (!found) anilistIdCache.delete(aniListId);
      return found;
    });

  setBoundedMapEntry(anilistIdCache, aniListId, promise, MAX_ANILIST_ID_CACHE);
  return promise;
}

export function getRecommendations(genre: string, excludeId: string): Promise<ShowSummary[]> {
  return searchShows({ genres: genre, types: "TV", sortBy: "Popular", limit: 14 }).then(
    (page) => page.shows.filter((s) => s._id !== excludeId).slice(0, 12)
  );
}

// ── Estimated airing schedule (catalog fallback) ─────────────
// Built from currently-airing shows' nextAiringEpisode timestamps.
let airingScheduleMemo: { at: number; items: AiringEntry[] } | null = null;

export function getAiringSchedule(): Promise<AiringEntry[]> {
  const nowSec = Date.now() / 1000;
  if (airingScheduleMemo && Date.now() - airingScheduleMemo.at < 5 * 60 * 1000) {
    return Promise.resolve(airingScheduleMemo.items);
  }
  return searchShows({ sortBy: "Latest_Update", types: "TV", limit: 48 }).then((page) => {
    const startOfTodaySec = new Date().setHours(0, 0, 0, 0) / 1000;
    const items = page.shows
      .filter((s) => s.nextAiringEpisode && s.nextAiringEpisode >= Math.min(startOfTodaySec, nowSec))
      .map((s) => ({
        show: s,
        episode: s.nextAiringEpisodeNumber ?? (s.episodeCount ? s.episodeCount + 1 : 1),
        airingAt: s.nextAiringEpisode as number,
      }))
      .sort((a, b) => a.airingAt - b.airingAt)
      .slice(0, 48);
    airingScheduleMemo = { at: Date.now(), items };
    return items;
  });
}

export const relationLabel = (relation: string): string =>
  relation
    .split(/[\s-]+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");

export const GENRES = [
  "Action", "Adventure", "Comedy", "Drama", "Fantasy", "Romance",
  "Sci-Fi", "Slice of Life", "Sports", "Thriller", "Horror", "Mystery",
  "Supernatural", "Ecchi", "Isekai", "School", "Shounen", "Seinen",
  "Shoujo", "Josei", "Music", "Psychological", "Mecha", "Magic",
  "Military", "Historical", "Martial Arts", "Parody", "Samurai", "Super Power",
] as const;

export const TYPES = ["TV", "Movie", "OVA", "ONA", "Special"] as const;

export const STUDIOS = [
  "MAPPA", "ufotable", "Wit Studio", "Studio Ghibli", "Madhouse", "A-1 Pictures",
  "Toei Animation", "Bones", "Kyoto Animation", "Sunrise", "Trigger", "Shaft",
  "Production I.G", "Pierrot", "White Fox", "CloverWorks", "David Production", "TMS Entertainment",
] as const;

export const SORTS: { value: string; label: string }[] = [
  { value: "Trending", label: "Trending" },
  { value: "Popular", label: "Most Popular" },
  { value: "Recent", label: "Recently Released" },
  { value: "Latest_Update", label: "Recently Updated" },
  { value: "Top", label: "Top Rated" },
  { value: "Release_Year", label: "Newest First" },
  { value: "Name_ASC", label: "Title A-Z" },
  { value: "Name_DESC", label: "Title Z-A" },
];
