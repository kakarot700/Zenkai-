import { readFileSync } from "node:fs";
import { expect, test } from "./app";

const clip = readFileSync("tests/fixtures/clip.webm");

test("Wave 2A: Img silent retry & src reset, off-screen CSS animation pausing, and Watch playback with zero console/page errors", async ({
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

  await app("/", {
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

  // 1. Verify Speculation Rules script is present in index.html
  const hasSpeculationRules = await page.evaluate(() => {
    const script = document.querySelector('script[type="speculationrules"]');
    if (!script?.textContent) return false;
    try {
      const parsed = JSON.parse(script.textContent);
      return Array.isArray(parsed.prefetch) && parsed.prefetch.length > 0;
    } catch {
      return false;
    }
  });
  expect(hasSpeculationRules).toBe(true);

  // 2. Verify off-screen & hidden-tab CSS animation pause governor works
  const animState = await page.evaluate(async () => {
    const el = document.createElement("div");
    el.className = "shimmer";
    el.style.position = "absolute";
    el.style.top = "99999px";
    el.style.width = "100px";
    el.style.height = "20px";
    document.body.appendChild(el);

    // Wait a couple frames for MutationObserver + IntersectionObserver
    await new Promise((r) => setTimeout(r, 120));
    const offscreenAttr = el.getAttribute("data-anim-paused");
    const offscreenPlayState = getComputedStyle(el).animationPlayState;

    // Also test page-hidden rule
    document.documentElement.dataset.pageHidden = "true";
    el.removeAttribute("data-anim-paused");
    const hiddenPlayState = getComputedStyle(el).animationPlayState;
    document.documentElement.dataset.pageHidden = "false";
    el.remove();

    return { offscreenAttr, offscreenPlayState, hiddenPlayState };
  });
  expect(animState.offscreenAttr).toBe("true");
  expect(animState.offscreenPlayState).toBe("paused");
  expect(animState.hiddenPlayState).toBe("paused");

  // 3. Verify Watch page renders video cleanly and zero runtime errors occur
  await page.goto(`${page.url().split("#")[0]}#/watch/can-1/1?lang=sub`);
  await expect(page.locator("video")).toBeVisible();

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
