import { expect, malPlayers, test } from "./app";

test("an unavailable download source falls back to another source for the same episode and audio", async ({ app, page }) => {
  const exclusions: string[][] = [];
  const missing = "https://download.test/not-found.m3u8";
  const missingBackup = "https://download.test/not-found-backup.m3u8";
  const good = "https://download.test/episode.m3u8";
  const cors = { "access-control-allow-origin": "*" };
  await app("/watch/can-1/3?lang=sub&download=1", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        expect(url.searchParams.get("ep")).toBe("3");
        expect(url.searchParams.get("lang")).toBe("sub");
        const excluded = (url.searchParams.get("exclude") ?? "").split(",").filter(Boolean);
        exclusions.push(excluded);
        const useBackup = excluded.includes("vidhawk") && excluded.includes("vidnest");
        return { json: {
          ok: true, sourceId: useBackup ? "aniembed" : "vidhawk", label: "Fixture source",
          playlist: useBackup ? good : missing,
          backups: useBackup ? [] : [{ sourceId: "vidnest", label: "Fixture backup", playlist: missingBackup, tracks: [] }],
        } };
      }
      if (url.href === missing || url.href === missingBackup || url.pathname === "/api/media") {
        return { status: 404, headers: cors, body: "Episode not found" };
      }
      if (url.href === good) {
        return { headers: cors, contentType: "application/vnd.apple.mpegurl",
          body: '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:6,\npart.m4s\n#EXT-X-ENDLIST\n' };
      }
      if (url.hostname === "download.test") {
        return { headers: cors, contentType: "video/mp4", body: Buffer.from([0, 0, 0, 8, 102, 114, 101, 101]) };
      }
    },
  });

  const sheet = page.getByRole("dialog", { name: "Download Episode 3" });
  await sheet.getByRole("button", { name: "Download MP4", exact: true }).click();
  await expect(sheet.getByRole("link", { name: /Save MP4 · .* - E03 \(SUB\)\.mp4/ })).toBeVisible();
  expect(exclusions.some((attempt) => attempt.includes("vidhawk") && attempt.includes("vidnest"))).toBe(true);
});

test("the download saves the episode itself, with no download site in between", async ({ app, page }) => {
  await app("/watch/can-1/2?lang=sub", { reachable: malPlayers });
  await page.getByRole("button", { name: "Playback options" }).click();
  await page.getByRole("button", { name: /Download episode/ }).click();

  const sheet = page.getByRole("dialog", { name: "Download Episode 2" });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText("Save the episode itself")).toBeVisible();
  await expect(sheet.getByText(/no download site, no login, no ad page/)).toBeVisible();

  // The audio track, the length and the subtitle choice are all decided
  // before the tap; the file is assembled first and saved from a tap of its
  // own, because an automatic click after a long download has no user
  // activation left.
  const audio = sheet.getByRole("group", { name: "Audio track" });
  await expect(audio.getByRole("button", { name: "SUB" })).toHaveAttribute("aria-pressed", "true");
  const length = sheet.getByRole("group", { name: "Length" });
  await expect(length.getByRole("button", { name: "Whole episode" })).toHaveAttribute(
    "aria-pressed",
    "true"
  );

  await sheet.getByRole("button", { name: "Download episode" }).click();
  await expect(sheet.getByText(/File ready · /)).toBeVisible();
  const saved = page.waitForEvent("download");
  await sheet
    .getByRole("link", { name: /Otaku - Fixture Series - E02 \(SUB\)\.(mp4|ts)/ })
    .click();
  expect((await saved).suggestedFilename()).toMatch(
    /^Otaku - Fixture Series - E02 \(SUB\)\.(mp4|ts)$/
  );

  // Players stay available as links, and the active one is called out.
  await expect(sheet.getByText("Playing")).toBeVisible();
  await expect(sheet.getByRole("link", { name: /Open .* on / }).first()).toHaveAttribute("target", "_blank");
  await expect(sheet.getByRole("button", { name: /Save .* as a file/ })).toHaveCount(0);
});

test("a clip is chosen on the timeline or typed, and both agree", async ({ app, page }) => {
  await app("/watch/can-1/2?lang=sub", { reachable: malPlayers });
  await page.getByRole("button", { name: "Playback options" }).click();
  await page.getByRole("button", { name: /Download episode/ }).click();
  const sheet = page.getByRole("dialog", { name: "Download Episode 2" });
  await sheet.getByRole("button", { name: "Clip" }).click();

  const start = sheet.getByRole("slider", { name: "Clip start" });
  const end = sheet.getByRole("slider", { name: "Clip end" });
  await expect(start).toHaveValue("0");
  await expect(sheet.getByLabel("From")).toHaveValue("0:00");
  // A clip is usable the moment it is chosen, not after filling a field.
  await expect(sheet.getByRole("button", { name: /Download clip/ })).toBeEnabled();

  // Dragging the thumb writes the time.
  await start.focus();
  await start.press("ArrowRight");
  await start.press("ArrowRight");
  await expect(sheet.getByLabel("From")).toHaveValue("0:02");

  // Typing a time moves the thumb.
  await sheet.getByLabel("From").fill("0:05");
  await expect(start).toHaveValue("5");
  await sheet.getByLabel("To").fill("0:08");
  await expect(end).toHaveValue("8");
  await expect(sheet.getByText(/0:05 → 0:08 · 0:03 long/)).toBeVisible();
  await expect(sheet.getByRole("button", { name: /Download clip · 0:05–0:08/ })).toBeEnabled();

  // Past the credits the window stops at the end of the episode.
  await sheet.getByLabel("To").fill("9:00");
  await expect(end).toHaveValue("12");
  await expect(sheet.getByLabel("To")).toHaveValue("0:12");
});

test("a quality is chosen before the download and the file says which", async ({ app, page }) => {
  await app("/watch/can-1/2?lang=sub", { reachable: malPlayers });
  await page.getByRole("button", { name: "Playback options" }).click();
  await page.getByRole("button", { name: /Download episode/ }).click();
  const sheet = page.getByRole("dialog", { name: "Download Episode 2" });

  const quality = sheet.getByLabel("Quality");
  await expect(quality).toBeVisible();
  await expect(quality.locator("option")).toHaveText([
    "Auto — best up to 720p",
    "720p",
    "360p",
  ]);
  await quality.selectOption("360");

  await sheet.getByRole("button", { name: "Download episode" }).click();
  await expect(sheet.getByText(/File ready · .* · .* · 360p/)).toBeVisible();
});

test("?download=1 opens the sheet, and closing it leaves the episode playing", async ({ app, page }) => {
  await app("/watch/can-1/3?lang=sub&download=1", { reachable: malPlayers });
  const sheet = page.getByRole("dialog", { name: "Download Episode 3" });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole("button", { name: "Download episode" })).toBeEnabled();

  await sheet.getByRole("button", { name: "Close" }).click();
  await expect(sheet).toHaveCount(0);
  // The hand-off parameter does not linger, so a reload plays the episode.
  await expect(page).not.toHaveURL(/download=1/);
  await expect(page.locator("iframe")).toHaveAttribute("src", /\/3\/sub$/);
});

test("the series page sends Download to the episode it would play", async ({ app, page }) => {
  await app("/anime/can-1");
  await page.getByRole("button", { name: "Download", exact: true }).click();
  await expect(page).toHaveURL(/\/watch\/can-1\/1\?lang=sub&download=1/);
  const sheet = page.getByRole("dialog", { name: "Download Episode 1" });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText("Save the episode itself")).toBeVisible();
});

test("a clip served as a file is saved with a readable name", async ({ app, page }) => {
  await app("/play/attack-on-titan");
  const saved = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download this clip as a file" }).click();
  expect((await saved).suggestedFilename()).toBe("Otaku - Attack on Titan.mp4");
});
