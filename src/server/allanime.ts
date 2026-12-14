// ─────────────────────────────────────────────────────────────
//  Otaku "anime server" — catalog & metadata layer
//  Primary source: AllAnime public GraphQL API (CORS-friendly).
//  Hydrates: relations, characters, voice actors, OP/ED theme
//  songs, trailers, per-episode info (title/thumb/synopsis),
//  sub/dub episode lists, airing timestamps, filters, sorting.
// ─────────────────────────────────────────────────────────────

import { findCatalogMatch } from "@/lib/animeIdentity";
import { reconcileListAlias } from "@/lib/userlist";
import { saveIdMapping, getKnownCatalogId } from "@/lib/catalogIds";
import useConnectivity from "@/lib/connectivity";
import { getAniListDossier } from "./anilist";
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

// In-flight dedup: identical concurrent requests share one network call
const inflight = new Map<string, Promise<unknown>>();

async function gql<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
  const key = query + JSON.stringify(variables ?? {});
  const existing = inflight.get(key) as Promise<T> | undefined;
  if (existing) return existing;

  const attempt = async (): Promise<T> => {
    let lastError: unknown = new Error("Request failed");
    for (let i = 0; i < 3; i++) {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 12000);
      try {
        const res = await fetch(ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query, variables }),
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as { data?: T; errors?: { message: string }[] };
        if (json.errors?.length) throw new Error(json.errors[0].message);
        if (!json.data) throw new Error("Empty response");
        window.clearTimeout(timer);
        return json.data;
      } catch (e) {
        window.clearTimeout(timer);
        lastError = e;
        if (i < 2) await new Promise((r) => setTimeout(r, 350 * (i + 1)));
      }
    }
    throw lastError;
  };

  const promise = attempt().finally(() => inflight.delete(key));
  inflight.set(key, promise);
  return promise;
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

function readStore(): Record<string, StoreEntry> {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, StoreEntry>) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeStore(store: Record<string, StoreEntry>): void {
  const keys = Object.keys(store).sort((a, b) => store[a].t - store[b].t);
  while (keys.length > MAX_ENTRIES) delete store[keys.shift()!];
  while (keys.length) {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(store));
      return;
    } catch {
      // Retry with less data. Never delete the last good persisted snapshot.
      for (const key of keys.splice(0, Math.ceil(keys.length / 2))) delete store[key];
    }
  }
}

const memCache = new Map<string, StoreEntry>();
const CACHE_TTL = 5 * 60_000;

function cached<T>(key: string, loader: () => Promise<T>): Promise<T> {
  const mem = memCache.get(key);
  if (mem && Date.now() - mem.t < CACHE_TTL) return Promise.resolve(mem.v as T);

  return loader()
    .then((value) => {
      if (!memCache.has(key) && memCache.size >= MAX_ENTRIES) memCache.delete(memCache.keys().next().value!);
      memCache.set(key, { t: Date.now(), v: value });
      const store = readStore();
      store[key] = { t: Date.now(), v: value };
      writeStore(store);
      useConnectivity.getState().setOffline(false, false);
      return value;
    })
    .catch((err) => {
      const hit = mem ?? readStore()[key];
      if (hit && hit.v !== undefined) {
        useConnectivity.getState().setOffline(true, true);
        return hit.v as T;
      }
      useConnectivity.getState().setOffline(true, false);
      throw err;
    });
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
  return {
    _id: String(raw._id ?? ""),
    name: String(raw.name ?? ""),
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

export function searchShows(params: SearchParams): Promise<ShowsPage> {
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
    gql<{ shows: { pageInfo: { total: number }; edges: Record<string, any>[] } }>(SEARCH_QUERY, {
      s: search,
      page: params.page ?? 1,
      limit: params.limit ?? 24,
    }).then((d) => ({
      total: d.shows.pageInfo?.total ?? 0,
      shows: (d.shows.edges ?? []).filter((e) => e?._id).map(normalizeSummary),
    }));
  return params.sortBy === "Random" ? load() : cached(key, load);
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

async function getShowFromAniListKey(id: string): Promise<ShowDetail> {
  const aniListId = Number(id.slice(3));
  if (!Number.isSafeInteger(aniListId) || aniListId <= 0) {
    throw new Error("Invalid AniList id");
  }
  const dossier = await getAniListDossier({ aniListId });
  if (!dossier) throw new Error("Anime not found");

  /* Opportunistically attach AllAnime catalog details with a tight 1.5s cap so
     slow or challenged catalog responses never stall AniList playback. */
  const withCap = <T,>(promise: Promise<T>, ms: number): Promise<T | null> =>
    Promise.race([
      promise.catch(() => null),
      new Promise<null>((resolve) => window.setTimeout(() => resolve(null), ms)),
    ]);

  const knownCatalog = getKnownCatalogId(aniListId);
  const catalogId =
    knownCatalog ??
    (await withCap(
      resolveShowByAniListId(aniListId, dossier.title, dossier.romajiTitle ?? undefined),
      1_500
    ));

  let catalogDetail: ShowDetail | null = null;
  if (catalogId && !catalogId.startsWith("al-")) {
    catalogDetail = await withCap(getShow(catalogId), 1_500);
  }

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
    canonicalCatalogId: catalogDetail?._id ?? null,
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

export async function getShow(id: string): Promise<ShowDetail> {
  const show = await loadShowDetail(id);
  const catalogId = show.canonicalCatalogId ?? (show._id.startsWith("al-") ? null : show._id);
  if (show.aniListId && catalogId) {
    saveIdMapping(show.aniListId, catalogId);
    reconcileListAlias(`al-${show.aniListId}`, catalogId);
  }
  return show;
}

function loadShowDetail(id: string): Promise<ShowDetail> {
  if (id.startsWith("al-")) {
    return cached(`show:${id}`, () => getShowFromAniListKey(id));
  }
  return cached(`show:${id}`, () =>
    gql<{ show: Record<string, unknown> | null }>(DETAIL_QUERY, { id }).then((d) => {
      if (!d.show) throw new Error("Show not found");
      const s = d.show as Record<string, any>;
      const trailerRaw =
        Array.isArray(s.prevideos) && s.prevideos.length ? String(s.prevideos[0]) : null;
      const base = normalizeSummary(s);
      return {
        ...base,
        englishName: (s.englishName as string) ?? null,
        nativeName: (s.nativeName as string) ?? null,
        description: stripHtml(s.description as string) || null,
        banner: (s.banner as string) ?? null,
        genres: Array.isArray(s.genres) ? (s.genres as string[]) : [],
        studios: Array.isArray(s.studios) ? (s.studios as string[]) : [],
        season: asSeason(s.season),
        episodes: asEpisodeDetails(s.availableEpisodesDetail),
        related: asRelated(s.relatedShows),
        characters: asCharacters(s.characters),
        themes: asThemes(s.musics),
        trailerId: trailerRaw,
      };
    })
  );
}

const BATCH_QUERY = `
  query($ids: [String!]!) {
    showsWithIds(ids: $ids, search: { denyEcchi: true }) {
      ${SHOW_FIELDS}
    }
  }
`;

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

  anilistIdCache.set(aniListId, promise);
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
