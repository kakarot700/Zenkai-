import test from "node:test";
import assert from "node:assert/strict";
import {
  NATIVE_SPECS,
  fetchSource,
  nativeSpecFor,
  parseSourcePayload,
  parseSourceResponse,
  providerApiUrl,
  sourceRequest,
} from "../../src/lib/nativeSource";

test("the sources with a documented JSON route are named, keyed and hosted", () => {
  assert.equal(nativeSpecFor("megaplay")?.keyed, "mal");
  assert.equal(nativeSpecFor("megaplay-ani")?.keyed, "anilist");
  assert.equal(nativeSpecFor("megaplay")?.host, "https://megaplay.buzz");
  assert.equal(nativeSpecFor("megavid")?.host, "https://megavid.buzz");
  // Everything else keeps its page: no route, no promise.
  assert.equal(nativeSpecFor("kuroko"), null);
  assert.equal(nativeSpecFor("xxiku"), null);
  assert.equal(nativeSpecFor(null), null);
  for (const spec of Object.values(NATIVE_SPECS)) {
    assert.match(spec.host, /^https:\/\//, "server-side fetches are https only");
    assert.ok(spec.attempts.length > 0, "every source has at least one road to the file");
    assert.equal(spec.attempts[0], "page", "the route a browser can read comes first");
  }
});

test("the request carries the id the route asks for, and nothing else", () => {
  const mal = sourceRequest({ host: "https://megaplay.buzz", keyed: "mal", attempts: ["page"] }, { malId: 21, aniListId: 16498 }, 3, "sub");
  assert.ok(mal);
  const params = new URLSearchParams(mal.split("?")[1]);
  assert.equal(params.get("h"), "https://megaplay.buzz");
  assert.equal(params.get("k"), "mal");
  assert.equal(params.get("id"), "21");
  assert.equal(params.get("ep"), "3");
  assert.equal(params.get("lang"), "sub");

  const ani = sourceRequest({ host: "https://megaplay.buzz", keyed: "anilist", attempts: ["page"] }, { malId: 21, aniListId: 16498 }, "12.5", "dub");
  assert.ok(ani);
  assert.equal(new URLSearchParams(ani.split("?")[1]).get("id"), "16498");
  assert.equal(new URLSearchParams(ani.split("?")[1]).get("k"), "ani");

  // No id for that space, or no episode: no request is invented.
  assert.equal(sourceRequest({ host: "https://megaplay.buzz", keyed: "anilist", attempts: ["page"] }, { malId: 21, aniListId: null }, 1, "sub"), null);
  assert.equal(sourceRequest({ host: "https://megaplay.buzz", keyed: "mal", attempts: ["page"] }, { malId: 21, aniListId: null }, null, "sub"), null);
});

test("the provider's own URL is the documented one", () => {
  assert.equal(providerApiUrl("https://megaplay.buzz", "mal", 21, 1, "sub"), "https://megaplay.buzz/api/mal/21/1/sub");
  assert.equal(providerApiUrl("https://megavid.buzz", "ani", 16498, 2, "dub"), "https://megavid.buzz/api/ani/16498/2/dub");
});

test("every shape these endpoints answer with is understood", () => {
  const playlist = "https://cdn.test/master.m3u8";
  assert.equal(parseSourcePayload({ source: playlist })?.playlist, playlist, "source as a string");
  assert.equal(parseSourcePayload({ sources: [{ file: playlist }] })?.playlist, playlist, "sources as files");
  assert.equal(parseSourcePayload({ sources: { url: playlist } })?.playlist, playlist, "sources as an object");
  assert.equal(parseSourcePayload({ file: playlist })?.playlist, playlist, "file at the top");
  assert.equal(parseSourcePayload({ source: { src: playlist } })?.playlist, playlist, "source as a record");

  const withTracks = parseSourcePayload({
    source: playlist,
    tracks: [
      { file: "https://cdn.test/en.vtt", label: "English" },
      { file: "https://cdn.test/es.vtt", kind: "Spanish" },
      { file: "" },
      { nope: true },
    ],
  });
  assert.equal(withTracks?.tracks.length, 2, "empty and broken tracks are dropped");
  assert.equal(withTracks?.tracks[0].label, "English");
  assert.equal(withTracks?.tracks[1].label, "Spanish");

  assert.equal(parseSourcePayload({}), null, "nothing to play");
  assert.equal(parseSourcePayload({ source: "http://cdn.test/master.m3u8" }), null, "not https");
  assert.equal(parseSourcePayload(null), null);
});

test("a relay answer separates 'this provider has no episode' from 'no answer'", () => {
  const ok = parseSourceResponse({ ok: true, playlist: "https://cdn.test/m.m3u8", tracks: [{ url: "https://cdn.test/s.vtt", label: "English" }] });
  assert.equal(ok.ok, true);
  assert.equal(ok.ok && ok.playlist, "https://cdn.test/m.m3u8");

  assert.deepEqual(parseSourceResponse({ ok: false, reason: "missing" }), { ok: false, reason: "missing" });
  assert.deepEqual(parseSourceResponse({ ok: false, reason: "unavailable" }), { ok: false, reason: "unavailable" });
  assert.deepEqual(parseSourceResponse({ ok: false }), { ok: false, reason: "unavailable" }, "anything else is a guess");
  assert.deepEqual(parseSourceResponse("nonsense"), { ok: false, reason: "unavailable" });
});

test("a relay that fails is 'unavailable', never 'the episode is missing'", async () => {
  const broken: typeof fetch = async () => new Response("nope", { status: 500 });
  assert.deepEqual(await fetchSource("/api/source?h=x", broken), { ok: false, reason: "unavailable" });

  const garbage: typeof fetch = async () => new Response("<html>", { status: 200 });
  assert.deepEqual(await fetchSource("/api/source?h=x", garbage), { ok: false, reason: "unavailable" });

  const fine: typeof fetch = async () => Response.json({ ok: false, reason: "missing" });
  assert.deepEqual(await fetchSource("/api/source?h=x", fine), { ok: false, reason: "missing" });
});

test("parseSourcePayload and parseSourceResponse extract thumbnails and keep them out of subtitle tracks", () => {
  const parsed = parseSourcePayload({
    source: "https://cdn.test/master.m3u8",
    tracks: [
      { file: "https://cdn.test/en.vtt", label: "English", kind: "captions" },
      { file: "https://cdn.test/thumbs.vtt", kind: "thumbnails" },
      { file: "https://cdn.test/chapters.vtt", kind: "chapters" },
    ],
  });
  assert.ok(parsed);
  assert.equal(parsed.thumbnails, "https://cdn.test/thumbs.vtt");
  assert.deepEqual(parsed.tracks, [{ url: "https://cdn.test/en.vtt", label: "English" }]);

  const fromTopLevel = parseSourcePayload({
    source: "https://cdn.test/master.m3u8",
    thumbnails: "https://cdn.test/top-thumbs.vtt",
    tracks: [{ file: "https://cdn.test/ignored-thumbs.vtt", kind: "thumbnails" }],
  });
  assert.equal(fromTopLevel?.thumbnails, "https://cdn.test/top-thumbs.vtt");
  assert.deepEqual(fromTopLevel?.tracks, []);

  const relayed = parseSourceResponse({
    ok: true,
    playlist: "https://cdn.test/master.m3u8",
    tracks: [{ url: "https://cdn.test/en.vtt", label: "English" }],
    thumbnails: "https://cdn.test/thumbs.vtt",
  });
  assert.equal(relayed.ok, true);
  assert.equal(relayed.ok && relayed.thumbnails, "https://cdn.test/thumbs.vtt");

  const insecureThumb = parseSourceResponse({
    ok: true,
    playlist: "https://cdn.test/master.m3u8",
    tracks: [],
    thumbnails: "http://cdn.test/thumbs.vtt",
  });
  assert.equal(insecureThumb.ok, true);
  assert.equal(insecureThumb.ok && insecureThumb.thumbnails, undefined);
});

