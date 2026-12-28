import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  maybeAutoScrobbleEpisode,
  shouldAutoScrobble,
  syncTrackerTwoWay,
  useTrackerSyncStore,
} from "../../src/lib/trackerSync";
import useUserList from "../../src/lib/userlist";
import { exchangeOAuthToken, resolveOAuthConfig } from "../../src/server/oauthConfig";
import { onRequest as cfAniList } from "../../functions/api/oauth-anilist";
import { onRequest as cfMal } from "../../functions/api/oauth-mal";

describe("trackerSync — >=80% auto-scrobble, two-way sync, and OAuth endpoints", () => {
  beforeEach(() => {
    useUserList.setState({ entries: {}, watched: {}, events: [] });
    useTrackerSyncStore.setState({
      accounts: {},
      autoScrobbleEnabled: true,
      scrobbleThreshold: 0.8,
      syncing: false,
      lastSyncedAt: null,
      lastSummary: null,
      lastError: null,
      scrobbledKeys: [],
    });
  });

  it("enforces >=80% threshold and prevents duplicate scrobbles for the same episode", () => {
    const below = shouldAutoScrobble({
      animeKey: "al-16498",
      ep: 4,
      currentTime: 1100,
      duration: 1440,
      enabled: true,
      scrobbledKeys: [],
    });
    assert.equal(below.shouldScrobble, false);

    const at80 = shouldAutoScrobble({
      animeKey: "al-16498",
      ep: 4,
      currentTime: 1152,
      duration: 1440,
      enabled: true,
      scrobbledKeys: [],
    });
    assert.equal(at80.shouldScrobble, true);

    const duplicate = shouldAutoScrobble({
      animeKey: "al-16498",
      ep: 4,
      currentTime: 1300,
      duration: 1440,
      enabled: true,
      scrobbledKeys: [at80.key],
    });
    assert.equal(duplicate.shouldScrobble, false);

    const disabled = shouldAutoScrobble({
      animeKey: "al-16498",
      ep: 5,
      currentTime: 1300,
      duration: 1440,
      enabled: false,
      scrobbledKeys: [],
    });
    assert.equal(disabled.shouldScrobble, false);
  });

  it("scrobbles once per watch, updates local userlist, and pushes to connected AniList", async () => {
    let apiCalls = 0;
    const mockFetch = (async () => {
      apiCalls += 1;
      return new Response(
        JSON.stringify({
          data: {
            SaveMediaListEntry: {
              mediaId: 16498,
              status: "CURRENT",
              progress: 3,
              repeat: 0,
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;

    useTrackerSyncStore.getState().setAccount({
      provider: "anilist",
      accessToken: "token-al",
      refreshToken: null,
      expiresAt: Date.now() + 3600_000,
      username: "tester",
      avatar: null,
      connectedAt: Date.now(),
    });

    const first = await maybeAutoScrobbleEpisode({
      animeKey: "al-16498",
      ep: 3,
      lang: "sub",
      currentTime: 1200,
      duration: 1440,
      aniListId: 16498,
      totalEpisodes: 25,
      fetchImpl: mockFetch,
    });
    assert.equal(first.scrobbled, true);
    assert.deepEqual(first.remoteSynced, ["anilist"]);
    assert.equal(apiCalls, 1);
    assert.equal(useUserList.getState().entries["al-16498"]?.status, "watching");
    assert.ok(useUserList.getState().watched["al-16498:sub"]?.includes(3));

    // Second tick at 95% must NOT spam the API
    const second = await maybeAutoScrobbleEpisode({
      animeKey: "al-16498",
      ep: 3,
      lang: "sub",
      currentTime: 1380,
      duration: 1440,
      aniListId: 16498,
      totalEpisodes: 25,
      fetchImpl: mockFetch,
    });
    assert.equal(second.scrobbled, false);
    assert.equal(apiCalls, 1);
  });

  it("syncs two-way with AniList (pulls remote and pushes newer local progress)", async () => {
    useUserList.setState({
      entries: {
        "al-999": {
          status: "watching",
          rating: 9,
          addedAt: 1000,
          progress: 8,
          rewatches: 1,
          aniListId: 999,
        },
      },
      watched: { "al-999:sub": [1, 2, 3, 4, 5, 6, 7, 8] },
      events: [],
    });

    useTrackerSyncStore.getState().setAccount({
      provider: "anilist",
      accessToken: "token-al",
      refreshToken: null,
      expiresAt: Date.now() + 3600_000,
      username: "tester",
      avatar: null,
      connectedAt: Date.now(),
    });

    let pushedCount = 0;
    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const bodyStr = String(init?.body ?? "");
      if (bodyStr.includes("MediaListCollection")) {
        return new Response(
          JSON.stringify({
            data: {
              MediaListCollection: {
                lists: [
                  {
                    name: "Watching",
                    entries: [
                      {
                        status: "CURRENT",
                        progress: 4,
                        score: 8,
                        repeat: 0,
                        updatedAt: 1700000000,
                        media: { id: 999, idMal: 999, episodes: 12, title: { english: "Local Ahead" } },
                      },
                      {
                        status: "COMPLETED",
                        progress: 12,
                        score: 10,
                        repeat: 2,
                        updatedAt: 1700000000,
                        media: { id: 1001, idMal: 1001, episodes: 12, title: { english: "Remote Only" } },
                      },
                    ],
                  },
                ],
              },
            },
          }),
          { status: 200 }
        );
      }
      pushedCount += 1;
      return new Response(
        JSON.stringify({
          data: {
            SaveMediaListEntry: { mediaId: 999, status: "CURRENT", progress: 8, repeat: 1 },
          },
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    const summary = await syncTrackerTwoWay("anilist", mockFetch);
    assert.equal(summary.pulled, 2);
    assert.equal(summary.added, 1);
    assert.equal(summary.pushed, 1);
    assert.equal(pushedCount, 1);
    assert.equal(useUserList.getState().entries["al-1001"]?.status, "completed");
    assert.equal(useUserList.getState().entries["al-1001"]?.rewatches, 2);
  });

  it("handles missing OAuth env vars gracefully (503) and exchanges tokens when configured", async () => {
    const unconfigured = resolveOAuthConfig("anilist", {});
    assert.equal(unconfigured.configured, false);
    assert.deepEqual(unconfigured.missingVars, ["ANILIST_CLIENT_ID", "ANILIST_CLIENT_SECRET"]);

    const missingRes = await exchangeOAuthToken("anilist", {}, { code: "abc", redirectUri: "https://zenkai.devs.surf/" });
    assert.equal(missingRes.status, 503);
    assert.equal(missingRes.body.configured, false);

    // Cloudflare Pages GET ?action=status returns 200 with configured: false
    const cfStatusRes = await cfAniList({
      request: new Request("https://zenkai.devs.surf/api/oauth-anilist?action=status"),
      env: {},
    });
    assert.equal(cfStatusRes.status, 200);
    const cfStatusJson = (await cfStatusRes.json()) as { configured: boolean; missing: string[] };
    assert.equal(cfStatusJson.configured, false);
    assert.equal(cfStatusJson.missing.length, 2);

    // Cloudflare Pages MAL POST without env vars returns 503
    const cfMalRes = await cfMal({
      request: new Request("https://zenkai.devs.surf/api/oauth-mal", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "123", redirectUri: "https://zenkai.devs.surf/", codeVerifier: "ver" }),
      }),
      env: {},
    });
    assert.equal(cfMalRes.status, 503);

    // Configured token exchange succeeds cleanly
    const okExchange = await exchangeOAuthToken(
      "mal",
      { MAL_CLIENT_ID: "cid", MAL_CLIENT_SECRET: "csec" },
      { code: "auth-code", redirectUri: "https://zenkai.devs.surf/", codeVerifier: "pkce-verifier" },
      (async () =>
        new Response(
          JSON.stringify({
            access_token: "mal-access-123",
            refresh_token: "mal-refresh-456",
            expires_in: 3600,
            token_type: "Bearer",
          }),
          { status: 200 }
        )) as typeof fetch
    );
    assert.equal(okExchange.status, 200);
    assert.equal(okExchange.body.ok, true);
    assert.equal(okExchange.body.accessToken, "mal-access-123");
  });
});
