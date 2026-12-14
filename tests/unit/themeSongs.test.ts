import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyThemeKind,
  dedupeAndRankThemes,
  isAllowedThemeAudioUrl,
  isRelevantToAnime,
  isValidYoutubeId,
  normalizeThemeTitle,
  parseDurationText,
  parseMalThemesHtml,
  parseYoutubeSearchHtml,
  pickBestYoutubeMatch,
  type PlayableThemeTrack,
} from "../../src/lib/themeSongs";

test("isAllowedThemeAudioUrl strictly allows public HTTPS audio URLs and rejects local/private/non-HTTPS", () => {
  assert.equal(isAllowedThemeAudioUrl("https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg"), true);
  assert.equal(isAllowedThemeAudioUrl("http://cdn.music.test/preview.m4a"), false);
  assert.equal(isAllowedThemeAudioUrl("https://localhost/song.mp3"), false);
  assert.equal(isAllowedThemeAudioUrl("https://127.0.0.1/song.mp3"), false);
  assert.equal(isAllowedThemeAudioUrl("https://192.168.1.10/song.mp3"), false);
  assert.equal(isAllowedThemeAudioUrl("https://service.internal/song.mp3"), false);
  assert.equal(isAllowedThemeAudioUrl("javascript:alert(1)"), false);
  assert.equal(isAllowedThemeAudioUrl(""), false);
  assert.equal(isAllowedThemeAudioUrl(null), false);
});

test("isValidYoutubeId and parseDurationText validate YouTube metadata", () => {
  assert.equal(isValidYoutubeId("abcDEF123_-"), true);
  assert.equal(isValidYoutubeId("short"), false);
  assert.equal(isValidYoutubeId("bad!char123"), false);
  assert.equal(parseDurationText("3:39"), 219);
  assert.equal(parseDurationText("1:02:05"), 3725);
  assert.equal(parseDurationText("invalid"), undefined);
});

test("parseMalThemesHtml extracts official MAL OP and ED entries including MAL opnening class typo", () => {
  const html = `
    <div class="theme-songs js-theme-songs opnening">
      <table>
        <tr>
          <td><span class="theme-song-title">"Snow Fairy"</span> <span class="theme-song-artist">by FUNKIST</span> <span class="theme-song-episode">(eps 1-11)</span></td>
        </tr>
        <tr>
          <td><span class="theme-song-title">"S.O.W. Sense of Wonder"</span> <span class="theme-song-artist">by Idoling!!!</span> <span class="theme-song-episode">(eps 12-24)</span></td>
        </tr>
      </table>
    </div>
    <div class="theme-songs js-theme-songs ending">
      <table>
        <tr>
          <td><span class="theme-song-title">"Kanpeki gu~no ne"</span> <span class="theme-song-artist">by Watarirouka Hashiritai</span> <span class="theme-song-episode">(eps 1-11)</span></td>
        </tr>
      </table>
    </div>
  `;

  const parsed = parseMalThemesHtml(html);
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0], {
    title: "Snow Fairy",
    artist: "FUNKIST",
    kind: "opening",
    episodes: "eps 1-11",
    index: 1,
  });
  assert.equal(parsed[2].kind, "ending");
  assert.equal(parsed[2].title, "Kanpeki gu~no ne");
  assert.equal(parsed[2].artist, "Watarirouka Hashiritai");
});

test("parseYoutubeSearchHtml parses ytInitialData and rejects Shorts and hour-long mixes", () => {
  const payload = {
    contents: {
      twoColumnSearchResultsRenderer: {
        primaryContents: {
          sectionListRenderer: {
            contents: [
              {
                itemSectionRenderer: {
                  contents: [
                    {
                      videoRenderer: {
                        videoId: "FullSong123",
                        title: { runs: [{ text: "FUNKIST - Snow Fairy (Official Music Video)" }] },
                        lengthText: { simpleText: "3:39" },
                        ownerText: { runs: [{ text: "FUNKIST Official" }] },
                      },
                    },
                    {
                      videoRenderer: {
                        videoId: "ShortVid123",
                        title: { runs: [{ text: "Snow Fairy #shorts" }] },
                        lengthText: { simpleText: "0:28" },
                        ownerText: { runs: [{ text: "Clips" }] },
                      },
                    },
                    {
                      videoRenderer: {
                        videoId: "OneHourMix1",
                        title: { runs: [{ text: "Fairy Tail 1 Hour OST Mix" }] },
                        lengthText: { simpleText: "1:04:00" },
                        ownerText: { runs: [{ text: "Mixes" }] },
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  };
  const html = `<script>var ytInitialData = ${JSON.stringify(payload)};</script>`;
  const results = parseYoutubeSearchHtml(html);
  assert.equal(results.length, 1);
  assert.equal(results[0].videoId, "FullSong123");
  assert.equal(results[0].durationSec, 219);
});

test("isRelevantToAnime blocks unrelated pop songs and random anime covers", () => {
  assert.equal(
    isRelevantToAnime("Sweet Caroline (Opening Night)", "Elvis Presley", ["Fool Night"]),
    false
  );
  assert.equal(
    isRelevantToAnime("Hollow Knight Anime Opening (Full Version)", "Thai McGrath", ["Fool Night"]),
    false
  );
  assert.equal(
    isRelevantToAnime("Opening Night", "The Weeknd", ["Fool Night"]),
    false
  );
  assert.equal(
    isRelevantToAnime("Snow Fairy (Karaoke Version)", "Karaoke Band", ["Fairy Tail"], "Snow Fairy"),
    false
  );
  assert.equal(
    isRelevantToAnime("FUNKIST - Snow Fairy Official MV", "FUNKIST", ["Fairy Tail"], "Snow Fairy"),
    true
  );
});

test("pickBestYoutubeMatch prefers complete full-length official version over TV Size and covers", () => {
  const best = pickBestYoutubeMatch(
    [
      {
        videoId: "TvSizeVer11",
        title: "Fairy Tail Opening 1 - Snow Fairy (TV Size)",
        author: "Anime Clips",
        durationSec: 90,
      },
      {
        videoId: "EngCover111",
        title: "Snow Fairy (English Cover) - Fairy Tail",
        author: "Thai McGrath",
        durationSec: 215,
      },
      {
        videoId: "FullSongMV1",
        title: "FUNKIST - Snow Fairy (Full Official Music Video)",
        author: "FUNKIST Official",
        durationSec: 219,
      },
    ],
    "Snow Fairy",
    "FUNKIST",
    ["Fairy Tail"]
  );
  assert.equal(best?.videoId, "FullSongMV1");
});

test("classifyThemeKind accurately classifies OP, ED, and OST tracks", () => {
  assert.equal(classifyThemeKind("Snow Fairy (Opening Theme)"), "opening");
  assert.equal(classifyThemeKind("Kanpekigu no Ne (ED 1)"), "ending");
  assert.equal(classifyThemeKind("Fairy Tail Main Theme", "Original Soundtrack"), "ost");
  assert.equal(classifyThemeKind("Gurenge", "Demon Slayer", "opening"), "opening");
  assert.equal(classifyThemeKind("Homura", "Kimetsu no Yaiba", "ending"), "ending");
});

test("normalizeThemeTitle strips TV size / version tags for reliable deduplication", () => {
  assert.equal(
    normalizeThemeTitle("Snow Fairy (TV Size)"),
    normalizeThemeTitle("Snow Fairy (Opening Theme)")
  );
  assert.equal(normalizeThemeTitle("Blue Bird [Full Ver.]"), "blue bird");
});

test("dedupeAndRankThemes preserves official MAL order, dedupes duplicates, and drops unsafe URLs", () => {
  const tracks: PlayableThemeTrack[] = [
    {
      id: "mal-op-1",
      title: "Snow Fairy",
      artist: "FUNKIST",
      kind: "opening",
      youtubeId: "FullSongMV1",
      durationSec: 219,
      episodes: "eps 1-11",
      source: "mal-youtube",
    },
    {
      id: "dup-yt",
      title: "Snow Fairy (Opening Theme)",
      artist: "FUNKIST",
      kind: "opening",
      youtubeId: "OtherVid123",
      durationSec: 210,
      source: "youtube",
    },
    {
      id: "mal-ed-1",
      title: "Kanpeki gu~no ne",
      artist: "Watarirouka Hashiritai",
      kind: "ending",
      youtubeId: "EndingVid11",
      durationSec: 235,
      episodes: "eps 1-11",
      source: "mal-youtube",
    },
    {
      id: "bad-url",
      title: "Blocked Unsafe Track",
      artist: "Bad Host",
      kind: "opening",
      audioUrl: "http://127.0.0.1/bad.mp3",
      source: "catalog",
    },
  ];

  const ranked = dedupeAndRankThemes(tracks, "Fairy Tail");
  assert.equal(ranked.length, 2, "dedupes duplicate Snow Fairy and drops unsafe URL");
  assert.equal(ranked[0].id, "mal-op-1");
  assert.equal(ranked[1].id, "mal-ed-1");
});
