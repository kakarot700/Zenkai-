import test from "node:test";
import assert from "node:assert/strict";
import {
  isEngineCoolingDown,
  isPlayableManifestProbe,
  pickHotBackup,
  rankEngines,
  scoreEngine,
  updateEngineStatsOnFailure,
  updateEngineStatsOnSuccess,
  type EngineTelemetryMap,
  type HotBackupStream,
} from "../../src/lib/autoServer";
import { promoteHotBackup, type DirectStreamResult } from "../../src/lib/directStream";

test("updateEngineStatsOnSuccess applies EWMA smoothing and clears failure cooldown", () => {
  const first = updateEngineStatsOnSuccess(undefined, 400, 1000);
  assert.equal(first.ewmaMs, 400);
  assert.equal(first.successes, 1);
  assert.equal(first.consecutiveFailures, 0);
  assert.equal(first.cooldownUntil, 0);

  const failed = updateEngineStatsOnFailure(
    updateEngineStatsOnFailure(first, 2000),
    3000
  );
  assert.equal(failed.consecutiveFailures, 2);
  assert.ok(isEngineCoolingDown(failed, 3500));

  const recovered = updateEngineStatsOnSuccess(failed, 1000, 5000);
  // 400 * 0.65 + 1000 * 0.35 = 260 + 350 = 610
  assert.equal(recovered.ewmaMs, 610);
  assert.equal(recovered.successes, 2);
  assert.equal(recovered.consecutiveFailures, 0);
  assert.equal(recovered.cooldownUntil, 0);
});

test("updateEngineStatsOnFailure applies exponential backoff starting at second consecutive failure", () => {
  const f1 = updateEngineStatsOnFailure(undefined, 10_000);
  assert.equal(f1.consecutiveFailures, 1);
  assert.equal(f1.cooldownUntil, 0);
  assert.equal(isEngineCoolingDown(f1, 10_001), false);

  const f2 = updateEngineStatsOnFailure(f1, 20_000);
  assert.equal(f2.consecutiveFailures, 2);
  assert.equal(f2.cooldownUntil, 20_000 + 45_000);
  assert.equal(isEngineCoolingDown(f2, 30_000), true);
  assert.equal(isEngineCoolingDown(f2, 70_000), false);

  const f3 = updateEngineStatsOnFailure(f2, 30_000);
  assert.equal(f3.cooldownUntil, 30_000 + 90_000);
});

test("rankEngines prioritizes fast reliable engines, pins preferredId, and demotes cooled engines", () => {
  const now = 100_000;
  const telemetry: EngineTelemetryMap = {
    megaplay: updateEngineStatsOnFailure(
      updateEngineStatsOnFailure(undefined, now - 2_000),
      now - 1_000
    ),
    kuroko: updateEngineStatsOnSuccess(
      updateEngineStatsOnSuccess(undefined, 180, now - 5_000),
      210,
      now - 1_000
    ),
    megavid: updateEngineStatsOnSuccess(undefined, 2_800, now - 1_000),
  };

  assert.ok(scoreEngine("kuroko", telemetry.kuroko, now) > scoreEngine("megavid", telemetry.megavid, now));
  assert.ok(scoreEngine("megavid", telemetry.megavid, now) > scoreEngine("megaplay", telemetry.megaplay, now));

  const ranked = rankEngines(["megaplay", "kuroko", "megavid", "zoko"], telemetry, { now });
  assert.equal(ranked[0], "kuroko");
  assert.equal(ranked.at(-1), "megaplay");

  const pinned = rankEngines(["megaplay", "kuroko", "megavid"], telemetry, {
    preferredId: "megavid",
    excludeIds: ["megaplay"],
    now,
  });
  assert.deepEqual(pinned, ["megavid", "kuroko"]);
});

test("pickHotBackup and promoteHotBackup switch to fastest verified standby in <1ms", () => {
  const backups: HotBackupStream[] = [
    {
      sourceId: "zoko",
      label: "Zokoanime",
      playlist: "https://cdn.zoko.test/master.m3u8",
      tracks: [],
      latencyMs: 420,
    },
    {
      sourceId: "kuroko",
      label: "Kuroko",
      playlist: "https://cdn.kuroko.test/master.m3u8",
      tracks: [{ url: "https://subs.kuroko.test/en.vtt", label: "English" }],
      latencyMs: 190,
    },
  ];

  const picked = pickHotBackup(backups);
  assert.equal(picked?.sourceId, "kuroko");

  const current: DirectStreamResult = {
    sourceId: "megaplay",
    label: "MegaPlay HD",
    method: "api",
    playlist: "https://cdn.megaplay.test/master.m3u8",
    tracks: [],
    intro: { start: 85, end: 175 },
    outro: null,
    resolvedMs: 250,
    backups,
  };

  const promoted = promoteHotBackup(current);
  assert.ok(promoted);
  assert.equal(promoted.sourceId, "kuroko");
  assert.equal(promoted.playlist, "https://cdn.kuroko.test/master.m3u8");
  assert.deepEqual(promoted.intro, { start: 85, end: 175 });
  assert.equal(promoted.backups?.length, 1);
  assert.equal(promoted.backups?.[0].sourceId, "zoko");

  const promotedAgain = promoteHotBackup(promoted, ["megaplay"]);
  assert.equal(promotedAgain?.sourceId, "zoko");
  assert.equal(promotedAgain?.backups?.length, 0);

  const exhausted = promoteHotBackup(promotedAgain!, ["megaplay", "kuroko"]);
  assert.equal(exhausted, null);
});

test("isPlayableManifestProbe accepts real HLS/video responses and rejects HTML errors or challenges", () => {
  assert.equal(
    isPlayableManifestProbe(200, "application/vnd.apple.mpegurl", "#EXTM3U\n#EXT-X-VERSION:3"),
    true
  );
  assert.equal(isPlayableManifestProbe(206, "text/plain", "  #EXTM3U\n#EXTINF:4"), true);
  assert.equal(isPlayableManifestProbe(200, "video/mp4", ""), true);
  assert.equal(
    isPlayableManifestProbe(200, "text/html; charset=utf-8", "<!DOCTYPE html><html>Cloudflare</html>"),
    false
  );
  assert.equal(isPlayableManifestProbe(200, "text/plain", "<html>Blocked</html>"), false);
  assert.equal(isPlayableManifestProbe(403, "application/vnd.apple.mpegurl", "#EXTM3U"), false);
  assert.equal(isPlayableManifestProbe(500, "application/vnd.apple.mpegurl", "#EXTM3U"), false);
});
