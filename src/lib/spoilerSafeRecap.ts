// ─────────────────────────────────────────────────────────────
//  Wave 2B Track 3 — Spoiler-Safe "Previously On…" Auto-Recap &
//  Pause-Time "Who Is That?" Cast Sheet
//
//  STRICT SPOILER INVARIANT:
//  Every recap entry, plot event, character appearance, alias, status,
//  faction, role, and relationship is strictly filtered to
//  `episode <= currentEpisode` (with `firstSeenEpisode <= currentEpisode`
//  and all progressive facts capped at `<= currentEpisode`).
//  Future-episode titles, deaths, betrayals, affiliations, or character
//  entries are NEVER leaked.
// ─────────────────────────────────────────────────────────────

import type { EpisodeCanonType } from "@/lib/canonRouter";

export type CharacterStatus = "alive" | "injured" | "missing" | "deceased" | "unknown";

export interface EpisodeKeyEvent {
  /** Episode in which this event occurs (must be <= currentEpisode to be surfaced). */
  episode: number;
  text: string;
  importance: "major" | "minor";
}

export interface EpisodePlotBeat {
  episode: number;
  title: string;
  summary: string;
  keyEvents: EpisodeKeyEvent[];
  canonType?: EpisodeCanonType;
  arcName?: string;
}

export interface CharacterMilestone {
  /** Episode when this status/faction/role/alias/note becomes known to the viewer. */
  episode: number;
  status?: CharacterStatus;
  faction?: string;
  role?: string;
  alias?: string;
  note?: string;
}

export interface CharacterRelationship {
  targetCharacterId: string;
  label: string;
  /** Episode when this relationship is first revealed to the viewer. */
  revealedEpisode: number;
}

export interface SeriesCharacterRecord {
  id: string;
  name: string;
  nativeName?: string;
  imageUrl?: string;
  firstSeenEpisode: number;
  appearedInEpisodes: number[];
  baseDescription: string;
  milestones: CharacterMilestone[];
  relationships?: CharacterRelationship[];
}

export interface SpoilerSafeSeriesData {
  seriesId: string;
  seriesTitle: string;
  episodes: EpisodePlotBeat[];
  characters: SeriesCharacterRecord[];
}

// ── "Previously On…" Auto-Recap ──────────────────────────────

export interface PreviouslyOnOptions {
  /** Maximum number of preceding episodes to include (default: 3). */
  lookbackEpisodes?: number;
  /** Prioritize canon/mixed episodes over filler when selecting beats (default: true). */
  preferCanon?: boolean;
  /** Maximum number of key events per episode (default: 3). */
  maxEventsPerEpisode?: number;
}

export interface SpoilerSafeRecapEntry {
  episode: number;
  title: string;
  summary: string;
  arcName?: string;
  canonType?: EpisodeCanonType;
  keyEvents: EpisodeKeyEvent[];
}

export interface PreviouslyOnRecap {
  seriesId: string;
  seriesTitle: string;
  currentEpisode: number;
  /** Highest episode number referenced anywhere in this recap (always <= currentEpisode). */
  maxEpisodeReferenced: number;
  headline: string;
  entries: SpoilerSafeRecapEntry[];
}

function normalizeEpisodeCap(currentEpisode: number): number {
  if (!Number.isFinite(currentEpisode)) return 0;
  return Math.max(0, Math.floor(currentEpisode));
}

/**
 * Strip common anime community spoiler tags (`>!...!<`, `~!...!~`, `[spoiler]...[/spoiler]`)
 * so hidden plot twists cannot leak into recap or discussion previews.
 */
export function stripSpoilerMarkup(text: string): string {
  if (!text) return "";
  return text
    .replace(/>![\s\S]*?!</g, "[spoiler redacted]")
    .replace(/~![\s\S]*?!~/g, "[spoiler redacted]")
    .replace(/\[spoiler[^\]]*\][\s\S]*?\[\/spoiler\]/gi, "[spoiler redacted]");
}

/**
 * Redact mentions of future episodes (`Episode N`, `Ep. N`, `Ep N`, `#N` where `N > currentEpisode`)
 * and strip spoiler markup from arbitrary recap/synopsis text.
 */
export function redactFutureEpisodeMentions(text: string, currentEpisode: number): string {
  const cap = normalizeEpisodeCap(currentEpisode);
  const cleaned = stripSpoilerMarkup(text);
  if (!cleaned || cap <= 0) return cleaned;

  return cleaned.replace(
    /\b(?:episode|ep\.?|e)\s*#?(\d{1,4})\b/gi,
    (match, numStr: string) => {
      const n = Number(numStr);
      if (Number.isFinite(n) && n > cap) {
        return "[upcoming episode]";
      }
      return match;
    }
  );
}

/**
 * Return a spoiler-safe display title for an episode when spoiler-free mode is enabled.
 * For any episode strictly greater than `currentEpisode`, masks the title to `Episode N`.
 */
export function maskNextEpisodeTitle(
  episodeNumber: number,
  rawTitle: string | null | undefined,
  currentEpisode: number,
  spoilerFreeMode: boolean
): string {
  const ep = normalizeEpisodeCap(episodeNumber);
  const cap = normalizeEpisodeCap(currentEpisode);
  const safeFallback = ep > 0 ? `Episode ${ep}` : "Upcoming Episode";
  if (spoilerFreeMode && ep > cap) {
    return safeFallback;
  }
  const trimmed = typeof rawTitle === "string" ? rawTitle.trim() : "";
  if (!trimmed) return safeFallback;
  return spoilerFreeMode ? redactFutureEpisodeMentions(trimmed, cap) : trimmed;
}

export interface EpisodeMetadataLike {
  number: number;
  title?: string | null;
  image?: string | null;
  description?: string | null;
}

/**
 * Mask title, thumbnail, and description for future episodes (`ep.number > currentEpisode`)
 * when spoiler-free mode is enabled.
 */
export function maskEpisodeMetadataForSpoilerFree<T extends EpisodeMetadataLike>(
  ep: T,
  currentEpisode: number,
  spoilerFreeMode: boolean
): T & { spoilerMasked: boolean } {
  const cap = normalizeEpisodeCap(currentEpisode);
  if (!spoilerFreeMode || ep.number <= cap) {
    return { ...ep, spoilerMasked: false };
  }
  return {
    ...ep,
    title: `Episode ${ep.number}`,
    image: null,
    description: null,
    spoilerMasked: true,
  };
}

function isCanonPriority(type: EpisodeCanonType | undefined): boolean {
  return type === undefined || type === "canon" || type === "mixed" || type === "anime-canon";
}

/**
 * Build a concise, strictly spoiler-safe "Previously On…" recap for `currentEpisode`.
 *
 * Only episodes strictly before `currentEpisode` (`episode < currentEpisode`) are
 * eligible, and every nested key event is additionally verified to have
 * `event.episode <= currentEpisode`.
 */
export function buildPreviouslyOnRecap(
  data: SpoilerSafeSeriesData,
  currentEpisode: number,
  options: PreviouslyOnOptions = {}
): PreviouslyOnRecap {
  const cap = normalizeEpisodeCap(currentEpisode);
  const lookback = Math.max(1, Math.floor(options.lookbackEpisodes ?? 3));
  const preferCanon = options.preferCanon !== false;
  const maxEvents = Math.max(1, Math.floor(options.maxEventsPerEpisode ?? 3));

  if (cap <= 1) {
    return {
      seriesId: data.seriesId,
      seriesTitle: data.seriesTitle,
      currentEpisode: cap,
      maxEpisodeReferenced: 0,
      headline:
        cap === 1
          ? `Starting ${data.seriesTitle} — Episode 1`
          : `No prior episodes for ${data.seriesTitle}`,
      entries: [],
    };
  }

  // Strict spoiler barrier: ONLY episodes < cap (and therefore strictly <= cap)
  const eligible = data.episodes
    .filter((ep) => Number.isFinite(ep.episode) && ep.episode >= 1 && ep.episode < cap)
    .sort((a, b) => a.episode - b.episode);

  let selected: EpisodePlotBeat[];
  if (preferCanon) {
    const canonEligible = eligible.filter((ep) => isCanonPriority(ep.canonType));
    if (canonEligible.length >= lookback) {
      selected = canonEligible.slice(canonEligible.length - lookback);
    } else if (canonEligible.length > 0) {
      // Fill remaining slots with most recent non-canon if canon count < lookback
      const canonSet = new Set(canonEligible.map((ep) => ep.episode));
      const extras = eligible
        .filter((ep) => !canonSet.has(ep.episode))
        .slice(-(lookback - canonEligible.length));
      selected = [...canonEligible, ...extras].sort((a, b) => a.episode - b.episode);
    } else {
      selected = eligible.slice(Math.max(0, eligible.length - lookback));
    }
  } else {
    selected = eligible.slice(Math.max(0, eligible.length - lookback));
  }

  let maxRef = 0;
  const entries: SpoilerSafeRecapEntry[] = selected.map((ep) => {
    if (ep.episode > maxRef) maxRef = ep.episode;

    // Double-enforce spoiler cap on every nested key event
    const safeEvents = ep.keyEvents
      .filter((ev) => Number.isFinite(ev.episode) && ev.episode <= cap && ev.episode <= ep.episode)
      .sort((a, b) => {
        if (a.importance !== b.importance) {
          return a.importance === "major" ? -1 : 1;
        }
        return a.episode - b.episode;
      })
      .slice(0, maxEvents)
      .map((ev) => ({
        episode: ev.episode,
        text: redactFutureEpisodeMentions(ev.text, cap),
        importance: ev.importance,
      }));

    return {
      episode: ep.episode,
      title: redactFutureEpisodeMentions(ep.title, cap),
      summary: redactFutureEpisodeMentions(ep.summary, cap),
      arcName: ep.arcName,
      canonType: ep.canonType,
      keyEvents: safeEvents,
    };
  });

  const headline =
    entries.length > 0
      ? `Previously on ${data.seriesTitle} (before Ep ${cap})`
      : `Previously on ${data.seriesTitle}`;

  return {
    seriesId: data.seriesId,
    seriesTitle: data.seriesTitle,
    currentEpisode: cap,
    maxEpisodeReferenced: maxRef,
    headline,
    entries,
  };
}

// ── Pause-Time "Who Is That?" Cast Sheet ─────────────────────

export interface WhoIsThatOptions {
  /** How many episodes back count as "recently seen" for relevance boosting (default: 3). */
  recentWindowEpisodes?: number;
  /** Maximum characters to return (default: 24). */
  limit?: number;
}

export interface SpoilerSafeRelationship {
  targetCharacterId: string;
  targetName: string;
  label: string;
  revealedEpisode: number;
}

export interface SpoilerSafeCharacterCard {
  id: string;
  name: string;
  nativeName?: string;
  imageUrl?: string;
  firstSeenEpisode: number;
  lastSeenEpisode: number;
  appearancesUpToCurrent: number;
  inCurrentEpisode: boolean;
  recentlySeen: boolean;
  description: string;
  status: CharacterStatus;
  faction: string | null;
  role: string | null;
  aliases: string[];
  notes: string[];
  relationships: SpoilerSafeRelationship[];
}

export interface WhoIsThatCastSheet {
  seriesId: string;
  seriesTitle: string;
  currentEpisode: number;
  /** Highest episode number referenced anywhere in this cast sheet (always <= currentEpisode). */
  maxEpisodeReferenced: number;
  characters: SpoilerSafeCharacterCard[];
}

/**
 * Build a pause-time "Who Is That?" cast sheet strictly capped at `currentEpisode`.
 *
 * Enforces:
 *  - `character.firstSeenEpisode <= currentEpisode`
 *  - `appearedInEpisodes` filtered to `<= currentEpisode`
 *  - `status`, `faction`, `role`, `aliases`, `notes` derived ONLY from milestones
 *    with `milestone.episode <= currentEpisode`
 *  - `relationships` filtered to `revealedEpisode <= currentEpisode` AND target
 *    character also debuted at `<= currentEpisode`
 */
export function buildWhoIsThatCastSheet(
  data: SpoilerSafeSeriesData,
  currentEpisode: number,
  options: WhoIsThatOptions = {}
): WhoIsThatCastSheet {
  const cap = normalizeEpisodeCap(currentEpisode);
  const recentWindow = Math.max(1, Math.floor(options.recentWindowEpisodes ?? 3));
  const limit = Math.max(1, Math.floor(options.limit ?? 24));

  if (cap < 1) {
    return {
      seriesId: data.seriesId,
      seriesTitle: data.seriesTitle,
      currentEpisode: cap,
      maxEpisodeReferenced: 0,
      characters: [],
    };
  }

  // First pass: index only characters who have debuted on or before `cap`
  const knownCharactersById = new Map<string, SeriesCharacterRecord>();
  for (let i = 0; i < data.characters.length; i += 1) {
    const ch = data.characters[i];
    if (Number.isFinite(ch.firstSeenEpisode) && ch.firstSeenEpisode >= 1 && ch.firstSeenEpisode <= cap) {
      knownCharactersById.set(ch.id, ch);
    }
  }

  let maxRef = 0;
  const cards: SpoilerSafeCharacterCard[] = [];

  for (const ch of knownCharactersById.values()) {
    const safeAppearances = ch.appearedInEpisodes
      .filter((ep) => Number.isFinite(ep) && ep >= 1 && ep <= cap)
      .sort((a, b) => a - b);

    // Ensure debut episode is represented in safe appearances
    if (!safeAppearances.includes(ch.firstSeenEpisode)) {
      safeAppearances.unshift(ch.firstSeenEpisode);
      safeAppearances.sort((a, b) => a - b);
    }

    const lastSeenEpisode = safeAppearances[safeAppearances.length - 1];
    if (lastSeenEpisode > maxRef) maxRef = lastSeenEpisode;

    const inCurrentEpisode = safeAppearances.includes(cap);
    const recentlySeen =
      !inCurrentEpisode && lastSeenEpisode >= Math.max(1, cap - recentWindow);

    // Filter milestones strictly to `episode <= cap` and sort chronologically
    const safeMilestones = ch.milestones
      .filter((m) => Number.isFinite(m.episode) && m.episode >= 1 && m.episode <= cap)
      .sort((a, b) => a.episode - b.episode);

    let status: CharacterStatus = "alive";
    let faction: string | null = null;
    let role: string | null = null;
    const aliases: string[] = [];
    const notes: string[] = [];

    for (let i = 0; i < safeMilestones.length; i += 1) {
      const m = safeMilestones[i];
      if (m.episode > maxRef) maxRef = m.episode;
      if (m.status) status = m.status;
      if (m.faction !== undefined) faction = m.faction;
      if (m.role !== undefined) role = m.role;
      if (m.alias && !aliases.includes(m.alias)) aliases.push(m.alias);
      if (m.note) notes.push(m.note);
    }

    // Filter relationships strictly to `revealedEpisode <= cap` AND known target character
    const relationships: SpoilerSafeRelationship[] = [];
    const rawRels = ch.relationships ?? [];
    for (let i = 0; i < rawRels.length; i += 1) {
      const rel = rawRels[i];
      if (!Number.isFinite(rel.revealedEpisode) || rel.revealedEpisode > cap) continue;
      const target = knownCharactersById.get(rel.targetCharacterId);
      if (!target) continue;
      if (rel.revealedEpisode > maxRef) maxRef = rel.revealedEpisode;
      relationships.push({
        targetCharacterId: rel.targetCharacterId,
        targetName: target.name,
        label: rel.label,
        revealedEpisode: rel.revealedEpisode,
      });
    }

    const description =
      notes.length > 0 ? `${ch.baseDescription} ${notes[notes.length - 1]}` : ch.baseDescription;

    cards.push({
      id: ch.id,
      name: ch.name,
      nativeName: ch.nativeName,
      imageUrl: ch.imageUrl,
      firstSeenEpisode: ch.firstSeenEpisode,
      lastSeenEpisode,
      appearancesUpToCurrent: safeAppearances.length,
      inCurrentEpisode,
      recentlySeen,
      description,
      status,
      faction,
      role,
      aliases,
      notes,
      relationships,
    });
  }

  // Sort by pause-time relevance:
  // 1. Appearing in currentEpisode
  // 2. Recently seen (within recentWindowEpisodes)
  // 3. More recent lastSeenEpisode
  // 4. Higher appearance count up to currentEpisode
  // 5. Earlier debut episode
  cards.sort((a, b) => {
    if (a.inCurrentEpisode !== b.inCurrentEpisode) return a.inCurrentEpisode ? -1 : 1;
    if (a.recentlySeen !== b.recentlySeen) return a.recentlySeen ? -1 : 1;
    if (b.lastSeenEpisode !== a.lastSeenEpisode) return b.lastSeenEpisode - a.lastSeenEpisode;
    if (b.appearancesUpToCurrent !== a.appearancesUpToCurrent) {
      return b.appearancesUpToCurrent - a.appearancesUpToCurrent;
    }
    return a.firstSeenEpisode - b.firstSeenEpisode;
  });

  return {
    seriesId: data.seriesId,
    seriesTitle: data.seriesTitle,
    currentEpisode: cap,
    maxEpisodeReferenced: maxRef,
    characters: cards.slice(0, limit),
  };
}

export interface CharacterMetadataLike {
  id?: number | string | null;
  name: string;
  native?: string | null;
  role?: string | null;
  image?: string | null;
  va?: {
    name?: string | null;
    language?: string | null;
  } | null;
}

function formatCharacterRoleLabel(rawRole: string | null | undefined): string | undefined {
  if (!rawRole) return undefined;
  const normalized = rawRole.trim().toUpperCase();
  if (!normalized) return undefined;
  if (normalized === "MAIN") return "Main";
  if (normalized === "SUPPORTING") return "Supporting";
  if (normalized === "BACKGROUND") return "Background";
  return rawRole.trim();
}

/**
 * Converts anime character metadata (e.g. AniList characters & voice actors) into
 * strictly spoiler-safe `SeriesCharacterRecord[]`.
 *
 * Only non-spoiler cast metadata (name, native name, portrait, role, VA credit) is
 * included, with spoiler markup stripped and status kept `"unknown"` so no plot
 * developments or alive/deceased outcomes are ever fabricated or leaked.
 */
export function buildSpoilerSafeCharactersFromMetadata(
  characters: readonly CharacterMetadataLike[] | null | undefined,
  currentEpisode: number
): SeriesCharacterRecord[] {
  if (!characters || characters.length === 0) return [];
  const cap = Math.max(1, normalizeEpisodeCap(currentEpisode));
  const seenIds = new Set<string>();
  const records: SeriesCharacterRecord[] = [];

  for (let i = 0; i < characters.length; i += 1) {
    const ch = characters[i];
    if (!ch || typeof ch.name !== "string") continue;
    const cleanName = redactFutureEpisodeMentions(ch.name.trim(), cap);
    if (!cleanName) continue;

    const id =
      ch.id !== undefined && ch.id !== null && String(ch.id).trim()
        ? String(ch.id).trim()
        : `char-${cleanName.toLowerCase().replace(/[^a-z0-9]+/g, "-") || i}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const roleLabel = formatCharacterRoleLabel(ch.role);
    const vaName = ch.va?.name ? stripSpoilerMarkup(ch.va.name.trim()) : "";
    const vaLang = ch.va?.language ? stripSpoilerMarkup(ch.va.language.trim()) : "";
    const baseDescription = vaName
      ? `Voiced by ${vaName}${vaLang ? ` (${vaLang})` : ""}.`
      : roleLabel
        ? `${roleLabel} cast member.`
        : "Series cast member.";

    records.push({
      id,
      name: cleanName,
      nativeName: ch.native ? stripSpoilerMarkup(ch.native.trim()) || undefined : undefined,
      imageUrl: ch.image && typeof ch.image === "string" ? ch.image : undefined,
      firstSeenEpisode: 1,
      appearedInEpisodes: [1],
      baseDescription,
      milestones: [
        {
          episode: 1,
          status: "unknown",
          ...(roleLabel ? { role: roleLabel } : {}),
        },
      ],
    });
  }

  return records;
}

export interface RecapSheetTabState {
  showRecapTab: boolean;
  showCastTab: boolean;
  showSwitcher: boolean;
  defaultTab: "recap" | "cast";
}

/**
 * Determines which Spoiler-Safe Recap & Cast tabs should be rendered so empty
 * tabs (such as a Cast tab with no character metadata) are cleanly hidden/gated.
 */
export function resolveRecapSheetTabs(
  recap: PreviouslyOnRecap,
  castSheet: WhoIsThatCastSheet
): RecapSheetTabState {
  const showRecapTab = recap.entries.length > 0;
  const showCastTab = castSheet.characters.length > 0;
  const showSwitcher = showRecapTab && showCastTab;
  const defaultTab: "recap" | "cast" = showRecapTab ? "recap" : showCastTab ? "cast" : "recap";
  return { showRecapTab, showCastTab, showSwitcher, defaultTab };
}
