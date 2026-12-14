import test from "node:test";
import assert from "node:assert/strict";
import { getWeeklySchedule } from "../../src/server/schedule";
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
