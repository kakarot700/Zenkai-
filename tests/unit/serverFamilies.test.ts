import test from "node:test";
import assert from "node:assert/strict";
import {
  FAMILY_LABELS,
  STREAM_SERVERS,
  availableServers,
  familyLabel,
  groupByFamily,
  mirrorsOf,
  pingServer,
  probeServers,
  rankServers,
} from "../../src/server/stream";
import {
  recordAutoServerFailure,
  recordAutoServerSuccess,
  resetAutoServerTelemetry,
  updateEngineStatsOnFailure,
  updateEngineStatsOnSuccess,
  type EngineTelemetryMap,
} from "../../src/lib/autoServer";
import {
  buildServerPingsFromTelemetry,
  computeHealthStatus,
} from "../../src/server/health";

const ids = { malId: 1735, aniListId: 1735 };

test("every entry says which engine it is and which id it needs", () => {
  for (const server of STREAM_SERVERS) {
    assert.ok(FAMILY_LABELS[server.family], `${server.id} has a named family`);
    assert.ok(server.keyed === "mal" || server.keyed === "anilist", `${server.id} is keyed`);
  }
  assert.equal(familyLabel("megaplay"), "MegaPlay");
  assert.equal(familyLabel("unknown"), "unknown", "an unknown family still prints something");
});

test("names are not options: the mirrors are one engine", () => {
  const families = new Set(STREAM_SERVERS.map((server) => server.family));
  assert.ok(
    families.size < STREAM_SERVERS.length,
    `${STREAM_SERVERS.length} entries, ${families.size} engines`
  );
  const megaplay = STREAM_SERVERS.filter((server) => server.family === "megaplay");
  assert.ok(megaplay.length >= 4, "MegaPlay is served under several domains and id spaces");
  assert.equal(new Set(megaplay.map((server) => server.label)).size, megaplay.length);
});

test("a show with only a MyAnimeList id is not offered AniList routes", () => {
  const offered = availableServers({ malId: 1735, aniListId: null }, 6, "sub");
  assert.ok(offered.length > 0);
  assert.equal(
    offered.every((server) => server.keyed === "mal"),
    true,
    "nothing that would need an id the show does not have"
  );
  // …and every one of them can actually build a URL for this episode.
  assert.equal(offered.every((server) => Boolean(server.build({ malId: 1735, aniListId: null }, 6, "sub"))), true);
});

test("a dub-only episode asks for dub-capable sources only", () => {
  const offered = availableServers(ids, 6, "dub");
  assert.ok(offered.every((server) => server.langs.includes("dub")));
});

test("no episode, no sources", () => {
  assert.deepEqual(availableServers(ids, null, "sub"), []);
});

test("mirrors are counted inside what was offered, not across the catalogue", () => {
  const offered = availableServers({ malId: 1735, aniListId: null }, 6, "sub");
  const megaplay = offered.find((server) => server.family === "megaplay");
  assert.ok(megaplay);
  assert.ok(mirrorsOf(megaplay, offered) > 1, "several of the offered rows are that engine");
  const vidy = STREAM_SERVERS.find((server) => server.id === "vidy");
  assert.ok(vidy);
  assert.equal(mirrorsOf(vidy, offered), 0, "and a route that was not offered counts zero");
});

test("the picker asks which player, not which domain name", () => {
  const offered = availableServers({ malId: 1735, aniListId: 1735 }, 6, "sub");
  const groups = groupByFamily(offered);
  assert.ok(groups.length < offered.length, `${offered.length} routes, ${groups.length} players`);
  assert.equal(
    new Set(groups.map((group) => group.family)).size,
    groups.length,
    "no engine appears twice"
  );
  // Grouping must not lose a route: every mirror is still reachable through its group.
  assert.equal(
    groups.reduce((total, group) => total + group.servers.length, 0),
    offered.length
  );
  const megaplay = groups.find((group) => group.family === "megaplay");
  assert.ok(megaplay);
  assert.equal(megaplay.label, "MegaPlay");
  assert.ok(megaplay.servers.length > 1, "and it keeps its mirrors inside the row");
  assert.equal(groups[0].family, offered[0].family, "the catalogue order is kept");
});

test("a show with one id space gets one row per engine that can serve it", () => {
  const groups = groupByFamily(availableServers({ malId: 1735, aniListId: null }, 6, "sub"));
  const families = new Set(groups.map((group) => group.family));
  assert.ok(families.has("megaplay") && families.has("zoko"));
  assert.equal(families.has("vidy"), false, "Vidy is AniList-only, so it cannot appear here");
});

test("the automatic choice walks to the fastest source that can play it", () => {
  const capable = availableServers(ids, 6, "sub");
  const health = capable.map((server, index) => ({
    id: server.id,
    ok: true,
    latency: 150 + index * 10,
  }));
  const ranked = rankServers({ capable, health, failed: [] });
  assert.equal(ranked[0].id, capable[0].id, "the quickest answer wins");
  assert.equal(ranked.length, capable.length);
});

test("a source that did not play the episode is not offered again", () => {
  const capable = availableServers(ids, 6, "sub");
  const ranked = rankServers({
    capable,
    health: capable.map((server) => ({ id: server.id, ok: true, latency: 100 })),
    failed: [capable[0].id],
  });
  assert.equal(ranked.some((server) => server.id === capable[0].id), false);
  assert.equal(ranked.length, capable.length - 1);
});

test("an unmeasured source is tried before one the probe could not reach", () => {
  const capable = availableServers(ids, 6, "sub").slice(0, 3);
  const ranked = rankServers({
    capable,
    health: [
      { id: capable[0].id, ok: false, latency: 0 },
      { id: capable[2].id, ok: true, latency: 400 },
    ],
    failed: [],
  });
  assert.equal(ranked[0].id, capable[2].id, "the measured-good one leads");
  assert.equal(ranked[1].id, capable[1].id, "then the one nobody measured");
  assert.equal(ranked[2].id, capable[0].id, "the ping failure is the last resort, not a wall");
});

test("the source already playing is kept until it stops working", () => {
  const capable = availableServers(ids, 6, "sub");
  const health = capable.map((server, index) => ({ id: server.id, ok: true, latency: 50 * index + 50 }));
  const slower = capable[2].id;
  const kept = rankServers({ capable, health, failed: [], remember: slower });
  assert.equal(kept[0].id, slower, "no silent move to a faster source between episodes");

  const dropped = rankServers({ capable, health, failed: [slower], remember: slower });
  assert.equal(dropped.some((server) => server.id === slower), false);
  const failedFamily = capable.find((server) => server.id === slower)!.family;
  const rival = capable.find((server) => server.family !== failedFamily);
  assert.equal(dropped[0].id, rival!.id, "and once it fails, another engine takes over");
});

test("another door into an engine that already failed is tried last", () => {
  const capable = availableServers(ids, 6, "sub");
  const megaplay = capable.filter((server) => server.family === "megaplay");
  const zoko = capable.find((server) => server.family === "zoko");
  assert.ok(megaplay.length > 1 && zoko, "the fixture has mirrors and a rival engine");
  const health = capable.map((server) => ({ id: server.id, ok: true, latency: 100 }));
  // MegaPlay was quickest, and it had no episode.
  const ranked = rankServers({ capable, health, failed: [megaplay[0].id] });
  assert.equal(ranked[0].id, zoko.id, "the other engine is asked before MegaPlay's second door");
  assert.ok(
    ranked.findIndex((server) => server.id === megaplay[1].id) >
      ranked.findIndex((server) => server.id === zoko.id)
  );
});

test("when every source has been tried, there is nothing left to auto-play", () => {
  const capable = availableServers(ids, 6, "sub");
  const ranked = rankServers({
    capable,
    health: capable.map((server) => ({ id: server.id, ok: true, latency: 100 })),
    failed: capable.map((server) => server.id),
  });
  assert.deepEqual(ranked, []);
});

test("pingServer never marks opaque no-cors responses as healthy", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = globalThis;
  let seenMode: string | undefined;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    seenMode = init?.mode;
    return { type: "opaque", ok: false, status: 0 } as unknown as Response;
  }) as unknown as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    (globalThis as { window?: unknown }).window = originalWindow;
  });

  const status = await pingServer(STREAM_SERVERS[0], ids, 1, "sub");
  assert.notEqual(seenMode, "no-cors");
  assert.equal(status.ok, false);
});

test("rankServers, probeServers, and health reflect live EWMA telemetry without synthetic pings", async () => {
  resetAutoServerTelemetry();
  const now = Date.now();
  const capable = availableServers(ids, 6, "sub");
  const telemetry: EngineTelemetryMap = {
    megaplay: updateEngineStatsOnFailure(
      updateEngineStatsOnFailure(undefined, now - 2_000),
      now - 1_000
    ),
    zoko: updateEngineStatsOnSuccess(
      updateEngineStatsOnSuccess(undefined, 140, now - 4_000),
      160,
      now - 1_000
    ),
  };

  const ranked = rankServers({ capable, health: [], telemetry, failed: [], now });
  assert.equal(ranked[0].id, "zoko", "fast healthy EWMA engine leads");
  assert.equal(
    ranked.findIndex((s) => s.id === "megaplay") > ranked.findIndex((s) => s.id === "vidhawk"),
    true,
    "cooling-down EWMA engine sinks behind unmeasured engines"
  );

  recordAutoServerSuccess("zoko", 150, now);
  recordAutoServerFailure("megaplay", now - 2_000);
  recordAutoServerFailure("megaplay", now - 1_000);

  const probed = await probeServers(ids, 6, "sub");
  assert.equal(probed.find((row) => row.id === "zoko")?.ok, true);
  assert.equal(probed.find((row) => row.id === "megaplay")?.ok, false);

  const pings = buildServerPingsFromTelemetry(telemetry, now);
  assert.equal(pings.find((p) => p.id === "zoko")?.ok, true);
  assert.equal(pings.find((p) => p.id === "zoko")?.measured, true);
  assert.equal(pings.find((p) => p.id === "megaplay")?.ok, false);
  assert.equal(pings.find((p) => p.id === "vidhawk")?.measured, false);
  assert.equal(computeHealthStatus(true, pings), "degraded");
  assert.equal(computeHealthStatus(true, buildServerPingsFromTelemetry({}, now)), "online");
  assert.equal(computeHealthStatus(false, pings), "offline");
  resetAutoServerTelemetry();
});
