import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { mapInBatches } from "../../src/lib/batches";
import { sameAnime } from "../../src/lib/notifications";
import {
  clearShowSummaryCache,
  getShow,
  getShowSummaries,
  type LibraryShowSummary,
} from "../../src/server/allanime";

function makeCatalogRow(id: string, index: number) {
  return {
    _id: id,
    name: `Romaji Title ${index}`,
    englishName: `English Title ${index}`,
    malId: 1000 + index,
    aniListId: 2000 + index,
    episodeCount: 12,
    thumbnail: `https://img.test/${id}.jpg`,
    score: 8.4,
    type: "TV",
    rating: "PG-13",
    status: "Releasing",
    genres: index % 2 === 0 ? ["Action", "Fantasy"] : ["Drama", "Sci-Fi"],
    nextAiringEpisode: { episode: 5, airingAt: 1_800_000_000 + index * 60 },
  };
}

function makeAniListRow(aniListId: number, index: number) {
  return {
    id: aniListId,
    idMal: 5000 + index,
    format: "TV",
    status: "RELEASING",
    episodes: 24,
    averageScore: 86,
    genres: ["Adventure", "Fantasy"],
    title: {
      english: `AniList English ${index}`,
      romaji: `AniList Romaji ${index}`,
      native: `ネイティブ ${index}`,
    },
    coverImage: {
      extraLarge: `https://al.test/${aniListId}.jpg`,
      large: `https://al.test/${aniListId}-lg.jpg`,
    },
    nextAiringEpisode: { episode: 3, airingAt: 1_800_100_000 + index * 60 },
  };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ data }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function installFetchMock(
  t: test.TestContext,
  handler: (url: string, body: { query: string; variables?: Record<string, any> }) => Promise<Response> | Response
) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const rawBody = typeof init?.body === "string" ? init.body : "{}";
    const parsed = JSON.parse(rawBody) as { query: string; variables?: Record<string, any> };
    return handler(url, parsed);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    clearShowSummaryCache();
  });
}

test("benchmark: 40 and 100 catalog IDs cut GraphQL POSTs from O(N) to <=2 / <=4 and deliver first 24 cards on batch 1", async (t) => {
  const WAVE_DELAY_MS = 8;

  for (const count of [40, 100] as const) {
    const ids = Array.from({ length: count }, (_, i) => `bench-${count}-${i + 1}`);
    const rowById = new Map(ids.map((id, i) => [id, makeCatalogRow(id, i + 1)]));

    // ── Legacy baseline: mapInBatches(..., getShow) ──
    clearShowSummaryCache();
    let legacyPosts = 0;
    let legacyInFlight = 0;
    let legacyWaves = 0;

    installFetchMock(t, async (_url, body) => {
      legacyPosts += 1;
      if (legacyInFlight === 0) legacyWaves += 1;
      legacyInFlight += 1;
      await new Promise((r) => setTimeout(r, WAVE_DELAY_MS));
      legacyInFlight -= 1;

      if (body.query.includes("show(_id:")) {
        const id = String(body.variables?.id ?? "");
        return jsonResponse({ show: rowById.get(id) ?? null });
      }
      return jsonResponse({ showsWithIds: [] });
    });

    const legacyStart = performance.now();
    const legacyResults = await mapInBatches(
      ids,
      async (id) => [id, await getShow(id)] as const,
      () => false
    );
    // Legacy MyListPage blocked setShows until every wave finished
    const legacyTimeTo24Ms = performance.now() - legacyStart;

    assert.equal(legacyResults.length, count);
    assert.equal(legacyPosts, count);
    assert.equal(legacyWaves, Math.ceil(count / 4));

    // ── Batched implementation: getShowSummaries(..., { onBatch }) ──
    clearShowSummaryCache();
    let batchedPosts = 0;
    let batchedInFlight = 0;
    let batchedWaves = 0;
    let timeTo24Ms = -1;
    let batchesCompletedAt24 = -1;
    const seenIds = new Set<string>();
    const batchSizes: number[] = [];

    installFetchMock(t, async (_url, body) => {
      batchedPosts += 1;
      if (batchedInFlight === 0) batchedWaves += 1;
      batchedInFlight += 1;
      await new Promise((r) => setTimeout(r, WAVE_DELAY_MS));
      batchedInFlight -= 1;

      if (body.query.includes("showsWithIds")) {
        const reqIds = (body.variables?.ids ?? []) as string[];
        return jsonResponse({
          showsWithIds: reqIds.map((id) => rowById.get(id)).filter(Boolean),
        });
      }
      throw new Error(`Unexpected query in batched run: ${body.query}`);
    });

    const batchedStart = performance.now();
    const summaries = await getShowSummaries(ids, {
      onBatch: (batch) => {
        batchSizes.push(batch.size);
        batch.forEach((_v, k) => seenIds.add(k));
        if (timeTo24Ms < 0 && seenIds.size >= 24) {
          timeTo24Ms = performance.now() - batchedStart;
          batchesCompletedAt24 = batchSizes.length;
        }
      },
    });
    const batchedTotalMs = performance.now() - batchedStart;

    const maxExpectedPosts = count === 40 ? 2 : 4;
    assert.equal(summaries.size, count);
    assert.ok(
      batchedPosts <= maxExpectedPosts,
      `Expected <= ${maxExpectedPosts} fetch calls for ${count} IDs, got ${batchedPosts}`
    );
    assert.equal(batchedWaves, maxExpectedPosts);
    assert.equal(batchesCompletedAt24, 1, "First 24 cards must resolve on the very first batch");
    assert.ok(
      timeTo24Ms < batchedTotalMs,
      `Expected first 24 cards (${timeTo24Ms.toFixed(1)}ms) before all batches complete (${batchedTotalMs.toFixed(1)}ms)`
    );
    assert.ok(
      timeTo24Ms < legacyTimeTo24Ms,
      `Expected batched time-to-24 (${timeTo24Ms.toFixed(1)}ms) < legacy (${legacyTimeTo24Ms.toFixed(1)}ms)`
    );
  }
});

test("mixed catalog and al-* IDs hydrate via showsWithIds and AniList batch query without getShowFromAniListKey chains", async (t) => {
  clearShowSummaryCache();
  const catalogIds = ["cat-1", "cat-2", "cat-3", "cat-4"];
  const aniListNums = [101, 102, 103, 104, 105];
  const aniListIds = aniListNums.map((n) => `al-${n}`);
  const mixedIds = [catalogIds[0], aniListIds[0], catalogIds[1], aniListIds[1], ...catalogIds.slice(2), ...aniListIds.slice(2)];

  const allAnimeQueries: string[] = [];
  const aniListQueries: string[] = [];

  installFetchMock(t, (url, body) => {
    if (url.includes("api.allanime.day")) {
      allAnimeQueries.push(body.query);
      if (body.query.includes("showsWithIds")) {
        const reqIds = (body.variables?.ids ?? []) as string[];
        return jsonResponse({
          showsWithIds: reqIds.map((id, i) => makeCatalogRow(id, i + 1)),
        });
      }
      throw new Error(`Unexpected AllAnime query: ${body.query}`);
    }
    if (url.includes("graphql.anilist.co")) {
      aniListQueries.push(body.query);
      if (body.query.includes("id_in: $ids")) {
        const reqIds = (body.variables?.ids ?? []) as number[];
        return jsonResponse({
          Page: {
            media: reqIds.map((id, i) => makeAniListRow(id, i + 1)),
          },
        });
      }
      throw new Error(`Unexpected AniList query (should not run per-show dossier): ${body.query}`);
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  const result = await getShowSummaries(mixedIds);
  assert.equal(result.size, mixedIds.length);
  assert.equal(allAnimeQueries.length, 1, "Expected 1 showsWithIds request for catalog IDs");
  assert.equal(aniListQueries.length, 1, "Expected 1 AniList batch request for al-* IDs");
  assert.ok(allAnimeQueries[0].includes("englishName"), "BATCH_QUERY must request englishName");
  assert.ok(allAnimeQueries[0].includes("genres"), "BATCH_QUERY must request genres");

  const catSummary = result.get("cat-1")!;
  assert.equal(catSummary.englishName, "English Title 1");
  assert.deepEqual(catSummary.genres, ["Drama", "Sci-Fi"]);
  assert.equal(catSummary.canonicalCatalogId, "cat-1");

  const alSummary = result.get("al-101")!;
  assert.equal(alSummary._id, "al-101");
  assert.equal(alSummary.aniListId, 101);
  assert.equal(alSummary.name, "AniList English 1");
  assert.equal(alSummary.englishName, "AniList Romaji 1");
  assert.deepEqual(alSummary.genres, ["Adventure", "Fantasy"]);
});

test("falls back to getShow for omitted IDs, preserves retry behavior for failed IDs, and caches lightweight summaries", async (t) => {
  clearShowSummaryCache();
  let fetchCount = 0;
  let detailCalls = 0;

  installFetchMock(t, (_url, body) => {
    fetchCount += 1;
    if (body.query.includes("showsWithIds")) {
      // Return only "ok-1"; omit "omitted-1" and "broken-1"
      return jsonResponse({
        showsWithIds: [makeCatalogRow("ok-1", 1)],
      });
    }
    if (body.query.includes("show(_id:")) {
      detailCalls += 1;
      const id = String(body.variables?.id ?? "");
      if (id === "omitted-1") {
        return jsonResponse({
          show: {
            ...makeCatalogRow("omitted-1", 2),
            description: "Full detail description that must not leak into summary cache",
            characters: [{ name: { full: "Hero" }, role: "MAIN", voiceActors: [] }],
            musics: [{ type: "Opening", title: "OP 1" }],
            availableEpisodesDetail: { sub: ["1", "2"], dub: [], raw: [] },
          },
        });
      }
      return jsonResponse({ show: null });
    }
    return jsonResponse({ Media: null });
  });

  const batches: Map<string, LibraryShowSummary>[] = [];
  const first = await getShowSummaries(["ok-1", "omitted-1", "broken-1"], {
    onBatch: (b) => batches.push(b),
  });

  assert.equal(first.has("ok-1"), true);
  assert.equal(first.has("omitted-1"), true);
  assert.equal(first.has("broken-1"), false, "Unavailable ID must be omitted so MyListPage renders Retry card");
  assert.ok(detailCalls >= 2, "Omitted and broken IDs should fall back to getShow");
  assert.ok(batches.length >= 2, "Should emit batch results progressively");

  // Verify lightweight summary shape (no full ShowDetail payload leaked into summary cache)
  const cachedOmitted = first.get("omitted-1") as unknown as Record<string, unknown>;
  assert.equal("characters" in cachedOmitted, false);
  assert.equal("themes" in cachedOmitted, false);
  assert.equal("episodes" in cachedOmitted, false);
  assert.equal("description" in cachedOmitted, false);

  // Second call for warm IDs should hit summaryCache with zero network requests
  const fetchBeforeWarm = fetchCount;
  const warmBatches: Map<string, LibraryShowSummary>[] = [];
  const second = await getShowSummaries(["ok-1", "omitted-1"], {
    onBatch: (b) => warmBatches.push(b),
  });
  assert.equal(fetchCount, fetchBeforeWarm, "Warm cache hits must not trigger network requests");
  assert.equal(second.size, 2);
  assert.equal(warmBatches.length, 1);
  assert.equal(warmBatches[0].size, 2);
});

test("regression: all four library callers use getShowSummaries instead of per-ID mapInBatches/getShow loops", () => {
  const callers = [
    "src/pages/MyListPage.tsx",
    "src/pages/StatsPage.tsx",
    "src/pages/SchedulePage.tsx",
    "src/components/NotificationBootstrap.tsx",
  ];

  for (const relPath of callers) {
    const content = readFileSync(resolve(process.cwd(), relPath), "utf8");
    assert.ok(
      content.includes("getShowSummaries"),
      `${relPath} must call getShowSummaries`
    );
    assert.equal(
      content.includes("mapInBatches"),
      false,
      `${relPath} must not revert to mapInBatches`
    );
    assert.equal(
      /\bgetShow\s*\(/.test(content),
      false,
      `${relPath} must not call per-ID getShow(...)`
    );
  }
});

test("downstream compatibility: Stats genres, Schedule matching, and NotificationBootstrap followed refs match identically", async (t) => {
  clearShowSummaryCache();
  installFetchMock(t, (url, body) => {
    if (url.includes("api.allanime.day") && body.query.includes("showsWithIds")) {
      return jsonResponse({
        showsWithIds: [
          {
            ...makeCatalogRow("cat-a", 1),
            name: "Sousou no Frieren",
            englishName: "Frieren: Beyond Journey's End",
            genres: ["Adventure", "Drama", "Fantasy", "Slice of Life"],
            aniListId: 154587,
            malId: 52991,
          },
        ],
      });
    }
    if (url.includes("graphql.anilist.co") && body.query.includes("id_in: $ids")) {
      return jsonResponse({
        Page: {
          media: [
            {
              ...makeAniListRow(99901, 2),
              title: { english: "Dandadan", romaji: "Dandadan", native: "ダンダダン" },
              genres: ["Action", "Comedy", "Fantasy"],
            },
          ],
        },
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  const summaries = await getShowSummaries(["cat-a", "al-99901"]);
  const frieren = summaries.get("cat-a")!;
  const dandadan = summaries.get("al-99901")!;

  // StatsPage genre aggregation (top 3 genres per show)
  const genreCount = new Map<string, number>();
  for (const s of [frieren, dandadan]) {
    s.genres.slice(0, 3).forEach((g) => genreCount.set(g, (genreCount.get(g) ?? 0) + 1));
  }
  assert.equal(genreCount.get("Fantasy"), 2);
  assert.equal(genreCount.get("Adventure"), 1);
  assert.equal(genreCount.get("Action"), 1);

  // SchedulePage following slot matching
  const tracked = [frieren, dandadan].map((s) => ({
    catalogId: s._id,
    aniListId: s.aniListId,
    malId: s.malId,
    title: s.englishName || s.name,
  }));
  assert.equal(
    tracked.some((h) =>
      sameAnime(h, {
        catalogId: null,
        aniListId: 154587,
        malId: 52991,
        title: "Frieren: Beyond Journey's End",
      })
    ),
    true
  );
  assert.equal(
    tracked.some((h) =>
      sameAnime(h, {
        catalogId: null,
        aniListId: 99901,
        malId: 5002,
        title: "Dandadan",
      })
    ),
    true
  );

  // NotificationBootstrap followed entry shape
  assert.equal(
    frieren.canonicalCatalogId ?? (frieren._id.startsWith("al-") ? null : frieren._id),
    "cat-a"
  );
  assert.equal(
    dandadan.canonicalCatalogId ?? (dandadan._id.startsWith("al-") ? null : dandadan._id),
    null
  );
  assert.equal(frieren.englishName || frieren.name, "Frieren: Beyond Journey's End");
  assert.equal(dandadan.englishName || dandadan.name, "Dandadan");
});
