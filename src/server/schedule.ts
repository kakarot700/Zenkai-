// ─────────────────────────────────────────────────────────────
//  Otaku broadcast schedule & upcoming anime layer
//  Primary source: AniList GraphQL v2 (real-time airing slots &
//  unreleased seasonal premieres), with persistent local cache
//  and automatic fallback to the AllAnime catalog layer.
// ─────────────────────────────────────────────────────────────

import { setBoundedMapEntry } from "@/lib/boundedCache";
import { saveIdMapping, getKnownCatalogId } from "@/lib/catalogIds";
import {
  getAiringSchedule,
  resolveShowByAniListId,
  searchShows,
  type ShowSummary,
} from "./allanime";

const ANILIST_ENDPOINT = "https://graphql.anilist.co";
const SCHEDULE_TTL = 5 * 60 * 1000;
const UPCOMING_TTL = 10 * 60 * 1000;
const SCHEDULE_CACHE_KEY = "otaku-schedule-cache-v1";
const UPCOMING_CACHE_KEY = "otaku-upcoming-cache-v1";


export type AniSeason = "WINTER" | "SPRING" | "SUMMER" | "FALL";
export type UpcomingFormatFilter = "ALL" | "TV" | "MOVIE" | "OVA_ONA";

export interface ScheduleItem {
  key: string;
  catalogId: string | null;
  aniListId: number | null;
  malId: number | null;
  title: string;
  altTitle: string;
  nativeTitle: string | null;
  cover: string | null;
  banner: string | null;
  episode: number;
  totalEpisodes: number | null;
  /** Broadcast timestamp in Unix seconds */
  airingAt: number;
  format: string | null;
  score: number | null;
  genres: string[];
  studio: string | null;
  source: "anilist" | "catalog";
}

export interface ScheduleResult {
  items: ScheduleItem[];
  fromCache: boolean;
  source: "anilist" | "catalog";
  updatedAt: number;
}

export interface UpcomingAnime {
  key: string;
  catalogId: string | null;
  aniListId: number | null;
  malId: number | null;
  title: string;
  altTitle: string;
  nativeTitle: string | null;
  cover: string | null;
  banner: string | null;
  format: string | null;
  episodes: number | null;
  score: number | null;
  popularity: number;
  genres: string[];
  studio: string | null;
  season: AniSeason | null;
  seasonYear: number | null;
  startDate: { year: number | null; month: number | null; day: number | null } | null;
  airingAt: number | null;
}

export interface UpcomingResult {
  items: UpcomingAnime[];
  fromCache: boolean;
}

export interface ScheduleDay {
  index: number;
  /** Local YYYY-MM-DD */
  key: string;
  /** "Today", "Tomorrow", or weekday name ("Saturday") */
  label: string;
  /** Short tab label ("Today", "Fri", "Sat") */
  shortLabel: string;
  /** Weekday 3-letter ("Thu") */
  weekdayShort: string;
  /** Day of month (1..31) */
  dateNum: number;
  /** Short month ("Oct") */
  monthShort: string;
  startSec: number;
  endSec: number;
  isToday: boolean;
}

export interface UpcomingSeasonOption {
  id: string;
  label: string;
  season?: AniSeason;
  year?: number;
}

/* ── date, timezone & countdown helpers ────────────────────── */

const fmtWeekdayLong = new Intl.DateTimeFormat(undefined, { weekday: "long" });
const fmtWeekdayShort = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const fmtMonthShort = new Intl.DateTimeFormat(undefined, { month: "short" });
const fmtTimeHm = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const fmtDateShort = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  month: "short",
  day: "numeric",
});
const fmtReleaseDate = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  year: "numeric",
});
let cachedTimeZone: string | undefined;

export function localDateKey(secOrDate: number | Date): string {
  const d = typeof secOrDate === "number" ? new Date(secOrDate * 1000) : secOrDate;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function buildScheduleDays(now = new Date()): ScheduleDay[] {
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  return Array.from({ length: 7 }, (_, i) => {
    const start = new Date(base);
    start.setDate(base.getDate() + i);
    const end = new Date(start);
    end.setHours(23, 59, 59, 999);
    const weekdayLong = fmtWeekdayLong.format(start);
    const weekdayShort = fmtWeekdayShort.format(start);
    const monthShort = fmtMonthShort.format(start);
    return {
      index: i,
      key: localDateKey(start),
      label: i === 0 ? "Today" : i === 1 ? "Tomorrow" : weekdayLong,
      shortLabel: i === 0 ? "Today" : weekdayShort,
      weekdayShort,
      dateNum: start.getDate(),
      monthShort,
      startSec: Math.floor(start.getTime() / 1000),
      endSec: Math.floor(end.getTime() / 1000),
      isToday: i === 0,
    };
  });
}

export function getLocalTimezoneLabel(): string {
  try {
    if (cachedTimeZone === undefined) {
      cachedTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    }
    const zone = cachedTimeZone;
    const offsetMin = -new Date().getTimezoneOffset();
    const sign = offsetMin >= 0 ? "+" : "-";
    const abs = Math.abs(offsetMin);
    const hh = String(Math.floor(abs / 60)).padStart(2, "0");
    const mm = String(abs % 60).padStart(2, "0");
    const utc = offsetMin === 0 ? "UTC" : mm === "00" ? `UTC${sign}${Number(hh)}` : `UTC${sign}${Number(hh)}:${mm}`;
    if (!zone || zone === "UTC" || zone === "GMT" || zone.endsWith("/UTC")) return utc;
    const city = zone.split("/").pop()?.replace(/_/g, " ") ?? zone;
    return `${city} · ${utc}`;
  } catch {
    return "Local time";
  }
}

export function formatBroadcastTime(airingAtSec: number): string {
  return fmtTimeHm.format(new Date(airingAtSec * 1000));
}

export function formatBroadcastDateTime(airingAtSec: number): string {
  const d = new Date(airingAtSec * 1000);
  const datePart = fmtDateShort.format(d);
  return `${datePart} · ${formatBroadcastTime(airingAtSec)}`;
}

export type AiringRelativeState = "live" | "soon" | "upcoming" | "aired";

export function formatRelativeAiring(
  airingAtSec: number,
  nowSec = Math.floor(Date.now() / 1000)
): { text: string; state: AiringRelativeState } {
  const diff = airingAtSec - nowSec;
  if (diff <= 0) {
    const agoMin = Math.floor(-diff / 60);
    if (agoMin < 24) {
      return { text: agoMin <= 2 ? "Just aired" : `Airing · ${agoMin}m in`, state: "live" };
    }
    if (agoMin < 60) return { text: `Aired ${agoMin}m ago`, state: "aired" };
    const agoHr = Math.floor(agoMin / 60);
    if (agoHr < 24) return { text: `Aired ${agoHr}h ago`, state: "aired" };
    return { text: `Aired ${Math.floor(agoHr / 24)}d ago`, state: "aired" };
  }

  const mins = Math.max(1, Math.ceil(diff / 60));
  if (mins < 60) {
    return { text: `in ${mins}m`, state: "soon" };
  }
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs < 24) {
    return {
      text: remMins > 0 && hrs < 6 ? `in ${hrs}h ${remMins}m` : `in ${hrs}h`,
      state: hrs < 1 ? "soon" : "upcoming",
    };
  }
  const days = Math.floor(hrs / 24);
  const remHrs = hrs % 24;
  return {
    text: remHrs > 0 && days < 3 ? `in ${days}d ${remHrs}h` : `in ${days}d`,
    state: "upcoming",
  };
}

const SEASON_ORDER: AniSeason[] = ["WINTER", "SPRING", "SUMMER", "FALL"];
const SEASON_NAMES: Record<AniSeason, "Winter" | "Spring" | "Summer" | "Fall"> = {
  WINTER: "Winter",
  SPRING: "Spring",
  SUMMER: "Summer",
  FALL: "Fall",
};

export function currentAniSeason(date = new Date()): { season: AniSeason; year: number } {
  const month = date.getMonth(); // 0..11
  const season: AniSeason =
    month <= 2 ? "WINTER" : month <= 5 ? "SPRING" : month <= 8 ? "SUMMER" : "FALL";
  return { season, year: date.getFullYear() };
}

export function getUpcomingSeasonTabs(date = new Date()): UpcomingSeasonOption[] {
  const cur = currentAniSeason(date);
  let idx = SEASON_ORDER.indexOf(cur.season);
  let year = cur.year;
  const options: UpcomingSeasonOption[] = [
    { id: "ALL", label: "Most anticipated" },
  ];
  for (let step = 0; step < 3; step++) {
    idx += 1;
    if (idx >= SEASON_ORDER.length) {
      idx = 0;
      year += 1;
    }
    const season = SEASON_ORDER[idx];
    options.push({
      id: `${season}-${year}`,
      label: `${SEASON_NAMES[season]} ${year}`,
      season,
      year,
    });
  }
  return options;
}

const MONTH_NAMES = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

export function formatReleaseWindow(item: {
  season?: AniSeason | null;
  seasonYear?: number | null;
  startDate?: { year?: number | null; month?: number | null; day?: number | null } | null;
  airingAt?: number | null;
}): string {
  if (item.airingAt && item.airingAt > 0) {
    const d = new Date(item.airingAt * 1000);
    return fmtReleaseDate.format(d);
  }
  const sd = item.startDate;
  if (sd?.year && sd?.month && sd?.day) {
    const m = MONTH_NAMES[Math.max(0, Math.min(11, sd.month - 1))];
    return `${m} ${sd.day}, ${sd.year}`;
  }
  if (sd?.year && sd?.month) {
    const m = MONTH_NAMES[Math.max(0, Math.min(11, sd.month - 1))];
    return `${m} ${sd.year}`;
  }
  if (item.season && item.seasonYear) {
    return `${SEASON_NAMES[item.season]} ${item.seasonYear}`;
  }
  if (sd?.year || item.seasonYear) {
    return String(sd?.year ?? item.seasonYear);
  }
  return "TBA";
}

function formatMediaType(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const upper = raw.toUpperCase();
  if (upper === "TV_SHORT") return "TV Short";
  if (upper === "MOVIE") return "Movie";
  if (upper === "SPECIAL") return "Special";
  if (upper === "MUSIC") return "Music";
  return raw;
}

/* ── AniList -> AllAnime catalog ID cache ──────────────────── */

export async function resolveScheduleCatalogId(input: {
  catalogId?: string | null;
  aniListId?: number | null;
  title: string;
  altTitle?: string;
}): Promise<string | null> {
  if (input.catalogId) return input.catalogId;
  if (!input.aniListId) return null;
  const known = getKnownCatalogId(input.aniListId);
  if (known) return known;
  const resolved = await resolveShowByAniListId(input.aniListId, input.title, input.altTitle);
  if (resolved) saveIdMapping(input.aniListId, resolved);
  return resolved;
}

/**
 * Resolves any broadcast, upcoming premiere, or franchise season to a valid `/anime/:id`
 * identifier. Uses the streaming catalog `_id` when available and falls back to
 * `al-<aniListId>` so unreleased upcoming anime & seasons always open a full Anime Page.
 */
export async function resolveAnimeId(input: {
  catalogId?: string | null;
  aniListId?: number | null;
  title: string;
  altTitle?: string;
}): Promise<string | null> {
  const catalogId = await resolveScheduleCatalogId(input);
  if (catalogId) return catalogId;
  if (input.aniListId && input.aniListId > 0) return `al-${input.aniListId}`;
  return null;
}

export function splitCountdown(
  targetSec: number,
  nowSec = Math.floor(Date.now() / 1000)
): {
  totalSec: number;
  days: number;
  hours: number;
  minutes: number;
  seconds: number;
  passed: boolean;
} {
  const diff = Math.max(0, Math.floor(targetSec - nowSec));
  return {
    totalSec: diff,
    days: Math.floor(diff / 86400),
    hours: Math.floor((diff % 86400) / 3600),
    minutes: Math.floor((diff % 3600) / 60),
    seconds: diff % 60,
    passed: targetSec <= nowSec,
  };
}

/* ── AniList GraphQL queries ───────────────────────────────── */

interface RawAniMedia {
  id: number;
  idMal?: number | null;
  isAdult?: boolean | null;
  title?: { romaji?: string | null; english?: string | null; native?: string | null };
  coverImage?: { extraLarge?: string | null; large?: string | null };
  bannerImage?: string | null;
  format?: string | null;
  episodes?: number | null;
  averageScore?: number | null;
  popularity?: number | null;
  genres?: (string | null)[] | null;
  season?: AniSeason | null;
  seasonYear?: number | null;
  startDate?: { year?: number | null; month?: number | null; day?: number | null } | null;
  nextAiringEpisode?: { airingAt?: number | null; episode?: number | null } | null;
  studios?: { nodes?: { name?: string | null }[] | null } | null;
}

interface RawAiringScheduleNode {
  id: number;
  airingAt: number;
  episode: number;
  media?: RawAniMedia | null;
}

const WEEKLY_SCHEDULE_QUERY = `
  query WeeklyAiringSchedule($page: Int, $perPage: Int, $from: Int, $to: Int) {
    Page(page: $page, perPage: $perPage) {
      pageInfo { hasNextPage lastPage }
      airingSchedules(airingAt_greater: $from, airingAt_lesser: $to, sort: [TIME]) {
        id
        airingAt
        episode
        media {
          id
          idMal
          isAdult
          title { romaji english native }
          coverImage { extraLarge large }
          bannerImage
          format
          episodes
          averageScore
          genres
          studios(isMain: true) { nodes { name } }
        }
      }
    }
  }
`;

const UPCOMING_QUERY = `
  query UpcomingAnime(
    $page: Int
    $perPage: Int
    $season: MediaSeason
    $seasonYear: Int
    $status: MediaStatus
    $formats: [MediaFormat]
  ) {
    Page(page: $page, perPage: $perPage) {
      media(
        type: ANIME
        isAdult: false
        season: $season
        seasonYear: $seasonYear
        status: $status
        format_in: $formats
        sort: [POPULARITY_DESC]
      ) {
        id
        idMal
        isAdult
        title { romaji english native }
        coverImage { extraLarge large }
        bannerImage
        format
        episodes
        averageScore
        popularity
        genres
        season
        seasonYear
        startDate { year month day }
        nextAiringEpisode { airingAt episode }
        studios(isMain: true) { nodes { name } }
      }
    }
  }
`;

async function anilistPost<T>(query: string, variables: Record<string, unknown>, timeoutMs = 9000): Promise<T> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(ANILIST_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ query, variables }),
      cache: "no-store",
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as { data?: T; errors?: { message: string }[] };
    if (json.errors?.length) throw new Error(json.errors[0].message);
    if (!json.data) throw new Error("Empty AniList response");
    return json.data;
  } finally {
    window.clearTimeout(timer);
  }
}

function normalizeScheduleNode(node: RawAiringScheduleNode): ScheduleItem | null {
  const m = node.media;
  if (!m || m.isAdult) return null;
  const cover = m.coverImage?.extraLarge ?? m.coverImage?.large ?? null;
  if (!cover) return null;
  const title = m.title?.english ?? m.title?.romaji ?? m.title?.native ?? `Anime ${m.id}`;
  const altTitle =
    m.title?.romaji && m.title.romaji !== title
      ? m.title.romaji
      : m.title?.native ?? title;
  const studio = m.studios?.nodes?.find((s) => s?.name)?.name ?? null;
  const genres = Array.isArray(m.genres)
    ? m.genres.filter((g): g is string => typeof g === "string" && g.length > 0).slice(0, 4)
    : [];

  return {
    key: `al:${m.id}:ep:${node.episode}`,
    catalogId: getKnownCatalogId(m.id),
    aniListId: m.id,
    malId: typeof m.idMal === "number" && m.idMal > 0 ? m.idMal : null,
    title,
    altTitle,
    nativeTitle: m.title?.native ?? null,
    cover,
    banner: m.bannerImage ?? null,
    episode: node.episode,
    totalEpisodes: typeof m.episodes === "number" && m.episodes > 0 ? m.episodes : null,
    airingAt: node.airingAt,
    format: formatMediaType(m.format),
    score: typeof m.averageScore === "number" && m.averageScore > 0 ? m.averageScore / 10 : null,
    genres,
    studio,
    source: "anilist",
  };
}

function normalizeCatalogAiring(show: ShowSummary, episode: number | null, airingAt: number): ScheduleItem {
  if (show.aniListId && show._id) saveIdMapping(show.aniListId, show._id);
  const ep = episode ?? 1;
  return {
    key: `aa:${show._id}:ep:${ep}`,
    catalogId: show._id,
    aniListId: show.aniListId,
    malId: show.malId,
    title: show.name,
    altTitle: show.name,
    nativeTitle: null,
    cover: show.thumbnail,
    banner: null,
    episode: ep,
    totalEpisodes: show.episodeCount,
    airingAt,
    format: formatMediaType(show.type) ?? "TV",
    score: show.score,
    genres: [],
    studio: null,
    source: "catalog",
  };
}

/* ── Weekly schedule fetch + cache + fallback ──────────────── */

interface StoredScheduleCache {
  updatedAt: number;
  source: "anilist" | "catalog";
  items: ScheduleItem[];
}

function readStoredSchedule(): StoredScheduleCache | null {
  try {
    const raw = localStorage.getItem(SCHEDULE_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredScheduleCache;
    if (!parsed || !Array.isArray(parsed.items)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeStoredSchedule(payload: StoredScheduleCache): void {
  try {
    localStorage.setItem(SCHEDULE_CACHE_KEY, JSON.stringify(payload));
  } catch {
    /* ignore quota errors */
  }
}

const MAX_CONCURRENT_SCHEDULE_PAGES = 4;
const MAX_SCHEDULE_PAGES = 100;

export function shouldFetchScheduleFallback(
  show: { status?: string | null; nextAiringEpisode?: number | null },
  dossier: {
    rawStatus?: string | null;
    status?: string | null;
    nextAiringEpisode?: { airingAt: number } | null;
  } | null,
  nowSec = Math.floor(Date.now() / 1000)
): boolean {
  const cutoff = nowSec - 15 * 60;
  if (dossier?.nextAiringEpisode && dossier.nextAiringEpisode.airingAt > cutoff) {
    return false;
  }
  if (typeof show.nextAiringEpisode === "number" && show.nextAiringEpisode > cutoff) {
    return false;
  }
  if (dossier?.rawStatus) {
    return dossier.rawStatus === "RELEASING" || dossier.rawStatus === "NOT_YET_RELEASED";
  }
  const statusDisplay = dossier?.status ?? show.status ?? "";
  if (/finish|complete|cancel/i.test(statusDisplay)) {
    return false;
  }
  return /releas|ongoing|airing|not yet|upcoming/i.test(statusDisplay);
}

let weeklyMemo: ScheduleResult | null = null;
/** The local calendar day the memo was fetched for — not derived from its
 *  timestamp, which belongs to the device clock and not to the window. */
let weeklyMemoDay: string | null = null;
const weeklyRequests = new Map<string, Promise<ScheduleResult>>();

export function getWeeklySchedule(options?: { force?: boolean; now?: Date }): Promise<ScheduleResult> {
  /*
    Everything below is keyed to the *local* calendar day, and the two things
    that decide it must be computed from the same instant. They used to be
    `buildScheduleDays()` and `localDateKey(new Date())`, which are the same
    day until the clock ticks over between the two calls — exactly at
    midnight, which is when a schedule is being looked at. One `now`, passed
    down, makes the boundary a fact instead of a race, and lets a test stand
    on either side of it.
  */
  const now = options?.now ?? new Date();
  const days = buildScheduleDays(now);
  const day = days[0].key;
  if (
    !options?.force &&
    weeklyMemo &&
    !weeklyMemo.fromCache &&
    weeklyMemoDay === day &&
    Date.now() - weeklyMemo.updatedAt < SCHEDULE_TTL
  ) {
    return Promise.resolve(weeklyMemo);
  }
  const inflight = weeklyRequests.get(day);
  if (inflight) return inflight;

  // Include 24h prior to start of today so midnight visitors still receive
  // notifications for episodes that aired yesterday evening.
  const fromSec = days[0].startSec - 86400;
  const toSec = days[days.length - 1].endSec;

  const loadFromAniList = async (): Promise<ScheduleItem[]> => {
    type PageRes = {
      Page?: {
        pageInfo?: { hasNextPage?: boolean; lastPage?: number | null };
        airingSchedules?: RawAiringScheduleNode[];
      };
    };
    const fetchPage = async (page: number) => {
      const { Page } = await anilistPost<PageRes>(WEEKLY_SCHEDULE_QUERY, {
        page,
        perPage: 50,
        from: fromSec,
        to: toSec,
      });
      if (!Array.isArray(Page?.airingSchedules) || typeof Page.pageInfo?.hasNextPage !== "boolean") {
        throw new Error("Incomplete schedule page");
      }
      // Guard against a broken feed looping forever; never cache a truncated result.
      if (Page.pageInfo.hasNextPage && (!Page.airingSchedules.length || page >= MAX_SCHEDULE_PAGES)) {
        throw new Error("Invalid schedule pagination");
      }
      return {
        airingSchedules: Page.airingSchedules,
        hasNextPage: Page.pageInfo.hasNextPage,
        lastPage: Page.pageInfo.lastPage,
      };
    };

    const rawNodes: RawAiringScheduleNode[] = [];
    // Do not publish (or overwrite a good snapshot with) half a week if a
    // later page fails. Only the provider's terminal page completes a load.
    const first = await fetchPage(1);
    rawNodes.push(...first.airingSchedules);

    let lastFetchedPage = 1;
    let hasNextPage = first.hasNextPage;
    const reportedLastPage =
      typeof first.lastPage === "number" && Number.isInteger(first.lastPage) && first.lastPage > 1
        ? first.lastPage
        : null;

    if (hasNextPage && reportedLastPage !== null) {
      const targetLastPage = Math.min(reportedLastPage, MAX_SCHEDULE_PAGES);
      for (let start = 2; start <= targetLastPage; start += MAX_CONCURRENT_SCHEDULE_PAGES) {
        const end = Math.min(start + MAX_CONCURRENT_SCHEDULE_PAGES - 1, targetLastPage);
        const batchPages: number[] = [];
        for (let p = start; p <= end; p++) batchPages.push(p);
        const results = await Promise.all(batchPages.map((p) => fetchPage(p)));
        for (const res of results) {
          rawNodes.push(...res.airingSchedules);
        }
        lastFetchedPage = end;
        hasNextPage = results[results.length - 1].hasNextPage;
        if (!hasNextPage) break;
      }
    }

    // Sequential continuation fallback when lastPage is omitted/null or under-reported.
    for (let page = lastFetchedPage + 1; hasNextPage; page++) {
      const res = await fetchPage(page);
      rawNodes.push(...res.airingSchedules);
      hasNextPage = res.hasNextPage;
    }

    const seen = new Set<string>();
    const items: ScheduleItem[] = [];
    for (const node of rawNodes) {
      const normalized = normalizeScheduleNode(node);
      if (!normalized || seen.has(normalized.key)) continue;
      seen.add(normalized.key);
      items.push(normalized);
    }
    items.sort((a, b) => a.airingAt - b.airingAt);
    return items;
  };

  const request = loadFromAniList()
    .then((items): ScheduleResult => {
      const result: ScheduleResult = {
        items,
        fromCache: false,
        source: "anilist",
        updatedAt: Date.now(),
      };
      if (day === localDateKey(new Date(now))) {
        weeklyMemo = result;
        weeklyMemoDay = day;
        writeStoredSchedule(result);
      }
      return result;
    })
    .catch(async (): Promise<ScheduleResult> => {
      // 1. Check persisted schedule cache if it still overlaps the current 7-day window
      const cached = readStoredSchedule();
      const usableCached = cached?.items.filter((i) => i.airingAt >= fromSec && i.airingAt <= toSec) ?? [];
      if (usableCached.length > 0) {
        const result: ScheduleResult = {
          items: usableCached.map((i) => ({
            ...i,
            catalogId: i.catalogId ?? getKnownCatalogId(i.aniListId),
          })),
          fromCache: true,
          source: cached!.source,
          updatedAt: cached!.updatedAt,
        };
        return result;
      }

      // 2. Fallback to AllAnime catalog's nextAiringEpisode timestamps
      const fallbackEntries = await getAiringSchedule();
      const fallbackItems = fallbackEntries.map((e) =>
        normalizeCatalogAiring(e.show, e.episode, e.airingAt)
      );
      if (fallbackItems.length > 0) {
        const result: ScheduleResult = {
          items: fallbackItems,
          fromCache: false,
          source: "catalog",
          updatedAt: Date.now(),
        };
        // A limited catalog lineup is not a complete weekly snapshot.
        return result;
      }

      throw new Error("Schedule unavailable");
    })
    .finally(() => {
      weeklyRequests.delete(day);
    });

  weeklyRequests.set(day, request);
  return request;
}

/* ── Upcoming / Unreleased anime fetch + cache + fallback ──── */

function normalizeUpcomingMedia(m: RawAniMedia): UpcomingAnime | null {
  if (!m || m.isAdult) return null;
  const cover = m.coverImage?.extraLarge ?? m.coverImage?.large ?? null;
  if (!cover) return null;
  const title = m.title?.english ?? m.title?.romaji ?? m.title?.native ?? `Anime ${m.id}`;
  const altTitle =
    m.title?.romaji && m.title.romaji !== title
      ? m.title.romaji
      : m.title?.native ?? title;
  const studio = m.studios?.nodes?.find((s) => s?.name)?.name ?? null;
  const genres = Array.isArray(m.genres)
    ? m.genres.filter((g): g is string => typeof g === "string" && g.length > 0).slice(0, 4)
    : [];

  return {
    key: `up:${m.id}`,
    catalogId: getKnownCatalogId(m.id),
    aniListId: m.id,
    malId: typeof m.idMal === "number" && m.idMal > 0 ? m.idMal : null,
    title,
    altTitle,
    nativeTitle: m.title?.native ?? null,
    cover,
    banner: m.bannerImage ?? null,
    format: formatMediaType(m.format),
    episodes: typeof m.episodes === "number" && m.episodes > 0 ? m.episodes : null,
    score: typeof m.averageScore === "number" && m.averageScore > 0 ? m.averageScore / 10 : null,
    popularity: m.popularity ?? 0,
    genres,
    studio,
    season: m.season ?? null,
    seasonYear: m.seasonYear ?? null,
    startDate: m.startDate
      ? {
          year: m.startDate.year ?? null,
          month: m.startDate.month ?? null,
          day: m.startDate.day ?? null,
        }
      : null,
    airingAt: m.nextAiringEpisode?.airingAt ?? null,
  };
}

function normalizeCatalogUpcoming(
  s: ShowSummary,
  season?: AniSeason,
  seasonYear?: number
): UpcomingAnime {
  if (s.aniListId && s._id) saveIdMapping(s.aniListId, s._id);
  return {
    key: `up-aa:${s._id}`,
    catalogId: s._id,
    aniListId: s.aniListId,
    malId: s.malId,
    title: s.name,
    altTitle: s.name,
    nativeTitle: null,
    cover: s.thumbnail,
    banner: null,
    format: formatMediaType(s.type) ?? "TV",
    episodes: s.episodeCount,
    score: s.score,
    popularity: 0,
    genres: [],
    studio: null,
    season: season ?? null,
    seasonYear: seasonYear ?? null,
    startDate: null,
    airingAt: s.nextAiringEpisode ?? null,
  };
}

const upcomingMemo = new Map<string, { at: number; items: UpcomingAnime[] }>();
const upcomingInflight = new Map<string, Promise<UpcomingResult>>();

function readUpcomingStore(): Record<string, { at: number; items: UpcomingAnime[] }> {
  try {
    const raw = localStorage.getItem(UPCOMING_CACHE_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, { at: number; items: UpcomingAnime[] }>) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeUpcomingStore(key: string, items: UpcomingAnime[]): void {
  try {
    const store = readUpcomingStore();
    store[key] = { at: Date.now(), items };
    const keys = Object.keys(store);
    if (keys.length > 10) {
      keys
        .sort((a, b) => store[a].at - store[b].at)
        .slice(0, keys.length - 10)
        .forEach((k) => delete store[k]);
    }
    localStorage.setItem(UPCOMING_CACHE_KEY, JSON.stringify(store));
  } catch {
    /* ignore */
  }
}

export function getUpcomingAnime(params?: {
  season?: AniSeason;
  year?: number;
  format?: UpcomingFormatFilter;
  force?: boolean;
}): Promise<UpcomingResult> {
  const season = params?.season;
  const year = params?.year;
  const format = params?.format ?? "ALL";
  const cacheKey = `${season ?? "ALL"}:${year ?? "ALL"}:${format}`;

  if (!params?.force) {
    const hit = upcomingMemo.get(cacheKey);
    if (hit && Date.now() - hit.at < UPCOMING_TTL) {
      return Promise.resolve({ items: hit.items, fromCache: false });
    }
    const pending = upcomingInflight.get(cacheKey);
    if (pending) return pending;
  }

  const formats =
    format === "TV"
      ? ["TV", "TV_SHORT"]
      : format === "MOVIE"
        ? ["MOVIE"]
        : format === "OVA_ONA"
          ? ["ONA", "OVA", "SPECIAL"]
          : undefined;

  const variables: Record<string, unknown> = {
    page: 1,
    perPage: 36,
    formats,
  };
  if (season && year) {
    variables.season = season;
    variables.seasonYear = year;
  } else {
    variables.status = "NOT_YET_RELEASED";
  }

  const request = anilistPost<{ Page?: { media?: RawAniMedia[] } }>(UPCOMING_QUERY, variables)
    .then((data): UpcomingResult => {
      const seen = new Set<number>();
      const items = (data.Page?.media ?? [])
        .map(normalizeUpcomingMedia)
        .filter((item): item is UpcomingAnime => {
          if (!item || (item.aniListId && seen.has(item.aniListId))) return false;
          if (item.aniListId) seen.add(item.aniListId);
          return true;
        });
      if (items.length === 0 && !season) throw new Error("Empty upcoming list");
      setBoundedMapEntry(upcomingMemo, cacheKey, { at: Date.now(), items }, 16);
      writeUpcomingStore(cacheKey, items);
      return { items, fromCache: false };
    })
    .catch(async (): Promise<UpcomingResult> => {
      const stored = readUpcomingStore()[cacheKey];
      if (stored?.items?.length) {
        return { items: stored.items, fromCache: true };
      }

      // Catalog fallback for upcoming seasonal titles
      const nextSeason = getUpcomingSeasonTabs()[1];
      const fallbackSeason = season ?? nextSeason.season ?? "WINTER";
      const fallbackYear = year ?? nextSeason.year ?? new Date().getFullYear() + 1;
      const fallbackType =
        format === "TV" ? "TV" : format === "MOVIE" ? "Movie" : format === "OVA_ONA" ? "ONA" : undefined;
      const page = await searchShows({
        season: SEASON_NAMES[fallbackSeason],
        year: fallbackYear,
        types: fallbackType,
        sortBy: "Popular",
        limit: 24,
      });
      const items = page.shows
        .filter((s) => s.thumbnail)
        .map((s) => normalizeCatalogUpcoming(s, fallbackSeason, fallbackYear));
      setBoundedMapEntry(upcomingMemo, cacheKey, { at: Date.now(), items }, 16);
      return { items, fromCache: false };
    })
    .finally(() => {
      upcomingInflight.delete(cacheKey);
    });

  upcomingInflight.set(cacheKey, request);
  return request;
}
