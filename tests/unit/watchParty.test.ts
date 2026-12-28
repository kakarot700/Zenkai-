import test from "node:test";
import assert from "node:assert/strict";
import {
  computeDriftLockAction,
  computeRttCompensatedTargetTime,
  createWatchPartySession,
  generateRoomCode,
  normalizeRoomCode,
} from "../../src/lib/watchParty";

test("generateRoomCode and normalizeRoomCode produce clean uppercase room codes", () => {
  const code = generateRoomCode(6);
  assert.equal(code.length, 6);
  assert.match(code, /^[A-Z2-9]{6}$/);
  assert.equal(normalizeRoomCode("  zk-49 af! "), "ZK49AF");
  assert.equal(normalizeRoomCode(null), "");
});

test("computeRttCompensatedTargetTime adds clamped one-way latency while playing and holds steady when paused", () => {
  const playingTarget = computeRttCompensatedTargetTime({
    remoteTime: 120,
    playing: true,
    playbackRate: 1,
    sentAt: 10_000,
    nowMs: 10_400,
  });
  assert.equal(playingTarget, 120.4);

  // Explicit RTT halves round-trip latency
  const rttTarget = computeRttCompensatedTargetTime({
    remoteTime: 120,
    playing: true,
    playbackRate: 1.5,
    sentAt: 10_000,
    nowMs: 10_400,
    rttMs: 200,
  });
  assert.equal(rttTarget, 120.15);

  // Clock skew > 2.5s is clamped safely
  const clampedTarget = computeRttCompensatedTargetTime({
    remoteTime: 50,
    playing: true,
    playbackRate: 1,
    sentAt: 1_000,
    nowMs: 50_000,
  });
  assert.equal(clampedTarget, 52.5);

  // Paused playback does not extrapolate
  const pausedTarget = computeRttCompensatedTargetTime({
    remoteTime: 42,
    playing: false,
    playbackRate: 1,
    sentAt: 10_000,
    nowMs: 11_000,
  });
  assert.equal(pausedTarget, 42);
});

test("computeDriftLockAction uses gentle 0.96x-1.04x rate drift-lock and hard-seeks only beyond 1.5s", () => {
  // Within deadband -> no adjustment
  const calm = computeDriftLockAction({
    localTime: 100,
    targetTime: 100.1,
    playing: true,
    baseRate: 1,
  });
  assert.equal(calm.mode, "none");
  assert.equal(calm.playbackRate, 1);

  // Moderate lag behind host (+0.8s) -> gentle speed-up within 1.00..1.04x
  const behind = computeDriftLockAction({
    localTime: 100,
    targetTime: 100.8,
    playing: true,
    baseRate: 1,
  });
  assert.equal(behind.mode, "rate");
  assert.ok(behind.playbackRate > 1 && behind.playbackRate <= 1.04);

  // Moderate lead ahead of host (-1.2s) -> gentle slow-down within 0.96..1.00x
  const ahead = computeDriftLockAction({
    localTime: 101.2,
    targetTime: 100,
    playing: true,
    baseRate: 1,
  });
  assert.equal(ahead.mode, "rate");
  assert.ok(ahead.playbackRate >= 0.96 && ahead.playbackRate < 1);

  // Large drift (> 1.5s) -> hard seek
  const farDrift = computeDriftLockAction({
    localTime: 100,
    targetTime: 103.5,
    playing: true,
    baseRate: 1,
  });
  assert.equal(farDrift.mode, "seek");
  assert.equal(farDrift.targetTime, 103.5);
});

test("createWatchPartySession degrades cleanly to unavailable/offline without errors and still echoes local reactions", async () => {
  const statuses: string[] = [];
  const reactions: string[] = [];

  const session = createWatchPartySession({
    roomCode: "TEST99",
    participantName: "Tester",
    role: "host",
    isConfigured: false,
    onStatusChange: (s) => statuses.push(s),
    onReaction: (evt) => reactions.push(evt.emoji),
  });

  const finalStatus = await session.connect();
  assert.equal(finalStatus, "unavailable");
  assert.ok(statuses.includes("unavailable"));

  // Local reactions still fire cleanly in unconfigured mode
  session.sendReaction("🔥");
  assert.deepEqual(reactions, ["🔥"]);

  // Broadcast sync is a safe no-op when not connected
  session.broadcastSync({ kind: "sync", playing: true, currentTime: 12, playbackRate: 1 });
  session.disconnect();

  const offlineSession = createWatchPartySession({
    roomCode: "OFF123",
    participantName: "Tester",
    role: "guest",
    isConfigured: true,
    isOnline: () => false,
  });
  assert.equal(await offlineSession.connect(), "offline");
  offlineSession.disconnect();
});
