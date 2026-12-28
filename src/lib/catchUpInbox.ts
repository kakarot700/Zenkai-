// ─────────────────────────────────────────────────────────────
//  "New Episodes For You" Catch-Up Inbox + RFC 5545 .ics Feed
//
//  Surfaces unwatched newly aired episodes for shows on the user's
//  `watching` shelf, and exports an RFC 5545 compliant `.ics` calendar
//  for upcoming airing episodes of watched/watching shows.
// ─────────────────────────────────────────────────────────────

import { canonicalId } from "@/lib/catalogIds";
import { sameAnime } from "@/lib/notifications";
import { getEntry, listIds, type ListEntry } from "@/lib/userlist";
import type { ShowSummary } from "@/server/allanime";
import type { ScheduleItem } from "@/server/schedule";

export interface CatchUpItem {
  id: string;
  title: string;
  cover: string | null;
  watchedMax: number;
  latestAired: number;
  unwatchedCount: number;
  nextEpisode: number;
  lastAiredAt: number | null;
  nextAiringAt: number | null;
}

export interface CatchUpInput {
  entries: Record<string, ListEntry>;
  watched: Record<string, number[]>;
  shows: Map<string, ShowSummary>;
  schedule: readonly ScheduleItem[];
  nowSec?: number;
}

export function getMaxWatchedEpisode(
  watched: Record<string, number[]>,
  id: string
): number {
  const cid = canonicalId(id);
  const sub = watched[`${cid}:sub`] ?? watched[`${id}:sub`] ?? [];
  const dub = watched[`${cid}:dub`] ?? watched[`${id}:dub`] ?? [];
  let max = 0;
  for (let i = 0; i < sub.length; i += 1) {
    if (sub[i] > max) max = sub[i];
  }
  for (let i = 0; i < dub.length; i += 1) {
    if (dub[i] > max) max = dub[i];
  }
  return max;
}

function matchScheduleSlotsForShow(
  id: string,
  show: ShowSummary | undefined,
  schedule: readonly ScheduleItem[]
): ScheduleItem[] {
  const target = {
    catalogId: id.startsWith("al-") ? null : id,
    aniListId: show?.aniListId ?? (id.startsWith("al-") ? Number(id.slice(3)) || null : null),
    malId: show?.malId ?? null,
    title: show?.name ?? "",
  };
  const matches: ScheduleItem[] = [];
  for (let i = 0; i < schedule.length; i += 1) {
    const slot = schedule[i];
    if (sameAnime(target, slot)) {
      matches.push(slot);
    }
  }
  return matches;
}

export function computeCatchUpItems(input: CatchUpInput): CatchUpItem[] {
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const ids = listIds(input.entries);
  const out: CatchUpItem[] = [];

  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i];
    const entry = getEntry(input.entries, id);
    if (!entry || entry.status !== "watching") continue;

    const show = input.shows.get(id);
    const slots = matchScheduleSlotsForShow(id, show, input.schedule);
    if (!show && slots.length === 0) continue;

    const watchedMax = getMaxWatchedEpisode(input.watched, id);
    let latestAired = 0;
    let lastAiredAt: number | null = null;
    let nextAiringAt: number | null = null;

    for (let j = 0; j < slots.length; j += 1) {
      const slot = slots[j];
      if (slot.airingAt <= nowSec) {
        if (slot.episode > latestAired) {
          latestAired = slot.episode;
          lastAiredAt = slot.airingAt;
        }
      } else {
        if (nextAiringAt === null || slot.airingAt < nextAiringAt) {
          nextAiringAt = slot.airingAt;
        }
        const airedBeforeNext = Math.max(0, slot.episode - 1);
        if (airedBeforeNext > latestAired) {
          latestAired = airedBeforeNext;
        }
      }
    }

    if (show) {
      if (typeof show.nextAiringEpisodeNumber === "number" && show.nextAiringEpisodeNumber > 0) {
        if (typeof show.nextAiringEpisode === "number" && show.nextAiringEpisode <= nowSec) {
          if (show.nextAiringEpisodeNumber > latestAired) {
            latestAired = show.nextAiringEpisodeNumber;
            lastAiredAt = show.nextAiringEpisode;
          }
        } else {
          if (
            typeof show.nextAiringEpisode === "number" &&
            show.nextAiringEpisode > nowSec &&
            (nextAiringAt === null || show.nextAiringEpisode < nextAiringAt)
          ) {
            nextAiringAt = show.nextAiringEpisode;
          }
          const airedFromNext = Math.max(0, show.nextAiringEpisodeNumber - 1);
          if (airedFromNext > latestAired) {
            latestAired = airedFromNext;
          }
        }
      } else if (
        typeof show.episodeCount === "number" &&
        show.episodeCount > 0 &&
        !/upcoming|not yet/i.test(show.status ?? "")
      ) {
        if (show.episodeCount > latestAired) {
          latestAired = show.episodeCount;
        }
      }
    }

    const unwatchedCount = Math.max(0, latestAired - watchedMax);
    if (unwatchedCount <= 0) continue;

    const primarySlot = slots[0];
    out.push({
      id,
      title: show?.name ?? primarySlot?.title ?? id,
      cover: show?.thumbnail ?? primarySlot?.cover ?? null,
      watchedMax,
      latestAired,
      unwatchedCount,
      nextEpisode: watchedMax + 1,
      lastAiredAt,
      nextAiringAt,
    });
  }

  return out.sort((a, b) => {
    const aRecent = a.lastAiredAt ?? 0;
    const bRecent = b.lastAiredAt ?? 0;
    if (aRecent !== bRecent) return bRecent - aRecent;
    if (a.unwatchedCount !== b.unwatchedCount) return b.unwatchedCount - a.unwatchedCount;
    return a.title.localeCompare(b.title);
  });
}

export function totalCatchUpEpisodes(items: readonly CatchUpItem[]): number {
  let sum = 0;
  for (let i = 0; i < items.length; i += 1) {
    sum += items[i].unwatchedCount;
  }
  return sum;
}

/* ── RFC 5545 .ics Calendar Feed Generator ─────────────────── */

function formatIcsUtc(unixSec: number): string {
  const d = new Date(unixSec * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
  );
}

export function escapeIcsText(raw: string): string {
  return raw
    .replace(/\\/g, "\\\\")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,");
}

function foldIcsLine(line: string): string {
  if (line.length <= 75) return line;
  const parts: string[] = [];
  let cursor = 0;
  let first = true;
  while (cursor < line.length) {
    const limit = first ? 75 : 74;
    parts.push((first ? "" : " ") + line.slice(cursor, cursor + limit));
    cursor += limit;
    first = false;
  }
  return parts.join("\r\n");
}

export interface IcsEventCandidate {
  uid: string;
  title: string;
  episode: number;
  airingAt: number;
  durationMin?: number;
}

export function collectWatchingUpcomingEvents(input: {
  entries: Record<string, ListEntry>;
  shows: Map<string, ShowSummary>;
  schedule: readonly ScheduleItem[];
  nowSec?: number;
}): IcsEventCandidate[] {
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const ids = listIds(input.entries);
  const seen = new Set<string>();
  const events: IcsEventCandidate[] = [];

  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i];
    const entry = getEntry(input.entries, id);
    if (!entry || entry.status !== "watching") continue;

    const show = input.shows.get(id);
    const slots = matchScheduleSlotsForShow(id, show, input.schedule);

    let addedFromSchedule = false;
    for (let j = 0; j < slots.length; j += 1) {
      const slot = slots[j];
      if (slot.airingAt <= nowSec) continue;
      const key = `${id}:ep${slot.episode}:${slot.airingAt}`;
      if (seen.has(key)) continue;
      seen.add(key);
      addedFromSchedule = true;
      events.push({
        uid: `zenkai-${id}-ep${slot.episode}-${slot.airingAt}@zenkai.devs.surf`,
        title: show?.name ?? slot.title,
        episode: slot.episode,
        airingAt: slot.airingAt,
        durationMin: 24,
      });
    }

    if (
      !addedFromSchedule &&
      show &&
      typeof show.nextAiringEpisode === "number" &&
      show.nextAiringEpisode > nowSec
    ) {
      const ep = show.nextAiringEpisodeNumber ?? 1;
      const key = `${id}:ep${ep}:${show.nextAiringEpisode}`;
      if (!seen.has(key)) {
        seen.add(key);
        events.push({
          uid: `zenkai-${id}-ep${ep}-${show.nextAiringEpisode}@zenkai.devs.surf`,
          title: show.name,
          episode: ep,
          airingAt: show.nextAiringEpisode,
          durationMin: 24,
        });
      }
    }
  }

  return events.sort((a, b) => a.airingAt - b.airingAt);
}

export function buildWatchingIcsCalendar(input: {
  entries: Record<string, ListEntry>;
  shows: Map<string, ShowSummary>;
  schedule: readonly ScheduleItem[];
  nowSec?: number;
  prodId?: string;
}): { ics: string; eventCount: number } {
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const events = collectWatchingUpcomingEvents({ ...input, nowSec });
  const dtStamp = formatIcsUtc(nowSec);
  const prodId = input.prodId ?? "-//Zenkai//Watching Schedule//EN";

  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    `PRODID:${prodId}`,
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "X-WR-CALNAME:Zenkai Watching Schedule",
  ];

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    const durationSec = (ev.durationMin ?? 24) * 60;
    lines.push("BEGIN:VEVENT");
    lines.push(foldIcsLine(`UID:${escapeIcsText(ev.uid)}`));
    lines.push(`DTSTAMP:${dtStamp}`);
    lines.push(`DTSTART:${formatIcsUtc(ev.airingAt)}`);
    lines.push(`DTEND:${formatIcsUtc(ev.airingAt + durationSec)}`);
    lines.push(foldIcsLine(`SUMMARY:${escapeIcsText(`${ev.title} — Episode ${ev.episode}`)}`));
    lines.push(
      foldIcsLine(
        `DESCRIPTION:${escapeIcsText(`New episode airing for ${ev.title} (Episode ${ev.episode}) from your Zenkai Watching list.`)}`
      )
    );
    lines.push("END:VEVENT");
  }

  lines.push("END:VCALENDAR");
  return {
    ics: `${lines.join("\r\n")}\r\n`,
    eventCount: events.length,
  };
}

export function downloadWatchingIcs(
  icsContent: string,
  filename = "zenkai-watching-schedule.ics"
): boolean {
  if (typeof document === "undefined" || typeof Blob === "undefined") return false;
  try {
    const blob = new Blob([icsContent], { type: "text/calendar;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  } catch {
    return false;
  }
}
