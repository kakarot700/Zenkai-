import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  applyLibraryImport,
  buildImportPreview,
  mapAniListPublicEntries,
  mapAniListStatusToLocal,
  mapMalStatusToLocal,
  normalizeScoreToTen,
  parseMalXmlExport,
} from "../../src/lib/libraryImport";
import useUserList from "../../src/lib/userlist";

const SAMPLE_MAL_XML = `<?xml version="1.0" encoding="UTF-8"?>
<myanimelist>
  <myinfo>
    <user_name>zenkai_tester</user_name>
  </myinfo>
  <anime>
    <series_animedb_id>5114</series_animedb_id>
    <series_title><![CDATA[Fullmetal Alchemist: Brotherhood &amp; Friends]]></series_title>
    <series_episodes>64</series_episodes>
    <my_watched_episodes>64</my_watched_episodes>
    <my_score>10</my_score>
    <my_status>Completed</my_status>
    <my_times_watched>2</my_times_watched>
  </anime>
  <anime>
    <series_animedb_id>21</series_animedb_id>
    <series_title>One Piece</series_title>
    <series_episodes>0</series_episodes>
    <my_watched_episodes>15</my_watched_episodes>
    <my_score>9</my_score>
    <my_status>Watching</my_status>
    <my_times_watched>0</my_times_watched>
  </anime>
  <anime>
    <series_animedb_id>9253</series_animedb_id>
    <series_title>Steins;Gate</series_title>
    <series_episodes>24</series_episodes>
    <my_watched_episodes>0</my_watched_episodes>
    <my_score>0</my_score>
    <my_status>Plan to Watch</my_status>
    <my_times_watched>0</my_times_watched>
  </anime>
  <anime>
    <series_animedb_id>1535</series_animedb_id>
    <series_title>Death Note</series_title>
    <series_episodes>37</series_episodes>
    <my_watched_episodes>12</my_watched_episodes>
    <my_score>8</my_score>
    <my_status>On-Hold</my_status>
    <my_times_watched>1</my_times_watched>
  </anime>
  <anime>
    <series_animedb_id>30276</series_animedb_id>
    <series_title>One Punch Man</series_title>
    <series_episodes>12</series_episodes>
    <my_watched_episodes>3</my_watched_episodes>
    <my_score>5</my_score>
    <my_status>Dropped</my_status>
    <my_times_watched>0</my_times_watched>
  </anime>
</myanimelist>`;

describe("libraryImport — MAL XML parsing & AniList mapping", () => {
  beforeEach(() => {
    useUserList.setState({ entries: {}, watched: {}, events: [] });
  });

  it("parses MAL XML entries with all statuses, scores, progress, CDATA, and rewatches", () => {
    const items = parseMalXmlExport(SAMPLE_MAL_XML);
    assert.equal(items.length, 5);

    const fmab = items.find((i) => i.malId === 5114);
    assert.ok(fmab);
    assert.equal(fmab.id, "mal-5114");
    assert.equal(fmab.title, "Fullmetal Alchemist: Brotherhood & Friends");
    assert.equal(fmab.status, "completed");
    assert.equal(fmab.progress, 64);
    assert.equal(fmab.rating, 10);
    assert.equal(fmab.rewatches, 2);

    const op = items.find((i) => i.malId === 21);
    assert.equal(op?.status, "watching");
    assert.equal(op?.progress, 15);
    assert.equal(op?.rating, 9);

    const sg = items.find((i) => i.malId === 9253);
    assert.equal(sg?.status, "plan");
    assert.equal(sg?.rating, null);

    const dn = items.find((i) => i.malId === 1535);
    assert.equal(dn?.status, "hold");
    assert.equal(dn?.rewatches, 1);

    const opm = items.find((i) => i.malId === 30276);
    assert.equal(opm?.status, "dropped");
  });

  it("rejects empty or invalid MAL XML cleanly", () => {
    assert.throws(() => parseMalXmlExport(""), /empty/i);
    assert.throws(() => parseMalXmlExport("<myanimelist></myanimelist>"), /No <anime>/i);
  });

  it("maps AniList public list entries including REPEATING, 100-point scores, and rewatches", () => {
    const mapped = mapAniListPublicEntries([
      {
        aniListId: 16498,
        malId: 16498,
        title: "Attack on Titan",
        cover: "https://s4.anilist.co/cover.jpg",
        episodes: 25,
        status: "REPEATING",
        progress: 10,
        score: 92,
        repeat: 3,
        updatedAt: Date.now(),
      },
      {
        aniListId: 101922,
        malId: 38000,
        title: "Demon Slayer",
        cover: null,
        episodes: 26,
        status: "PAUSED",
        progress: 5,
        score: 8,
        repeat: 0,
        updatedAt: Date.now(),
      },
    ]);

    assert.equal(mapped.length, 2);
    assert.equal(mapped[0].id, "al-16498");
    assert.equal(mapped[0].status, "watching");
    assert.equal(mapped[0].rating, 9);
    assert.equal(mapped[0].rewatches, 3);
    assert.equal(mapped[0].progress, 10);

    assert.equal(mapped[1].status, "hold");
    assert.equal(mapped[1].rating, 8);
    assert.equal(mapAniListStatusToLocal("PLANNING"), "plan");
    assert.equal(mapMalStatusToLocal("On-Hold"), "hold");
    assert.equal(normalizeScoreToTen(0), null);
    assert.equal(normalizeScoreToTen(85), 9);
  });

  it("previews and applies merge / keep-existing / overwrite strategies accurately", () => {
    const items = parseMalXmlExport(SAMPLE_MAL_XML);

    // Seed an existing entry with lower progress
    useUserList.setState({
      entries: {
        "mal-21": { status: "watching", rating: 7, addedAt: 1000, progress: 5 },
      },
      watched: { "mal-21:sub": [1, 2, 3, 4, 5] },
      events: [],
    });

    const mergePreview = buildImportPreview("mal", items, useUserList.getState().entries, "merge");
    assert.equal(mergePreview.total, 5);
    assert.equal(mergePreview.newCount, 4);
    assert.equal(mergePreview.updateCount, 1);
    assert.equal(mergePreview.byStatus.completed, 1);
    assert.equal(mergePreview.byStatus.watching, 1);

    const res = applyLibraryImport(items, "merge");
    assert.equal(res.added, 4);
    assert.equal(res.updated, 1);

    const state = useUserList.getState();
    // Smart merge keeps existing rating 7 but advances progress to 15
    assert.equal(state.entries["mal-21"]?.rating, 7);
    assert.equal(state.entries["mal-21"]?.progress, 15);
    assert.equal(state.watched["mal-21:sub"]?.length, 15);
    assert.equal(state.entries["mal-5114"]?.rewatches, 2);

    // Overwrite replaces rating with imported 9
    const overwriteRes = applyLibraryImport(items, "overwrite");
    assert.equal(overwriteRes.updated, 5);
    assert.equal(useUserList.getState().entries["mal-21"]?.rating, 9);
  });
});
