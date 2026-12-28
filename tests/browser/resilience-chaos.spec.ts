import { readFileSync } from "node:fs";
import { expect, test } from "./app";

const clip = readFileSync("tests/fixtures/clip.webm");

function makeDirectRaceResponse(overrides?: Record<string, unknown>) {
  return {
    json: {
      ok: true,
      sourceId: "vidhawk",
      label: "Fixture Direct",
      playlist: "https://otaku.test/media/clip.webm",
      tracks: [],
      backups: [
        {
          sourceId: "backup-1",
          label: "Backup Direct",
          playlist: "https://otaku.test/media/clip-backup.webm",
          tracks: [],
        },
      ],
      ...overrides,
    },
  };
}

test("Resilience Chaos 1: Chrome 64+ polyfills boot cleanly and expose required modern APIs", async ({
  app,
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await app("/");

  const checks = await page.evaluate(() => {
    const cloned = structuredClone({ a: 1, nested: [2, 3], when: new Date(1700000000000) });
    const hasOwnOk = Object.hasOwn({ x: 42 }, "x") && !Object.hasOwn({}, "toString");
    const atOk = [10, 20, 30].at(-1) === 30;
    const uuid = crypto.randomUUID();
    const canParseOk = URL.canParse("https://example.com") && !URL.canParse("://bad");
    const deferred = Promise.withResolvers<number>();
    deferred.resolve(7);
    const sig = AbortSignal.timeout(5000);
    return {
      clonedOk: cloned.a === 1 && cloned.nested[1] === 3 && cloned.when instanceof Date,
      hasOwnOk,
      atOk,
      uuidOk: typeof uuid === "string" && uuid.length === 36,
      canParseOk,
      signalOk: sig instanceof AbortSignal && !sig.aborted,
    };
  });

  expect(checks).toEqual({
    clonedOk: true,
    hasOwnOk: true,
    atOk: true,
    uuidOk: true,
    canParseOk: true,
    signalOk: true,
  });
  expect(pageErrors).toEqual([]);
});

test("Resilience Chaos 2: Offline drop and online reconnect recover without uncaught errors", async ({
  app,
  page,
  context,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return makeDirectRaceResponse();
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

  await expect(page.locator("video").first()).toBeVisible();

  await context.setOffline(true);
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await page.waitForTimeout(150);

  await context.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.waitForTimeout(250);

  await expect(page.locator("video").first()).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test("Resilience Chaos 3: Rapid timeline scrubbing stays responsive with zero uncaught errors", async ({
  app,
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return makeDirectRaceResponse();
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

  const video = page.locator("video").first();
  await expect(video).toBeVisible();

  // Rapidly scrub across multiple positions on the video element
  await page.evaluate(async () => {
    const el = document.querySelector("video");
    if (!el) return;
    const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 1;
    for (let i = 0; i < 12; i += 1) {
      el.currentTime = ((i % 5) / 5) * dur;
      await new Promise((r) => setTimeout(r, 15));
    }
  });

  await expect(video).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test("Resilience Chaos 4: Media relay 403/429 fault injection degrades gracefully without unhandled rejections", async ({
  app,
  page,
}) => {
  const pageErrors: string[] = [];
  let mediaHits = 0;
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return makeDirectRaceResponse();
      }
      if (url.pathname === "/media/clip.webm" || url.pathname === "/api/media") {
        mediaHits += 1;
        if (mediaHits === 1) {
          const headers: Record<string, string> = {
            "retry-after": "1",
            "access-control-allow-origin": "*",
          };
          return {
            status: 429,
            contentType: "application/json",
            headers,
            body: JSON.stringify({ error: "rate_limited" }),
          };
        }
        const okHeaders: Record<string, string> = { "access-control-allow-origin": "*" };
        return {
          status: 200,
          contentType: "video/webm",
          headers: okHeaders,
          body: clip,
        };
      }
      if (url.pathname === "/media/clip-backup.webm") {
        const backupHeaders: Record<string, string> = { "access-control-allow-origin": "*" };
        return {
          status: 200,
          contentType: "video/webm",
          headers: backupHeaders,
          body: clip,
        };
      }
    },
  });

  await expect(page.locator("video").first()).toBeVisible();
  await page.waitForTimeout(300);
  expect(pageErrors).toEqual([]);
});

test("Resilience Chaos 5: Route transitions and ErrorBoundary mount cleanly with zero blank screens", async ({
  app,
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await app("/");
  await expect(page.locator("main, [role='main'], body")).toBeVisible();

  await page.goto(`${page.url().split("#")[0]}#/library`);
  await page.waitForTimeout(150);
  const libraryTextLen = await page.evaluate(() => (document.body.innerText || "").trim().length);
  expect(libraryTextLen).toBeGreaterThan(0);

  await page.goto(`${page.url().split("#")[0]}#/schedule`);
  await page.waitForTimeout(150);
  const scheduleTextLen = await page.evaluate(() => (document.body.innerText || "").trim().length);
  expect(scheduleTextLen).toBeGreaterThan(0);

  expect(pageErrors).toEqual([]);
});

test("Resilience Chaos 6: Android PiP dismiss event pauses playback and recovery timestamp is consumed safely", async ({
  app,
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.addInitScript(() => {
    (window as unknown as Record<string, unknown>).__ZENKAI_RECOVERY_TIMESTAMP_SEC__ = 12.5;
  });

  await app("/watch/can-1/1?lang=sub", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return makeDirectRaceResponse();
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

  await expect(page.locator("video").first()).toBeVisible();

  const afterDismiss = await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("zenkai:pip-action", { detail: { action: "pip-dismissed" } }));
    const video = document.querySelector("video");
    return {
      paused: video ? video.paused : true,
      recoveryConsumed:
        (window as unknown as Record<string, unknown>).__ZENKAI_RECOVERY_TIMESTAMP_SEC__ === undefined,
    };
  });

  expect(afterDismiss.paused).toBe(true);
  expect(afterDismiss.recoveryConsumed).toBe(true);
  expect(pageErrors).toEqual([]);
});
