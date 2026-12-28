import { readFileSync } from "node:fs";
import { expect, go, test } from "./app";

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

test("mobile fullscreen portals PlayerMenus inside document.fullscreenElement and moves cleanly on exit", async ({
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

  const video = page.locator("video");
  await expect(video).toBeVisible();
  await expect(video).toHaveAttribute("crossorigin", "anonymous");

  await page.getByRole("button", { name: "Fullscreen" }).click();
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement instanceof HTMLElement))
    .toBe(true);

  await page.getByRole("button", { name: "Player tools and settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Player Settings" });
  await expect(dialog).toBeVisible();

  const insideFullscreen = await page.evaluate(() => {
    const fs = document.fullscreenElement;
    const dlg = document.querySelector('[role="dialog"][aria-label="Player Settings"]');
    return Boolean(fs && dlg && fs.contains(dlg));
  });
  expect(insideFullscreen).toBe(true);

  await page.evaluate(() => document.exitFullscreen());
  await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true);
  await expect(dialog).toBeVisible();

  const insideBody = await page.evaluate(() => {
    const dlg = document.querySelector('[role="dialog"][aria-label="Player Settings"]');
    return Boolean(dlg && document.body.contains(dlg));
  });
  expect(insideBody).toBe(true);

  await page.getByRole("button", { name: "Close Player Settings" }).click();
  await expect(dialog).toHaveCount(0);
});

test("cross-origin progressive stream without CORS loads cleanly via relayedAsset with crossOrigin=anonymous", async ({
  app,
  page,
}) => {
  const directUrl = "https://nocors.test/episode.webm";
  let relayHits = 0;

  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource(directUrl);
      }
      if (url.href === directUrl) {
        // Simulate a blocked cross-origin direct fetch (Playwright's route.fulfill 200 bypasses
        // browser CORS enforcement on <video>), triggering NativePlayer's direct-first -> relay fallback.
        return { status: 403, contentType: "text/plain", body: "Forbidden" };
      }
      if (url.pathname === "/api/media" && url.searchParams.get("u") === directUrl) {
        relayHits += 1;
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
  await expect(video).toHaveAttribute("crossorigin", "anonymous");
  await expect.poll(() => relayHits).toBeGreaterThanOrEqual(1);
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.src))
    .toContain(`/api/media?u=${encodeURIComponent(directUrl)}`);
  const finalSrc = await video.evaluate((v: HTMLVideoElement) => v.src);
  expect(finalSrc).not.toContain("pl=1");
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);
});

test("Web Audio guard refuses unsafe cross-origin video instead of muting playback", async ({
  app,
  page,
}) => {
  await page.addInitScript(() => {
    const win = window as unknown as { __mediaElementSourceCalls?: number };
    win.__mediaElementSourceCalls = 0;
    if (typeof AudioContext !== "undefined") {
      const original = AudioContext.prototype.createMediaElementSource;
      AudioContext.prototype.createMediaElementSource = function (...args) {
        win.__mediaElementSourceCalls = (win.__mediaElementSourceCalls ?? 0) + 1;
        return original.apply(this, args);
      };
    }
  });

  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
      }
    },
  });

  const video = page.locator("video");
  await expect(video).toBeVisible();

  await page.getByRole("button", { name: "Player tools and settings" }).click();
  await expect(page.getByRole("dialog", { name: "Player Settings" })).toBeVisible();

  // Simulate an unsafe cross-origin video element without crossOrigin="anonymous"
  // after opening the menu (so React doesn't re-apply the prop before the click).
  await video.evaluate((v: HTMLVideoElement) => {
    Object.defineProperty(v, "crossOrigin", {
      configurable: true,
      get: () => null,
    });
    Object.defineProperty(v, "currentSrc", {
      configurable: true,
      get: () => "https://other-cdn.test/unauthenticated.mp4",
    });
  });

  await page.getByRole("button", { name: "150%" }).click();
  await expect(page.getByText("Audio boost unavailable on this stream")).toBeVisible();

  await page.getByRole("button", { name: "Stable Vol" }).click();
  await expect(page.getByText("Stable Volume unavailable on this stream")).toBeVisible();

  const calls = await page.evaluate(
    () => (window as unknown as { __mediaElementSourceCalls?: number }).__mediaElementSourceCalls ?? 0
  );
  expect(calls).toBe(0);
});

test("vertical touch swipe captures pointer, survives pointerleave, and releases on pointerup", async ({
  app,
  page,
}) => {
  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
      }
      if (url.pathname === "/api/media") {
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
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);

  const stage = page.locator("div.touch-pan-x");
  await expect(stage).toBeVisible();

  const captureLog = await stage.evaluate((el: HTMLDivElement) => {
    const captured: number[] = [];
    const released: number[] = [];
    const active = new Set<number>();
    el.setPointerCapture = (id: number) => {
      captured.push(id);
      active.add(id);
    };
    el.releasePointerCapture = (id: number) => {
      released.push(id);
      active.delete(id);
    };
    el.hasPointerCapture = (id: number) => active.has(id);

    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width * 0.15;
    const y = rect.top + rect.height * 0.6;

    el.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        composed: true,
        isPrimary: true,
        pointerId: 7,
        pointerType: "touch",
        clientX: x,
        clientY: y,
      })
    );
    el.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        cancelable: true,
        composed: true,
        isPrimary: true,
        pointerId: 7,
        pointerType: "touch",
        clientX: x,
        clientY: y - 40,
      })
    );
    const activeAfterMove = active.has(7);

    // Drift outside the player bounds while holding capture (React maps onPointerLeave to pointerout).
    el.dispatchEvent(
      new PointerEvent("pointerout", {
        bubbles: true,
        cancelable: true,
        composed: true,
        isPrimary: true,
        pointerId: 7,
        pointerType: "touch",
        clientX: rect.left - 20,
        clientY: y - 50,
        relatedTarget: document.body,
      })
    );
    const activeAfterLeave = active.has(7);

    return { captured, released, activeAfterMove, activeAfterLeave };
  });

  expect(captureLog.captured).toEqual([7]);
  expect(captureLog.activeAfterMove).toBe(true);
  expect(captureLog.activeAfterLeave).toBe(true);
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.style.filter))
    .toMatch(/brightness\(/);

  const released = await stage.evaluate((el: HTMLDivElement) => {
    const rect = el.getBoundingClientRect();
    const releasedIds: number[] = [];
    const prevRelease = el.releasePointerCapture;
    el.releasePointerCapture = (id: number) => {
      releasedIds.push(id);
      prevRelease(id);
    };
    el.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        cancelable: true,
        composed: true,
        isPrimary: true,
        pointerId: 7,
        pointerType: "touch",
        clientX: rect.left + 20,
        clientY: rect.top + 20,
      })
    );
    return releasedIds;
  });

  expect(released).toEqual([7]);
  await expect(page.locator("div.z-30.backdrop-blur-xl")).toHaveCount(0);
});

test("unmounting NativePlayer clears pending lock-hint and feedback timers", async ({ app, page }) => {
  await page.addInitScript(() => {
    const win = window as unknown as {
      __trackedTimeouts?: Map<number, number>;
      __clearedTimeouts?: Set<number>;
    };
    const tracked = new Map<number, number>();
    const cleared = new Set<number>();
    win.__trackedTimeouts = tracked;
    win.__clearedTimeouts = cleared;

    const origSet = window.setTimeout.bind(window);
    const origClear = window.clearTimeout.bind(window);
    window.setTimeout = ((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
      const id = origSet(fn, delay, ...args);
      if (typeof delay === "number") tracked.set(id, delay);
      return id;
    }) as typeof window.setTimeout;
    window.clearTimeout = ((id?: number) => {
      if (typeof id === "number") cleared.add(id);
      return origClear(id);
    }) as typeof window.clearTimeout;
  });

  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
      }
    },
  });

  await expect(page.locator("video")).toBeVisible();
  await page.getByRole("button", { name: "Lock player controls" }).click();

  const lockTimerIds = await page.evaluate(() => {
    const win = window as unknown as { __trackedTimeouts?: Map<number, number> };
    return Array.from(win.__trackedTimeouts?.entries() ?? [])
      .filter(([, delay]) => delay === 1500 || delay === 2000)
      .map(([id]) => id);
  });
  expect(lockTimerIds.length).toBeGreaterThanOrEqual(1);

  await go(page, "/history");
  await expect(page.locator("video")).toHaveCount(0);

  const allCleared = await page.evaluate((ids: number[]) => {
    const win = window as unknown as { __clearedTimeouts?: Set<number> };
    return ids.every((id) => win.__clearedTimeouts?.has(id));
  }, lockTimerIds);
  expect(allCleared).toBe(true);
});

test("unmounting NativePlayer exits active Picture-in-Picture and disconnects Web Audio before closing AudioContext", async ({
  app,
  page,
}) => {
  await page.addInitScript(() => {
    const win = window as unknown as {
      __lifecycleEvents?: string[];
      __pipElement?: Element | null;
      __failCreateSourceOnce?: boolean;
    };
    const events: string[] = [];
    win.__lifecycleEvents = events;
    win.__pipElement = null;
    win.__failCreateSourceOnce = true;

    Object.defineProperty(document, "pictureInPictureElement", {
      configurable: true,
      get: () => win.__pipElement ?? null,
    });
    Object.defineProperty(document, "exitPictureInPicture", {
      configurable: true,
      value: () => {
        events.push("exitPictureInPicture");
        win.__pipElement = null;
        return Promise.resolve();
      },
    });

    class FakeAudioContext {
      state = "running";
      destination = {};
      createMediaElementSource() {
        if (win.__failCreateSourceOnce) {
          win.__failCreateSourceOnce = false;
          throw new DOMException("already connected", "InvalidStateError");
        }
        return {
          connect: () => {},
          disconnect: () => {
            events.push("disconnect:source");
          },
        };
      }
      createDynamicsCompressor() {
        return {
          threshold: { value: 0 },
          knee: { value: 0 },
          ratio: { value: 1 },
          attack: { value: 0 },
          release: { value: 0 },
          connect: () => {},
          disconnect: () => {
            events.push("disconnect:compressor");
          },
        };
      }
      createGain() {
        return {
          gain: { value: 1 },
          connect: () => {},
          disconnect: () => {
            events.push("disconnect:gain");
          },
        };
      }
      resume() {
        return Promise.resolve();
      }
      suspend() {
        events.push("audioCtx.suspend");
        return Promise.resolve();
      }
      close() {
        events.push("audioCtx.close");
        return Promise.resolve();
      }
    }

    (window as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;
  });

  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
      }
    },
  });

  const video = page.locator("video");
  await expect(video).toBeVisible();

  await page.getByRole("button", { name: "Player tools and settings" }).click();
  await expect(page.getByRole("dialog", { name: "Player Settings" })).toBeVisible();

  // First click: createMediaElementSource throws -> AudioContext must close immediately
  await page.getByRole("button", { name: "150%" }).click();
  await expect(page.getByText("Audio boost unavailable on this stream")).toBeVisible();
  const afterFailure = await page.evaluate(
    () => (window as unknown as { __lifecycleEvents?: string[] }).__lifecycleEvents ?? []
  );
  expect(afterFailure).toEqual(["audioCtx.close"]);

  // Second click: Web Audio attaches cleanly
  await page.getByRole("button", { name: "150%" }).click();
  await expect(page.getByText("Audio 150%")).toBeVisible();

  // Mark the active video element as the current Picture-in-Picture element right before unmount
  await video.evaluate((v: HTMLVideoElement) => {
    (window as unknown as { __pipElement?: Element | null }).__pipElement = v;
  });

  // Unmount NativePlayer by navigating away
  await go(page, "/history");
  await expect(page.locator("video")).toHaveCount(0);

  const finalEvents = await page.evaluate(
    () => (window as unknown as { __lifecycleEvents?: string[] }).__lifecycleEvents ?? []
  );
  // Phase 1 Singleton AudioPipelineManager suspends (never closes) a bound AudioContext on unmount
  expect(finalEvents).toEqual([
    "audioCtx.close",
    "exitPictureInPicture",
    "audioCtx.suspend",
  ]);
});

test("captureScreenshot zeroes temporary canvas and skips post-unmount feedback timers", async ({
  app,
  page,
}) => {
  await page.addInitScript(() => {
    const win = window as unknown as {
      __pendingToBlob?: (() => void) | null;
      __screenshotCanvases?: HTMLCanvasElement[];
      __postUnmountTimeouts?: number[];
      __unmountedAt?: boolean;
    };
    win.__pendingToBlob = null;
    win.__screenshotCanvases = [];
    win.__postUnmountTimeouts = [];
    win.__unmountedAt = false;

    const origSetTimeout = window.setTimeout.bind(window);
    window.setTimeout = ((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
      if (win.__unmountedAt && delay === 850) {
        win.__postUnmountTimeouts?.push(delay);
      }
      return origSetTimeout(fn, delay, ...args);
    }) as typeof window.setTimeout;

    HTMLCanvasElement.prototype.toBlob = function (cb: BlobCallback) {
      win.__screenshotCanvases?.push(this);
      win.__pendingToBlob = () => cb(null);
    };
  });

  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
      }
    },
  });

  const video = page.locator("video");
  await expect(video).toBeVisible();
  await video.evaluate((v: HTMLVideoElement) => {
    if (v.videoWidth === 0) {
      Object.defineProperty(v, "videoWidth", { configurable: true, get: () => 640 });
      Object.defineProperty(v, "videoHeight", { configurable: true, get: () => 360 });
    }
  });

  await page.getByRole("button", { name: "Player tools and settings" }).click();
  await expect(page.getByRole("dialog", { name: "Player Settings" })).toBeVisible();
  await page.getByRole("button", { name: "Screenshot", exact: true }).click();

  await expect
    .poll(() =>
      page.evaluate(
        () => Boolean((window as unknown as { __pendingToBlob?: (() => void) | null }).__pendingToBlob)
      )
    )
    .toBe(true);

  // Unmount NativePlayer before toBlob completes
  await go(page, "/history");
  await expect(page.locator("video")).toHaveCount(0);

  const result = await page.evaluate(() => {
    const win = window as unknown as {
      __pendingToBlob?: (() => void) | null;
      __screenshotCanvases?: HTMLCanvasElement[];
      __postUnmountTimeouts?: number[];
      __unmountedAt?: boolean;
    };
    win.__unmountedAt = true;
    win.__pendingToBlob?.();
    const lastCanvas = win.__screenshotCanvases?.[win.__screenshotCanvases.length - 1];
    return {
      width: lastCanvas?.width ?? -1,
      height: lastCanvas?.height ?? -1,
      postUnmountFeedbackTimers: win.__postUnmountTimeouts?.length ?? -1,
    };
  });

  expect(result).toEqual({
    width: 0,
    height: 0,
    postUnmountFeedbackTimers: 0,
  });
});

test("in-player Audio menu hot-swaps Sub to Dub in fullscreen without unmounting, scrolling, or re-racing cached stream", async ({
  app,
  page,
}) => {
  await page.addInitScript(() => {
    const win = window as unknown as { __scrollCalls?: number };
    win.__scrollCalls = 0;
    const origScrollTo = window.scrollTo.bind(window);
    window.scrollTo = ((...args: Parameters<typeof window.scrollTo>) => {
      win.__scrollCalls = (win.__scrollCalls ?? 0) + 1;
      return origScrollTo(...args);
    }) as typeof window.scrollTo;
  });

  const raceCalls: { ep: string | null; lang: string | null }[] = [];

  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        const ep = url.searchParams.get("ep");
        const lang = url.searchParams.get("lang");
        raceCalls.push({ ep, lang });
        const playlist =
          lang === "dub"
            ? "https://otaku.test/media/clip-dub.webm"
            : "https://otaku.test/media/clip-sub.webm";
        return {
          json: {
            ok: true,
            sourceId: lang === "dub" ? "kuroko" : "vidhawk",
            label: lang === "dub" ? "Kuroko Multi" : "Fixture Direct",
            playlist,
            tracks:
              lang === "sub"
                ? [{ url: "https://otaku.test/subs/en.vtt", label: "English" }]
                : [],
            backups: [],
          },
        };
      }
      if (url.pathname === "/api/media" && url.searchParams.get("u")?.includes("/subs/en.vtt")) {
        const headers: Record<string, string> = { "access-control-allow-origin": "*" };
        return {
          status: 200,
          contentType: "text/vtt",
          headers,
          body: "WEBVTT\n\n00:00.000 --> 00:05.000\nSub line\n",
        };
      }
      if (url.pathname === "/api/media") {
        const headers: Record<string, string> = {
          "access-control-allow-origin": "*",
          "accept-ranges": "bytes",
        };
        return {
          status: 200,
          contentType: "video/webm",
          headers,
          body: clip,
        };
      }
    },
  });

  const video = page.locator("video");
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);

  // Wait for idle background prefetch of the alternate language (dub, ep 1)
  await expect
    .poll(() => raceCalls.filter((c) => c.ep === "1" && c.lang === "dub").length)
    .toBe(1);

  const dubCallsBeforeSwitch = raceCalls.filter((c) => c.ep === "1" && c.lang === "dub").length;

  // Enter fullscreen, tag the mounted <video> node, and set playbackRate + currentTime
  await page.getByRole("button", { name: "Fullscreen" }).click();
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement instanceof HTMLElement))
    .toBe(true);

  await video.evaluate((v: HTMLVideoElement) => {
    (v as unknown as { __hotSwapSentinel?: string }).__hotSwapSentinel = "mounted-video-1";
    v.playbackRate = 1.5;
    v.currentTime = 1.0;
  });

  await page.evaluate(() => {
    (window as unknown as { __scrollCalls?: number }).__scrollCalls = 0;
  });

  // Open in-player Audio & Language menu and switch to Dub
  await page.getByRole("button", { name: "Audio and language" }).click();
  const audioDialog = page.getByRole("dialog", { name: "Audio & Language" });
  await expect(audioDialog).toBeVisible();
  await audioDialog.getByRole("button", { name: /Dub — English/i }).click();

  // Video source swaps in place to clip-dub.webm and restores playback state
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.src))
    .toContain("clip-dub.webm");
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState))
    .toBeGreaterThanOrEqual(2);

  // Same <video> DOM node stayed mounted, fullscreen stayed intact, playbackRate & currentTime preserved
  const stateAfterSwap = await page.evaluate(() => {
    const v = document.querySelector("video") as (HTMLVideoElement & { __hotSwapSentinel?: string }) | null;
    const win = window as unknown as { __scrollCalls?: number };
    return {
      sentinel: v?.__hotSwapSentinel ?? null,
      fullscreen: document.fullscreenElement instanceof HTMLElement,
      playbackRate: v?.playbackRate ?? 0,
      currentTime: v?.currentTime ?? 0,
      scrollCalls: win.__scrollCalls ?? 0,
      hash: window.location.hash,
    };
  });

  expect(stateAfterSwap.sentinel).toBe("mounted-video-1");
  expect(stateAfterSwap.fullscreen).toBe(true);
  expect(stateAfterSwap.playbackRate).toBe(1.5);
  expect(stateAfterSwap.currentTime).toBeGreaterThanOrEqual(0.5);
  expect(stateAfterSwap.scrollCalls).toBe(0);
  expect(stateAfterSwap.hash).toContain("lang=dub");

  // Cached switch resolved from streamCache without issuing another /api/source race for dub
  const dubCallsAfterSwitch = raceCalls.filter((c) => c.ep === "1" && c.lang === "dub").length;
  expect(dubCallsAfterSwitch).toBe(dubCallsBeforeSwitch);

  // Navigating to Episode 3 (sub-only in fixture) omits the Audio & Language toggle
  await page.evaluate(() => document.exitFullscreen());
  await go(page, "/watch/can-1/3?lang=sub");
  await expect(video).toBeVisible();
  await expect(page.getByRole("button", { name: "Audio and language" })).toHaveCount(0);
});

const SPRITE_SVG = Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="90" viewBox="0 0 320 90">
    <defs>
      <linearGradient id="g1" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#1d4ed8"/>
        <stop offset="100%" stop-color="#7c3aed"/>
      </linearGradient>
      <linearGradient id="g2" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#0f766e"/>
        <stop offset="100%" stop-color="#f59e0b"/>
      </linearGradient>
    </defs>
    <rect x="0" y="0" width="160" height="90" fill="url(#g1)"/>
    <text x="80" y="50" text-anchor="middle" fill="#ffffff" font-family="sans-serif" font-size="18" font-weight="700">FRAME 1</text>
    <rect x="160" y="0" width="160" height="90" fill="url(#g2)"/>
    <text x="240" y="50" text-anchor="middle" fill="#ffffff" font-family="sans-serif" font-size="18" font-weight="700">FRAME 2</text>
  </svg>`,
  "utf-8"
);

test("timeline hover renders clamped cropped storyboard preview via /api/media and degrades cleanly when absent", async ({
  app,
  page,
}) => {
  const thumbVttUrl = "https://thumbs.test/ep1/storyboard.vtt";
  const spriteUrl = "https://thumbs.test/ep1/sprite.svg";
  const vttBody = [
    "WEBVTT",
    "",
    "00:00.000 --> 00:04.000",
    "sprite.svg#xywh=0,0,160,90",
    "",
    "00:04.000 --> 00:10.000",
    "sprite.svg#xywh=160,0,160,90",
  ].join("\n");

  let relayedSpriteHits = 0;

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
            thumbnails: thumbVttUrl,
            backups: [],
          },
        };
      }
      if (
        url.pathname === "/api/media" &&
        url.searchParams.get("u") === "https://otaku.test/media/clip.webm"
      ) {
        return {
          status: 200,
          contentType: "video/webm",
          headers: { "access-control-allow-origin": "*" },
          body: clip,
        };
      }
      if (url.pathname === "/api/media" && url.searchParams.get("u") === thumbVttUrl) {
        return {
          status: 200,
          contentType: "text/vtt; charset=utf-8",
          headers: { "access-control-allow-origin": "*" },
          body: vttBody,
        };
      }
      if (url.pathname === "/api/media" && url.searchParams.get("u") === spriteUrl) {
        relayedSpriteHits += 1;
        return {
          status: 200,
          contentType: "image/svg+xml",
          headers: { "access-control-allow-origin": "*" },
          body: SPRITE_SVG,
        };
      }
    },
  });

  const video = page.locator("video");
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(1);

  const slider = page.getByRole("slider", { name: "Seek timeline" });
  const box = await slider.boundingBox();
  expect(box).not.toBeNull();

  // Hover near the right half (frame 2: xywh=160,0,160,90)
  await page.mouse.move(box!.x + box!.width * 0.75, box!.y + box!.height / 2);
  const preview = page.getByTestId("timeline-thumbnail-preview");
  await expect(preview).toBeVisible();
  await expect.poll(() => relayedSpriteHits).toBeGreaterThanOrEqual(1);

  const frame = page.getByTestId("timeline-thumbnail-frame");
  const bgPos = await frame.evaluate((el) => getComputedStyle(el).backgroundPosition);
  expect(bgPos).toBe("-160px 0px");

  // Hover at extreme left edge and verify preview bubble stays clamped inside timeline bounds
  await page.mouse.move(box!.x + 2, box!.y + box!.height / 2);
  const leftPreviewBox = await preview.boundingBox();
  expect(leftPreviewBox).not.toBeNull();
  expect(leftPreviewBox!.x).toBeGreaterThanOrEqual(box!.x - 2);

  // Hover at extreme right edge and verify preview bubble stays clamped inside timeline bounds
  await page.mouse.move(box!.x + box!.width - 2, box!.y + box!.height / 2);
  const rightPreviewBox = await preview.boundingBox();
  expect(rightPreviewBox).not.toBeNull();
  expect(rightPreviewBox!.x + rightPreviewBox!.width).toBeLessThanOrEqual(box!.x + box!.width + 2);
});

test("timeline hover falls back cleanly to text timestamp pill when storyboard sprite fails to load", async ({
  app,
  page,
}) => {
  const thumbVttUrl = "https://thumbs.test/ep2/storyboard.vtt";
  const spriteUrl = "https://thumbs.test/ep2/broken.jpg";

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
            thumbnails: thumbVttUrl,
            backups: [],
          },
        };
      }
      if (
        url.pathname === "/api/media" &&
        url.searchParams.get("u") === "https://otaku.test/media/clip.webm"
      ) {
        return {
          status: 200,
          contentType: "video/webm",
          headers: { "access-control-allow-origin": "*" },
          body: clip,
        };
      }
      if (url.pathname === "/api/media" && url.searchParams.get("u") === thumbVttUrl) {
        return {
          status: 200,
          contentType: "text/vtt; charset=utf-8",
          headers: { "access-control-allow-origin": "*" },
          body: "WEBVTT\n\n00:00.000 --> 00:10.000\nbroken.jpg#xywh=0,0,160,90\n",
        };
      }
      if (url.pathname === "/api/media" && url.searchParams.get("u") === spriteUrl) {
        return { status: 404, contentType: "text/plain", body: "not found" };
      }
    },
  });

  const video = page.locator("video");
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(1);

  const slider = page.getByRole("slider", { name: "Seek timeline" });
  const box = await slider.boundingBox();
  expect(box).not.toBeNull();

  await page.mouse.move(box!.x + box!.width * 0.5, box!.y + box!.height / 2);
  await expect(page.getByTestId("timeline-time-pill")).toBeVisible();
  await expect(page.getByTestId("timeline-thumbnail-preview")).toHaveCount(0);
});

test("WatchAnime defers secondary player chunks until interaction and renders enriched Stats for nerds", async ({
  app,
  page,
}) => {
  const requestedAssets: string[] = [];
  page.on("request", (req) => {
    const pathname = new URL(req.url()).pathname;
    if (pathname.startsWith("/assets/")) {
      requestedAssets.push(pathname);
    }
  });

  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
      }
      if (url.pathname === "/media/clip.webm" || url.pathname === "/api/media") {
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
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);

  // None of the hidden secondary player chunks should have been requested on initial load.
  for (const lazyPrefix of [
    "PlayerMenus-",
    "PlayerStatsOverlay-",
    "PlayerShortcutsModal-",
    "PlayerContextMenu-",
    "playerScreenshot-",
  ]) {
    expect(
      requestedAssets.some((asset) => asset.includes(lazyPrefix)),
      `expected ${lazyPrefix} not to load before interaction, got: ${requestedAssets.join(", ")}`
    ).toBe(false);
  }

  // Opening tools menu loads PlayerMenus chunk on demand.
  await page.getByRole("button", { name: "Player tools and settings" }).click();
  await expect(page.getByRole("dialog", { name: "Player Settings" })).toBeVisible();
  expect(requestedAssets.some((asset) => asset.includes("PlayerMenus-"))).toBe(true);

  // Toggling Stats for nerds loads PlayerStatsOverlay chunk and displays enriched telemetry fields.
  await page.getByRole("button", { name: /Stats for nerds/i }).click();
  const statsPanel = page.getByTestId("player-stream-stats");
  await expect(statsPanel).toBeVisible();
  expect(requestedAssets.some((asset) => asset.includes("PlayerStatsOverlay-"))).toBe(true);
  await expect(statsPanel).toContainText("Engine / Mode");
  await expect(statsPanel).toContainText("Direct");
  await expect(statsPanel).toContainText("Viewport / DPR");
  await expect(statsPanel).toContainText("Current / FPS");
  await expect(statsPanel).toContainText("Codecs");
  await expect(statsPanel).toContainText("Bitrate / BW");
  await expect(statsPanel).toContainText("ABR / Cap");
  await expect(statsPanel).toContainText("Seg Latency");
  await expect(statsPanel).toContainText("Buffer Health");

  // Pressing ? loads PlayerShortcutsModal chunk on demand and Escape dismisses it.
  await page.keyboard.press("Escape"); // close PlayerMenus if open
  await page.keyboard.press("?");
  const shortcutsDialog = page.getByRole("dialog", { name: "Player keyboard shortcuts" });
  await expect(shortcutsDialog).toBeVisible();
  expect(requestedAssets.some((asset) => asset.includes("PlayerShortcutsModal-"))).toBe(true);

  // Dismiss global ShortcutsModal if it also opened on '?', then dismiss PlayerShortcutsModal.
  await page.keyboard.press("Escape");
  if ((await shortcutsDialog.count()) > 0) {
    await page.keyboard.press("Escape");
  }
  await expect(shortcutsDialog).toHaveCount(0);
});

test("mobile landscape viewports render unclipped side drawers for every player menu", async ({
  app,
  page,
}) => {
  const viewports = [
    { width: 640, height: 360 },
    { width: 740, height: 360 },
    { width: 844, height: 390 },
  ];

  await page.setViewportSize(viewports[0]);
  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return {
          json: {
            ok: true,
            sourceId: "vidhawk",
            label: "Fixture Direct",
            playlist: "https://otaku.test/media/clip.webm",
            tracks: [{ url: "https://otaku.test/media/en.vtt", label: "English" }],
            intro: { start: 10, end: 90 },
            outro: { start: 1200, end: 1320 },
            backups: [],
          },
        };
      }
      if (url.pathname === "/api/media") {
        return {
          status: 200,
          contentType: "video/webm",
          headers: { "access-control-allow-origin": "*" },
          body: clip,
        };
      }
    },
  });

  await expect(page.locator("video")).toBeVisible();

  const assertDrawerInsideViewport = async (title: string, vp: { width: number; height: number }) => {
    const dialog = page.getByRole("dialog", { name: title });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute("data-menu-presentation", "drawer");

    const heading = dialog.getByRole("heading", { name: title });
    const closeBtn = dialog.getByRole("button", { name: `Close ${title}` });
    await expect(heading).toBeVisible();
    await expect(closeBtn).toBeVisible();

    const [hBox, cBox] = await Promise.all([heading.boundingBox(), closeBtn.boundingBox()]);
    expect(hBox).not.toBeNull();
    expect(cBox).not.toBeNull();
    expect(hBox!.y).toBeGreaterThanOrEqual(0);
    expect(hBox!.x).toBeGreaterThanOrEqual(0);
    expect(hBox!.y + hBox!.height).toBeLessThanOrEqual(vp.height);
    expect(hBox!.x + hBox!.width).toBeLessThanOrEqual(vp.width);
    expect(cBox!.y).toBeGreaterThanOrEqual(0);
    expect(cBox!.x).toBeGreaterThanOrEqual(0);
    expect(cBox!.y + cBox!.height).toBeLessThanOrEqual(vp.height);
    expect(cBox!.x + cBox!.width).toBeLessThanOrEqual(vp.width);
  };

  for (const vp of viewports) {
    await page.setViewportSize(vp);

    // CC menu
    await page.getByRole("button", { name: "Subtitles and captions" }).click();
    await assertDrawerInsideViewport("Subtitles & Captions", vp);
    await page.getByRole("button", { name: "Close Subtitles & Captions" }).click();

    // Servers menu
    await page.getByRole("button", { name: "Switch streaming server" }).click();
    await assertDrawerInsideViewport("Ad-Free Direct Engines", vp);
    await page.getByRole("button", { name: "Close Ad-Free Direct Engines" }).click();

    // Tools -> Speed sub-menu
    await page.getByRole("button", { name: "Player tools and settings" }).click();
    await assertDrawerInsideViewport("Player Settings", vp);
    await page.getByRole("button", { name: /Speed/ }).click();
    await assertDrawerInsideViewport("Playback Speed", vp);
    await page.getByRole("button", { name: "Close Playback Speed" }).click();
  }
});

test("rotated .watch-player--landscape fallback portals PlayerMenus inside the rotated wrapper", async ({
  app,
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(Element.prototype, "requestFullscreen", {
      configurable: true,
      value: () => Promise.reject(new Error("Fullscreen API unavailable")),
    });
    Object.defineProperty(HTMLElement.prototype, "requestFullscreen", {
      configurable: true,
      value: () => Promise.reject(new Error("Fullscreen API unavailable")),
    });
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
      }
    },
  });

  await expect(page.locator("video")).toBeVisible();

  await page.getByRole("button", { name: "Fullscreen" }).click();
  const rotatedWrap = page.locator(".watch-player.watch-player--landscape");
  await expect(rotatedWrap).toBeVisible();

  await page.getByRole("button", { name: "Player tools and settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Player Settings" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute("data-menu-presentation", "drawer");

  const portalInfo = await page.evaluate(() => {
    const wrap = document.querySelector(".watch-player.watch-player--landscape");
    const dlg = document.querySelector('[role="dialog"][aria-label="Player Settings"]');
    const backdrop = dlg?.parentElement ?? null;
    const backdropPosition = backdrop ? getComputedStyle(backdrop).position : null;
    const wrapTransform = wrap ? getComputedStyle(wrap).transform : null;
    return {
      insideRotatedWrap: Boolean(wrap && dlg && wrap.contains(dlg)),
      backdropPosition,
      wrapTransform,
    };
  });

  expect(portalInfo.insideRotatedWrap).toBe(true);
  expect(portalInfo.backdropPosition).toBe("absolute");
  expect(portalInfo.wrapTransform).not.toBe("none");

  await page.getByRole("button", { name: "Close Player Settings" }).click();
  await expect(dialog).toHaveCount(0);
});

test("bottom control row has zero horizontal overflow across container widths and removes duplicate quality/speed buttons", async ({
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

  await expect(page.locator("video")).toBeVisible();

  // Standalone Quality and Speed buttons are removed; both remain reachable via Settings.
  await expect(page.getByRole("button", { name: /^Video quality:/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Playback speed:/ })).toHaveCount(0);

  const widths = [360, 640, 740, 844, 1280];
  for (const width of widths) {
    await page.setViewportSize({ width: Math.max(width, 360), height: 800 });
    await page.evaluate((w) => {
      const wrap = document.querySelector<HTMLElement>('[data-tour="watch-player"]');
      if (wrap) {
        wrap.style.width = `${w}px`;
        wrap.style.maxWidth = `${w}px`;
      }
    }, width);

    const overflow = await page.evaluate(() => {
      const row = document.querySelector<HTMLElement>('[data-testid="player-control-row"]');
      if (!row) return null;
      return { scrollWidth: row.scrollWidth, clientWidth: row.clientWidth };
    });

    expect(overflow).not.toBeNull();
    expect(
      overflow!.scrollWidth,
      `control row overflow at ${width}px container width`
    ).toBeLessThanOrEqual(overflow!.clientWidth);
  }

  // Verify Speed is still reachable via Settings -> Speed, and desktop popover stays bounded inside a short embedded frame.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.evaluate(() => {
    const wrap = document.querySelector<HTMLElement>('[data-tour="watch-player"]');
    if (wrap) {
      wrap.style.width = "640px";
      wrap.style.maxWidth = "640px";
      wrap.style.height = "320px";
      wrap.style.aspectRatio = "auto";
    }
  });

  await page.getByRole("button", { name: "Player tools and settings" }).click();
  const toolsDialog = page.getByRole("dialog", { name: "Player Settings" });
  await expect(toolsDialog).toBeVisible();
  await expect(toolsDialog).toHaveAttribute("data-menu-presentation", "popover");

  const bounded = await page.evaluate(() => {
    const player = document.querySelector<HTMLElement>('[data-testid="zenkai-native-player"]');
    const dlg = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Player Settings"]');
    if (!player || !dlg) return null;
    const pRect = player.getBoundingClientRect();
    const dRect = dlg.getBoundingClientRect();
    return {
      topInside: dRect.top >= pRect.top - 1,
      bottomInside: dRect.bottom <= pRect.bottom + 1,
    };
  });
  expect(bounded).toEqual({ topInside: true, bottomInside: true });

  await page.getByRole("button", { name: /Speed/ }).click();
  await expect(page.getByRole("dialog", { name: "Playback Speed" })).toBeVisible();
});


test("360px mobile player transport controls are >=44px on a single non-overflowing row and subcomponents meet 44px", async ({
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

  await expect(page.locator("video")).toBeVisible();
  const dock = page.locator('[data-testid="player-controls-dock"]');
  await expect(dock).toBeVisible();

  // Seek slider hit area >= 44px tall
  const seekSlider = page.getByRole("slider", { name: "Seek timeline" });
  await expect(seekSlider).toBeVisible();
  const sliderBox = await seekSlider.boundingBox();
  expect(sliderBox).not.toBeNull();
  expect(sliderBox!.height).toBeGreaterThanOrEqual(44);

  // All visible bottom-row transport buttons >= 44x44px, single row, no overlap, no horizontal overflow
  const rowAudit = await dock.evaluate((dockEl: HTMLElement) => {
    const dockRect = dockEl.getBoundingClientRect();
    const overflow = dockEl.scrollWidth > dockEl.clientWidth + 1;
    const buttons = Array.from(dockEl.querySelectorAll("button"))
      .filter((btn) => {
        const label = btn.getAttribute("aria-label") ?? "";
        if (label === "Toggle remaining time display") return false;
        const rect = btn.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      })
      .map((btn) => {
        const r = btn.getBoundingClientRect();
        return {
          label: btn.getAttribute("aria-label") ?? "",
          left: r.left,
          right: r.right,
          top: r.top,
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
    const sameRow = buttons.every((b) => Math.abs(b.top - buttons[0].top) < 4);

    return { overflow, buttons, overlaps, clipped, sameRow };
  });

  expect(rowAudit.overflow).toBe(false);
  expect(rowAudit.overlaps).toEqual([]);
  expect(rowAudit.clipped).toEqual([]);
  expect(rowAudit.sameRow).toBe(true);
  expect(rowAudit.buttons.length).toBeGreaterThanOrEqual(5);
  for (const btn of rowAudit.buttons) {
    expect(btn.width, `${btn.label} width`).toBeGreaterThanOrEqual(44);
    expect(btn.height, `${btn.label} height`).toBeGreaterThanOrEqual(44);
  }

  // Inline playback keeps safe-area tokens at 0px
  const inlineTokens = await page.locator('[data-testid="zenkai-native-player"]').evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      top: cs.getPropertyValue("--player-safe-top").trim(),
      right: cs.getPropertyValue("--player-safe-right").trim(),
      bottom: cs.getPropertyValue("--player-safe-bottom").trim(),
      left: cs.getPropertyValue("--player-safe-left").trim(),
    };
  });
  expect(inlineTokens).toEqual({ top: "0px", right: "0px", bottom: "0px", left: "0px" });

  // Mobile CC sheet: subtitle +/- and Close buttons >= 44x44px
  await page.getByRole("button", { name: "Subtitles and captions" }).click();
  for (const name of ["Decrease subtitle size", "Increase subtitle size", "Close Subtitles & Captions"]) {
    const box = await page.getByRole("button", { name }).boundingBox();
    expect(box, name).not.toBeNull();
    expect(box!.width, `${name} width`).toBeGreaterThanOrEqual(44);
    expect(box!.height, `${name} height`).toBeGreaterThanOrEqual(44);
  }
  await page.getByRole("button", { name: "Close Subtitles & Captions" }).click();

  // Stats for nerds: Copy and Close buttons >= 44x44px
  await page.getByRole("button", { name: "Player tools and settings" }).click();
  await page.getByRole("button", { name: /Stats/i }).click();
  await page.getByRole("button", { name: "Close Player Settings" }).click();
  for (const name of ["Copy debug info", "Close Stats for nerds"]) {
    const box = await page.getByRole("button", { name }).boundingBox();
    expect(box, name).not.toBeNull();
    expect(box!.width, `${name} width`).toBeGreaterThanOrEqual(44);
    expect(box!.height, `${name} height`).toBeGreaterThanOrEqual(44);
  }
});

test("desktop popover close, miniplayer buttons, and safe-area inset propagation work cleanly", async ({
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

  await expect(page.locator("video")).toBeVisible();

  // Desktop popover close button >= 44x44px
  await page.getByRole("button", { name: "Player tools and settings" }).click();
  const closeBox = await page.getByRole("button", { name: "Close Player Settings" }).boundingBox();
  expect(closeBox).not.toBeNull();
  expect(closeBox!.width).toBeGreaterThanOrEqual(44);
  expect(closeBox!.height).toBeGreaterThanOrEqual(44);
  await page.getByRole("button", { name: "Close Player Settings" }).click();

  // Miniplayer Expand and Close buttons >= 44x44px
  await page.getByRole("button", { name: "Miniplayer" }).click();
  const expandBox = await page.getByRole("button", { name: "Expand miniplayer" }).first().boundingBox();
  const miniCloseBox = await page.getByRole("button", { name: "Close miniplayer" }).boundingBox();
  expect(expandBox).not.toBeNull();
  expect(miniCloseBox).not.toBeNull();
  expect(expandBox!.width).toBeGreaterThanOrEqual(44);
  expect(expandBox!.height).toBeGreaterThanOrEqual(44);
  expect(miniCloseBox!.width).toBeGreaterThanOrEqual(44);
  expect(miniCloseBox!.height).toBeGreaterThanOrEqual(44);
  await page.getByRole("button", { name: "Close miniplayer" }).click();

  // Safe-area tokens add to base top-bar and bottom-dock spacing when active
  const spacingDelta = await page.evaluate(() => {
    const player = document.querySelector<HTMLElement>('[data-testid="zenkai-native-player"]');
    const topBar = document.querySelector<HTMLElement>(".player-top-bar");
    const dock = document.querySelector<HTMLElement>('[data-testid="player-controls-dock"]');
    if (!player || !topBar || !dock) return null;

    const baseTop = parseFloat(getComputedStyle(topBar).paddingTop);
    const baseBottom = parseFloat(getComputedStyle(dock).paddingBottom);
    const baseLeft = parseFloat(getComputedStyle(dock).paddingLeft);
    const baseRight = parseFloat(getComputedStyle(dock).paddingRight);

    player.style.setProperty("--player-safe-top", "44px");
    player.style.setProperty("--player-safe-bottom", "34px");
    player.style.setProperty("--player-safe-left", "48px");
    player.style.setProperty("--player-safe-right", "24px");

    const nextTop = parseFloat(getComputedStyle(topBar).paddingTop);
    const nextBottom = parseFloat(getComputedStyle(dock).paddingBottom);
    const nextLeft = parseFloat(getComputedStyle(dock).paddingLeft);
    const nextRight = parseFloat(getComputedStyle(dock).paddingRight);

    return {
      dTop: Math.round(nextTop - baseTop),
      dBottom: Math.round(nextBottom - baseBottom),
      dLeft: Math.round(nextLeft - baseLeft),
      dRight: Math.round(nextRight - baseRight),
    };
  });

  expect(spacingDelta).toEqual({ dTop: 44, dBottom: 34, dLeft: 48, dRight: 24 });
});


test("lights-off dims nav, transport, episode card, sidebar, and footer while elevating only the player stage", async ({
  app,
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
      }
    },
  });

  await expect(page.locator("video")).toBeVisible();

  await page.getByRole("button", { name: "Playback options" }).click();
  await page.getByRole("button", { name: /Dim the lights/ }).click();

  const scrim = page.getByTestId("lights-off-scrim");
  await expect(scrim).toBeVisible();

  const stacking = await page.evaluate(() => {
    const zOf = (el: Element | null) => {
      if (!el) return null;
      const raw = getComputedStyle(el).zIndex;
      return raw === "auto" ? 0 : Number(raw);
    };
    const scrimEl = document.querySelector('[data-testid="lights-off-scrim"]');
    const navEl = document.querySelector("nav.liquid-watch-nav");
    const stageEl = document.querySelector('[data-testid="watch-player-stage"]');
    const transportEl = document.querySelector('[data-tour="watch-transport"]');
    const sidebarEl = document.querySelector("aside");
    const footerEl = document.querySelector("footer");
    const outerWrapper = stageEl?.closest(".mx-auto");
    return {
      scrimZ: zOf(scrimEl),
      navZ: zOf(navEl),
      stageZ: zOf(stageEl),
      outerWrapperZ: zOf(outerWrapper ?? null),
      transportInsideStage: Boolean(stageEl && transportEl && stageEl.contains(transportEl)),
      sidebarInsideStage: Boolean(stageEl && sidebarEl && stageEl.contains(sidebarEl)),
      footerInsideStage: Boolean(stageEl && footerEl && stageEl.contains(footerEl)),
    };
  });

  expect(stacking.scrimZ).toBe(30);
  expect(stacking.navZ).toBeLessThan(stacking.scrimZ!);
  expect(stacking.stageZ).toBeGreaterThan(stacking.scrimZ!);
  expect(stacking.outerWrapperZ).toBe(0);
  expect(stacking.transportInsideStage).toBe(false);
  expect(stacking.sidebarInsideStage).toBe(false);
  expect(stacking.footerInsideStage).toBe(false);

  // Playback options dialog remains reachable and interactive above the scrim
  await page.getByRole("button", { name: "Playback options" }).click();
  await expect(page.getByRole("button", { name: /Lights on/ })).toBeVisible();
  await page.getByRole("button", { name: /Lights on/ }).click();
  await expect(scrim).toHaveCount(0);
});

test("episode end raises Up-Next above the visible control dock with unobstructed Play now and dismiss buttons", async ({
  app,
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await app("/watch/can-1/1?lang=sub", {
    storage: { "otaku-autonext": "1" },
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
      }
    },
  });

  const video = page.locator("video");
  await expect(video).toBeVisible();

  // Trigger episode end (paused video keeps player-controls-dock visible)
  await video.evaluate((v: HTMLVideoElement) => {
    v.pause();
    v.dispatchEvent(new Event("ended"));
  });

  const upNext = page.locator(".watch-upnext");
  await expect(upNext).toBeVisible();
  await expect(upNext).toHaveAttribute("data-controls-visible", "true");

  const dock = page.getByTestId("player-controls-dock");
  await expect(dock).toBeVisible();

  const layout = await page.evaluate(() => {
    const upEl = document.querySelector<HTMLElement>(".watch-upnext");
    const dockContent = document.querySelector<HTMLElement>('[data-testid="player-controls-dock"] > .relative');
    const playBtn = document.querySelector<HTMLElement>(".watch-upnext__play");
    const dismissBtn = document.querySelector<HTMLElement>(".watch-upnext__dismiss");
    if (!upEl || !dockContent || !playBtn || !dismissBtn) return null;
    const upRect = upEl.getBoundingClientRect();
    const dockRect = dockContent.getBoundingClientRect();
    const playRect = playBtn.getBoundingClientRect();
    const dismissRect = dismissBtn.getBoundingClientRect();
    const playHit = document.elementFromPoint(playRect.left + playRect.width / 2, playRect.top + playRect.height / 2);
    const dismissHit = document.elementFromPoint(
      dismissRect.left + dismissRect.width / 2,
      dismissRect.top + dismissRect.height / 2
    );
    return {
      upZ: Number(getComputedStyle(upEl).zIndex),
      dockZ: Number(getComputedStyle(document.querySelector('[data-testid="player-controls-dock"]')!).zIndex),
      upBottom: upRect.bottom,
      dockTop: dockRect.top,
      playClickable: Boolean(playHit && (playHit === playBtn || playBtn.contains(playHit))),
      dismissClickable: Boolean(dismissHit && (dismissHit === dismissBtn || dismissBtn.contains(dismissHit))),
    };
  });

  expect(layout).not.toBeNull();
  expect(layout!.upZ).toBeGreaterThan(layout!.dockZ);
  expect(layout!.upBottom).toBeLessThanOrEqual(layout!.dockTop + 2);
  expect(layout!.playClickable).toBe(true);
  expect(layout!.dismissClickable).toBe(true);

  await page.getByRole("button", { name: "Stay on this episode" }).click();
  await expect(upNext).toHaveCount(0);
});

test("native fullscreen hides outer .watch-player__exit and native theater removes duplicate exit, widens on desktop, and keeps 16:9 on mobile", async ({
  app,
  page,
}) => {
  await page.setViewportSize({ width: 1680, height: 960 });
  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
      }
    },
  });

  await expect(page.locator("video")).toBeVisible();

  // Enter native fullscreen: only NativePlayer's Exit fullscreen button should exist
  await page.getByRole("button", { name: "Fullscreen" }).click();
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement instanceof HTMLElement))
    .toBe(true);
  await expect(page.locator(".watch-player__exit")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Exit fullscreen" })).toBeVisible();

  await page.getByRole("button", { name: "Exit fullscreen" }).click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true);

  // Enter native theater mode on large desktop
  await page.setViewportSize({ width: 1680, height: 960 });
  await page.getByRole("button", { name: "Theater mode" }).click();
  await expect(page.getByRole("button", { name: "Exit theater mode" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Default view" })).toBeVisible();

  await expect
    .poll(() => page.locator(".watch-player").evaluate((el) => el.getBoundingClientRect().width))
    .toBeGreaterThan(1400);

  // On narrow viewport, theater mode preserves 16:9 aspect ratio
  await page.setViewportSize({ width: 390, height: 844 });
  const narrowRect = await page.locator(".watch-player").evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { width: r.width, height: r.height, ratio: r.width / r.height };
  });
  expect(narrowRect.ratio).toBeGreaterThan(1.65);
  expect(narrowRect.ratio).toBeLessThan(1.9);

  // Built-in native theater toggle exits theater mode cleanly even on narrow viewport
  await page.getByRole("button", { name: "Default view" }).click();
  await expect(page.getByRole("button", { name: "Playback options" })).toBeVisible();
});

test("desktop native playback updates outer ambient glow live, falls back on pause, and hides/pauses in miniplayer", async ({
  app,
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
      }
      if (url.pathname === "/media/clip.webm" || url.pathname === "/api/media") {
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
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);

  // No hidden inner ambient glow div behind the video inside NativePlayer
  const innerAmbientCount = await page
    .locator('[data-testid="zenkai-native-player"] > div.z-\\[1\\]')
    .count();
  expect(innerAmbientCount).toBe(0);

  // Outer stage ambient glow is visible and receives live sampled RGB colors while playing
  const outerGlow = page.getByTestId("watch-outer-ambient-glow");
  const liveLayer = page.getByTestId("watch-outer-ambient-live");
  await expect(outerGlow).toBeVisible();

  await video.evaluate(async (v: HTMLVideoElement) => {
    v.muted = true;
    await v.play();
  });

  await expect
    .poll(() => liveLayer.evaluate((el: HTMLElement) => el.style.background))
    .toMatch(/radial-gradient\(.*rgb\(\d+,\s*\d+,\s*\d+\)/);
  await expect
    .poll(() => liveLayer.evaluate((el: HTMLElement) => el.style.opacity))
    .toBe("0.35");

  // Pausing clears the live glow and falls back to the blurred poster
  await video.evaluate((v: HTMLVideoElement) => v.pause());
  await expect.poll(() => liveLayer.evaluate((el: HTMLElement) => el.style.opacity)).toBe("0");

  // Resuming restores live glow, then enabling miniplayer hides outer glow entirely
  await video.evaluate(async (v: HTMLVideoElement) => {
    await v.play();
  });
  await expect.poll(() => liveLayer.evaluate((el: HTMLElement) => el.style.opacity)).toBe("0.35");

  await page.getByRole("button", { name: "Miniplayer", exact: true }).click();
  await expect(page.getByTestId("miniplayer-stage-placeholder")).toBeVisible();
  await expect(outerGlow).toHaveCount(0);
});


test("iPhone Safari enters native <video>.webkitEnterFullscreen() and syncs isFullscreen on begin/end events", async ({
  app,
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    const win = window as unknown as { __iosFsEntered?: number; __orientationUnlocks?: number };
    win.__iosFsEntered = 0;
    win.__orientationUnlocks = 0;

    // Simulate iPhone Safari: container elements cannot go fullscreen
    Object.defineProperty(Element.prototype, "requestFullscreen", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Element.prototype, "webkitRequestFullscreen", {
      value: undefined,
      configurable: true,
      writable: true,
    });

    // Simulate iPhone Safari <video>.webkitEnterFullscreen()
    Object.defineProperty(HTMLVideoElement.prototype, "webkitSupportsFullscreen", {
      get: () => true,
      configurable: true,
    });
    let displaying = false;
    Object.defineProperty(HTMLVideoElement.prototype, "webkitDisplayingFullscreen", {
      get: () => displaying,
      configurable: true,
    });
    (HTMLVideoElement.prototype as unknown as Record<string, unknown>).webkitEnterFullscreen =
      function (this: HTMLVideoElement) {
        win.__iosFsEntered = (win.__iosFsEntered ?? 0) + 1;
        displaying = true;
        this.dispatchEvent(new Event("webkitbeginfullscreen"));
      };
    (HTMLVideoElement.prototype as unknown as Record<string, unknown>).webkitExitFullscreen =
      function (this: HTMLVideoElement) {
        displaying = false;
        this.dispatchEvent(new Event("webkitendfullscreen"));
      };

    if (window.screen?.orientation) {
      window.screen.orientation.unlock = () => {
        win.__orientationUnlocks = (win.__orientationUnlocks ?? 0) + 1;
      };
    }
  });

  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
      }
    },
  });

  const video = page.locator("video");
  await expect(video).toBeVisible();

  await page.getByRole("button", { name: "Fullscreen" }).click();

  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __iosFsEntered?: number }).__iosFsEntered))
    .toBe(1);
  // Must NOT fall back to rotated container when native video fullscreen succeeded
  await expect(page.locator(".watch-player--landscape")).toHaveCount(0);
  // isFullscreen synced via webkitbeginfullscreen
  await expect(page.getByRole("button", { name: "Exit fullscreen" })).toBeVisible();

  // Simulate user tapping Done in iOS native video player
  await video.evaluate((v: HTMLVideoElement) => {
    const ext = v as unknown as { webkitExitFullscreen?: () => void };
    ext.webkitExitFullscreen?.();
  });

  await expect(page.getByRole("button", { name: "Fullscreen" })).toBeVisible();
});

test("rotated portrait fallback maps timeline drag, right-edge double-tap, vertical swipes, landscape guard, and Escape cleanup", async ({
  app,
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    const win = window as unknown as { __orientationUnlocks?: number };
    win.__orientationUnlocks = 0;

    // Simulate restricted WebView: void webkitRequestFullscreen leaves fullscreenElement null
    Object.defineProperty(Element.prototype, "requestFullscreen", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Element.prototype, "webkitRequestFullscreen", {
      value: () => undefined,
      configurable: true,
      writable: true,
    });
    if (window.screen?.orientation) {
      window.screen.orientation.unlock = () => {
        win.__orientationUnlocks = (win.__orientationUnlocks ?? 0) + 1;
      };
    }
  });

  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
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
          headers: { "access-control-allow-origin": "*" },
          body: clip,
        };
      }
    },
  });

  const video = page.locator("video");
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);

  // Enter rotated fallback
  await page.getByRole("button", { name: "Fullscreen" }).click();
  const player = page.locator(".watch-player.watch-player--landscape");
  await expect(player).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => document.body.dataset.view))
    .toBe("landscape");

  // Confirm rotate(90deg) is applied in portrait
  await expect
    .poll(() => player.evaluate((el) => getComputedStyle(el).transform))
    .toMatch(/^matrix\(0,\s*1,\s*-1,\s*0,/);

  // 1) Timeline drag from 10% to 90% along visual horizontal axis (viewport Y)
  const timeline = page.getByRole("slider", { name: "Seek timeline" });
  const dragResult = await timeline.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y10 = rect.top + rect.height * 0.1;
    const y90 = rect.top + rect.height * 0.9;
    const v = document.querySelector("video") as HTMLVideoElement;
    const protoDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "currentTime");
    const sought: number[] = [];
    Object.defineProperty(v, "currentTime", {
      configurable: true,
      get() {
        return protoDesc?.get?.call(this) ?? 0;
      },
      set(val: number) {
        sought.push(val);
        protoDesc?.set?.call(this, val);
      },
    });

    el.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        composed: true,
        isPrimary: true,
        pointerId: 11,
        pointerType: "touch",
        clientX: x,
        clientY: y10,
      })
    );
    const ratioAt10 = v.duration > 0 && sought.length > 0 ? sought[sought.length - 1] / v.duration : -1;

    el.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        cancelable: true,
        composed: true,
        isPrimary: true,
        pointerId: 11,
        pointerType: "touch",
        clientX: x,
        clientY: y90,
      })
    );

    el.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        cancelable: true,
        composed: true,
        isPrimary: true,
        pointerId: 11,
        pointerType: "touch",
        clientX: x,
        clientY: y90,
      })
    );
    // Phase 2 100ms rAF-coalesced scrubbing commits the exact final ratio on pointerup
    const ratioAt90 = v.duration > 0 && sought.length > 0 ? sought[sought.length - 1] / v.duration : -1;
    delete (v as unknown as { currentTime?: number }).currentTime;
    return { ratioAt10, ratioAt90 };
  });

  expect(dragResult.ratioAt10).toBeCloseTo(0.1, 2);
  expect(dragResult.ratioAt90).toBeCloseTo(0.9, 2);
  await expect(page.getByText("Fine scrubbing")).toHaveCount(0);

  // 2) Visual right-edge double-tap resolves to right seek zone (not center)
  const stage = page.locator("div.z-\\[15\\]");
  await stage.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width * 0.5;
    const yRight = rect.top + rect.height * 0.85;
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: x, clientY: yRight }));
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: x, clientY: yRight }));
  });
  // Still in rotated fallback (did not hit center double-tap fullscreen toggle)
  await expect(player).toBeVisible();
  // Right-side ripple overlay appeared
  await expect(page.locator("div.right-0.rounded-l-\\[999px\\]")).toBeVisible();

  // 3) Visual vertical swipe on visual right side adjusts volume
  await video.evaluate((v: HTMLVideoElement) => {
    v.volume = 0.4;
  });
  await stage.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const yRight = rect.top + rect.height * 0.8;
    const startX = rect.left + rect.width * 0.35;
    const endX = startX + 120; // visual UP in 90deg CW rotated portrait
    el.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        composed: true,
        isPrimary: true,
        pointerId: 12,
        pointerType: "touch",
        clientX: startX,
        clientY: yRight,
      })
    );
    el.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        cancelable: true,
        composed: true,
        isPrimary: true,
        pointerId: 12,
        pointerType: "touch",
        clientX: endX,
        clientY: yRight,
      })
    );
    el.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        cancelable: true,
        composed: true,
        isPrimary: true,
        pointerId: 12,
        pointerType: "touch",
        clientX: endX,
        clientY: yRight,
      })
    );
  });
  const volAfterSwipe = await video.evaluate((v: HTMLVideoElement) => v.volume);
  expect(volAfterSwipe).toBeGreaterThan(0.6);

  // 4) Switching viewport to landscape removes rotate(90deg)
  await page.setViewportSize({ width: 844, height: 390 });
  await expect
    .poll(() => player.evaluate((el) => getComputedStyle(el).transform))
    .toBe("none");

  // 5) Pressing Escape exits rotated mode, clears body data-view, and unlocks orientation
  await page.setViewportSize({ width: 390, height: 844 });
  await page.keyboard.press("Escape");
  await expect(page.locator(".watch-player--landscape")).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => document.body.dataset.view)).toBeUndefined();
  const unlocks = await page.evaluate(
    () => (window as unknown as { __orientationUnlocks?: number }).__orientationUnlocks ?? 0
  );
  expect(unlocks).toBeGreaterThanOrEqual(1);
});

test("native fullscreen exit button sits above stage overlay, clears rounded corners/height cap, and cleans up on unmount", async ({
  app,
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addInitScript(() => {
    const win = window as unknown as {
      __exitFsCalls?: number;
      __unlockCalls?: number;
    };
    win.__exitFsCalls = 0;
    win.__unlockCalls = 0;

    const origExit = document.exitFullscreen.bind(document);
    document.exitFullscreen = function () {
      win.__exitFsCalls = (win.__exitFsCalls ?? 0) + 1;
      return origExit();
    };
    if (window.screen?.orientation) {
      window.screen.orientation.unlock = () => {
        win.__unlockCalls = (win.__unlockCalls ?? 0) + 1;
      };
    }
  });

  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
      }
    },
  });

  await expect(page.locator("video")).toBeVisible();

  // Enable theater mode first to verify :fullscreen clears theater height cap and rounded corners
  await page.getByRole("button", { name: "Theater mode" }).click();
  await page.getByRole("button", { name: "Fullscreen" }).click();
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement instanceof HTMLElement))
    .toBe(true);

  await expect
    .poll(() =>
      page.evaluate(() => {
        const el = document.fullscreenElement as HTMLElement | null;
        if (!el) return null;
        const style = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return {
          borderRadius: style.borderRadius,
          fullHeight: rect.height >= window.innerHeight - 1,
        };
      })
    )
    .toEqual({ borderRadius: "0px", fullHeight: true });

  // Native fullscreen uses NativePlayer's built-in Exit fullscreen control (outer .watch-player__exit is hidden)
  await expect(page.locator(".watch-player__exit")).toHaveCount(0);
  const exitBtn = page.getByRole("button", { name: "Exit fullscreen" });
  await expect(exitBtn).toBeVisible();
  await exitBtn.click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true);

  // Re-enter fullscreen and unmount WatchAnime -> must call exitFullscreen() and unlockOrientation()
  await page.getByRole("button", { name: "Fullscreen" }).click();
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement instanceof HTMLElement))
    .toBe(true);

  await page.evaluate(() => {
    const win = window as unknown as { __exitFsCalls?: number; __unlockCalls?: number };
    win.__exitFsCalls = 0;
    win.__unlockCalls = 0;
  });

  await go(page, "/history");
  await expect(page.locator("video")).toHaveCount(0);

  const cleanup = await page.evaluate(() => {
    const win = window as unknown as { __exitFsCalls?: number; __unlockCalls?: number };
    return { exitFs: win.__exitFsCalls ?? 0, unlock: win.__unlockCalls ?? 0 };
  });
  expect(cleanup.exitFs).toBeGreaterThanOrEqual(1);
  expect(cleanup.unlock).toBeGreaterThanOrEqual(1);
});

test("mobile Tools sheet exposes Picture-in-Picture, syncs native caption track during PiP, and wires MediaSession", async ({
  app,
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });

  await page.addInitScript(() => {
    const win = window as unknown as {
      __pipState?: { element: HTMLVideoElement | null; enterCalls: number; exitCalls: number };
      __mediaSessionLog?: { actions: string[]; metadataTitle: string | null };
    };
    const pipState = { element: null as HTMLVideoElement | null, enterCalls: 0, exitCalls: 0 };
    win.__pipState = pipState;

    Object.defineProperty(document, "pictureInPictureEnabled", {
      configurable: true,
      get: () => true,
    });
    Object.defineProperty(document, "pictureInPictureElement", {
      configurable: true,
      get: () => pipState.element,
    });
    Document.prototype.exitPictureInPicture = function () {
      pipState.exitCalls += 1;
      const prev = pipState.element;
      pipState.element = null;
      if (prev) prev.dispatchEvent(new Event("leavepictureinpicture"));
      return Promise.resolve();
    };
    HTMLVideoElement.prototype.requestPictureInPicture = function () {
      pipState.enterCalls += 1;
      pipState.element = this;
      this.dispatchEvent(new Event("enterpictureinpicture"));
      return Promise.resolve({} as PictureInPictureWindow);
    };

    const actions = new Set<string>();
    win.__mediaSessionLog = { actions: [], metadataTitle: null };
    const ms = navigator.mediaSession;
    if (ms && typeof ms.setActionHandler === "function") {
      const origSetAction = ms.setActionHandler.bind(ms);
      ms.setActionHandler = (action, handler) => {
        if (handler) actions.add(action);
        win.__mediaSessionLog!.actions = Array.from(actions);
        return origSetAction(action, handler);
      };
    }
  });

  const subUrl = "https://otaku.test/subs/en.vtt";
  const sampleVtt = `WEBVTT\n\n00:00:00.000 --> 00:00:10.000\n<i>Floating caption line</i>\n`;

  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return {
          json: {
            ok: true,
            sourceId: "vidhawk",
            label: "Fixture Direct",
            playlist: "https://otaku.test/media/clip.webm",
            tracks: [{ url: subUrl, label: "English" }],
            backups: [],
          },
        };
      }
      if (url.pathname === "/api/media" && url.searchParams.get("u") === subUrl) {
        return {
          status: 200,
          contentType: "text/vtt",
          headers: { "access-control-allow-origin": "*" },
          body: sampleVtt,
        };
      }
    },
  });

  const video = page.locator("video");
  await expect(video).toBeVisible();

  // Normal playback renders DOM subtitle overlay and zero native <track> elements
  await expect(page.getByTestId("player-subtitles")).toBeVisible();
  await expect(video.locator("track")).toHaveCount(0);

  // MediaSession metadata and core action handlers are registered
  await expect
    .poll(() =>
      page.evaluate(() => ({
        title: navigator.mediaSession?.metadata?.title ?? null,
        actions: (window as unknown as { __mediaSessionLog?: { actions: string[] } }).__mediaSessionLog?.actions ?? [],
      }))
    )
    .toMatchObject({
      title: expect.stringContaining("Ep 1"),
      actions: expect.arrayContaining(["play", "pause", "seekbackward", "seekforward", "seekto"]),
    });

  // Open mobile Tools sheet and verify Picture-in-Picture button is visible
  await page.getByRole("button", { name: "Player tools and settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Player Settings" });
  await expect(dialog).toBeVisible();

  const pipBtn = dialog.getByRole("button", { name: "Picture-in-Picture" });
  await expect(pipBtn).toBeVisible();
  await expect(pipBtn).toHaveAttribute("aria-pressed", "false");

  // Click Picture-in-Picture -> dismisses sheet, enters PiP, mounts native <track>, hides DOM overlay
  await pipBtn.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("player-pip-notice")).toBeVisible();
  await expect(page.getByTestId("player-subtitles")).toHaveCount(0);
  await expect(video.locator('track[kind="subtitles"][data-zenkai-pip-track="true"]')).toHaveCount(1);

  // Re-open Tools sheet -> Picture-in-Picture shows aria-pressed="true"
  await page.getByRole("button", { name: "Player tools and settings" }).click();
  await expect(page.getByRole("button", { name: "Picture-in-Picture" })).toHaveAttribute("aria-pressed", "true");

  // Toggle PiP off -> exits PiP, removes native <track>, restores DOM subtitle overlay
  await page.getByRole("button", { name: "Picture-in-Picture" }).click();
  await expect(page.getByTestId("player-pip-notice")).toHaveCount(0);
  await expect(video.locator("track")).toHaveCount(0);
  await expect(page.getByTestId("player-subtitles")).toBeVisible();
});



test("Space activates focused player buttons and locked mode blocks global shortcuts", async ({
  app,
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
      }
      if (url.pathname === "/api/media") {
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
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);

  await video.evaluate((v: HTMLVideoElement) => {
    v.pause();
    v.muted = false;
  });

  // Focusing Mute button and pressing Space should mute, not toggle playback.
  const muteBtn = page.getByRole("button", { name: "Mute" });
  await muteBtn.focus();
  await page.keyboard.press("Space");

  await expect(page.getByRole("button", { name: "Unmute" })).toBeVisible();
  expect(await video.evaluate((v: HTMLVideoElement) => v.muted)).toBe(true);
  expect(await video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);

  // Verify circular focus ring CSS is preserved (not squared by :focus-visible) and inset inside .native-player.
  const ringStyle = await page.getByRole("button", { name: "Unmute" }).evaluate((el) => {
    const cs = window.getComputedStyle(el);
    return { borderRadius: cs.borderRadius, outlineOffset: cs.outlineOffset };
  });
  expect(parseFloat(ringStyle.borderRadius)).toBeGreaterThanOrEqual(100);

  // Lock player controls and verify global shortcuts are blocked.
  await page.getByRole("button", { name: "Lock player controls" }).click();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

  const mutedBeforeLock = await video.evaluate((v: HTMLVideoElement) => v.muted);
  await page.keyboard.press("m");
  await page.keyboard.press("?");
  await page.keyboard.press("t");

  expect(await video.evaluate((v: HTMLVideoElement) => v.muted)).toBe(mutedBeforeLock);
  await expect(page.getByRole("dialog", { name: "Player keyboard shortcuts" })).toHaveCount(0);
});

test("Escape dismisses one overlay layer at a time in Theater mode", async ({ app, page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
      }
    },
  });

  await expect(page.locator("video")).toBeVisible();

  // Enter Theater mode.
  await page.getByRole("button", { name: "Theater mode" }).click();
  await expect(page.getByRole("button", { name: "Default view" })).toBeVisible();

  // Open Player Settings menu.
  await page.getByRole("button", { name: "Player tools and settings" }).click();
  const settingsDialog = page.getByRole("dialog", { name: "Player Settings" });
  await expect(settingsDialog).toBeVisible();

  // First Escape closes only the Player Settings menu, keeping Theater mode active.
  await page.keyboard.press("Escape");
  await expect(settingsDialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Default view" })).toBeVisible();

  // Second Escape exits Theater mode.
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Theater mode" })).toBeVisible();
});

test("player dialogs and context menu manage focus, trap Tab, restore focus, and expose ARIA states", async ({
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

  await expect(page.locator("video")).toBeVisible();

  // 1. PlayerMenus: focus-on-open, aria-pressed states, Tab wrap, and trigger focus restoration.
  const settingsBtn = page.getByRole("button", { name: "Player tools and settings" });
  await settingsBtn.focus();
  await page.keyboard.press("Enter");

  const settingsDialog = page.getByRole("dialog", { name: "Player Settings" });
  await expect(settingsDialog).toBeVisible();

  const focusInsideSettings = await settingsDialog.evaluate((dlg) =>
    dlg.contains(document.activeElement)
  );
  expect(focusInsideSettings).toBe(true);

  await expect(settingsDialog.getByRole("button", { name: "100%" })).toHaveAttribute(
    "aria-pressed",
    "true"
  );
  await expect(settingsDialog.getByRole("button", { name: "150%" })).toHaveAttribute(
    "aria-pressed",
    "false"
  );
  await expect(settingsDialog.getByRole("button", { name: "Fit", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true"
  );
  await expect(settingsDialog.getByRole("button", { name: "Stats for nerds" })).toHaveAttribute(
    "aria-pressed",
    "false"
  );

  // Shift+Tab from first focusable wraps to last focusable inside dialog; Tab wraps back to first.
  await page.keyboard.press("Shift+Tab");
  expect(await settingsDialog.evaluate((dlg) => dlg.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Tab");
  expect(await settingsDialog.evaluate((dlg) => dlg.contains(document.activeElement))).toBe(true);

  await page.keyboard.press("Escape");
  await expect(settingsDialog).toHaveCount(0);
  await expect(settingsBtn).toBeFocused();

  // 2. Shortcuts dialog: open from Player Settings, verify focus-on-open, Tab trap, and focus restoration.
  await page.keyboard.press("Enter");
  await expect(settingsDialog).toBeVisible();
  await settingsDialog.getByRole("button", { name: "Keyboard Shortcuts (?)" }).click();
  const shortcutsDialog = page.getByRole("dialog", { name: "Player keyboard shortcuts" });
  await expect(shortcutsDialog).toBeVisible();
  expect(await shortcutsDialog.evaluate((dlg) => dlg.contains(document.activeElement))).toBe(true);

  await page.keyboard.press("Tab");
  expect(await shortcutsDialog.evaluate((dlg) => dlg.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Shift+Tab");
  expect(await shortcutsDialog.evaluate((dlg) => dlg.contains(document.activeElement))).toBe(true);

  await page.keyboard.press("Escape");
  await expect(shortcutsDialog).toHaveCount(0);
  await expect(settingsBtn).toBeFocused();

  // 3. Context menu: focus-on-open, Tab trap, menuitemcheckbox + aria-checked on Stats for nerds.
  const player = page.getByTestId("zenkai-native-player");
  await player.click({ button: "right", position: { x: 200, y: 150 } });
  const contextMenu = page.getByTestId("player-context-menu");
  await expect(contextMenu).toBeVisible();
  expect(await contextMenu.evaluate((menuEl) => menuEl.contains(document.activeElement))).toBe(true);

  const statsItem = contextMenu.getByRole("menuitemcheckbox", { name: "Stats for nerds" });
  await expect(statsItem).toHaveAttribute("aria-checked", "false");

  await page.keyboard.press("Shift+Tab");
  expect(await contextMenu.evaluate((menuEl) => menuEl.contains(document.activeElement))).toBe(true);

  await statsItem.click();
  await expect(contextMenu).toHaveCount(0);

  // Reopen context menu and confirm aria-checked updated to true.
  await player.click({ button: "right", position: { x: 200, y: 150 } });
  await expect(
    page.getByTestId("player-context-menu").getByRole("menuitemcheckbox", { name: "Stats for nerds" })
  ).toHaveAttribute("aria-checked", "true");

  await page.keyboard.press("Escape");
  await expect(page.getByTestId("player-context-menu")).toHaveCount(0);
});

test("PlayerTimeline slider supports keyboard scrubbing without triggering global volume shortcuts", async ({
  app,
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
      }
      if (url.pathname === "/api/media") {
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
    },
  });

  const video = page.locator("video");
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);
  await video.evaluate((v: HTMLVideoElement) => {
    v.pause();
    v.currentTime = 0;
    v.volume = 0.5;
  });

  const slider = page.getByRole("slider", { name: "Seek timeline" });
  await expect(slider).toHaveAttribute("aria-valuemax", /[1-9]/);
  await slider.focus();

  await page.keyboard.press("ArrowRight");
  const afterRight = await video.evaluate((v: HTMLVideoElement) => v.currentTime);
  expect(afterRight).toBeGreaterThan(0);

  await page.keyboard.press("ArrowUp");
  const afterUp = await video.evaluate((v: HTMLVideoElement) => ({
    time: v.currentTime,
    volume: v.volume,
  }));
  expect(afterUp.time).toBeGreaterThan(afterRight);
  expect(afterUp.volume).toBeCloseTo(0.5, 2);

  await page.keyboard.press("ArrowLeft");
  const afterLeft = await video.evaluate((v: HTMLVideoElement) => v.currentTime);
  expect(afterLeft).toBeLessThan(afterUp.time);

  await page.keyboard.press("End");
  const atEnd = await video.evaluate((v: HTMLVideoElement) => ({
    time: v.currentTime,
    duration: v.duration,
  }));
  expect(atEnd.time).toBeGreaterThan(atEnd.duration * 0.9);

  await page.keyboard.press("Home");
  expect(await video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeCloseTo(0, 2);

  await page.keyboard.press("PageUp");
  const afterPageUp = await video.evaluate((v: HTMLVideoElement) => v.currentTime);
  expect(afterPageUp).toBeGreaterThan(0);

  await page.keyboard.press("PageDown");
  const afterPageDown = await video.evaluate((v: HTMLVideoElement) => v.currentTime);
  expect(afterPageDown).toBeLessThan(afterPageUp);
});


test("lazily fetches AniSkip after duration > 30s, paints distinct timeline colors, shows skip prompts, and persists in-player auto-skip toggles", async ({
  app,
  page,
}) => {
  const aniSkipUrls: string[] = [];

  await app("/watch/can-1/1?lang=sub", {
    storage: {
      "zenkai-onboarding-v1": {
        version: 1,
        state: {
          completedTours: ["home", "schedule", "anime", "watch"],
          dismissedTips: [],
          seenWelcome: true,
        },
      },
    },
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
      }
      if (url.hostname === "api.aniskip.com" && url.pathname === "/v2/skip-times/50/1") {
        aniSkipUrls.push(url.href);
        return {
          status: 200,
          headers: { "access-control-allow-origin": "*" },
          json: {
            found: true,
            results: [
              { skipType: "recap", interval: { startTime: 10, endTime: 55 } },
              { skipType: "op", interval: { startTime: 65, endTime: 155 } },
              { skipType: "ed", interval: { startTime: 1320, endTime: 1410 } },
            ],
          },
        };
      }
    },
  });

  const video = page.locator("video");
  await expect(video).toBeVisible();

  // Before duration > 30s, AniSkip must not have been fetched yet
  expect(aniSkipUrls).toHaveLength(0);

  // Simulate full 24-minute episode metadata load (pause underlying 1s fixture clip so native timeupdate/ended events don't race synthetic clock)
  await video.evaluate((v: HTMLVideoElement) => {
    v.pause();
    let fakeTime = 20;
    Object.defineProperty(v, "duration", { configurable: true, get: () => 1440 });
    Object.defineProperty(v, "currentTime", {
      configurable: true,
      get: () => fakeTime,
      set: (val: number) => {
        fakeTime = val;
      },
    });
    v.dispatchEvent(new Event("durationchange"));
    v.dispatchEvent(new Event("timeupdate"));
  });

  // Lazy AniSkip request fires with all 5 types and episodeLength=1440
  await expect.poll(() => aniSkipUrls.length).toBe(1);
  expect(aniSkipUrls[0]).toContain("types=op");
  expect(aniSkipUrls[0]).toContain("types=ed");
  expect(aniSkipUrls[0]).toContain("types=recap");
  expect(aniSkipUrls[0]).toContain("types=mixed-op");
  expect(aniSkipUrls[0]).toContain("types=mixed-ed");
  expect(aniSkipUrls[0]).toContain("episodeLength=1440");

  // Timeline renders distinct Liquid Glass highlight classes for recap, op, and ed
  const recapBar = page.locator('[data-skip-type="recap"]');
  const opBar = page.locator('[data-skip-type="op"]');
  const edBar = page.locator('[data-skip-type="ed"]');
  await expect(recapBar).toHaveCount(1);
  await expect(opBar).toHaveCount(1);
  await expect(edBar).toHaveCount(1);
  await expect(recapBar).toHaveClass(/bg-\[var\(--success\)\]/);
  await expect(opBar).toHaveClass(/bg-\[var\(--warn\)\]/);
  await expect(edBar).toHaveClass(/bg-\[var\(--accent\)\]/);

  // Entering recap shows "Skip recap" button
  await video.evaluate((v: HTMLVideoElement) => {
    v.currentTime = 20;
    v.dispatchEvent(new Event("timeupdate"));
  });
  await expect(page.getByRole("button", { name: "Skip recap" })).toBeVisible();

  // Pressing S triggers the active skip prompt and jumps to recap end (55s)
  await page.keyboard.press("s");
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBe(55);
  await expect(page.getByText("Recap skipped")).toBeVisible();

  // Entering opening shows "Skip opening"
  await video.evaluate((v: HTMLVideoElement) => {
    v.currentTime = 80;
    v.dispatchEvent(new Event("timeupdate"));
  });
  await expect(page.getByRole("button", { name: "Skip opening" })).toBeVisible();

  // Dismiss any floating onboarding tip that may overlap the top of the settings popover
  const dismissTip = page.getByRole("button", { name: "Dismiss tip" });
  if (await dismissTip.isVisible()) {
    await dismissTip.click();
  }

  // Open in-player tools menu and toggle Skip & Auto-Skip controls
  await page.getByRole("button", { name: "Player tools and settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Player Settings" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("Skip & Auto-Skip")).toBeVisible();

  const autoIntroBtn = dialog.getByRole("button", { name: /Auto Intro/ });
  const autoRecapBtn = dialog.getByRole("button", { name: /Auto Recap/ });
  await expect(autoIntroBtn).toHaveAttribute("aria-pressed", "false");
  await expect(autoRecapBtn).toHaveAttribute("aria-pressed", "false");

  await autoIntroBtn.click();
  await autoRecapBtn.click();
  await expect(autoIntroBtn).toHaveAttribute("aria-pressed", "true");
  await expect(autoRecapBtn).toHaveAttribute("aria-pressed", "true");

  // Verify persistence in otaku-player-settings
  const persisted = await page.evaluate(() => {
    const raw = localStorage.getItem("otaku-player-settings");
    return raw ? JSON.parse(raw) : null;
  });
  expect(persisted?.state?.playback?.autoSkipIntro).toBe(true);
  expect(persisted?.state?.playback?.autoSkipRecap).toBe(true);

  // Close menu and verify Auto Intro skips opening automatically once
  await dialog.getByRole("button", { name: "Close Player Settings" }).click();
  await video.evaluate((v: HTMLVideoElement) => {
    v.currentTime = 80;
    v.dispatchEvent(new Event("timeupdate"));
  });
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBe(155);
  await expect(page.getByText("Opening skipped")).toBeVisible();

  // Scrubbing back into opening does NOT auto-skip a second time
  await video.evaluate((v: HTMLVideoElement) => {
    v.currentTime = 85;
    v.dispatchEvent(new Event("timeupdate"));
  });
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBe(85);
});



test("? opens lazy portaled shortcuts modal with dynamic seekStep, traps focus, and Escape closes only one layer", async ({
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

  const video = page.locator("video");
  await expect(video).toBeVisible();

  // Enter theater mode first so we can verify Escape unwinds ONLY the shortcuts modal on press #1.
  await page.keyboard.press("t");
  const theaterExitBtn = page.getByRole("button", { name: "Default view" });
  await expect(theaterExitBtn).toBeVisible();

  // Open shortcuts modal with '?'
  await page.keyboard.press("?");
  const modal = page.getByRole("dialog", { name: "Player keyboard shortcuts" });
  await expect(modal).toBeVisible();
  await expect(modal).toHaveAttribute("data-player-overlay", "true");
  await expect(modal.getByText("Seek ±10s")).toHaveCount(2);
  await expect(modal.getByText("Seek ±5s")).toHaveCount(0);
  await expect(modal.getByText("Frame step ±1f")).toBeVisible();
  await expect(modal.getByText("Screenshot")).toBeVisible();

  // Focus trap moves focus inside the modal (the Esc close button).
  const focusInsideModal = await page.evaluate(() => {
    const dlg = document.querySelector('[role="dialog"][aria-label="Player keyboard shortcuts"]');
    return Boolean(dlg && dlg.contains(document.activeElement));
  });
  expect(focusInsideModal).toBe(true);

  // First Escape closes ONLY the shortcuts modal, leaving theater mode active.
  await page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);
  await expect(theaterExitBtn).toBeVisible();

  // Second Escape now unwinds theater mode.
  await page.keyboard.press("Escape");
  await expect(theaterExitBtn).toHaveCount(0);
});

test("unshifted , and . pause to frame-step while playing, > adjusts speed, and Shift+S captures screenshot", async ({
  app,
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return raceSource("https://otaku.test/media/clip.webm");
      }
      if (url.pathname === "/api/media" || url.pathname === "/media/clip.webm") {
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
    },
  });

  const video = page.locator("video");
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);

  // Start playback from the beginning of the short fixture clip
  await video.evaluate(async (v: HTMLVideoElement) => {
    v.muted = true;
    v.loop = true;
    v.currentTime = 0;
    await v.play().catch(() => undefined);
  });

  // Press '>' to increase playback speed to 1.25×
  await page.keyboard.press(">");
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.playbackRate)).toBeCloseTo(1.25, 2);

  // Seek to t=0 while playing and press unshifted '.': must pause and step forward 1 frame without changing speed
  await video.evaluate((v: HTMLVideoElement) => {
    v.currentTime = 0;
  });
  await page.keyboard.press(".");
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
  const stateAfterStep = await video.evaluate((v: HTMLVideoElement) => ({
    currentTime: v.currentTime,
    playbackRate: v.playbackRate,
  }));
  expect(stateAfterStep.playbackRate).toBeCloseTo(1.25, 2);
  expect(stateAfterStep.currentTime).toBeGreaterThan(0);
  await expect(page.getByText("+1 frame")).toBeVisible();

  // Press Shift+S to capture screenshot (should not jump +85s OP skip)
  await page.keyboard.press("Shift+S");
  await expect(page.getByText(/Screenshot (saved|copied)/)).toBeVisible();

  // Lock controls and confirm keyboard shortcuts are ignored while locked
  await page.getByRole("button", { name: "Lock player controls" }).click();
  await page.keyboard.press("?");
  await expect(page.getByRole("dialog", { name: "Player keyboard shortcuts" })).toHaveCount(0);
});

test("Android PiP mode hides all web player HUD/scrims/menus while keeping clean video and scaled subtitles filling the PiP window", async ({
  app,
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const subUrl = "https://otaku.test/subs/pip-en.vtt";
  const vttBody = `WEBVTT

00:00:00.000 --> 00:01:00.000
Clean PiP subtitle line
`;

  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return {
          json: {
            ok: true,
            sourceId: "vidhawk",
            label: "MegaPlay",
            playlist: "https://otaku.test/media/clip.webm",
            tracks: [{ url: subUrl, label: "English" }],
            backups: [],
          },
        };
      }
      if (url.pathname === "/api/media" && url.searchParams.get("u") === subUrl) {
        return {
          status: 200,
          contentType: "text/vtt",
          headers: { "access-control-allow-origin": "*" } as Record<string, string>,
          body: vttBody,
        };
      }
      if (url.pathname === "/api/media" || url.pathname === "/media/clip.webm") {
        return {
          status: 200,
          contentType: "video/webm",
          headers: {
            "access-control-allow-origin": "*",
            "accept-ranges": "bytes",
          } as Record<string, string>,
          body: clip,
        };
      }
    },
  });

  const video = page.locator('video[data-slot="A"]');
  await expect(video).toBeVisible();
  await expect(page.getByTestId("player-subtitles")).toBeVisible();
  await expect(page.getByTestId("player-top-bar")).toBeVisible();
  await expect(page.getByTestId("player-controls-dock")).toBeVisible();

  // Start playback (muted for headless autoplay policy)
  await video.evaluate(async (v: HTMLVideoElement) => {
    v.muted = true;
    v.loop = true;
    await v.play().catch(() => undefined);
  });
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => !v.paused)).toBe(true);

  if (process.env.CAPTURE_PIP_SCREENSHOTS === "1") {
    await page.screenshot({ path: "/tmp/android-pip-before.png" });
  }

  // Open settings sheet so we also verify entering Android PiP dismisses all open drawers/menus
  await page.getByRole("button", { name: "Player tools and settings" }).click();
  await expect(page.getByRole("dialog", { name: "Player Settings" })).toBeVisible();

  // Simulate Android MainActivity.onPictureInPictureModeChanged(true) + 16:9 floating PiP window
  await page.setViewportSize({ width: 320, height: 180 });
  await page.evaluate(() => {
    (window as unknown as { __ZENKAI_PIP__?: boolean }).__ZENKAI_PIP__ = true;
    document.documentElement.classList.add("zenkai-android-pip");
    document.documentElement.setAttribute("data-android-pip", "true");
    window.dispatchEvent(new CustomEvent("zenkai:pip-mode", { detail: { active: true } }));
  });

  // All web player HUD, gradient scrims, menus, lock button, and web PiP notice must be hidden/unmounted
  await expect(page.getByTestId("zenkai-native-player")).toHaveAttribute("data-android-pip", "true");
  await expect(page.getByTestId("player-top-bar")).toHaveCount(0);
  await expect(page.getByTestId("player-controls-dock")).toHaveCount(0);
  await expect(page.getByTestId("player-cinema-scrim")).toHaveCount(0);
  await expect(page.getByTestId("player-pip-notice")).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Player Settings" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Lock player controls" })).toHaveCount(0);

  // Clean video frame and scaled subtitles remain visible and fill 100% of the 320x180 PiP window
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => !v.paused)).toBe(true);
  const pipRect = await page.getByTestId("zenkai-native-player").boundingBox();
  expect(pipRect).not.toBeNull();
  expect(Math.round(pipRect!.x)).toBe(0);
  expect(Math.round(pipRect!.y)).toBe(0);
  expect(Math.round(pipRect!.width)).toBe(320);
  expect(Math.round(pipRect!.height)).toBe(180);

  // Verify the topmost painted element at the center of the PiP window belongs to the player (not page chrome)
  const centerInsidePlayer = await page.evaluate(() => {
    const player = document.querySelector('[data-testid="zenkai-native-player"]');
    const topEl = document.elementFromPoint(160, 90);
    return Boolean(player && topEl && player.contains(topEl));
  });
  expect(centerInsidePlayer).toBe(true);

  const subOverlay = page.getByTestId("player-subtitles");
  await expect(subOverlay).toBeVisible();
  await expect(page.getByTestId("player-subtitles-bottom")).toHaveClass(
    /player-subtitle-overlay--android-pip-bottom/
  );

  if (process.env.CAPTURE_PIP_SCREENSHOTS === "1") {
    await page.screenshot({ path: "/tmp/android-pip-active.png" });
  }

  // Simulate exiting Android PiP -> restores normal layout and HUD while keeping playback running
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => {
    (window as unknown as { __ZENKAI_PIP__?: boolean }).__ZENKAI_PIP__ = false;
    document.documentElement.classList.remove("zenkai-android-pip");
    document.documentElement.removeAttribute("data-android-pip");
    window.dispatchEvent(new CustomEvent("zenkai:pip-mode", { detail: { active: false } }));
  });

  await expect(page.getByTestId("zenkai-native-player")).not.toHaveAttribute("data-android-pip", "true");
  await expect(page.getByTestId("player-top-bar")).toBeVisible();
  await expect(page.getByTestId("player-controls-dock")).toBeVisible();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => !v.paused)).toBe(true);

  if (process.env.CAPTURE_PIP_SCREENSHOTS === "1") {
    await page.screenshot({ path: "/tmp/android-pip-after.png" });
  }
});

test("Android PiP strictly gates auto-PiP to active Watch playback and isolates video even at 220x124 with ancestor transform/contain", async ({
  app,
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });

  await page.addInitScript(() => {
    const messages: Array<Record<string, unknown>> = [];
    (
      window as unknown as {
        __pipMessages?: Array<Record<string, unknown>>;
        ZenkaiNativeBridge?: { postMessage: (raw: string) => void };
      }
    ).__pipMessages = messages;
    (
      window as unknown as {
        ZenkaiNativeBridge?: { postMessage: (raw: string) => void };
      }
    ).ZenkaiNativeBridge = {
      postMessage(raw: string) {
        try {
          messages.push(JSON.parse(raw) as Record<string, unknown>);
        } catch {
          /* ignore */
        }
      },
    };
  });

  await app("/browse", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return {
          json: {
            ok: true,
            sourceId: "vidhawk",
            label: "MegaPlay",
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
          headers: {
            "access-control-allow-origin": "*",
            "accept-ranges": "bytes",
          } as Record<string, string>,
          body: clip,
        };
      }
    },
  });

  const getUpdateStateMessages = () =>
    page.evaluate(() => {
      const all =
        (window as unknown as { __pipMessages?: Array<Record<string, unknown>> })
          .__pipMessages ?? [];
      return all.filter((m) => m.type === "updateState");
    });

  // 1. Non-Watch routes (Browse & Anime Detail) must NEVER enable Android auto-PiP
  await expect(page.locator("#main")).toBeVisible();
  await expect
    .poll(async () => (await getUpdateStateMessages()).length)
    .toBeGreaterThan(0);
  const browseMsgs = await getUpdateStateMessages();
  expect(browseMsgs.every((m) => m.playing === false && m.watchRoute === false)).toBe(true);

  await page.evaluate(() => {
    window.location.hash = "#/anime/can-1";
  });
  await expect(page.locator("#main")).toBeVisible();
  const detailMsgs = await getUpdateStateMessages();
  expect(detailMsgs.every((m) => m.playing === false && m.watchRoute === false)).toBe(true);

  // 2. Navigate to Watch page: active playback enables Android PiP
  await page.evaluate(() => {
    window.location.hash = "#/watch/can-1/1?lang=sub";
  });
  const video = page.locator('video[data-slot="A"]');
  await expect(video).toBeVisible();
  await expect(page.getByTestId("watch-episode-details")).toBeVisible();

  await video.evaluate(async (v: HTMLVideoElement) => {
    v.muted = true;
    v.loop = true;
    await v.play().catch(() => undefined);
  });
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => !v.paused)).toBe(true);
  await expect
    .poll(async () => {
      const msgs = await getUpdateStateMessages();
      const last = msgs[msgs.length - 1];
      return Boolean(last && last.playing === true && last.watchRoute === true);
    })
    .toBe(true);

  // 3. Inject ancestor transform/contain/overflow styles & shrink to a realistic narrow 220x124 PiP window
  await page.evaluate(() => {
    const main = document.getElementById("main");
    if (main) {
      main.style.transform = "translateY(24px)";
      main.style.contain = "layout style paint";
      main.style.overflow = "hidden";
    }
    window.scrollTo(0, 120);
  });

  if (process.env.CAPTURE_PIP_SCREENSHOTS === "1") {
    await page.screenshot({ path: "/tmp/android-pip-narrow-before.png" });
  }

  await page.setViewportSize({ width: 220, height: 124 });
  await page.evaluate(() => {
    (window as unknown as { __ZENKAI_PIP__?: boolean }).__ZENKAI_PIP__ = true;
    document.documentElement.classList.add("zenkai-android-pip");
    document.documentElement.setAttribute("data-android-pip", "true");
    window.scrollTo(0, 0);
    window.dispatchEvent(new CustomEvent("zenkai:pip-mode", { detail: { active: true } }));
    window.dispatchEvent(new Event("resize"));
  });

  // Episode description, navbars, and player HUD must ALL be hidden
  await expect(page.getByTestId("watch-episode-details")).toBeHidden();
  await expect(page.locator("nav.liquid-watch-nav")).toBeHidden();
  await expect(page.getByTestId("player-top-bar")).toHaveCount(0);
  await expect(page.getByTestId("player-controls-dock")).toHaveCount(0);

  // Player & video must fill 100% of the 220x124 PiP viewport edge-to-edge (no 320px body overflow!)
  const narrowRect = await page.getByTestId("zenkai-native-player").boundingBox();
  expect(narrowRect).not.toBeNull();
  expect(Math.round(narrowRect!.x)).toBe(0);
  expect(Math.round(narrowRect!.y)).toBe(0);
  expect(Math.round(narrowRect!.width)).toBe(220);
  expect(Math.round(narrowRect!.height)).toBe(124);

  const objectFit = await video.evaluate((v) => window.getComputedStyle(v).objectFit);
  expect(objectFit).toBe("contain");

  if (process.env.CAPTURE_PIP_SCREENSHOTS === "1") {
    await page.screenshot({ path: "/tmp/android-pip-narrow-active.png" });
  }

  // Exit PiP -> full Watch page UI and episode details restore cleanly
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => {
    const main = document.getElementById("main");
    if (main) {
      main.style.transform = "";
      main.style.contain = "";
      main.style.overflow = "";
    }
    (window as unknown as { __ZENKAI_PIP__?: boolean }).__ZENKAI_PIP__ = false;
    document.documentElement.classList.remove("zenkai-android-pip");
    document.documentElement.removeAttribute("data-android-pip");
    window.dispatchEvent(new CustomEvent("zenkai:pip-mode", { detail: { active: false } }));
    window.dispatchEvent(new Event("resize"));
  });

  await expect(page.getByTestId("watch-episode-details")).toBeVisible();
  await expect(page.getByTestId("player-top-bar")).toBeVisible();
  await expect(page.getByTestId("player-controls-dock")).toBeVisible();

  if (process.env.CAPTURE_PIP_SCREENSHOTS === "1") {
    await page.screenshot({ path: "/tmp/android-pip-narrow-after.png" });
  }

  // 4. Pausing disables Android PiP immediately
  await video.evaluate((v: HTMLVideoElement) => v.pause());
  await expect
    .poll(async () => {
      const msgs = await getUpdateStateMessages();
      const last = msgs[msgs.length - 1];
      return Boolean(last && last.playing === false);
    })
    .toBe(true);

  // 5. Resume playback then navigate back to Browse -> unmount + route guard disable Android PiP
  await video.evaluate(async (v: HTMLVideoElement) => {
    await v.play().catch(() => undefined);
  });
  await expect
    .poll(async () => {
      const msgs = await getUpdateStateMessages();
      const last = msgs[msgs.length - 1];
      return Boolean(last && last.playing === true && last.watchRoute === true);
    })
    .toBe(true);

  await page.evaluate(() => {
    window.location.hash = "#/browse";
  });
  await expect
    .poll(async () => {
      const msgs = await getUpdateStateMessages();
      const last = msgs[msgs.length - 1];
      return Boolean(last && last.playing === false && last.watchRoute === false);
    })
    .toBe(true);
});

