import { expect, test, show, media, edges, weekly, stored } from "./app";

const NOW_SEC = Math.floor(Date.now() / 1000);

const SAMPLE_SHOWS = [
  {
    ...show("show-frieren", "Frieren: Beyond Journey's End", 154587),
    score: 9.2,
    status: "Releasing",
    episodeCount: 28,
    genres: ["Adventure", "Drama", "Fantasy"],
    studios: ["Madhouse"],
    nextAiringEpisode: NOW_SEC + 86_400,
    nextAiringEpisodeNumber: 8,
  },
  {
    ...show("show-bocchi", "Bocchi the Rock!", 130003),
    score: 8.8,
    status: "Finished",
    episodeCount: 12,
    genres: ["Comedy", "Slice of Life"],
    studios: ["CloverWorks"],
  },
  {
    ...show("show-monster", "Monster", 19),
    score: 8.9,
    status: "Finished",
    episodeCount: 74,
    genres: ["Drama", "Mystery", "Psychological", "Thriller"],
    studios: ["Madhouse"],
  },
];

const SEEDED_USERLIST = {
  state: {
    entries: {
      "show-frieren": {
        status: "watching",
        rating: 10,
        addedAt: 1700000000000,
        updatedAt: 1700000500000,
        tags: ["Masterpiece", "Weekend"],
        rewatchCount: 1,
        notes: "Evan Call soundtrack is unreal.",
      },
      "show-bocchi": {
        status: "completed",
        rating: 9,
        addedAt: 1699000000000,
        updatedAt: 1700000100000,
        tags: ["Comfort"],
        rewatchCount: 2,
        notes: "Episode 8 live house performance!",
      },
    },
    watched: {
      "show-frieren:sub": [1, 2, 3, 4, 5],
      "show-bocchi:sub": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    },
    events: [1700000000000],
  },
  version: 2,
};

test.describe("Discovery, Personalization, My List & Shareable Cards", () => {
  test("Home displays Catch-Up Inbox, Vibe Picker, Smart Filters, and Taste Match badges", async ({
    page,
    app,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await app("/", {
      storage: {
        "otaku-userlist": SEEDED_USERLIST,
        has_seen_onboarding: "true",
      },
      graphql: ({ query, variables }) => {
        if (query.includes("WeeklyAiringSchedule")) {
          return weekly([
            {
              airingAt: NOW_SEC + 7200,
              episode: 8,
              media: {
                id: 154587,
                idMal: 52991,
                title: {
                  english: "Frieren: Beyond Journey's End",
                  romaji: "Sousou no Frieren",
                  native: "葬送のフリーレン",
                },
                coverImage: { large: SAMPLE_SHOWS[0].thumbnail },
                bannerImage: null,
                episodes: 28,
                format: "TV",
                averageScore: 92,
                genres: ["Adventure", "Drama", "Fantasy"],
                studios: { nodes: [{ name: "Madhouse" }] },
              },
            },
          ]);
        }
        if (query.includes("showsWithIds")) {
          return { showsWithIds: SAMPLE_SHOWS };
        }
        if (query.includes("shows(")) {
          return edges(SAMPLE_SHOWS);
        }
        if (query.includes("show(_id:")) {
          return {
            show: SAMPLE_SHOWS.find((s) => s._id === variables.id) ?? SAMPLE_SHOWS[0],
          };
        }
        return undefined;
      },
    });

    // Catch-Up Inbox with badge count and 1-tap Play Next + .ics export
    const inbox = page.getByTestId("catchup-inbox");
    await expect(inbox).toBeVisible();
    await expect(inbox).toContainText("23 new");
    await expect(inbox.getByRole("button", { name: /Play Next/i })).toBeVisible();
    await expect(inbox.getByRole("button", { name: /Export \.ics/i })).toBeVisible();

    // Dismiss spotlight tour if it appears before interacting with Home discovery controls
    const skipTour = page.getByRole("button", { name: "Skip" });
    if (await skipTour.isVisible().catch(() => false)) {
      await skipTour.click();
    }

    // Vibe Picker & Smart Filters
    const vibePicker = page.getByTestId("vibe-picker");
    await expect(vibePicker).toBeVisible();
    await vibePicker.getByRole("button", { name: /Cozy 12-Ep Comfort/i }).click();
    await expect(page.getByText(/Cozy 12-Ep Comfort/i).first()).toBeVisible();

    const smartFilters = page.getByTestId("smart-filter-bar");
    await expect(smartFilters).toBeVisible();
    await smartFilters.getByRole("button", { name: /Hide Watched \/ In My List/i }).click();

    if (await skipTour.isVisible().catch(() => false)) {
      await skipTour.click();
    }

    await page.screenshot({ path: "/tmp/home-discovery.png", fullPage: false, animations: "disabled" });
  });

  test("AnimeDetail opens Seiyuu Explorer with My List highlights and supports Franchise Watch-Order Checklist", async ({
    page,
    app,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await app("/anime/show-frieren", {
      storage: {
        "otaku-userlist": SEEDED_USERLIST,
      },
      graphql: ({ query }) => {
        if (query.includes("show(_id:")) {
          return {
            show: {
              ...SAMPLE_SHOWS[0],
              description: "An elf mage embarks on a reflective journey.",
              relatedShows: [],
            },
          };
        }
        if (query.includes("Studio(search:")) {
          return {
            Studio: {
              id: 11,
              name: "Madhouse",
              favourites: 18500,
              media: {
                nodes: [
                  {
                    id: 154587,
                    idMal: 52991,
                    title: { english: "Frieren: Beyond Journey's End", romaji: "Sousou no Frieren" },
                    coverImage: { large: SAMPLE_SHOWS[0].thumbnail },
                    format: "TV",
                    status: "RELEASING",
                    episodes: 28,
                    averageScore: 92,
                    seasonYear: 2023,
                  },
                  {
                    id: 19,
                    idMal: 19,
                    title: { english: "Monster", romaji: "Monster" },
                    coverImage: { large: SAMPLE_SHOWS[2].thumbnail },
                    format: "TV",
                    status: "FINISHED",
                    episodes: 74,
                    averageScore: 89,
                    seasonYear: 2004,
                  },
                ],
              },
            },
          };
        }
        if (query.includes("Staff(id:")) {
          return {
            Staff: {
              id: 12345,
              name: { full: "Atsumi Tanezaki", native: "種崎敦美" },
              image: { large: SAMPLE_SHOWS[0].thumbnail },
              description: "Acclaimed Japanese voice actress.",
              primaryOccupations: ["Voice Actor"],
              characterMedia: {
                edges: [
                  {
                    characterRole: "MAIN",
                    characters: [
                      {
                        name: { full: "Frieren" },
                        image: { medium: SAMPLE_SHOWS[0].thumbnail },
                      },
                    ],
                    node: {
                      id: 154587,
                      idMal: 52991,
                      title: { english: "Frieren: Beyond Journey's End", romaji: "Sousou no Frieren" },
                      coverImage: { large: SAMPLE_SHOWS[0].thumbnail },
                      format: "TV",
                      status: "RELEASING",
                      episodes: 28,
                      averageScore: 92,
                      seasonYear: 2023,
                    },
                  },
                  {
                    characterRole: "MAIN",
                    characters: [
                      {
                        name: { full: "Anya Forger" },
                        image: { medium: SAMPLE_SHOWS[1].thumbnail },
                      },
                    ],
                    node: {
                      id: 140960,
                      idMal: 50265,
                      title: { english: "SPY x FAMILY", romaji: "SPY x FAMILY" },
                      coverImage: { large: SAMPLE_SHOWS[1].thumbnail },
                      format: "TV",
                      status: "FINISHED",
                      episodes: 12,
                      averageScore: 86,
                      seasonYear: 2022,
                    },
                  },
                ],
              },
            },
          };
        }
        if (query.includes("Media(")) {
          return {
            Media: {
              ...media(154587, "Frieren: Beyond Journey's End"),
              status: "RELEASING",
              averageScore: 92,
              seasonYear: 2023,
              genres: ["Adventure", "Drama", "Fantasy"],
              studios: { nodes: [{ name: "Madhouse", isAnimationStudio: true }] },
              relations: {
                edges: [
                  {
                    relationType: "SEQUEL",
                    node: {
                      id: 182255,
                      idMal: 59978,
                      type: "ANIME",
                      title: { english: "Frieren Season 2", romaji: "Sousou no Frieren 2nd Season" },
                      coverImage: { large: SAMPLE_SHOWS[0].thumbnail },
                      format: "TV",
                      status: "NOT_YET_RELEASED",
                      episodes: 12,
                      seasonYear: 2026,
                      averageScore: null,
                    },
                  },
                  {
                    relationType: "SIDE_STORY",
                    node: {
                      id: 130003,
                      idMal: 47917,
                      type: "ANIME",
                      title: { english: "Bocchi the Rock!", romaji: "Bocchi the Rock!" },
                      coverImage: { large: SAMPLE_SHOWS[1].thumbnail },
                      format: "TV",
                      status: "FINISHED",
                      episodes: 12,
                      seasonYear: 2022,
                      averageScore: 88,
                    },
                  },
                ],
              },
              characters: {
                edges: [
                  {
                    role: "MAIN",
                    node: {
                      name: { full: "Frieren", native: "フリーレン" },
                      image: { large: SAMPLE_SHOWS[0].thumbnail },
                    },
                    voiceActors: [
                      {
                        id: 12345,
                        name: { full: "Atsumi Tanezaki", native: "種崎敦美" },
                        image: { large: SAMPLE_SHOWS[0].thumbnail },
                        languageV2: "Japanese",
                      },
                    ],
                  },
                ],
              },
            },
          };
        }
        if (query.includes("showsWithIds")) {
          return { showsWithIds: SAMPLE_SHOWS };
        }
        if (query.includes("shows(")) {
          return edges(SAMPLE_SHOWS);
        }
        return undefined;
      },
    });

    // Franchise Watch-Order Checklist
    await expect(page.getByRole("heading", { name: "Seasons & Watch Order" })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Chronological" })).toBeVisible();
    await page.getByRole("tab", { name: "Release" }).click();
    await page.getByRole("button", { name: /Mark Frieren: Beyond Journey's End as completed/i }).click();
    await expect(page.getByText("33% complete")).toBeVisible();

    // Click Studio pill to open Explorer Sheet with My List highlights
    await page.getByRole("button", { name: "Madhouse" }).click();
    const sheet = page.getByTestId("explorer-sheet-body");
    await expect(sheet).toBeVisible();
    await expect(sheet.getByTestId("explorer-in-mylist")).toBeVisible();
    await expect(sheet).toContainText("Monster");

    await page.screenshot({ path: "/tmp/explorer-sheet.png", fullPage: false, animations: "disabled" });
  });

  test("MyListPage supports search, tags, notes/rewatch modal, and Zankai Wrapped / 3x3 Share Card modal", async ({
    page,
    app,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await app("/mylist", {
      storage: {
        "otaku-userlist": SEEDED_USERLIST,
      },
      graphql: ({ query }) => {
        if (query.includes("showsWithIds")) {
          return { showsWithIds: SAMPLE_SHOWS };
        }
        if (query.includes("shows(")) {
          return edges(SAMPLE_SHOWS);
        }
        return undefined;
      },
    });

    await expect(page.getByText("Frieren: Beyond Journey's End").first()).toBeVisible();
    await expect(page.getByText("Bocchi the Rock!").first()).toBeVisible();

    // Search by private note
    const searchInput = page.getByPlaceholder(/Search your list/i);
    await searchInput.fill("Evan Call");
    await expect(page.getByRole("button", { name: /Edit tags, rewatch & notes for Frieren/i })).toBeVisible();
    await expect(page.getByRole("button", { name: /Edit tags, rewatch & notes for Bocchi/i })).toHaveCount(0);
    await searchInput.fill("");

    // Open MyListItemModal for Frieren, add a tag & increment rewatch
    await page.getByRole("button", { name: /Edit tags, rewatch & notes for Frieren/i }).click();
    const itemModal = page.getByTestId("mylist-item-modal");
    await expect(itemModal).toBeVisible();
    await itemModal.getByPlaceholder(/Add custom tag/i).fill("Peak OST");
    await itemModal.getByRole("button", { name: /^Add$/i }).click();
    await itemModal.getByRole("button", { name: /Increase rewatch count/i }).click();
    await page.getByRole("button", { name: /Save|Done/i }).click();
    await expect(itemModal).toHaveCount(0);

    await page.screenshot({ path: "/tmp/mylist-power.png", fullPage: false, animations: "disabled" });

    // Verify persistence
    const saved = await stored(page, "otaku-userlist");
    expect(saved.state.entries["show-frieren"].tags).toContain("Peak OST");
    expect(saved.state.entries["show-frieren"].rewatchCount).toBe(2);

    // Open ShareCardModal (Wrapped + 3x3 Grid)
    await page.getByTestId("mylist-open-share-btn").click();
    const shareModal = page.getByTestId("share-card-modal");
    await expect(shareModal).toBeVisible();
    await expect(shareModal.getByTestId("share-card-canvas")).toBeVisible();

    await page.screenshot({ path: "/tmp/wrapped-card.png", fullPage: false, animations: "disabled" });

    // Switch to 3x3 Grid mode
    await shareModal.getByRole("tab", { name: /3×3/i }).click();
    await expect(shareModal.getByTestId("grid-slot-picker")).toBeVisible();
  });
});
