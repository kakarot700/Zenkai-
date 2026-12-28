import { expect, go, media, show, stored, test } from "./app";

test.describe("phone watchlist", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("phone users can find a title from My List and add it from the anime actions", async ({ app, page }) => {
    await app("/mylist");
    await page.getByRole("link", { name: "Add anime", exact: true }).tap();
    await expect(page).toHaveURL(/#\/browse/);
    await page.getByRole("link", { name: /Fixture Series/ }).first().tap();
    await expect(page).toHaveURL(/#\/anime\/can-1$/);
    const actions = page.locator('[data-tour="anime-actions"]');
    await actions.getByRole("button", { name: "Add to My List", exact: true }).tap();
    await page.getByRole("menuitemradio", { name: "Plan to Watch", exact: true }).tap();
    await expect(actions.getByRole("button", { name: "Plan to Watch", exact: true })).toBeVisible();
    await go(page, "/mylist");
    await expect(page.getByRole("link", { name: /Fixture Series/ }).first()).toBeVisible();
  });
});

test("all status options accept pointer clicks; legacy and current routes share list data", async ({ app, page }) => {
  await page.setViewportSize({ width: 1080, height: 730 });
  await app("/anime/al-40", { storage: { "otaku-userlist": { version: 1, state: { entries: { "al-40": { status: null, rating: 8, addedAt: 10 } }, watched: {}, events: [] } } } });
  const trigger = page.locator('[data-tour="anime-tracking"] button[aria-haspopup="menu"]');
  for (const label of ["Plan to Watch", "Completed", "On Hold", "Dropped"]) {
    await trigger.click();
    await page.getByRole("menuitemradio", { name: label, exact: true }).click();
    await expect(trigger).toContainText(label);
  }
  await go(page, "/anime/can-1");
  await expect(trigger).toContainText("Dropped");
  const entries = (await stored(page, "otaku-userlist")).state.entries;
  expect(entries).toEqual({ "can-1": { status: "dropped", rating: 8, addedAt: 10 } });
  await trigger.click(); await page.getByRole("menuitemradio", { name: "Clear status" }).click();
  await go(page, "/mylist");
  await expect(page.getByText("★ 8/10", { exact: true })).toBeVisible();
});

test("unavailable saved titles leave the skeleton state and can be retried", async ({ app, page }) => {
  let online = false;
  await app("/mylist", {
    storage: { "otaku-userlist": { version: 1, state: { entries: { saved: { status: "watching", rating: null, addedAt: 10 } }, watched: {}, events: [] } } },
    graphql: ({ query, variables }) => {
      if (query.includes("show(_id:") && variables.id === "saved") {
        if (!online) throw new Error("offline");
        return { show: show("saved", "Recovered title") };
      }
    },
  });
  await expect(page.getByText("Title unavailable", { exact: true })).toBeVisible();
  online = true; await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByText("Recovered title", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Title unavailable")).toHaveCount(0);
});

test("date-only premieres keep an unscheduled reminder rather than inventing a countdown", async ({ app, page }) => {
  await app("/anime/al-40", { graphql: ({ query }) => {
    if (query.includes("AnimeDossier")) return { Media: { ...media(), status: "NOT_YET_RELEASED", startDate: { year: 2030, month: 2, day: 4 } } };
    if (query.includes("show(_id:")) return { show: { ...show(), availableEpisodesDetail: { sub: [], dub: [], raw: [] } } };
  } });
  const card = page.locator("section").filter({ has: page.getByRole("heading", { name: "Premiere Schedule" }) }).last();
  await expect(card.getByText(/Feb 4, 2030 · Time unconfirmed/)).toBeVisible();
  await expect(page.locator('[aria-label="Countdown to premiere"]')).toHaveCount(0);
  await card.getByRole("button", { name: /Set episode reminder/ }).click();
  const reminders = (await stored(page, "otaku-notifications-v1")).state.reminders;
  expect(reminders["al:40"].nextAiringAt).toBeNull();
});

test("real local reviews survive seed removal and theme audio stops on navigation", async ({ app, page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "Audio", { value: class {
      play() { document.body.dataset.audioPlaying = "yes"; return Promise.resolve(); }
      pause() { document.body.dataset.audioPlaying = "no"; }
    } });
  });
  const review = { id: "real", user: "Me", stars: 4, text: "My saved note", likes: 0, likedByMe: false, createdAt: 1000 };
  await app("/anime/can-1", {
    storage: { "otaku-reviews": { version: 0, state: { byAnime: { "can-1": [review, { ...review, id: "seed", seeded: true, text: "Generated note" }] } } } },
    graphql: ({ query }) => query.includes("show(_id:") ? { show: { ...show(), musics: [{ title: "Fixture song", type: "Opening", url: "https://audio.test/song" }] } } : undefined,
  });
  await expect(page.getByRole("heading", { name: "Your reviews", exact: true })).toBeVisible();
  await expect(page.getByText("My saved note", { exact: true })).toBeVisible();
  await expect(page.getByText("Generated note")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Most liked" })).toHaveCount(0);
  await page.getByRole("button", { name: /Play Fixture song/ }).click();
  await expect(page.locator("body")).toHaveAttribute("data-audio-playing", "yes");
  await go(page, "/mylist"); await expect(page.locator("body")).toHaveAttribute("data-audio-playing", "no");
});

test("large My List hydrates every entry with bounded provider concurrency", async ({ app, page }) => {
  const titles = Array.from({ length: 13 }, (_, i) => `Saved ${i + 1}`);
  const entries = Object.fromEntries(titles.map((_, i) => [`entry-${i}`, { status: "watching", rating: null, addedAt: i }]));
  let active = 0, peak = 0;
  await app("/mylist", {
    storage: { "otaku-userlist": { version: 1, state: { entries, watched: {}, events: [] } } },
    graphql: async ({ query, variables }) => {
      if (!query.includes("show(_id:")) return;
      active++; peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active--;
      const index = Number(variables.id.slice(6));
      return { show: show(variables.id, titles[index]) };
    },
  });
  await expect(page.getByText("Saved 13", { exact: true })).toBeVisible();
  await expect(page.getByText("Saved 1", { exact: true }).first()).toBeVisible();
  expect(peak).toBeLessThanOrEqual(4);
});

test("Stats hydrates rating-only titles in bounded batches", async ({ app, page }) => {
  const names = Array.from({ length: 13 }, (_, i) => `Rated ${i + 1}`);
  const entries = Object.fromEntries(names.map((_, i) => [`rated-${i}`, { status: null, rating: i + 1, addedAt: i }]));
  let active = 0, peak = 0;
  await app("/stats", {
    storage: { "otaku-userlist": { version: 1, state: { entries, watched: {}, events: [] } } },
    graphql: async ({ query, variables }) => {
      if (!query.includes("show(_id:")) return;
      active++; peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active--;
      const index = Number(variables.id.slice(6));
      return { show: show(variables.id, names[index]) };
    },
  });
  const topRated = page.getByText("Your top rated", { exact: true });
  await expect(topRated).toBeVisible();
  await expect(page.getByText("Rated 13", { exact: true })).toBeVisible();
  await expect(page.getByText("No data yet")).toHaveCount(0);
  expect(peak).toBeLessThanOrEqual(4);
});
