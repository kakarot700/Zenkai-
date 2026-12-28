import test from "node:test";
import assert from "node:assert/strict";
import {
  buildUniversalEmbedUrls,
  extractStreamsFromHtml,
  UNIVERSAL_PROVIDER_HOSTS,
} from "../../src/lib/universalExtractor";

test("buildUniversalEmbedUrls returns expected URLs for all 6 universal providers", () => {
  for (const host of UNIVERSAL_PROVIDER_HOSTS) {
    const urls = buildUniversalEmbedUrls(host, "ani", "21", "1", "sub");
    assert.ok(urls.length >= 1, `expected URLs for ${host}`);
    assert.ok(urls[0].startsWith(host));
  }
  const tryMal = buildUniversalEmbedUrls("https://tryembed.us.cc", "mal", "16498", "3", "dub");
  assert.equal(tryMal[0], "https://tryembed.us.cc/embed/anime/mal/16498/3/dub?autoNext=false");
});

test("extractStreamsFromHtml extracts HLS, subtitles, and skip markers from inline JSON", () => {
  const html = `
    <html><body><script>
      window.__CONFIG__ = {
        "sources": [{"file": "https:\\/\\/cdn.stream.example\\/ep1\\/master.m3u8?token=abc"}],
        "tracks": [
          {"file": "https:\\/\\/cdn.stream.example\\/subs\\/en.vtt", "label": "English", "kind": "captions"},
          {"file": "https:\\/\\/cdn.stream.example\\/thumbs.vtt", "kind": "thumbnails"}
        ],
        "intro": {"start": 88, "end": 178},
        "outro": {"start": 1310, "end": 1400}
      };
    </script></body></html>
  `;
  const result = extractStreamsFromHtml(html, "https://vidhawk.buzz");
  assert.deepEqual(result.streams, ["https://cdn.stream.example/ep1/master.m3u8?token=abc"]);
  assert.deepEqual(result.tracks, [
    { url: "https://cdn.stream.example/subs/en.vtt", label: "English" },
  ]);
  assert.equal(result.thumbnails, "https://cdn.stream.example/thumbs.vtt");
  assert.deepEqual(result.intro, { start: 88, end: 178 });
  assert.deepEqual(result.outro, { start: 1310, end: 1400 });
});

test("extractStreamsFromHtml decodes atob payloads and discovers nested allowlisted embeds", () => {
  const encoded = Buffer.from(
    JSON.stringify({
      hlsUrl: "https://edge.video.example/live/playlist.m3u8",
      embed: "https://megaplay.buzz/stream/mal/21/1/sub",
    }),
    "utf-8"
  ).toString("base64");
  const html = `
    <iframe src="https://evil.example/ads/frame"></iframe>
    <script>const cfg = atob("${encoded}");</script>
  `;
  const result = extractStreamsFromHtml(html, "https://vidnest.fun");
  assert.equal(result.streams[0], "https://edge.video.example/live/playlist.m3u8");
  assert.deepEqual(result.nestedEmbeds, ["https://megaplay.buzz/stream/mal/21/1/sub"]);
});

test("extractStreamsFromHtml rejects non-HTTPS URLs and prioritizes HLS over MP4", () => {
  const html = `
    <script>
      var a = "http://insecure.example/video.m3u8";
      var b = "https://cdn.example/video.mp4";
      var c = "https://cdn.example/master.m3u8";
    </script>
  `;
  const result = extractStreamsFromHtml(html);
  assert.deepEqual(result.streams, [
    "https://cdn.example/master.m3u8",
    "https://cdn.example/video.mp4",
  ]);
});
