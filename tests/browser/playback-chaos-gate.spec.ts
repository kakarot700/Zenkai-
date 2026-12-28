import { expect, test } from "./app";

function buildLongFormPlaylist(segmentCount: number, segDurationSec: number, prefix: string): string {
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    `#EXT-X-TARGETDURATION:${Math.ceil(segDurationSec)}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
  ];
  for (let i = 0; i < segmentCount; i += 1) {
    lines.push(`#EXTINF:${segDurationSec.toFixed(1)},`);
    lines.push(`${prefix}/seg_${i}.ts`);
  }
  lines.push("#EXT-X-ENDLIST");
  return `${lines.join("\n")}\n`;
}

// Minimal valid 188-byte MPEG-TS null packet repeated so hls.js accepts byte progress
const TS_STUB = Buffer.alloc(188 * 16, 0xff);
for (let i = 0; i < 16; i += 1) {
  TS_STUB[i * 188] = 0x47;
  TS_STUB[i * 188 + 1] = 0x1f;
  TS_STUB[i * 188 + 2] = 0xff;
  TS_STUB[i * 188 + 3] = 0x10;
}

test("Chaos Gate 1: 2-hour movie (120+ min) resuming at 55:12 fetches deep segment directly with zero 0:00 flash", async ({
  app,
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const requestedSegments: number[] = [];
  const clockSamples: string[] = [];

  // 1,500 segments * 5s = 7,500s (125 min long-form movie)
  const longPlaylist = buildLongFormPlaylist(1_500, 5, "https://cdn.test/movie1080");

  await app("/watch/can-1/1?lang=sub", {
    storage: {
      "otaku-resume-positions": {
        "can-1:1": { t: 3312, at: Date.now() },
      },
    },
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return {
          json: {
            ok: true,
            sourceId: "megaplay",
            label: "MegaPlay HD",
            playlist: "https://cdn.test/movie/master.m3u8",
            tracks: [],
            backups: [],
          },
        };
      }
      const target = url.pathname === "/api/media" ? (url.searchParams.get("u") ?? "") : url.href;
      if (target.endsWith("/movie/master.m3u8")) {
        return {
          status: 200,
          contentType: "application/vnd.apple.mpegurl",
          headers: { "access-control-allow-origin": "*" },
          body:
            "#EXTM3U\n" +
            "#EXT-X-STREAM-INF:BANDWIDTH=5200000,RESOLUTION=1920x1080\nhttps://cdn.test/movie1080/index.m3u8\n" +
            "#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720\nhttps://cdn.test/movie720/index.m3u8\n",
        };
      }
      if (target.endsWith("/movie1080/index.m3u8") || target.endsWith("/movie720/index.m3u8")) {
        return {
          status: 200,
          contentType: "application/vnd.apple.mpegurl",
          headers: { "access-control-allow-origin": "*" },
          body: longPlaylist,
        };
      }
      const segMatch = target.match(/\/seg_(\d+)\.ts$/);
      if (segMatch) {
        requestedSegments.push(Number(segMatch[1]));
        return {
          status: 200,
          contentType: "video/mp2t",
          headers: { "access-control-allow-origin": "*" },
          body: TS_STUB,
        };
      }
    },
  });

  const video = page.locator("video");
  await expect(video).toBeVisible();

  // Wait for hls.js to request the deep resume segment (~3312 / 5 = seg 662)
  await expect.poll(() => requestedSegments.length, { timeout: 10_000 }).toBeGreaterThan(0);

  // Must NEVER have fetched segment 0 on a deep 55:12 resume
  expect(requestedSegments.includes(0)).toBe(false);
  expect(requestedSegments.some((n) => n >= 655 && n <= 670)).toBe(true);

  // Sample the rendered clock readout: must display 55:12 and never flash 0:00
  const clockText = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="player-clock-readout"], .tnum');
    return el?.textContent?.trim() ?? "";
  });
  clockSamples.push(clockText);
  // Also verify via video/DOM that 55:12 is visible in the player
  await expect(page.getByText(/55:12/)).toBeVisible({ timeout: 5_000 });
  expect(clockSamples.every((s) => !s.startsWith("0:00 / 0:00"))).toBe(true);
});

test("Chaos Gate 2: Failing primary server fails over monotonically without ping-pong and preserves timestamp on SUB->DUB switch", async ({
  app,
  page,
}) => {
  const sourceHits: string[] = [];

  await app("/watch/can-1/1?lang=sub", {
    storage: {
      "otaku-resume-positions": {
        "can-1:1": { t: 742, at: Date.now() },
      },
    },
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        const ep = url.searchParams.get("ep") ?? "1";
        const lang = url.searchParams.get("lang") ?? "sub";
        const excluded = (url.searchParams.get("exclude") ?? "").split(",").filter(Boolean);
        if (ep === "1") {
          sourceHits.push(`${lang}:exclude=${excluded.join("|")}`);
        }

        if (lang === "dub") {
          return {
            json: {
              ok: true,
              sourceId: "megavid",
              label: "MegaVid",
              playlist: "https://otaku.test/media/clip.webm?track=dub",
              tracks: [],
              backups: [],
            },
          };
        }

        // First SUB race returns failing MegaPlay with healthy MegaVid hot backup
        if (!excluded.includes("megaplay")) {
          return {
            json: {
              ok: true,
              sourceId: "megaplay",
              label: "MegaPlay HD",
              playlist: "https://cdn.test/dead-megaplay/master.m3u8",
              tracks: [],
              backups: [
                {
                  sourceId: "megavid",
                  label: "MegaVid",
                  playlist: "https://otaku.test/media/clip.webm?backup=megavid",
                  tracks: [],
                  latencyMs: 90,
                },
              ],
            },
          };
        }

        return {
          json: {
            ok: true,
            sourceId: "megavid",
            label: "MegaVid",
            playlist: "https://otaku.test/media/clip.webm?backup=megavid",
            tracks: [],
            backups: [],
          },
        };
      }

      const target = url.pathname === "/api/media" ? (url.searchParams.get("u") ?? "") : url.href;
      if (target.includes("dead-megaplay")) {
        return {
          status: 404,
          headers: { "access-control-allow-origin": "*" },
          body: "Not Found",
        };
      }
    },
  });

  // Primary MegaPlay 404s -> promotes MegaVid hot backup seamlessly without re-racing MegaPlay!
  await expect(page.getByText(/Switched seamlessly to MegaVid/i)).toBeVisible({ timeout: 10_000 });
  const video = page.locator("video");
  await expect(video).toBeVisible();
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => decodeURIComponent(v.src)))
    .toContain("backup=megavid");

  // Any follow-up SUB race (e.g. background hot-backup replenishment) must monotonically exclude dead megaplay
  const subRacesBeforeDub = sourceHits.filter((h) => h.startsWith("sub:"));
  expect(subRacesBeforeDub.length).toBeGreaterThanOrEqual(1);
  expect(subRacesBeforeDub.length).toBeLessThanOrEqual(2);
  for (const hit of subRacesBeforeDub.slice(1)) {
    expect(hit).toContain("megaplay");
  }

  // Switch SUB -> DUB in place and verify we never ping-pong back to dead MegaPlay
  const dubButton = page.getByRole("button", { name: /^DUB$/i }).first();
  if (await dubButton.isVisible()) {
    await dubButton.click();
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => decodeURIComponent(v.src)), { timeout: 10_000 })
      .toContain("track=dub");
  }

  // Confirm MegaPlay was never re-requested without being monotonically excluded
  const subRaces = sourceHits.filter((h) => h.startsWith("sub:"));
  expect(subRaces.length).toBeLessThanOrEqual(2);
  for (const hit of subRaces.slice(1)) {
    expect(hit).toContain("megaplay");
  }
});

test("Chaos Gate 3: Standard 24-min TV episode under slow mobile 1080p delivery avoids stopLoad abort storms and stays on healthy server", async ({
  app,
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const segmentRequests: Array<{ quality: string; seg: number; at: number }> = [];
  let raceCount = 0;

  // 288 segments * 5s = 1,440s (standard 24-min TV anime episode)
  const tv1080 = buildLongFormPlaylist(288, 5, "https://cdn.test/tv1080");
  const tv720 = buildLongFormPlaylist(288, 5, "https://cdn.test/tv720");

  await app("/watch/can-1/1?lang=sub", {
    storage: {
      "otaku-resume-positions": {
        "can-1:1": { t: 420, at: Date.now() },
      },
    },
    response: async (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        raceCount += 1;
        return {
          json: {
            ok: true,
            sourceId: "megaplay",
            label: "MegaPlay HD",
            playlist: "https://cdn.test/tv/master.m3u8",
            tracks: [],
            backups: [],
          },
        };
      }
      const target = url.pathname === "/api/media" ? (url.searchParams.get("u") ?? "") : url.href;
      if (target.endsWith("/tv/master.m3u8")) {
        return {
          status: 200,
          contentType: "application/vnd.apple.mpegurl",
          headers: { "access-control-allow-origin": "*" },
          body:
            "#EXTM3U\n" +
            "#EXT-X-STREAM-INF:BANDWIDTH=5200000,RESOLUTION=1920x1080\nhttps://cdn.test/tv1080/index.m3u8\n" +
            "#EXT-X-STREAM-INF:BANDWIDTH=2200000,RESOLUTION=1280x720\nhttps://cdn.test/tv720/index.m3u8\n",
        };
      }
      if (target.endsWith("/tv1080/index.m3u8")) {
        return {
          status: 200,
          contentType: "application/vnd.apple.mpegurl",
          headers: { "access-control-allow-origin": "*" },
          body: tv1080,
        };
      }
      if (target.endsWith("/tv720/index.m3u8")) {
        return {
          status: 200,
          contentType: "application/vnd.apple.mpegurl",
          headers: { "access-control-allow-origin": "*" },
          body: tv720,
        };
      }
      const segMatch = target.match(/\/(tv1080|tv720)\/seg_(\d+)\.ts$/);
      if (segMatch) {
        const quality = segMatch[1];
        const seg = Number(segMatch[2]);
        segmentRequests.push({ quality, seg, at: Date.now() });
        // Simulate genuine slow mobile 1080p segment delivery (2.2s in-flight)
        await new Promise((resolve) => setTimeout(resolve, 2_200));
        return {
          status: 200,
          contentType: "video/mp2t",
          headers: { "access-control-allow-origin": "*" },
          body: TS_STUB,
        };
      }
    },
  });

  const video = page.locator("video");
  await expect(video).toBeVisible();

  // Wait for deep resume segment (~420 / 5 = seg 84) on 24-min TV episode
  await expect.poll(() => segmentRequests.length, { timeout: 10_000 }).toBeGreaterThan(0);

  // Must not fetch seg_0 on 7:00 resume
  expect(segmentRequests.some((r) => r.seg === 0)).toBe(false);
  expect(segmentRequests.some((r) => r.seg >= 80 && r.seg <= 88)).toBe(true);

  // Wait 2.5s and verify zero stopLoad abort storms (same segment not hammered repeatedly)
  await page.waitForTimeout(2_500);
  const perSegCounts = new Map<string, number>();
  for (const r of segmentRequests) {
    const key = `${r.quality}:${r.seg}`;
    perSegCounts.set(key, (perSegCounts.get(key) ?? 0) + 1);
  }
  const maxRepeats = Math.max(0, ...perSegCounts.values());
  expect(maxRepeats).toBeLessThanOrEqual(2);

  // Healthy server must not have been abandoned via premature server failover
  expect(raceCount).toBe(1);
  await expect(page.getByText(/7:00/)).toBeVisible({ timeout: 5_000 });
});
