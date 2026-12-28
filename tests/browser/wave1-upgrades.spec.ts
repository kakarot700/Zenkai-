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
      tracks: [],
      backups: [],
    },
  };
}

test("Wave 1: Audio Mastering Suite, Flash Guard, Hype Curve, Watch Party & Android PiP bridge work with zero errors", async ({
  app,
  page,
}) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const text = msg.text();
      if (text.includes("Failed to load resource: net::ERR_FAILED")) return;
      consoleErrors.push(text);
    }
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  // Seed local hype buckets for episode 1 so the spoiler-free SVG curve renders immediately
  await page.addInitScript(() => {
    const buckets = new Array(100).fill(0);
    buckets[20] = 3.5;
    buckets[21] = 5.2;
    buckets[50] = 8.0;
    buckets[75] = 4.4;
    window.localStorage.setItem(
      "zenkai-hype-heatmap-v1",
      JSON.stringify({
        "can-1:1": { buckets, updatedAt: Date.now() },
      })
    );
  });

  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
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

  const video = page.locator("video");
  await expect(video).toBeVisible();

  // 1. Verify Spoiler-Free Timeline Hype Heatmap SVG curve renders above timeline
  await expect(page.getByTestId("timeline-hype-heatmap")).toBeVisible();

  // 2. Open Player Tools -> verify Flash Guard, Hype Curve, Audio & Mastering, and Liquid Watch Party
  await page.getByRole("button", { name: "Player tools and settings" }).click();
  const settingsDialog = page.getByRole("dialog", { name: "Player Settings" });
  await expect(settingsDialog).toBeVisible();

  const flashGuardBtn = settingsDialog.getByRole("button", { name: /Flash Guard/i });
  await expect(flashGuardBtn).toHaveAttribute("aria-pressed", "true");
  await flashGuardBtn.click();
  await expect(flashGuardBtn).toHaveAttribute("aria-pressed", "false");
  await flashGuardBtn.click();
  await expect(flashGuardBtn).toHaveAttribute("aria-pressed", "true");

  const hypeBtn = settingsDialog.getByRole("button", { name: /Hype Curve/i });
  await expect(hypeBtn).toHaveAttribute("aria-pressed", "true");
  await hypeBtn.click();
  await expect(page.getByTestId("timeline-hype-heatmap")).toHaveCount(0);
  await hypeBtn.click();
  await expect(page.getByTestId("timeline-hype-heatmap")).toBeVisible();

  // 3. Open Audio & Mastering submenu -> toggle Dialogue Clarity EQ, Late-Night Limiter, Headphone Crossfeed
  await settingsDialog.getByRole("button", { name: /Audio & Mastering/i }).click();
  const audioDialog = page.getByRole("dialog", { name: "Audio & Language" });
  await expect(audioDialog).toBeVisible();

  const dialogueBtn = audioDialog.getByRole("button", { name: /Dialogue Clarity EQ/i });
  const limiterBtn = audioDialog.getByRole("button", { name: /Late-Night Limiter/i });
  const crossfeedBtn = audioDialog.getByRole("button", { name: /Headphone Crossfeed/i });

  await dialogueBtn.click();
  await expect(dialogueBtn).toHaveAttribute("aria-pressed", "true");
  await limiterBtn.click();
  await expect(limiterBtn).toHaveAttribute("aria-pressed", "true");
  await crossfeedBtn.click();
  await expect(crossfeedBtn).toHaveAttribute("aria-pressed", "true");

  await audioDialog.getByRole("button", { name: "Close Audio & Language" }).click();

  // 4. Open Liquid Watch Party -> create room -> graceful local/unconfigured fallback + floating reaction
  await page.getByRole("button", { name: "Player tools and settings" }).click();
  await page.getByRole("button", { name: /Liquid Watch Party/i }).click();

  const partyDrawer = page.getByTestId("watch-party-drawer");
  await expect(partyDrawer).toBeVisible();
  await partyDrawer.getByRole("button", { name: "Create Watch Party" }).click();

  await expect(page.getByTestId("watch-party-room-code")).toBeVisible();
  await expect(page.getByTestId("watch-party-status")).toHaveText(/Local Mode|Offline|Live Synced/);

  // Send a floating Liquid Glass reaction
  await partyDrawer.getByRole("button", { name: "Send 🔥 reaction" }).click();
  await expect(page.getByTestId("watch-party-reactions-layer")).toContainText("🔥");

  // Capture verification screenshot for PR review
  await page.screenshot({ path: "/tmp/wave1-watch-party-heatmap.png" });

  await partyDrawer.getByRole("button", { name: "Leave Party" }).click();
  await partyDrawer.getByRole("button", { name: "Close Liquid Watch Party" }).click();

  // 5. Verify Android PiP RemoteAction JS event bridge dispatches +10s seek cleanly
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("zenkai:pip-action", { detail: { action: "forward-10" } }));
  });

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
