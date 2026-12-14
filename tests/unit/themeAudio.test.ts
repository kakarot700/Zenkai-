import test from "node:test";
import assert from "node:assert/strict";
import {
  audioContentDisposition,
  isAllowedAudioHost,
  safeAudioFilename,
  scoreAudioCandidate,
  type ScTrackCandidate,
} from "../../src/lib/themeAudio";

test("isAllowedAudioHost enforces strict HTTPS allowlist for theme audio hosts", () => {
  assert.equal(isAllowedAudioHost("https://api-v2.soundcloud.com/search/tracks"), true);
  assert.equal(isAllowedAudioHost("https://soundcloud.com/"), true);
  assert.equal(isAllowedAudioHost("https://cf-hls-opus-media.sndcdn.com/playlist.m3u8"), true);
  assert.equal(isAllowedAudioHost("https://tracks.soundcloud.cloud/audio.m4s"), true);

  // Reject non-HTTPS, internal/metadata hosts, and unrelated domains
  assert.equal(isAllowedAudioHost("http://api-v2.soundcloud.com/search"), false);
  assert.equal(isAllowedAudioHost("https://127.0.0.1/audio.m4a"), false);
  assert.equal(isAllowedAudioHost("https://169.254.169.254/latest/meta-data"), false);
  assert.equal(isAllowedAudioHost("https://evil-sndcdn.com/file.m4a"), false);
  assert.equal(isAllowedAudioHost("not-a-url"), false);
});

test("safeAudioFilename and audioContentDisposition sanitize path/header injection characters", () => {
  const safe = safeAudioFilename('Guren no Yumiya\r\n/..\\<evil>:"|?*', "Linked Horizon", "m4a");
  assert.equal(safe.endsWith(".m4a"), true);
  assert.equal(/[\r\n<>:"/\\|?*]/.test(safe), false);

  const disp = audioContentDisposition("紅蓮の弓矢 - Linked Horizon.m4a", false);
  assert.ok(disp.startsWith("attachment; filename=\""));
  assert.ok(disp.includes("filename*=UTF-8''"));
  assert.equal(/[\r\n]/.test(disp), false);

  const inlineDisp = audioContentDisposition("Blue Bird.m4a", true);
  assert.ok(inlineDisp.startsWith("inline; filename=\"Blue Bird.m4a\""));
});

test("scoreAudioCandidate favors full official tracks and rejects snippets, covers, and nightcore", () => {
  const fullTrack: ScTrackCandidate = {
    title: "Guren no Yumiya (Full) - Attack on Titan OP",
    duration: 215_000,
    user: { username: "Linked Horizon" },
    media: {
      transcodings: [
        {
          url: "https://api-v2.soundcloud.com/media/1/stream/hls",
          snipped: false,
          format: { protocol: "hls", mime_type: 'audio/mp4; codecs="mp4a.40.2"' },
        },
      ],
    },
  };
  const nightcoreCover: ScTrackCandidate = {
    title: "Guren no Yumiya [Nightcore Piano Cover]",
    duration: 185_000,
    user: { username: "RandomCovers" },
    media: {
      transcodings: [
        {
          url: "https://api-v2.soundcloud.com/media/2/stream/hls",
          snipped: false,
          format: { protocol: "hls", mime_type: "audio/mpeg" },
        },
      ],
    },
  };
  const snippedPreview: ScTrackCandidate = {
    title: "Guren no Yumiya",
    duration: 30_000,
    user: { username: "Linked Horizon" },
    media: {
      transcodings: [
        {
          url: "https://api-v2.soundcloud.com/media/3/stream/hls",
          snipped: true,
          format: { protocol: "hls", mime_type: "audio/mpeg" },
        },
      ],
    },
  };

  const fullScore = scoreAudioCandidate(fullTrack, "Guren no Yumiya", "Linked Horizon", "Attack on Titan");
  const coverScore = scoreAudioCandidate(nightcoreCover, "Guren no Yumiya", "Linked Horizon", "Attack on Titan");
  const snippetScore = scoreAudioCandidate(snippedPreview, "Guren no Yumiya", "Linked Horizon", "Attack on Titan");

  assert.ok(fullScore > 50, `expected high score for official full song, got ${fullScore}`);
  assert.ok(fullScore > coverScore + 60, `official (${fullScore}) must strongly beat cover (${coverScore})`);
  assert.ok(snippetScore <= -1000, `snipped 30s preview must be rejected, got ${snippetScore}`);
});
