import test from "node:test";
import assert from "node:assert/strict";
import { getWeeklySchedule, shouldFetchScheduleFallback } from "../../src/server/schedule";
import { getAniListSeasonPage } from "../../src/server/anilist";
import { resolveShowByAniListId, searchShows } from "../../src/server/allanime";
import { pingServer, STREAM_SERVERS } from "../../src/server/stream";

Object.defineProperty(globalThis, "window", { value: globalThis });
const store = new Map<string, string>();
let quota = Infinity;
Object.defineProperty(globalThis, "localStorage", { value: {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { if (v.length > quota) throw new Error("quota"); store.set(k, v); },
  removeItem: (k: string) => store.delete(k),
} });
const data = (value: unknown) => Response.json({ data: value });
const search = (rows: object[]) => data({ shows: { edges: rows, pageInfo: { total: rows.length } } });

test("weekly schedule follows hasNextPage and never replaces a snapshot with a partial week", async () => {
  const pages: number[] = [];
  let broken = false;
  globalThis.fetch = async (_url, init) => {
    const { variables: { page } } = JSON.parse(String(init?.body));
    pages.push(page);
    if (broken && page === 3) return new Response(null, { status: 503 });
    const node = { id: page, episode: page, airingAt: Date.now() / 1000 + page, media: { id: 12, title: { romaji: "Series" }, coverImage: { large: "cover" } } };
    return data({ Page: { pageInfo: { hasNextPage: page < 5 }, airingSchedules: [node] } });
  };
  const full = await getWeeklySchedule({ force: true });
  assert.equal(full.items.length, 5);
  assert.deepEqual(pages, [1, 2, 3, 4, 5]);
  // Even a small persisted snapshot is better than fabricated fresh data.
  const saved = JSON.stringify({ ...full, items: full.items.slice(0, 2) });
  store.set("otaku-schedule-cache-v1", saved);
  broken = true;
  const fallback = await getWeeklySchedule({ force: true });
  assert.equal(fallback.fromCache, true);
  assert.equal(fallback.items.length, 2);
  assert.equal(store.get("otaku-schedule-cache-v1"), saved);
});

test("unknown season total does not disable Next; a new season outage rejects", async () => {
  globalThis.fetch = async () => data({ Page: { media: [], pageInfo: { total: null, hasNextPage: true } } });
  const page = await getAniListSeasonPage({ season: "WINTER", year: 2030 });
  assert.equal(page.hasNextPage, true);
  globalThis.fetch = async () => Response.json({ errors: [{ message: "unavailable" }] });
  await assert.rejects(() => getAniListSeasonPage({ season: "WINTER", year: 2031 }));
});

test("resolver does not confuse Japanese names and random picks bypass cache", async () => {
  globalThis.fetch = async () => search([{ _id: "wrong", name: "別作品" }, { _id: "right", name: "作品" }]);
  assert.equal(await resolveShowByAniListId(403, "作品"), "right");
  let calls = 0;
  globalThis.fetch = async () => search([{ _id: String(++calls), name: "Random" }]);
  const pick = async () => (await searchShows({ sortBy: "Random", limit: 1 })).shows[0]._id;
  assert.notEqual(await pick(), await pick());
});

test("quota retries with smaller data; a saved offline result is retried when online", async () => {
  const key = 'search:{"denyEcchi":true,"query":"retry-test"}:1:24';
  const cache = "otaku-api-cache-v2";
  store.set(cache, JSON.stringify({ old: { t: 1, v: "x".repeat(6000) }, [key]: { t: 2, v: { shows: [], total: 0 } } }));
  globalThis.fetch = async () => { throw new Error("offline"); };
  const args = { query: "retry-test" };
  assert.equal((await searchShows(args)).total, 0);
  quota = 1600;
  globalThis.fetch = async () => search([{ _id: "restored", name: "Online" }]);
  assert.equal((await searchShows(args)).shows[0]._id, "restored");
  assert.equal(JSON.parse(store.get(cache)!)[key].v.shows[0]._id, "restored");
  quota = Infinity;
});

test("readable HTTP errors are not reachable candidates", async () => {
  globalThis.fetch = async () => new Response(null, { status: 404 });
  const status = await pingServer(STREAM_SERVERS[0], { malId: 1, aniListId: 1 }, 1, "sub");
  assert.equal(status.ok, false);
});

/* ── the calendar boundary the schedule lives on ─────────────────────────── */

test("a snapshot taken yesterday is not served as today's, and one from today is", async () => {
  const { buildScheduleDays, localDateKey, getWeeklySchedule } = await import("../../src/server/schedule");

  const lateTonight = new Date(2026, 11, 12, 23, 59, 30);
  const justAfterMidnight = new Date(2026, 11, 13, 0, 0, 30);
  assert.equal(localDateKey(lateTonight), "2026-12-12");
  assert.equal(localDateKey(justAfterMidnight), "2026-12-13");
  assert.equal(buildScheduleDays(justAfterMidnight)[0].key, "2026-12-13");

  let asked = 0;
  globalThis.fetch = async () => {
    asked += 1;
    const at = Math.floor(Date.now() / 1000) + 60;
    return data({
      Page: {
        pageInfo: { hasNextPage: false },
        airingSchedules: [
          { id: asked, episode: 1, airingAt: at, media: { id: 1, title: { romaji: "X" }, coverImage: { large: "c" } } },
        ],
      },
    });
  };

  // A snapshot fetched "tonight" must not satisfy a request made tomorrow —
  // the week window has moved, and the memo is keyed to a day that is over.
  const tonight = await getWeeklySchedule({ force: true, now: lateTonight });
  assert.equal(tonight.items.length, 1);
  const tomorrow = await getWeeklySchedule({ now: justAfterMidnight });
  assert.equal(asked, 2, "crossing midnight is a new window, not a cache hit");
  assert.notEqual(tomorrow.updatedAt, undefined);

  // The same day, inside the TTL, is still one request.
  const sameDayLater = await getWeeklySchedule({ now: new Date(2026, 11, 13, 0, 2, 0) });
  assert.equal(asked, 2, "still today: the snapshot stands");
  assert.equal(sameDayLater.items.length, 1);
});

test("weekly schedule fetches pages in bounded parallel waves when lastPage is present", async () => {
  const delayMs = 25;
  const runWith = async (includeLastPage: boolean) => {
    let inFlight = 0;
    let maxInFlight = 0;
    let currentWave: number[] = [];
    const waves: number[][] = [];
    let sawLastPageField = false;

    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { query: string; variables: { page: number } };
      if (/pageInfo\s*\{[^}]*\blastPage\b/.test(body.query)) sawLastPageField = true;
      const page = body.variables.page;
      if (inFlight === 0) {
        currentWave = [];
        waves.push(currentWave);
      }
      currentWave.push(page);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, delayMs));
      inFlight -= 1;

      const node = {
        id: page,
        episode: page,
        airingAt: Math.floor(Date.now() / 1000) + (9 - page) * 60,
        media: { id: 100 + page, title: { romaji: `Show ${page}` }, coverImage: { large: "cover" } },
      };
      return data({
        Page: {
          pageInfo: includeLastPage ? { hasNextPage: page < 8, lastPage: 8 } : { hasNextPage: page < 8 },
          airingSchedules: [node],
        },
      });
    };

    const start = performance.now();
    const res = await getWeeklySchedule({ force: true });
    const elapsed = performance.now() - start;
    return { res, waves, maxInFlight, elapsed, sawLastPageField };
  };

  const parallel = await runWith(true);
  assert.equal(parallel.sawLastPageField, true, "WEEKLY_SCHEDULE_QUERY must select pageInfo.lastPage");
  assert.equal(parallel.res.items.length, 8);
  assert.equal(parallel.maxInFlight, 4, "concurrency must be capped at 4 in-flight pages");
  assert.deepEqual(
    parallel.waves.map((w) => [...w].sort((a, b) => a - b)),
    [[1], [2, 3, 4, 5], [6, 7, 8]],
    "8 pages should complete in 3 waves (1, 2..5, 6..8)"
  );
  // Sorted ascending by airingAt
  for (let i = 1; i < parallel.res.items.length; i++) {
    assert.ok(parallel.res.items[i - 1].airingAt <= parallel.res.items[i].airingAt);
  }

  const serial = await runWith(false);
  assert.equal(serial.res.items.length, 8);
  assert.equal(serial.maxInFlight, 1);
  assert.equal(serial.waves.length, 8, "without lastPage, pages fall back to 8 serial waves");
  assert.ok(
    parallel.elapsed < serial.elapsed,
    `parallel load (${parallel.elapsed.toFixed(1)}ms) should be faster than serial (${serial.elapsed.toFixed(1)}ms)`
  );
});

test("weekly schedule falls back to sequential continuation when lastPage is null or under-reported", async () => {
  // Case 1: lastPage is null
  const nullPages: number[] = [];
  globalThis.fetch = async (_url, init) => {
    const { variables: { page } } = JSON.parse(String(init?.body));
    nullPages.push(page);
    const node = { id: page, episode: page, airingAt: Math.floor(Date.now() / 1000) + page * 60, media: { id: 20, title: { romaji: "NullLast" }, coverImage: { large: "cover" } } };
    return data({ Page: { pageInfo: { hasNextPage: page < 3, lastPage: null }, airingSchedules: [node] } });
  };
  const resNull = await getWeeklySchedule({ force: true });
  assert.equal(resNull.items.length, 3);
  assert.deepEqual(nullPages, [1, 2, 3]);

  // Case 2: lastPage under-reports (page 1 says lastPage: 3, but page 3 still has hasNextPage: true)
  const underPages: number[] = [];
  globalThis.fetch = async (_url, init) => {
    const { variables: { page } } = JSON.parse(String(init?.body));
    underPages.push(page);
    const node = { id: page, episode: page, airingAt: Math.floor(Date.now() / 1000) + page * 60, media: { id: 21, title: { romaji: "Under" }, coverImage: { large: "cover" } } };
    return data({ Page: { pageInfo: { hasNextPage: page < 4, lastPage: 3 }, airingSchedules: [node] } });
  };
  const resUnder = await getWeeklySchedule({ force: true });
  assert.equal(resUnder.items.length, 4);
  assert.deepEqual([...underPages].sort((a, b) => a - b), [1, 2, 3, 4]);
});

test("weekly schedule aborts atomically on mid-batch 503 or empty page with hasNextPage and preserves snapshot", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const seed = {
    updatedAt: nowSec * 1000 - 10_000,
    source: "anilist" as const,
    items: [
      {
        key: "al:999:ep:1",
        catalogId: null,
        aniListId: 999,
        malId: null,
        title: "Saved Show",
        altTitle: "Saved Show",
        nativeTitle: null,
        cover: "cover",
        banner: null,
        episode: 1,
        totalEpisodes: 12,
        airingAt: nowSec + 3600,
        format: "TV",
        score: 8.5,
        genres: [],
        studio: null,
        source: "anilist" as const,
      },
    ],
  };
  const saved = JSON.stringify(seed);
  store.set("otaku-schedule-cache-v1", saved);

  // Mid-batch HTTP 503 on page 3 when lastPage is 8
  globalThis.fetch = async (_url, init) => {
    const { variables: { page } } = JSON.parse(String(init?.body));
    if (page === 3) return new Response(null, { status: 503 });
    const node = { id: page, episode: page, airingAt: nowSec + page * 60, media: { id: 300 + page, title: { romaji: `P${page}` }, coverImage: { large: "cover" } } };
    return data({ Page: { pageInfo: { hasNextPage: page < 8, lastPage: 8 }, airingSchedules: [node] } });
  };

  const fallback503 = await getWeeklySchedule({ force: true });
  assert.equal(fallback503.fromCache, true);
  assert.equal(fallback503.items.length, 1);
  assert.equal(fallback503.items[0].key, "al:999:ep:1");
  assert.equal(store.get("otaku-schedule-cache-v1"), saved);

  // Mid-batch empty airingSchedules while hasNextPage is true
  globalThis.fetch = async (_url, init) => {
    const { variables: { page } } = JSON.parse(String(init?.body));
    const items = page === 3 ? [] : [{ id: page, episode: page, airingAt: nowSec + page * 60, media: { id: 400 + page, title: { romaji: `E${page}` }, coverImage: { large: "cover" } } }];
    return data({ Page: { pageInfo: { hasNextPage: page < 4, lastPage: 4 }, airingSchedules: items } });
  };

  const fallbackEmpty = await getWeeklySchedule({ force: true });
  assert.equal(fallbackEmpty.fromCache, true);
  assert.equal(store.get("otaku-schedule-cache-v1"), saved);
});

test("shouldFetchScheduleFallback skips weekly schedule for completed shows or shows with airing data", () => {
  const nowSec = 1_800_000_000;
  const future = nowSec + 3600;

  // Completed show (dossier present or absent) -> never fetch schedule
  assert.equal(
    shouldFetchScheduleFallback({ status: "Finished", nextAiringEpisode: null }, { rawStatus: "FINISHED", status: "Finished", nextAiringEpisode: null }, nowSec),
    false
  );
  assert.equal(
    shouldFetchScheduleFallback({ status: "Finished Airing", nextAiringEpisode: null }, null, nowSec),
    false
  );
  assert.equal(
    shouldFetchScheduleFallback({ status: "Completed", nextAiringEpisode: null }, null, nowSec),
    false
  );

  // Airing show with dossier.nextAiringEpisode -> skip schedule
  assert.equal(
    shouldFetchScheduleFallback(
      { status: "Releasing", nextAiringEpisode: null },
      { rawStatus: "RELEASING", status: "Releasing", nextAiringEpisode: { airingAt: future } },
      nowSec
    ),
    false
  );

  // Airing show with show.nextAiringEpisode when dossier failed -> skip schedule
  assert.equal(
    shouldFetchScheduleFallback({ status: "Releasing", nextAiringEpisode: future }, null, nowSec),
    false
  );

  // Airing show where dossier omits nextAiringEpisode and show lacks it -> allow fallback
  assert.equal(
    shouldFetchScheduleFallback(
      { status: "Releasing", nextAiringEpisode: null },
      { rawStatus: "RELEASING", status: "Releasing", nextAiringEpisode: null },
      nowSec
    ),
    true
  );

  // Upcoming show where dossier failed and show lacks nextAiringEpisode -> allow fallback
  assert.equal(
    shouldFetchScheduleFallback({ status: "Not Yet Released", nextAiringEpisode: null }, null, nowSec),
    true
  );
});
