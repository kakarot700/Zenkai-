import test from "node:test";
import assert from "node:assert/strict";
import { availableEpisode, availableLanguage, playerSignal, trackEpisodes } from "../../src/lib/playback";
import { findCatalogMatch, sameAnime } from "../../src/lib/animeIdentity";
import notifications from "../../src/lib/notifications";
import userList, { reconcileListAlias } from "../../src/lib/userlist";
import { clearWatchHistory, getWatchHistory, getWatchProgress, saveWatchProgress } from "../../src/server/stream";
import { saveIdMapping } from "../../src/lib/catalogIds";

const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", { value: {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k),
} });

test("audio switches and invalid deep links resolve to an existing episode", () => {
  const tracks = { sub: ["1", "3", "1", "bad"], dub: ["1", "2"] };
  assert.deepEqual(trackEpisodes(tracks.sub), [1, 3]);
  assert.equal(availableLanguage(tracks, "dub"), "dub");
  assert.equal(availableLanguage({ ...tracks, dub: [] }, "dub"), "sub");
  assert.equal(availableEpisode(trackEpisodes(tracks.dub), 3), 2);
  assert.equal(availableEpisode([1, 3], 0), 1);
  assert.equal(availableEpisode([], 2), null);
});

test("only playback signals, not loads or zero positions, count as watched", () => {
  assert.equal(playerSignal({ type: "ready" }), "alive");
  assert.equal(playerSignal({ event: "time", currentTime: 0 }), "alive");
  assert.equal(playerSignal('{"type":"PLAYER_EVENT","data":{"event":"timeupdate","currentTime":1.5}}'), "played");
  assert.equal(playerSignal({ event: "player", player: "ended" }), "ended");
  assert.equal(playerSignal({ type: "error" }), "error");
  assert.equal(playerSignal({ type: "unrelated" }), null);
  assert.equal(playerSignal("bad-json"), null);
});

test("exact Unicode fallback, unambiguous matches, and conflicting IDs", () => {
  const rows = [{ name: "別作品", aniListId: null }, { name: "作品", aniListId: null }];
  assert.equal(findCatalogMatch(rows, { aniListId: 4, title: "作品" }), rows[1]);
  assert.equal(findCatalogMatch(rows, { aniListId: 4, title: "—" }), undefined);
  assert.equal(findCatalogMatch([...rows, rows[1]], { title: "作品" }), undefined);
  assert.equal(findCatalogMatch([{ name: "Remake", aniListId: 7 }], { title: "Remake", aniListId: 8 }), undefined);
  assert.equal(sameAnime({ catalogId: "a", title: "同名" }, { catalogId: "b", title: "同名" }), false);
  assert.equal(sameAnime({ title: "Ｆｉｌｍ" }, { title: "Film" }), true);
});

test("remakes with the same title keep independent reminders", () => {
  const a = { catalogId: "a", aniListId: 1, malId: 9, title: "Same title" };
  const b = { catalogId: "b", aniListId: 2, malId: 10, title: "Same title" };
  const { toggleReminder } = notifications.getState();
  assert.equal(toggleReminder(a), true);
  assert.equal(toggleReminder(b), true);
  assert.equal(toggleReminder(a), false);
  assert.deepEqual(Object.keys(notifications.getState().reminders), ["al:2"]);
});

test("alias consolidation preserves status, rating and unique episodes", () => {
  const list = userList.getState();
  list.setStatus("al-44", "plan"); list.setRating("catalog", 8);
  list.markWatched("al-44", "sub", 1); list.markWatched("catalog", "sub", 2);
  saveIdMapping(44, "catalog");
  reconcileListAlias("al-44", "catalog");
  const { entries, watched, events } = userList.getState();
  assert.deepEqual(Object.keys(entries), ["catalog"]);
  assert.deepEqual([entries.catalog.status, entries.catalog.rating], ["plan", 8]);
  assert.deepEqual(watched["catalog:sub"].sort(), [1, 2]);
  assert.equal(events.length, 2);
  list.setStatus("al-44", null);
  assert.equal(userList.getState().entries.catalog.rating, 8);
  list.setRating("catalog", null);
  assert.deepEqual(userList.getState().entries, {});
});

test("legacy resume rows survive; history dedupes per episode, resume per series", () => {
  const a = { id: "a", title: "A", malId: null, poster: null, ep: 1, lang: "sub" as const };
  store.set("otaku-cw", JSON.stringify([{ ...a, updatedAt: 1 }, null]));
  saveWatchProgress({ ...a, ep: 2 }); saveWatchProgress({ ...a, ep: 2 });
  saveWatchProgress({ ...a, ep: 2, lang: "dub" });
  assert.deepEqual(getWatchHistory().map((p) => `${p.lang}:${p.ep}`), ["dub:2", "sub:2", "sub:1"]);
  assert.deepEqual(getWatchProgress().map((p) => p.id), ["a"]);
  clearWatchHistory();
  assert.deepEqual(getWatchHistory(), []);
});
