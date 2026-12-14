import test from "node:test";
import assert from "node:assert/strict";
import {
  PLAYER_SETTINGS_DEFAULTS,
  downloadConcurrencyFor,
  sanitizePlayerSettings,
  subtitleBoxStyle,
} from "../../src/lib/playerSettings";
import { isProgressiveVideoUrl, parseSourcePayload } from "../../src/lib/nativeSource";
import { decodeZokoPayload, parseKurokoPayload } from "../../api/source";

test("sanitizePlayerSettings restores defaults for malformed, out-of-range, or unsafe inputs", () => {
  const clean = sanitizePlayerSettings({
    subtitles: {
      enabledMode: "invalid",
      size: 9999,
      font: "comic-sans",
      weight: "ultra",
      color: "javascript:alert(1)",
      bgOpacity: -50,
      bgColor: "neon",
      edge: "glow",
      position: "sideways",
      offset: 42,
    },
    playback: {
      defaultSpeed: 99,
      preferredQuality: 4000,
      seekStep: 999,
      upNextSeconds: 100,
      autoSkipIntro: "yes",
    },
    downloads: {
      speedMode: "ludicrous",
      defaultQuality: 144,
    },
  });

  assert.equal(clean.subtitles.enabledMode, PLAYER_SETTINGS_DEFAULTS.subtitles.enabledMode);
  assert.equal(clean.subtitles.size, 200);
  assert.equal(clean.subtitles.font, PLAYER_SETTINGS_DEFAULTS.subtitles.font);
  assert.equal(clean.subtitles.color, PLAYER_SETTINGS_DEFAULTS.subtitles.color);
  assert.equal(clean.subtitles.bgOpacity, 0);
  assert.equal(clean.subtitles.offset, 5);
  assert.equal(clean.playback.defaultSpeed, 1);
  assert.equal(clean.playback.preferredQuality, "auto");
  assert.equal(clean.playback.seekStep, 10);
  assert.equal(clean.playback.autoSkipIntro, false);
  assert.equal(clean.downloads.speedMode, "turbo");
  assert.equal(clean.downloads.defaultQuality, 720);
});

test("sanitizePlayerSettings preserves valid custom subtitle and playback settings", () => {
  const clean = sanitizePlayerSettings({
    subtitles: {
      enabledMode: "always",
      size: 135,
      font: "rounded",
      weight: "bold",
      color: "#ffe87a",
      bgOpacity: 0,
      bgColor: "glass",
      edge: "outline",
      position: "high",
      offset: -1.25,
    },
    playback: {
      defaultSpeed: 1.5,
      preferredQuality: 1080,
      autoSkipIntro: true,
      autoSkipOutro: true,
      seekStep: 15,
      upNextSeconds: 3,
    },
    streaming: {
      universalOwnPlayer: false,
      parallelRace: true,
    },
    downloads: {
      speedMode: "saver",
      defaultQuality: 480,
      includeSubtitles: false,
    },
    performance: {
      liteGlass: true,
    },
  });

  assert.equal(clean.subtitles.size, 135);
  assert.equal(clean.subtitles.color, "#ffe87a");
  assert.equal(clean.subtitles.offset, -1.25);
  assert.equal(clean.playback.defaultSpeed, 1.5);
  assert.equal(clean.playback.preferredQuality, 1080);
  assert.equal(clean.playback.autoSkipIntro, true);
  assert.equal(clean.streaming.universalOwnPlayer, false);
  assert.equal(clean.downloads.speedMode, "saver");
  assert.equal(clean.performance.liteGlass, true);
});

test("downloadConcurrencyFor scales concurrency by speed mode", () => {
  assert.deepEqual(downloadConcurrencyFor("turbo"), { start: 20, max: 32 });
  assert.deepEqual(downloadConcurrencyFor("balanced"), { start: 12, max: 18 });
  assert.deepEqual(downloadConcurrencyFor("saver"), { start: 6, max: 8 });
});

test("subtitleBoxStyle produces transparent background at 0% opacity and glass filter when glass selected", () => {
  const minimal = subtitleBoxStyle({
    ...PLAYER_SETTINGS_DEFAULTS.subtitles,
    bgOpacity: 0,
    edge: "outline",
  });
  assert.equal(minimal.backgroundColor, "transparent");
  assert.ok(String(minimal.textShadow).includes("-1.5px"));

  const glass = subtitleBoxStyle({
    ...PLAYER_SETTINGS_DEFAULTS.subtitles,
    bgOpacity: 60,
    bgColor: "glass",
  });
  assert.ok(String(glass.backdropFilter).includes("blur("));
});

test("decodeZokoPayload decodes XOR-obfuscated stream JSON safely", () => {
  const key = "otaku-embed-v1";
  const plain = JSON.stringify({
    src: "https://hls.example.com/master.m3u8",
    subtitles: [{ label: "English", src: "https://subs.example.com/en.vtt" }],
  });
  const bytes = Buffer.from(plain, "utf-8");
  const xored = Buffer.alloc(bytes.length);
  for (let i = 0; i < bytes.length; i += 1) {
    xored[i] = bytes[i] ^ key.charCodeAt(i % key.length);
  }
  const decoded = decodeZokoPayload(xored.toString("base64"));
  const parsed = parseSourcePayload(decoded);
  assert.ok(parsed);
  assert.equal(parsed.playlist, "https://hls.example.com/master.m3u8");
  assert.deepEqual(parsed.tracks, [{ url: "https://subs.example.com/en.vtt", label: "English" }]);
});

test("parseSourcePayload extracts MegaVid master.txt playlists and Intro/Outro chapters while ignoring thumbnail tracks", () => {
  const parsed = parseSourcePayload({
    status: "ok",
    source: "https://cdn.example.com/master.txt",
    tracks: [
      { file: "https://cdn.example.com/thumbs.vtt", kind: "thumbnails" },
      { file: "https://cdn.example.com/en.vtt", label: "English", kind: "captions" },
    ],
    chapters: [
      { title: "Intro", start: 85, end: 175 },
      { title: "Outro", start: 1320, end: 1410 },
    ],
  });
  assert.ok(parsed);
  assert.equal(parsed.playlist, "https://cdn.example.com/master.txt");
  assert.deepEqual(parsed.tracks, [{ url: "https://cdn.example.com/en.vtt", label: "English" }]);
  assert.deepEqual(parsed.intro, { start: 85, end: 175 });
  assert.deepEqual(parsed.outro, { start: 1320, end: 1410 });
});

test("Anime Cinema default subtitles use transparent backdrop and vector stroke", () => {
  assert.equal(PLAYER_SETTINGS_DEFAULTS.subtitles.font, "cinema");
  assert.equal(PLAYER_SETTINGS_DEFAULTS.subtitles.edge, "cinema");
  assert.equal(PLAYER_SETTINGS_DEFAULTS.subtitles.bgOpacity, 0);
  assert.equal(PLAYER_SETTINGS_DEFAULTS.performance.ambientGlow, true);

  const style = subtitleBoxStyle(PLAYER_SETTINGS_DEFAULTS.subtitles);
  assert.equal(style.backgroundColor, "transparent");
  assert.equal(style.paintOrder, "stroke fill");
  assert.ok(String(style.WebkitTextStroke).includes("rgba("));
});

test("isProgressiveVideoUrl routes extensionless HLS playlists to hls.js and only keeps mp4/webm/ogg progressive", () => {
  assert.equal(isProgressiveVideoUrl("https://cdn.example.com/uwu/v1/abc123"), false);
  assert.equal(isProgressiveVideoUrl("https://kuroko.cc/p/stream/xyz"), false);
  assert.equal(isProgressiveVideoUrl("https://cdn.example.com/master.m3u8"), false);
  assert.equal(isProgressiveVideoUrl("https://cdn.example.com/video.mp4?token=1"), true);
  assert.equal(isProgressiveVideoUrl("https://cdn.example.com/clip.webm"), true);
});

test("parseKurokoPayload extracts Anikoto/AnimeSalt HLS playlists and unwraps proxied subtitle URLs", () => {
  const parsed = parseKurokoPayload(
    {
      intro: { start: 90, end: 180 },
      servers: [
        {
          provider: "anikoto",
          type: "sub",
          url: "https://cdn.anikoto.test/hls/master.m3u8",
          isM3U8: true,
          subs: [
            { url: "/api/stream?url=https%3A%2F%2Fsubs.anikoto.test%2Fen.vtt", label: "English" },
          ],
        },
        {
          provider: "animesalt",
          type: "dub",
          url: "https://cdn.salt.test/hls/dub.m3u8",
          isM3U8: true,
          subs: [],
        },
      ],
    },
    "sub"
  );
  assert.ok(parsed);
  assert.equal(parsed.playlist, "https://cdn.anikoto.test/hls/master.m3u8");
  assert.deepEqual(parsed.tracks, [{ url: "https://subs.anikoto.test/en.vtt", label: "English" }]);
  assert.deepEqual(parsed.intro, { start: 90, end: 180 });

  const dub = parseKurokoPayload(
    {
      servers: [
        { provider: "anikoto", type: "sub", url: "https://cdn.anikoto.test/hls/sub.m3u8", isM3U8: true },
        { provider: "animesalt", type: "dub", url: "https://cdn.salt.test/hls/dub.m3u8", isM3U8: true },
      ],
    },
    "dub"
  );
  assert.equal(dub?.playlist, "https://cdn.salt.test/hls/dub.m3u8");
});

