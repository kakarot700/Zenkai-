// ─────────────────────────────────────────────────────────────
//  Zero-OAuth 1-Click Library Importer
//
//  Supports:
//   1. Public AniList Username (via AniList GraphQL MediaListCollection)
//   2. MyAnimeList XML export (.xml / .xml.gz) file or pasted text
//
//  Chrome 64+ safe: zero external XML dependencies, guarded
//  DecompressionStream for .xml.gz, clean preview + conflict/merge.
// ─────────────────────────────────────────────────────────────

import {
  fetchAniListPublicList,
  type AniListMediaListStatus,
  type AniListPublicListEntry,
} from "@/server/anilist";
import useUserList, {
  type BulkImportEntryInput,
  type ImportMergeStrategy,
  type ListEntry,
  type ListStatus,
} from "@/lib/userlist";

export interface ImportedLibraryItem {
  /** Local catalog key: `al-<aniListId>` or `mal-<malId>` */
  id: string;
  source: "anilist" | "mal";
  title: string;
  cover: string | null;
  aniListId: number | null;
  malId: number | null;
  status: ListStatus | null;
  progress: number;
  totalEpisodes: number | null;
  rating: number | null; // 1..10
  rewatches: number;
}

export interface LibraryImportPreview {
  source: "anilist" | "mal";
  total: number;
  newCount: number;
  updateCount: number;
  unchangedCount: number;
  byStatus: Record<ListStatus, number>;
  sample: ImportedLibraryItem[];
  items: ImportedLibraryItem[];
}

export function mapAniListStatusToLocal(raw: AniListMediaListStatus | string | null | undefined): ListStatus | null {
  switch (String(raw ?? "").toUpperCase()) {
    case "CURRENT":
    case "REPEATING":
      return "watching";
    case "COMPLETED":
      return "completed";
    case "PLANNING":
      return "plan";
    case "PAUSED":
      return "hold";
    case "DROPPED":
      return "dropped";
    default:
      return null;
  }
}

export function mapLocalStatusToAniList(status: ListStatus | null): AniListMediaListStatus {
  switch (status) {
    case "watching":
      return "CURRENT";
    case "completed":
      return "COMPLETED";
    case "hold":
      return "PAUSED";
    case "dropped":
      return "DROPPED";
    case "plan":
    default:
      return "PLANNING";
  }
}

export function mapMalStatusToLocal(raw: string | null | undefined): ListStatus | null {
  const normalized = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "_");
  switch (normalized) {
    case "watching":
    case "1":
      return "watching";
    case "completed":
    case "2":
      return "completed";
    case "on_hold":
    case "onhold":
    case "hold":
    case "paused":
    case "3":
      return "hold";
    case "dropped":
    case "4":
      return "dropped";
    case "plan_to_watch":
    case "plantowatch":
    case "planning":
    case "plan":
    case "6":
      return "plan";
    default:
      return null;
  }
}

export function mapLocalStatusToMal(status: ListStatus | null): string {
  switch (status) {
    case "watching":
      return "watching";
    case "completed":
      return "completed";
    case "hold":
      return "on_hold";
    case "dropped":
      return "dropped";
    case "plan":
    default:
      return "plan_to_watch";
  }
}

export function normalizeScoreToTen(score: number | null | undefined): number | null {
  if (typeof score !== "number" || !Number.isFinite(score) || score <= 0) return null;
  const scaled = score > 10 ? score / 10 : score;
  return Math.min(10, Math.max(1, Math.round(scaled)));
}

export function mapAniListPublicEntries(
  entries: readonly AniListPublicListEntry[]
): ImportedLibraryItem[] {
  const result: ImportedLibraryItem[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || !Number.isFinite(entry.aniListId) || entry.aniListId <= 0) continue;
    result.push({
      id: `al-${Math.floor(entry.aniListId)}`,
      source: "anilist",
      title: entry.title || `Anime #${entry.aniListId}`,
      cover: entry.cover ?? null,
      aniListId: Math.floor(entry.aniListId),
      malId: entry.malId && entry.malId > 0 ? Math.floor(entry.malId) : null,
      status: mapAniListStatusToLocal(entry.status),
      progress: Math.max(0, Math.floor(entry.progress || 0)),
      totalEpisodes: entry.episodes ?? null,
      rating: normalizeScoreToTen(entry.score),
      rewatches: Math.max(0, Math.floor(entry.repeat || 0)),
    });
  }
  return result;
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number(dec);
      return Number.isFinite(code) ? String.fromCharCode(code) : "";
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCharCode(code) : "";
    })
    .replace(/&amp;/g, "&")
    .trim();
}

function readXmlTag(block: string, tag: string): string {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
  const match = block.match(re);
  return match ? decodeXmlEntities(match[1]) : "";
}

function parsePositiveInt(raw: string): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Parse a MyAnimeList XML export string into normalized ImportedLibraryItem[].
 * Works identically in Node unit tests and Chrome 64+ WebViews.
 */
export function parseMalXmlExport(xmlText: string): ImportedLibraryItem[] {
  if (typeof xmlText !== "string" || !xmlText.trim()) {
    throw new Error("MAL XML content is empty.");
  }

  const animeBlocks = xmlText.match(/<anime\b[^>]*>[\s\S]*?<\/anime>/gi);
  if (!animeBlocks || animeBlocks.length === 0) {
    throw new Error("No <anime> entries found in MAL XML export.");
  }

  const deduped = new Map<number, ImportedLibraryItem>();
  for (let i = 0; i < animeBlocks.length; i += 1) {
    const block = animeBlocks[i];
    const malId = parsePositiveInt(readXmlTag(block, "series_animedb_id"));
    if (!malId) continue;

    const title = readXmlTag(block, "series_title") || `MAL #${malId}`;
    const totalEpisodes = parsePositiveInt(readXmlTag(block, "series_episodes")) || null;
    const progress = parsePositiveInt(readXmlTag(block, "my_watched_episodes"));
    const rawScore = Number(readXmlTag(block, "my_score"));
    const status = mapMalStatusToLocal(readXmlTag(block, "my_status"));
    const rewatches = parsePositiveInt(readXmlTag(block, "my_times_watched"));

    deduped.set(malId, {
      id: `mal-${malId}`,
      source: "mal",
      title,
      cover: null,
      aniListId: null,
      malId,
      status,
      progress,
      totalEpisodes,
      rating: normalizeScoreToTen(rawScore),
      rewatches,
    });
  }

  if (deduped.size === 0) {
    throw new Error("MAL XML did not contain any valid anime entries with series_animedb_id.");
  }

  return Array.from(deduped.values());
}

/**
 * Read a user-selected `.xml` or `.xml.gz` File into plain XML text.
 */
export async function readMalExportFile(file: File): Promise<string> {
  const lowerName = (file.name || "").toLowerCase();
  const isGzip =
    lowerName.endsWith(".gz") ||
    file.type === "application/gzip" ||
    file.type === "application/x-gzip";

  if (!isGzip) {
    return await file.text();
  }

  const DecompCtor = (
    globalThis as unknown as {
      DecompressionStream?: new (format: string) => TransformStream<Uint8Array, Uint8Array>;
    }
  ).DecompressionStream;

  if (typeof DecompCtor !== "function") {
    throw new Error(
      "This browser cannot decompress .xml.gz directly. Extract the .xml file first and upload it."
    );
  }

  const ds = new DecompCtor("gzip");
  const decompressedStream = file.stream().pipeThrough(ds as TransformStream<Uint8Array, Uint8Array>);
  const response = new Response(decompressedStream);
  return await response.text();
}

/** Fetch and map a public AniList user's anime library (zero OAuth). */
export async function fetchAniListPublicImport(
  username: string,
  fetchImpl?: typeof fetch
): Promise<ImportedLibraryItem[]> {
  const raw = await fetchAniListPublicList(username, { fetchImpl });
  return mapAniListPublicEntries(raw);
}

/**
 * Build a non-destructive preview of how imported items will merge against
 * the user's current local library.
 */
export function buildImportPreview(
  source: "anilist" | "mal",
  items: readonly ImportedLibraryItem[],
  existingEntries: Record<string, ListEntry>,
  strategy: ImportMergeStrategy = "merge"
): LibraryImportPreview {
  let newCount = 0;
  let updateCount = 0;
  let unchangedCount = 0;
  const byStatus: Record<ListStatus, number> = {
    watching: 0,
    completed: 0,
    plan: 0,
    hold: 0,
    dropped: 0,
  };

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item.status) {
      byStatus[item.status] += 1;
    }
    const prev = existingEntries[item.id];
    if (!prev) {
      newCount += 1;
    } else if (strategy === "keep-existing") {
      unchangedCount += 1;
    } else if (strategy === "overwrite") {
      updateCount += 1;
    } else {
      const wouldChange =
        (prev.status === null && item.status !== null) ||
        (prev.rating === null && item.rating !== null) ||
        item.progress > (prev.progress ?? 0) ||
        item.rewatches > (prev.rewatches ?? 0) ||
        (!prev.aniListId && Boolean(item.aniListId)) ||
        (!prev.malId && Boolean(item.malId));
      if (wouldChange) updateCount += 1;
      else unchangedCount += 1;
    }
  }

  return {
    source,
    total: items.length,
    newCount,
    updateCount,
    unchangedCount,
    byStatus,
    sample: items.slice(0, 6),
    items: [...items],
  };
}

/** Apply imported library entries into `useUserList` using the chosen strategy. */
export function applyLibraryImport(
  items: readonly ImportedLibraryItem[],
  strategy: ImportMergeStrategy = "merge"
): { added: number; updated: number; skipped: number } {
  const payload: BulkImportEntryInput[] = items.map((item) => ({
    id: item.id,
    status: item.status,
    rating: item.rating,
    progress: item.progress,
    rewatches: item.rewatches,
    aniListId: item.aniListId,
    malId: item.malId,
  }));
  return useUserList.getState().bulkImportEntries(payload, strategy);
}
