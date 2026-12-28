import { edges, expect, go, media, show, stored, test, weekly } from "./app";

test("season pagination follows hasNextPage, and outages are distinct from empty seasons", async ({ app, page }) => {
  let online = true;
  await app("/seasons?season=Winter&year=2027", { graphql: ({ query, variables }) => {
    if (!online && (query.includes("SeasonDirectory") || variables.s?.season)) throw new Error("offline");
    if (query.includes("SeasonDirectory")) return { Page: { media: [media(300 + variables.page, `Page ${variables.page} title`)], pageInfo: { total: null, hasNextPage: variables.page === 1 } } };
    if (variables.s?.season) return edges([]);
  } });
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.getByText("Page 2 title", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Next page" })).toBeDisabled();
  online = false;
  await page.getByRole("button", { name: "Next season" }).click();
  await expect(page.getByText(/unavailable from one or more sources/)).toBeVisible();
  await expect(page.getByText(/Nothing catalogued/)).toHaveCount(0);
  online = true; await page.getByRole("button", { name: "Retry season" }).click();
  await expect(page.getByText("Page 1 title", { exact: true })).toBeVisible();
});

test("a schedule left open across local midnight advances Today and requests the new week", async ({ app, page }) => {
  await page.clock.install({ time: new Date("2026-11-18T23:59:20Z") });
  const windows = new Set<number>();
  await app("/schedule", { graphql: ({ query, variables }) => {
    if (query.includes("WeeklyAiringSchedule")) { windows.add(variables.from); return weekly(); }
  } });
  const today = page.getByRole("tablist", { name: "Broadcast days" }).getByRole("tab").first();
  await expect(today).toContainText("Nov 18");
  await page.clock.fastForward(65_000);
  await expect(today).toContainText("Nov 19");
  await expect.poll(() => windows.size).toBe(2);
});

test("notification hydration includes the 15th followed series", async ({ app, page }) => {
  const ids = Array.from({ length: 15 }, (_, i) => i + 1);
  const entries = Object.fromEntries(ids.map((n) => [`ser${n}`, { status: "watching", rating: null, addedAt: 1 }]));
  await app("/history", {
    storage: { "otaku-userlist": { version: 1, state: { entries, watched: {}, events: [] } } },
    graphql: ({ query, variables }) => {
      if (query.includes("WeeklyAiringSchedule")) return weekly(ids.map((n) => ({ episode: 2, airingAt: Math.floor(Date.now() / 1000) - 900, media: media(40 + n, `Series ${n}`) })));
      if (query.includes("show(_id:")) { const n = Number(variables.id.slice(3)); return { show: show(`ser${n}`, `Series ${n}`, 40 + n) }; }
    },
  });
  await expect.poll(async () => (await stored(page, "otaku-notifications-v1"))?.state.items?.length).toBe(15);
  expect((await stored(page, "otaku-notifications-v1")).state.items.some((i: { title: string }) => i.title === "Series 15")).toBe(true);
});

test("Home uses the current season and an actual top-rated query", async ({ app, page }) => {
  await page.clock.install({ time: new Date("2028-02-10T12:00:00Z") });
  const seasons: string[] = [];
  await app("/", { graphql: ({ variables: { s } }) => {
    if (s?.season) seasons.push(`${s.season} ${s.year}`);
    if (s?.sortBy === "Top") return edges([show("top", "Top-rated fixture")]);
    if (s?.sortBy === "Trending") return edges([show("trend", "Trending fixture")]);
  } });
  await expect(page.getByText("Top rated", { exact: true }).locator("..").getByText("Top-rated fixture")).toBeVisible();
  await expect.poll(() => seasons).toContain("Winter 2028");
  await go(page, "/schedule");
  await expect(page.getByRole("tablist", { name: "Broadcast days" })).toBeVisible();
});
