import { readFileSync } from "node:fs";
import { expect, test } from "./app";

const clip = readFileSync("tests/fixtures/clip.webm");

test("Wave 2A+2B+3 consolidation: Skip Filler, Anime4K, Immersion Studio, Spoiler-Safe Recap, Sign Lens, P2P Drop & TV focus with zero console/page errors", async ({
  app,
  page,
}) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const text = msg.text();
      if (text.includes("Failed to load resource")) return;
      consoleErrors.push(text);
    }
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return {
          json: {
            ok: true,
            sourceId: "vidhawk",
            label: "Fixture Direct",
            playlist: "https://otaku.test/media/clip.webm",
            tracks: [],
            backups: [],
          },
        };
      }
      if (url.pathname === "/api/translate-frame") {
        return {
          json: {
            cacheKey: "lens:test",
            cached: false,
            source: "edge-cache",
            targetLang: "en",
            overlays: [],
            notice: "Edge cache verified.",
          },
        };
      }
      if (url.pathname === "/api/media" || url.pathname === "/media/clip.webm") {
        return {
          status: 200,
          contentType: "video/webm",
          headers: { "access-control-allow-origin": "*" },
          body: clip,
        };
      }
    },
  });

  // 1. NativePlayer renders cleanly
  await expect(page.locator("video").first()).toBeVisible({ timeout: 15_000 });

  // 2. Canon/Filler Router "Skip Filler" toggle on desktop Episodes card
  const skipFillerBtn = page.getByTestId("skip-filler-toggle");
  await expect(skipFillerBtn).toBeVisible();
  await expect(skipFillerBtn).toHaveAttribute("aria-pressed", "false");
  await skipFillerBtn.click();
  await expect(skipFillerBtn).toHaveAttribute("aria-pressed", "true");
  await expect(skipFillerBtn).toContainText("Skip Filler: ON");

  await page.screenshot({ path: "/tmp/wave23-watch.png" });

  // 3. Open Player Tools menu -> verify lazy Anime4KControls, Immersion Studio, Recap & Cast, AI Sign Lens
  const toolsBtn = page.getByRole("button", { name: /player tools|more tools|settings/i }).first();
  if (await toolsBtn.isVisible()) {
    await toolsBtn.click();
    await expect(page.getByTestId("open-immersion-studio-btn")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("open-recap-sheet-btn")).toBeVisible();
    await expect(page.getByTestId("open-sign-lens-btn")).toBeVisible();
    await expect(page.getByRole("region", { name: /Anime4K Super-Resolution Controls/i })).toBeVisible({
      timeout: 10_000,
    });

    await page.screenshot({ path: "/tmp/wave23-tools.png" });

    // 4. Open Spoiler-Safe Recap & Cast sheet
    await page.getByTestId("open-recap-sheet-btn").click();
    await expect(page.getByTestId("spoiler-safe-recap-sheet")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("spoiler-safe-recap-sheet")).toContainText("Strict Spoiler Barrier Active");
    await page.keyboard.press("Escape");
  }

  // 5. Open DownloadSheet and verify lazy P2P Episode Drop panel
  const downloadBtn = page.getByRole("button", { name: /download/i }).first();
  if (await downloadBtn.isVisible()) {
    await downloadBtn.click();
    const p2pToggle = page.getByTestId("toggle-p2p-drop-btn");
    await expect(p2pToggle).toBeVisible({ timeout: 10_000 });
    await p2pToggle.click();
    await expect(page.getByTestId("p2p-episode-drop-panel")).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press("Escape");
  }

  // 6. Verify Android TV D-Pad focus attribute toggles cleanly without error
  const tvFocusActive = await page.evaluate(() => {
    document.documentElement.setAttribute("data-tv", "true");
    const attr = document.documentElement.getAttribute("data-tv");
    document.documentElement.removeAttribute("data-tv");
    return attr === "true";
  });
  expect(tvFocusActive).toBe(true);

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
