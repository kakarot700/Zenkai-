import { deferred, expect, fromPlayer, go, malPlayers, stored, test } from "./app";

test("failed probes do not mark episodes; a mobile user can leave theater and retry a dub", async ({ app, page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let online = false;
  await app("/watch/can-1/3", { storage: { "otaku-server": "vidy" }, reachable: (u) => online && malPlayers(u) });
  await page.getByRole("button", { name: "Playback options" }).click();
  await page.getByRole("tab", { name: "Dub — English" }).click();
  await expect(page).toHaveURL(/ep=2&lang=dub/);
  await expect(page.getByRole("button", { name: "Rescan servers" })).toBeVisible();
  await expect(page.locator("iframe")).toHaveCount(0);
  expect(await stored(page, "otaku-watch-history")).toBeNull();
  expect((await stored(page, "otaku-userlist"))?.state.watched ?? {}).toEqual({});
  await page.getByRole("button", { name: "Playback options" }).click();
  await page.getByRole("button", { name: /Theater mode/ }).click();
  await page.getByRole("button", { name: "Exit theater mode" }).click();
  await expect(page.getByRole("button", { name: "Playback options" })).toBeVisible();
  online = true;
  await page.getByRole("button", { name: "Rescan servers" }).click();
  await expect(page.locator("iframe")).toHaveAttribute("src", /\/2\/dub$/);
  expect(await stored(page, "otaku-watch-history")).toBeNull();
});

test("only the active frame can record playback; duplicates, history and stats stay consistent", async ({ app, page }) => {
  await app("/watch/can-1/1?lang=dub", { reachable: malPlayers });
  await expect(page.locator("iframe")).toHaveAttribute("src", /\/1\/dub$/);
  await page.evaluate(() => {
    window.postMessage({ event: "playing" }, location.origin);
    dispatchEvent(new MessageEvent("message", { origin: "https://unrelated.test", source: document.querySelector("iframe")!.contentWindow, data: { event: "playing" } }));
  });
  await fromPlayer(page, { event: "ready" });
  expect(await stored(page, "otaku-watch-history")).toBeNull();
  await fromPlayer(page, { event: "playing" });
  await fromPlayer(page, { type: "PLAYER_EVENT", data: { event: "timeupdate", currentTime: 1 } });
  await expect.poll(async () => (await stored(page, "otaku-userlist"))?.state.events.length).toBe(1);
  await page.getByRole("button", { name: "Next episode, episode 2" }).click();
  await expect(page.locator("iframe")).toHaveAttribute("src", /\/2\/dub$/);
  await fromPlayer(page, JSON.stringify({ event: "ended" }));
  await expect.poll(async () => (await stored(page, "otaku-userlist")).state.watched).toEqual({ "can-1:dub": [1, 2] });
  await go(page, "/history");
  await expect(page.getByText("Episode 1 · DUB")).toBeVisible();
  await expect(page.getByText("Episode 2 · DUB")).toBeVisible();
  await go(page, "/stats");
  await expect(page.getByText("Watch activity", { exact: true })).toBeVisible();
  await expect(page.getByText("No data yet")).toHaveCount(0);
});

test("an immediate player error fails over, exhaustion terminates, a fresh episode has a fresh watchdog", async ({ app, page }) => {
  await page.clock.install();
  await app("/watch/can-1/1", { reachable: malPlayers });
  await expect(page.locator("iframe")).toHaveAttribute("src", /\/1\/sub$/);
  const first = await page.locator("iframe").getAttribute("src");
  await fromPlayer(page, { event: "error" });
  await expect(page.locator("iframe")).not.toHaveAttribute("src", first!);
  await fromPlayer(page, { type: "play_error" });
  await expect(page.getByRole("button", { name: "Rescan servers" })).toBeVisible();
  await page.getByRole("button", { name: "Rescan servers" }).click();
  await fromPlayer(page, { event: "ready" });
  await page.getByRole("button", { name: "Next episode, episode 2" }).click();
  await expect(page.locator("iframe")).toHaveAttribute("src", /\/2\/sub$/);
  const next = await page.locator("iframe").getAttribute("src");
  await page.clock.fastForward(12_500);
  await expect(page.locator("iframe")).not.toHaveAttribute("src", next!);
});

test("a pinned event-capable host that never responds fails over on its watchdog", async ({ app, page }) => {
  await page.clock.install();
  await app("/watch/can-1/1", {
    storage: { "otaku-server": "megaplay" },
    reachable: malPlayers,
  });
  const first = await page.locator("iframe").getAttribute("src");
  expect(first).toMatch(/megaplay\.buzz/);
  await page.clock.fastForward(12_500);
  await expect(page.locator("iframe")).not.toHaveAttribute("src", first!);
  await expect(page.locator("iframe")).toHaveAttribute("src", /\/1\/sub$/);
});

test("short episode lists load metadata beyond the first row", async ({ app, page }) => {
  await app("/watch/can-1/1");
  await page.getByRole("tab", { name: "List", exact: true }).click();
  await expect(page.getByText("Synopsis 2", { exact: true })).toBeVisible();
});

test("full storage cannot crash playback or discard the current tab’s list updates", async ({ app, page }) => {
  await page.addInitScript(() => {
    if (window.top !== window) return;
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function(k, v) {
      if (k === "otaku-userlist" || k === "otaku-watch-history") throw new DOMException("Full", "QuotaExceededError");
      return set.call(this, k, v);
    };
  });
  await app("/watch/can-1/1?lang=dub", { reachable: malPlayers });
  await fromPlayer(page, { type: "playing" });
  await expect(page.getByText("Device storage unavailable")).toBeVisible();
  await expect(page.getByRole("button", { name: "Playback options" })).toBeVisible();
  await go(page, "/history");
  await expect(page.getByText("Episode 1 · DUB")).toBeVisible();
});

test("native Space activates a control, late skip markers work, and auto-next plays the next clip", async ({ app, page }) => {
  const release = deferred();
  await app("/play/demon-slayer", { markers: async () => {
    await release.promise;
    return { found: true, results: [{ skipType: "op", interval: { startTime: 1, endTime: 5.5 } }] };
  } });
  const video = page.locator("video");
  const settings = page.getByRole("button", { name: "Playback settings" });
  await settings.focus();
  await settings.press("Space");
  await expect(page.getByRole("menu", { name: "Playback speed" })).toBeVisible();
  expect(await video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Play or pause" }).click();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0);
  release.resolve();
  await expect(page.getByRole("button", { name: "Skip Opening" })).toBeVisible();
  await page.getByRole("button", { name: "Skip Opening" }).click();
  expect(await video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThanOrEqual(5.5);
  await video.evaluate((v: HTMLVideoElement) => { v.currentTime = v.duration - 0.3; });
  await expect(page).toHaveURL(/#\/play\/naruto$/);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => !v.paused && v.currentTime > 0)).toBe(true);
});

test("classic player persists autoplay off, saves resume only after play, and does not advance on ended", async ({ app, page }) => {
  await app("/play/demon-slayer", { storage: { "otaku-autonext": "0" } });
  await expect(page.getByRole("button", { name: "Autoplay off" })).toBeVisible();
  expect(await stored(page, "otaku-pos-demon-slayer")).toBeNull();
  const video = page.locator("video");
  await page.getByRole("button", { name: "Play or pause" }).click();
  await expect.poll(async () => Number(await page.evaluate(() => localStorage.getItem("otaku-pos-demon-slayer")))).toBeGreaterThan(0);
  await video.evaluate((v: HTMLVideoElement) => v.dispatchEvent(new Event("ended")));
  await expect(page).toHaveURL(/#\/play\/demon-slayer$/);
  expect(await stored(page, "otaku-pos-demon-slayer")).toBeNull();
  await page.getByRole("button", { name: "Autoplay off" }).click();
  await expect(page.getByRole("button", { name: "Autoplay on" })).toBeVisible();
  expect(await stored(page, "otaku-autonext")).toBe(1);
});

test("rewatching the same episode refreshes its history timestamp without duplicating watched activity", async ({ app, page }) => {
  await page.clock.install();
  await app("/watch/can-1/1?lang=dub", { reachable: malPlayers });
  await fromPlayer(page, { event: "playing" });
  await expect.poll(async () => (await stored(page, "otaku-watch-history"))?.[0]?.updatedAt).toBeTruthy();
  const first = (await stored(page, "otaku-watch-history"))[0].updatedAt;
  await fromPlayer(page, { event: "ended" });
  await page.clock.fastForward(1_000);
  await fromPlayer(page, { event: "playing" });
  await expect.poll(async () => (await stored(page, "otaku-watch-history"))?.[0]?.updatedAt).toBeGreaterThan(first);
  expect((await stored(page, "otaku-userlist")).state.events).toHaveLength(1);
});
