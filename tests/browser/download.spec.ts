import { readFileSync } from "node:fs";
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
  await page.getByRole("button", { name: /^Download episode Sources for/ }).click();

  const sheet = page.getByRole("dialog", { name: "Download Episode 2" });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText("Save the episode itself")).toBeVisible();
  await expect(sheet.getByText(/no download site, no login, no ad page/i)).toBeVisible();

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

  await sheet.getByRole("button", { name: "Download MP4", exact: true }).click();
  await expect(sheet.getByText(/MP4 Ready · /)).toBeVisible();
  const saved = page.waitForEvent("download");
  await sheet
    .getByRole("link", { name: /Save MP4 · Zenkai - Fixture Series - E02 \(SUB\)\.(mp4|ts)/ })
    .click();
  expect((await saved).suggestedFilename()).toMatch(
    /^Zenkai - Fixture Series - E02 \(SUB\)\.(mp4|ts)$/
  );

  // Players stay available as links, and the active one is called out.
  await expect(sheet.getByText("Playing")).toBeVisible();
  await expect(sheet.getByRole("link", { name: /Open .* on / }).first()).toHaveAttribute("target", "_blank");
  await expect(sheet.getByRole("button", { name: /Save .* as a file/ })).toHaveCount(0);
});

test("a clip is chosen on the timeline or typed, and both agree", async ({ app, page }) => {
  await app("/watch/can-1/2?lang=sub", { reachable: malPlayers });
  await page.getByRole("button", { name: "Playback options" }).click();
  await page.getByRole("button", { name: /^Download episode Sources for/ }).click();
  const sheet = page.getByRole("dialog", { name: "Download Episode 2" });
  await sheet.getByRole("button", { name: "Clip" }).click();

  const start = sheet.getByRole("slider", { name: "Clip start" });
  const end = sheet.getByRole("slider", { name: "Clip end" });
  await expect(start).toHaveValue("0");
  await expect(sheet.getByLabel("From", { exact: true })).toHaveValue("0:00");
  // A clip is usable the moment it is chosen, not after filling a field.
  await expect(sheet.getByRole("button", { name: /Download MP4 clip/ })).toBeEnabled();

  // Dragging the thumb writes the time.
  await start.focus();
  await start.press("ArrowRight");
  await start.press("ArrowRight");
  await expect(sheet.getByLabel("From", { exact: true })).toHaveValue("0:02");

  // Typing a time moves the thumb.
  await sheet.getByLabel("From", { exact: true }).fill("0:05");
  await expect(start).toHaveValue("5");
  await sheet.getByLabel("To", { exact: true }).fill("0:08");
  await expect(end).toHaveValue("8");
  await expect(sheet.getByText(/0:05 → 0:08 · 0:03 long/)).toBeVisible();
  await expect(sheet.getByRole("button", { name: /Download MP4 clip · 0:05–0:08/ })).toBeEnabled();

  // Past the credits the window stops at the end of the episode.
  await sheet.getByLabel("To", { exact: true }).fill("9:00");
  await expect(end).toHaveValue("12");
  await expect(sheet.getByLabel("To", { exact: true })).toHaveValue("0:12");
});

test("a quality is chosen before the download and the file says which", async ({ app, page }) => {
  await app("/watch/can-1/2?lang=sub", { reachable: malPlayers });
  await page.getByRole("button", { name: "Playback options" }).click();
  await page.getByRole("button", { name: /^Download episode Sources for/ }).click();
  const sheet = page.getByRole("dialog", { name: "Download Episode 2" });

  const quality = sheet.getByLabel("Quality");
  await expect(quality).toBeVisible();
  await expect(quality.locator("option")).toHaveText([
    "Auto — best available",
    "720p",
    "360p",
  ]);
  await quality.selectOption("360");

  await sheet.getByRole("button", { name: "Download MP4", exact: true }).click();
  await expect(sheet.getByText(/MP4 Ready · .* · 360p/)).toBeVisible();
});

test("?download=1 opens the sheet, and closing it leaves the episode playing", async ({ app, page }) => {
  await app("/watch/can-1/3?lang=sub&download=1", { reachable: malPlayers });
  const sheet = page.getByRole("dialog", { name: "Download Episode 3" });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole("button", { name: "Download MP4", exact: true })).toBeEnabled();

  await sheet.getByRole("button", { name: "Close" }).click();
  await expect(sheet).toHaveCount(0);
  // The hand-off parameter does not linger, so a reload plays the episode.
  await expect(page).not.toHaveURL(/download=1/);
  await page.getByRole("button", { name: "Allow fallback once" }).click();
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
  expect((await saved).suggestedFilename()).toBe("Zenkai - Attack on Titan.mp4");
});

test("watch route defers DownloadSheet, remuxWorker, and mux chunks until download is opened via toolbar", async ({ app, context, page }) => {
  const tsSegment = readFileSync("tests/fixtures/segment.mpegts");
  const cors = { "access-control-allow-origin": "*" };
  const requestedAssets: string[] = [];
  const record = (url: string) => {
    if (url.includes("/assets/")) {
      requestedAssets.push(url.split("/assets/")[1] ?? url);
    }
  };
  page.on("request", (req) => record(req.url()));
  context.on("request", (req) => record(req.url()));

  await app("/watch/can-1/2?lang=sub", {
    reachable: malPlayers,
    response: (url) => {
      if (url.hostname === "cdn.test" && url.pathname.endsWith("/720.m3u8")) {
        return {
          headers: cors,
          contentType: "application/vnd.apple.mpegurl",
          body: "#EXTM3U\n#EXTINF:6,\nseg1.ts\n#EXT-X-ENDLIST\n",
        };
      }
      if (url.hostname === "cdn.test" && url.pathname.endsWith("/seg1.ts")) {
        return {
          status: 200,
          headers: { ...cors, "content-type": "video/mp2t" },
          body: tsSegment,
        };
      }
    },
  });
  const downloadBtn = page.getByRole("button", { name: "Download episode MP4" });
  await expect(downloadBtn).toBeVisible();

  // Initial watch route load must not fetch DownloadSheet, remuxWorker, or mux.
  expect(requestedAssets.some((a) => /^DownloadSheet-.*\.js$/.test(a))).toBe(false);
  expect(requestedAssets.some((a) => /^remuxWorker-.*\.js$/.test(a))).toBe(false);
  expect(requestedAssets.some((a) => /^mux-.*\.js$/.test(a))).toBe(false);

  // Opening via the toolbar button lazy-loads DownloadSheet on demand.
  await downloadBtn.click();
  const sheet = page.getByRole("dialog", { name: "Download Episode 2" });
  await expect(sheet).toBeVisible();
  expect(requestedAssets.some((a) => /^DownloadSheet-.*\.js$/.test(a))).toBe(true);

  // Starting an MP4 download loads remuxWorker + mux in the worker and produces a ready MP4.
  await sheet.getByRole("button", { name: "Download MP4", exact: true }).click();
  await expect(sheet.getByText(/MP4 Ready · /)).toBeVisible();
  await expect(sheet.getByRole("link", { name: /Save MP4 · .*\.mp4/ })).toBeVisible();
  expect(requestedAssets.some((a) => /^remuxWorker-.*\.js$/.test(a))).toBe(true);
  expect(requestedAssets.some((a) => /^mux-.*\.js$/.test(a))).toBe(true);
});

test("closing DownloadSheet keeps an active download running with a floating mini-bar and reopens when ready", async ({ app, page }) => {
  const cors = { "access-control-allow-origin": "*" };
  let releaseSecondSegment!: () => void;
  const secondSegmentGate = new Promise<void>((resolve) => {
    releaseSecondSegment = resolve;
  });

  await app("/watch/can-1/2?lang=sub&download=1", {
    reachable: malPlayers,
    response: (url) => {
      if (url.hostname === "cdn.test" && url.pathname.endsWith("/720.m3u8")) {
        return {
          headers: cors,
          contentType: "application/vnd.apple.mpegurl",
          body: '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:6,\npart1.m4s\n#EXTINF:6,\npart2.m4s\n#EXT-X-ENDLIST\n',
        };
      }
      if (url.hostname === "cdn.test" && (url.pathname.endsWith("/init.mp4") || url.pathname.endsWith("/part1.m4s"))) {
        return { headers: cors, contentType: "video/mp4", body: Buffer.from([0, 0, 0, 8, 102, 114, 101, 101]) };
      }
    },
  });
  await page.route("**/part2.m4s", async (route) => {
    await secondSegmentGate;
    await route.fulfill({
      headers: cors,
      contentType: "video/mp4",
      body: Buffer.from([0, 0, 0, 8, 102, 114, 101, 101]),
    });
  });

  const sheet = page.getByRole("dialog", { name: "Download Episode 2" });
  await expect(sheet).toBeVisible();
  await sheet.getByRole("button", { name: "Download MP4", exact: true }).click();
  await expect(sheet.getByRole("button", { name: "Cancel download" })).toBeVisible();

  // Close DownloadSheet while download is still running.
  await sheet.getByRole("button", { name: "Close" }).click();
  await expect(sheet).toBeHidden();

  // Floating mini-bar appears with active progress.
  const miniBar = page.getByTestId("download-mini-bar");
  await expect(miniBar).toBeVisible();
  await expect(miniBar).toContainText("Ep 2");

  // Release final segment and verify background completion surfaces in the mini-bar.
  releaseSecondSegment();
  const readyBar = page.getByTestId("download-mini-bar-ready");
  await expect(readyBar).toBeVisible();
  await expect(readyBar).toContainText(/Ready/i);

  // Clicking the ready mini-bar reopens DownloadSheet with the ready MP4 link.
  await readyBar.getByRole("button", { name: "Open ready MP4 download" }).click();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole("link", { name: /Save MP4 · .* - E02 \(SUB\)\.mp4/ })).toBeVisible();
});

test("DownloadSheet pre-warms remuxWorker on open and dispatches segment 0 within 200 ms of click", async ({ app, context, page }) => {
  const tsSegment = readFileSync("tests/fixtures/segment.mpegts");
  const cors = { "access-control-allow-origin": "*" };
  const requestedAssets: string[] = [];

  const record = (url: string) => {
    if (url.includes("/assets/")) {
      requestedAssets.push(url.split("/assets/")[1] ?? url);
    }
  };
  page.on("request", (req) => record(req.url()));
  context.on("request", (req) => record(req.url()));

  await app("/watch/can-1/2?lang=sub&download=1", {
    reachable: malPlayers,
    response: (url) => {
      if (url.hostname === "cdn.test" && url.pathname.endsWith("/720.m3u8")) {
        return {
          headers: cors,
          contentType: "application/vnd.apple.mpegurl",
          body: "#EXTM3U\n#EXTINF:6,\nseg0.ts\n#EXT-X-ENDLIST\n",
        };
      }
      if (url.hostname === "cdn.test" && url.pathname.endsWith("/seg0.ts")) {
        return {
          status: 200,
          headers: { ...cors, "content-type": "video/mp2t" },
          body: tsSegment,
        };
      }
    },
  });

  const sheet = page.getByRole("dialog", { name: "Download Episode 2" });
  await expect(sheet).toBeVisible();

  // Opening DownloadSheet pre-warms remuxWorker + mux.js before the user clicks Download.
  await expect
    .poll(() => requestedAssets.some((a) => /^remuxWorker-.*\.js$/.test(a)))
    .toBe(true);
  await expect
    .poll(() => requestedAssets.some((a) => /^mux-.*\.js$/.test(a)))
    .toBe(true);
  // Wait for the sheet's background quality probe to populate the cache before clicking.
  await expect(sheet.getByLabel("Quality")).toBeVisible();

  const downloadBtn = sheet.getByRole("button", { name: "Download MP4", exact: true });
  await expect(downloadBtn).toBeEnabled();

  await downloadBtn.evaluate((el) => {
    el.addEventListener(
      "click",
      () => {
        (window as unknown as { __downloadClickAt?: number }).__downloadClickAt = performance.now();
      },
      { capture: true, once: true }
    );
  });
  await downloadBtn.click();
  await expect(sheet.getByText(/MP4 Ready · /)).toBeVisible();

  const clickToFirstSegmentMs = await page.evaluate(() => {
    const clickAt = (window as unknown as { __downloadClickAt?: number }).__downloadClickAt ?? 0;
    const entry = performance
      .getEntriesByType("resource")
      .find((e) => e.name.endsWith("/seg0.ts"));
    return entry ? Math.max(0, entry.startTime - clickAt) : -1;
  });
  expect(clickToFirstSegmentMs).toBeGreaterThanOrEqual(0);
  expect(clickToFirstSegmentMs).toBeLessThanOrEqual(200);
});

test("mid-download 403 token expiry refreshes token and completes without restarting from segment 0", async ({ app, page }) => {
  const cors = { "access-control-allow-origin": "*" };
  const fetchedSegments: string[] = [];
  let sourceCallCount = 0;
  let tokenExpired = false;

  await app("/watch/can-1/3?lang=sub&download=1", {
    response: (url) => {
      if (url.pathname === "/api/source") {
        sourceCallCount += 1;
        const host = tokenExpired ? "token-v2.test" : "token-v1.test";
        return {
          json: {
            ok: true,
            sourceId: "vidhawk",
            label: "Token Source",
            playlist: `https://${host}/ep3.m3u8`,
            backups: [],
          },
        };
      }
      if (url.pathname === "/api/media") {
        const target = url.searchParams.get("u") ?? "";
        if (target.includes("token-v1.test/part1.m4s")) {
          tokenExpired = true;
          return { status: 403, headers: cors, body: "Token expired" };
        }
        return { status: 404, headers: cors, body: "Not found" };
      }
      if (url.hostname === "token-v1.test" || url.hostname === "token-v2.test") {
        if (url.pathname.endsWith("/ep3.m3u8")) {
          return {
            headers: cors,
            contentType: "application/vnd.apple.mpegurl",
            body:
              '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n' +
              "#EXTINF:6,\npart0.m4s\n#EXTINF:6,\npart1.m4s\n#EXTINF:6,\npart2.m4s\n#EXT-X-ENDLIST\n",
          };
        }
        if (url.pathname.endsWith(".m4s")) {
          fetchedSegments.push(`${url.hostname}${url.pathname}`);
        }
        if (url.hostname === "token-v1.test" && url.pathname.endsWith("/part1.m4s")) {
          tokenExpired = true;
          return { status: 403, headers: cors, body: "Token expired" };
        }
        return {
          headers: cors,
          contentType: "video/mp4",
          body: Buffer.from([0, 0, 0, 8, 102, 114, 101, 101]),
        };
      }
    },
  });

  const sheet = page.getByRole("dialog", { name: "Download Episode 3" });
  await expect(sheet).toBeVisible();
  await sheet.getByRole("button", { name: "Download MP4", exact: true }).click();
  await expect(sheet.getByRole("link", { name: /Save MP4 · .* - E03 \(SUB\)\.mp4/ })).toBeVisible();

  // Token refresh happened mid-download: only the expired segment (part1.m4s) was retried
  // on token-v2, and segment 0 was never re-fetched.
  expect(tokenExpired).toBe(true);
  expect(sourceCallCount).toBeGreaterThanOrEqual(2);
  expect(fetchedSegments).toContain("token-v1.test/part0.m4s");
  expect(fetchedSegments).not.toContain("token-v2.test/part0.m4s");
  expect(fetchedSegments).toContain("token-v2.test/part1.m4s");
});

test("DownloadSheet displays saved checkpoint badge when a partial download exists in IndexedDB", async ({ app, page }) => {
  await page.addInitScript(() => {
    const req = indexedDB.open("zenkai-download-checkpoints", 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("checkpoints")) {
        db.createObjectStore("checkpoints", { keyPath: "id" });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction("checkpoints", "readwrite");
      tx.objectStore("checkpoints").put({
        id: "50:40:2:sub:auto:full",
        title: "Fixture Series",
        ep: 2,
        lang: "sub",
        ids: { malId: 50, aniListId: 40 },
        quality: null,
        mediaUrl: "https://cdn.test/720.m3u8",
        playlistUrl: "https://cdn.test/master.m3u8",
        providerId: "megaplay",
        mode: "hls",
        totalUnits: 10,
        completedBitmap: [0b11111],
        contiguousWritten: 5,
        bytesWritten: 12 * 1024 * 1024,
        elapsedSeconds: 30,
        updatedAt: Date.now(),
      });
    };
  });

  await app("/watch/can-1/2?lang=sub&download=1", { reachable: malPlayers });
  const sheet = page.getByRole("dialog", { name: "Download Episode 2" });
  await expect(sheet).toBeVisible();

  const badge = sheet.getByTestId("download-checkpoint-badge");
  await expect(badge).toBeVisible();
  await expect(badge).toContainText("50%");
});

