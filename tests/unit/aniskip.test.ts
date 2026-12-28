import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  aniSkipCacheKey,
  aniSkipDurationBucket,
  buildAniSkipUrl,
  clearAniSkipCache,
  fetchAniSkipMarkers,
  getAniSkipCacheSize,
  parseAniSkipResponse,
} from "../../src/lib/aniskip";
import {
  mergeSkipMarkers,
  skipMarkersFromProviderSpans,
  type SkipMarker,
} from "../../src/lib/nativeSource";

describe("aniskip client and skip marker merging", () => {
  beforeEach(() => {
    clearAniSkipCache();
  });

  it("builds AniSkip v2 URL with all five skip types and rounded episodeLength", () => {
    const url = buildAniSkipUrl(5114, 12, 1438.6);
    assert.equal(
      url,
      "https://api.aniskip.com/v2/skip-times/5114/12?types=op&types=ed&types=recap&types=mixed-op&types=mixed-ed&episodeLength=1439"
    );
    assert.equal(aniSkipDurationBucket(1438.6), 1440);
    assert.equal(aniSkipDurationBucket(1442.1), 1440);
    assert.equal(aniSkipCacheKey(5114, 12, 1438.6), "5114:12:1440");
  });

  it("parses valid AniSkip v2 payloads, clamps end to duration, filters invalid entries, and sorts", () => {
    const markers = parseAniSkipResponse(
      {
        found: true,
        results: [
          { skipType: "ed", interval: { startTime: 1320, endTime: 1455 } },
          { skipType: "recap", interval: { startTime: 0, endTime: 48 } },
          { skipType: "mixed-op", interval: { startTime: 65, endTime: 155 } },
          { skipType: "unknown-type", interval: { startTime: 200, endTime: 250 } },
          { skipType: "op", interval: { startTime: 100, endTime: 90 } },
        ],
      },
      1440
    );

    assert.deepEqual(markers, [
      { type: "recap", start: 0, end: 48, label: "Recap", source: "aniskip" },
      { type: "mixed-op", start: 65, end: 155, label: "Mixed Opening", source: "aniskip" },
      { type: "ed", start: 1320, end: 1440, label: "Ending", source: "aniskip" },
    ]);
  });

  it("caches positive responses and negative 404 / found:false hits in BoundedTtlCache", async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async (input) => {
      calls += 1;
      const url = String(input);
      if (url.includes("/5114/1?")) {
        return new Response(
          JSON.stringify({
            found: true,
            results: [{ skipType: "op", interval: { startTime: 85, endTime: 175 } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.includes("/5114/2?")) {
        return new Response("Not found", { status: 404 });
      }
      return new Response(JSON.stringify({ found: false, results: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const first = await fetchAniSkipMarkers({ malId: 5114, ep: 1, duration: 1435, fetchImpl: mockFetch });
    const second = await fetchAniSkipMarkers({ malId: 5114, ep: 1, duration: 1442, fetchImpl: mockFetch });
    assert.equal(calls, 1);
    assert.deepEqual(first, second);
    assert.equal(first.length, 1);
    assert.equal(first[0].type, "op");

    const miss404A = await fetchAniSkipMarkers({ malId: 5114, ep: 2, duration: 1440, fetchImpl: mockFetch });
    const miss404B = await fetchAniSkipMarkers({ malId: 5114, ep: 2, duration: 1440, fetchImpl: mockFetch });
    assert.deepEqual(miss404A, []);
    assert.deepEqual(miss404B, []);
    assert.equal(calls, 2);

    const notFoundA = await fetchAniSkipMarkers({ malId: 5114, ep: 3, duration: 1440, fetchImpl: mockFetch });
    const notFoundB = await fetchAniSkipMarkers({ malId: 5114, ep: 3, duration: 1440, fetchImpl: mockFetch });
    assert.deepEqual(notFoundA, []);
    assert.deepEqual(notFoundB, []);
    assert.equal(calls, 3);
    assert.equal(getAniSkipCacheSize(), 3);
  });

  it("deduplicates concurrent in-flight requests for the same key", async () => {
    let calls = 0;
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });

    const mockFetch: typeof fetch = async () => {
      calls += 1;
      await gate;
      return new Response(
        JSON.stringify({
          found: true,
          results: [{ skipType: "recap", interval: { startTime: 5, endTime: 50 } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };

    const p1 = fetchAniSkipMarkers({ malId: 21, ep: 100, duration: 1435, fetchImpl: mockFetch });
    const p2 = fetchAniSkipMarkers({ malId: 21, ep: 100, duration: 1444, fetchImpl: mockFetch });
    releaseFetch();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(calls, 1);
    assert.deepEqual(r1, r2);
    assert.equal(r1[0].type, "recap");
  });

  it("treats 429 rate limits and network errors as silent no-ops without caching", async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("Too Many Requests", { status: 429 });
      }
      if (calls === 2) {
        throw new TypeError("Failed to fetch");
      }
      return new Response(
        JSON.stringify({
          found: true,
          results: [{ skipType: "ed", interval: { startTime: 1300, endTime: 1390 } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };

    const rateLimited = await fetchAniSkipMarkers({ malId: 99, ep: 4, duration: 1440, fetchImpl: mockFetch });
    assert.deepEqual(rateLimited, []);
    assert.equal(getAniSkipCacheSize(), 0);

    const networkErr = await fetchAniSkipMarkers({ malId: 99, ep: 4, duration: 1440, fetchImpl: mockFetch });
    assert.deepEqual(networkErr, []);
    assert.equal(getAniSkipCacheSize(), 0);

    const recovered = await fetchAniSkipMarkers({ malId: 99, ep: 4, duration: 1440, fetchImpl: mockFetch });
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].type, "ed");
    assert.equal(calls, 3);
  });

  it("merges provider spans and AniSkip markers deterministically without duplicates or overlaps", () => {
    const provider = skipMarkersFromProviderSpans(
      { start: 60, end: 150 },
      null
    );
    const aniskip: SkipMarker[] = [
      { type: "recap", start: 0, end: 52, label: "Recap", source: "aniskip" },
      // Duplicate OP from AniSkip must be ignored because provider intro exists
      { type: "op", start: 62, end: 152, label: "Opening", source: "aniskip" },
      // Overlapping mixed-op must also be ignored
      { type: "mixed-op", start: 140, end: 210, label: "Mixed Opening", source: "aniskip" },
      // Missing ED from AniSkip should be filled in
      { type: "ed", start: 1310, end: 1400, label: "Ending", source: "aniskip" },
      // Non-overlapping mixed-ed after ED
      { type: "mixed-ed", start: 1405, end: 1435, label: "Mixed Ending", source: "aniskip" },
    ];

    const merged = mergeSkipMarkers(provider, aniskip);
    assert.deepEqual(
      merged.map((m) => [m.type, m.source, m.start, m.end]),
      [
        ["recap", "aniskip", 0, 52],
        ["op", "provider", 60, 150],
        ["ed", "aniskip", 1310, 1400],
        ["mixed-ed", "aniskip", 1405, 1435],
      ]
    );
  });
});
