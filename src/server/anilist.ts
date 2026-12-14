// ─────────────────────────────────────────────────────────────
//  AniList GraphQL v2 — live trending, HD backdrop covers,
//  upcoming/unreleased anime dossiers, episode broadcast slots,
//  and franchise season graphs.
// ─────────────────────────────────────────────────────────────

import { stripHtml } from "@/utils/text";

const ENDPOINT = "https://graphql.anilist.co";
const TTL = 5 * 60 * 1000;
const DOSSIER_TTL = 10 * 60 * 1000;
const DOSSIER_STORAGE_KEY = "otaku-anilist-dossier-v1";
const SEASON_STORAGE_KEY = "otaku-anilist-seasons-v1";

export type AniListSeasonName = "WINTER" | "SPRING" | "SUMMER" | "FALL";

export interface TrendingShow {
  id: number;
  title: string;
  /** the other AniList spelling, used when searching the catalog */
  altTitle: string;
  cover: string | null;
  banner: string | null;
  score: number | null;
  format: string | null;
  year: number | null;
  /** AniList's own popularity counter — used only to break ties. */
  popularity: number;
  /** deterministic per-title tilt for the carousel, 0..359 */
  hue: number;
}

export interface AniListEpisodeSlot {
  episode: number;
  airingAt: number;
}

export interface AniListRelationItem {
  aniListId: number;
  malId: number | null;
  relationType: string;
  title: string;
  altTitle: string;
  cover: string | null;
  format: string | null;
  status: string;
  rawStatus: string | null;
  episodes: number | null;
  season: AniListSeasonName | null;
  seasonYear: number | null;
  startDate: { year: number | null; month: number | null; day: number | null } | null;
  score: number | null;
  nextAiringEpisode: AniListEpisodeSlot | null;
}

export interface AniListCharacterEntry {
  name: string;
  native: string | null;
  role: string;
  image: string | null;
  va: {
    aniListId: number;
    name: string;
    native: string | null;
    language: string;
    image: string | null;
  } | null;
}

export interface AniListRecommendationItem {
  aniListId: number;
  malId: number | null;
  title: string;
  altTitle: string;
  cover: string | null;
  format: string | null;
  status: string;
  episodes: number | null;
  score: number | null;
  seasonYear: number | null;
}

export interface AniListDossier {
  aniListId: number;
  malId: number | null;
  title: string;
  englishTitle: string | null;
  romajiTitle: string | null;
  nativeTitle: string | null;
  description: string | null;
  cover: string | null;
  banner: string | null;
  format: string | null;
  status: string;
  rawStatus: string | null;
  episodes: number | null;
  duration: number | null;
  source: string | null;
  season: AniListSeasonName | null;
  seasonYear: number | null;
  startDate: { year: number | null; month: number | null; day: number | null } | null;
  endDate: { year: number | null; month: number | null; day: number | null } | null;
  score: number | null;
  popularity: number;
  genres: string[];
  studios: string[];
  trailerId: string | null;
  nextAiringEpisode: AniListEpisodeSlot | null;
  airingSchedule: AniListEpisodeSlot[];
  characters: AniListCharacterEntry[];
  relations: AniListRelationItem[];
  recommendations: AniListRecommendationItem[];
}

export interface AniListSeasonEntry {
  aniListId: number;
  malId: number | null;
  title: string;
  altTitle: string;
  cover: string | null;
  format: string | null;
  status: string;
  rawStatus: string | null;
  episodes: number | null;
  score: number | null;
  popularity: number;
  season: AniListSeasonName | null;
  seasonYear: number | null;
  startDate: { year: number | null; month: number | null; day: number | null } | null;
  nextAiringEpisode: AniListEpisodeSlot | null;
}

interface AniListMedia {
  id: number;
  title?: { romaji?: string | null; english?: string | null; native?: string | null };
  coverImage?: { extraLarge?: string | null; large?: string | null; color?: string | null };
  bannerImage?: string | null;
  averageScore?: number | null;
  popularity?: number | null;
  format?: string | null;
  seasonYear?: number | null;
}

const QUERY = `
  query($page: Int, $perPage: Int) {
    Page(page: $page, perPage: $perPage) {
      media(sort: TRENDING_DESC, type: ANIME, isAdult: false) {
        id
        title { romaji english native }
        coverImage { extraLarge large color }
        bannerImage
        averageScore
        popularity
        format
        seasonYear
      }
    }
  }
`;

function hueOf(id: number): number {
  return (id * 47) % 360;
}

export function formatAniStatus(raw: string | null | undefined): string {
  switch (raw) {
    case "NOT_YET_RELEASED":
      return "Upcoming";
    case "RELEASING":
      return "Releasing";
    case "FINISHED":
      return "Finished";
    case "HIATUS":
      return "On Hiatus";
    case "CANCELLED":
      return "Cancelled";
    default:
      return raw ? String(raw) : "TBA";
  }
}

export function formatAniFormat(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const map: Record<string, string> = {
    TV: "TV",
    TV_SHORT: "TV Short",
    MOVIE: "Movie",
    SPECIAL: "Special",
    OVA: "OVA",
    ONA: "ONA",
    MUSIC: "Music",
  };
  return map[raw] ?? raw;
}

export function formatAniSource(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const map: Record<string, string> = {
    ORIGINAL: "Original",
    MANGA: "Manga",
    LIGHT_NOVEL: "Light Novel",
    VISUAL_NOVEL: "Visual Novel",
    VIDEO_GAME: "Video Game",
    NOVEL: "Web Novel",
    WEB_NOVEL: "Web Novel",
    ANIME: "Original",
    OTHER: "Other",
  };
  return map[raw] ?? raw.replace(/_/g, " ");
}

function normalize(raw: AniListMedia): TrendingShow | null {
  const cover = raw.coverImage?.extraLarge ?? raw.coverImage?.large ?? null;
  if (!cover) return null;
  const title =
    raw.title?.english ?? raw.title?.romaji ?? raw.title?.native ?? `Anime ${raw.id}`;
  return {
    id: raw.id,
    title,
    altTitle:
      raw.title?.romaji && raw.title.romaji !== title
        ? raw.title.romaji
        : raw.title?.native ?? title,
    cover,
    banner: raw.bannerImage ?? null,
    score: raw.averageScore ? raw.averageScore / 10 : null,
    format: raw.format ?? null,
    year: raw.seasonYear ?? null,
    popularity: raw.popularity ?? 0,
    hue: hueOf(raw.id),
  };
}

let memo: { at: number; shows: TrendingShow[] } | null = null;
let inflight: Promise<TrendingShow[]> | null = null;

/**
 * Trending anime from AniList, newest read first. Never throws:
 * the carousel simply keeps the caller's fallback on failure.
 */
export function getTrending(limit = 24): Promise<TrendingShow[]> {
  const now = Date.now();
  if (memo && now - memo.at < TTL) {
    return Promise.resolve(memo.shows.slice(0, limit));
  }
  if (inflight) return inflight.then((list) => list.slice(0, limit));

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 9000);

  inflight = fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      query: QUERY,
      variables: { page: 1, perPage: Math.min(50, Math.max(limit, 24)) },
    }),
    cache: "no-store",
    signal: controller.signal,
  })
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json() as Promise<{ data?: { Page?: { media?: AniListMedia[] } } }>;
    })
    .then((json) => {
      const media = json.data?.Page?.media ?? [];
      const seen = new Set<number>();
      const shows = media
        .map(normalize)
        .filter((s): s is TrendingShow => {
          if (!s || seen.has(s.id)) return false;
          seen.add(s.id);
          return true;
        });
      if (shows.length) memo = { at: Date.now(), shows };
      return shows;
    })
    .catch(() => memo?.shows ?? [])
    .finally(() => {
      window.clearTimeout(timer);
      inflight = null;
    });

  return inflight.then((list) => list.slice(0, limit));
}

// Portrait fallback for catalog entries whose "thumbnail" is actually a wide
// wallpaper. Only requested by portrait layouts that need it; keyed by exact
// catalog IDs, never a title search that could pick a different anime/season.
const coverCache = new Map<string, { at: number; cover: string | null }>();
const coverRequests = new Map<string, Promise<string | null>>();
const COVER_QUERY = `
  query MobileBackdropCover($id: Int, $idMal: Int) {
    Media(id: $id, idMal: $idMal, type: ANIME) {
      coverImage { extraLarge large }
    }
  }
`;

const positiveInt = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n <= 2147483647 ? n : null;
};

export function getBackdropCover(aniListId?: number | null, malId?: number | null): Promise<string | null> {
  const id = positiveInt(aniListId);
  const idMal = id ? null : positiveInt(malId);
  if (!id && !idMal) return Promise.resolve(null);
  const key = id ? `anilist:${id}` : `mal:${idMal}`;
  const cached = coverCache.get(key);
  if (cached && Date.now() - cached.at < (cached.cover ? 6 * 60 * 60 * 1000 : 60000)) {
    return Promise.resolve(cached.cover);
  }
  const pending = coverRequests.get(key);
  if (pending) return pending;

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 6000);
  const request = fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ query: COVER_QUERY, variables: id ? { id } : { idMal } }),
    signal: controller.signal,
  })
    .then((res) =>
      res.ok ? (res.json() as Promise<{ data?: { Media?: Pick<AniListMedia, "coverImage"> | null } }>) : null
    )
    .then((json) => json?.data?.Media?.coverImage?.extraLarge || json?.data?.Media?.coverImage?.large || null)
    .catch(() => null)
    .then((cover) => {
      if (coverCache.size >= 100) coverCache.delete(coverCache.keys().next().value!);
      coverCache.set(key, { at: Date.now(), cover });
      return cover;
    })
    .finally(() => {
      window.clearTimeout(timer);
      coverRequests.delete(key);
    });
  coverRequests.set(key, request);
  return request;
}

/* ── Full AniList Anime Dossier (upcoming episodes & seasons) ── */

const DOSSIER_QUERY = `
  query AnimeDossier($id: Int, $idMal: Int, $search: String) {
    Media(id: $id, idMal: $idMal, search: $search, type: ANIME, isAdult: false) {
      id
      idMal
      format
      status(version: 2)
      episodes
      duration
      source(version: 3)
      season
      seasonYear
      averageScore
      popularity
      genres
      description(asHtml: false)
      startDate { year month day }
      endDate { year month day }
      title { romaji english native }
      coverImage { extraLarge large }
      bannerImage
      trailer { id site }
      studios(isMain: true) { nodes { name } }
      nextAiringEpisode { episode airingAt }
      airingSchedule(notYetAired: false, page: 1, perPage: 25) {
        nodes { episode airingAt }
      }
      characters(sort: [ROLE, RELEVANCE], page: 1, perPage: 16) {
        edges {
          role
          node { name { full native } image { large medium } }
          voiceActors(language: JAPANESE, sort: [RELEVANCE, ID]) {
            id
            name { full native }
            image { large medium }
          }
        }
      }
      relations {
        edges {
          relationType(version: 2)
          node {
            id
            idMal
            type
            isAdult
            format
            status(version: 2)
            episodes
            season
            seasonYear
            averageScore
            startDate { year month day }
            nextAiringEpisode { episode airingAt }
            title { romaji english native }
            coverImage { extraLarge large }
          }
        }
      }
      recommendations(sort: [RATING_DESC], page: 1, perPage: 12) {
        nodes {
          mediaRecommendation {
            id
            idMal
            isAdult
            format
            status(version: 2)
            episodes
            averageScore
            seasonYear
            title { romaji english native }
            coverImage { extraLarge large }
          }
        }
      }
    }
  }
`;

function parseDateObj(raw: any): { year: number | null; month: number | null; day: number | null } | null {
  if (!raw || typeof raw !== "object") return null;
  const year = typeof raw.year === "number" ? raw.year : null;
  const month = typeof raw.month === "number" ? raw.month : null;
  const day = typeof raw.day === "number" ? raw.day : null;
  if (!year && !month && !day) return null;
  return { year, month, day };
}

function normalizeDossier(m: Record<string, any>): AniListDossier | null {
  const aniListId = positiveInt(m.id);
  if (!aniListId) return null;

  const englishTitle = typeof m.title?.english === "string" && m.title.english.trim() ? m.title.english.trim() : null;
  const romajiTitle = typeof m.title?.romaji === "string" && m.title.romaji.trim() ? m.title.romaji.trim() : null;
  const nativeTitle = typeof m.title?.native === "string" && m.title.native.trim() ? m.title.native.trim() : null;
  const title = englishTitle ?? romajiTitle ?? nativeTitle ?? `Anime #${aniListId}`;

  const rawTrailerId =
    m.trailer?.site && String(m.trailer.site).toLowerCase() === "youtube" && m.trailer?.id
      ? String(m.trailer.id).trim() || null
      : null;

  const nextEp =
    m.nextAiringEpisode &&
    typeof m.nextAiringEpisode.episode === "number" &&
    typeof m.nextAiringEpisode.airingAt === "number"
      ? {
          episode: Number(m.nextAiringEpisode.episode),
          airingAt: Number(m.nextAiringEpisode.airingAt),
        }
      : null;

  const rawSlots = Array.isArray(m.airingSchedule?.nodes) ? m.airingSchedule.nodes : [];
  const slotMap = new Map<number, AniListEpisodeSlot>();
  for (const s of rawSlots) {
    if (s && typeof s.episode === "number" && typeof s.airingAt === "number") {
      slotMap.set(Number(s.episode), {
        episode: Number(s.episode),
        airingAt: Number(s.airingAt),
      });
    }
  }
  if (nextEp && !slotMap.has(nextEp.episode)) {
    slotMap.set(nextEp.episode, nextEp);
  }
  const airingSchedule = [...slotMap.values()].sort((a, b) => a.episode - b.episode);

  const characters: AniListCharacterEntry[] = (Array.isArray(m.characters?.edges) ? m.characters.edges : [])
    .filter((edge: any) => edge?.node?.name?.full)
    .map((edge: any) => {
      const vaRaw = Array.isArray(edge.voiceActors) ? edge.voiceActors[0] : null;
      return {
        name: String(edge.node.name.full),
        native: typeof edge.node.name.native === "string" ? edge.node.name.native : null,
        role: typeof edge.role === "string" ? edge.role : "MAIN",
        image: edge.node.image?.large ?? edge.node.image?.medium ?? null,
        va:
          vaRaw && positiveInt(vaRaw.id) && vaRaw.name?.full
            ? {
                aniListId: Number(vaRaw.id),
                name: String(vaRaw.name.full),
                native: typeof vaRaw.name.native === "string" ? vaRaw.name.native : null,
                language: "Japanese",
                image: vaRaw.image?.large ?? vaRaw.image?.medium ?? null,
              }
            : null,
      };
    });

  const seenRel = new Set<number>();
  const relations: AniListRelationItem[] = (Array.isArray(m.relations?.edges) ? m.relations.edges : [])
    .filter((edge: any) => {
      const node = edge?.node;
      if (!node || node.isAdult || node.type !== "ANIME") return false;
      const nid = positiveInt(node.id);
      if (!nid || seenRel.has(nid)) return false;
      seenRel.add(nid);
      return true;
    })
    .map((edge: any) => {
      const node = edge.node;
      const rTitle =
        node.title?.english || node.title?.romaji || node.title?.native || `Anime #${node.id}`;
      const rAlt =
        node.title?.romaji && node.title.romaji !== rTitle
          ? node.title.romaji
          : node.title?.native ?? rTitle;
      const relNext =
        node.nextAiringEpisode &&
        typeof node.nextAiringEpisode.episode === "number" &&
        typeof node.nextAiringEpisode.airingAt === "number"
          ? {
              episode: Number(node.nextAiringEpisode.episode),
              airingAt: Number(node.nextAiringEpisode.airingAt),
            }
          : null;
      return {
        aniListId: Number(node.id),
        malId: positiveInt(node.idMal),
        relationType: typeof edge.relationType === "string" ? edge.relationType : "OTHER",
        title: String(rTitle),
        altTitle: String(rAlt),
        cover: node.coverImage?.extraLarge ?? node.coverImage?.large ?? null,
        format: formatAniFormat(node.format),
        status: formatAniStatus(node.status),
        rawStatus: typeof node.status === "string" ? node.status : null,
        episodes: typeof node.episodes === "number" ? node.episodes : null,
        season: (node.season as AniListSeasonName) ?? null,
        seasonYear: typeof node.seasonYear === "number" ? node.seasonYear : null,
        startDate: parseDateObj(node.startDate),
        score: typeof node.averageScore === "number" ? node.averageScore / 10 : null,
        nextAiringEpisode: relNext,
      };
    });

  const seenRec = new Set<number>();
  const recommendations: AniListRecommendationItem[] = (
    Array.isArray(m.recommendations?.nodes) ? m.recommendations.nodes : []
  )
    .map((n: any) => n?.mediaRecommendation)
    .filter((rec: any) => {
      if (!rec || rec.isAdult) return false;
      const rid = positiveInt(rec.id);
      if (!rid || seenRec.has(rid)) return false;
      seenRec.add(rid);
      return Boolean(rec.coverImage?.extraLarge || rec.coverImage?.large);
    })
    .map((rec: any) => {
      const rTitle =
        rec.title?.english || rec.title?.romaji || rec.title?.native || `Anime #${rec.id}`;
      const rAlt =
        rec.title?.romaji && rec.title.romaji !== rTitle
          ? rec.title.romaji
          : rec.title?.native ?? rTitle;
      return {
        aniListId: Number(rec.id),
        malId: positiveInt(rec.idMal),
        title: String(rTitle),
        altTitle: String(rAlt),
        cover: rec.coverImage?.extraLarge ?? rec.coverImage?.large ?? null,
        format: formatAniFormat(rec.format),
        status: formatAniStatus(rec.status),
        episodes: typeof rec.episodes === "number" ? rec.episodes : null,
        score: typeof rec.averageScore === "number" ? rec.averageScore / 10 : null,
        seasonYear: typeof rec.seasonYear === "number" ? rec.seasonYear : null,
      };
    });

  return {
    aniListId,
    malId: positiveInt(m.idMal),
    title,
    englishTitle,
    romajiTitle,
    nativeTitle,
    description: stripHtml(typeof m.description === "string" ? m.description : "") || null,
    cover: m.coverImage?.extraLarge ?? m.coverImage?.large ?? null,
    banner: typeof m.bannerImage === "string" ? m.bannerImage : null,
    format: formatAniFormat(m.format),
    status: formatAniStatus(m.status),
    rawStatus: typeof m.status === "string" ? m.status : null,
    episodes: typeof m.episodes === "number" ? m.episodes : null,
    duration: typeof m.duration === "number" ? m.duration : null,
    source: formatAniSource(m.source),
    season: (m.season as AniListSeasonName) ?? null,
    seasonYear: typeof m.seasonYear === "number" ? m.seasonYear : null,
    startDate: parseDateObj(m.startDate),
    endDate: parseDateObj(m.endDate),
    score: typeof m.averageScore === "number" ? m.averageScore / 10 : null,
    popularity: typeof m.popularity === "number" ? m.popularity : 0,
    genres: Array.isArray(m.genres) ? m.genres.filter((g: any): g is string => typeof g === "string") : [],
    studios: Array.isArray(m.studios?.nodes)
      ? m.studios.nodes.map((s: any) => s?.name).filter((n: any): n is string => typeof n === "string")
      : [],
    trailerId: rawTrailerId,
    nextAiringEpisode: nextEp,
    airingSchedule,
    characters,
    relations,
    recommendations,
  };
}

const dossierMemo = new Map<string, { at: number; data: AniListDossier | null }>();
const dossierInflight = new Map<string, Promise<AniListDossier | null>>();

function readStoredDossiers(): Record<string, { at: number; data: AniListDossier }> {
  try {
    const raw = localStorage.getItem(DOSSIER_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeStoredDossier(key: string, data: AniListDossier): void {
  try {
    const all = readStoredDossiers();
    all[key] = { at: Date.now(), data };
    all[`al:${data.aniListId}`] = { at: Date.now(), data };
    const entries = Object.entries(all)
      .sort((a, b) => (b[1]?.at ?? 0) - (a[1]?.at ?? 0))
      .slice(0, 48);
    localStorage.setItem(DOSSIER_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    /* ignore quota errors */
  }
}

export function getAniListDossier(params: {
  aniListId?: number | null;
  malId?: number | null;
  search?: string | null;
}): Promise<AniListDossier | null> {
  const id = positiveInt(params.aniListId);
  const idMal = id ? null : positiveInt(params.malId);
  const search = !id && !idMal && params.search?.trim() ? params.search.trim() : null;
  if (!id && !idMal && !search) return Promise.resolve(null);

  const key = id ? `al:${id}` : idMal ? `mal:${idMal}` : `q:${search!.toLowerCase()}`;
  const mem = dossierMemo.get(key);
  if (mem && Date.now() - mem.at < (mem.data ? DOSSIER_TTL : 45_000)) {
    return Promise.resolve(mem.data);
  }
  const pending = dossierInflight.get(key);
  if (pending) return pending;

  const stored = readStoredDossiers()[key];
  if (stored?.data && Date.now() - stored.at < DOSSIER_TTL) {
    dossierMemo.set(key, stored);
    return Promise.resolve(stored.data);
  }

  const variables: Record<string, unknown> = id
    ? { id }
    : idMal
      ? { idMal }
      : { search };

  const fetchOnce = async (): Promise<{ status: number; dossier: AniListDossier | null }> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 9000);
    try {
      const res = await fetch(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ query: DOSSIER_QUERY, variables }),
        signal: controller.signal,
      });
      if (!res.ok) return { status: res.status, dossier: null };
      const json = (await res.json()) as { data?: { Media?: Record<string, any> | null } };
      return {
        status: res.status,
        dossier: json?.data?.Media ? normalizeDossier(json.data.Media) : null,
      };
    } catch {
      return { status: 0, dossier: null };
    } finally {
      window.clearTimeout(timer);
    }
  };

  const req = (async () => {
    let attempt = await fetchOnce();
    if (!attempt.dossier && (attempt.status === 429 || attempt.status >= 500 || attempt.status === 0)) {
      await new Promise((r) => window.setTimeout(r, 1100));
      attempt = await fetchOnce();
    }
    const { dossier, status } = attempt;
    if (dossier) {
      dossierMemo.set(key, { at: Date.now(), data: dossier });
      dossierMemo.set(`al:${dossier.aniListId}`, { at: Date.now(), data: dossier });
      writeStoredDossier(key, dossier);
      return dossier;
    }
    if (stored?.data) return stored.data;
    // Only negative-cache genuine 404/200-empty responses, never transient 429/5xx errors
    if (status === 200 || status === 404) {
      dossierMemo.set(key, { at: Date.now(), data: null });
    }
    return null;
  })().finally(() => {
    dossierInflight.delete(key);
  });

  dossierInflight.set(key, req);
  return req;
}

/* ── Seasonal Anime Directory (current + upcoming seasons) ─── */

const SEASON_PAGE_QUERY = `
  query SeasonDirectory($season: MediaSeason!, $seasonYear: Int!, $page: Int!, $perPage: Int!) {
    Page(page: $page, perPage: $perPage) {
      pageInfo { hasNextPage }
      media(
        season: $season
        seasonYear: $seasonYear
        type: ANIME
        isAdult: false
        sort: [POPULARITY_DESC, SCORE_DESC]
      ) {
        id
        idMal
        format
        status(version: 2)
        episodes
        averageScore
        popularity
        season
        seasonYear
        startDate { year month day }
        nextAiringEpisode { episode airingAt }
        title { romaji english native }
        coverImage { extraLarge large }
      }
    }
  }
`;

interface SeasonPage { hasNextPage: boolean; items: AniListSeasonEntry[]; fromCache: boolean }
const seasonPageMemo = new Map<string, SeasonPage & { at: number }>();

export function getAniListSeasonPage(params: {
  season: AniListSeasonName;
  year: number;
  page?: number;
  perPage?: number;
}): Promise<SeasonPage> {
  const page = Math.max(1, params.page ?? 1);
  const perPage = Math.min(50, Math.max(12, params.perPage ?? 24));
  const key = `${params.season}:${params.year}:${page}:${perPage}`;

  const mem = seasonPageMemo.get(key);
  if (mem && Date.now() - mem.at < DOSSIER_TTL) {
    return Promise.resolve(mem);
  }

  let storedFallback: SeasonPage | null = null;
  try {
    const raw = localStorage.getItem(SEASON_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    const entry = parsed?.[key];
    if (Array.isArray(entry?.items)) storedFallback = {
      items: entry.items, fromCache: true,
      hasNextPage: entry.hasNextPage ?? (entry.total > page * perPage || entry.items.length === perPage),
    };
  } catch {
    /* ignore */
  }

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 9000);

  return fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      query: SEASON_PAGE_QUERY,
      variables: { season: params.season, seasonYear: params.year, page, perPage },
    }),
    signal: controller.signal,
  })
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json() as Promise<{
        data?: {
          Page?: {
            pageInfo?: { hasNextPage?: boolean };
            media?: Record<string, any>[];
          };
        };
      }>;
    })
    .then((json) => {
      const list = json.data?.Page?.media;
      const hasNextPage = json.data?.Page?.pageInfo?.hasNextPage;
      if (!Array.isArray(list) || typeof hasNextPage !== "boolean" || "errors" in json) throw new Error("Incomplete season page");
      const items: AniListSeasonEntry[] = list
        .filter((m) => m && positiveInt(m.id) && (m.coverImage?.extraLarge || m.coverImage?.large))
        .map((m) => {
          const title = m.title?.english || m.title?.romaji || m.title?.native || `Anime #${m.id}`;
          const altTitle =
            m.title?.romaji && m.title.romaji !== title
              ? m.title.romaji
              : m.title?.native ?? title;
          return {
            aniListId: Number(m.id),
            malId: positiveInt(m.idMal),
            title: String(title),
            altTitle: String(altTitle),
            cover: m.coverImage?.extraLarge ?? m.coverImage?.large ?? null,
            format: formatAniFormat(m.format),
            status: formatAniStatus(m.status),
            rawStatus: typeof m.status === "string" ? m.status : null,
            episodes: typeof m.episodes === "number" ? m.episodes : null,
            score: typeof m.averageScore === "number" ? m.averageScore / 10 : null,
            popularity: typeof m.popularity === "number" ? m.popularity : 0,
            season: (m.season as AniListSeasonName) ?? null,
            seasonYear: typeof m.seasonYear === "number" ? m.seasonYear : null,
            startDate: parseDateObj(m.startDate),
            nextAiringEpisode:
              m.nextAiringEpisode &&
              typeof m.nextAiringEpisode.episode === "number" &&
              typeof m.nextAiringEpisode.airingAt === "number"
                ? {
                    episode: Number(m.nextAiringEpisode.episode),
                    airingAt: Number(m.nextAiringEpisode.airingAt),
                  }
                : null,
          };
        });
      const result = { at: Date.now(), hasNextPage, items, fromCache: false };
      seasonPageMemo.set(key, result);
      try {
        const raw = localStorage.getItem(SEASON_STORAGE_KEY);
        const all = raw ? JSON.parse(raw) : {};
        all[key] = result;
        const trimmed = Object.fromEntries(
          Object.entries(all)
            .sort((a: any, b: any) => (b[1]?.at ?? 0) - (a[1]?.at ?? 0))
            .slice(0, 16)
        );
        localStorage.setItem(SEASON_STORAGE_KEY, JSON.stringify(trimmed));
      } catch {
        /* ignore */
      }
      return result;
    })
    .catch((err) => { if (storedFallback) return storedFallback; throw err; })
    .finally(() => window.clearTimeout(timer));
}
