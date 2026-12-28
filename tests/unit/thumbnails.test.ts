import test from "node:test";
import assert from "node:assert/strict";
import {
  fetchStoryboardVtt,
  findThumbnailCue,
  isSafeHttpsUrl,
  MAX_STORYBOARD_VTT_BYTES,
  parseStoryboardVtt,
  resolveSpriteUrl,
  type ThumbnailCue,
} from "../../src/lib/thumbnails";

const BASE_VTT = "https://cdn.example.com/episodes/ep1/thumbs/storyboard.vtt";

test("isSafeHttpsUrl enforces strict https and rejects local/private hosts", () => {
  assert.equal(isSafeHttpsUrl("https://cdn.example.com/thumbs.vtt"), true);
  assert.equal(isSafeHttpsUrl("http://cdn.example.com/thumbs.vtt"), false);
  assert.equal(isSafeHttpsUrl("https://localhost/thumbs.vtt"), false);
  assert.equal(isSafeHttpsUrl("https://127.0.0.1/thumbs.vtt"), false);
  assert.equal(isSafeHttpsUrl("https://10.0.0.5/thumbs.vtt"), false);
  assert.equal(isSafeHttpsUrl("https://192.168.1.10/thumbs.vtt"), false);
  assert.equal(isSafeHttpsUrl("https://169.254.169.254/latest"), false);
  assert.equal(isSafeHttpsUrl("javascript:alert(1)"), false);
  assert.equal(isSafeHttpsUrl(""), false);
  assert.equal(isSafeHttpsUrl(null), false);
});

test("resolveSpriteUrl resolves relative paths against the VTT base URL and strips fragments", () => {
  assert.equal(
    resolveSpriteUrl("sprite-01.jpg#xywh=0,0,160,90", BASE_VTT),
    "https://cdn.example.com/episodes/ep1/thumbs/sprite-01.jpg"
  );
  assert.equal(
    resolveSpriteUrl("../sprites/sheet.webp#xywh=160,90,160,90", BASE_VTT),
    "https://cdn.example.com/episodes/ep1/sprites/sheet.webp"
  );
  assert.equal(
    resolveSpriteUrl("https://other.cdn.net/s.jpg#xywh=0,0,120,68", BASE_VTT),
    "https://other.cdn.net/s.jpg"
  );
  assert.equal(resolveSpriteUrl("http://insecure.example.com/s.jpg#xywh=0,0,10,10", BASE_VTT), null);
  assert.equal(resolveSpriteUrl("https://127.0.0.1/s.jpg#xywh=0,0,10,10", BASE_VTT), null);
});

test("parseStoryboardVtt parses #xywh cues, resolves relative URLs, and skips invalid cues", () => {
  const vtt = [
    "\uFEFFWEBVTT",
    "",
    "NOTE generated storyboard",
    "",
    "1",
    "00:00:05.000 --> 00:00:10.000",
    "sprite-0.jpg#xywh=160,0,160,90",
    "",
    "00:00.000 --> 00:05.000",
    "sprite-0.jpg#xywh=0,0,160,90",
    "",
    // Invalid #xywh (zero width) — should be skipped
    "00:10.000 --> 00:15.000",
    "sprite-0.jpg#xywh=0,0,0,90",
    "",
    // Invalid non-HTTPS URL — should be skipped
    "00:15.000 --> 00:20.000",
    "http://cdn.example.com/bad.jpg#xywh=0,0,160,90",
    "",
    // Invalid reversed timing — should be skipped
    "00:30.000 --> 00:25.000",
    "sprite-0.jpg#xywh=0,90,160,90",
    "",
    // Standalone frame without #xywh
    "00:00:20.000 --> 00:00:25.000",
    "https://img.example.com/frame-20.jpg",
  ].join("\r\n");

  const cues = parseStoryboardVtt(vtt, BASE_VTT);
  assert.equal(cues.length, 3);
  assert.deepEqual(cues[0], {
    start: 0,
    end: 5,
    url: "https://cdn.example.com/episodes/ep1/thumbs/sprite-0.jpg",
    x: 0,
    y: 0,
    w: 160,
    h: 90,
  });
  assert.deepEqual(cues[1], {
    start: 5,
    end: 10,
    url: "https://cdn.example.com/episodes/ep1/thumbs/sprite-0.jpg",
    x: 160,
    y: 0,
    w: 160,
    h: 90,
  });
  assert.deepEqual(cues[2], {
    start: 20,
    end: 25,
    url: "https://img.example.com/frame-20.jpg",
  });
});

test("parseStoryboardVtt rejects payloads larger than the byte cap", () => {
  const vtt = "WEBVTT\n\n00:00.000 --> 00:05.000\nsprite.jpg#xywh=0,0,160,90";
  assert.equal(parseStoryboardVtt(vtt, BASE_VTT, 16).length, 0);
  assert.equal(MAX_STORYBOARD_VTT_BYTES, 4 * 1024 * 1024);
});

test("findThumbnailCue performs O(log n) binary search across many cues", () => {
  const cues: ThumbnailCue[] = [];
  for (let i = 0; i < 10_000; i += 1) {
    cues.push({
      start: i * 5,
      end: (i + 1) * 5,
      url: "https://cdn.example.com/sprite.jpg",
      x: (i % 10) * 160,
      y: Math.floor(i / 10) * 90,
      w: 160,
      h: 90,
    });
  }

  assert.equal(findThumbnailCue(cues, -1), null);
  assert.equal(findThumbnailCue(cues, Number.NaN), null);
  assert.equal(findThumbnailCue(cues, 0)?.start, 0);
  assert.equal(findThumbnailCue(cues, 4.999)?.start, 0);
  assert.equal(findThumbnailCue(cues, 5)?.start, 5);
  assert.equal(findThumbnailCue(cues, 24_997)?.start, 24_995);
  assert.equal(findThumbnailCue(cues, 50_000)?.start, 49_995);
  assert.equal(findThumbnailCue(cues, 50_001), null);
  assert.equal(findThumbnailCue([], 10), null);
});

test("fetchStoryboardVtt falls back to relay when direct CORS fetch fails and honors preferRelay", async () => {
  const sampleVtt = "WEBVTT\n\n00:00.000 --> 00:05.000\nsprite.jpg#xywh=0,0,160,90\n";
  const requested: string[] = [];

  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requested.push(url);
    if (url === BASE_VTT) {
      throw new TypeError("Failed to fetch (CORS)");
    }
    return new Response(sampleVtt, { status: 200 });
  }) as unknown as typeof fetch;

  const cues = await fetchStoryboardVtt(BASE_VTT, {
    preferRelay: false,
    relayUrl: (u) => `/api/media?u=${encodeURIComponent(u)}`,
    fetchImpl,
  });

  assert.equal(cues.length, 1);
  assert.equal(cues[0].url, "https://cdn.example.com/episodes/ep1/thumbs/sprite.jpg");
  assert.deepEqual(requested, [BASE_VTT, `/api/media?u=${encodeURIComponent(BASE_VTT)}`]);

  // preferRelay goes straight to relay without direct fetch
  const relayOnlyRequested: string[] = [];
  const cuesRelay = await fetchStoryboardVtt(BASE_VTT, {
    preferRelay: true,
    relayUrl: (u) => `/api/media?u=${encodeURIComponent(u)}`,
    fetchImpl: (async (input: RequestInfo | URL) => {
      relayOnlyRequested.push(String(input));
      return new Response(sampleVtt, { status: 200 });
    }) as unknown as typeof fetch,
  });
  assert.equal(cuesRelay.length, 1);
  assert.deepEqual(relayOnlyRequested, [`/api/media?u=${encodeURIComponent(BASE_VTT)}`]);
});

test("fetchStoryboardVtt enforces maxBytes cap and respects AbortSignal", async () => {
  const oversized = "WEBVTT\n\n" + "a".repeat(200);
  const cuesOver = await fetchStoryboardVtt(BASE_VTT, {
    preferRelay: true,
    relayUrl: (u) => `/api/media?u=${encodeURIComponent(u)}`,
    maxBytes: 64,
    fetchImpl: (async () =>
      new Response(oversized, {
        status: 200,
        headers: { "content-length": String(oversized.length) },
      })) as unknown as typeof fetch,
  });
  assert.equal(cuesOver.length, 0);

  const controller = new AbortController();
  controller.abort();
  let fetchCalled = false;
  const cuesAborted = await fetchStoryboardVtt(BASE_VTT, {
    preferRelay: false,
    relayUrl: (u) => `/api/media?u=${encodeURIComponent(u)}`,
    signal: controller.signal,
    fetchImpl: (async () => {
      fetchCalled = true;
      return new Response("", { status: 200 });
    }) as unknown as typeof fetch,
  });
  assert.equal(cuesAborted.length, 0);
  assert.equal(fetchCalled, false);
});
