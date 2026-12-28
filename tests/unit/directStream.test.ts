import test from "node:test";
import assert from "node:assert/strict";
import {
  CLIENT_FALLBACK_WAVE_SIZE,
  STREAM_CACHE_FRESH_MS,
  directCandidatesFor,
  getCachedDirectStream,
  hostNeedsRelay,
  isDirectCoolingDown,
  markHostNeedsRelay,
  prefetchDirectStream,
  raceDirectStreams,
  recordDirectFailure,
  recordDirectSuccess,
  resetDirectStreamState,
  setCachedDirectStream,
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

test("raceDirectStreams evicts expired cached stream URLs past the freshness window and replaces via fresh race", async () => {
  resetDirectStreamState();
  const baseNow = 1_000_000;
  setCachedDirectStream(
    IDS,
    22,
    "sub",
    {
      sourceId: "megaplay",
      label: "MegaPlay HD",
      method: "api",
      playlist: "https://cdn-old.test/expired.m3u8",
      tracks: [],
      resolvedMs: 120,
    },
    baseNow
  );

  let verifiedUrl: string | null = null;
  const outcome = await raceDirectStreams({
    ids: IDS,
    ep: 22,
    lang: "sub",
    now: baseNow + STREAM_CACHE_FRESH_MS + 5_000,
    verifyCachedPlaylist: async (url) => {
      verifiedUrl = url;
      return false; // signed URL expired
    },
    fetchApi: async (url) => {
      if (url.includes("megavid.buzz")) {
        return {
          ok: true,
          playlist: "https://cdn-fresh.test/ep22.m3u8",
          tracks: [],
        };
      }
      return { ok: false, reason: "unavailable" };
    },
  });

  assert.equal(verifiedUrl, "https://cdn-old.test/expired.m3u8");
  assert.equal(outcome.winner?.sourceId, "megavid");
  assert.equal(outcome.winner?.playlist, "https://cdn-fresh.test/ep22.m3u8");
});

test("raceDirectStreams sweeps beyond 4 parallel candidates in bounded waves and beyond 6 sequential candidates", async () => {
  resetDirectStreamState();
  const all = directCandidatesFor(IDS, 30, "sub");
  assert.ok(all.length > 8, "fixture has more than 8 direct candidates");
  const deepTarget = all[7]; // index 7 -> requires wave 2 in parallel, beyond 6 in sequential

  let inFlight = 0;
  let maxInFlight = 0;
  const parallelOutcome = await raceDirectStreams({
    ids: IDS,
    ep: 30,
    lang: "sub",
    parallelRace: true,
    fetchApi: async (url) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      if (url === deepTarget.target) {
        return { ok: true, playlist: "https://cdn-deep.test/master.m3u8", tracks: [] };
      }
      return { ok: false, reason: "unavailable" };
    },
  });

  assert.equal(parallelOutcome.winner?.sourceId, deepTarget.id);
  assert.ok(parallelOutcome.tried.length > 4, "swept past initial 4 candidates");
  assert.ok(maxInFlight <= CLIENT_FALLBACK_WAVE_SIZE, `concurrency stayed bounded (${maxInFlight})`);

  resetDirectStreamState();
  const seqCandidates = directCandidatesFor(IDS, 31, "sub");
  const seqTarget = seqCandidates[8];
  const seqOutcome = await raceDirectStreams({
    ids: IDS,
    ep: 31,
    lang: "sub",
    parallelRace: false,
    fetchApi: async (url) => {
      if (url === seqTarget.target) {
        return { ok: true, playlist: "https://cdn-seq.test/master.m3u8", tracks: [] };
      }
      return { ok: false, reason: "unavailable" };
    },
  });

  assert.equal(seqOutcome.winner?.sourceId, seqTarget.id);
  assert.ok(seqOutcome.tried.length > 6, "sequential fallback swept past 6 candidates");
});

test("cached alternate-language stream resolves via raceDirectStreams without issuing a network fetch", async () => {
  resetDirectStreamState();
  const now = 2_000_000;
  setCachedDirectStream(
    IDS,
    7,
    "dub",
    {
      sourceId: "kuroko",
      label: "Kuroko Multi",
      method: "api",
      playlist: "https://cdn-dub.test/ep7/master.m3u8",
      tracks: [],
      resolvedMs: 90,
    },
    now
  );

  let apiCalls = 0;
  const outcome = await raceDirectStreams({
    ids: IDS,
    ep: 7,
    lang: "dub",
    now: now + 5_000,
    fetchApi: async () => {
      apiCalls += 1;
      return { ok: false, reason: "unavailable" };
    },
  });

  assert.equal(apiCalls, 0, "fresh streamCache hit makes zero /api/source calls");
  assert.equal(outcome.winner?.playlist, "https://cdn-dub.test/ep7/master.m3u8");
  assert.equal(outcome.winner?.sourceId, "kuroko");
});

test("prefetchDirectStream returns a cancel handle and respects an already-aborted signal", () => {
  resetDirectStreamState();
  const controller = new AbortController();
  controller.abort();
  const noopCancel = prefetchDirectStream(IDS, 8, "dub", { signal: controller.signal });
  assert.equal(typeof noopCancel, "function");
  noopCancel();
  assert.equal(getCachedDirectStream(IDS, 8, "dub"), null);
});
