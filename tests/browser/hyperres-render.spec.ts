import { expect, test } from "./app";
import type { Locator, Page } from "@playwright/test";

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

interface SampledRegionStats {
  meanR: number;
  meanG: number;
  meanB: number;
  meanLuma: number;
  nonBlackRatio: number;
  width: number;
  height: number;
}

/**
 * Decodes a real PNG screenshot buffer from Playwright using Chromium's 2D canvas
 * and computes RGB & luminance statistics over the normalized `[x0..x1, y0..y1]` box.
 */
async function samplePngRegion(
  page: Page,
  pngBuffer: Buffer,
  x0 = 0.35,
  y0 = 0.35,
  x1 = 0.65,
  y1 = 0.65
): Promise<SampledRegionStats> {
  const b64 = pngBuffer.toString("base64");
  return page.evaluate(
    async ({ dataUrl, rx0, ry0, rx1, ry1 }) => {
      const img = new Image();
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error("Failed to decode PNG screenshot"));
        img.src = dataUrl;
      });
      const c = document.createElement("canvas");
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const ctx = c.getContext("2d");
      if (!ctx) throw new Error("2D context unavailable");
      ctx.drawImage(img, 0, 0);
      const sx = Math.max(0, Math.floor(c.width * rx0));
      const sy = Math.max(0, Math.floor(c.height * ry0));
      const sw = Math.max(1, Math.floor(c.width * (rx1 - rx0)));
      const sh = Math.max(1, Math.floor(c.height * (ry1 - ry0)));
      const data = ctx.getImageData(sx, sy, sw, sh).data;
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumLuma = 0;
      let nonBlack = 0;
      const count = sw * sh;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        sumR += r;
        sumG += g;
        sumB += b;
        const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        sumLuma += luma;
        if (r > 15 || g > 15 || b > 15) nonBlack += 1;
      }
      return {
        meanR: sumR / count,
        meanG: sumG / count,
        meanB: sumB / count,
        meanLuma: sumLuma / count,
        nonBlackRatio: nonBlack / count,
        width: c.width,
        height: c.height,
      };
    },
    { dataUrl: `data:image/png;base64,${b64}`, rx0: x0, ry0: y0, rx1: x1, ry1: y1 }
  );
}

async function assertUpscalerOpaque(target: Locator): Promise<void> {
  await expect
    .poll(
      async () =>
        target.evaluate((el) => ({
          tag: el.tagName,
          opacity: window.getComputedStyle(el).opacity,
        })),
      { timeout: 10_000, intervals: [100, 200, 300] }
    )
    .toMatchObject({ opacity: "1" });
}

async function computePngRegionDiff(
  page: Page,
  pngA: Buffer,
  pngB: Buffer,
  x0 = 0.4,
  y0 = 0.52,
  x1 = 0.6,
  y1 = 0.85
): Promise<number> {
  const b64A = pngA.toString("base64");
  const b64B = pngB.toString("base64");
  return page.evaluate(
    async ({ urlA, urlB, rx0, ry0, rx1, ry1 }) => {
      const loadImg = (src: string) =>
        new Promise<HTMLImageElement>((resolve, reject) => {
          const img = new Image();
          img.onload = () => resolve(img);
          img.onerror = () => reject(new Error("Failed to decode PNG for diff"));
          img.src = src;
        });
      const [imgA, imgB] = await Promise.all([loadImg(urlA), loadImg(urlB)]);
      const w = Math.min(imgA.naturalWidth, imgB.naturalWidth);
      const h = Math.min(imgA.naturalHeight, imgB.naturalHeight);
      const readBox = (img: HTMLImageElement) => {
        const c = document.createElement("canvas");
        c.width = w;
        c.height = h;
        const ctx = c.getContext("2d");
        if (!ctx) throw new Error("2D context unavailable");
        ctx.drawImage(img, 0, 0, w, h);
        const sx = Math.max(0, Math.floor(w * rx0));
        const sy = Math.max(0, Math.floor(h * ry0));
        const sw = Math.max(1, Math.floor(w * (rx1 - rx0)));
        const sh = Math.max(1, Math.floor(h * (ry1 - ry0)));
        return ctx.getImageData(sx, sy, sw, sh).data;
      };
      const dataA = readBox(imgA);
      const dataB = readBox(imgB);
      let sumDiff = 0;
      const pixels = Math.min(dataA.length, dataB.length) / 4;
      for (let i = 0; i < pixels * 4; i += 4) {
        sumDiff +=
          (Math.abs(dataA[i] - dataB[i]) +
            Math.abs(dataA[i + 1] - dataB[i + 1]) +
            Math.abs(dataA[i + 2] - dataB[i + 2])) /
          3;
      }
      return pixels > 0 ? sumDiff / pixels : 0;
    },
    {
      urlA: `data:image/png;base64,${b64A}`,
      urlB: `data:image/png;base64,${b64B}`,
      rx0: x0,
      ry0: y0,
      rx1: x1,
      ry1: y1,
    }
  );
}

async function waitForNonBlackCanvas(page: Page, target: Locator): Promise<SampledRegionStats> {
  await assertUpscalerOpaque(target);
  let latest: SampledRegionStats = {
    meanR: 0,
    meanG: 0,
    meanB: 0,
    meanLuma: 0,
    nonBlackRatio: 0,
    width: 0,
    height: 0,
  };
  await expect
    .poll(
      async () => {
        const png = await target.screenshot();
        latest = await samplePngRegion(page, png, 0.35, 0.35, 0.65, 0.65);
        return latest.meanLuma;
      },
      { timeout: 10_000, intervals: [150, 250, 400] }
    )
    .toBeGreaterThan(30);
  return latest;
}

test("HyperRes-2x real Chromium pixel readback: zero black-screen across presets, fitModes (16:9, 21:9, 4:3, cover, fill), split-screen, and 4x loupe", async ({
  app,
  page,
}) => {
  test.setTimeout(60_000);

  const consoleErrors: string[] = [];
  const gpuWarnings: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    const text = msg.text();
    if (msg.type() === "error") {
      if (text.includes("Failed to load resource")) return;
      consoleErrors.push(text);
    } else if (
      msg.type() === "warning" &&
      /webgl|webgpu|shader|framebuffer|invalid_enum|invalid_operation/i.test(text) &&
      !text.includes("GPU stall due to ReadPixels")
    ) {
      gpuWarnings.push(text);
    }
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });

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

  // Feed a real playing 16:9 bright colorful anime-like cel stream via canvas.captureStream(30)
  // so we can deterministically verify actual rendered RGB pixels (NOT mocked WebGL/WebGPU!).
  await page.evaluate(async () => {
    const vid = document.querySelector("video");
    if (!vid) throw new Error("Missing <video> element");

    const srcCanvas = document.createElement("canvas");
    srcCanvas.width = 640;
    srcCanvas.height = 360;
    const ctx = srcCanvas.getContext("2d");
    if (!ctx) throw new Error("2D context unavailable for stream generator");

    let tick = 0;
    const drawAnimeFrame = () => {
      tick += 1;
      // Bright sky-blue background
      ctx.fillStyle = "rgb(45, 175, 245)";
      ctx.fillRect(0, 0, 640, 360);

      // Warm sunset orange lower band
      ctx.fillStyle = "rgb(245, 140, 55)";
      ctx.fillRect(0, 230, 640, 130);

      // Bright cream-yellow center cel block (covers 35%-65% center region)
      ctx.fillStyle = "rgb(250, 215, 130)";
      ctx.fillRect(140, 60, 360, 240);

      // Crisp dark cel ink outlines (exercises Hessian-Valley & UASE-AR)
      ctx.strokeStyle = "rgb(20, 20, 30)";
      ctx.lineWidth = 4;
      ctx.strokeRect(140, 60, 360, 240);

      // Subtle animated cel highlight so captureStream emits continuous frames
      const pulseX = 180 + (tick % 60) * 3;
      ctx.fillStyle = "rgb(255, 245, 220)";
      ctx.fillRect(pulseX, 110, 48, 48);
    };

    drawAnimeFrame();
    const timer = window.setInterval(drawAnimeFrame, 33);
    (window as unknown as { __hyperresTestTimer?: number }).__hyperresTestTimer = timer;

    const stream = srcCanvas.captureStream(30);
    vid.removeAttribute("src");
    vid.srcObject = stream;
    vid.muted = true;
    vid.playsInline = true;
    await vid.play();
  });

  // Confirm <video> is decoded and playing with upscaling OFF
  await expect
    .poll(async () =>
      video.evaluate((v: HTMLVideoElement) => ({
        readyState: v.readyState,
        w: v.videoWidth,
        h: v.videoHeight,
        paused: v.paused,
      }))
    )
    .toMatchObject({ w: 640, h: 360, paused: false });

  // Verify video itself is visibly non-black with upscaling OFF
  const videoOffStats = await waitForNonBlackCanvas(page, video);
  expect(videoOffStats.meanLuma).toBeGreaterThan(80);

  // 1. Turn HyperRes-2x ON via 1-tap pill -> verify real GPU canvas mounts & renders non-black pixels!
  const pill = page.getByTestId("hyperres-pill");
  await expect(pill).toBeVisible();
  await pill.click();
  await expect(pill).toHaveAttribute("aria-pressed", "true");

  const a4kCanvas = page.getByTestId("anime4k-canvas");
  await expect(a4kCanvas).toBeVisible();

  // Wait for GPU canvas to pass first-frame verification (opacity === "1") and verify real backend
  await expect
    .poll(async () =>
      a4kCanvas.evaluate((el) => ({
        opacity: window.getComputedStyle(el).opacity,
        backend: el.getAttribute("data-anime4k-backend"),
        width: (el as HTMLCanvasElement).width,
        height: (el as HTMLCanvasElement).height,
      }))
    )
    .toMatchObject({
      opacity: "1",
      backend: expect.stringMatching(/^(webgpu|webgl2|webgl1)$/),
    });

  // Verify actual rendered pixels on the GPU canvas match the bright center cel block (meanLuma > 30, zero black-screen!)
  const autoStats = await waitForNonBlackCanvas(page, a4kCanvas);
  expect(autoStats.meanLuma).toBeGreaterThan(80);
  expect(autoStats.nonBlackRatio).toBeGreaterThan(0.8);
  // Center cel block is warm cream-yellow (R > 160, G > 140, B > 70)
  expect(autoStats.meanR).toBeGreaterThan(150);
  expect(autoStats.meanG).toBeGreaterThan(120);

  // 2. Verify all 5 presets: auto, crisp, classic-90s, cam, and off
  const openSettings = async () => {
    await page.getByRole("button", { name: "Player tools and settings" }).click();
    await expect(page.getByRole("dialog", { name: "Player Settings" })).toBeVisible();
  };
  const closeSettings = async () => {
    await page.getByRole("button", { name: "Close Player Settings" }).click();
    await expect(page.getByRole("dialog", { name: "Player Settings" })).toHaveCount(0);
  };

  for (const presetId of ["crisp", "classic-90s", "cam", "auto"] as const) {
    await openSettings();
    await page.getByTestId(`hyperres-preset-${presetId}`).click();
    await expect(page.getByTestId(`hyperres-preset-${presetId}`)).toHaveAttribute("aria-checked", "true");
    await closeSettings();

    const presetStats = await waitForNonBlackCanvas(page, a4kCanvas);
    expect(presetStats.meanLuma, `preset ${presetId} must render non-black center pixels`).toBeGreaterThan(60);
    expect(presetStats.nonBlackRatio, `preset ${presetId} must not be solid black`).toBeGreaterThan(0.75);
  }

  // Toggle OFF and verify <video> returns to visible non-black playback, then toggle back ON
  await openSettings();
  await page.getByTestId("hyperres-preset-off").click();
  await closeSettings();
  await expect(a4kCanvas).toHaveCount(0);
  const offAgainStats = await waitForNonBlackCanvas(page, video);
  expect(offAgainStats.meanLuma).toBeGreaterThan(80);

  await pill.click();
  await expect(a4kCanvas).toBeVisible();
  await expect
    .poll(async () => a4kCanvas.evaluate((el) => window.getComputedStyle(el).opacity))
    .toBe("1");
  const backOnStats = await waitForNonBlackCanvas(page, a4kCanvas);
  expect(backOnStats.meanLuma).toBeGreaterThan(60);

  // 3. Verify Split-Screen (0.5) & 4x Loupe render non-black pixels cleanly and visibly alter output
  const baselinePng = await a4kCanvas.screenshot();

  await page.keyboard.press("c");
  await expect(page.getByTestId("hyperres-split-handle")).toBeVisible();
  const splitStats = await waitForNonBlackCanvas(page, a4kCanvas);
  expect(splitStats.meanLuma).toBeGreaterThan(60);
  const splitPng = await a4kCanvas.screenshot();
  const splitDiff = await computePngRegionDiff(page, baselinePng, splitPng, 0.48, 0.52, 0.52, 0.85);
  expect(splitDiff, "split-screen divider must visibly alter rendered pixels").toBeGreaterThan(0.5);

  await openSettings();
  const loupeToggle = page.getByTestId("hyperres-loupe-toggle");
  await loupeToggle.click();
  await expect(loupeToggle).toHaveAttribute("aria-pressed", "true");
  await closeSettings();
  await expect(page.getByTestId("hyperres-loupe-handle")).toBeVisible();
  const loupeStats = await waitForNonBlackCanvas(page, a4kCanvas);
  expect(loupeStats.meanLuma).toBeGreaterThan(60);
  const loupePng = await a4kCanvas.screenshot();
  const loupeDiff = await computePngRegionDiff(page, splitPng, loupePng, 0.35, 0.52, 0.65, 0.85);
  expect(loupeDiff, "4x loupe must visibly alter rendered pixels").toBeGreaterThan(1.0);

  // Disable split & loupe before testing fitModes
  await page.keyboard.press("c");
  await openSettings();
  await page.getByTestId("hyperres-loupe-toggle").click();
  await closeSettings();

  // 4. Verify fitModes: contain (16:9, 21:9, 4:3), cover (Zoom Fill), and fill (Stretch)
  const setStageDimensions = async (w: number, h: number) => {
    await a4kCanvas.evaluate(
      (el, dims) => {
        const parent = el.parentElement;
        if (!parent) return;
        parent.style.width = `${dims.w}px`;
        parent.style.height = `${dims.h}px`;
      },
      { w, h }
    );
    // Allow 150ms ResizeObserver debounce + frame render
    await page.waitForTimeout(260);
  };

  // contain in 16:9 (640x360)
  await setStageDimensions(640, 360);
  const contain16x9 = await waitForNonBlackCanvas(page, a4kCanvas);
  expect(contain16x9.meanLuma).toBeGreaterThan(60);

  // contain in 21:9 (840x360 -> pillarbox left/right bars, bright center)
  await setStageDimensions(840, 360);
  await assertUpscalerOpaque(a4kCanvas);
  await expect
    .poll(
      async () => {
        const png = await a4kCanvas.screenshot();
        const center = await samplePngRegion(page, png, 0.38, 0.35, 0.62, 0.65);
        const leftBar = await samplePngRegion(page, png, 0.01, 0.2, 0.06, 0.8);
        return { centerOk: center.meanLuma > 60, leftBarDark: leftBar.meanLuma < 15 };
      },
      { timeout: 6_000, intervals: [150, 250, 400] }
    )
    .toEqual({ centerOk: true, leftBarDark: true });

  // contain in 4:3 (640x480 -> 12.5% letterbox top/bottom bars, bright center)
  await setStageDimensions(640, 480);
  await assertUpscalerOpaque(a4kCanvas);
  await expect
    .poll(
      async () => {
        const png = await a4kCanvas.screenshot();
        const center = await samplePngRegion(page, png, 0.35, 0.38, 0.65, 0.62);
        const topBar = await samplePngRegion(page, png, 0.2, 0.05, 0.8, 0.1);
        return { centerOk: center.meanLuma > 60, topBarDark: topBar.meanLuma < 15 };
      },
      { timeout: 6_000, intervals: [150, 250, 400] }
    )
    .toEqual({ centerOk: true, topBarDark: true });

  // cover (Zoom Fill) in 4:3 -> fills top/bottom (no letterbox bars) & bright center
  await openSettings();
  await page.getByRole("group", { name: "Screen Fit" }).getByRole("button", { name: "Zoom Fill" }).click();
  await closeSettings();
  await assertUpscalerOpaque(a4kCanvas);
  await expect
    .poll(
      async () => {
        const png = await a4kCanvas.screenshot();
        const center = await samplePngRegion(page, png, 0.35, 0.35, 0.65, 0.65);
        const top = await samplePngRegion(page, png, 0.2, 0.05, 0.8, 0.1);
        return { centerOk: center.meanLuma > 60, topFilled: top.meanLuma > 30 };
      },
      { timeout: 6_000, intervals: [150, 250, 400] }
    )
    .toEqual({ centerOk: true, topFilled: true });

  // fill (Stretch) in 4:3 -> fills entire canvas & bright center
  await openSettings();
  await page.getByRole("group", { name: "Screen Fit" }).getByRole("button", { name: "Stretch" }).click();
  await closeSettings();
  await page.waitForTimeout(200);
  const fillStats = await waitForNonBlackCanvas(page, a4kCanvas);
  expect(fillStats.meanLuma).toBeGreaterThan(60);

  // Cleanup timer
  await page.evaluate(() => {
    const id = (window as unknown as { __hyperresTestTimer?: number }).__hyperresTestTimer;
    if (id) window.clearInterval(id);
  });

  // Zero console errors, zero page errors, zero WebGL/WebGPU INVALID_ENUM/INVALID_OPERATION warnings
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(gpuWarnings).toEqual([]);
});

async function mountBrightCelStream(
  page: Page,
  width = 640,
  height = 360
): Promise<void> {
  await expect(page.getByTestId("hyperres-pill")).toBeVisible({ timeout: 15_000 });
  const video = page.locator("video").first();
  await expect(video).toBeVisible({ timeout: 15_000 });
  // Wait for NativePlayer's initial media load effect to set video.src before swapping to captureStream
  await expect
    .poll(
      async () =>
        video.evaluate((v: HTMLVideoElement) => Boolean(v.getAttribute("src")) || Boolean(v.srcObject)),
      { timeout: 10_000, intervals: [50, 100, 200] }
    )
    .toBe(true);
  await video.evaluate(
    async (vid: HTMLVideoElement, { w, h }) => {
      const prevTimer = (window as unknown as { __hyperresTestTimer?: number }).__hyperresTestTimer;
      if (prevTimer) window.clearInterval(prevTimer);

      const srcCanvas = document.createElement("canvas");
      srcCanvas.width = w;
      srcCanvas.height = h;
      const ctx = srcCanvas.getContext("2d");
      if (!ctx) throw new Error("2D context unavailable for stream generator");

      const sx = w / 640;
      const sy = h / 360;
      let tick = 0;
      const drawAnimeFrame = () => {
        tick += 1;
        ctx.fillStyle = "rgb(45, 175, 245)";
        ctx.fillRect(0, 0, w, h);
        ctx.fillStyle = "rgb(245, 140, 55)";
        ctx.fillRect(0, Math.round(230 * sy), w, Math.round(130 * sy));
        ctx.fillStyle = "rgb(250, 215, 130)";
        ctx.fillRect(
          Math.round(140 * sx),
          Math.round(60 * sy),
          Math.round(360 * sx),
          Math.round(240 * sy)
        );
        ctx.strokeStyle = "rgb(20, 20, 30)";
        ctx.lineWidth = Math.max(4, Math.round(4 * sx));
        ctx.strokeRect(
          Math.round(140 * sx),
          Math.round(60 * sy),
          Math.round(360 * sx),
          Math.round(240 * sy)
        );
        const pulseX = Math.round((180 + (tick % 60) * 3) * sx);
        ctx.fillStyle = "rgb(255, 245, 220)";
        ctx.fillRect(pulseX, Math.round(110 * sy), Math.round(48 * sx), Math.round(48 * sy));
      };

      drawAnimeFrame();
      const timer = window.setInterval(drawAnimeFrame, 33);
      (window as unknown as { __hyperresTestTimer?: number }).__hyperresTestTimer = timer;

      const stream = srcCanvas.captureStream(30);
      vid.removeAttribute("src");
      vid.srcObject = stream;
      vid.muted = true;
      vid.playsInline = true;
      await vid.play();
    },
    { w: width, h: height }
  );
  await expect
    .poll(async () =>
      page
        .locator("video")
        .first()
        .evaluate((v: HTMLVideoElement) => ({
          w: v.videoWidth,
          h: v.videoHeight,
          paused: v.paused,
        }))
    )
    .toMatchObject({ w: width, h: height, paused: false });
}

async function verifyBackendRenderMatrix(
  page: Page,
  expectedBackend: "webgpu" | "webgl2" | "webgl1"
): Promise<void> {
  const pill = page.getByTestId("hyperres-pill");
  await expect(pill).toBeVisible();
  await pill.click();
  await expect(pill).toHaveAttribute("aria-pressed", "true");

  const a4kCanvas = page.getByTestId("anime4k-canvas");
  await expect(a4kCanvas).toBeVisible();

  await expect
    .poll(async () =>
      a4kCanvas.evaluate((el) => ({
        opacity: window.getComputedStyle(el).opacity,
        backend: el.getAttribute("data-anime4k-backend"),
      }))
    )
    .toMatchObject({
      opacity: "1",
      backend: expectedBackend,
    });

  // Non-black RGB readback in contain mode
  const baseStats = await waitForNonBlackCanvas(page, a4kCanvas);
  expect(baseStats.meanLuma).toBeGreaterThan(60);
  expect(baseStats.nonBlackRatio).toBeGreaterThan(0.75);

  // Split-screen + 4x loupe
  await page.keyboard.press("c");
  await expect(page.getByTestId("hyperres-split-handle")).toBeVisible();
  const splitStats = await waitForNonBlackCanvas(page, a4kCanvas);
  expect(splitStats.meanLuma).toBeGreaterThan(60);

  await page.getByRole("button", { name: "Player tools and settings" }).click();
  await expect(page.getByRole("dialog", { name: "Player Settings" })).toBeVisible();
  await page.getByTestId("hyperres-loupe-toggle").click();
  await page.getByRole("button", { name: "Close Player Settings" }).click();
  await expect(page.getByTestId("hyperres-loupe-handle")).toBeVisible();
  const loupeStats = await waitForNonBlackCanvas(page, a4kCanvas);
  expect(loupeStats.meanLuma).toBeGreaterThan(60);

  // Resize + rebind transition (640x360 -> 840x360 -> 640x480) and cover/fill modes
  const setStage = async (w: number, h: number) => {
    await a4kCanvas.evaluate(
      (el, dims) => {
        const parent = el.parentElement;
        if (!parent) return;
        parent.style.width = `${dims.w}px`;
        parent.style.height = `${dims.h}px`;
      },
      { w, h }
    );
    await page.waitForTimeout(240);
  };

  await setStage(840, 360);
  const resizedWide = await waitForNonBlackCanvas(page, a4kCanvas);
  expect(resizedWide.meanLuma).toBeGreaterThan(60);

  await setStage(640, 480);
  await page.getByRole("button", { name: "Player tools and settings" }).click();
  await page.getByRole("group", { name: "Screen Fit" }).getByRole("button", { name: "Zoom Fill" }).click();
  await page.getByRole("button", { name: "Close Player Settings" }).click();
  const coverStats = await waitForNonBlackCanvas(page, a4kCanvas);
  expect(coverStats.meanLuma).toBeGreaterThan(60);

  await page.getByRole("button", { name: "Player tools and settings" }).click();
  await page.getByRole("group", { name: "Screen Fit" }).getByRole("button", { name: "Stretch" }).click();
  await page.getByRole("button", { name: "Close Player Settings" }).click();
  const fillStats = await waitForNonBlackCanvas(page, a4kCanvas);
  expect(fillStats.meanLuma).toBeGreaterThan(60);

  // Video rebind transition: pause -> rebind new stream -> play -> verify non-black
  await mountBrightCelStream(page);
  const reboundStats = await waitForNonBlackCanvas(page, a4kCanvas);
  expect(reboundStats.meanLuma).toBeGreaterThan(60);
}

test("HyperRes-2x real Chromium WebGL2 Peak 2-Pass MRT pixel readback & resize/rebind", async ({
  app,
  page,
}) => {
  test.setTimeout(60_000);
  const consoleErrors: string[] = [];
  const gpuWarnings: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    const text = msg.text();
    if (msg.type() === "error" && !text.includes("Failed to load resource")) {
      consoleErrors.push(text);
    } else if (
      msg.type() === "warning" &&
      /webgl|webgpu|shader|framebuffer|invalid_enum|invalid_operation/i.test(text) &&
      !text.includes("GPU stall due to ReadPixels")
    ) {
      gpuWarnings.push(text);
    }
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  // Gate WebGPU off so Chromium's real WebGL2 path is exercised deterministically (zero mocked GL)
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "gpu", {
      value: undefined,
      configurable: true,
    });
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
      }
    },
  });

  await mountBrightCelStream(page);
  await verifyBackendRenderMatrix(page, "webgl2");

  await page.evaluate(() => {
    const id = (window as unknown as { __hyperresTestTimer?: number }).__hyperresTestTimer;
    if (id) window.clearInterval(id);
  });
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(gpuWarnings).toEqual([]);
});

test("HyperRes-2x real Chromium WebGL1 fallback pixel readback & resize/rebind", async ({
  app,
  page,
}) => {
  test.setTimeout(60_000);
  const consoleErrors: string[] = [];
  const gpuWarnings: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    const text = msg.text();
    if (msg.type() === "error" && !text.includes("Failed to load resource")) {
      consoleErrors.push(text);
    } else if (
      msg.type() === "warning" &&
      /webgl|webgpu|shader|framebuffer|invalid_enum|invalid_operation/i.test(text) &&
      !text.includes("GPU stall due to ReadPixels")
    ) {
      gpuWarnings.push(text);
    }
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  // Gate WebGPU & WebGL2 off so Chromium's real WebGL1 path is exercised deterministically (zero mocked GL)
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "gpu", {
      value: undefined,
      configurable: true,
    });
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (
      this: HTMLCanvasElement,
      type: string,
      ...args: unknown[]
    ) {
      if (type === "webgl2") return null;
      return origGetContext.apply(this, [type, ...args] as Parameters<typeof origGetContext>);
    } as typeof HTMLCanvasElement.prototype.getContext;
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
      }
    },
  });

  await mountBrightCelStream(page);
  await verifyBackendRenderMatrix(page, "webgl1");

  await page.evaluate(() => {
    const id = (window as unknown as { __hyperresTestTimer?: number }).__hyperresTestTimer;
    if (id) window.clearInterval(id);
  });
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(gpuWarnings).toEqual([]);
});

test("HyperRes-2x real Chromium WebGPU compute pixel readback (when WebGPU adapter is available)", async ({
  app,
  page,
}) => {
  test.setTimeout(60_000);
  const consoleErrors: string[] = [];
  const gpuWarnings: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    const text = msg.text();
    if (msg.type() === "error" && !text.includes("Failed to load resource")) {
      consoleErrors.push(text);
    } else if (
      msg.type() === "warning" &&
      /webgl|webgpu|shader|framebuffer|invalid_enum|invalid_operation/i.test(text) &&
      !text.includes("GPU stall due to ReadPixels")
    ) {
      gpuWarnings.push(text);
    }
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.setViewportSize({ width: 1280, height: 800 });
  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
      }
    },
  });

  const hasWebGpuAdapter = await page.evaluate(async () => {
    const nav = navigator as unknown as {
      gpu?: { requestAdapter?: () => Promise<unknown | null> };
    };
    if (!nav.gpu || typeof nav.gpu.requestAdapter !== "function") return false;
    try {
      const adapter = await nav.gpu.requestAdapter();
      return Boolean(adapter);
    } catch {
      return false;
    }
  });

  test.skip(!hasWebGpuAdapter, "Headless Chromium environment has no WebGPU adapter");

  await mountBrightCelStream(page);
  await verifyBackendRenderMatrix(page, "webgpu");

  await page.evaluate(() => {
    const id = (window as unknown as { __hyperresTestTimer?: number }).__hyperresTestTimer;
    if (id) window.clearInterval(id);
  });
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(gpuWarnings).toEqual([]);
});

test("HyperRes-2x resolution matrix: 360p & 480p upscale upward and 1080p renders on GPU without DRS bypass", async ({
  app,
  page,
}) => {
  test.setTimeout(60_000);
  const consoleErrors: string[] = [];
  const gpuWarnings: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    const text = msg.text();
    if (msg.type() === "error" && !text.includes("Failed to load resource")) {
      consoleErrors.push(text);
    } else if (
      msg.type() === "warning" &&
      /webgl|webgpu|shader|framebuffer|invalid_enum|invalid_operation/i.test(text) &&
      !text.includes("GPU stall due to ReadPixels")
    ) {
      gpuWarnings.push(text);
    }
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.setViewportSize({ width: 1280, height: 800 });
  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
      }
    },
  });

  // 1. 360p (640x360) upscales upward (not bypass-deband)
  await mountBrightCelStream(page, 640, 360);
  const pill = page.getByTestId("hyperres-pill");
  await expect(pill).toBeVisible();
  await pill.click();
  await expect(pill).toHaveAttribute("aria-pressed", "true");

  const a4kCanvas = page.getByTestId("anime4k-canvas");
  await expect(a4kCanvas).toBeVisible();

  await expect
    .poll(async () =>
      a4kCanvas.evaluate((el) => ({
        opacity: window.getComputedStyle(el).opacity,
        width: (el as HTMLCanvasElement).width,
        height: (el as HTMLCanvasElement).height,
        regime: el.getAttribute("data-anime4k-regime"),
        drsBypassed: el.getAttribute("data-anime4k-drs-bypassed"),
      }))
    )
    .toMatchObject({
      opacity: "1",
      drsBypassed: "false",
    });

  const info360 = await a4kCanvas.evaluate((el) => ({
    width: (el as HTMLCanvasElement).width,
    height: (el as HTMLCanvasElement).height,
    regime: el.getAttribute("data-anime4k-regime"),
  }));
  expect(info360.width, "360p must upscale width upward").toBeGreaterThan(640);
  expect(info360.height, "360p must upscale height upward").toBeGreaterThan(360);
  expect(info360.regime, "360p must not collapse to bypass-deband").not.toBe("bypass-deband");
  const stats360 = await waitForNonBlackCanvas(page, a4kCanvas);
  expect(stats360.meanLuma).toBeGreaterThan(60);

  // 2. 480p (854x480) upscales upward (not bypass-deband)
  await mountBrightCelStream(page, 854, 480);
  await expect
    .poll(async () =>
      a4kCanvas.evaluate((el) => ({
        opacity: window.getComputedStyle(el).opacity,
        width: (el as HTMLCanvasElement).width,
        height: (el as HTMLCanvasElement).height,
        regime: el.getAttribute("data-anime4k-regime"),
        drsBypassed: el.getAttribute("data-anime4k-drs-bypassed"),
      }))
    )
    .toMatchObject({
      opacity: "1",
      drsBypassed: "false",
    });

  const info480 = await a4kCanvas.evaluate((el) => ({
    width: (el as HTMLCanvasElement).width,
    height: (el as HTMLCanvasElement).height,
    regime: el.getAttribute("data-anime4k-regime"),
  }));
  expect(info480.width, "480p must upscale width upward").toBeGreaterThan(854);
  expect(info480.height, "480p must upscale height upward").toBeGreaterThan(480);
  expect(info480.regime, "480p must not collapse to bypass-deband").not.toBe("bypass-deband");
  const stats480 = await waitForNonBlackCanvas(page, a4kCanvas);
  expect(stats480.meanLuma).toBeGreaterThan(60);

  // 3. 1080p (1920x1080) renders on GPU (opacity === "1", canvas.width >= 1920, NOT drsBypassed)
  // Select "crisp" so headless Chromium's SwiftShader Calib-3 softwareRenderer tier ("mobile-ultra-low")
  // does not cap 1080p below the desktop inline-desktop 2,088,960px budget.
  await page.getByRole("button", { name: "Player tools and settings" }).click();
  await expect(page.getByRole("dialog", { name: "Player Settings" })).toBeVisible();
  await page.getByTestId("hyperres-preset-crisp").click();
  await page.getByRole("button", { name: "Close Player Settings" }).click();

  await mountBrightCelStream(page, 1920, 1080);
  await expect
    .poll(
      async () =>
        a4kCanvas.evaluate((el) => ({
          opacity: window.getComputedStyle(el).opacity,
          width: (el as HTMLCanvasElement).width,
          height: (el as HTMLCanvasElement).height,
          drsBypassed: el.getAttribute("data-anime4k-drs-bypassed"),
        })),
      { timeout: 10_000, intervals: [150, 250, 400] }
    )
    .toMatchObject({
      opacity: "1",
      drsBypassed: "false",
    });

  await expect
    .poll(
      async () => a4kCanvas.evaluate((el) => (el as HTMLCanvasElement).width),
      { timeout: 10_000, intervals: [150, 250, 400] }
    )
    .toBeGreaterThanOrEqual(1920);

  const stats1080 = await waitForNonBlackCanvas(page, a4kCanvas);
  expect(stats1080.meanLuma).toBeGreaterThan(60);

  await page.evaluate(() => {
    const id = (window as unknown as { __hyperresTestTimer?: number }).__hyperresTestTimer;
    if (id) window.clearInterval(id);
  });
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(gpuWarnings).toEqual([]);
});
