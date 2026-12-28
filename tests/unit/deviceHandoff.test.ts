import test from "node:test";
import assert from "node:assert/strict";
import {
  buildHandoffRoute,
  createDeviceHandoffController,
  detectDeviceLabel,
  formatHandoffPrompt,
  handoffDismissKey,
  pickHandoffCandidate,
  shouldBroadcastHandoff,
  type DevicePlaybackPresence,
} from "../../src/lib/deviceHandoff";

test("shouldBroadcastHandoff throttles repeated updates for the same episode and allows immediate episode switches", () => {
  assert.equal(
    shouldBroadcastHandoff({
      prev: null,
      next: { animeId: "can-1", animeTitle: "Test", episodeNumber: 1, currentTime: 30 },
      nowMs: 10_000,
    }),
    true
  );

  assert.equal(
    shouldBroadcastHandoff({
      prev: { animeId: "can-1", episodeNumber: 1, sentAt: 10_000 },
      next: { animeId: "can-1", animeTitle: "Test", episodeNumber: 1, currentTime: 34 },
      nowMs: 14_000,
    }),
    false
  );

  assert.equal(
    shouldBroadcastHandoff({
      prev: { animeId: "can-1", episodeNumber: 1, sentAt: 10_000 },
      next: { animeId: "can-1", animeTitle: "Test", episodeNumber: 1, currentTime: 45 },
      nowMs: 21_000,
    }),
    true
  );

  // Switching episode bypasses throttle
  assert.equal(
    shouldBroadcastHandoff({
      prev: { animeId: "can-1", episodeNumber: 1, sentAt: 10_000 },
      next: { animeId: "can-1", animeTitle: "Test", episodeNumber: 2, currentTime: 5 },
      nowMs: 11_000,
    }),
    true
  );
});

test("pickHandoffCandidate filters self, stale, dismissed, and already-synced playback, choosing the newest remote device", () => {
  const now = 1_000_000;
  const self: DevicePlaybackPresence = {
    deviceId: "dev-self",
    deviceName: "Mac",
    animeId: "can-1",
    animeTitle: "Show A",
    episodeNumber: 3,
    currentTime: 200,
    updatedAt: now - 1_000,
  };
  const olderRemote: DevicePlaybackPresence = {
    deviceId: "dev-phone",
    deviceName: "Android Phone",
    animeId: "can-1",
    animeTitle: "Show A",
    episodeNumber: 4,
    currentTime: 512,
    updatedAt: now - 30_000,
  };
  const newerRemote: DevicePlaybackPresence = {
    deviceId: "dev-ipad",
    deviceName: "iPad",
    animeId: "can-2",
    animeTitle: "Show B",
    episodeNumber: 7,
    currentTime: 785,
    updatedAt: now - 5_000,
  };

  const best = pickHandoffCandidate({
    presences: [self, olderRemote, newerRemote],
    selfDeviceId: "dev-self",
    nowMs: now,
  });
  assert.equal(best?.deviceId, "dev-ipad");
  assert.equal(formatHandoffPrompt(best!), "Continue Ep 7 at 13:05 from iPad?");
  assert.equal(buildHandoffRoute(best!), "/watch/can-2/7?t=785");

  // Dismissing the newest falls back to the older valid remote
  const dismissed = new Set([handoffDismissKey(newerRemote)]);
  const nextBest = pickHandoffCandidate({
    presences: [self, olderRemote, newerRemote],
    selfDeviceId: "dev-self",
    nowMs: now,
    dismissedKeys: dismissed,
  });
  assert.equal(nextBest?.deviceId, "dev-phone");

  // Watching the exact same episode within 15s suppresses handoff
  const suppressed = pickHandoffCandidate({
    presences: [olderRemote],
    selfDeviceId: "dev-self",
    nowMs: now,
    localPlayback: { animeId: "can-1", animeTitle: "Show A", episodeNumber: 4, currentTime: 518 },
  });
  assert.equal(suppressed, null);
});

test("detectDeviceLabel and createDeviceHandoffController handle signed-out and unconfigured states safely", async () => {
  assert.equal(detectDeviceLabel("Mozilla/5.0 (Linux; Android 14; Mobile)"), "Android Phone");
  assert.equal(detectDeviceLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)"), "iPhone");
  assert.equal(detectDeviceLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)"), "Mac");

  const signedOutCtrl = createDeviceHandoffController({
    userId: null,
    onRemotePresences: () => {},
    isConfigured: true,
  });
  assert.equal(await signedOutCtrl.start(), false);
  signedOutCtrl.broadcast({ animeId: "can-1", animeTitle: "A", episodeNumber: 1, currentTime: 20 });
  signedOutCtrl.stop();

  const unconfiguredCtrl = createDeviceHandoffController({
    userId: "user-123",
    onRemotePresences: () => {},
    isConfigured: false,
  });
  assert.equal(await unconfiguredCtrl.start(), false);
  unconfiguredCtrl.stop();
});
