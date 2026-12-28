import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyHlsNetworkError,
  decideDirectFatalAction,
  extractRetryAfterHeader,
  isDeterministicClientError,
  parseRetryAfterMs,
  shouldScheduleDirectCooldownRetry,
} from "../../src/lib/hlsRecovery";
import { getKnownAniListId, saveIdMapping } from "../../src/lib/catalogIds";
import { getShow } from "../../src/server/allanime";

test("parseRetryAfterMs parses delta-seconds, HTTP-date, and clamps to safe bounds", () => {
  assert.equal(parseRetryAfterMs("3"), 3_000);
  assert.equal(parseRetryAfterMs("0"), 500);
  assert.equal(parseRetryAfterMs("120"), 15_000);
  assert.equal(parseRetryAfterMs(null, 0, 2_000), 2_000);

  const now = Date.parse("2026-12-20T12:00:00Z");
  const dateHeader = "Sun, 20 Dec 2026 12:00:05 GMT";
  assert.equal(parseRetryAfterMs(dateHeader, now), 5_000);
});

test("extractRetryAfterHeader reads Retry-After from XHR and Fetch Response shapes", () => {
  const xhrLike = {
    getResponseHeader: (name: string) => (name.toLowerCase() === "retry-after" ? "4" : null),
  };
  assert.equal(extractRetryAfterHeader(xhrLike), "4");

  const fetchLike = new Response(null, { status: 429, headers: { "Retry-After": "6" } });
  assert.equal(extractRetryAfterHeader(fetchLike), "6");
  assert.equal(extractRetryAfterHeader(null), null);
});

test("isDeterministicClientError flags 401/403/404/410/415 and excludes 408 and 429", () => {
  assert.equal(isDeterministicClientError(401), true);
  assert.equal(isDeterministicClientError(403), true);
  assert.equal(isDeterministicClientError(404), true);
  assert.equal(isDeterministicClientError(410), true);
  assert.equal(isDeterministicClientError(415), true);
  assert.equal(isDeterministicClientError(408), false);
  assert.equal(isDeterministicClientError(429), false);
  assert.equal(isDeterministicClientError(502), false);
});

test("classifyHlsNetworkError backs off on 429 using Retry-After and flags rate-limited escalation", () => {
  const first = classifyHlsNetworkError({
    fatal: true,
    statusCode: 429,
    retryAfterMs: 4_000,
    throughRelay: true,
    relayRetries: 0,
    consecutiveNonFatal: 0,
  });
  assert.deepEqual(first, {
    action: "retry-with-backoff",
    delayMs: 4_000,
    nextRelayRetries: 1,
  });

  const exhausted = classifyHlsNetworkError({
    fatal: true,
    statusCode: 429,
    retryAfterMs: 4_000,
    throughRelay: true,
    relayRetries: 2,
    consecutiveNonFatal: 0,
  });
  assert.deepEqual(exhausted, {
    action: "escalate-fatal",
    info: { statusCode: 429, isRateLimited: true },
  });
});

test("classifyHlsNetworkError fails fast on deterministic 4xx through relay without blind retries", () => {
  for (const code of [403, 404, 415]) {
    const decision = classifyHlsNetworkError({
      fatal: true,
      statusCode: code,
      retryAfterMs: null,
      throughRelay: true,
      relayRetries: 0,
      consecutiveNonFatal: 0,
    });
    assert.deepEqual(decision, {
      action: "escalate-fatal",
      info: { statusCode: code, isRateLimited: false },
    });
  }

  // Before switching to relay, a direct 403 still tries the relay first.
  const direct = classifyHlsNetworkError({
    fatal: true,
    statusCode: 403,
    retryAfterMs: null,
    throughRelay: false,
    relayRetries: 0,
    consecutiveNonFatal: 0,
  });
  assert.deepEqual(direct, { action: "switch-relay" });
});

test("classifyHlsNetworkError escalates repeated non-fatal segment errors before the 11s stall timer", () => {
  const first404 = classifyHlsNetworkError({
    fatal: false,
    details: "fragLoadError",
    statusCode: 404,
    throughRelay: true,
    relayRetries: 0,
    consecutiveNonFatal: 0,
  });
  assert.deepEqual(first404, { action: "track-non-fatal", nextConsecutiveNonFatal: 1 });

  const second404 = classifyHlsNetworkError({
    fatal: false,
    details: "fragLoadError",
    statusCode: 404,
    throughRelay: true,
    relayRetries: 0,
    consecutiveNonFatal: 1,
  });
  assert.deepEqual(second404, {
    action: "escalate-fatal",
    info: { statusCode: 404, isRateLimited: false },
  });

  // General non-fatal segment timeouts escalate on the 3rd consecutive failure.
  const thirdTimeout = classifyHlsNetworkError({
    fatal: false,
    details: "fragLoadTimeOut",
    statusCode: undefined,
    throughRelay: true,
    relayRetries: 0,
    consecutiveNonFatal: 2,
  });
  assert.deepEqual(thirdTimeout, {
    action: "escalate-fatal",
    info: { statusCode: undefined, isRateLimited: false },
  });
});

test("classifyHlsNetworkError switches to relay after 3 consecutive non-fatal segment errors on direct streams", () => {
  for (const details of ["fragLoadError", "keyLoadError", "levelLoadError"] as const) {
    const first = classifyHlsNetworkError({
      fatal: false,
      details,
      statusCode: 503,
      throughRelay: false,
      relayRetries: 0,
      consecutiveNonFatal: 0,
    });
    assert.deepEqual(first, { action: "track-non-fatal", nextConsecutiveNonFatal: 1 });

    const second = classifyHlsNetworkError({
      fatal: false,
      details,
      statusCode: 503,
      throughRelay: false,
      relayRetries: 0,
      consecutiveNonFatal: 1,
    });
    assert.deepEqual(second, { action: "track-non-fatal", nextConsecutiveNonFatal: 2 });

    const thirdDirect = classifyHlsNetworkError({
      fatal: false,
      details,
      statusCode: 503,
      throughRelay: false,
      relayRetries: 0,
      consecutiveNonFatal: 2,
    });
    assert.deepEqual(thirdDirect, { action: "switch-relay" });

    const thirdRelayed = classifyHlsNetworkError({
      fatal: false,
      details,
      statusCode: 503,
      throughRelay: true,
      relayRetries: 0,
      consecutiveNonFatal: 2,
    });
    assert.deepEqual(thirdRelayed, {
      action: "escalate-fatal",
      info: { statusCode: 503, isRateLimited: false },
    });
  }
});

test("loadShowDetail falls back to AniList when AllAnime catalog queries fail", async (t) => {
  saveIdMapping(21, "allanime-op-test-id");
  assert.equal(getKnownAniListId("allanime-op-test-id"), 21);

  const originalWindow = (globalThis as Record<string, unknown>).window;
  if (!originalWindow) {
    (globalThis as Record<string, unknown>).window = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    };
  }
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("api.allanime.day")) {
      return new Response("upstream down", { status: 503 });
    }
    if (url.includes("graphql.anilist.co")) {
      return Response.json({
        data: {
          Media: {
            id: 21,
            idMal: 21,
            title: { english: "One Piece", romaji: "ONE PIECE", native: "ワンピース" },
            coverImage: { extraLarge: "https://cdn.anilist.co/op.jpg", large: null },
            bannerImage: null,
            averageScore: 88,
            format: "TV",
            status: "RELEASING",
            episodes: 1100,
            duration: 24,
            season: "FALL",
            seasonYear: 1999,
            description: "Pirates seeking the One Piece.",
            genres: ["Action", "Adventure"],
            studios: { nodes: [{ name: "Toei Animation" }] },
            nextAiringEpisode: null,
            trailer: null,
            relations: { edges: [] },
            characters: { edges: [] },
            recommendations: { nodes: [] },
          },
        },
      });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (!originalWindow) {
      delete (globalThis as Record<string, unknown>).window;
    }
  });

  const detail = await getShow("allanime-op-test-id");
  assert.equal(detail._id, "allanime-op-test-id");
  assert.equal(detail.canonicalCatalogId, "allanime-op-test-id");
  assert.equal(detail.aniListId, 21);
  assert.equal(detail.name, "One Piece");
  assert.ok(detail.episodes.sub.length > 0);
});

test("shouldScheduleDirectCooldownRetry retries when unverified embeds are blocked and skips when embed is actively allowed", () => {
  const base = {
    cooldownKey: "[1,2,1,\"sub\"]",
    episodeDirectKey: "[1,2,1,\"sub\"]",
    cooldownUntil: Date.now() + 5_000,
    cooldownAttempts: 1,
    maxAttempts: 2,
    remainingCandidateCount: 2,
    embedUrl: "https://megaplay.buzz/stream/1/1/sub",
  };

  // Default viewer: embedUrl exists, but strictBlockedEmbed is true (unverified iframe blocked) -> MUST auto-retry!
  assert.equal(
    shouldScheduleDirectCooldownRetry({ ...base, strictBlockedEmbed: true }),
    true
  );

  // User explicitly unlocked fallback embed (strictBlockedEmbed is false) -> do not interrupt active iframe.
  assert.equal(
    shouldScheduleDirectCooldownRetry({ ...base, strictBlockedEmbed: false }),
    false
  );

  // No embed URL available -> auto-retry even when strictBlockedEmbed is false.
  assert.equal(
    shouldScheduleDirectCooldownRetry({ ...base, strictBlockedEmbed: false, embedUrl: null }),
    true
  );

  // Bounded attempts exhausted -> stop auto-retrying.
  assert.equal(
    shouldScheduleDirectCooldownRetry({ ...base, strictBlockedEmbed: true, cooldownAttempts: 2 }),
    false
  );
});

test("decideDirectFatalAction enters cooldown on HTTP 429 before promoting hot backups or blacklisting sources", () => {
  // 429 with hot backup present must still enter cooldown (never blacklist healthy source or loop immediately).
  assert.equal(
    decideDirectFatalAction({
      info: { statusCode: 429, isRateLimited: true },
      hasHotBackup: true,
      failedId: "megaplay-mal",
    }),
    "cooldown"
  );
  assert.equal(
    decideDirectFatalAction({
      info: { statusCode: 429 },
      hasHotBackup: false,
      failedId: "megaplay-mal",
    }),
    "cooldown"
  );

  // Non-rate-limited fatal with hot backup promotes hot backup immediately.
  assert.equal(
    decideDirectFatalAction({
      info: { statusCode: 404, isRateLimited: false },
      hasHotBackup: true,
      failedId: "megaplay-mal",
    }),
    "promote-hot-backup"
  );

  // Non-rate-limited fatal without hot backup blacklists the failed source.
  assert.equal(
    decideDirectFatalAction({
      info: { statusCode: 403, isRateLimited: false },
      hasHotBackup: false,
      failedId: "megaplay-mal",
    }),
    "mark-source-failed"
  );

  // Unknown source without hot backup enters cooldown.
  assert.equal(
    decideDirectFatalAction({
      info: { statusCode: 502, isRateLimited: false },
      hasHotBackup: false,
      failedId: null,
    }),
    "cooldown"
  );
});
