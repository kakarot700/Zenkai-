import { test, expect, show, edges } from "./app";

const CATALOG_SHOWS = Array.from({ length: 12 }, (_, idx) =>
  show(`show-${idx + 1}`, `Fixture Anime ${idx + 1}`, 100 + idx)
);

test("2 GB / 4-core Android WebView resolves to lite tier with zero SVG filters while preserving real backdrop-filter Liquid Glass", async ({
  page,
  app,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgent", {
      value:
        "Mozilla/5.0 (Linux; Android 10; Moto G Play Build/QPYS; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.122 Mobile Safari/537.36",
      configurable: true,
    });
    Object.defineProperty(navigator, "hardwareConcurrency", {
      value: 4,
      configurable: true,
    });
    Object.defineProperty(navigator, "deviceMemory", {
      value: 2,
      configurable: true,
    });
  });

  await app("/browse", {
    graphql: ({ query }) => (query.includes("shows(") ? edges(CATALOG_SHOWS) : undefined),
  });

  await expect(page.locator("html")).toHaveAttribute("data-graphics-tier", "lite");
  await expect(page.locator("html")).not.toHaveAttribute("data-glass-mode", /.+/);
  await expect(page.locator("html")).toHaveAttribute("data-lite-glass", "on");
  await expect(page.locator("html")).toHaveAttribute("data-glass-optics", "off");

  const filterCount = await page.locator(".liquid-filter-defs filter").count();
  expect(filterCount).toBe(0);

  // Wait for cards and Glass Window / sub-res chrome layers to mount
  await expect(page.locator(".media-badge").first()).toBeVisible();
  await expect(page.locator(".glass .bf-clip__inner").first()).toBeAttached();

  const computed = await page.evaluate(() => {
    const readBackdrop = (el: Element | null) =>
      el ? getComputedStyle(el).backdropFilter : null;

    const probeRoot = document.createElement("div");
    probeRoot.innerHTML = `
      <div class="card-light" id="probe-card-light">Card</div>
      <button class="watch-exit" id="probe-watch-exit">Exit</button>
      <img class="anime-backdrop__ambient" id="probe-ambient" alt="" />
    `;
    document.body.appendChild(probeRoot);

    const glassSubRes = document.querySelector(".glass .bf-clip__inner");
    const result = {
      glassBackdrop: readBackdrop(glassSubRes ?? document.querySelector(".glass")),
      cardLightBackdrop: readBackdrop(document.getElementById("probe-card-light")),
      badgeBackdrop: readBackdrop(document.querySelector(".media-badge")),
      watchExitBackdrop: readBackdrop(document.getElementById("probe-watch-exit")),
      ambientFilter: getComputedStyle(document.getElementById("probe-ambient")!).filter,
      fallbackBlurVar: getComputedStyle(document.documentElement)
        .getPropertyValue("--liquid-fallback-blur")
        .trim(),
    };

    probeRoot.remove();
    return result;
  });

  expect(computed.glassBackdrop).toContain("blur(");
  expect(computed.cardLightBackdrop).toContain("blur(");
  expect(computed.watchExitBackdrop).toContain("blur(");
  expect(computed.fallbackBlurVar).toBe("10px");
  expect(computed.badgeBackdrop).toBe("none");
  expect(computed.ambientFilter).toBe("none");
});

test("8 GB / 8-core flagship Android WebView resolves to balanced tier with CSS layered glass and zero SVG filters", async ({
  page,
  app,
}) => {
  await page.setViewportSize({ width: 412, height: 915 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgent", {
      value:
        "Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro Build/UP1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.122 Mobile Safari/537.36",
      configurable: true,
    });
    Object.defineProperty(navigator, "hardwareConcurrency", {
      value: 8,
      configurable: true,
    });
    Object.defineProperty(navigator, "deviceMemory", {
      value: 8,
      configurable: true,
    });
  });

  await app("/browse", {
    graphql: ({ query }) => (query.includes("shows(") ? edges(CATALOG_SHOWS) : undefined),
  });

  await expect(page.locator("html")).toHaveAttribute("data-graphics-tier", "balanced");
  await expect(page.locator("html")).toHaveAttribute("data-lite-glass", "off");
  await expect(page.locator("html")).toHaveAttribute("data-glass-optics", "off");

  const filterCount = await page.locator(".liquid-filter-defs filter").count();
  expect(filterCount).toBe(0);

  await expect(page.locator(".media-badge").first()).toBeVisible();
  await expect(page.locator(".media-badge").first()).toHaveCSS("backdrop-filter", "none");
});

test("Desktop Chromium retains chrome-only live refraction, excludes AnimeCard buttons, and cleans up on Lite/Balanced toggle", async ({
  page,
  app,
}) => {
  await app("/browse", {
    graphql: ({ query }) => (query.includes("shows(") ? edges(CATALOG_SHOWS) : undefined),
  });

  await expect(page.locator("html")).toHaveAttribute("data-graphics-tier", "full");
  await expect(page.locator("html")).toHaveAttribute("data-lite-glass", "off");
  await expect(page.locator("html")).toHaveAttribute("data-glass-optics", "on");

  // Wait for floating navigation chrome to receive live SVG bezel refraction
  await expect(page.locator(".liquid-brand")).toHaveAttribute("data-liquid-lens", "ready");
  await expect(page.locator(".liquid-toolbar")).toHaveAttribute("data-liquid-lens", "ready");

  const desktopStats = await page.evaluate(() => {
    const filters = document.querySelectorAll(".liquid-filter-defs filter").length;
    const lensNodes = Array.from(document.querySelectorAll<HTMLElement>("[data-liquid-lens='ready']"));
    const nonChromeLenses = lensNodes.filter(
      (el) =>
        !el.matches(
          ".liquid-brand, .liquid-navigation .liquid-segmented, .liquid-toolbar, .liquid-mobile-dock, .liquid-popover, .liquid-sheet, .liquid-composer, .liquid-watch-nav"
        )
    );
    const quickPlayGlassButtons = document.querySelectorAll(
      'button[aria-label*="Episode 1 now"].glass, button[aria-label*="Episode 1 now"][data-liquid-lens]'
    ).length;
    return {
      filters,
      lensCount: lensNodes.length,
      nonChromeLensCount: nonChromeLenses.length,
      quickPlayGlassButtons,
    };
  });

  expect(desktopStats.filters).toBeGreaterThan(0);
  expect(desktopStats.filters).toBeLessThanOrEqual(8);
  expect(desktopStats.nonChromeLensCount).toBe(0);
  expect(desktopStats.quickPlayGlassButtons).toBe(0);

  // Open Liquid Glass settings popover and switch to Balanced
  await page.getByRole("button", { name: /appearance/i }).click();
  const dialog = page.getByRole("dialog", { name: /liquid glass/i });
  await expect(dialog).toBeVisible();

  await dialog.getByRole("button", { name: "Balanced", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-graphics-tier", "balanced");
  await expect(page.locator("html")).toHaveAttribute("data-lite-glass", "off");
  await expect(page.locator("html")).toHaveAttribute("data-glass-optics", "off");
  await expect(page.locator(".liquid-filter-defs filter")).toHaveCount(0);

  // Media badges must have no backdrop-filter in balanced tier
  await expect(page.locator(".media-badge").first()).toHaveCSS("backdrop-filter", "none");

  // Switch to Lite mode and confirm all filters & inline --liquid-filter styles are removed
  await dialog.getByRole("button", { name: "Lite", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-graphics-tier", "lite");
  await expect(page.locator("html")).toHaveAttribute("data-lite-glass", "on");
  await expect(page.locator("html")).toHaveAttribute("data-glass-optics", "off");
  await expect(page.locator(".liquid-filter-defs filter")).toHaveCount(0);

  const leftoverLiquidFilter = await page.evaluate(() => {
    return Array.from(document.querySelectorAll<HTMLElement>("*")).some(
      (el) => Boolean(el.style.getPropertyValue("--liquid-filter"))
    );
  });
  expect(leftoverLiquidFilter).toBe(false);

  // Verify updated Lite Glass description in GlassSettings
  await expect(dialog.getByText("Real sub-res backdrop blur · optics off")).toBeVisible();
});

test("Scrolling cards mount pre-blurred 1/4-res Glass Window and BackToTop stays position: fixed", async ({
  page,
  app,
}) => {
  await app("/", {
    graphql: ({ query }) => (query.includes("shows(") ? edges(CATALOG_SHOWS) : undefined),
  });

  // Wait for pre-blurred wallpaper Glass Window to mount on scrolling dashboard cards
  const glassWindowImg = page.locator('[data-glass-window="ready"] .lg-backdrop-clip > img.lg-backdrop-img').first();
  await expect(glassWindowImg).toBeAttached({ timeout: 10000 });
  await expect(glassWindowImg).toHaveAttribute("decoding", "sync");

  // Scroll down so BackToTop appears and verify position: fixed survived PostCSS flattening
  await page.evaluate(() => window.scrollTo(0, 700));
  const backToTop = page.locator(".back-to-top-fab");
  await expect(backToTop).toBeVisible();
  await expect(backToTop).toHaveCSS("position", "fixed");
});
