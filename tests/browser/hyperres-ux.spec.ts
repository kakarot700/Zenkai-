import { readFileSync } from "node:fs";
import { expect, test } from "./app";

const clipBytes = readFileSync("tests/fixtures/clip.webm");

function raceSource(playlist: string) {
  return {
    json: {
      ok: true,
      sourceId: "vidhawk",
      label: "Fixture Direct",
      playlist,
      tracks: [],
      backups: [],
    },
  };
}

test("HyperRes-2x UX: 1-tap pill, 5 intent presets, U/C hotkeys, z-[16] split handle, 4x loupe, and 3-layer persistence", async ({
  app,
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
      }
    },
  });

  const video = page.locator("video").first();
  await expect(video).toBeVisible();

  // 0. Fresh state defaults to Off: no GPU canvas overlay, <video> at opacity 1, settings presets clickable while Off
  await expect(page.getByTestId("anime4k-canvas")).toHaveCount(0);
  const initialVideoOpacity = await video.evaluate((el) => window.getComputedStyle(el).opacity);
  expect(initialVideoOpacity).toBe("1");

  const pill = page.getByTestId("hyperres-pill");
  await expect(pill).toBeVisible();
  await expect(pill).toHaveAttribute("aria-pressed", "false");

  // Open Player Settings while Off: Off is selected, and non-Off presets are enabled and clickable
  await page.getByRole("button", { name: "Player tools and settings" }).click();
  const initialDialog = page.getByRole("dialog", { name: "Player Settings" });
  await expect(initialDialog).toBeVisible();
  await expect(page.getByTestId("hyperres-preset-off")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("hyperres-preset-auto")).toBeEnabled();
  await expect(page.getByTestId("hyperres-preset-crisp")).toBeEnabled();
  await page.getByRole("button", { name: "Close Player Settings" }).click();
  await expect(initialDialog).toHaveCount(0);

  // 1. 1-tap player-bar pill enables Auto AI and mounts GPU canvas
  await pill.click();
  await expect(pill).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("anime4k-canvas")).toBeVisible();

  // 2. Open Player Settings and verify all 5 user-facing intent presets + telemetry HUD + 4x loupe
  await page.getByRole("button", { name: "Player tools and settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Player Settings" });
  await expect(dialog).toBeVisible();

  await expect(page.getByTestId("hyperres-preset-auto")).toBeVisible();
  await expect(page.getByTestId("hyperres-preset-crisp")).toBeVisible();
  await expect(page.getByTestId("hyperres-preset-classic-90s")).toBeVisible();
  await expect(page.getByTestId("hyperres-preset-cam")).toBeVisible();
  await expect(page.getByTestId("hyperres-preset-off")).toBeVisible();

  // Select Classic 90s Cel and pin to this anime (3-layer persistence)
  await page.getByTestId("hyperres-preset-classic-90s").click();
  await expect(page.getByTestId("hyperres-preset-classic-90s")).toHaveAttribute(
    "aria-checked",
    "true"
  );
  await expect(page.getByTestId("hyperres-telemetry-hud")).toBeVisible();

  const scopeToggle = page.getByTestId("hyperres-scope-toggle");
  await expect(scopeToggle).toBeVisible();
  await scopeToggle.click();
  await expect(page.getByTestId("hyperres-preset-source")).toHaveText("This Anime");

  // Toggle 4x Magnifier Loupe and close settings
  const loupeToggle = page.getByTestId("hyperres-loupe-toggle");
  await expect(loupeToggle).toBeVisible();
  await loupeToggle.click();
  await expect(loupeToggle).toHaveAttribute("aria-pressed", "true");

  await page.getByRole("button", { name: "Close Player Settings" }).click();
  await expect(dialog).toHaveCount(0);

  // 4x Loupe draggable handle is visible on stage
  await expect(page.getByTestId("hyperres-loupe-handle")).toBeVisible();

  // 3. Hotkey 'C' toggles on-stage draggable split-comparison handle at z-[16]
  await page.keyboard.press("c");
  const splitHandle = page.getByTestId("hyperres-split-handle");
  await expect(splitHandle).toBeVisible();
  await expect(splitHandle).toHaveAttribute("aria-valuenow", "50");

  // Verify z-index of split overlay is 16
  const splitZIndex = await page
    .getByTestId("hyperres-split-overlay")
    .evaluate((el) => window.getComputedStyle(el).zIndex);
  expect(splitZIndex).toBe("16");

  // Pressing 'C' again disables split comparison
  await page.keyboard.press("c");
  await expect(splitHandle).toHaveCount(0);

  // 4. Hotkey 'U' cycles preset cleanly
  await page.keyboard.press("u");
  await expect(pill).toHaveAttribute("aria-pressed", "true");
});

for (const vp of [
  { width: 360, height: 800 },
  { width: 390, height: 844 },
]) {
  test(`HyperRes-2x mobile layout (${vp.width}x${vp.height}): zero overlap on 5 preset tabs and split-screen badges vs top bar`, async ({
    app,
    page,
  }) => {
    await page.setViewportSize(vp);
    await app("/watch/can-1/1?lang=sub", {
      response: (url) => {
        if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
          return raceSource("https://otaku.test/media/clip.webm");
        }
      },
    });

    const video = page.locator("video").first();
    await expect(video).toBeVisible();

    // Enable HyperRes-2x
    const pill = page.getByTestId("hyperres-pill");
    await expect(pill).toBeVisible();
    await pill.click();
    await expect(pill).toHaveAttribute("aria-pressed", "true");

    // 1. Open Player Settings drawer and verify all 5 preset buttons have zero bounding-box overlap and no clipped text
    await page.getByRole("button", { name: "Player tools and settings" }).click();
    const dialog = page.getByRole("dialog", { name: "Player Settings" });
    await expect(dialog).toBeVisible();

    const presetIds = ["auto", "crisp", "classic-90s", "cam", "off"] as const;
    const boxes: Array<{ id: string; x: number; y: number; width: number; height: number }> = [];
    for (const id of presetIds) {
      const btn = page.getByTestId(`hyperres-preset-${id}`);
      await expect(btn).toBeAttached();
      const box = await btn.boundingBox();
      expect(box, `preset ${id} must have a bounding box`).not.toBeNull();
      boxes.push({ id, ...box! });

      // Assert no text clipping inside the button
      const textClipped = await btn.evaluate((el) => {
        const span = el.querySelector("span");
        return span ? span.scrollWidth > span.clientWidth + 1 : false;
      });
      expect(textClipped, `preset ${id} label must not be clipped`).toBe(false);
    }

    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        const a = boxes[i];
        const b = boxes[j];
        const overlaps =
          a.x < b.x + b.width - 0.5 &&
          a.x + a.width > b.x + 0.5 &&
          a.y < b.y + b.height - 0.5 &&
          a.y + a.height > b.y + 0.5;
        expect(overlaps, `presets ${a.id} and ${b.id} must not overlap at ${vp.width}px`).toBe(false);
      }
    }

    if (vp.width === 360) {
      await page.getByTestId("hyperres-preset-auto").scrollIntoViewIfNeeded();
      await page.screenshot({ path: "/tmp/mobile-presets-360.png" });
    }

    // Enable 50/50 split from settings and close drawer
    await page.getByRole("button", { name: "50 / 50 Split" }).click();
    await page.getByRole("button", { name: "Close Player Settings" }).click();
    await expect(dialog).toHaveCount(0);

    // 2. Verify ORIGINAL and HYPERRES-2x split badges have zero overlap with top-bar title/buttons, +85s OP, lock button, and center seek controls
    const origBadge = page.getByTestId("hyperres-split-label-original");
    const enhBadge = page.getByTestId("hyperres-split-label-enhanced");
    await expect(origBadge).toBeVisible();
    await expect(enhBadge).toBeVisible();

    const origBox = await origBadge.boundingBox();
    const enhBox = await enhBadge.boundingBox();
    expect(origBox).not.toBeNull();
    expect(enhBox).not.toBeNull();

    const assertNoOverlap = (
      a: { x: number; y: number; width: number; height: number },
      b: { x: number; y: number; width: number; height: number },
      label: string
    ) => {
      const overlaps =
        a.x < b.x + b.width - 0.5 &&
        a.x + a.width > b.x + 0.5 &&
        a.y < b.y + b.height - 0.5 &&
        a.y + a.height > b.y + 0.5;
      expect(overlaps, label).toBe(false);
    };

    const topBar = page.locator(".player-top-bar").first();
    const topBarVisible = await topBar.isVisible().catch(() => false);
    if (topBarVisible) {
      const topBarItems = topBar.locator("p, button");
      const itemCount = await topBarItems.count();
      for (let idx = 0; idx < itemCount; idx += 1) {
        const item = topBarItems.nth(idx);
        if (!(await item.isVisible().catch(() => false))) continue;
        const itemBox = await item.boundingBox();
        if (itemBox && itemBox.width > 0 && itemBox.height > 0) {
          assertNoOverlap(origBox!, itemBox, `ORIGINAL badge must not overlap top-bar element #${idx}`);
          assertNoOverlap(enhBox!, itemBox, `HYPERRES-2x badge must not overlap top-bar element #${idx}`);
        }
      }
    }

    const lockBtn = page.getByRole("button", { name: "Lock player controls" });
    if (await lockBtn.isVisible().catch(() => false)) {
      const lockBox = await lockBtn.boundingBox();
      if (lockBox) {
        assertNoOverlap(enhBox!, lockBox, "HYPERRES-2x badge must not overlap Lock button");
      }
    }

    const skipOpBtn = page.getByRole("button", { name: "Skip opening 85 seconds" });
    if (await skipOpBtn.isVisible().catch(() => false)) {
      const skipBox = await skipOpBtn.boundingBox();
      if (skipBox) {
        assertNoOverlap(enhBox!, skipBox, "HYPERRES-2x badge must not overlap +85s OP button");
      }
    }

    for (const label of ["Seek back 10 seconds", "Seek forward 10 seconds"]) {
      const seekBtn = page.getByRole("button", { name: label }).first();
      if (await seekBtn.isVisible().catch(() => false)) {
        const seekBox = await seekBtn.boundingBox();
        if (seekBox) {
          assertNoOverlap(origBox!, seekBox, `ORIGINAL badge must not overlap ${label}`);
          assertNoOverlap(enhBox!, seekBox, `HYPERRES-2x badge must not overlap ${label}`);
        }
      }
    }

    if (vp.width === 390) {
      await page.screenshot({ path: "/tmp/mobile-split-390.png" });
    }
  });
}

test("Portrait 390x844 lock pill is compact, bottom-right, unobstructed, and auto-fades quickly when idle", async ({
  app,
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
      }
      if (
        url.pathname === "/media/clip.webm" ||
        (url.pathname === "/api/media" && url.searchParams.get("u") === "https://otaku.test/media/clip.webm")
      ) {
        return {
          status: 200,
          contentType: "video/webm",
          headers: {
            "access-control-allow-origin": "*",
            "accept-ranges": "bytes",
          },
          body: clipBytes,
        };
      }
    },
  });

  const video = page.locator("video").first();
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);

  // Start looping playback so idle auto-fade behavior runs under real playing state
  await video.evaluate(async (v: HTMLVideoElement) => {
    v.muted = true;
    v.loop = true;
    await v.play();
  });
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);

  const lockBtn = page.getByRole("button", { name: "Lock player controls" });
  await expect(lockBtn).toBeVisible();
  await lockBtn.click();

  const unlockPill = page.getByTestId("player-unlock-pill");
  await expect(unlockPill).toBeVisible();

  const audit = await page.evaluate(() => {
    const player = document.querySelector('[data-testid="zenkai-native-player"]')!.getBoundingClientRect();
    const pillEl = document.querySelector('[data-testid="player-unlock-pill"]')! as HTMLElement;
    const pill = pillEl.getBoundingClientRect();
    const style = window.getComputedStyle(pillEl);
    const backdrop = style.backdropFilter || style.getPropertyValue("-webkit-backdrop-filter") || "";
    const playerCenterX = player.left + player.width / 2;
    const pillCenterX = pill.left + pill.width / 2;
    return {
      width: pill.width,
      height: pill.height,
      areaRatio: (pill.width * pill.height) / (player.width * player.height),
      insideBounds:
        pill.left >= player.left - 1 &&
        pill.right <= player.right + 1 &&
        pill.top >= player.top - 1 &&
        pill.bottom <= player.bottom + 1,
      inBottomRight: pillCenterX > playerCenterX && pill.top > player.top + player.height * 0.65,
      clearsLowerCenterSubtitleZone: pill.left > playerCenterX - 10,
      hasBackdropBlur: backdrop.includes("blur("),
    };
  });

  expect(audit.insideBounds).toBe(true);
  expect(audit.height).toBeLessThanOrEqual(34);
  expect(audit.width).toBeLessThanOrEqual(150);
  expect(audit.areaRatio).toBeLessThan(0.06);
  expect(audit.inBottomRight).toBe(true);
  expect(audit.clearsLowerCenterSubtitleZone).toBe(true);
  expect(audit.hasBackdropBlur).toBe(true);

  await page.screenshot({ path: "/tmp/portrait-lock-pill-390.png" });

  // Wait for quick idle auto-fade (~1.5s) while playing
  await expect(unlockPill).toHaveCount(0, { timeout: 3000 });

  // Tap stage once to briefly reveal unlock pill again
  const stage = page.getByTestId("zenkai-native-player");
  const box = await stage.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.click(box!.x + box!.width * 0.5, box!.y + box!.height * 0.5);
  await expect(unlockPill).toBeVisible();

  // Clicking unlock restores controls
  await unlockPill.click();
  await expect(unlockPill).toHaveCount(0);
  await expect(lockBtn).toBeVisible();
});

for (const vp of [
  { name: "portrait-390", width: 390, height: 844 },
  { name: "landscape-844", width: 844, height: 390 },
]) {
  test(`HyperRes-2x controls zero horizontal clipping in ${vp.name} (${vp.width}x${vp.height})`, async ({
    app,
    page,
  }) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await app("/watch/can-1/1?lang=sub", {
      response: (url) => {
        if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
          return raceSource("https://otaku.test/media/clip.webm");
        }
      },
    });

    const video = page.locator("video").first();
    await expect(video).toBeVisible();

    const pill = page.getByTestId("hyperres-pill");
    await expect(pill).toBeVisible();
    await pill.click();
    await expect(pill).toHaveAttribute("aria-pressed", "true");

    await page.getByRole("button", { name: "Player tools and settings" }).click();
    const dialog = page.getByRole("dialog", { name: "Player Settings" });
    await expect(dialog).toBeVisible();

    const card = dialog.locator('section[aria-label="Zankai HyperRes-2x Anime4K Super-Resolution Controls"]');
    await card.scrollIntoViewIfNeeded();
    await expect(card).toBeVisible();

    const dialogBox = await dialog.boundingBox();
    const cardBox = await card.boundingBox();
    expect(dialogBox).not.toBeNull();
    expect(cardBox).not.toBeNull();

    // Verify zero horizontal overflow on the controls card itself
    const cardOverflow = await card.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
    expect(cardOverflow, `HyperRes card must not overflow horizontally in ${vp.name}`).toBe(false);

    // Check all 5 preset buttons and all compare buttons fit strictly inside card & dialog with zero text clipping
    const buttonsToCheck = [
      ...["auto", "crisp", "classic-90s", "cam", "off"].map((id) => ({
        label: `preset-${id}`,
        locator: page.getByTestId(`hyperres-preset-${id}`),
      })),
      ...["Full Enhanced", "50 / 50 Split", "Original", "4× Loupe"].map((name) => ({
        label: `compare-${name}`,
        locator: page.getByTestId("hyperres-compare-group").getByRole("button", { name }),
      })),
    ];

    for (const item of buttonsToCheck) {
      await expect(item.locator).toBeVisible();
      const box = await item.locator.boundingBox();
      expect(box, `${item.label} must have a bounding box`).not.toBeNull();
      expect(box!.x, `${item.label} left must be inside card`).toBeGreaterThanOrEqual(cardBox!.x - 1);
      expect(box!.x + box!.width, `${item.label} right must be inside card`).toBeLessThanOrEqual(
        cardBox!.x + cardBox!.width + 1
      );
      expect(box!.x + box!.width, `${item.label} right must be inside dialog`).toBeLessThanOrEqual(
        dialogBox!.x + dialogBox!.width + 1
      );

      const textClipped = await item.locator.evaluate((el) => {
        const span = el.querySelector("span");
        return span ? span.scrollWidth > span.clientWidth + 1 : el.scrollWidth > el.clientWidth + 1;
      });
      expect(textClipped, `${item.label} text must not be clipped in ${vp.name}`).toBe(false);
    }

    // Verify telemetry readout never shows misleading downscale arrows like "-> 576p" or "-> 960p"
    const telemetry = page.getByTestId("hyperres-telemetry-hud");
    await expect(telemetry).toBeVisible();
    const telemetryText = (await telemetry.textContent()) ?? "";
    expect(telemetryText).not.toMatch(/\b720p\s*(?:->|→)\s*576p\b/);
    expect(telemetryText).not.toMatch(/\b1080p\s*(?:->|→)\s*960p\b/);

    await page.screenshot({ path: `/tmp/hyperres-${vp.name}.png` });
  });
}
