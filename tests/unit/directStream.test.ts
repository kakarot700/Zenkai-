import test from "node:test";
import assert from "node:assert/strict";
import {
  directCandidatesFor,
  getCachedDirectStream,
  hostNeedsRelay,
  isDirectCoolingDown,
  markHostNeedsRelay,
  raceDirectStreams,
  recordDirectFailure,
  recordDirectSuccess,
  resetDirectStreamState,
} from "../../src/lib/directStream";

const IDS = { malId: 21, aniListId: 21 };

test("directCandidatesFor lists all 5 direct engines including MegaPlay, MegaVid, and Kuroko", async () => {
  resetDirectStreamState();
  const list = directCandidatesFor(IDS, 1, "sub");
  assert.ok(list.length >= 6);
  assert.equal(list[0].id, "megaplay");
  assert.equal(list[0].method, "api");
  assert.equal(list[1].id, "kuroko");
  assert.equal(list[1].method, "api");
  assert.ok(list.some((c) => c.id === "megavid"), "includes megavid direct engine");
  assert.ok(list.every((c) => c.target.startsWith("/api/source?")));

  const { getDirectOnlyMode } = await import("../../src/lib/directStream");
  assert.equal(getDirectOnlyMode(), true, "strict ad-free shield defaults to ON");
});

test("preferred source moves to the front while cooling-down sources move behind healthy ones", () => {
  resetDirectStreamState();
  recordDirectFailure("megaplay", 1000);
  recordDirectFailure("megaplay", 1100);
  assert.equal(isDirectCoolingDown("megaplay", 1200), true);

  const ranked = directCandidatesFor(IDS, 1, "sub", { now: 1200 });
  assert.equal(ranked[0].id, "kuroko", "healthy Kuroko jumps ahead of cooling-down MegaPlay");

  const pinned = directCandidatesFor(IDS, 1, "sub", { preferredId: "megaplay-ani", now: 1200 });
  assert.equal(pinned[0].id, "megaplay-ani");

  recordDirectSuccess("megaplay");
  assert.equal(isDirectCoolingDown("megaplay", 1200), false);
});

test("raceDirectStreams returns the fastest valid playlist and aborts slower losers", async () => {
  resetDirectStreamState();
  let aborted = 0;

  const outcome = await raceDirectStreams({
    ids: IDS,
    ep: 5,
    lang: "sub",
    fetchApi: async (url, signal) => {
      if (url.includes("megavid.buzz")) {
        return {
          ok: true,
          playlist: "https://megavid.buzz/vid/ep5/master.m3u8",
          tracks: [{ url: "https://megavid.buzz/sub/en.vtt", label: "English" }],
          intro: { start: 30, end: 115 },
          outro: { start: 1320, end: 1410 },
        };
      }
      return new Promise((resolve) => {
        signal?.addEventListener(
          "abort",
          () => {
            aborted += 1;
            resolve({ ok: false, reason: "unavailable" });
          },
          { once: true }
        );
      });
    },
  });

  assert.ok(outcome.winner);
  assert.equal(outcome.winner.sourceId, "megavid");
  assert.equal(outcome.winner.playlist, "https://megavid.buzz/vid/ep5/master.m3u8");
  assert.deepEqual(outcome.winner.intro, { start: 30, end: 115 });
  assert.ok(aborted >= 1, "losing racers are aborted as soon as a winner resolves");

  const cached = getCachedDirectStream(IDS, 5, "sub");
  assert.equal(cached?.sourceId, "megavid");
});

test("raceDirectStreams respects excludeIds so fatal CDN failure switches to another direct source", async () => {
  resetDirectStreamState();
  const outcome = await raceDirectStreams({
    ids: IDS,
    ep: 9,
    lang: "sub",
    excludeIds: ["megaplay"],
    fetchApi: async (url) => {
      if (url.includes("megavid.buzz")) {
        return {
          ok: true,
          playlist: "https://megavid.buzz/vid/ep9/master.m3u8",
          tracks: [],
        };
      }
      return { ok: false, reason: "unavailable" };
    },
  });

  assert.equal(outcome.winner?.sourceId, "megavid");
  assert.ok(!outcome.tried.includes("megaplay"));
});

test("raceDirectStreams returns null when every candidate fails", async () => {
  resetDirectStreamState();
  const outcome = await raceDirectStreams({
    ids: IDS,
    ep: 12,
    lang: "dub",
    fetchApi: async () => ({ ok: false, reason: "missing" }),
  });
  assert.equal(outcome.winner, null);
});

test("hostNeedsRelay remembers CORS-blocked CDNs for the rest of the session", () => {
  resetDirectStreamState();
  assert.equal(hostNeedsRelay("https://megavid.buzz/vid/abc/master.m3u8"), true);
  assert.equal(hostNeedsRelay("https://cdn.fresh-host.test/master.m3u8"), false);
  markHostNeedsRelay("https://cdn.fresh-host.test/master.m3u8");
  assert.equal(hostNeedsRelay("https://cdn.fresh-host.test/ep2/master.m3u8"), true);
});
