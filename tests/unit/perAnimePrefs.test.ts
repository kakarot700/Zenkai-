import test from "node:test";
import assert from "node:assert/strict";
import usePerAnimePrefs, {
  resolveEffectiveAnimePrefs,
  sanitizePerAnimePrefs,
  sanitizeSinglePerAnimePref,
} from "../../src/lib/perAnimePrefs";
import usePlayerSettings from "../../src/lib/playerSettings";
import { mergeCloudSnapshot, type CloudSnapshot } from "../../src/lib/cloudSyncModel";

const DEFAULT_PLAYER_SETTINGS = usePlayerSettings.getState();

test("resolveEffectiveAnimePrefs falls back cleanly to global settings when no override exists", () => {
  const effective = resolveEffectiveAnimePrefs("anime-123", {}, DEFAULT_PLAYER_SETTINGS);
  assert.equal(effective.hasOverride, false);
  assert.equal(effective.lang, DEFAULT_PLAYER_SETTINGS.playback.defaultLang);
  assert.equal(effective.speed, DEFAULT_PLAYER_SETTINGS.playback.defaultSpeed);
  assert.equal(effective.subtitleOffset, DEFAULT_PLAYER_SETTINGS.subtitles.offset);
  assert.deepEqual(effective.audio, DEFAULT_PLAYER_SETTINGS.audio);
});

test("resolveEffectiveAnimePrefs merges partial per-anime overrides with global defaults", () => {
  const map = sanitizePerAnimePrefs({
    "anime-123": {
      lang: "dub",
      speed: 1.5,
      audio: { lateNightLimiter: true },
      updatedAt: 1700000000000,
    },
  });

  const effective = resolveEffectiveAnimePrefs("anime-123", map, DEFAULT_PLAYER_SETTINGS);
  assert.equal(effective.hasOverride, true);
  assert.equal(effective.lang, "dub");
  assert.equal(effective.speed, 1.5);
  assert.equal(effective.subtitleOffset, DEFAULT_PLAYER_SETTINGS.subtitles.offset);
  assert.equal(effective.audio.lateNightLimiter, true);
  assert.equal(effective.audio.dialogueClarity, DEFAULT_PLAYER_SETTINGS.audio.dialogueClarity);
  assert.equal(effective.audio.spatialCrossfeed, DEFAULT_PLAYER_SETTINGS.audio.spatialCrossfeed);
});

test("sanitizeSinglePerAnimePref clamps speed and subtitleOffset and drops empty entries", () => {
  assert.equal(sanitizeSinglePerAnimePref({ updatedAt: 100 }), null);
  assert.equal(sanitizeSinglePerAnimePref(null), null);

  const sanitized = sanitizeSinglePerAnimePref({
    lang: "sub",
    speed: 4.5,
    subtitleOffset: 99,
    updatedAt: 500,
  });
  assert.ok(sanitized);
  assert.equal(sanitized.lang, "sub");
  assert.equal(sanitized.speed, 2);
  assert.equal(sanitized.subtitleOffset, 30);
  assert.equal(sanitized.updatedAt, 500);
});

test("usePerAnimePrefs store sets, merges, and clears per-anime overrides", () => {
  usePerAnimePrefs.getState().resetAll();
  usePerAnimePrefs.getState().setAnimePref("show-a", { lang: "dub", speed: 1.25 });
  usePerAnimePrefs.getState().setAnimePref("show-a", { subtitleOffset: -0.5 });

  const stored = usePerAnimePrefs.getState().prefs["show-a"];
  assert.ok(stored);
  assert.equal(stored.lang, "dub");
  assert.equal(stored.speed, 1.25);
  assert.equal(stored.subtitleOffset, -0.5);

  usePerAnimePrefs.getState().clearAnimePref("show-a");
  assert.equal(usePerAnimePrefs.getState().prefs["show-a"], undefined);
});

test("cloudSyncModel preserves perAnimePrefs inside player domain and extended ListEntry metadata", () => {
  const guest: CloudSnapshot = {
    userlist: {
      entries: {
        "show-a": {
          status: "completed",
          rating: 9,
          addedAt: 100,
          updatedAt: 200,
          tags: ["Comfort", "Rewatch"],
          rewatchCount: 2,
          notes: "Episode 10 is peak.",
        },
      },
      watched: { "show-a:sub": [1, 2, 3] },
      events: [100],
    },
    profile: { favoriteIds: ["show-a"] },
    watchHistory: [],
    glass: null,
    player: {
      playback: { defaultLang: "sub" },
      perAnimePrefs: {
        "show-a": { lang: "dub", speed: 1.25, updatedAt: 200 },
      },
    },
    notifications: null,
  };

  const merged = mergeCloudSnapshot(guest, null);
  assert.deepEqual(merged.userlist.entries["show-a"].tags, ["Comfort", "Rewatch"]);
  assert.equal(merged.userlist.entries["show-a"].rewatchCount, 2);
  assert.equal(merged.userlist.entries["show-a"].notes, "Episode 10 is peak.");
  assert.deepEqual(merged.player?.perAnimePrefs, {
    "show-a": { lang: "dub", speed: 1.25, updatedAt: 200 },
  });
});
