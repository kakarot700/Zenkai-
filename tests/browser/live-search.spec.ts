import { deferred, edges, expect, show, test } from "./app";

const ONBOARDING_DONE = {
  version: 1,
  state: {
    completedTours: ["home", "schedule", "anime", "watch"],
    dismissedTips: [],
    seenWelcome: true,
  },
};

test("Home hero search shows instant local titles before Enter, merges remote updates, and supports keyboard selection", async ({
  app,
  page,
}) => {
  const remoteStarted = deferred();
  const remoteRelease = deferred();

  await app("/", {
    storage: {
      "zenkai-onboarding-v1": ONBOARDING_DONE,
      "otaku-api-cache-v2": {
        "search:trending": {
          t: Date.now(),
          v: {
            total: 2,
            shows: [
              {
                ...show("aot-1", "Attack on Titan", 16498),
                englishName: "Shingeki no Kyojin",
                year: 2013,
                score: 9.0,
                episodeCount: 25,
              },
              {
                ...show("op-1", "One Piece", 21),
                year: 1999,
                score: 8.8,
                episodeCount: 1100,
              },
            ],
          },
        },
      },
    },
    graphql: async ({ variables: { s, limit } }) => {
      if (limit === 7 && s?.query === "Attack") {
        remoteStarted.resolve();
        await remoteRelease.promise;
        return edges([
          show("aot-1", "Attack on Titan", 16498),
          show("aot-final", "Attack on Titan: Final Season", 110277),
        ]);
      }
      if (limit === 7 && s?.query === "One") {
        return edges([
          show("op-1", "One Piece", 21),
          show("opm-1", "One Punch Man", 21087),
        ]);
      }
      return undefined;
    },
  });

  const input = page.getByRole("combobox", { name: "Search anime titles…" });
  await input.fill("Attack");

  // 1. Instant local match appears BEFORE Enter and BEFORE remote resolves
  const dropdown = page.getByTestId("home-live-search-dropdown");
  await expect(dropdown).toBeVisible();
  await expect(dropdown.getByRole("button", { name: /Attack on Titan/ })).toBeVisible();
  await expect(dropdown.locator("mark").first()).toHaveText(/Attack/i);
  await expect(dropdown.getByTestId("live-search-updating")).toBeVisible();

  // 2. Remote results merge seamlessly without wiping already-visible match
  await remoteStarted.promise;
  remoteRelease.resolve();
  await expect(
    dropdown.getByRole("button", { name: /Attack on Titan: Final Season/ })
  ).toBeVisible();
  await expect(dropdown.getByTestId("live-search-updating")).toHaveCount(0);

  // 3. Updating query live replaces dropdown results dynamically
  await input.fill("One");
  await expect(dropdown.getByRole("button", { name: /One Piece/ })).toBeVisible();
  await expect(dropdown.getByRole("button", { name: /One Punch Man/ })).toBeVisible();

  // 4. Escape closes dropdown; refocusing reopens it
  await input.press("Escape");
  await expect(dropdown).toHaveCount(0);
  await input.blur();
  await input.focus();
  await expect(dropdown).toBeVisible();

  // 5. ArrowDown + Enter selects the highlighted live result
  await input.press("ArrowDown");
  await input.press("Enter");
  await expect(page).toHaveURL(/#\/anime\/op-1$/);
});

test("CommandPalette shows instant cached matches immediately while remote search loads", async ({
  app,
  page,
}) => {
  const remoteRelease = deferred();

  await app("/", {
    storage: {
      "zenkai-onboarding-v1": ONBOARDING_DONE,
      "otaku-api-cache-v2": {
        "search:popular": {
          t: Date.now(),
          v: {
            total: 1,
            shows: [
              {
                ...show("frieren-1", "Frieren: Beyond Journey's End", 154587),
                englishName: "Sousou no Frieren",
                score: 9.3,
                episodeCount: 28,
              },
            ],
          },
        },
      },
    },
    graphql: async ({ variables: { s, limit } }) => {
      if (limit === 7 && s?.query === "Frieren") {
        await remoteRelease.promise;
        return edges([
          show("frieren-1", "Frieren: Beyond Journey's End", 154587),
          show("frieren-2", "Frieren: Mini Anime", 169000),
        ]);
      }
      return undefined;
    },
  });

  await page.getByRole("button", { name: "Search anime" }).click();
  const palette = page.getByRole("dialog", { name: "Search and navigation" });
  const input = palette.getByRole("textbox");
  await input.fill("Frieren");

  // Instant local match appears immediately (no blank "Searching…" state)
  await expect(
    palette.getByRole("button", { name: /Frieren: Beyond Journey's End/ })
  ).toBeVisible();
  await expect(palette.getByText("Searching…")).toHaveCount(0);

  remoteRelease.resolve();
  await expect(palette.getByRole("button", { name: /Frieren: Mini Anime/ })).toBeVisible();

  await palette.getByRole("button", { name: /Frieren: Mini Anime/ }).click();
  await expect(page).toHaveURL(/#\/anime\/frieren-2$/);
});

test("Browse search shows instant local matches while typing without skeleton wipe", async ({
  app,
  page,
}) => {
  const remoteRelease = deferred();

  await app("/browse", {
    storage: {
      "zenkai-onboarding-v1": ONBOARDING_DONE,
      "otaku-api-cache-v2": {
        "search:browse-seed": {
          t: Date.now(),
          v: {
            total: 1,
            shows: [show("bleach-1", "Bleach: Thousand-Year Blood War", 116674)],
          },
        },
      },
    },
    graphql: async ({ variables: { s } }) => {
      if (s?.query === "Bleach") {
        await remoteRelease.promise;
        return edges([
          show("bleach-1", "Bleach: Thousand-Year Blood War", 116674),
          show("bleach-0", "Bleach", 269),
        ]);
      }
      return undefined;
    },
  });

  const input = page.getByRole("textbox", { name: /Search by title/ });
  await input.fill("Bleach");

  // Instant cached card renders immediately while remote query is pending
  await expect(page.getByText("Bleach: Thousand-Year Blood War")).toBeVisible();

  remoteRelease.resolve();
  await expect(page.getByText("Bleach", { exact: true })).toBeVisible();
});
