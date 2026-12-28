import test from "node:test";
import assert from "node:assert/strict";
import {
  PLAYER_SETTINGS_DEFAULTS,
  downloadConcurrencyFor,
  isGlassSubtitlePreset,
  isSubtitleGlassBox,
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
      adaptiveContrast: "always",
    },
    playback: {
      defaultSpeed: 99,
      preferredQuality: 4000,
      seekStep: 999,
      upNextSeconds: 100,
      autoSkipIntro: "yes",
      autoSkipRecap: 1,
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
  assert.equal(clean.subtitles.offset, 30);
  assert.equal(clean.subtitles.adaptiveContrast, false);
  assert.equal(PLAYER_SETTINGS_DEFAULTS.subtitles.adaptiveContrast, false);
  assert.equal(clean.playback.defaultSpeed, 1);
  assert.equal(clean.playback.preferredQuality, "auto");
  assert.equal(clean.playback.seekStep, 10);
  assert.equal(clean.playback.autoSkipIntro, false);
  assert.equal(clean.playback.autoSkipRecap, false);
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
      adaptiveContrast: true,
    },
    playback: {
      defaultSpeed: 1.5,
      preferredQuality: 1080,
      autoSkipIntro: true,
      autoSkipOutro: true,
      autoSkipRecap: true,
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
      graphicsTier: "balanced",
    },
  });

  assert.equal(clean.subtitles.size, 135);
  assert.equal(clean.subtitles.color, "#ffe87a");
  assert.equal(clean.subtitles.offset, -1.25);
  assert.equal(clean.subtitles.adaptiveContrast, true);
  assert.equal(clean.playback.defaultSpeed, 1.5);
  assert.equal(clean.playback.preferredQuality, 1080);
  assert.equal(clean.playback.autoSkipIntro, true);
  assert.equal(clean.playback.autoSkipRecap, true);
  assert.equal(clean.streaming.universalOwnPlayer, false);
  assert.equal(clean.downloads.speedMode, "saver");
  assert.equal(clean.performance.liteGlass, true);
  assert.equal(clean.performance.graphicsTier, "balanced");
});

test("sanitizePlayerSettings clamps subtitle offset to -30..+30s in 0.05s steps", () => {
  assert.equal(sanitizePlayerSettings({ subtitles: { offset: -45 } }).subtitles.offset, -30);
  assert.equal(sanitizePlayerSettings({ subtitles: { offset: 31.5 } }).subtitles.offset, 30);
  assert.equal(sanitizePlayerSettings({ subtitles: { offset: 1.23 } }).subtitles.offset, 1.25);
  assert.equal(sanitizePlayerSettings({ subtitles: { offset: -0.05 } }).subtitles.offset, -0.05);
  assert.equal(sanitizePlayerSettings({ subtitles: { offset: -0.01 } }).subtitles.offset, 0);
});

test("downloadConcurrencyFor scales concurrency by speed mode", () => {
  assert.deepEqual(downloadConcurrencyFor("turbo"), { start: 20, max: 32 });
  assert.deepEqual(downloadConcurrencyFor("balanced"), { start: 12, max: 18 });
  assert.deepEqual(downloadConcurrencyFor("saver"), { start: 6, max: 8 });
});

test("subtitleBoxStyle produces transparent background at 0% opacity and CSS variable for glass preset without inline backdropFilter", () => {
  const minimalSub = {
    ...PLAYER_SETTINGS_DEFAULTS.subtitles,
    bgOpacity: 0,
    edge: "outline" as const,
  };
  const minimal = subtitleBoxStyle(minimalSub);
  assert.equal(minimal.backgroundColor, "transparent");
  assert.equal(isGlassSubtitlePreset(minimalSub), false);
  assert.ok(String(minimal.textShadow).includes("-1.5px"));
  assert.equal(isSubtitleGlassBox({ ...PLAYER_SETTINGS_DEFAULTS.subtitles, bgOpacity: 0, bgColor: "glass" }), false);

  const glassSub = {
    ...PLAYER_SETTINGS_DEFAULTS.subtitles,
    bgOpacity: 60,
    bgColor: "glass" as const,
  };
  const glass = subtitleBoxStyle(glassSub) as Record<string, unknown>;
  assert.equal(isGlassSubtitlePreset(glassSub), true);
  assert.equal(isSubtitleGlassBox(glassSub), true);
  assert.equal(glass.backdropFilter, undefined);
  assert.equal(glass.WebkitBackdropFilter, undefined);
  assert.equal(glass.backgroundColor, undefined);
  assert.equal(glass["--subtitle-glass-alpha"], "0.49");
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

test("Anime Cinema default subtitles use transparent backdrop, safe stroke fallback, and vector stroke when supported", () => {
  assert.equal(PLAYER_SETTINGS_DEFAULTS.subtitles.font, "cinema");
  assert.equal(PLAYER_SETTINGS_DEFAULTS.subtitles.edge, "cinema");
  assert.equal(PLAYER_SETTINGS_DEFAULTS.subtitles.bgOpacity, 0);
  assert.equal(PLAYER_SETTINGS_DEFAULTS.performance.ambientGlow, true);

  const originalCSS = globalThis.CSS;
  try {
    // Unsupported engine / Node environment: falls back to crisp layered textShadow without paintOrder
    Object.defineProperty(globalThis, "CSS", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    const fallbackStyle = subtitleBoxStyle(PLAYER_SETTINGS_DEFAULTS.subtitles);
    assert.equal(fallbackStyle.backgroundColor, "transparent");
    assert.equal(fallbackStyle.paintOrder, undefined);
    assert.equal(fallbackStyle.WebkitTextStroke, undefined);
    assert.ok(String(fallbackStyle.textShadow).includes("-1.5px -1.5px 0 rgba(5, 8, 14"));

    // Engine supporting paint-order: stroke fill (Chrome 123+, Safari 17+, Firefox)
    Object.defineProperty(globalThis, "CSS", {
      value: {
        supports: (prop: string, value?: string) => prop === "paint-order" && value === "stroke fill",
      },
      configurable: true,
      writable: true,
    });
    const modernStyle = subtitleBoxStyle(PLAYER_SETTINGS_DEFAULTS.subtitles);
    assert.equal(modernStyle.backgroundColor, "transparent");
    assert.equal(modernStyle.paintOrder, "stroke fill");
    assert.ok(String(modernStyle.WebkitTextStroke).includes("rgba("));
  } finally {
    Object.defineProperty(globalThis, "CSS", {
      value: originalCSS,
      configurable: true,
      writable: true,
    });
  }
});

test("subtitleBoxStyle computes clamped pixel font sizes without cqi, vw, or clamp()", () => {
  const sub = PLAYER_SETTINGS_DEFAULTS.subtitles; // size = 105 -> min 14px, max 40px

  const mobile = subtitleBoxStyle(sub, false, 360);
  assert.equal(mobile.fontSize, "14px");

  const landscape = subtitleBoxStyle(sub, false, 640);
  assert.equal(landscape.fontSize, "21px");

  const desktop = subtitleBoxStyle(sub, false, 960);
  assert.equal(desktop.fontSize, "32px");

  const fullscreen = subtitleBoxStyle(sub, false, 1920);
  assert.equal(fullscreen.fontSize, "40px");

  // Missing, zero, or invalid widths fall back to a valid pixel size (never 0px or NaNpx)
  for (const width of [undefined, 0, -100, Number.NaN]) {
    const fallback = subtitleBoxStyle(sub, false, width);
    assert.match(String(fallback.fontSize), /^\d+px$/);
    assert.notEqual(fallback.fontSize, "0px");
    assert.equal(String(fallback.fontSize).includes("clamp"), false);
    assert.equal(String(fallback.fontSize).includes("cqi"), false);
  }

  // Compact preview preserves signature and emits a clamped pixel size without vw or clamp()
  const compactDefault = subtitleBoxStyle(sub, true);
  assert.match(String(compactDefault.fontSize), /^\d+px$/);
  assert.equal(String(compactDefault.fontSize).includes("vw"), false);
  assert.equal(String(compactDefault.fontSize).includes("clamp"), false);

  const compactSmall = subtitleBoxStyle(sub, true, 360);
  assert.equal(compactSmall.fontSize, "15px");
  const compactLarge = subtitleBoxStyle(sub, true, 1600);
  assert.equal(compactLarge.fontSize, "24px");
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

