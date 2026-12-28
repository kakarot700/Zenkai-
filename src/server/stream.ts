// ─────────────────────────────────────────────────────────────
//  Otaku "anime server" — streaming layer
//
//  19 routes across 10 independent engines, keyed by external ids. Names are
//  not options: several routes are the same engine wearing another domain, or
//  the same engine addressed by another id space, which is why every entry
//  carries a `family` and the picker groups by it.
//
//  MAL-keyed routes are listed first, then AniList-keyed.
// ─────────────────────────────────────────────────────────────

import { deviceStorage } from "@/lib/deviceStorage";
import { canonicalId } from "@/lib/catalogIds";
import {
  ENGINE_TELEMETRY_STALE_MS,
  isEngineCoolingDown,
  readEngineTelemetry,
  scoreEngine,
  type EngineTelemetryMap,
} from "@/lib/autoServer";
import type { StreamLang } from "./streamTypes.js";
export type { StreamLang } from "./streamTypes.js";

export interface StreamServer {
  id: string;
  label: string;
  langs: StreamLang[];
  /**
   * The catalogue engine behind the player. Entries that share a family are
   * the same source wearing another domain, or the same source addressed by
   * another id space — so a list of names is not a list of options.
   */
  family: string;
  /** which external id this route has to be given */
  keyed: "mal" | "anilist";
  /** True when the player posts postMessage playback events (time/complete/error).
   *  Auto-pilot uses this to detect silently-dead embeds via a watchdog timer. */
  signals: boolean;
  build: (ids: { malId: number | null; aniListId: number | null }, ep: number | string, lang: StreamLang) => string | null;
}

export const STREAM_SERVERS: StreamServer[] = [
  // ── MAL-keyed servers ──────────────────────────────────────
  {
    id: "megaplay",
    label: "MegaPlay HD",
    langs: ["sub", "dub"],
    family: "megaplay",
    keyed: "mal",
    signals: true,
    build: ({ malId }, ep, lang) =>
      malId ? `https://megaplay.buzz/stream/mal/${malId}/${ep}/${lang}` : null,
  },
  {
    id: "megavid",
    label: "MegaVid",
    langs: ["sub", "dub"],
    family: "megaplay",
    keyed: "mal",
    signals: true,
    build: ({ malId }, ep, lang) =>
      malId ? `https://megavid.buzz/mal/${malId}/${ep}/${lang}` : null,
  },
  {
    id: "megaplay-mirror",
    label: "MegaPlay Mirror",
    langs: ["sub", "dub"],
    family: "megaplay",
    keyed: "mal",
    signals: true,
    build: ({ malId }, ep, lang) =>
      malId ? `https://ani.megaplay.su/mal/${malId}/${ep}/${lang}` : null,
  },
  {
    id: "zoko",
    label: "Zokoanime",
    langs: ["sub", "dub"],
    family: "zoko",
    keyed: "mal",
    signals: true,
    build: ({ malId }, ep, lang) =>
      malId ? `https://zokoanime.video/stream/mal/${malId}/${ep}/${lang}?autoplay=0` : null,
  },
  {
    id: "vidhawk",
    label: "VidHawk Flow",
    langs: ["sub", "dub"],
    family: "vidhawk",
    keyed: "mal",
    signals: true,
    build: ({ malId }, ep, lang) =>
      malId ? `https://vidhawk.buzz/embed/mal/${malId}/${ep}/${lang}?server=flow` : null,
  },
  {
    id: "tryembed-mal",
    label: "TryEmbed MAL",
    langs: ["sub", "dub"],
    family: "tryembed",
    keyed: "mal",
    signals: true,
    build: ({ malId }, ep, lang) =>
      malId
        ? `https://tryembed.us.cc/embed/anime/mal/${malId}/${ep}/${lang}?autoNext=false`
        : null,
  },
  {
    id: "babastream",
    label: "BabaStream",
    langs: ["sub", "dub"],
    family: "babastream",
    keyed: "mal",
    signals: false,
    build: ({ malId }, ep, lang) =>
      malId ? `https://babastream.top/embed/${malId}/${ep}/${lang}` : null,
  },

  // ── AniList-keyed servers ──────────────────────────────────
  {
    id: "megaplay-ani",
    label: "MegaPlay AniList",
    langs: ["sub", "dub"],
    family: "megaplay",
    keyed: "anilist",
    signals: true,
    build: ({ aniListId }, ep, lang) =>
      aniListId ? `https://megaplay.buzz/stream/ani/${aniListId}/${ep}/${lang}` : null,
  },
  {
    id: "megavid-ani",
    label: "MegaVid AniList",
    langs: ["sub", "dub"],
    family: "megaplay",
    keyed: "anilist",
    signals: true,
    build: ({ aniListId }, ep, lang) =>
      aniListId ? `https://megavid.buzz/ani/${aniListId}/${ep}/${lang}` : null,
  },
  {
    id: "zoko-ani",
    label: "Zoko AniList",
    langs: ["sub", "dub"],
    family: "zoko",
    keyed: "anilist",
    signals: true,
    build: ({ aniListId }, ep, lang) =>
      aniListId
        ? `https://zokoanime.video/stream/anilist/${aniListId}/${ep}/${lang}?autoplay=0`
        : null,
  },
  {
    id: "vidhawk-ani",
    label: "VidHawk Zuri",
    langs: ["sub", "dub"],
    family: "vidhawk",
    keyed: "anilist",
    signals: true,
    build: ({ aniListId }, ep, lang) =>
      aniListId
        ? `https://vidhawk.buzz/embed/ani/${aniListId}/${ep}/${lang}?server=zuri`
        : null,
  },
  {
    id: "tryembed",
    label: "TryEmbed",
    langs: ["sub", "dub"],
    family: "tryembed",
    keyed: "anilist",
    signals: true,
    build: ({ aniListId }, ep, lang) =>
      aniListId
        ? `https://tryembed.us.cc/embed/anime/${aniListId}/${ep}/${lang}?autoNext=false`
        : null,
  },
  {
    id: "aniembed",
    label: "AniEmbed",
    langs: ["sub", "dub"],
    family: "aniembed",
    keyed: "anilist",
    signals: false,
    build: ({ aniListId }, ep, lang) =>
      aniListId ? `https://aniembed.se/e/${aniListId}/${ep}?lang=${lang}` : null,
  },
  {
    id: "xxiku",
    label: "XXIKU",
    langs: ["sub", "dub"],
    family: "xxiku",
    keyed: "anilist",
    signals: true,
    build: ({ aniListId }, ep, lang) =>
      aniListId ? `https://player.xxiku.com/embed/anime/${aniListId}/${ep}/${lang}` : null,
  },
  {
    id: "xxiku-mal",
    label: "XXIKU MAL",
    langs: ["sub", "dub"],
    family: "xxiku",
    keyed: "mal",
    signals: true,
    build: ({ malId }, ep, lang) =>
      malId ? `https://player.xxiku.com/embed/anime/mal/${malId}/${ep}/${lang}` : null,
  },
  {
    id: "kuroko",
    label: "Kuroko",
    langs: ["sub", "dub"],
    family: "kuroko",
    keyed: "anilist",
    signals: false,
    build: ({ aniListId }, ep, lang) =>
      aniListId ? `https://kuroko.cc/embed/ani/${aniListId}/${ep}/${lang}` : null,
  },
  {
    id: "vidnest-animepahe",
    label: "VidNest Pahe",
    langs: ["sub", "dub"],
    family: "vidnest",
    keyed: "anilist",
    signals: false,
    build: ({ aniListId }, ep, lang) =>
      aniListId ? `https://vidnest.fun/animepahe/${aniListId}/${ep}/${lang}` : null,
  },
  {
    id: "vidnest",
    label: "VidNest",
    langs: ["sub", "dub"],
    family: "vidnest",
    keyed: "anilist",
    signals: false,
    build: ({ aniListId }, ep, lang) =>
      aniListId ? `https://vidnest.fun/anime/${aniListId}/${ep}/${lang}` : null,
  },
  {
    id: "vidy",
    label: "Vidy",
    langs: ["sub"],
    family: "vidy",
    keyed: "anilist",
    signals: true,
    build: ({ aniListId }, ep) =>
      aniListId ? `https://www.vidy.st/anime/${aniListId}/${ep}?nextEpisode=true` : null,
  },
];

/** What each family is called when a row needs to say who it really is. */
export const FAMILY_LABELS: Record<string, string> = {
  megaplay: "MegaPlay",
  zoko: "Zokoanime",
  vidhawk: "VidHawk",
  tryembed: "TryEmbed",
  babastream: "BabaStream",
  aniembed: "AniEmbed",
  vidnest: "VidNest",
  kuroko: "Kuroko",
  xxiku: "XXIKU",
  vidy: "Vidy",
};

export const familyLabel = (family: string): string => FAMILY_LABELS[family] ?? family;

/**
 * The entries that can actually play this episode, in the order they are
 * listed. A route whose catalogue id the show does not have can never work
 * here, so it is not offered at all rather than shown greyed out — the list
 * then answers "which sources does this episode have?" instead of "how many
 * names do we know?".
 */
export function availableServers(
  ids: { malId: number | null; aniListId: number | null },
  ep: number | string | null,
  lang: StreamLang
): StreamServer[] {
  if (ep === null) return [];
  return STREAM_SERVERS.filter(
    (server) => server.langs.includes(lang) && Boolean(server.build(ids, ep, lang))
  );
}

/**
 * The order the automatic choice walks through: the one in use stays put while
 * it is still working, then the fastest reachable source, then the ones nobody
 * has measured yet, and — last, because a cross-origin ping is not a promise —
 * the sources the probe could not reach. Anything already tried is not offered
 * again for this episode.
 */
export function rankServers(options: {
  capable: StreamServer[];
  health?: ServerHealth[];
  telemetry?: EngineTelemetryMap;
  failed: string[];
  /** the source in use, kept while it is still eligible */
  remember?: string | null;
  now?: number;
}): StreamServer[] {
  const now = options.now ?? Date.now();
  const telemetry = options.telemetry ?? readEngineTelemetry();
  const healthList = options.health ?? [];
  const healthOf = (id: string) => healthList.find((row) => row.id === id);
  /* A second door into a house with no episode is still the wrong house: the
     engines an episode has already failed on are tried last. */
  const spent = new Set(
    options.failed
      .map((id) => options.capable.find((server) => server.id === id)?.family)
      .filter((family): family is string => Boolean(family))
  );
  const score = (server: StreamServer) => {
    const stats = telemetry[server.id];
    const hasFreshTelemetry = Boolean(stats && now - stats.lastUsedAt <= ENGINE_TELEMETRY_STALE_MS);
    let healthScore: number;
    if (hasFreshTelemetry && stats) {
      const unhealthy =
        isEngineCoolingDown(stats, now) || (stats.successes === 0 && stats.failures > 0);
      const ewmaScore = scoreEngine(server.id, stats, now);
      healthScore = unhealthy
        ? 10_000_000 + Math.max(0, 500 - ewmaScore)
        : Math.max(0, 10_000 - ewmaScore);
    } else {
      const found = healthOf(server.id);
      const priorTieBreak = scoreEngine(server.id, undefined, now);
      healthScore = !found
        ? 1_000_000 - priorTieBreak
        : found.ok
          ? (found.latency ?? 5_000)
          : 10_000_000;
    }
    // Behind unmeasured sources, ahead of ones known to be failing or cooling down.
    return healthScore + (spent.has(server.family) ? 2_000_000 : 0);
  };
  const ranked = options.capable
    .filter((server) => !options.failed.includes(server.id))
    .sort((a, b) => score(a) - score(b));
  const remembered = ranked.findIndex((server) => server.id === options.remember);
  if (remembered > 0) ranked.unshift(...ranked.splice(remembered, 1));
  return ranked;
}

export interface ServerGroup {
  family: string;
  label: string;
  /** the routes of this engine that can play the episode */
  servers: StreamServer[];
}

/**
 * One row per engine. Five entries of MegaPlay are one choice wearing five
 * names, so the picker asks "which player?" and lets the app pick the healthiest
 * mirror of it, instead of asking the person to compare domain names.
 */
export function groupByFamily(servers: StreamServer[]): ServerGroup[] {
  const groups: ServerGroup[] = [];
  const index = new Map<string, ServerGroup>();
  for (const server of servers) {
    let group = index.get(server.family);
    if (!group) {
      group = { family: server.family, label: familyLabel(server.family), servers: [] };
      index.set(server.family, group);
      groups.push(group);
    }
    group.servers.push(server);
  }
  return groups;
}

/** How many offered entries are the same engine as this one. */
export function mirrorsOf(
  server: StreamServer,
  offered: StreamServer[]
): number {
  return offered.filter((entry) => entry.family === server.family).length;
}

export const getServer = (id: string): StreamServer =>
  STREAM_SERVERS.find((s) => s.id === id) ?? STREAM_SERVERS[0];

const SERVER_KEY = "otaku-server";
const AUTONEXT_KEY = "otaku-autonext";

export function getPreferredServer(): string {
  try {
    return localStorage.getItem(SERVER_KEY) ?? "auto";
  } catch {
    return "auto";
  }
}

export function savePreferredServer(id: string): void {
  try {
    localStorage.setItem(SERVER_KEY, id);
  } catch {
    /* ignore */
  }
}

/** How long the "Up next" card waits before it advances on its own. */
export const UP_NEXT_MS = 7000;

export function getAutoNext(): boolean {
  try {
    return localStorage.getItem(AUTONEXT_KEY) !== "0";
  } catch {
    return true;
  }
}

export function saveAutoNext(on: boolean): void {
  try {
    localStorage.setItem(AUTONEXT_KEY, on ? "1" : "0");
  } catch {
    /* ignore */
  }
}

// ── Runtime EWMA server health (no opaque no-cors probing) ──
export interface ServerHealth {
  id: string;
  latency: number | null; // ms, null = unreachable / unmeasured
  ok: boolean;
  measured?: boolean;
}

/** Derive ServerHealth rows directly from runtime EWMA telemetry. */
export function serverHealthFromTelemetry(
  servers: StreamServer[] = STREAM_SERVERS,
  telemetry: EngineTelemetryMap = readEngineTelemetry(),
  now = Date.now()
): ServerHealth[] {
  const rows: ServerHealth[] = [];
  for (const server of servers) {
    const stats = telemetry[server.id];
    if (!stats || now - stats.lastUsedAt > ENGINE_TELEMETRY_STALE_MS) continue;
    const ok =
      stats.successes > 0 &&
      !isEngineCoolingDown(stats, now) &&
      stats.consecutiveFailures < 2;
    rows.push({
      id: server.id,
      latency: stats.successes > 0 ? stats.ewmaMs : null,
      ok,
      measured: true,
    });
  }
  return rows.sort((a, b) => {
    if (a.ok !== b.ok) return a.ok ? -1 : 1;
    return (a.latency ?? Infinity) - (b.latency ?? Infinity);
  });
}

/**
 * Verify a server URL only via readable CORS responses — opaque `no-cors`
 * responses are never treated as healthy because 403/404/5xx/challenge pages
 * all appear opaque in browsers.
 */
export function pingServer(
  server: StreamServer,
  ids: { malId: number | null; aniListId: number | null },
  ep: number | string,
  lang: StreamLang,
  timeoutMs = 6000
): Promise<ServerHealth> {
  const url = server.build(ids, ep, lang);
  if (!url) return Promise.resolve({ id: server.id, latency: null, ok: false });
  const started = performance.now();
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { mode: "cors", signal: controller.signal, cache: "no-store" })
    .then((response) => {
      const ok = response.type !== "opaque" && response.ok;
      return {
        id: server.id,
        latency: ok ? Math.round(performance.now() - started) : null,
        ok,
      };
    })
    .catch(() => ({ id: server.id, latency: null, ok: false }))
    .finally(() => window.clearTimeout(timer));
}

/** Return runtime EWMA health for servers supporting this language (zero synthetic pings). */
export async function probeServers(
  ids: { malId: number | null; aniListId: number | null },
  ep: number | string,
  lang: StreamLang
): Promise<ServerHealth[]> {
  const candidates = availableServers(ids, ep, lang);
  return serverHealthFromTelemetry(candidates, readEngineTelemetry());
}

// ── Continue watching (client-side persistence) ──────────────

export interface WatchProgress {
  id: string; // allanime _id
  malId: number | null;
  title: string;
  poster: string | null;
  ep: number;
  lang: StreamLang;
  updatedAt: number;
}

const LEGACY_CW_KEY = "otaku-cw";
const HISTORY_KEY = "otaku-watch-history";

function notifyWatchHistoryChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("zenkai:watch-history-updated"));
  }
}

export function getWatchHistory(): WatchProgress[] {
  try {
    const raw = deviceStorage.getItem(HISTORY_KEY) ?? deviceStorage.getItem(LEGACY_CW_KEY);
    const list: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(list)) return [];
    const seen = new Set<string>();
    return list
      .filter(
        (p): p is WatchProgress =>
          p &&
          typeof p.id === "string" &&
          typeof p.title === "string" &&
          Number.isFinite(p.ep) &&
          Number.isFinite(p.updatedAt) &&
          (p.lang === "sub" || p.lang === "dub")
      )
      .map((p) => ({ ...p, id: canonicalId(p.id) }))
      .filter((p) => {
        const key = `${p.id}:${p.ep}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  } catch {
    return [];
  }
}

/** Continue Watching is a series-level view, not the source of episode history. */
export function getWatchProgress(): WatchProgress[] {
  const bySeries = new Map<string, WatchProgress>();
  for (const item of getWatchHistory()) {
    if (!bySeries.has(item.id)) bySeries.set(item.id, item);
    if (bySeries.size >= 20) break;
  }
  return [...bySeries.values()];
}

/**
 * Pure Continue Watching merge:
 * - Switching servers or toggling SUB <-> DUB on an episode that is already
 *   recorded preserves the existing Continue Watching entry, timestamp, and
 *   list order without creating duplicate entries or losing progress.
 * - Watching a new episode moves the series cleanly to the front.
 */
export function mergeWatchProgressList(
  history: WatchProgress[],
  item: Omit<WatchProgress, "updatedAt">,
  now = Date.now(),
  options: { refreshTimestamp?: boolean } = {}
): WatchProgress[] {
  const id = canonicalId(item.id);
  const existingIdx = history.findIndex((p) => p.id === id && p.ep === item.ep);
  if (existingIdx !== -1) {
    const existing = history[existingIdx];
    const updated: WatchProgress = {
      ...existing,
      malId: item.malId ?? existing.malId,
      title: item.title || existing.title,
      poster: item.poster ?? existing.poster,
      // Keep original updatedAt & list order on server / SUB<->DUB toggles;
      // refresh timestamp on explicit rewatch after an episode ended.
      updatedAt: options.refreshTimestamp ? now : existing.updatedAt,
    };
    if (options.refreshTimestamp) {
      return [updated, ...history.filter((_, idx) => idx !== existingIdx)];
    }
    return history.map((entry, idx) => (idx === existingIdx ? updated : entry));
  }
  return [{ ...item, id, updatedAt: now }, ...history.slice(0, 499)];
}

export function saveWatchProgress(
  item: Omit<WatchProgress, "updatedAt">,
  options?: { refreshTimestamp?: boolean }
): void {
  const next = mergeWatchProgressList(getWatchHistory(), item, Date.now(), options);
  deviceStorage.setItem(HISTORY_KEY, JSON.stringify(next));
  notifyWatchHistoryChanged();
}

/** Replace the local history with a validated cloud snapshot after account sign-in. */
export function restoreWatchHistory(items: WatchProgress[]): void {
  const seen = new Set<string>();
  const safe = (Array.isArray(items) ? items : [])
    .filter((item) =>
      item &&
      typeof item.id === "string" &&
      typeof item.title === "string" &&
      Number.isFinite(item.ep) &&
      Number.isFinite(item.updatedAt) &&
      (item.lang === "sub" || item.lang === "dub")
    )
    .map((item) => ({ ...item, id: canonicalId(item.id) }))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .filter((item) => {
      const key = `${item.id}:${item.ep}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 500);
  deviceStorage.setItem(HISTORY_KEY, JSON.stringify(safe));
  deviceStorage.removeItem(LEGACY_CW_KEY);
  notifyWatchHistoryChanged();
}

export function clearWatchHistory(): void {
  deviceStorage.removeItem(LEGACY_CW_KEY);
  deviceStorage.removeItem(HISTORY_KEY);
  notifyWatchHistoryChanged();
}
