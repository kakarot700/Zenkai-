import { readFileSync } from "node:fs";
import { expect, test } from "./app";

const clip = readFileSync("tests/fixtures/clip.webm");

test("Wave C: Spoiler-Gated Discussion Pulse, Timestamped Bookmarks, Audio-Only Mode, Quote Card & Companion Remote", async ({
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
      if (url.pathname === "/api/discussion") {
        return {
          json: {
            title: "Canary Show",
            episode: 1,
            fetchedAt: Date.now(),
            degraded: false,
            redditThreads: [
              {
                id: "rd-1",
                title: "Canary Show - Episode 1 discussion",
                url: "https://www.reddit.com/r/anime/comments/rd1/canary_show_ep1/",
                score: 3840,
                numComments: 812,
                author: "AutoLovepon",
                createdUtc: Math.floor(Date.now() / 1000) - 3600,
                flair: "Episode",
              },
            ],
            anilistActivity: [
              {
                id: 77,
                userName: "Sora",
                status: "watched episode",
                progress: "1",
                likeCount: 19,
                replyCount: 4,
                createdAt: Math.floor(Date.now() / 1000) - 1800,
                siteUrl: "https://anilist.co/activity/77",
              },
            ],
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

  // 1. NativePlayer renders cleanly; pause immediately so the 8s fixture clip stays below 80%
  const video = page.locator("video").first();
  await expect(video).toBeVisible({ timeout: 15_000 });
  await video.evaluate((el) => {
    const v = el as HTMLVideoElement;
    v.pause();
    v.currentTime = 1;
  });

  // 2. Spoiler-Gated Episode Discussion Pulse starts locked below the player
  const discussionSection = page.getByTestId("episode-discussion-pulse");
  await discussionSection.scrollIntoViewIfNeeded();
  await expect(discussionSection).toBeVisible({ timeout: 10_000 });
  const revealBtn = page.getByTestId("reveal-discussion-btn");
  await expect(revealBtn).toBeVisible();
  await revealBtn.click();

  // Verify unlocked mocked r/anime + AniList community items
  await expect(discussionSection).toContainText("Canary Show - Episode 1 discussion", {
    timeout: 10_000,
  });
  await expect(discussionSection).toContainText("Sora");

  // 3. Add a Personal Timestamped Bookmark alongside Discussion Pulse
  await page.getByTestId("bookmark-note-input").fill("Opening sakuga sequence");
  await page.getByTestId("bookmark-save-btn").click();
  await expect(discussionSection).toContainText("Opening sakuga sequence");

  await page.screenshot({ path: "/tmp/wave-c-discussion.png" });

  // Delete the bookmark cleanly
  await page.getByRole("button", { name: /delete bookmark/i }).first().click();
  await expect(discussionSection).not.toContainText("Opening sakuga sequence");

  // 4. Open Player Tools -> verify Wave C Quote Card, Audio-Only Mode, and TV Remote
  await page.evaluate(() => window.scrollTo(0, 0));
  const toolsBtn = page.getByRole("button", { name: /player tools|more tools|settings/i }).first();
  await expect(toolsBtn).toBeVisible({ timeout: 10_000 });
  await toolsBtn.click();

  await expect(page.getByTestId("open-quote-card-btn")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId("toggle-audio-only-btn")).toBeVisible();
  await expect(page.getByTestId("open-companion-remote-btn")).toBeVisible();

  // Toggle Background Audio-Only Mode and capture screenshot
  await page.getByTestId("toggle-audio-only-btn").click();
  const audioOnlyStage = page.getByTestId("audio-only-stage");
  await expect(audioOnlyStage).toBeVisible({ timeout: 5_000 });
  await page.screenshot({ path: "/tmp/wave-c-audio-only.png" });

  // Return to Video
  await page.getByRole("button", { name: /return to video/i }).click();
  await expect(audioOnlyStage).toBeHidden();

  // Open Quote Card Maker modal
  await toolsBtn.click();
  await page.getByTestId("open-quote-card-btn").click();
  await expect(page.getByRole("dialog", { name: /quote|reaction/i })).toBeVisible({ timeout: 10_000 });
  await page.getByRole("button", { name: /close/i }).first().click();

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
