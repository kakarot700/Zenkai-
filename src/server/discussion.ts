// ─────────────────────────────────────────────────────────────
//  Shared Episode Discussion Pulse Aggregator (Web Fetch pure)
//
//  Used by both Vercel (`api/discussion.ts`) and Cloudflare Pages
//  (`functions/api/discussion.ts`) to fetch public read-only
//  r/anime discussion threads + AniList episode activity with
//  strict timeouts and graceful fallback on rate-limit/errors.
// ─────────────────────────────────────────────────────────────

export interface RedditDiscussionThread {
  id: string;
  title: string;
  url: string;
  score: number;
  numComments: number;
  createdUtc: number;
  author: string;
}

export interface AniListEpisodeActivity {
  id: number;
  userName: string;
  status: string;
  progress: string;
  likeCount: number;
  replyCount: number;
  createdAt: number;
  siteUrl: string | null;
}

export interface EpisodeDiscussionPulsePayload {
  title: string;
  episode: number;
  redditThreads: RedditDiscussionThread[];
  anilistActivity: AniListEpisodeActivity[];
  degraded: boolean;
  notice: string | null;
  fetchedAt: number;
}

export interface DiscussionFetchOptions {
  title: string;
  episode: number;
  malId?: number | null;
  anilistId?: number | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export const DISCUSSION_CACHE_CONTROL =
  "public, max-age=300, s-maxage=900, stale-while-revalidate=1800";

const SAFE_REDDIT_ORIGIN = "https://www.reddit.com";
const SAFE_ANILIST_ORIGIN = "https://anilist.co";

export function sanitizeDiscussionTitle(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[^\p{L}\p{N}\s:'"!?&\-.,]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

export function parseEpisodeNumber(raw: string | number | null | undefined): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(9999, Math.floor(n));
}

export function sanitizeRedditPermalink(permalink: unknown): string | null {
  if (typeof permalink !== "string" || !permalink.startsWith("/r/anime/")) {
    return null;
  }
  return `${SAFE_REDDIT_ORIGIN}${permalink.split("?")[0]}`;
}

export function sanitizeAniListUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (raw.startsWith(`${SAFE_ANILIST_ORIGIN}/`)) {
    return raw;
  }
  return null;
}

/**
 * Return true if a text string (such as a Reddit thread title) explicitly
 * references an episode number strictly greater than `currentEpisode`.
 */
export function mentionsFutureEpisodeInText(text: string, currentEpisode: number): boolean {
  if (!text || !Number.isFinite(currentEpisode) || currentEpisode < 1) return false;
  const re = /\b(?:episode|ep\.?|e)\s*#?(\d{1,4})(?:\s*[-–]\s*(\d{1,4}))?\b/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const first = Number(match[1]);
    const second = match[2] ? Number(match[2]) : first;
    if ((Number.isFinite(first) && first > currentEpisode) || (Number.isFinite(second) && second > currentEpisode)) {
      return true;
    }
  }
  return false;
}

/**
 * Parse the highest episode number referenced in an AniList `progress` string
 * (e.g. `"12"`, `"10 - 14"`, `"15"`). Returns `null` if no numeric episode is found.
 */
export function parseMaxEpisodeFromAniListProgress(progress: string): number | null {
  if (!progress) return null;
  const matches = progress.match(/\d{1,4}/g);
  if (!matches || matches.length === 0) return null;
  let maxEp = 0;
  for (let i = 0; i < matches.length; i += 1) {
    const n = Number(matches[i]);
    if (Number.isFinite(n) && n > maxEp) {
      maxEp = n;
    }
  }
  return maxEp > 0 ? maxEp : null;
}

/**
 * Return true if an AniList activity entry is strictly spoiler-safe for `currentEpisode`
 * (never leaks progress beyond `currentEpisode` or "completed" status on mid-series episodes).
 */
export function isAniListActivitySpoilerSafe(
  entry: Pick<AniListEpisodeActivity, "status" | "progress">,
  currentEpisode: number
): boolean {
  const maxEp = parseMaxEpisodeFromAniListProgress(entry.progress);
  if (maxEp !== null) {
    return maxEp <= currentEpisode;
  }
  const statusLower = entry.status.toLowerCase();
  if (statusLower.includes("completed") && currentEpisode < 9999) {
    return false;
  }
  return true;
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchImpl: typeof fetch
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      ...init,
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchRedditThreads(
  title: string,
  episode: number,
  timeoutMs: number,
  fetchImpl: typeof fetch
): Promise<{ threads: RedditDiscussionThread[]; failed: boolean }> {
  const query = `"${title}" "Episode ${episode}" discussion`;
  const url = `${SAFE_REDDIT_ORIGIN}/r/anime/search.json?q=${encodeURIComponent(
    query
  )}&restrict_sr=1&sort=relevance&t=all&limit=5`;

  try {
    const raw = (await fetchJsonWithTimeout(
      url,
      {
        method: "GET",
        headers: {
          "user-agent": "ZenkaiAnime/1.4 (public read-only episode discussion)",
          accept: "application/json",
        },
      },
      timeoutMs,
      fetchImpl
    )) as {
      data?: {
        children?: Array<{
          data?: {
            id?: string;
            title?: string;
            permalink?: string;
            score?: number;
            num_comments?: number;
            created_utc?: number;
            author?: string;
            over_18?: boolean;
          };
        }>;
      };
    };

    const children = raw?.data?.children;
    if (!Array.isArray(children)) {
      return { threads: [], failed: false };
    }

    const threads: RedditDiscussionThread[] = [];
    for (let i = 0; i < children.length; i += 1) {
      const post = children[i]?.data;
      if (!post || post.over_18) continue;
      const safeUrl = sanitizeRedditPermalink(post.permalink);
      if (!safeUrl || typeof post.title !== "string" || !post.title.trim()) continue;
      const cleanTitle = post.title.trim().slice(0, 180);
      // Zero-leak guard: never surface Reddit threads referencing future episodes (N > episode)
      if (mentionsFutureEpisodeInText(cleanTitle, episode)) continue;
      threads.push({
        id: String(post.id || i),
        title: cleanTitle,
        url: safeUrl,
        score: typeof post.score === "number" && Number.isFinite(post.score) ? post.score : 0,
        numComments:
          typeof post.num_comments === "number" && Number.isFinite(post.num_comments)
            ? post.num_comments
            : 0,
        createdUtc:
          typeof post.created_utc === "number" && Number.isFinite(post.created_utc)
            ? post.created_utc
            : 0,
        author: typeof post.author === "string" ? post.author.slice(0, 40) : "redditor",
      });
    }

    return { threads: threads.slice(0, 4), failed: false };
  } catch {
    return { threads: [], failed: true };
  }
}

const ANILIST_MEDIA_RESOLVE_QUERY = `
query ($search: String, $idMal: Int) {
  Media(search: $search, idMal: $idMal, type: ANIME) {
    id
  }
}
`;

const ANILIST_ACTIVITY_QUERY = `
query ($mediaId: Int!) {
  Page(page: 1, perPage: 12) {
    activities(mediaId: $mediaId, type: ANIME_LIST, sort: ID_DESC) {
      ... on ListActivity {
        id
        status
        progress
        likeCount
        replyCount
        createdAt
        siteUrl
        user {
          name
        }
      }
    }
  }
}
`;

async function fetchAniListActivity(
  title: string,
  episode: number,
  malId: number | null,
  anilistId: number | null,
  timeoutMs: number,
  fetchImpl: typeof fetch
): Promise<{ activity: AniListEpisodeActivity[]; failed: boolean }> {
  try {
    let mediaId = anilistId && anilistId > 0 ? anilistId : null;
    if (!mediaId) {
      const resolved = (await fetchJsonWithTimeout(
        "https://graphql.anilist.co",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify({
            query: ANILIST_MEDIA_RESOLVE_QUERY,
            variables: malId && malId > 0 ? { idMal: malId } : { search: title },
          }),
        },
        timeoutMs,
        fetchImpl
      )) as { data?: { Media?: { id?: number } } };
      mediaId = resolved?.data?.Media?.id ?? null;
    }

    if (!mediaId) {
      return { activity: [], failed: false };
    }

    const raw = (await fetchJsonWithTimeout(
      "https://graphql.anilist.co",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          query: ANILIST_ACTIVITY_QUERY,
          variables: { mediaId },
        }),
      },
      timeoutMs,
      fetchImpl
    )) as {
      data?: {
        Page?: {
          activities?: Array<{
            id?: number;
            status?: string;
            progress?: string | null;
            likeCount?: number;
            replyCount?: number;
            createdAt?: number;
            siteUrl?: string | null;
            user?: { name?: string | null } | null;
          }>;
        };
      };
    };

    const list = raw?.data?.Page?.activities;
    if (!Array.isArray(list)) {
      return { activity: [], failed: false };
    }

    const epToken = String(episode);
    const mapped: AniListEpisodeActivity[] = [];
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      if (!item || typeof item.id !== "number") continue;
      mapped.push({
        id: item.id,
        userName: item.user?.name?.trim().slice(0, 40) || "AniList Member",
        status: typeof item.status === "string" ? item.status.trim().slice(0, 40) : "watched",
        progress: typeof item.progress === "string" ? item.progress.trim().slice(0, 24) : "",
        likeCount: typeof item.likeCount === "number" ? item.likeCount : 0,
        replyCount: typeof item.replyCount === "number" ? item.replyCount : 0,
        createdAt: typeof item.createdAt === "number" ? item.createdAt : 0,
        siteUrl: sanitizeAniListUrl(item.siteUrl),
      });
    }

    // Zero-leak guard: strictly filter out any AniList activity beyond `episode`
    // (never fall back to unfiltered `mapped` containing future-episode progress).
    const safeMapped = mapped.filter((entry) => isAniListActivitySpoilerSafe(entry, episode));
    const exactEp = safeMapped.filter(
      (entry) => parseMaxEpisodeFromAniListProgress(entry.progress) === episode || entry.progress === epToken
    );
    const chosen = exactEp.length > 0 ? exactEp : safeMapped;
    return { activity: chosen.slice(0, 6), failed: false };
  } catch {
    return { activity: [], failed: true };
  }
}

export async function fetchEpisodeDiscussionPulse(
  options: DiscussionFetchOptions
): Promise<EpisodeDiscussionPulsePayload> {
  const title = sanitizeDiscussionTitle(options.title);
  const episode = parseEpisodeNumber(options.episode);
  const timeoutMs = Math.max(800, Math.min(8000, options.timeoutMs ?? 4500));
  const fetchImpl = options.fetchImpl ?? fetch;

  if (!title) {
    return {
      title: "",
      episode,
      redditThreads: [],
      anilistActivity: [],
      degraded: false,
      notice: "Missing anime title for episode discussion.",
      fetchedAt: Date.now(),
    };
  }

  const [reddit, anilist] = await Promise.all([
    fetchRedditThreads(title, episode, timeoutMs, fetchImpl),
    fetchAniListActivity(
      title,
      episode,
      options.malId ?? null,
      options.anilistId ?? null,
      timeoutMs,
      fetchImpl
    ),
  ]);

  const degraded = reddit.failed || anilist.failed;
  let notice: string | null = null;
  if (reddit.failed && anilist.failed) {
    notice = "Community feeds are temporarily rate-limited or unreachable. Try refreshing shortly.";
  } else if (reddit.failed && reddit.threads.length === 0) {
    notice = "r/anime search is rate-limited right now; showing AniList pulse.";
  } else if (anilist.failed && anilist.activity.length === 0) {
    notice = "AniList activity is temporarily unavailable; showing r/anime threads.";
  }

  return {
    title,
    episode,
    redditThreads: reddit.threads,
    anilistActivity: anilist.activity,
    degraded,
    notice,
    fetchedAt: Date.now(),
  };
}
