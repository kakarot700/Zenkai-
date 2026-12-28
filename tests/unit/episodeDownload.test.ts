import test from "node:test";
import assert from "node:assert/strict";
import {
  canSaveEpisode,
  clearPlaylistCache,
  computeAdaptiveHedgeDelayMs,
  computeHedgeDelayMs,
  EARLY_HEDGE_FALLBACK_MS,
  EARLY_HEDGE_MIN_MS,
  getCachedPlaylist,
  loadMedia,
  PLAYLIST_CACHE_TTL_MS,
  probeMedia,
  saveEpisode,
  shouldHedgeSegment,
  type EpisodeSaveResult,
  type OfflineMonitor,
} from "../../src/lib/episodeDownload";
import { createTransport } from "../../src/lib/transport";

const EMBED = "https://megaplay.buzz/stream/mal/16498/2/sub";
const ENC =
  "wdeBruh3qqn_i5wUNnyaPV700iHnuaWFUcmWQVpkWfISGD8AlzBgCZ4fVhHojTs4CPuKd4pTJniqJwp83RpG8Q2kAtyO2zqA4EXUdv1ZR1oGzyRqcEzB3UE-y_l3vvvm2uIsI9y8yLIlscSiubc8cJ5nXo6bwWIZNOzdvGsHFXskGuzLloZ3WArJQOQfR5La";
const BUNDLE = `const DOMAINS_ENC_KEY="i?LMTAx0Q6,:}50U",DOMAINS_ENC_IV="W0;27ToaUpl_P%'c";`;
const MASTER = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360\n360.m3u8\n";
// Eight six-second segments, so a time range can cut a clean window.
const LONG_MEDIA = `#EXTM3U\n${Array.from(
  { length: 8 },
  (_, index) => `#EXTINF:6,\nhttps://cdn.test/piece${index}.ts`
).join("\n")}\n`;
const MEDIA = "#EXTM3U\n#EXTINF:6,\nhttps://cdn.test/a.ts\n#EXTINF:6,\nb.ts\n";
const VTT =
  "WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nfirst\n\n00:00:20.000 --> 00:00:22.000\nlater\n";

interface Handlers {
  [fragment: string]: () => Response;
}

function player(handlers: Handlers) {
  const asked: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    asked.push(url);
    const key = Object.keys(handlers).find((fragment) => url.includes(fragment));
    return key ? handlers[key]() : new Response("", { status: 404 });
  }) as unknown as typeof fetch;
  return { fetchImpl, asked };
}

function responseAt(url: string, body: BodyInit | null, init?: ResponseInit): Response {
  const response = new Response(body, init);
  Object.defineProperty(response, "url", { value: url });
  return response;
}

const goodPlayer = (media = MEDIA, extra: Handlers = {}) =>
  player({
    "/lib/app.main.js": () => new Response(BUNDLE),
    [EMBED]: () => new Response(`<div id="megaplay-player" data-id="176774"></div>`),
    "getSources": () => new Response(JSON.stringify({ enc: ENC }), { status: 200 }),
    "master.m3u8": () => new Response(MASTER),
    // The variant is matched after the master, so it is listed last.
    ...extra,
    "piece": () => new Response(new Uint8Array([7, 7, 7])),
    "360.m3u8": () => new Response(media),
    "a.ts": () => new Response(new Uint8Array([1, 2, 3])),
    "b.ts": () => new Response(new Uint8Array([4, 5])),
  });

const names = (result: EpisodeSaveResult) => result.files.map((file) => file.name);

test("an episode is fetched segment by segment and handed over as one file", async () => {
  const { fetchImpl, asked } = goodPlayer();
  const stages: string[] = [];
  const percents: (number | null)[] = [];
  const counts: { done: number; total: number; bytes: number }[] = [];

  const result = await saveEpisode({
    embedUrl: EMBED,
    basename: "Otaku - Fixture - E02 (SUB)",
    fetchImpl,
    onProgress: (percent, stage, info) => {
      stages.push(stage);
      percents.push(percent);
      if (info) counts.push(info);
    },
  });

  assert.deepEqual(stages, ["resolving", "preparing", "downloading", "downloading", "saving"]);
  assert.deepEqual(percents, [null, null, 50, 100, null]);
  // Enough to show "1 of 2 segments · 3 B downloaded" under the bar.
  assert.deepEqual(counts, [
    { done: 1, total: 2, bytes: 3 },
    { done: 2, total: 2, bytes: 5 },
    { done: 2, total: 2, bytes: 5 },
  ]);
  assert.equal(result.bytes, 5);
  assert.equal(result.segments, 2);
  // `[1,2,3]` is not a transport stream, so the honest fallback is the raw one.
  assert.equal(result.container, "ts");
  assert.deepEqual(names(result), ["Otaku - Fixture - E02 (SUB).ts"]);
  assert.equal(result.files[0].blob.type, "video/mp2t");
  assert.equal(result.start, 0);
  assert.equal(result.truncated, false);
  // The relative segment was resolved against the playlist that listed it.
  const relative = asked.find((url) => url.endsWith("/b.ts"));
  assert.ok(relative?.startsWith("https://g6erz.theforgottenchapter.org/"), asked.join(" "));
  assert.ok(asked.some((url) => url.endsWith("/360.m3u8")), "the master was narrowed to a rendition");
});

test("a successful remux names the file .mp4 and labels it as video/mp4", async () => {
  const { fetchImpl } = goodPlayer();
  const fakeMp4 = new Uint8Array([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0, 0, 0, 0]);
  const result = await saveEpisode({
    embedUrl: EMBED,
    basename: "Otaku - Fixture - E02 (SUB)",
    fetchImpl,
    remux: () => fakeMp4,
  });

  assert.equal(result.container, "mp4");
  assert.deepEqual(names(result), ["Otaku - Fixture - E02 (SUB).mp4"]);
  assert.equal(result.files[0].blob.type, "video/mp4");
  assert.equal(result.files[0].blob.size, fakeMp4.length);
});

test("an fMP4 playlist is already an MP4 and is not transmuxed again", async () => {
  const fmp4 = `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:6,\nhttps://cdn.test/piece0.m4s\n`;
  let remuxed = 0;
  const { fetchImpl } = goodPlayer(fmp4, {
    "init.mp4": () => new Response(new Uint8Array([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70])),
    "piece": () => new Response(new Uint8Array([9, 9])),
  });
  const result = await saveEpisode({
    embedUrl: EMBED,
    basename: "fmp4",
    fetchImpl,
    remux: () => {
      remuxed += 1;
      return null;
    },
  });

  assert.equal(result.container, "mp4");
  assert.equal(result.files[0].blob.type, "video/mp4");
  assert.deepEqual(names(result), ["fmp4.mp4"]);
  assert.equal(remuxed, 0, "an init segment means the bytes are already fMP4");
});

test("the real transmuxer turns a real segment into a playable MP4", async (t) => {
  const { readFileSync } = await import("node:fs");
  const segment = readFileSync(new URL("../fixtures/segment.mpegts", import.meta.url));
  const bytes = segment.buffer.slice(
    segment.byteOffset,
    segment.byteOffset + segment.byteLength
  ) as ArrayBuffer;

  const { fetchImpl } = goodPlayer("#EXTM3U\n#EXTINF:6,\nhttps://cdn.test/fixture.ts\n", {
    "fixture.ts": () => new Response(bytes),
  });
  const result = await saveEpisode({ embedUrl: EMBED, basename: "real", fetchImpl });

  assert.equal(result.container, "mp4", "mux.js accepted the real segment");
  const head = new Uint8Array(await result.files[0].blob.slice(4, 8).arrayBuffer());
  assert.equal(String.fromCharCode(...head), "ftyp", "the file starts with an ftyp box");
  t.diagnostic(`remuxed ${result.bytes} → ${result.files[0].blob.size} bytes`);
});

test("a time range keeps only the segments inside it and says it is a clip", async () => {
  const { fetchImpl, asked } = goodPlayer(LONG_MEDIA);
  const result = await saveEpisode({
    embedUrl: EMBED,
    basename: "Otaku - Fixture - E02 (SUB)",
    fetchImpl,
    maxHeight: 720,
    range: { start: 13, end: 25 },
    remux: () => new Uint8Array([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70]),
  });

  // Segments are aligned to 6 s, so 13→25 becomes 12→30.
  assert.deepEqual(names(result), ["Otaku - Fixture - E02 (SUB) - clip.mp4"]);
  assert.equal(result.segments, 3);
  assert.equal(result.start, 12);
  assert.equal(result.truncated, true);
  const fetched = asked
    .filter((url) => /\/piece\d+\.ts$/.test(url))
    .map((url) => url.split("/").at(-1));
  assert.deepEqual(fetched, ["piece2.ts", "piece3.ts", "piece4.ts"]);
});

test("a range outside the episode is refused before anything is built", async () => {
  const { fetchImpl } = goodPlayer(LONG_MEDIA);
  await assert.rejects(
    () => saveEpisode({ embedUrl: EMBED, basename: "x", fetchImpl, range: { start: 500, end: 560 } }),
    /outside the episode/
  );
});

test("a chosen subtitle file is saved beside the video, shifted for a clip", async (t) => {
  const asked: string[] = [];
  const { fetchImpl } = goodPlayer(LONG_MEDIA, {
    "en.vtt": () => {
      asked.push("subs");
      return new Response(VTT);
    },
  });

  const full = await saveEpisode({
    embedUrl: EMBED,
    basename: "Otaku - Fixture - E02 (SUB)",
    fetchImpl,
    subtitleUrl: "https://subs.test/en.vtt",
  });
  assert.deepEqual(names(full), [
    "Otaku - Fixture - E02 (SUB).ts",
    "Otaku - Fixture - E02 (SUB).vtt",
  ]);
  const fullVtt = await full.files[1].blob.text();
  assert.ok(fullVtt.includes("00:00:20.000 --> 00:00:22.000"), "untouched when nothing is cut");

  const clip = await saveEpisode({
    embedUrl: EMBED,
    basename: "Otaku - Fixture - E02 (SUB)",
    fetchImpl,
    subtitleUrl: "https://subs.test/en.vtt",
    range: { start: 18, end: 30 },
  });
  assert.deepEqual(names(clip), [
    "Otaku - Fixture - E02 (SUB) - clip.ts",
    "Otaku - Fixture - E02 (SUB) - clip.vtt",
  ]);
  const clipVtt = await clip.files[1].blob.text();
  assert.ok(clipVtt.includes("00:00:02.000 --> 00:00:04.000"), clipVtt);
  assert.ok(!clipVtt.includes("first"), "the cue before the cut is dropped");
  t.diagnostic(`subtitles fetched ${asked.length} times`);
});

test("a subtitle that cannot be fetched does not lose the video", async () => {
  const { fetchImpl } = goodPlayer();
  const result = await saveEpisode({
    embedUrl: EMBED,
    basename: "x",
    fetchImpl,
    subtitleUrl: "https://subs.test/missing.vtt",
  });
  assert.deepEqual(names(result), ["x.ts"]);
});

test("a master playlist is narrowed to a rendition before downloading", async () => {
  const { fetchImpl, asked } = goodPlayer();
  await saveEpisode({ embedUrl: EMBED, basename: "x", maxHeight: 720, fetchImpl });
  const order = asked.filter((url) => url.endsWith(".m3u8"));
  assert.ok(order.at(-2)?.endsWith("/master.m3u8"), order.join(" "));
  assert.ok(order.at(-1)?.endsWith("/360.m3u8"), "the variant is fetched after the master");
});

test("a host that refuses is reported as nothing to save, not as a link elsewhere", async () => {
  await assert.rejects(
    () =>
      saveEpisode({
        embedUrl: EMBED,
        basename: "x",
        fetchImpl: player({ [EMBED]: () => new Response("<html>no player</html>") }).fetchImpl,
      }),
    /won't hand over its stream/
  );

  const blocked = player({
    [EMBED]: () => new Response(`<div id="megaplay-player" data-id="1"></div>`),
    "getSources": () => new Response(JSON.stringify({ enc: ENC }), { status: 200 }),
    "master.m3u8": () => new Response("", { status: 403 }),
  });
  await assert.rejects(
    () => saveEpisode({ embedUrl: EMBED, basename: "x", fetchImpl: blocked.fetchImpl }),
    /won't hand over its stream/
  );
});

test("an abort stops the download without building a partial file", async () => {
  const controller = new AbortController();
  const { fetchImpl } = player({
    "/lib/app.main.js": () => new Response(BUNDLE),
    [EMBED]: () => new Response(`<div id="megaplay-player" data-id="176774"></div>`),
    "getSources": () => new Response(JSON.stringify({ enc: ENC }), { status: 200 }),
    "master.m3u8": () => new Response(MASTER),
    "360.m3u8": () => new Response(MEDIA),
    "a.ts": () => {
      controller.abort();
      return new Response(new Uint8Array([1]));
    },
    "b.ts": () => new Response(new Uint8Array([2])),
  });

  await assert.rejects(
    () => saveEpisode({ embedUrl: EMBED, basename: "x", fetchImpl, signal: controller.signal }),
    /cancelled|abort/i
  );
});

test("only the MegaPlay family can be saved this way", () => {
  assert.equal(canSaveEpisode("https://megaplay.buzz/stream/mal/1/2/sub"), true);
  assert.equal(canSaveEpisode("https://ani.megaplay.su/mal/1/2/dub"), true);
  assert.equal(canSaveEpisode("https://megavid.buzz/mal/1/2/dub"), false);
  assert.equal(canSaveEpisode("https://zokoanime.video/stream/mal/1/2/sub"), false);
  assert.equal(canSaveEpisode(null), false);
});

/* ── quality ───────────────────────────────────────────────────── */

const MULTI = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080
1080.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720
720.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720
720b.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360
360.m3u8`;

const media = (count: number, tag: string) =>
  `#EXTM3U\n${Array.from({ length: count }, () => `#EXTINF:6,\nhttps://cdn.test/${tag}.ts`).join("\n")}\n`;

function multiPlayer() {
  return player({
    "/lib/app.main.js": () => new Response(BUNDLE),
    [EMBED]: () => new Response(`<div id="megaplay-player" data-id="7"></div>`),
    // A plain (unencrypted) answer is enough to point at the master here.
    "getSources": () => new Response(JSON.stringify({ file: "https://cdn.test/master.m3u8" })),
    "master.m3u8": () => new Response(MULTI),
    "1080.m3u8": () => new Response(media(240, "hd")),
    "720b.m3u8": () => new Response(media(200, "hb")),
    "720.m3u8": () => new Response(media(220, "hq")),
    "360.m3u8": () => new Response(media(100, "sd")),
    ".ts": () => new Response(new Uint8Array([1, 2, 3])),
  });
}

test("the qualities on offer are listed once each, best first", async () => {
  const { fetchImpl } = multiPlayer();
  const probe = await probeMedia("https://cdn.test/master.m3u8", { fetchImpl, maxHeight: 720 });

  assert.deepEqual(
    probe.qualities.map((quality) => quality.label),
    ["1080p", "720p", "360p"],
    "two encodes of 720p are one choice, not two"
  );
  assert.deepEqual(
    probe.qualities.map((quality) => quality.height),
    [1080, 720, 360]
  );
  // Auto reads the rendition it would actually save, so the length matches.
  assert.equal(probe.duration, 220 * 6);
});

test("a raw relayed playlist resolves relative links against its upstream URL", async () => {
  const app = "https://otaku.test";
  const cdn = "https://g6erz.theforgottenchapter.org";
  const masterUrl = `${cdn}/anime/season/master.m3u8`;
  const variantUrl = `${cdn}/anime/season/720/index.m3u8`;
  const segmentUrl = `${cdn}/anime/season/720/segment.ts`;
  const master =
    "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360\n720/index.m3u8\n";
  const media = "#EXTM3U\n#EXTINF:6,\nsegment.ts\n";
  const asked: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    asked.push(url);
    const parsed = new URL(url, `${app}/`);
    if (url === masterUrl || url === variantUrl || url === segmentUrl) {
      return new Response("", { status: 403 });
    }
    if (parsed.origin === app && parsed.pathname === "/api/media") {
      const target = parsed.searchParams.get("u");
      if (target === masterUrl) {
        return responseAt(parsed.href, master, {
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      }
      if (target === variantUrl) {
        return responseAt(parsed.href, media, {
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      }
      if (target === segmentUrl) {
        return responseAt(parsed.href, new Uint8Array([0x47, 1, 2]), {
          headers: { "content-type": "video/mp2t" },
        });
      }
    }
    return new Response(`Unexpected request: ${url}`, { status: 404 });
  }) as unknown as typeof fetch;
  const transport = createTransport({ fetchImpl });
  const relayed = (target: string) => `/api/media?u=${encodeURIComponent(target)}`;

  const loaded = await loadMedia(masterUrl, { fetchImpl: transport.fetch, maxHeight: 720 });
  assert.equal(loaded.url, variantUrl);

  const probe = await probeMedia(masterUrl, { fetchImpl: transport.fetch, maxHeight: 720 });
  assert.equal(probe.autoUrl, variantUrl);
  assert.equal(probe.qualities[0]?.url, variantUrl);

  const result = await saveEpisode({
    embedUrl: EMBED,
    basename: "relayed-playlist",
    mediaUrl: probe.autoUrl,
    fetchImpl: transport.fetch,
    remux: () => null,
  });

  assert.equal(result.segments, 1);
  assert.ok(asked.includes(relayed(masterUrl)), asked.join("\n"));
  assert.ok(asked.includes(relayed(variantUrl)), asked.join("\n"));
  assert.ok(asked.includes(relayed(segmentUrl)), asked.join("\n"));
  assert.ok(!asked.some((url) => url.startsWith(`${cdn}/api/media?u=`)), asked.join("\n"));
});

test("a chosen quality is the rendition that gets downloaded", async () => {
  const { fetchImpl, asked } = multiPlayer();
  const result = await saveEpisode({
    embedUrl: EMBED,
    basename: "sd",
    fetchImpl,
    height: 360,
    remux: () => null,
  });

  assert.equal(result.height, 360);
  assert.ok(asked.some((url) => url.endsWith("/360.m3u8")), asked.join(" "));
  assert.ok(!asked.some((url) => url.endsWith("/720.m3u8")), "only the chosen rendition is read");
  assert.equal(result.segments, 100);
});

test("auto saves the best rendition under the phone cap", async () => {
  const { fetchImpl, asked } = multiPlayer();
  const result = await saveEpisode({
    embedUrl: EMBED,
    basename: "auto",
    fetchImpl,
    remux: () => null,
  });

  assert.equal(result.height, 720);
  assert.ok(asked.some((url) => url.endsWith("/720.m3u8")), asked.join(" "));
  assert.ok(!asked.some((url) => url.endsWith("/1080.m3u8")), "the cap keeps a phone safe");
});

test("a quality the master does not offer falls back to the nearest under it", async () => {
  const { fetchImpl } = multiPlayer();
  const result = await saveEpisode({
    embedUrl: EMBED,
    basename: "fallback",
    fetchImpl,
    height: 480,
    remux: () => null,
  });
  assert.equal(result.height, 360, "480p was asked for, 360p was the best that exists under it");
});

/* ── speed ─────────────────────────────────────────────────────── */

const numbered = (count: number) =>
  `#EXTM3U\n${Array.from({ length: count }, (_, index) => `#EXTINF:6,\nhttps://cdn.test/piece${index}.ts`).join("\n")}\n`;

test("segments are fetched in parallel, assembled in playlist order", async () => {
  const files = Array.from({ length: 12 }, (_, index) => index);
  const asked: string[] = [];
  let active = 0;
  let peak = 0;

  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    asked.push(url);
    const index = Number(url.match(/piece(\d+)\.ts$/)?.[1]);
    active += 1;
    peak = Math.max(peak, active);
    // Later segments come back first, so only real ordering can pass.
    await new Promise((resolve) => setTimeout(resolve, (files.length - index) * 3));
    active -= 1;
    return new Response(new Uint8Array([index, index]));
  }) as unknown as typeof fetch;

  const result = await saveEpisode({
    embedUrl: "https://megaplay.buzz/stream/mal/1/1/sub",
    basename: "parallel",
    fetchImpl: ((input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes("media.m3u8") ? new Response(numbered(12)) : fetchImpl(input, init)) as typeof fetch,
    mediaUrl: "https://cdn.test/media.m3u8",
    remux: () => null,
    concurrency: 4,
  });

  assert.ok(peak > 1, `more than one request was in flight (peak ${peak})`);
  assert.ok(peak <= 4, `and never more than the pool allows (peak ${peak})`);

  const bytes = new Uint8Array(await result.files[0].blob.arrayBuffer());
  const order = [...bytes];
  assert.deepEqual(order, files.flatMap((index) => [index, index]), "the file is in playlist order");
  assert.equal(result.segments, 12);
});

test("a probed playlist skips the player round trips", async () => {
  const asked: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    asked.push(url);
    if (url.includes("media.m3u8")) return new Response(numbered(2));
    if (/piece\d+\.ts$/.test(url)) return new Response(new Uint8Array([1]));
    return new Response("", { status: 404 });
  }) as unknown as typeof fetch;

  const result = await saveEpisode({
    embedUrl: EMBED,
    basename: "shortcut",
    mediaUrl: "https://cdn.test/media.m3u8",
    height: 1080,
    fetchImpl,
    remux: () => null,
  });

  assert.ok(!asked.some((url) => url === EMBED), "the embed page is not read again");
  assert.ok(!asked.some((url) => url.includes("getSources")), "the source payload is not read again");
  assert.ok(!asked.some((url) => url.includes("master.m3u8")), "nor the master");
  assert.equal(asked[0], "https://cdn.test/media.m3u8", "it starts at the media playlist");
  assert.equal(result.height, 1080, "the rendition the probe named is reported back");
});

test("an encrypted stream fetches its key once, however parallel it is", async () => {
  const raw = new Uint8Array(16);
  for (let index = 0; index < 16; index += 1) raw[index] = index;
  const key = await crypto.subtle.importKey("raw", raw, { name: "AES-CBC" }, false, ["encrypt"]);
  const iv = new Uint8Array(16).fill(7);
  const plain = new Uint8Array([...Array(16)].map((_, index) => index + 1)).buffer as ArrayBuffer;
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-CBC", iv }, key, plain)
  );

  const media = `#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x${Array.from(iv)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")}\n${Array.from(
    { length: 6 },
    (_, index) => `#EXTINF:6,\npiece${index}.ts`
  ).join("\n")}\n`;

  let keyFetches = 0;
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("media.m3u8")) return new Response(media);
    if (url.includes("key.bin")) {
      keyFetches += 1;
      return new Response(raw);
    }
    return new Response(cipher);
  }) as unknown as typeof fetch;

  const result = await saveEpisode({
    embedUrl: EMBED,
    basename: "encrypted",
    mediaUrl: "https://cdn.test/media.m3u8",
    fetchImpl,
    remux: () => null,
  });

  assert.equal(keyFetches, 1, "one key, six segments, all in flight at once");
  // Six decrypted segments, each the same sixteen bytes.
  assert.equal(result.files[0].blob.size, 96);
  const bytes = new Uint8Array(await result.files[0].blob.arrayBuffer());
  assert.equal(bytes[0], 1);
  assert.equal(bytes[16], 1, "every segment decrypted");
});

test("a segment that drops once is retried instead of losing the episode", async () => {
  const attempts = new Map<string, number>();
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("media.m3u8")) return new Response(numbered(4));
    const tries = (attempts.get(url) ?? 0) + 1;
    attempts.set(url, tries);
    // The phone leaves the cell for a moment, then comes back.
    if (url.includes("piece2.ts") && tries === 1) throw new TypeError("network changed");
    const index = Number(url.match(/piece(\d+)\.ts$/)?.[1] ?? 0);
    return new Response(new Uint8Array([index]));
  }) as unknown as typeof fetch;

  const result = await saveEpisode({
    embedUrl: "https://megaplay.buzz/stream/mal/1/1/sub",
    basename: "flaky",
    mediaUrl: "https://cdn.test/media.m3u8",
    fetchImpl,
    remux: () => null,
  });

  assert.equal(attempts.get("https://cdn.test/piece2.ts"), 2, "asked again after the failure");
  assert.equal(result.segments, 4, "and all four segments were saved");
  const bytes = new Uint8Array(await result.files[0].blob.arrayBuffer());
  assert.deepEqual([...bytes], [0, 1, 2, 3], "in playlist order, the retried one included");
});

test("a segment that never arrives stops the save after three tries", async () => {
  let asks = 0;
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("media.m3u8")) return new Response(numbered(3));
    if (url.includes("piece1.ts")) {
      asks += 1;
      throw new TypeError("offline");
    }
    return new Response(new Uint8Array([1]));
  }) as unknown as typeof fetch;

  await assert.rejects(
    saveEpisode({
      embedUrl: "https://megaplay.buzz/stream/mal/1/1/sub",
      basename: "gone",
      mediaUrl: "https://cdn.test/media.m3u8",
      fetchImpl,
      remux: () => null,
    }),
    /offline/
  );
  assert.equal(asks, 3, "three attempts, then the truth");
});

/* ── the playlist details that used to corrupt a saved file ──────────────── */

/** An AES-128 playlist whose key has no IV, so the sequence number decodes it. */
async function implicitIvFixture(mediaSequence: number, count = 4) {
  const raw = new Uint8Array(16).map((_, index) => index + 1);
  const key = await crypto.subtle.importKey("raw", raw, { name: "AES-CBC" }, false, ["encrypt"]);
  const plain = new Uint8Array(16).map((_, index) => index + 1);
  const encrypted = new Map<number, Uint8Array>();
  for (let sequence = mediaSequence; sequence < mediaSequence + count; sequence += 1) {
    // The IV HLS says stands in for the absent attribute: the sequence number.
    const iv = new Uint8Array(16);
    iv[15] = sequence & 0xff;
    encrypted.set(
      sequence,
      new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv }, key, plain))
    );
  }
  const playlist = `#EXTM3U
#EXT-X-MEDIA-SEQUENCE:${mediaSequence}
#EXT-X-KEY:METHOD=AES-128,URI="key.bin"
${Array.from({ length: count }, (_, index) => `#EXTINF:6,\nseg${index}.ts`).join("\n")}
#EXT-X-ENDLIST`;
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("media.m3u8")) return new Response(playlist);
    if (url.includes("key.bin")) return new Response(raw);
    const index = Number(url.match(/seg(\d+)\.ts$/)?.[1] ?? 0);
    return new Response(encrypted.get(mediaSequence + index) as Uint8Array<ArrayBuffer>);
  }) as unknown as typeof fetch;
  return { fetchImpl, plain };
}

test("a key with no IV uses the segment's own sequence, not its place in the clip", async () => {
  // The playlist starts at 40: the first segment's IV is 40. Using the loop
  // index (0) here is exactly the bug that silently produced noise.
  const { fetchImpl, plain } = await implicitIvFixture(40, 4);
  const result = await saveEpisode({
    embedUrl: EMBED,
    basename: "late-window",
    mediaUrl: "https://cdn.test/media.m3u8",
    fetchImpl,
    remux: () => null,
  });
  const bytes = new Uint8Array(await result.files[0].blob.arrayBuffer());
  assert.equal(result.segments, 4);
  for (let index = 0; index < 4; index += 1) {
    assert.deepEqual(
      [...bytes.subarray(index * 16, index * 16 + 16)],
      [...plain],
      `segment ${index} decrypted with IV ${40 + index}`
    );
  }

  // A clip over the last two of them must still use 42 and 43, not 0 and 1.
  const clip = await saveEpisode({
    embedUrl: EMBED,
    basename: "late-clip",
    mediaUrl: "https://cdn.test/media.m3u8",
    range: { start: 12, end: 24 },
    fetchImpl,
    remux: () => null,
  });
  const clipBytes = new Uint8Array(await clip.files[0].blob.arrayBuffer());
  assert.equal(clip.segments, 2);
  assert.deepEqual([...clipBytes.subarray(0, 16)], [...plain]);
  assert.deepEqual([...clipBytes.subarray(16, 32)], [...plain]);
});

test("a playlist that addresses one file in byte ranges asks for the right slice", async () => {
  const whole = new Uint8Array(300);
  for (let index = 0; index < whole.length; index += 1) whole[index] = index & 0xff;
  const playlist = `#EXTM3U
#EXTINF:6,
#EXT-X-BYTERANGE:100@0
shared.mp4
#EXTINF:6,
#EXT-X-BYTERANGE:100
shared.mp4
#EXTINF:6,
#EXT-X-BYTERANGE:100@200
shared.mp4
#EXT-X-ENDLIST`;
  const ranges: (string | null)[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("media.m3u8")) return new Response(playlist);
    const header = new Headers(init?.headers).get("range");
    ranges.push(header);
    if (header) {
      const [, from, to] = header.match(/bytes=(\d+)-(\d+)/) ?? [];
      return new Response(whole.slice(Number(from), Number(to) + 1), { status: 206 });
    }
    return new Response(whole);
  }) as unknown as typeof fetch;

  const result = await saveEpisode({
    embedUrl: EMBED,
    basename: "ranged",
    mediaUrl: "https://cdn.test/media.m3u8",
    fetchImpl,
    remux: () => null,
  });
  assert.deepEqual(ranges, ["bytes=0-99", "bytes=100-199", "bytes=200-299"]);
  const bytes = new Uint8Array(await result.files[0].blob.arrayBuffer());
  assert.equal(bytes.length, 300);
  assert.deepEqual([...bytes.subarray(0, 5)], [0, 1, 2, 3, 4]);
  assert.deepEqual([...bytes.subarray(100, 105)], [100, 101, 102, 103, 104]);
});

test("a host that ignores Range is narrowed here instead of saving the wrong bytes", async () => {
  const whole = new Uint8Array(40).map((_, index) => index);
  const playlist = `#EXTM3U
#EXTINF:6,
#EXT-X-BYTERANGE:20@0
shared.mp4
#EXTINF:6,
#EXT-X-BYTERANGE:20
shared.mp4
#EXT-X-ENDLIST`;
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("media.m3u8")) return new Response(playlist);
    // 200, whole file: the server does not implement ranges at all.
    return new Response(whole);
  }) as unknown as typeof fetch;

  const result = await saveEpisode({
    embedUrl: EMBED,
    basename: "ignored-range",
    mediaUrl: "https://cdn.test/media.m3u8",
    fetchImpl,
    remux: () => null,
  });
  const bytes = new Uint8Array(await result.files[0].blob.arrayBuffer());
  assert.deepEqual([...bytes], [...whole], "both halves, in order, no duplicates");
});

test("a clip that would cross a timeline break is refused, not saved as a drifting file", async () => {
  const playlist = `#EXTM3U
#EXTINF:6,
a.ts
#EXT-X-DISCONTINUITY
#EXTINF:6,
b.ts
#EXT-X-ENDLIST`;
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("media.m3u8")) return new Response(playlist);
    return new Response(new Uint8Array([1]));
  }) as unknown as typeof fetch;

  await assert.rejects(
    () =>
      saveEpisode({
        embedUrl: EMBED,
        basename: "spliced",
        mediaUrl: "https://cdn.test/media.m3u8",
        range: { start: 0, end: 12 },
        fetchImpl,
        remux: () => null,
      }),
    /break in its timeline/
  );

  // One side of the break is still perfectly saveable.
  const oneSide = await saveEpisode({
    embedUrl: EMBED,
    basename: "one-side",
    mediaUrl: "https://cdn.test/media.m3u8",
    range: { start: 6, end: 12 },
    fetchImpl,
    remux: () => null,
  });
  assert.equal(oneSide.segments, 1, "the segment after the break, alone");
});

test("computeHedgeDelayMs tightens straggler hedging in the final 20% tail", () => {
  const mid = computeHedgeDelayMs(1_200, 0.5);
  const tail = computeHedgeDelayMs(1_200, 0.1);
  assert.equal(mid, 2_700);
  assert.equal(tail, 1_980);
  assert.ok(tail < mid, "tail segments hedge faster to prevent 95% stalls");

  // Clamped safely to [1200, 4800]
  assert.equal(computeHedgeDelayMs(100, 0.05), 1_200);
  assert.equal(computeHedgeDelayMs(20_000, 0.5), 4_800);
  assert.equal(shouldHedgeSegment(2_100, 1_200, 0.1), true);
  assert.equal(shouldHedgeSegment(2_100, 1_200, 0.5), false);
});

test("fastTs skips MP4 transmuxing for instant zero-wait MPEG-TS saving", async () => {
  let remuxCalls = 0;
  const { fetchImpl } = goodPlayer();
  const result = await saveEpisode({
    embedUrl: EMBED,
    basename: "Otaku - Instant - E01",
    fetchImpl,
    fastTs: true,
    remux: () => {
      remuxCalls += 1;
      return new Uint8Array([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70]);
    },
  });

  assert.equal(remuxCalls, 0, "remuxer is skipped when fastTs is enabled");
  assert.equal(result.container, "ts");
  assert.deepEqual(names(result), ["Otaku - Instant - E01.ts"]);
  assert.equal(result.files[0].blob.type, "video/mp2t");
});

test("onlyMp4 refuses silent .ts fallback when transmuxing fails", async () => {
  const { fetchImpl } = goodPlayer();
  await assert.rejects(
    saveEpisode({
      embedUrl: EMBED,
      basename: "Otaku - Strict - E01",
      fetchImpl,
      onlyMp4: true,
      remux: () => null,
    }),
    /converted to MP4/i
  );
});

/* ── remux worker lifecycle & disposal ─────────────────────────────────── */

function installFakeRemuxWorker() {
  type Listener = (ev: { data?: unknown }) => void;
  const workers: { terminated: number }[] = [];

  class FakeRemuxWorker {
    terminated = 0;
    private listeners = new Map<string, Set<Listener>>();

    constructor() {
      workers.push(this);
    }

    addEventListener(type: string, cb: Listener) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(cb);
    }

    removeEventListener(type: string, cb: Listener) {
      this.listeners.get(type)?.delete(cb);
    }

    postMessage(msg: { type?: string }) {
      if (msg.type === "init") {
        queueMicrotask(() => {
          for (const cb of [...(this.listeners.get("message") ?? [])]) {
            cb({ data: { type: "ready", ok: true } });
          }
        });
      } else if (msg.type === "push") {
        queueMicrotask(() => {
          for (const cb of [...(this.listeners.get("message") ?? [])]) {
            cb({ data: { type: "hasInit" } });
          }
        });
      } else if (msg.type === "finish") {
        queueMicrotask(() => {
          const fakeMp4 = new Uint8Array([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0, 0, 0, 0]);
          for (const cb of [...(this.listeners.get("message") ?? [])]) {
            cb({ data: { type: "done", buffer: fakeMp4.buffer } });
          }
        });
      }
    }

    terminate() {
      this.terminated += 1;
    }
  }

  const g = globalThis as unknown as { Worker?: unknown; window?: unknown };
  const prevWorker = g.Worker;
  const prevWindow = g.window;
  g.Worker = FakeRemuxWorker;
  g.window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };

  return {
    workers,
    liveCount: () => workers.filter((w) => w.terminated === 0).length,
    restore: () => {
      if (prevWorker === undefined) delete g.Worker;
      else g.Worker = prevWorker;
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
    },
  };
}

test("remux worker is terminated on user abort, maxBytes overflow, segment failure, and failover", async () => {
  const env = installFakeRemuxWorker();
  try {
    // 1. User abort mid-download
    const controller = new AbortController();
    const abortFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("media.m3u8")) return new Response(numbered(4));
      if (url.includes("piece0.ts")) {
        controller.abort();
        return new Response(new Uint8Array([0x47, 1, 2]));
      }
      return new Response(new Uint8Array([0x47, 3, 4]));
    }) as unknown as typeof fetch;

    await assert.rejects(
      saveEpisode({
        embedUrl: EMBED,
        basename: "abort-worker",
        mediaUrl: "https://cdn.test/media.m3u8",
        fetchImpl: abortFetch,
        signal: controller.signal,
        concurrency: 1,
      }),
      /cancelled|abort/i
    );
    assert.equal(env.workers.length, 1, "abort test spawned one worker");
    assert.equal(env.liveCount(), 0, "user abort terminated the worker immediately");

    // 2. maxBytes overflow
    const overflowFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("media.m3u8")) return new Response(numbered(3));
      return new Response(new Uint8Array(64));
    }) as unknown as typeof fetch;

    await assert.rejects(
      saveEpisode({
        embedUrl: EMBED,
        basename: "overflow-worker",
        mediaUrl: "https://cdn.test/media.m3u8",
        fetchImpl: overflowFetch,
        maxBytes: 32,
        concurrency: 1,
      }),
      /lower quality|download a clip/i
    );
    assert.equal(env.workers.length, 2, "overflow test spawned a second worker");
    assert.equal(env.liveCount(), 0, "maxBytes overflow terminated the worker");

    // 3. Segment fetch failure + multi-source failover (attempt 1 fails, attempt 2 succeeds)
    const failingSourceFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("media.m3u8")) return new Response(numbered(2));
      if (url.includes("piece1.ts")) throw new TypeError("source died mid-download");
      return new Response(new Uint8Array([0x47, 1, 2]));
    }) as unknown as typeof fetch;

    await assert.rejects(
      saveEpisode({
        embedUrl: EMBED,
        basename: "failover-source-1",
        mediaUrl: "https://cdn.test/media.m3u8",
        fetchImpl: failingSourceFetch,
        concurrency: 1,
      }),
      /source died/i
    );
    assert.equal(env.workers.length, 3, "failed source spawned a worker");
    assert.equal(env.liveCount(), 0, "segment failure terminated the worker before failover");

    const backupSourceFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("media.m3u8")) return new Response(numbered(2));
      return new Response(new Uint8Array([0x47, 1, 2]));
    }) as unknown as typeof fetch;

    const recovered = await saveEpisode({
      embedUrl: EMBED,
      basename: "failover-source-2",
      mediaUrl: "https://cdn.test/media.m3u8",
      fetchImpl: backupSourceFetch,
      concurrency: 1,
    });
    assert.equal(recovered.container, "mp4");
    assert.equal(env.workers.length, 4, "backup source used a fresh worker");
    assert.equal(env.liveCount(), 0, "zero live workers remain after multi-source failover");
  } finally {
    env.restore();
  }
});

/* ── Phase 1: straggler hedging with custom fetchImpl, playlist cache, offline auto-pause ── */

test("straggler hedging works with custom fetchImpl and aborts the losing request cleanly", async () => {
  clearPlaylistCache();
  const requests = new Map<string, number>();
  let slowPrimaryAborted = false;

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("hedge-media.m3u8")) return new Response(numbered(2));

    const attempt = (requests.get(url) ?? 0) + 1;
    requests.set(url, attempt);

    if (url.includes("piece1.ts") && attempt === 1) {
      // First request stalls until aborted by the faster hedged backup.
      return new Promise<Response>((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("primary timed out")), 1500);
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            slowPrimaryAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true }
        );
      });
    }

    const idx = Number(url.match(/piece(\d+)\.ts$/)?.[1] ?? 0);
    return new Response(new Uint8Array([idx + 10]));
  }) as unknown as typeof fetch;

  const result = await saveEpisode({
    embedUrl: EMBED,
    basename: "hedged-custom-fetch",
    mediaUrl: "https://cdn.test/hedge-media.m3u8",
    fetchImpl,
    hedgeStragglers: true,
    hedgeDelayMs: 25,
    concurrency: 2,
    remux: () => null,
  });

  assert.equal(requests.get("https://cdn.test/piece1.ts"), 2, "hedged backup fired for stalled segment");
  assert.equal(slowPrimaryAborted, true, "losing primary request was cleanly aborted when hedge won");
  const bytes = new Uint8Array(await result.files[0].blob.arrayBuffer());
  assert.deepEqual([...bytes], [10, 11]);
});

test("probeMedia caches media playlist text so saveEpisode skips re-fetching, and expires after TTL", async () => {
  clearPlaylistCache();
  let masterFetches = 0;
  let variantFetches = 0;
  const masterUrl = "https://cdn.test/cache-test/master.m3u8";
  const variantUrl = "https://cdn.test/cache-test/720.m3u8";

  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === masterUrl) {
      masterFetches += 1;
      return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\n720.m3u8\n");
    }
    if (url === variantUrl) {
      variantFetches += 1;
      return new Response(numbered(2));
    }
    return new Response(new Uint8Array([1, 2]));
  }) as unknown as typeof fetch;

  const t0 = Date.now();
  const probe1 = await probeMedia(masterUrl, { fetchImpl, maxHeight: 1080, now: t0 });
  assert.equal(probe1.autoUrl, variantUrl);
  assert.equal(masterFetches, 1);
  assert.equal(variantFetches, 1);
  assert.ok(getCachedPlaylist(variantUrl, t0), "variant playlist is cached");

  // Second probe within TTL hits probe cache with zero network requests.
  const probe2 = await probeMedia(masterUrl, { fetchImpl, maxHeight: 1080, now: t0 + 1000 });
  assert.equal(probe2.autoUrl, variantUrl);
  assert.equal(masterFetches, 1);
  assert.equal(variantFetches, 1);

  // saveEpisode with probed mediaUrl reuses cached playlist text without re-fetching 720.m3u8.
  const saved = await saveEpisode({
    embedUrl: EMBED,
    basename: "cache-reuse",
    mediaUrl: probe1.autoUrl,
    fetchImpl,
    remux: () => null,
  });
  assert.equal(saved.segments, 2);
  assert.equal(variantFetches, 1, "saveEpisode reused cached media playlist text");

  // After TTL expires, cached entry is evicted and probeMedia re-fetches.
  assert.equal(getCachedPlaylist(variantUrl, t0 + PLAYLIST_CACHE_TTL_MS + 1), undefined);
  await probeMedia(masterUrl, { fetchImpl, maxHeight: 1080, now: t0 + PLAYLIST_CACHE_TTL_MS + 1 });
  assert.equal(masterFetches, 2);
  assert.equal(variantFetches, 2);
  clearPlaylistCache();
});

function createFakeOfflineMonitor(initiallyOnline = true) {
  let online = initiallyOnline;
  const onOnlineSet = new Set<() => void>();
  const onOfflineSet = new Set<() => void>();
  const monitor: OfflineMonitor = {
    isOnline: () => online,
    subscribe(onOnline, onOffline) {
      onOnlineSet.add(onOnline);
      onOfflineSet.add(onOffline);
      return () => {
        onOnlineSet.delete(onOnline);
        onOfflineSet.delete(onOffline);
      };
    },
  };
  return {
    monitor,
    goOffline() {
      online = false;
      for (const fn of [...onOfflineSet]) fn();
    },
    goOnline() {
      online = true;
      for (const fn of [...onOnlineSet]) fn();
    },
    listenerCount: () => onOnlineSet.size + onOfflineSet.size,
  };
}

test("offline drop auto-pauses without burning retry counts and auto-resumes when back online", async () => {
  clearPlaylistCache();
  const net = createFakeOfflineMonitor(true);
  const pauseEvents: boolean[] = [];
  const attempts = new Map<string, number>();
  let droppedOnce = false;

  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("offline-resume.m3u8")) return new Response(numbered(4));

    const count = (attempts.get(url) ?? 0) + 1;
    attempts.set(url, count);

    if (url.includes("piece1.ts") && !droppedOnce) {
      droppedOnce = true;
      net.goOffline();
      // Schedule reconnect shortly after going offline.
      setTimeout(() => net.goOnline(), 40);
      throw new TypeError("Failed to fetch");
    }

    const idx = Number(url.match(/piece(\d+)\.ts$/)?.[1] ?? 0);
    return new Response(new Uint8Array([idx]));
  }) as unknown as typeof fetch;

  const result = await saveEpisode({
    embedUrl: EMBED,
    basename: "offline-resume",
    mediaUrl: "https://cdn.test/offline-resume.m3u8",
    fetchImpl,
    concurrency: 1,
    offlineMonitor: net.monitor,
    reconnectProbeIntervalMs: 500,
    onPauseChange: (paused) => pauseEvents.push(paused),
    remux: () => null,
  });

  assert.deepEqual(pauseEvents, [true, false], "paused on offline drop and resumed on online event");
  assert.equal(result.segments, 4);
  const bytes = new Uint8Array(await result.files[0].blob.arrayBuffer());
  assert.deepEqual([...bytes], [0, 1, 2, 3]);
  assert.equal(net.listenerCount(), 0, "offline listeners cleaned up after completion");
});

test("consecutive distinct-segment network failures auto-pause and user cancellation aborts cleanly while paused", async () => {
  clearPlaylistCache();
  // 1. Consecutive distinct-segment failures trigger auto-pause and then resume via periodic probe.
  const net = createFakeOfflineMonitor(true);
  let outage = true;
  const pauseEvents: boolean[] = [];

  const recoveringFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("consec.m3u8")) return new Response(numbered(4));
    if (outage) {
      throw new TypeError("Failed to fetch");
    }
    const idx = Number(url.match(/piece(\d+)\.ts$/)?.[1] ?? 0);
    return new Response(new Uint8Array([idx]));
  }) as unknown as typeof fetch;

  const result = await saveEpisode({
    embedUrl: EMBED,
    basename: "consec-recover",
    mediaUrl: "https://cdn.test/consec.m3u8",
    fetchImpl: recoveringFetch,
    concurrency: 3,
    offlineMonitor: net.monitor,
    consecutiveFailurePauseThreshold: 2,
    reconnectProbeIntervalMs: 60,
    onPauseChange: (paused) => {
      pauseEvents.push(paused);
      if (paused) {
        // Network recovers while paused
        outage = false;
      }
    },
    remux: () => null,
  });

  assert.ok(pauseEvents.includes(true), "entered paused state after consecutive segment failures");
  assert.equal(pauseEvents[pauseEvents.length - 1], false, "resumed cleanly");
  assert.equal(result.segments, 4);

  // 2. User cancellation while paused aborts immediately.
  const pausedNet = createFakeOfflineMonitor(false);
  const controller = new AbortController();
  const cancelFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("cancel-paused.m3u8")) return new Response(numbered(2));
    return new Response(new Uint8Array([1]));
  }) as unknown as typeof fetch;

  await assert.rejects(
    saveEpisode({
      embedUrl: EMBED,
      basename: "cancel-while-paused",
      mediaUrl: "https://cdn.test/cancel-paused.m3u8",
      fetchImpl: cancelFetch,
      signal: controller.signal,
      offlineMonitor: pausedNet.monitor,
      reconnectProbeIntervalMs: 5_000,
      onPauseChange: (paused) => {
        if (paused) setTimeout(() => controller.abort(), 15);
      },
      remux: () => null,
    }),
    /cancelled|abort/i
  );
  assert.equal(pausedNet.listenerCount(), 0, "offline listeners cleaned up on abort");
});

test("external Tier 1 FSA diskSink receives full MP4 bytes and finalize() is called for MPEG-TS HLS (browser Worker + Node)", async () => {
  const { createFsaSink } = await import("../../src/lib/diskSink");
  const { readFileSync } = await import("node:fs");

  function makeRecordingFsaHandle(name: string) {
    let buf = new Uint8Array(0);
    let closed = false;
    const handle = {
      name,
      async createWritable() {
        return {
          async write(
            arg:
              | Uint8Array<ArrayBuffer>
              | ArrayBuffer
              | { type: "write"; position: number; data: Uint8Array<ArrayBuffer> }
          ) {
            let pos: number;
            let data: Uint8Array;
            if (arg instanceof Uint8Array) {
              pos = buf.byteLength;
              data = arg;
            } else if (arg instanceof ArrayBuffer) {
              pos = buf.byteLength;
              data = new Uint8Array(arg);
            } else {
              pos = arg.position;
              data = arg.data;
            }
            const end = pos + data.byteLength;
            if (end > buf.byteLength) {
              const next = new Uint8Array(end);
              next.set(buf, 0);
              buf = next;
            }
            buf.set(data, pos);
          },
          async close() {
            closed = true;
          },
        };
      },
      async getFile() {
        return new File([buf], name, { type: "video/mp4" });
      },
    };
    return {
      handle,
      isClosed: () => closed,
      getBytes: () => buf,
    };
  }

  // 1. Browser Worker path (FakeRemuxWorker + Tier 1 FSA diskSink)
  const env = installFakeRemuxWorker();
  try {
    const rec = makeRecordingFsaHandle("worker-fsa.mp4");
    const fsaSink = await createFsaSink(rec.handle, "worker-fsa.mp4", "video/mp4");
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("media.m3u8")) return new Response(numbered(2));
      return new Response(new Uint8Array([0x47, 1, 2, 3]));
    }) as unknown as typeof fetch;

    const result = await saveEpisode({
      embedUrl: EMBED,
      basename: "worker-fsa",
      mediaUrl: "https://cdn.test/media.m3u8",
      fetchImpl,
      diskSink: fsaSink,
      concurrency: 1,
    });

    assert.equal(result.container, "mp4");
    assert.equal(result.sinkTier, "fsa");
    assert.equal(result.savedToDisk, true);
    assert.equal(rec.isClosed(), true, "FSA writable.close() must be called via finalize()");
    const out = rec.getBytes();
    assert.equal(out.byteLength, 12, "FSA sink received all MP4 bytes from worker");
    assert.equal(String.fromCharCode(...out.subarray(4, 8)), "ftyp");
  } finally {
    env.restore();
  }

  // 2. Real MPEG-TS transmuxer path (StreamingMp4Builder + Tier 1 FSA diskSink)
  const segment = readFileSync(new URL("../fixtures/segment.mpegts", import.meta.url));
  const segBuf = segment.buffer.slice(
    segment.byteOffset,
    segment.byteOffset + segment.byteLength
  ) as ArrayBuffer;
  const recReal = makeRecordingFsaHandle("real-fsa.mp4");
  const fsaReal = await createFsaSink(recReal.handle, "real-fsa.mp4", "video/mp4");
  const { fetchImpl: realFetch } = goodPlayer("#EXTM3U\n#EXTINF:6,\nhttps://cdn.test/fixture.ts\n", {
    "fixture.ts": () => new Response(segBuf),
  });

  const realResult = await saveEpisode({
    embedUrl: EMBED,
    basename: "real-fsa",
    fetchImpl: realFetch,
    diskSink: fsaReal,
  });

  assert.equal(realResult.container, "mp4");
  assert.equal(realResult.sinkTier, "fsa");
  assert.equal(realResult.savedToDisk, true);
  assert.equal(recReal.isClosed(), true, "FSA writable.close() called on real MPEG-TS remux");
  const realOut = recReal.getBytes();
  assert.ok(realOut.byteLength > 1000, "FSA sink received complete remuxed MP4 bytes");
  assert.equal(String.fromCharCode(...realOut.subarray(4, 8)), "ftyp");
  assert.ok(Buffer.from(realOut).includes(Buffer.from("moov", "ascii")), "MP4 contains moov");
});

test("failure-induced pause runs bounded HEAD no-store connectivity probe before auto-resuming", async () => {
  clearPlaylistCache();
  const net = createFakeOfflineMonitor(true);
  let outage = true;
  let probeCalls = 0;
  let probeTimedOutCount = 0;
  const probeInits: Array<{ url: string; method?: string; cache?: RequestCache; hasSignal: boolean }> = [];
  const pauseEvents: boolean[] = [];

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("probe-check.m3u8")) return new Response(numbered(4));

    if (url.includes("/api/health")) {
      probeCalls += 1;
      probeInits.push({
        url,
        method: init?.method,
        cache: init?.cache,
        hasSignal: init?.signal instanceof AbortSignal,
      });
      // Probe 1: fails with 503 -> must stay paused
      if (probeCalls === 1) {
        return new Response("unavailable", { status: 503 });
      }
      // Probe 2: hangs until bounded probe timeout aborts it -> must stay paused
      if (probeCalls === 2) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              probeTimedOutCount += 1;
              reject(new DOMException("Probe timed out", "AbortError"));
            },
            { once: true }
          );
        });
      }
      // Probe 3: connectivity recovered -> allow resume
      outage = false;
      return new Response(null, { status: 200 });
    }

    if (outage) {
      throw new TypeError("Failed to fetch");
    }
    const idx = Number(url.match(/piece(\d+)\.ts$/)?.[1] ?? 0);
    return new Response(new Uint8Array([idx]));
  }) as unknown as typeof fetch;

  const result = await saveEpisode({
    embedUrl: EMBED,
    basename: "probe-resume",
    mediaUrl: "https://cdn.test/probe-check.m3u8",
    fetchImpl,
    concurrency: 3,
    offlineMonitor: net.monitor,
    consecutiveFailurePauseThreshold: 2,
    reconnectProbeIntervalMs: 50,
    reconnectProbeTimeoutMs: 60,
    onPauseChange: (paused) => pauseEvents.push(paused),
    remux: () => null,
  });

  assert.equal(probeCalls, 3, "retried connectivity probe until reachable instead of resuming blindly");
  assert.equal(probeTimedOutCount, 1, "hanging connectivity probe was aborted by bounded timeout");
  assert.equal(probeInits[0]?.method, "HEAD");
  assert.equal(probeInits[0]?.cache, "no-store");
  assert.equal(probeInits[0]?.hasSignal, true);
  assert.deepEqual(pauseEvents, [true, false], "stayed paused across failed probes and resumed once reachable");
  assert.equal(result.segments, 4);
});

test("pipelined segmentCache.put() overlaps slow cache writes with parallel network fetches", async () => {
  clearPlaylistCache();
  const segmentCount = 6;
  const cacheDelayMs = 45;
  const cached = new Map<number, ArrayBuffer>();
  let putCompleted = 0;
  let inFlightCacheWrites = 0;
  let peakCacheWrites = 0;

  const slowCache = {
    cacheKey: "test-pipelined",
    async put(index: number, data: ArrayBuffer) {
      inFlightCacheWrites += 1;
      peakCacheWrites = Math.max(peakCacheWrites, inFlightCacheWrites);
      await new Promise((r) => setTimeout(r, cacheDelayMs));
      cached.set(index, data.slice(0));
      putCompleted += 1;
      inFlightCacheWrites -= 1;
      return true;
    },
    async get(index: number) {
      return cached.get(index) ?? null;
    },
    async sizeOf(index: number) {
      return cached.get(index)?.byteLength ?? 0;
    },
    async clear() {
      cached.clear();
    },
  };

  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("pipelined.m3u8")) return new Response(numbered(segmentCount));
    const idx = Number(url.match(/piece(\d+)\.ts$/)?.[1] ?? 0);
    await new Promise((r) => setTimeout(r, 8));
    return new Response(new Uint8Array([idx, idx + 1]));
  }) as unknown as typeof fetch;

  const startedAt = Date.now();
  const result = await saveEpisode({
    embedUrl: EMBED,
    basename: "pipelined-cache",
    mediaUrl: "https://cdn.test/pipelined.m3u8",
    fetchImpl,
    concurrency: 3,
    segmentCache: slowCache,
    remux: () => null,
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(result.segments, segmentCount);
  assert.equal(putCompleted, segmentCount, "all segments were persisted before saveEpisode resolved");
  assert.ok(peakCacheWrites >= 2, `cache writes overlapped asynchronously (peak=${peakCacheWrites})`);
  assert.ok(
    elapsedMs < segmentCount * cacheDelayMs,
    `pipelined download (${elapsedMs}ms) beat sequential cache serialization (${segmentCount * cacheDelayMs}ms)`
  );
});

test("segment retries honor Retry-After on HTTP 429 and recover cleanly", async () => {
  clearPlaylistCache();
  let piece0Tries = 0;
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("ratelimit.m3u8")) return new Response(numbered(2));
    if (url.includes("piece0.ts")) {
      piece0Tries += 1;
      if (piece0Tries === 1) {
        return new Response("Too Many Requests", {
          status: 429,
          headers: { "retry-after": "0" },
        });
      }
    }
    const idx = Number(url.match(/piece(\d+)\.ts$/)?.[1] ?? 0);
    return new Response(new Uint8Array([idx]));
  }) as unknown as typeof fetch;

  const result = await saveEpisode({
    embedUrl: EMBED,
    basename: "retry-after",
    mediaUrl: "https://cdn.test/ratelimit.m3u8",
    fetchImpl,
    concurrency: 2,
    remux: () => null,
  });

  assert.equal(piece0Tries, 2, "retried once after 429");
  assert.equal(result.segments, 2);
});

test("computeAdaptiveHedgeDelayMs provides bounded cold-start and warm-up delays before 4 samples", () => {
  // 0 samples: bounded cold-start fallback instead of disabling hedging
  assert.equal(computeAdaptiveHedgeDelayMs([], 0.9), EARLY_HEDGE_FALLBACK_MS);
  assert.equal(computeAdaptiveHedgeDelayMs([], 0.15), 1_800);

  // 1..3 samples: uses early median with EARLY_HEDGE_MIN_MS floor so one tiny fast segment never storms
  assert.equal(computeAdaptiveHedgeDelayMs([80], 0.8), EARLY_HEDGE_MIN_MS);
  assert.equal(computeAdaptiveHedgeDelayMs([1_200, 1_400], 0.8), computeHedgeDelayMs(1_400, 0.8));

  // >= 4 samples: full steady-state rolling median
  assert.equal(
    computeAdaptiveHedgeDelayMs([100, 100, 100, 100], 0.05),
    computeHedgeDelayMs(100, 0.05)
  );
});

test("bounded early-segment straggler hedging caps concurrent hedges to prevent duplicate storms", async () => {
  clearPlaylistCache();
  const attempts = new Map<string, number>();
  let concurrentHedges = 0;
  let peakHedges = 0;

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("early-hedge-cap.m3u8")) return new Response(numbered(6));

    const count = (attempts.get(url) ?? 0) + 1;
    attempts.set(url, count);
    const idx = Number(url.match(/piece(\d+)\.ts$/)?.[1] ?? 0);

    if (count === 1) {
      // All 6 primary requests stall for 120ms so early hedging triggers before 4 samples complete
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(new Response(new Uint8Array([idx]))), 120);
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true }
        );
      });
    }

    // Hedged backups complete quickly after 25ms while we track peak concurrent hedges
    concurrentHedges += 1;
    peakHedges = Math.max(peakHedges, concurrentHedges);
    await new Promise((r) => setTimeout(r, 25));
    concurrentHedges -= 1;
    return new Response(new Uint8Array([idx]));
  }) as unknown as typeof fetch;

  const result = await saveEpisode({
    embedUrl: EMBED,
    basename: "early-hedge-cap",
    mediaUrl: "https://cdn.test/early-hedge-cap.m3u8",
    fetchImpl,
    concurrency: 6,
    hedgeStragglers: true,
    hedgeDelayMs: 20,
    maxConcurrentHedges: 2,
    remux: () => null,
  });

  assert.equal(result.segments, 6);
  assert.ok(peakHedges >= 1, "at least one early straggler hedge fired");
  assert.ok(peakHedges <= 2, `concurrent hedges stayed capped at <= 2 (peak=${peakHedges})`);
  const hedgedSegments = [...attempts.values()].filter((c) => c >= 2).length;
  assert.ok(hedgedSegments >= 2 && hedgedSegments <= 2, `expected 2 hedged segments under cap, got ${hedgedSegments}`);
});


