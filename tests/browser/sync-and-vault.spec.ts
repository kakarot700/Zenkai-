import { expect, stored, test } from "./app";

const ONBOARDING_DONE = {
  version: 1,
  state: {
    completedTours: ["home", "schedule", "anime", "watch"],
    dismissedTips: [],
    seenWelcome: true,
  },
};

const SAMPLE_MAL_XML = `<?xml version="1.0" encoding="UTF-8"?>
<myanimelist>
  <anime>
    <series_animedb_id>5114</series_animedb_id>
    <series_title>Fullmetal Alchemist: Brotherhood</series_title>
    <series_episodes>64</series_episodes>
    <my_watched_episodes>64</my_watched_episodes>
    <my_score>10</my_score>
    <my_status>Completed</my_status>
    <my_times_watched>2</my_times_watched>
  </anime>
  <anime>
    <series_animedb_id>21</series_animedb_id>
    <series_title>One Piece</series_title>
    <series_episodes>1000</series_episodes>
    <my_watched_episodes>12</my_watched_episodes>
    <my_score>9</my_score>
    <my_status>Watching</my_status>
    <my_times_watched>0</my_times_watched>
  </anime>
</myanimelist>`;

test.describe("Offline Vault (/downloads) & Sync/Import UI", () => {
  test("Offline Vault groups downloaded episodes by series, toggles Auto-Delete, and launches 1-tap offline playback", async ({
    app,
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 820 });
    await app("/downloads", {
      storage: {
        "zenkai-onboarding-v1": ONBOARDING_DONE,
        "zenkai-offline-vault-v1": {
          version: 0,
          state: {
            autoDeleteAfterWatching: false,
            entries: {
              "can-1:1:sub": {
                id: "can-1:1:sub",
                showId: "can-1",
                title: "Frieren: Beyond Journey's End",
                poster: null,
                ep: 1,
                lang: "sub",
                malId: 52991,
                aniListId: 154587,
                fileName: "frieren-ep1.mp4",
                bytes: 145_000_000,
                container: "mp4",
                height: 1080,
                storageTier: "android-mediastore",
                nativeUri: "https://media.test/offline-ep1.mp4",
                subtitles: [
                  {
                    label: "English",
                    lang: "en",
                    vtt: "WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nOffline subtitle line",
                  },
                ],
                skipMarkers: [
                  {
                    type: "op",
                    start: 90,
                    end: 180,
                    label: "Skip Opening",
                    source: "aniskip",
                  },
                ],
                downloadedAt: 1700000000000,
                watchedPercent: 45,
                completed: false,
              },
              "can-1:2:sub": {
                id: "can-1:2:sub",
                showId: "can-1",
                title: "Frieren: Beyond Journey's End",
                poster: null,
                ep: 2,
                lang: "sub",
                malId: 52991,
                aniListId: 154587,
                fileName: "frieren-ep2.mp4",
                bytes: 155_000_000,
                container: "mp4",
                height: 1080,
                storageTier: "android-mediastore",
                nativeUri: "https://media.test/offline-ep2.mp4",
                subtitles: [],
                skipMarkers: [],
                downloadedAt: 1700000100000,
                watchedPercent: 0,
                completed: false,
              },
            },
          },
        },
      },
    });

    await expect(page.getByRole("heading", { name: "Downloads", exact: true })).toBeVisible();
    await expect(page.getByTestId("vault-series-can-1")).toBeVisible();
    await expect(page.getByTestId("vault-episode-can-1:1:sub")).toContainText("1 VTT");
    await expect(page.getByTestId("vault-episode-can-1:1:sub")).toContainText("AniSkip");

    // Toggle Auto-Delete After Watching
    const toggle = page.getByTestId("auto-delete-toggle");
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    const vaultState = (await stored(page, "zenkai-offline-vault-v1")).state;
    expect(vaultState.autoDeleteAfterWatching).toBe(true);

    // 1-Tap Play Offline opens the in-app NativePlayer modal
    await page.getByTestId("play-offline-can-1:1:sub").click();
    await expect(page.getByTestId("offline-player-modal")).toBeVisible();
    await expect(page.getByTestId("offline-player-modal")).toContainText("Playing Offline");
    await page.getByTestId("close-offline-player-btn").click();
    await expect(page.getByTestId("offline-player-modal")).toHaveCount(0);

    // Delete single episode
    await page.getByTestId("delete-episode-can-1:2:sub").click();
    await expect(page.getByTestId("vault-episode-can-1:2:sub")).toHaveCount(0);
  });

  test("Sync & Import UI on Settings supports MAL XML 1-click import, AniList public username import, and auto-scrobble toggle", async ({
    app,
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await app("/settings", {
      storage: {
        "zenkai-onboarding-v1": ONBOARDING_DONE,
      },
      response: (url) => {
        if (url.pathname.includes("/api/oauth-anilist") || url.pathname.includes("/api/oauth-mal")) {
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ ok: true, configured: false, clientId: null, missing: [] }),
          };
        }
        return undefined;
      },
      graphql: ({ query }) => {
        if (query.includes("MediaListCollection")) {
          return {
            MediaListCollection: {
              lists: [
                {
                  name: "Watching",
                  entries: [
                    {
                      status: "CURRENT",
                      progress: 7,
                      score: 9,
                      repeat: 1,
                      updatedAt: 1700000000,
                      media: {
                        id: 154587,
                        idMal: 52991,
                        episodes: 28,
                        title: { english: "Frieren: Beyond Journey's End" },
                        coverImage: { large: null },
                      },
                    },
                  ],
                },
              ],
            },
          };
        }
        return undefined;
      },
    });

    const panel = page.getByTestId("sync-import-panel");
    await panel.scrollIntoViewIfNeeded();
    await expect(panel).toBeVisible();

    // Auto-scrobble toggle
    const scrobbleToggle = page.getByTestId("auto-scrobble-toggle");
    await expect(scrobbleToggle).toHaveAttribute("aria-checked", "true");
    await scrobbleToggle.click();
    await expect(scrobbleToggle).toHaveAttribute("aria-checked", "false");
    await scrobbleToggle.click();
    await expect(scrobbleToggle).toHaveAttribute("aria-checked", "true");

    // Public AniList Username import
    await page.getByTestId("anilist-username-input").fill("zenkai_user");
    await page.getByTestId("anilist-preview-btn").click();
    await expect(page.getByTestId("import-preview")).toContainText("Ready to import 1 title");
    await page.getByTestId("confirm-import-btn").click();
    await expect(page.getByTestId("import-success")).toContainText("1 added");

    // MAL XML paste import
    await panel.getByText("MAL XML", { exact: true }).click();
    await page.getByTestId("mal-xml-textarea").fill(SAMPLE_MAL_XML);
    await page.getByTestId("mal-parse-btn").click();
    await expect(page.getByTestId("import-preview")).toContainText("Ready to import 2 titles");
    await page.getByTestId("confirm-import-btn").click();
    await expect(page.getByTestId("import-success")).toContainText("2 added");

    const userlist = (await stored(page, "otaku-userlist")).state;
    expect(userlist.entries["al-154587"]?.status).toBe("watching");
    expect(userlist.entries["mal-5114"]?.status).toBe("completed");
    expect(userlist.entries["mal-5114"]?.rewatches).toBe(2);
    expect(userlist.entries["mal-21"]?.progress).toBe(12);
  });

  test("My List exposes Sync & Import panel toggle and Anime Detail shows Batch Download button", async ({
    app,
    page,
  }) => {
    await app("/mylist", {
      storage: { "zenkai-onboarding-v1": ONBOARDING_DONE },
      response: (url) => {
        if (url.pathname.includes("/api/oauth-")) {
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ ok: true, configured: false, clientId: null, missing: [] }),
          };
        }
        return undefined;
      },
    });

    await page.getByTestId("mylist-sync-import-btn").click();
    await expect(page.getByTestId("sync-import-panel")).toBeVisible();

    await app("/anime/can-1", {
      storage: { "zenkai-onboarding-v1": ONBOARDING_DONE },
    });
    await expect(page.getByTestId("batch-download-control")).toBeVisible();
    await expect(page.getByTestId("download-next-5-btn")).toBeVisible();
  });
});
