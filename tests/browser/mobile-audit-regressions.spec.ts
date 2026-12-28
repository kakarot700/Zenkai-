import { deferred, edges, expect, show, test } from "./app";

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

test.describe("Mobile Audit Regressions (PR #93)", () => {
  test("Bug 4 — Toggling Theater Mode preserves live <video> element with zero server re-racing", async ({
    app,
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 820 });
    let ep1RaceCount = 0;

    await app("/watch/can-1/1?lang=sub", {
      response: (url) => {
        if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
          if (url.searchParams.get("ep") === "1" && url.searchParams.get("lang") === "sub") {
            ep1RaceCount += 1;
          }
          return raceSource("https://otaku.test/media/clip.webm");
        }
      },
    });

    const video = page.locator("video[data-slot='A']").first();
    await expect(video).toBeVisible();
    // Wait briefly for any initial show/metadata hydration to settle
    await page.waitForTimeout(200);
    const initialRaceCount = ep1RaceCount;
    expect(initialRaceCount).toBeGreaterThanOrEqual(1);

    // Pause the short fixture clip so it does not auto-advance to ep 2 during the toggle
    await video.evaluate((el) => {
      const v = el as HTMLVideoElement & { __zenkaiIdentity?: string };
      v.pause();
      v.__zenkaiIdentity = "keep-alive-video";
    });

    // Enter Theater Mode and then exit via Escape
    const theaterBtn = page.getByRole("button", { name: /theater mode/i }).first();
    await expect(theaterBtn).toBeVisible();
    await theaterBtn.click();
    await page.waitForTimeout(150);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);

    // Exact same <video> DOM node must remain mounted and zero extra ep=1 /api/source?mode=race calls
    const identity = await page.locator("video[data-slot='A']").first().evaluate(
      (el) => (el as HTMLVideoElement & { __zenkaiIdentity?: string }).__zenkaiIdentity ?? null
    );
    expect(identity).toBe("keep-alive-video");
    expect(ep1RaceCount).toBe(initialRaceCount);
  });

  test("Bug 6 — Browse never flashes '0 titles · 1 filters active' while loading and uses singular filter grammar", async ({
    app,
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const searchGate = deferred();

    await app("/browse?genres=Action", {
      graphql: async ({ query }) => {
        if (query.includes("shows(")) {
          await searchGate.promise;
          return edges([show("act-1", "Action Fixture")]);
        }
        return undefined;
      },
    });

    // While shows() query is in-flight, must show Searching and NEVER '0 titles' or 'No titles matched'
    await expect(page.getByText("Searching the catalog…")).toBeVisible();
    await expect(page.getByText(/0 titles/i)).toHaveCount(0);
    await expect(page.getByText(/No titles matched/i)).toHaveCount(0);

    searchGate.resolve();

    // Once resolved, singular '1 title · 1 filter active' (never '1 filters active')
    await expect(page.getByText(/1 title · 1 filter active/i)).toBeVisible();
    await expect(page.getByText(/1 filters active/i)).toHaveCount(0);
  });

  test("Bug 7 — Mobile touch Player Settings hides desktop hotkey hints & keeps CAM pill unclipped at 360px", async ({
    app,
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await app("/watch/can-1/1?lang=sub", {
      response: (url) => {
        if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
          return raceSource("https://otaku.test/media/clip.webm");
        }
      },
    });

    const video = page.locator("video").first();
    await expect(video).toBeVisible();

    // Enable HyperRes-2x so the telemetry HUD & hotkey hint row renders inside Player Settings
    const pill = page.getByTestId("hyperres-pill");
    await expect(pill).toBeVisible();
    await pill.click();
    await expect(pill).toHaveAttribute("aria-pressed", "true");

    await page.getByRole("button", { name: "Player tools and settings" }).click();
    const dialog = page.getByRole("dialog", { name: "Player Settings" });
    await expect(dialog).toBeVisible();

    // Verify CAM pill can be scrolled into view cleanly inside the preset group without text clipping
    const camBtn = page.getByTestId("hyperres-preset-cam");
    await camBtn.scrollIntoViewIfNeeded();
    await expect(camBtn).toBeVisible();
    const camClipped = await camBtn.evaluate((el) => {
      const span = el.querySelector("span");
      return span ? span.scrollWidth > span.clientWidth + 1 : false;
    });
    expect(camClipped).toBe(false);

    // Verify hotkey hint and shortcuts button carry coarse-pointer hiding classes
    const hotkeyHintClass = await page
      .getByTestId("hyperres-hotkey-hint")
      .getAttribute("class");
    expect(hotkeyHintClass ?? "").toContain("hidden");
    expect(hotkeyHintClass ?? "").toContain("pointer:fine");

    const shortcutsBtnClass = await page
      .getByTestId("player-shortcuts-btn")
      .getAttribute("class");
    expect(shortcutsBtnClass ?? "").toContain("hidden");
    expect(shortcutsBtnClass ?? "").toContain("pointer:fine");
  });

  test("WatchAnime mobile portrait (390×844) renders visible icons in all transport buttons and keeps floating header clear of video stage", async ({
    app,
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });

    await app("/watch/can-1/1?lang=sub", {
      response: (url) => {
        if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
          return raceSource("https://otaku.test/media/clip.webm");
        }
      },
    });

    const stage = page.getByTestId("watch-player-stage");
    await expect(stage).toBeVisible();
    const transport = page.locator('[data-tour="watch-transport"]');
    await expect(transport).toBeVisible();

    // Every button in the episode transport bar must render a visible, non-zero-size, non-transparent SVG icon
    const transportAudit = await transport.evaluate((bar) => {
      const buttons = Array.from(bar.querySelectorAll("button"));
      return buttons.map((btn) => {
        const svgs = Array.from(btn.querySelectorAll("svg"));
        const visibleSvgs = svgs.filter((svg) => {
          const rect = svg.getBoundingClientRect();
          const style = getComputedStyle(svg);
          const opacity = Number.parseFloat(style.opacity || "1");
          const color = style.color || "";
          const isTransparent =
            color === "transparent" || /^rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)$/.test(color);
          return (
            rect.width >= 10 &&
            rect.height >= 10 &&
            style.display !== "none" &&
            style.visibility !== "hidden" &&
            opacity > 0 &&
            !isTransparent
          );
        });
        return {
          label: btn.getAttribute("aria-label") ?? "",
          svgCount: svgs.length,
          visibleSvgCount: visibleSvgs.length,
        };
      });
    });

    expect(transportAudit.length).toBeGreaterThanOrEqual(4);
    for (const item of transportAudit) {
      expect(
        item.visibleSvgCount,
        `Transport button "${item.label}" must render at least one visible SVG icon`
      ).toBeGreaterThanOrEqual(1);
    }

    // Floating header must not overlap the top edge of the video stage (both default and with mobile safe-area inset)
    const measureClearance = () =>
      page.evaluate(() => {
        const nav = document.querySelector("nav.liquid-watch-nav");
        const stageEl = document.querySelector('[data-testid="watch-player-stage"]');
        if (!nav || !stageEl) return null;
        const navRect = nav.getBoundingClientRect();
        const stageRect = stageEl.getBoundingClientRect();
        return {
          navBottom: navRect.bottom,
          stageTop: stageRect.top,
          clearance: stageRect.top - navRect.bottom,
        };
      });

    const defaultClearance = await measureClearance();
    expect(defaultClearance).not.toBeNull();
    expect(defaultClearance!.navBottom).toBeLessThanOrEqual(defaultClearance!.stageTop);
    expect(defaultClearance!.clearance).toBeGreaterThanOrEqual(8);

    // Simulate mobile portrait status-bar / notch safe-area-inset-top (e.g. 32px Android / 47px iOS)
    for (const safeTopPx of [32, 47]) {
      await page.evaluate((px) => {
        document.documentElement.style.setProperty("--watch-safe-top", `${px}px`);
      }, safeTopPx);
      const insetClearance = await measureClearance();
      expect(insetClearance).not.toBeNull();
      expect(
        insetClearance!.navBottom,
        `Floating header must not overlap video stage with safe-area-inset-top=${safeTopPx}px`
      ).toBeLessThanOrEqual(insetClearance!.stageTop);
      expect(insetClearance!.clearance).toBeGreaterThanOrEqual(8);
    }
  });
});
