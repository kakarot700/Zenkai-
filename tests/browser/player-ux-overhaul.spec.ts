import { readFileSync } from "node:fs";
import { expect, test } from "./app";

const clip = readFileSync("tests/fixtures/clip.webm");

function raceSource(playlist: string) {
  return {
    json: {
      ok: true,
      sourceId: "vidhawk",
      label: "Fixture Direct",
      playlist,
      tracks: [
        {
          url: "https://otaku.test/subs/en.vtt",
          label: "English",
          lang: "en",
          default: true,
        },
      ],
      backups: [
        {
          sourceId: "megaplay",
          label: "Backup Direct",
          playlist,
        },
      ],
    },
  };
}

const SAMPLE_VTT = `WEBVTT

00:00.000 --> 00:10.000
Hello from Zenkai subtitle track!
`;

function mediaMock(url: URL): {
  status?: number;
  contentType?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  json?: unknown;
} | undefined {
  if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
    return raceSource("https://otaku.test/media/clip.webm");
  }
  if (
    url.href === "https://otaku.test/media/clip.webm" ||
    (url.pathname === "/api/media" && url.searchParams.get("u") === "https://otaku.test/media/clip.webm")
  ) {
    return {
      status: 200,
      contentType: "video/webm",
      headers: {
        "access-control-allow-origin": "*",
        "accept-ranges": "bytes",
      },
      body: clip,
    };
  }
  if (
    url.href === "https://otaku.test/subs/en.vtt" ||
    (url.pathname === "/api/media" && url.searchParams.get("u") === "https://otaku.test/subs/en.vtt")
  ) {
    return {
      status: 200,
      contentType: "text/vtt; charset=utf-8",
      headers: { "access-control-allow-origin": "*" },
      body: SAMPLE_VTT,
    };
  }
}

test("desktop (1280x720): stage click/dblclick, menu dismissal, mutual exclusivity, z-index, controls, and timeline", async ({
  app,
  page,
}) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" && !msg.text().includes("ERR_FAILED")) {
      consoleErrors.push(msg.text());
    }
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.setViewportSize({ width: 1280, height: 720 });
  await app("/watch/can-1/1?lang=sub", { response: mediaMock });

  const video = page.locator("video");
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);

  // Start playing cleanly via Play button (or ensure playing state)
  await video.evaluate(async (v: HTMLVideoElement) => {
    v.muted = true;
    await v.play();
  });
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);

  const stage = page.locator("div.z-\\[15\\]");
  const stageBox = await stage.boundingBox();
  expect(stageBox).not.toBeNull();

  // 1) Desktop single-click on stage toggles pause reliably
  await page.mouse.click(stageBox!.x + stageBox!.width * 0.5, stageBox!.y + stageBox!.height * 0.4);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);

  // Click again to resume (wait >320ms so it's a distinct single click)
  await page.waitForTimeout(350);
  await page.mouse.click(stageBox!.x + stageBox!.width * 0.5, stageBox!.y + stageBox!.height * 0.4);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);

  // 2) Desktop double-click on the LEFT side (20% width) enters fullscreen WITHOUT pausing playback
  await page.waitForTimeout(350);
  await page.mouse.dblclick(stageBox!.x + stageBox!.width * 0.2, stageBox!.y + stageBox!.height * 0.4);
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement instanceof HTMLElement))
    .toBe(true);
  await page.waitForTimeout(260);
  expect(await video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);

  // Double-click on the RIGHT side (80% width) exits fullscreen WITHOUT pausing playback
  const fsStageBox = await stage.boundingBox();
  expect(fsStageBox).not.toBeNull();
  await page.waitForTimeout(350);
  await page.mouse.dblclick(fsStageBox!.x + fsStageBox!.width * 0.8, fsStageBox!.y + fsStageBox!.height * 0.4);
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement === null))
    .toBe(true);
  await page.waitForTimeout(260);
  expect(await video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);

  // 3) Opening Settings popover and clicking stage dismisses popover WITHOUT toggling play/pause
  await page.getByRole("button", { name: "Player tools and settings" }).click();
  const settingsDialog = page.getByRole("dialog", { name: "Player Settings" });
  await expect(settingsDialog).toBeVisible();

  // Verify z-index hierarchy: popover > dock > subtitles
  const zCheck = await page.evaluate(() => {
    const zOf = (sel: string) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const raw = getComputedStyle(el).zIndex;
      return raw === "auto" ? 0 : Number(raw);
    };
    return {
      popover: zOf('[role="dialog"][aria-label="Player Settings"]'),
      dock: zOf('[data-testid="player-controls-dock"]'),
      subs: zOf('[data-testid="player-subtitles"]'),
    };
  });
  expect(zCheck.popover).toBeGreaterThan(zCheck.dock!);
  if (zCheck.subs !== null) {
    expect(zCheck.dock).toBeGreaterThan(zCheck.subs);
  }

  // Click stage outside popover -> closes popover, video stays playing!
  const updatedStageBox = await stage.boundingBox();
  await page.mouse.click(updatedStageBox!.x + 80, updatedStageBox!.y + 80);
  await expect(settingsDialog).toHaveCount(0);
  await page.waitForTimeout(260);
  expect(await video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);

  // 4) Mutual exclusivity & WatchParty dismissal on stage click + Escape
  await page.getByRole("button", { name: "Player tools and settings" }).click();
  await page.getByRole("button", { name: /Liquid Watch Party/i }).click();
  const watchParty = page.getByTestId("watch-party-drawer");
  await expect(watchParty).toBeVisible();
  await expect(settingsDialog).toHaveCount(0);

  // Opening CC closes WatchParty
  await page.getByRole("button", { name: "Subtitles and captions" }).click();
  await expect(page.getByRole("dialog", { name: "Subtitles & Captions" })).toBeVisible();
  await expect(watchParty).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Subtitles & Captions" })).toHaveCount(0);

  // Re-open WatchParty and dismiss by clicking stage WITHOUT toggling play/pause
  await page.getByRole("button", { name: "Player tools and settings" }).click();
  await page.getByRole("button", { name: /Liquid Watch Party/i }).click();
  await expect(watchParty).toBeVisible();
  await page.mouse.click(updatedStageBox!.x + 80, updatedStageBox!.y + 80);
  await expect(watchParty).toHaveCount(0);
  await page.waitForTimeout(260);
  expect(await video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);

  // 5) Real clicks on Audio, Servers, Settings -> Speed, and Timeline scrub
  await page.getByRole("button", { name: "Audio and language" }).click();
  await expect(page.getByRole("dialog", { name: "Audio & Language" })).toBeVisible();
  await page.getByRole("button", { name: "Switch streaming server" }).click();
  await expect(page.getByRole("dialog", { name: "Ad-Free Direct Engines" })).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Audio & Language" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Timeline scrub updates currentTime cleanly (pause first so 1s clip doesn't finish before assertion)
  await video.evaluate((v: HTMLVideoElement) => {
    v.pause();
    v.currentTime = 0;
  });
  const timeline = page.getByRole("slider", { name: "Seek timeline" });
  const tlBox = await timeline.boundingBox();
  expect(tlBox).not.toBeNull();
  await page.mouse.click(tlBox!.x + tlBox!.width * 0.5, tlBox!.y + tlBox!.height * 0.5);
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => (v.duration > 0 ? v.currentTime / v.duration : 0)))
    .toBeGreaterThan(0.35);
  const ratio = await video.evaluate((v: HTMLVideoElement) => (v.duration > 0 ? v.currentTime / v.duration : 0));
  expect(ratio).toBeLessThan(0.65);

  // 6) Control bar layout geometry audit: zero overflow, zero clipping, zero overlap
  const dockAudit = await page.getByTestId("player-controls-dock").evaluate((dockEl: HTMLElement) => {
    const dockRect = dockEl.getBoundingClientRect();
    const row = dockEl.querySelector<HTMLElement>('[data-testid="player-control-row"]')!;
    const buttons = Array.from(row.querySelectorAll("button"))
      .filter((btn) => {
        const r = btn.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      })
      .map((btn) => {
        const r = btn.getBoundingClientRect();
        return { label: btn.getAttribute("aria-label") ?? "", left: r.left, right: r.right, top: r.top };
      })
      .sort((a, b) => a.left - b.left);

    const overlaps: string[] = [];
    for (let i = 1; i < buttons.length; i += 1) {
      if (buttons[i - 1].right > buttons[i].left + 0.5) {
        overlaps.push(`${buttons[i - 1].label} overlaps ${buttons[i].label}`);
      }
    }
    const clipped = buttons
      .filter((b) => b.left < dockRect.left - 0.5 || b.right > dockRect.right + 0.5)
      .map((b) => b.label);
    return {
      overflow: row.scrollWidth > row.clientWidth + 1,
      overlaps,
      clipped,
    };
  });

  expect(dockAudit.overflow).toBe(false);
  expect(dockAudit.overlaps).toEqual([]);
  expect(dockAudit.clipped).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test("mobile portrait (390x844): zero bar overflow with Sub/Dub + Server, >=44px targets, Server in Settings, and portaled WatchParty sheet", async ({
  app,
  page,
}) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" && !msg.text().includes("ERR_FAILED")) {
      consoleErrors.push(msg.text());
    }
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.setViewportSize({ width: 390, height: 844 });
  await app("/watch/can-1/1?lang=sub", { response: mediaMock });

  const video = page.locator("video");
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);

  // Verify control bar geometry at 390px: zero overflow, zero overlap, zero clipping, all >= 44px
  const audit = await page.getByTestId("player-controls-dock").evaluate((dockEl: HTMLElement) => {
    const dockRect = dockEl.getBoundingClientRect();
    const row = dockEl.querySelector<HTMLElement>('[data-testid="player-control-row"]')!;
    const buttons = Array.from(row.querySelectorAll("button"))
      .filter((btn) => {
        if (btn.getAttribute("aria-label") === "Toggle remaining time display") return false;
        const r = btn.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      })
      .map((btn) => {
        const r = btn.getBoundingClientRect();
        return {
          label: btn.getAttribute("aria-label") ?? "",
          left: r.left,
          right: r.right,
          width: r.width,
          height: r.height,
        };
      })
      .sort((a, b) => a.left - b.left);

    const overlaps: string[] = [];
    for (let i = 1; i < buttons.length; i += 1) {
      if (buttons[i - 1].right > buttons[i].left + 0.5) {
        overlaps.push(`${buttons[i - 1].label} overlaps ${buttons[i].label}`);
      }
    }
    const clipped = buttons
      .filter((b) => b.left < dockRect.left - 0.5 || b.right > dockRect.right + 0.5)
      .map((b) => b.label);
    return {
      overflow: row.scrollWidth > row.clientWidth + 1,
      buttons,
      overlaps,
      clipped,
    };
  });

  expect(audit.overflow).toBe(false);
  expect(audit.overlaps).toEqual([]);
  expect(audit.clipped).toEqual([]);
  for (const btn of audit.buttons) {
    expect(btn.width, `${btn.label} width`).toBeGreaterThanOrEqual(44);
    expect(btn.height, `${btn.label} height`).toBeGreaterThanOrEqual(44);
  }

  // Pause quick-pills are hidden on mobile portrait so they never collide with timeline/dock
  await expect(page.getByTestId("pause-recap-pill")).toBeHidden();
  await expect(page.getByTestId("pause-sign-lens-pill")).toBeHidden();

  // Streaming Server is reachable inside Settings sheet on narrow phones
  await page.getByRole("button", { name: "Player tools and settings" }).click();
  await expect(page.getByRole("dialog", { name: "Player Settings" })).toHaveAttribute(
    "data-menu-presentation",
    "sheet"
  );
  await page.getByRole("button", { name: /Streaming Server/i }).click();
  await expect(page.getByRole("dialog", { name: "Ad-Free Direct Engines" })).toBeVisible();
  await page.getByRole("button", { name: "Close Ad-Free Direct Engines" }).click();

  // WatchParty opens as a full usable portaled sheet on mobile portrait (not crushed to 74px!)
  await page.getByRole("button", { name: "Player tools and settings" }).click();
  await page.getByRole("button", { name: /Liquid Watch Party/i }).click();
  const wp = page.getByTestId("watch-party-drawer");
  await expect(wp).toBeVisible();
  await expect(wp).toHaveAttribute("data-menu-presentation", "sheet");
  const wpBox = await wp.boundingBox();
  expect(wpBox).not.toBeNull();
  expect(wpBox!.height).toBeGreaterThanOrEqual(200);
  const closeBox = await page.getByRole("button", { name: "Close Liquid Watch Party" }).boundingBox();
  expect(closeBox!.width).toBeGreaterThanOrEqual(44);
  expect(closeBox!.height).toBeGreaterThanOrEqual(44);
  await page.getByRole("button", { name: "Close Liquid Watch Party" }).click();
  await expect(wp).toHaveCount(0);

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test("mobile landscape (844x390): unclipped controls and side drawers for Settings and WatchParty", async ({
  app,
  page,
}) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" && !msg.text().includes("ERR_FAILED")) {
      consoleErrors.push(msg.text());
    }
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.setViewportSize({ width: 844, height: 390 });
  await app("/watch/can-1/1?lang=sub", { response: mediaMock });

  const video = page.locator("video");
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);

  // Settings opens as side drawer
  await page.getByRole("button", { name: "Player tools and settings" }).click();
  const settings = page.getByRole("dialog", { name: "Player Settings" });
  await expect(settings).toBeVisible();
  await expect(settings).toHaveAttribute("data-menu-presentation", "drawer");

  // WatchParty opens as unclipped side drawer
  await page.getByRole("button", { name: /Liquid Watch Party/i }).click();
  const wp = page.getByTestId("watch-party-drawer");
  await expect(wp).toBeVisible();
  await expect(wp).toHaveAttribute("data-menu-presentation", "drawer");
  const wpBox = await wp.boundingBox();
  expect(wpBox).not.toBeNull();
  expect(wpBox!.y).toBeGreaterThanOrEqual(-1);
  expect(wpBox!.y + wpBox!.height).toBeLessThanOrEqual(391);
  await page.getByRole("button", { name: "Close Liquid Watch Party" }).click();
  await expect(wp).toHaveCount(0);

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test("user-reported bugs: single pause icon, lower-area click-to-pause, working Skip buttons, compact bottom lock pill, and low timeline", async ({
  app,
  page,
}) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" && !msg.text().includes("ERR_FAILED")) {
      consoleErrors.push(msg.text());
    }
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.setViewportSize({ width: 1280, height: 720 });
  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return {
          json: {
            ok: true,
            sourceId: "vidhawk",
            label: "Fixture Direct",
            playlist: "https://otaku.test/media/clip.webm",
            intro: { start: 0, end: 5 },
            tracks: [
              {
                url: "https://otaku.test/subs/en.vtt",
                label: "English",
                lang: "en",
                default: true,
              },
            ],
            backups: [
              {
                sourceId: "megaplay",
                label: "Backup Direct",
                playlist: "https://otaku.test/media/clip.webm",
              },
            ],
          },
        };
      }
      return mediaMock(url);
    },
  });

  const player = page.getByTestId("zenkai-native-player");
  const video = page.locator("video");
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);

  await video.evaluate(async (v: HTMLVideoElement) => {
    v.muted = true;
    v.loop = true;
    v.currentTime = 0.2;
    await v.play();
  });
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);

  // 1) Bug 5: Timeline sits tightly near the bottom of the player (not floating high up)
  const timelineGeom = await page.evaluate(() => {
    const p = document.querySelector('[data-testid="zenkai-native-player"]')!.getBoundingClientRect();
    const tl = document.querySelector('[role="slider"][aria-label="Seek timeline"]')!.getBoundingClientRect();
    const row = document.querySelector('[data-testid="player-control-row"]')!.getBoundingClientRect();
    return {
      playerHeight: p.height,
      tlDistFromBottom: p.bottom - tl.bottom,
      rowDistFromBottom: p.bottom - row.bottom,
    };
  });
  expect(timelineGeom.tlDistFromBottom).toBeLessThanOrEqual(56);
  expect(timelineGeom.rowDistFromBottom).toBeLessThanOrEqual(12);

  // 2) Bug 3: Skip opening floating pill is clickable (not occluded by bottom dock) and jumps currentTime
  const skipPill = page.getByTestId("player-skip-pill");
  await expect(skipPill).toBeVisible();
  const skipZ = await page.evaluate(() => {
    const zOf = (sel: string) => Number(getComputedStyle(document.querySelector(sel)!).zIndex || 0);
    return {
      skip: zOf('[data-testid="player-skip-pill"]'),
      dock: zOf('[data-testid="player-controls-dock"]'),
    };
  });
  expect(skipZ.skip).toBeGreaterThan(skipZ.dock);
  await skipPill.click();
  await expect(skipPill).toHaveCount(0);
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThanOrEqual(4.5);

  // Verify +10s / -10s seek buttons work with real clicks
  await video.evaluate((v: HTMLVideoElement) => {
    v.pause();
    v.currentTime = 3;
  });
  await page.getByRole("button", { name: /Rewind \d+ seconds/ }).first().click();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeLessThan(1);

  await page.getByRole("button", { name: /Forward \d+ seconds/ }).first().click();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(2);

  // 3) Bug 1: Clicking Pause never renders two competing pause icons or bezel + center Play medallion together
  await video.evaluate(async (v: HTMLVideoElement) => {
    v.currentTime = 0.5;
    await v.play();
  });
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);

  // Clicking bottom-dock Pause switches icon immediately and does NOT flash duplicate center pause bezel
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(page.getByTestId("player-bezel-flash")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible();
  await expect(page.getByTestId("player-center-play-overlay")).toBeVisible();

  // Resume, then click stage to pause -> bezel pops while center Play medallion stays hidden until bezel finishes
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);
  await page.waitForTimeout(350);

  const stage = page.locator("div.z-\\[15\\]");
  const stageBox = await stage.boundingBox();
  expect(stageBox).not.toBeNull();
  await page.mouse.click(stageBox!.x + stageBox!.width * 0.5, stageBox!.y + stageBox!.height * 0.45);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
  // Immediately after stage pause, bottom dock already shows "Play" (never two pause buttons)
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible();
  // Never simultaneously render bezelFlash and center Play medallion
  const overlapCount = await page.evaluate(() => {
    const bezel = document.querySelector('[data-testid="player-bezel-flash"]');
    const center = document.querySelector('[data-testid="player-center-play-overlay"]');
    return bezel && center ? 2 : 1;
  });
  expect(overlapCount).toBe(1);

  // 4) Bug 2: Clicking in the lower part of the player (gradient scrim above timeline & empty gap in control row) toggles play/pause
  await page.waitForTimeout(500); // wait for bezel + double-click window to clear
  const lowerPoints = await page.evaluate(() => {
    const dock = document.querySelector('[data-testid="player-controls-dock"]')!.getBoundingClientRect();
    const tl = document.querySelector('[role="slider"][aria-label="Seek timeline"]')!.getBoundingClientRect();
    const row = document.querySelector('[data-testid="player-control-row"]')!.getBoundingClientRect();
    return {
      scrimX: dock.left + dock.width * 0.5,
      scrimY: dock.top + Math.max(4, (tl.top - dock.top) * 0.5),
      rowGapX: row.left + row.width * 0.45,
      rowGapY: row.top + row.height * 0.5,
    };
  });

  // Currently paused -> clicking lower gradient scrim above timeline starts playback
  await page.mouse.click(lowerPoints.scrimX, lowerPoints.scrimY);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);

  // Currently playing -> clicking empty gap inside the bottom control row pauses playback
  await page.waitForTimeout(350);
  await page.mouse.click(lowerPoints.rowGapX, lowerPoints.rowGapY);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);

  // 5) Bug 4: Screen Lock is clean, unobstructed, and shows a compact bottom-center floating unlock pill
  await page.getByRole("button", { name: "Lock player controls" }).click();
  const unlockPill = page.getByTestId("player-unlock-pill");
  await expect(unlockPill).toBeVisible();
  const lockAudit = await page.evaluate(() => {
    const p = document.querySelector('[data-testid="zenkai-native-player"]')!.getBoundingClientRect();
    const pill = document.querySelector('[data-testid="player-unlock-pill"]')!.getBoundingClientRect();
    const areaRatio = (pill.width * pill.height) / (p.width * p.height);
    return {
      width: pill.width,
      height: pill.height,
      areaRatio,
      inLowerHalf: pill.top > p.top + p.height * 0.5,
      centeredHorizontally: Math.abs((pill.left + pill.width / 2) - (p.left + p.width / 2)) < 8,
    };
  });
  expect(lockAudit.width).toBeLessThan(260);
  expect(lockAudit.height).toBeLessThanOrEqual(48);
  expect(lockAudit.areaRatio).toBeLessThan(0.05);
  expect(lockAudit.inLowerHalf).toBe(true);
  expect(lockAudit.centeredHorizontally).toBe(true);

  // Clicking stage while locked does NOT toggle playback
  const pausedBeforeLockedTap = await video.evaluate((v: HTMLVideoElement) => v.paused);
  await page.mouse.click(stageBox!.x + stageBox!.width * 0.5, stageBox!.y + stageBox!.height * 0.45);
  await page.waitForTimeout(260);
  expect(await video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(pausedBeforeLockedTap);

  // Clicking unlock restores HUD controls cleanly
  await unlockPill.click();
  await expect(unlockPill).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Lock player controls" })).toBeVisible();

  // Verify player bounding box stays intact
  expect(await player.boundingBox()).not.toBeNull();
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
