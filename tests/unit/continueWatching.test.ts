import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mergeWatchProgressList, type WatchProgress } from "../../src/server/stream";
import { episodeResumeKey } from "../../src/lib/playerSettings";

describe("Continue Watching continuity across server & SUB/DUB changes", () => {
  it("uses a language-agnostic episodeResumeKey so SUB <-> DUB shares playback position", () => {
    assert.equal(episodeResumeKey("show-123", 5), "show-123:5");
    assert.equal(episodeResumeKey("show-123", 5), episodeResumeKey("show-123", 5));
  });

  it("does not reorder, duplicate, or alter Continue Watching when changing server or SUB <-> DUB on the same episode", () => {
    const initial: WatchProgress[] = [
      {
        id: "show-a",
        malId: 100,
        title: "Show A",
        poster: "https://example.com/a.jpg",
        ep: 3,
        lang: "sub",
        updatedAt: 1_700_000_000_000,
      },
      {
        id: "show-b",
        malId: 200,
        title: "Show B",
        poster: "https://example.com/b.jpg",
        ep: 7,
        lang: "sub",
        updatedAt: 1_699_000_000_000,
      },
    ];

    // User is on Show B Ep 7 and switches from SUB to DUB (or changes server)
    const afterSubToDub = mergeWatchProgressList(
      initial,
      {
        id: "show-b",
        malId: 200,
        title: "Show B",
        poster: "https://example.com/b.jpg",
        ep: 7,
        lang: "dub",
      },
      1_700_500_000_000
    );

    assert.equal(afterSubToDub.length, 2, "must not duplicate the episode");
    assert.equal(afterSubToDub[0].id, "show-a", "Continue Watching order stays unchanged");
    assert.equal(afterSubToDub[1].id, "show-b");
    assert.equal(afterSubToDub[1].ep, 7);
    assert.equal(afterSubToDub[1].lang, "sub", "existing Continue Watching track is preserved");
    assert.equal(
      afterSubToDub[1].updatedAt,
      1_699_000_000_000,
      "original updatedAt stays unchanged"
    );
  });

  it("moves the series to the front when advancing to a genuinely new episode", () => {
    const initial: WatchProgress[] = [
      {
        id: "show-a",
        malId: 100,
        title: "Show A",
        poster: null,
        ep: 3,
        lang: "sub",
        updatedAt: 1_700_000_000_000,
      },
      {
        id: "show-b",
        malId: 200,
        title: "Show B",
        poster: null,
        ep: 7,
        lang: "sub",
        updatedAt: 1_699_000_000_000,
      },
    ];

    const afterNextEp = mergeWatchProgressList(
      initial,
      {
        id: "show-b",
        malId: 200,
        title: "Show B",
        poster: null,
        ep: 8,
        lang: "dub",
      },
      1_700_999_000_000
    );

    assert.equal(afterNextEp.length, 3);
    assert.equal(afterNextEp[0].id, "show-b");
    assert.equal(afterNextEp[0].ep, 8);
    assert.equal(afterNextEp[0].lang, "dub");
    assert.equal(afterNextEp[0].updatedAt, 1_700_999_000_000);
  });
});
