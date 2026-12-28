import test from "node:test";
import assert from "node:assert/strict";
import {
  buildWatchingIcsCalendar,
  computeCatchUpItems,
  escapeIcsText,
  totalCatchUpEpisodes,
} from "../../src/lib/catchUpInbox";
import type { ListEntry } from "../../src/lib/userlist";
import type { ShowSummary } from "../../src/server/allanime";
import type { ScheduleItem } from "../../src/server/schedule";

const NOW = 1_700_000_000;

function makeShow(overrides: Partial<ShowSummary> & { _id: string; name: string }): ShowSummary {
  return {
    thumbnail: "https://cdn.example/poster.jpg",
    score: 8.4,
    type: "TV",
    rating: "PG-13",
    status: "Releasing",
    episodeCount: 12,
    malId: null,
    aniListId: null,
    ...overrides,
  };
}

test("computeCatchUpItems surfaces unwatched aired episodes only for watching shows", () => {
  const entries: Record<string, ListEntry> = {
    "show-airing": { status: "watching", rating: 9, addedAt: 1 },
    "show-caught-up": { status: "watching", rating: 8, addedAt: 2 },
    "show-completed": { status: "completed", rating: 10, addedAt: 3 },
  };
  const shows = new Map<string, ShowSummary>([
    [
      "show-airing",
      makeShow({
        _id: "show-airing",
        name: "Frieren",
        aniListId: 154587,
        nextAiringEpisodeNumber: 8,
        nextAiringEpisode: NOW + 86_400,
      }),
    ],
    [
      "show-caught-up",
      makeShow({
        _id: "show-caught-up",
        name: "Dandadan",
        aniListId: 171018,
        nextAiringEpisodeNumber: 5,
        nextAiringEpisode: NOW + 86_400,
      }),
    ],
    [
      "show-completed",
      makeShow({
        _id: "show-completed",
        name: "Bocchi",
        status: "Finished",
        episodeCount: 12,
      }),
    ],
  ]);
  const watched: Record<string, number[]> = {
    "show-airing:sub": [1, 2, 3, 4, 5],
    "show-caught-up:sub": [1, 2, 3, 4],
    "show-completed:sub": [1, 2],
  };

  const items = computeCatchUpItems({
    entries,
    watched,
    shows,
    schedule: [],
    nowSec: NOW,
  });

  assert.equal(items.length, 1);
  assert.equal(items[0].id, "show-airing");
  assert.equal(items[0].latestAired, 7);
  assert.equal(items[0].watchedMax, 5);
  assert.equal(items[0].unwatchedCount, 2);
  assert.equal(items[0].nextEpisode, 6);
  assert.equal(totalCatchUpEpisodes(items), 2);
});

test("buildWatchingIcsCalendar produces RFC 5545 compliant CRLF calendar with escaped text", () => {
  const entries: Record<string, ListEntry> = {
    "show-1": { status: "watching", rating: 9, addedAt: 1 },
    "show-plan": { status: "plan", rating: null, addedAt: 2 },
  };
  const shows = new Map<string, ShowSummary>([
    [
      "show-1",
      makeShow({
        _id: "show-1",
        name: "Kaguya-sama: Love is War, Season 3; Ultra",
        aniListId: 125367,
      }),
    ],
  ]);
  const schedule: ScheduleItem[] = [
    {
      key: "al-125367-ep9",
      airingAt: NOW + 7200,
      episode: 9,
      totalEpisodes: 13,
      aniListId: 125367,
      malId: 43608,
      title: "Kaguya-sama: Love is War, Season 3; Ultra",
      altTitle: "Kaguya-sama",
      nativeTitle: null,
      cover: null,
      banner: null,
      format: "TV",
      score: 9.0,
      genres: ["Comedy", "Romance"],
      studio: "A-1 Pictures",
      source: "anilist",
      catalogId: "show-1",
    },
    {
      key: "al-125367-ep8",
      airingAt: NOW - 3600,
      episode: 8,
      totalEpisodes: 13,
      aniListId: 125367,
      malId: 43608,
      title: "Kaguya-sama: Love is War, Season 3; Ultra",
      altTitle: "Kaguya-sama",
      nativeTitle: null,
      cover: null,
      banner: null,
      format: "TV",
      score: 9.0,
      genres: ["Comedy", "Romance"],
      studio: "A-1 Pictures",
      source: "anilist",
      catalogId: "show-1",
    },
  ];

  const { ics, eventCount } = buildWatchingIcsCalendar({
    entries,
    shows,
    schedule,
    nowSec: NOW,
  });

  assert.equal(eventCount, 1);
  assert.ok(ics.startsWith("BEGIN:VCALENDAR\r\n"));
  assert.ok(ics.endsWith("END:VCALENDAR\r\n"));
  assert.ok(ics.includes("VERSION:2.0\r\n"));
  assert.ok(ics.includes("BEGIN:VEVENT\r\n"));
  assert.ok(ics.includes("END:VEVENT\r\n"));
  assert.ok(ics.includes("DTSTART:"));
  assert.ok(ics.includes("DTEND:"));
  assert.ok(ics.includes("Kaguya-sama: Love is War\\, Season 3\\; Ultra"));
  assert.equal(escapeIcsText("a,b;c\\d\ne"), "a\\,b\\;c\\\\d\\ne");
});
