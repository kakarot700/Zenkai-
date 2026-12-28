// ─────────────────────────────────────────────────────────────
//  Clickable Seiyuu ("Where Have I Heard That Voice?"), Character
//  & Studio Explorer backed by AniList GraphQL with TTL caching.
// ─────────────────────────────────────────────────────────────

import { BoundedTtlCache } from "@/lib/boundedCache";
import { createTimeoutAbortController } from "@/lib/browserCompat";
import { getKnownCatalogId } from "@/lib/catalogIds";
import { getEntry, type ListEntry, type ListStatus } from "@/lib/userlist";
import { formatAniFormat, formatAniStatus } from "@/server/anilist";
import { stripHtml } from "@/utils/text";

const ANILIST_ENDPOINT = "https://graphql.anilist.co";
const EXPLORER_TTL_MS = 10 * 60 * 1000;

export type ExplorerTarget =
  | {
      kind: "va";
      staffId: number;
      name: string;
      native?: string | null;
      image?: string | null;
    }
  | {
      kind: "character";
      name: string;
      native?: string | null;
      image?: string | null;
      role?: string | null;
    }
  | {
      kind: "studio";
      name: string;
    };

export interface ExplorerWorkItem {
  aniListId: number;
  malId: number | null;
  routeId: string;
  title: string;
  cover: string | null;
  format: string | null;
  status: string;
  episodes: number | null;
  score: number | null;
  year: number | null;
  roleLabel?: string | null;
  characterName?: string | null;
  characterImage?: string | null;
}

export interface ExplorerProfileData {
  kind: ExplorerTarget["kind"];
  name: string;
  native: string | null;
  image: string | null;
  subtitle: string | null;
  description: string | null;
  works: ExplorerWorkItem[];
}

export interface HighlightedExplorerWork extends ExplorerWorkItem {
  userStatus: ListStatus | null;
  userRating: number | null;
}

const explorerCache = new BoundedTtlCache<string, ExplorerProfileData>(64, EXPLORER_TTL_MS);

async function anilistQuery<T>(
  query: string,
  variables: Record<string, unknown>,
  timeoutMs = 9000
): Promise<T> {
  const { signal, cleanup } = createTimeoutAbortController(timeoutMs);
  try {
    const res = await fetch(ANILIST_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ query, variables }),
      signal,
    });
    if (!res.ok) {
      throw new Error(`AniList request failed (${res.status})`);
    }
    const json = (await res.json()) as { data?: T; errors?: Array<{ message?: string }> };
    if (!json.data) {
      throw new Error(json.errors?.[0]?.message ?? "AniList returned empty data");
    }
    return json.data;
  } finally {
    cleanup();
  }
}

interface RawMediaNode {
  id: number;
  idMal?: number | null;
  title?: { english?: string | null; romaji?: string | null; native?: string | null };
  coverImage?: { large?: string | null; medium?: string | null };
  format?: string | null;
  status?: string | null;
  episodes?: number | null;
  averageScore?: number | null;
  seasonYear?: number | null;
}

function normalizeWork(
  node: RawMediaNode,
  extra?: { roleLabel?: string | null; characterName?: string | null; characterImage?: string | null }
): ExplorerWorkItem {
  const knownCatalog = getKnownCatalogId(node.id);
  const title =
    node.title?.english ?? node.title?.romaji ?? node.title?.native ?? `Anime ${node.id}`;
  return {
    aniListId: node.id,
    malId: node.idMal ?? null,
    routeId: knownCatalog ?? `al-${node.id}`,
    title,
    cover: node.coverImage?.large ?? node.coverImage?.medium ?? null,
    format: formatAniFormat(node.format),
    status: formatAniStatus(node.status),
    episodes: node.episodes ?? null,
    score: typeof node.averageScore === "number" ? node.averageScore / 10 : null,
    year: node.seasonYear ?? null,
    roleLabel: extra?.roleLabel ?? null,
    characterName: extra?.characterName ?? null,
    characterImage: extra?.characterImage ?? null,
  };
}

const VA_BY_ID_QUERY = `
  query ExplorerStaffById($id: Int!) {
    Staff(id: $id) {
      id
      name { full native }
      languageV2
      image { large medium }
      description(asHtml: false)
      characterMedia(perPage: 36, sort: POPULARITY_DESC) {
        edges {
          characterRole
          characters {
            id
            name { full native }
            image { medium }
          }
          node {
            id
            idMal
            title { english romaji native }
            coverImage { large medium }
            format
            status
            episodes
            averageScore
            seasonYear
          }
        }
      }
    }
  }
`;

const VA_BY_SEARCH_QUERY = `
  query ExplorerStaffBySearch($search: String!) {
    Staff(search: $search) {
      id
      name { full native }
      languageV2
      image { large medium }
      description(asHtml: false)
      characterMedia(perPage: 36, sort: POPULARITY_DESC) {
        edges {
          characterRole
          characters {
            id
            name { full native }
            image { medium }
          }
          node {
            id
            idMal
            title { english romaji native }
            coverImage { large medium }
            format
            status
            episodes
            averageScore
            seasonYear
          }
        }
      }
    }
  }
`;

const CHARACTER_QUERY = `
  query ExplorerCharacter($search: String!) {
    Character(search: $search) {
      id
      name { full native }
      image { large medium }
      description(asHtml: false)
      media(perPage: 30, type: ANIME, sort: POPULARITY_DESC) {
        edges {
          characterRole
          node {
            id
            idMal
            title { english romaji native }
            coverImage { large medium }
            format
            status
            episodes
            averageScore
            seasonYear
          }
        }
      }
    }
  }
`;

const STUDIO_QUERY = `
  query ExplorerStudio($search: String!) {
    Studio(search: $search) {
      id
      name
      favourites
      media(perPage: 36, sort: POPULARITY_DESC, isMain: true) {
        nodes {
          id
          idMal
          title { english romaji native }
          coverImage { large medium }
          format
          status
          episodes
          averageScore
          seasonYear
        }
      }
    }
  }
`;

interface RawStaffResponse {
  Staff?: {
    id: number;
    name?: { full?: string | null; native?: string | null };
    languageV2?: string | null;
    image?: { large?: string | null; medium?: string | null };
    description?: string | null;
    characterMedia?: {
      edges?: Array<{
        characterRole?: string | null;
        characters?: Array<{
          name?: { full?: string | null };
          image?: { medium?: string | null };
        } | null>;
        node?: RawMediaNode | null;
      }>;
    };
  } | null;
}

interface RawCharacterResponse {
  Character?: {
    id: number;
    name?: { full?: string | null; native?: string | null };
    image?: { large?: string | null; medium?: string | null };
    description?: string | null;
    media?: {
      edges?: Array<{
        characterRole?: string | null;
        node?: RawMediaNode | null;
      }>;
    };
  } | null;
}

interface RawStudioResponse {
  Studio?: {
    id: number;
    name: string;
    favourites?: number | null;
    media?: {
      nodes?: Array<RawMediaNode | null>;
    };
  } | null;
}

export async function fetchVoiceActorFilmography(
  staffId: number,
  fallbackName?: string
): Promise<ExplorerProfileData> {
  const cacheKey = `va:${staffId > 0 ? staffId : fallbackName ?? ""}`;
  const cached = explorerCache.get(cacheKey);
  if (cached) return cached;

  const data =
    staffId > 0
      ? await anilistQuery<RawStaffResponse>(VA_BY_ID_QUERY, { id: staffId })
      : await anilistQuery<RawStaffResponse>(VA_BY_SEARCH_QUERY, { search: fallbackName ?? "" });

  const staff = data.Staff;
  if (!staff) throw new Error("Voice actor not found on AniList");

  const seenMedia = new Set<number>();
  const works: ExplorerWorkItem[] = [];
  for (const edge of staff.characterMedia?.edges ?? []) {
    if (!edge?.node?.id || seenMedia.has(edge.node.id)) continue;
    seenMedia.add(edge.node.id);
    const char = edge.characters?.[0];
    works.push(
      normalizeWork(edge.node, {
        roleLabel: edge.characterRole ?? null,
        characterName: char?.name?.full ?? null,
        characterImage: char?.image?.medium ?? null,
      })
    );
  }

  const result: ExplorerProfileData = {
    kind: "va",
    name: staff.name?.full ?? fallbackName ?? "Voice Actor",
    native: staff.name?.native ?? null,
    image: staff.image?.large ?? staff.image?.medium ?? null,
    subtitle: staff.languageV2 ? `${staff.languageV2} Voice Actor` : "Voice Actor",
    description: staff.description ? stripHtml(staff.description).slice(0, 320) : null,
    works,
  };
  explorerCache.set(cacheKey, result);
  return result;
}

export async function fetchCharacterFilmography(
  name: string
): Promise<ExplorerProfileData> {
  const cacheKey = `char:${name.trim().toLowerCase()}`;
  const cached = explorerCache.get(cacheKey);
  if (cached) return cached;

  const data = await anilistQuery<RawCharacterResponse>(CHARACTER_QUERY, { search: name });
  const character = data.Character;
  if (!character) throw new Error("Character not found on AniList");

  const seen = new Set<number>();
  const works: ExplorerWorkItem[] = [];
  for (const edge of character.media?.edges ?? []) {
    if (!edge?.node?.id || seen.has(edge.node.id)) continue;
    seen.add(edge.node.id);
    works.push(normalizeWork(edge.node, { roleLabel: edge.characterRole ?? null }));
  }

  const result: ExplorerProfileData = {
    kind: "character",
    name: character.name?.full ?? name,
    native: character.name?.native ?? null,
    image: character.image?.large ?? character.image?.medium ?? null,
    subtitle: "Character Appearances",
    description: character.description ? stripHtml(character.description).slice(0, 320) : null,
    works,
  };
  explorerCache.set(cacheKey, result);
  return result;
}

export async function fetchStudioFilmography(
  studioName: string
): Promise<ExplorerProfileData> {
  const cacheKey = `studio:${studioName.trim().toLowerCase()}`;
  const cached = explorerCache.get(cacheKey);
  if (cached) return cached;

  const data = await anilistQuery<RawStudioResponse>(STUDIO_QUERY, { search: studioName });
  const studio = data.Studio;
  if (!studio) throw new Error("Studio not found on AniList");

  const seen = new Set<number>();
  const works: ExplorerWorkItem[] = [];
  for (const node of studio.media?.nodes ?? []) {
    if (!node?.id || seen.has(node.id)) continue;
    seen.add(node.id);
    works.push(normalizeWork(node));
  }

  const result: ExplorerProfileData = {
    kind: "studio",
    name: studio.name || studioName,
    native: null,
    image: null,
    subtitle:
      typeof studio.favourites === "number" && studio.favourites > 0
        ? `Animation Studio · ${studio.favourites.toLocaleString()} AniList favorites`
        : "Animation Studio",
    description: null,
    works,
  };
  explorerCache.set(cacheKey, result);
  return result;
}

export async function fetchExplorerData(
  target: ExplorerTarget
): Promise<ExplorerProfileData> {
  if (target.kind === "va") {
    return fetchVoiceActorFilmography(target.staffId, target.name);
  }
  if (target.kind === "character") {
    return fetchCharacterFilmography(target.name);
  }
  return fetchStudioFilmography(target.name);
}

/**
 * Splits filmography works into those already in the user's My List (highlighted
 * at the top with shelf status & rating) and the rest of the filmography.
 */
export function partitionByMyList(
  works: readonly ExplorerWorkItem[],
  entries: Record<string, ListEntry>
): { inMyList: HighlightedExplorerWork[]; otherWorks: ExplorerWorkItem[] } {
  const inMyList: HighlightedExplorerWork[] = [];
  const otherWorks: ExplorerWorkItem[] = [];

  for (let i = 0; i < works.length; i += 1) {
    const work = works[i];
    const knownCatalog = getKnownCatalogId(work.aniListId);
    const entry =
      (knownCatalog ? getEntry(entries, knownCatalog) : undefined) ??
      getEntry(entries, work.routeId) ??
      getEntry(entries, `al-${work.aniListId}`) ??
      getEntry(entries, String(work.aniListId));

    if (entry && (entry.status || entry.rating !== null)) {
      inMyList.push({
        ...work,
        userStatus: entry.status,
        userRating: entry.rating,
      });
    } else {
      otherWorks.push(work);
    }
  }

  // Sort highlighted works by user rating desc, then AniList score desc
  inMyList.sort((a, b) => {
    const rA = a.userRating ?? -1;
    const rB = b.userRating ?? -1;
    if (rA !== rB) return rB - rA;
    return (b.score ?? 0) - (a.score ?? 0);
  });

  return { inMyList, otherWorks };
}
