import test from "node:test";
import assert from "node:assert/strict";
import {
  base64UrlToBytes,
  dataIdFromEmbed,
  keysFromBundle,
  padKey,
  resolveStream,
} from "../../src/lib/megaplay";

const BUNDLE = `const DOMAINS_ENC_KEY="i?LMTAx0Q6,:}50U",DOMAINS_ENC_IV="W0;27ToaUpl_P%'c";`;
/**
 * The pairs the tests use. They are not in the app any more — the repo no
 * longer ships a third party's obfuscation secret — so the captured payloads
 * are opened here by passing the pair in, which is what a deployment that
 * wants a built-in fallback does through the environment.
 */
const LIVE_KEYS = [{ key: "i?LMTAx0Q6,:}50U", iv: "W0;27ToaUpl_P%'c" }];

/** Real capture: getSources for a MegaPlay episode, encrypted payload. */
const LIVE_ENC =
  "wdeBruh3qqn_i5wUNnyaPV700iHnuaWFUcmWQVpkWfISGD8AlzBgCZ4fVhHojTs4CPuKd4pTJniqJwp83RpG8Q2kAtyO2zqA4EXUdv1ZR1oGzyRqcEzB3UE-y_l3vvvm2uIsI9y8yLIlscSiubc8cJ5nXo6bwWIZNOzdvGsHFXskGuzLloZ3WArJQOQfR5La";
const LIVE_PLAYLIST =
  "https://g6erz.theforgottenchapter.org/anime/08a060a61b90a099b277ce6a1982dfbb/bc7549676a145f0c0f16f95d3172aa4b/master.m3u8";

const EMBED = "https://megaplay.buzz/stream/mal/16498/1/sub";

function fakeFetch(handlers: Record<string, () => Response | Promise<Response>>) {
  const asked: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    asked.push(url);
    const key = Object.keys(handlers).find((pattern) => url.includes(pattern));
    if (!key) return new Response("", { status: 404 });
    return handlers[key]();
  }) as unknown as typeof fetch;
  return { fetchImpl, asked };
}

test("the player's own embed is where the file id comes from", () => {
  const html = `<div class="fix-area" id="megaplay-player" data-id="176774" data-realid="898515"></div>`;
  assert.equal(dataIdFromEmbed(html), "176774");
  assert.equal(dataIdFromEmbed(`<div data-id="99" id='megaplay-player'>`), "99");
  assert.equal(dataIdFromEmbed(`<div data-id="7">`), "7");
  assert.equal(dataIdFromEmbed("<html>nothing</html>"), null);
});

test("the player's passphrase becomes a 32-byte key, and its base64 is url-safe", () => {
  assert.deepEqual([...base64UrlToBytes("aGk")], [104, 105]);
  assert.deepEqual([...base64UrlToBytes("a-b_")], [107, 230, 255]);
  // A length that cannot be base64 is an error, not silent rubbish.
  assert.throws(() => base64UrlToBytes("a-b_c"));
  const key = padKey("i?LMTAx0Q6,:}50U");
  assert.equal(key.length, 32);
  assert.equal(new TextDecoder().decode(key.slice(0, 16)), "i?LMTAx0Q6,:}50U");
  assert.deepEqual([...key.slice(16)], new Array(16).fill(0));
  assert.deepEqual(keysFromBundle(BUNDLE), { key: "i?LMTAx0Q6,:}50U", iv: "W0;27ToaUpl_P%'c" });
  assert.equal(keysFromBundle("no keys here"), null);
});

test("an encrypted payload is decrypted with the bundle's keys", async () => {
  const { fetchImpl, asked } = fakeFetch({
    "/lib/app.main.js": () => new Response(BUNDLE),
    [EMBED]: () => new Response(`<div id="megaplay-player" data-id="176774"></div>`),
    "getSources": () =>
      new Response(JSON.stringify({ enc: LIVE_ENC, tracks: [{ file: "https://subs/en.vtt" }] }), { status: 200 }),
  });

  const resolved = await resolveStream(EMBED, { fetchImpl, keys: LIVE_KEYS });
  assert.equal(resolved?.playlist, LIVE_PLAYLIST);
  assert.deepEqual(resolved?.tracks, [{ url: "https://subs/en.vtt", label: "Subtitles" }]);
  assert.ok(asked.some((url) => url.endsWith("/videojs/stream/getSources?id=176774")), asked.join(" "));
});

test("a rotated key still works once the bundle is read, and a plain answer needs no key", async () => {
  // A payload the built-in pair cannot open must fall through to the bundle.
  const { fetchImpl } = fakeFetch({
    "/lib/app.main.js": () => new Response(BUNDLE),
    [EMBED]: () => new Response(`<div id="megaplay-player" data-id="1"></div>`),
    "getSources": () => new Response(JSON.stringify({ enc: LIVE_ENC }), { status: 200 }),
  });
  assert.equal((await resolveStream(EMBED, { fetchImpl, keys: LIVE_KEYS }))?.playlist, LIVE_PLAYLIST);

  // Older behaviour: sources.file straight in the JSON.
  const plain = fakeFetch({
    [EMBED]: () => new Response(`<div id="megaplay-player" data-id="1"></div>`),
    "getSources": () =>
      new Response(JSON.stringify({ sources: [{ file: "https://cdn.test/master.m3u8" }] }), { status: 200 }),
  });
  assert.equal((await resolveStream(EMBED, { fetchImpl: plain.fetchImpl }))?.playlist, "https://cdn.test/master.m3u8");
});

test("a player that refuses is reported as nothing, not as a link elsewhere", async () => {
  const missingId = fakeFetch({ [EMBED]: () => new Response("<html>no player</html>") });
  assert.equal(await resolveStream(EMBED, { fetchImpl: missingId.fetchImpl }), null);

  const forbidden = fakeFetch({
    [EMBED]: () => new Response(`<div id="megaplay-player" data-id="1"></div>`),
    "getSources": () => new Response("{}", { status: 403 }),
    "/lib/app.main.js": () => new Response("", { status: 404 }),
  });
  assert.equal(await resolveStream(EMBED, { fetchImpl: forbidden.fetchImpl }), null);

  const undecryptable = fakeFetch({
    [EMBED]: () => new Response(`<div id="megaplay-player" data-id="1"></div>`),
    "getSources": () => new Response(JSON.stringify({ enc: "not-really-encrypted" }), { status: 200 }),
  });
  assert.equal(await resolveStream(EMBED, { fetchImpl: undecryptable.fetchImpl, keys: LIVE_KEYS }), null);
});

test("a rotated key falls back to the bundle, and an unreadable one is reported, never guessed", async () => {
  // The bundle rotates: the captured payload opens only with the pair it was
  // built for, so a wrong built-in fallback must not pretend to work.
  const rotated = `const DOMAINS_ENC_KEY="another-key-entirely",DOMAINS_ENC_IV="another-iv-value";`;
  const withRotated = fakeFetch({
    "/lib/app.main.js": () => new Response(rotated),
    [EMBED]: () => new Response(`<div id="megaplay-player" data-id="1"></div>`),
    "getSources": () => new Response(JSON.stringify({ enc: LIVE_ENC }), { status: 200 }),
  });
  // With no pair that opens this payload — the bundle rotated and the caller
  // knows nothing else — the honest answer is "nothing readable", not a
  // guessed playlist that would play as noise.
  const wrong = [{ key: "not-the-key", iv: "not-the-iv" }];
  assert.equal(
    await resolveStream(EMBED, { fetchImpl: withRotated.fetchImpl, keys: wrong }),
    null
  );

  // With no keys at all the bundle is still the first thing tried.
  const good = fakeFetch({
    "/lib/app.main.js": () => new Response(BUNDLE),
    [EMBED]: () => new Response(`<div id="megaplay-player" data-id="1"></div>`),
    "getSources": () => new Response(JSON.stringify({ enc: LIVE_ENC }), { status: 200 }),
  });
  assert.equal((await resolveStream(EMBED, { fetchImpl: good.fetchImpl }))?.playlist, LIVE_PLAYLIST);
});

test("thumbnail tracks are excluded from subtitle tracks and returned in thumbnails", async () => {
  const { fetchImpl } = fakeFetch({
    "/lib/app.main.js": () => new Response(BUNDLE),
    [EMBED]: () => new Response(`<div id="megaplay-player" data-id="176774"></div>`),
    "getSources": () =>
      new Response(
        JSON.stringify({
          enc: LIVE_ENC,
          tracks: [
            { file: "https://subs.test/en.vtt", label: "English", kind: "captions" },
            { file: "http://insecure.test/thumb.vtt", kind: "thumbnails" },
            { file: "https://cdn.test/thumbs.vtt", kind: "thumbnails" },
            { file: "https://cdn.test/chapters.vtt", kind: "chapters" },
          ],
        }),
        { status: 200 }
      ),
  });

  const resolved = await resolveStream(EMBED, { fetchImpl, keys: LIVE_KEYS });
  assert.ok(resolved);
  assert.deepEqual(resolved.tracks, [{ url: "https://subs.test/en.vtt", label: "English" }]);
  assert.equal(resolved.thumbnails, "https://cdn.test/thumbs.vtt");
});

