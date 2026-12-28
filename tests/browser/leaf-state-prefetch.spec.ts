import { edges, expect, media, show, test, weekly } from "./app";

test("Home hero search submits query and hovering AnimeCard skips getShow and hls.js", async ({
  app,
  page,
}) => {
  await page.addInitScript(() => {
    const orig = window.matchMedia.bind(window);
    (window as any).__fineHoverCalls = 0;
    window.matchMedia = ((query: string) => {
      if (query.includes("hover: hover") && query.includes("pointer: fine")) {
        (window as any).__fineHoverCalls += 1;
      }
      return orig(query);
    }) as typeof window.matchMedia;
  });

  const hlsRequests: string[] = [];
  const megaplayStreamRequests: string[] = [];
  const getShowCalls: string[] = [];

  page.on("request", (req) => {
    const url = req.url();
    if (/\/assets\/hls-[\w.-]+\.js/.test(url)) hlsRequests.push(url);
    if (url.includes("megaplay.buzz/stream/mal/")) megaplayStreamRequests.push(url);
  });

  const railShows = Array.from({ length: 18 }, (_, i) =>
    show(`card-${i}`, `Rail Show ${i}`, 100 + i)
  );

  await app("/", {
    storage: { has_seen_onboarding: "true" },
    graphql: ({ query, variables }) => {
      if (query.includes("show(_id:")) {
        getShowCalls.push(variables.id);
        return { show: show(variables.id, "Fetched Detail", 100) };
      }
      if (query.includes("shows(")) return edges(railShows);
    },
  });

  const firstCard = page.getByRole("link", { name: /Rail Show 0/ }).first();
  await expect(firstCard).toBeVisible();

  // matchMedia for fine-hover check should be evaluated at most once at module load
  const fineHoverCalls = await page.evaluate(() => (window as any).__fineHoverCalls);
  expect(fineHoverCalls).toBeLessThanOrEqual(1);

  // Hovering an AnimeCard with malId/aniListId skips getShow, does not load hls.js, and prefetches at most once
  await firstCard.hover();
  await page.waitForTimeout(300);

  expect(hlsRequests, "hovering AnimeCard must not download hls.js").toEqual([]);
  expect(getShowCalls, "hovering AnimeCard with malId/aniListId must skip getShow").toEqual([]);
  expect(megaplayStreamRequests.length).toBeLessThanOrEqual(1);

  // Hero search types cleanly and navigates on submit
  const searchInput = page.getByPlaceholder("Search anime titles…");
  await searchInput.fill("Frieren");
  await searchInput.press("Enter");
  await expect(page).toHaveURL(/#\/browse\?q=Frieren/);
});

test("30-second clock ticks update leaf countdown badges on SchedulePage without refetching", async ({
  app,
  page,
}) => {
  await page.clock.install({ time: new Date("2026-11-18T12:00:00Z") });
  const nowSec = Math.floor(new Date("2026-11-18T12:00:00Z").getTime() / 1000);
  let scheduleFetches = 0;

  await app("/schedule", {
    graphql: ({ query }) => {
      if (query.includes("WeeklyAiringSchedule")) {
        scheduleFetches += 1;
        return weekly([
          {
            episode: 4,
            airingAt: nowSec + 130, // 2m 10s -> ceil = "in 3m"
            media: media(501, "Countdown Fixture"),
          },
        ]);
      }
    },
  });

  await expect(page.getByText("Countdown Fixture").first()).toBeVisible();
  await expect(page.getByText("in 3m").first()).toBeVisible();
  expect(scheduleFetches).toBe(1);

  // Advance 30s -> remaining is 100s -> ceil = "in 2m"
  await page.clock.fastForward(30_000);
  await expect(page.getByText("in 2m").first()).toBeVisible();
  expect(scheduleFetches).toBe(1);
});

test("clicking quick-play on AnimeCard still preloads hls.js and navigates to watch", async ({
  app,
  page,
}) => {
  const hlsRequests: string[] = [];
  page.on("request", (req) => {
    if (/\/assets\/hls-[\w.-]+\.js/.test(req.url())) hlsRequests.push(req.url());
  });

  await app("/browse", {
    graphql: ({ query }) => {
      if (query.includes("shows(")) return edges([show("qp-1", "Quick Play Show", 200)]);
    },
  });

  const playBtn = page.getByRole("button", { name: "Play Quick Play Show Episode 1 now" }).first();
  const card = playBtn.locator("xpath=ancestor::a[1]");
  await expect(card).toBeVisible();
  await card.hover();
  await playBtn.dispatchEvent("click");
  await expect(page).toHaveURL(/#\/watch\/qp-1\/1/);
  await expect.poll(() => hlsRequests.length).toBeGreaterThan(0);
});
