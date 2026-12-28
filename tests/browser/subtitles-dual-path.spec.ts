import { readFileSync } from "node:fs";
import { expect, test } from "./app";

const clip = readFileSync("tests/fixtures/clip.webm");

const RICH_VTT = `WEBVTT

STYLE
::cue(.speaker) {
  color: #9eeeff;
}

00:00:00.000 --> 00:00:10.000 line:8% align:center
<b>SHIBUYA CROSSING</b>

00:00:00.000 --> 00:00:10.000 line:90% align:center
<ruby>漢字<rt>かんじ</rt></ruby> — <i>Remember</i>, <u>stay</u> <c.yellow>sharp</c>!
`;

const SAMPLE_ASS = `[Script Info]
Title: Dual Path Test
ScriptType: v4.00+
PlayResX: 1280
PlayResY: 720

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Liberation Sans,44,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,1,2,30,30,30,1
Style: TopSign,Liberation Sans,38,&H007AE8FF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,2,0,8,30,30,24,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:10.00,TopSign,,0,0,0,,{\\an8}TOKYO STATION
Dialogue: 0,0:00:00.00,0:00:10.00,Default,,0,0,0,,ASS typesetting active!
`;

function sourceWithDualTracks() {
  return {
    json: {
      ok: true,
      sourceId: "vidhawk",
      label: "Fixture Direct",
      playlist: "https://otaku.test/media/clip.webm",
      tracks: [
        { url: "https://subs.test/en-rich.vtt", label: "English (VTT)" },
        { url: "https://subs.test/en-typeset.ass", label: "English (ASS)" },
      ],
      backups: [],
    },
  };
}

test("renders rich WebVTT (ruby/rt, bold/italic/underline/color, top+bottom bands), adjusts 50ms sync via hotkeys & menu, and lazy-loads/disposes ASS WASM", async ({
  app,
  page,
}) => {
  const requestedAssets: string[] = [];
  page.on("request", (req) => {
    const u = req.url();
    if (u.includes("/assets/")) requestedAssets.push(u);
  });

  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return sourceWithDualTracks();
      }
      if (url.pathname === "/api/media") {
        const target = url.searchParams.get("u") ?? "";
        if (target.includes("clip.webm")) {
          return {
            status: 200,
            contentType: "video/webm",
            headers: { "access-control-allow-origin": "*" },
            body: clip,
          };
        }
        if (target.includes("en-rich.vtt")) {
          return { status: 200, contentType: "text/vtt; charset=utf-8", body: RICH_VTT };
        }
        if (target.includes("en-typeset.ass")) {
          return { status: 200, contentType: "text/plain; charset=utf-8", body: SAMPLE_ASS };
        }
      }
    },
  });

  const video = page.locator("video");
  await expect(video).toBeVisible();

  // 1. Rich WebVTT renders top sign and bottom dialogue in separate non-colliding regions
  const topRegion = page.getByTestId("player-subtitles-top");
  const bottomRegion = page.getByTestId("player-subtitles-bottom");
  await expect(topRegion).toBeVisible();
  await expect(bottomRegion).toBeVisible();
  await expect(topRegion.locator("strong")).toHaveText("SHIBUYA CROSSING");
  await expect(bottomRegion.locator("ruby rt")).toHaveText("かんじ");
  await expect(bottomRegion.locator("em")).toHaveText("Remember");
  await expect(bottomRegion.locator("u")).toHaveText("stay");

  // Verify top region sits visually above bottom region without colliding
  const topBox = await topRegion.boundingBox();
  const bottomBox = await bottomRegion.boundingBox();
  expect(topBox).not.toBeNull();
  expect(bottomBox).not.toBeNull();
  expect(topBox!.y + topBox!.height).toBeLessThan(bottomBox!.y);

  // Lazy ASS chunk must NOT have been fetched while only WebVTT is active
  expect(requestedAssets.some((u) => u.includes("assRenderer-"))).toBe(false);

  if (process.env.CAPTURE_SCREENSHOTS === "1") {
    await page.screenshot({ path: "/tmp/screenshot-webvtt-rich.png" });
  }

  // 2. Timing sync hotkeys ([ / ] / G / H / \) shift in 50ms steps and reset cleanly
  await page.keyboard.press("]");
  await page.keyboard.press("h");
  await page.getByRole("button", { name: /subtitles/i }).click();
  await expect(page.getByTestId("player-subtitle-offset-value")).toHaveText("+0.10s");
  await expect(page.getByRole("button", { name: /Load \.vtt \/ \.srt \/ \.ass/i })).toBeVisible();

  if (process.env.CAPTURE_SCREENSHOTS === "1") {
    await page.screenshot({ path: "/tmp/screenshot-sync-menu.png" });
  }

  // Click -0.05s and Reset inside menu
  await page.getByRole("button", { name: /Shift subtitles earlier by 50 milliseconds/i }).click();
  await expect(page.getByTestId("player-subtitle-offset-value")).toHaveText("+0.05s");
  await page.getByRole("button", { name: /Reset subtitle timing offset/i }).click();
  await expect(page.getByTestId("player-subtitle-offset-value")).toHaveText("+0.00s");

  // 3. Switch to .ass track -> dynamically fetches assRenderer + jassub + wasm and mounts ASS canvas
  await page.getByRole("button", { name: "English (ASS)" }).click();
  await expect
    .poll(() => requestedAssets.some((u) => u.includes("assRenderer-")))
    .toBe(true);
  await expect(page.getByTestId("ass-subtitle-canvas")).toBeVisible();

  // Seek video slightly and wait for WASM libass to paint real non-transparent pixels onto the canvas
  await video.evaluate(async (v: HTMLVideoElement) => {
    v.muted = true;
    try {
      await v.play();
    } catch {
      /* ignore autoplay policy */
    }
    v.currentTime = 0.25;
  });
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="ass-subtitle-canvas"] canvas');
          if (!canvas || canvas.width === 0 || canvas.height === 0) return 0;
          const ctx = canvas.getContext("2d");
          if (!ctx) return 0;
          const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
          let painted = 0;
          for (let i = 3; i < data.length; i += 16) {
            if (data[i] > 0) painted += 1;
          }
          return painted;
        }),
      { timeout: 10_000 }
    )
    .toBeGreaterThan(20);

  if (process.env.CAPTURE_SCREENSHOTS === "1") {
    await page.screenshot({ path: "/tmp/screenshot-ass-active.png" });
  }

  // 4. Switch to Off -> destroys ASS WASM instance and clears the overlay canvas from DOM
  await page.getByRole("button", { name: /subtitles/i }).click();
  await page.getByRole("button", { name: "Off", exact: true }).click();
  await expect(page.getByTestId("ass-subtitle-canvas")).toHaveCount(0);
  await expect(page.getByTestId("player-subtitles")).toHaveCount(0);
});

test("SettingsPage exposes ±30s subtitle timing slider in 0.05s steps with Reset", async ({
  app,
  page,
}) => {
  await app("/settings#subtitles");
  const slider = page.getByRole("slider", { name: "Subtitle timing offset" });
  await expect(slider).toBeVisible();
  await expect(slider).toHaveAttribute("min", "-30");
  await expect(slider).toHaveAttribute("max", "30");
  await expect(slider).toHaveAttribute("step", "0.05");

  await page.getByRole("button", { name: /Shift default subtitle offset later by 50ms/i }).click();
  await expect(page.locator("span", { hasText: "+0.05s" })).toBeVisible();

  if (process.env.CAPTURE_SCREENSHOTS === "1") {
    await slider.scrollIntoViewIfNeeded();
    await page.screenshot({ path: "/tmp/screenshot-settings-sync.png" });
  }

  await page.getByRole("button", { name: "Reset", exact: true }).first().click();
  await expect(page.getByText("+0.00s")).toBeVisible();
});

test("keeps subtitles stationary at bottom with user styling by default and respects opt-in Adaptive Subtitle Contrast", async ({
  app,
  page,
}) => {
  const SIMPLE_VTT = `WEBVTT

00:00:00.000 --> 00:00:10.000 line:8% align:center
SIGNPOST TOP

00:00:00.000 --> 00:00:10.000
Normal bottom dialogue stays rock-solid.
`;

  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return {
          json: {
            ok: true,
            sourceId: "vidhawk",
            label: "Fixture Direct",
            playlist: "https://otaku.test/media/clip.webm",
            tracks: [{ url: "https://subs.test/en-simple.vtt", label: "English (VTT)" }],
            backups: [],
          },
        };
      }
      if (url.pathname === "/api/media") {
        const target = url.searchParams.get("u") ?? "";
        if (target.includes("clip.webm")) {
          return {
            status: 200,
            contentType: "video/webm",
            headers: { "access-control-allow-origin": "*", "accept-ranges": "bytes" },
            body: clip,
          };
        }
        if (target.includes("en-simple.vtt")) {
          return { status: 200, contentType: "text/vtt; charset=utf-8", body: SIMPLE_VTT };
        }
      }
    },
  });

  const video = page.locator("video");
  await expect(video).toBeVisible();

  await video.evaluate(async (v: HTMLVideoElement) => {
    v.muted = true;
    v.loop = true;
    try {
      await v.play();
    } catch {
      /* ignore autoplay policy */
    }
  });

  const overlay = page.getByTestId("player-subtitles");
  const topRegion = page.getByTestId("player-subtitles-top");
  const bottomRegion = page.getByTestId("player-subtitles-bottom");

  await expect(overlay).toBeVisible();
  await expect(topRegion).toContainText("SIGNPOST TOP");
  await expect(bottomRegion).toContainText("Normal bottom dialogue stays rock-solid.");

  // Let playback run past multiple 320ms intervals to ensure no 3Hz vision overrides trigger by default
  await page.waitForTimeout(800);

  await expect(overlay).not.toHaveAttribute("data-subtitle-vision", /.+/);
  await expect(topRegion).not.toContainText("Normal bottom dialogue stays rock-solid.");
  await expect(bottomRegion).toContainText("Normal bottom dialogue stays rock-solid.");

  const defaultMetrics = await bottomRegion.evaluate((el) => {
    const style = window.getComputedStyle(el);
    const cueSpan = el.querySelector("span");
    const cueStyle = cueSpan ? window.getComputedStyle(cueSpan) : null;
    return {
      transform: style.transform,
      backgroundColor: cueStyle?.backgroundColor ?? "",
    };
  });
  expect(defaultMetrics.transform).toBe("none");
  expect(defaultMetrics.backgroundColor).toBe("rgba(0, 0, 0, 0)");

  if (process.env.CAPTURE_SCREENSHOTS === "1") {
    await page.screenshot({ path: "/tmp/screenshot-subtitles-stationary-default.png" });
  }

  // Open subtitle menu and verify Adaptive Subtitle Contrast is OFF by default
  await page.getByRole("button", { name: /subtitles/i }).click();
  const toggle = page.getByTestId("player-subtitle-adaptive-contrast-toggle");
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-checked", "false");

  if (process.env.CAPTURE_SCREENSHOTS === "1") {
    await page.screenshot({ path: "/tmp/screenshot-subtitles-menu-toggle.png" });
  }

  // Opt in to Adaptive Subtitle Contrast -> subtitles still remain anchored at bottom with no dark box override
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");

  await page.waitForTimeout(800);
  await expect(bottomRegion).toContainText("Normal bottom dialogue stays rock-solid.");
  await expect(topRegion).not.toContainText("Normal bottom dialogue stays rock-solid.");

  const optInMetrics = await bottomRegion.evaluate((el) => {
    const style = window.getComputedStyle(el);
    const cueSpan = el.querySelector("span");
    const cueStyle = cueSpan ? window.getComputedStyle(cueSpan) : null;
    return {
      transform: style.transform,
      backgroundColor: cueStyle?.backgroundColor ?? "",
    };
  });
  expect(optInMetrics.transform).toBe("none");
  expect(optInMetrics.backgroundColor).toBe("rgba(0, 0, 0, 0)");
});
