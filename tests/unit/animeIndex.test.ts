import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { AnimeIndex, sameAnime, type AnimeIds } from "../../src/lib/animeIdentity";
import useNotifications, {
  findReminderEntry,
  makeAnimeKey,
  type FollowedShowRef,
  type ReminderSubscription,
} from "../../src/lib/notifications";
import type { ScheduleItem } from "../../src/server/schedule";

const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  value: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  },
  configurable: true,
});

function makeReminder(
  partial: Partial<ReminderSubscription> & { title: string }
): ReminderSubscription {
  const key = partial.key ?? makeAnimeKey(partial);
  return {
    key,
    catalogId: partial.catalogId ?? null,
    aniListId: partial.aniListId ?? null,
    malId: partial.malId ?? null,
    title: partial.title,
    altTitle: partial.altTitle ?? partial.title,
    cover: partial.cover ?? null,
    addedAt: partial.addedAt ?? 1000,
    nextEpisode: partial.nextEpisode ?? null,
    nextAiringAt: partial.nextAiringAt ?? null,
  };
}

function makeSlot(
  partial: Partial<ScheduleItem> & { title: string; airingAt: number; episode: number }
): ScheduleItem {
  return {
    key: partial.key ?? `${makeAnimeKey(partial)}:ep:${partial.episode}`,
    aniListId: partial.aniListId ?? null,
    malId: partial.malId ?? null,
    catalogId: partial.catalogId ?? null,
    title: partial.title,
    altTitle: partial.altTitle ?? partial.title,
    nativeTitle: partial.nativeTitle ?? null,
    cover: partial.cover ?? null,
    banner: partial.banner ?? null,
    episode: partial.episode,
    totalEpisodes: partial.totalEpisodes ?? 12,
    airingAt: partial.airingAt,
    format: partial.format ?? "TV",
    score: partial.score ?? 8,
    genres: partial.genres ?? ["Action"],
    studio: partial.studio ?? "Studio",
    source: partial.source ?? "anilist",
  };
}

test("AnimeIndex matches by ID, Unicode title fallback, and rejects conflicting IDs", () => {
  const records: (AnimeIds & { tag: string })[] = [
    { tag: "al1", aniListId: 101, malId: 501, catalogId: "cat-1", title: "Fullmetal Alchemist" },
    { tag: "al2", aniListId: 102, malId: 502, catalogId: "cat-2", title: "Fullmetal Alchemist" },
    { tag: "malOnly", malId: 777, title: "Shared Title" },
    { tag: "catOnly", catalogId: "cat-only", title: "Ｆｉｌｍ：Ｒｅｂｏｏｔ" },
    { tag: "titleOnly", title: "Café — 作品" },
    { tag: "punctOnly", title: "— !!!" },
  ];

  const index = new AnimeIndex(records);

  // Exact ID hits
  assert.equal(index.findFirst({ aniListId: 102, title: "Different Name" })?.tag, "al2");
  assert.equal(index.findFirst({ malId: 777, title: "Unrelated" })?.tag, "malOnly");
  assert.equal(index.findFirst({ catalogId: "cat-only", title: "Unrelated" })?.tag, "catOnly");

  // Unicode & NFKC title fallback when IDs do not overlap
  assert.equal(index.findFirst({ title: "film reboot" })?.tag, "catOnly");
  assert.equal(index.findFirst({ title: "Cafe\u0301 作品" })?.tag, "titleOnly");

  // Symbol-only / empty titles never match
  assert.equal(index.findFirst({ title: "— !!!" }), undefined);
  assert.equal(index.findFirst({ title: "" }), undefined);

  // Conflicting aniListId, malId, or catalogId must never match by title
  assert.equal(
    index.findFirst({ aniListId: 999, title: "Fullmetal Alchemist" }),
    undefined
  );
  assert.equal(
    index.findFirst({ malId: 888, title: "Shared Title" }),
    undefined
  );
  assert.equal(
    index.findFirst({ catalogId: "cat-other", title: "Film Reboot" }),
    undefined
  );

  // Precedence: conflicting aniListId overrides matching malId/catalogId/title
  assert.equal(
    index.findFirst({ aniListId: 999, malId: 501, catalogId: "cat-1", title: "Fullmetal Alchemist" }),
    undefined
  );
  // Conflicting malId overrides matching catalogId/title when aniListId is absent
  assert.equal(
    index.findFirst({ malId: 999, catalogId: "cat-1", title: "Fullmetal Alchemist" }),
    undefined
  );

  // Title-only target matches both remakes in insertion order
  assert.deepEqual(
    index.findAll({ title: "Fullmetal Alchemist" }).map((r) => r.tag),
    ["al1", "al2"]
  );
  assert.equal(index.findFirst({ title: "Fullmetal Alchemist" })?.tag, "al1");
});

test("AnimeIndex preserves exact insertion order and parity with linear sameAnime", () => {
  const pool: (AnimeIds & { id: number })[] = [
    { id: 0, title: "Alpha" },
    { id: 1, aniListId: 10, title: "Beta" },
    { id: 2, aniListId: 10, malId: 20, title: "Alpha" },
    { id: 3, malId: 20, catalogId: "c3", title: "Gamma" },
    { id: 4, aniListId: 11, malId: 20, catalogId: "c3", title: "Alpha" },
    { id: 5, catalogId: "c5", title: "Ａｌｐｈａ！" },
  ];

  const targets: AnimeIds[] = [
    { aniListId: 10, title: "Alpha" },
    { aniListId: 11, title: "Alpha" },
    { malId: 20, title: "Delta" },
    { catalogId: "c3", title: "Alpha" },
    { catalogId: "c999", title: "Alpha" },
    { title: "alpha" },
    { aniListId: 99, malId: 20, catalogId: "c3", title: "Alpha" },
  ];

  const index = new AnimeIndex(pool);
  for (const target of targets) {
    const expectedFirst = pool.find((r) => sameAnime(r, target));
    const expectedAll = pool.filter((r) => sameAnime(r, target));
    assert.equal(index.findFirst(target), expectedFirst);
    assert.deepEqual(index.findAll(target), expectedAll);
  }

  // Custom ID extractor (e.g. Continue Watching records with `id` instead of `catalogId`)
  const cw = [
    { id: "cw-1", malId: 42, title: "Watch Entry" },
    { id: "cw-2", malId: null, title: "Other Entry" },
  ];
  const cwIndex = new AnimeIndex(cw, (item) => ({
    catalogId: item.id,
    malId: item.malId,
    title: item.title,
  }));
  assert.equal(cwIndex.findFirst({ catalogId: "cw-1", title: "Diff" }), cw[0]);
  assert.equal(cwIndex.findFirst({ malId: 42, title: "Diff" }), cw[0]);
  assert.equal(cwIndex.findFirst({ catalogId: "cw-9", title: "Watch Entry" }), undefined);
  assert.equal(cwIndex.findFirst({ title: "other entry" }), cw[1]);
});

test("findReminderEntry matches baseline linear scan and invalidates on new object references", () => {
  const r1 = makeReminder({ key: "al:1", aniListId: 1, malId: 10, catalogId: "a", title: "Remake" });
  const r2 = makeReminder({ key: "al:2", aniListId: 2, malId: 20, catalogId: "b", title: "Remake" });
  const r3 = makeReminder({ key: "title:solo", title: "Ｓｏｌｏ" });

  const reminders: Record<string, ReminderSubscription> = {
    [r1.key]: r1,
    [r2.key]: r2,
    [r3.key]: r3,
  };

  const baseline = (
    map: Record<string, ReminderSubscription>,
    target: AnimeIds
  ): ReminderSubscription | undefined => {
    const direct = map[makeAnimeKey(target)];
    if (direct && sameAnime(direct, target)) return direct;
    return Object.values(map).find((sub) => sameAnime(sub, target));
  };

  const queries: AnimeIds[] = [
    { aniListId: 1, title: "Remake" },
    { aniListId: 2, title: "Other" },
    { aniListId: 3, title: "Remake" }, // conflicting remake
    { malId: 20, title: "Other" },
    { catalogId: "a", title: "Other" },
    { title: "Solo" },
    { title: "Missing" },
  ];

  for (const q of queries) {
    assert.equal(findReminderEntry(reminders, q), baseline(reminders, q));
  }

  // New object reference reflects updates immediately
  const updated = { ...reminders };
  delete updated[r3.key];
  assert.equal(findReminderEntry(updated, { title: "Solo" }), undefined);
});

test("reconcileSchedule enriches reminders before slot matching and scales linearly", () => {
  const nowSec = Math.floor(Date.now() / 1000);

  // Reminder saved only by title gets enriched with aniListId in pass 1,
  // and must still match aired slot in pass 2 (while conflicting remake must not).
  const titleRem = makeReminder({
    key: "title:starlight",
    title: "Starlight",
  });
  const conflictRem = makeReminder({
    key: "al:999",
    aniListId: 999,
    title: "Remake Show",
  });

  const smallSchedule: ScheduleItem[] = [
    makeSlot({
      aniListId: 500,
      malId: 600,
      catalogId: "cat-starlight",
      title: "Starlight",
      episode: 3,
      airingAt: nowSec - 600,
    }),
    makeSlot({
      aniListId: 500,
      malId: 600,
      catalogId: "cat-starlight",
      title: "Starlight",
      episode: 4,
      airingAt: nowSec + 1800,
    }),
    makeSlot({
      aniListId: 888, // conflicts with conflictRem (aniListId: 999)
      title: "Remake Show",
      episode: 1,
      airingAt: nowSec - 300,
    }),
  ];

  useNotifications.setState({
    items: [],
    reminders: {
      [titleRem.key]: titleRem,
      [conflictRem.key]: conflictRem,
    },
    seenKeys: [],
    autoNotifyWatching: true,
    headsUpAlerts: true,
    browserAlerts: false,
  });

  useNotifications.getState().reconcileSchedule({
    schedule: smallSchedule,
    followed: [],
    watchedEpisodes: {},
    liveSession: false,
  });

  const state = useNotifications.getState();
  // Enriched reminder carries new IDs and upcoming episode 4
  assert.equal(state.reminders["title:starlight"].aniListId, 500);
  assert.equal(state.reminders["title:starlight"].malId, 600);
  assert.equal(state.reminders["title:starlight"].catalogId, "cat-starlight");
  assert.equal(state.reminders["title:starlight"].nextEpisode, 4);

  // Aired ep 3 and heads-up ep 4 created for Starlight; nothing created for conflicting Remake Show
  const dedupKeys = state.items.map((i) => i.dedupKey).sort();
  assert.deepEqual(dedupKeys, [
    "aired:al:500:ep:3",
    "soon:al:500:ep:4",
  ]);

  // Performance regression check: 250 slots, 30 reminders, 150 followed
  const largeSchedule: ScheduleItem[] = Array.from({ length: 250 }, (_, i) =>
    makeSlot({
      aniListId: 10000 + i,
      malId: 20000 + i,
      catalogId: i % 3 === 0 ? `cat-${i}` : null,
      title: `Seasonal Anime Show Title №${i} — Special Edition`,
      episode: (i % 12) + 1,
      airingAt: nowSec + (i - 10) * 1800,
    })
  );
  const largeReminders: Record<string, ReminderSubscription> = {};
  for (let i = 0; i < 30; i++) {
    const key = `title:reminder show ${i}`;
    largeReminders[key] = makeReminder({
      key,
      aniListId: i < 10 ? 10000 + i * 7 : null,
      malId: i >= 10 && i < 20 ? 20000 + i * 7 : null,
      title: i >= 20 ? `Seasonal Anime Show Title №${i * 7} — Special Edition` : `Unmatched Reminder ${i}`,
    });
  }
  const largeFollowed: FollowedShowRef[] = Array.from({ length: 150 }, (_, i) => ({
    catalogId: i % 2 === 0 ? `followed-cat-${i}` : null,
    aniListId: i < 20 ? 10000 + i * 5 : null,
    malId: null,
    title: i >= 130 ? `Seasonal Anime Show Title №${(i - 130) * 4} — Special Edition` : `Followed Library Show №${i}`,
    sourceLabel: "Watching",
  }));

  useNotifications.setState({
    items: [],
    reminders: largeReminders,
    seenKeys: [],
    autoNotifyWatching: true,
    headsUpAlerts: true,
    browserAlerts: false,
  });

  const t0 = performance.now();
  useNotifications.getState().reconcileSchedule({
    schedule: largeSchedule,
    followed: largeFollowed,
    watchedEpisodes: {},
    liveSession: false,
  });
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 50, `Expected reconcileSchedule to finish quickly, took ${elapsed.toFixed(2)}ms`);
});
