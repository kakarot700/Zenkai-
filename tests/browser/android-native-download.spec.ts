import { expect, test } from "./app";

test("Android native download engine dispatches directly, supports Pause/Resume/Cancel in sheet and mini-bar, and skips Base64 chunking", async ({
  app,
  page,
}) => {
  const goodPlaylist = "https://download.test/episode.m3u8";
  const backupPlaylist = "https://backup.download.test/episode.m3u8";
  const cors = { "access-control-allow-origin": "*" };

  await app("/watch/can-1/3?lang=sub&download=1", {
    response: (url) => {
      if (url.pathname === "/api/source" && url.searchParams.get("mode") === "race") {
        return {
          json: {
            ok: true,
            sourceId: "megaplay",
            label: "MegaPlay",
            playlist: goodPlaylist,
            backups: [
              {
                sourceId: "kuroko",
                label: "Kuroko",
                playlist: backupPlaylist,
                tracks: [],
              },
            ],
          },
        };
      }
      if (url.href === goodPlaylist) {
        return {
          headers: cors,
          contentType: "application/vnd.apple.mpegurl",
          body: "#EXTM3U\n#EXTINF:6,\nseg0.ts\n#EXT-X-ENDLIST\n",
        };
      }
    },
  });

  const sheet = page.getByRole("dialog", { name: "Download Episode 3" });
  await expect(sheet).toBeVisible();

  // Inject Capacitor Android native ZenkaiDownloader plugin bridge
  await page.evaluate(() => {
    const listeners: Array<(evt: Record<string, unknown>) => void> = [];
    const calls = {
      started: [] as Array<Record<string, unknown>>,
      paused: [] as string[],
      resumed: [] as string[],
      cancelled: [] as string[],
      appendChunkCount: 0,
    };

    (window as unknown as Record<string, unknown>).__nativeDownloadCalls = calls;
    (window as unknown as Record<string, unknown>).__emitNativeDownload = (
      evt: Record<string, unknown>
    ) => {
      for (const fn of [...listeners]) fn(evt);
    };

    (window as unknown as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => "android",
      Plugins: {
        ZenkaiDownloader: {
          startNativeDownload: async (req: Record<string, unknown>) => {
            calls.started.push(req);
            return {
              jobId: req.jobId || "native-e2e-1",
              title: req.title,
              ep: req.ep,
              lang: req.lang,
              routePath: req.routePath ?? null,
              filename: req.filename,
              stage: "downloading",
              percent: 42,
              done: 42,
              total: 100,
              bytes: 84_000_000,
              speed: 9_600_000,
              eta: 16,
            };
          },
          pauseDownload: async ({ jobId }: { jobId: string }) => {
            calls.paused.push(jobId);
            return { ok: true };
          },
          resumeDownload: async ({ jobId }: { jobId: string }) => {
            calls.resumed.push(jobId);
            return { ok: true };
          },
          cancelDownload: async ({ jobId }: { jobId: string }) => {
            calls.cancelled.push(jobId);
            return { ok: true };
          },
          getDownloadStatus: async () => ({ found: false }),
          listDownloads: async () => ({ downloads: [] }),
          beginFile: async () => ({ sessionId: "unused", filename: "unused" }),
          appendChunk: async () => {
            calls.appendChunkCount += 1;
            return { writtenBytes: 0 };
          },
          finishFile: async () => ({ saved: true, filename: "unused" }),
          addListener: async (
            _name: string,
            fn: (evt: Record<string, unknown>) => void
          ) => {
            listeners.push(fn);
            return {
              remove: async () => {
                const i = listeners.indexOf(fn);
                if (i >= 0) listeners.splice(i, 1);
              },
            };
          },
        },
      },
    };
  });

  await sheet.getByRole("button", { name: "Download MP4", exact: true }).click();

  // Pause button appears for active native download
  const pauseBtn = sheet.getByRole("button", { name: "Pause download" });
  await expect(pauseBtn).toBeVisible();
  await pauseBtn.click();

  const startedInfo = await page.evaluate(() => {
    const calls = (window as unknown as {
      __nativeDownloadCalls: {
        started: Array<{ jobId: string; backups?: unknown[]; apiBaseUrl?: string }>;
        paused: string[];
        appendChunkCount: number;
      };
    }).__nativeDownloadCalls;
    return {
      startedCount: calls.started.length,
      jobId: calls.started[0]?.jobId ?? "",
      backupCount: calls.started[0]?.backups?.length ?? 0,
      hasApiBase: Boolean(calls.started[0]?.apiBaseUrl),
      pausedCount: calls.paused.length,
      appendChunkCount: calls.appendChunkCount,
    };
  });

  expect(startedInfo.startedCount).toBe(1);
  expect(startedInfo.backupCount).toBe(1);
  expect(startedInfo.hasApiBase).toBe(true);
  expect(startedInfo.pausedCount).toBe(1);
  expect(startedInfo.appendChunkCount).toBe(0);

  // Simulate native paused state event -> Resume button appears
  await page.evaluate((jobId) => {
    (window as unknown as { __emitNativeDownload: (e: Record<string, unknown>) => void }).__emitNativeDownload({
      type: "state",
      jobId,
      title: "Fixture Series",
      ep: 3,
      lang: "sub",
      filename: "Zenkai - Fixture Series - E03 (SUB).mp4",
      stage: "paused",
      pauseReason: "Paused by user",
      percent: 42,
    });
  }, startedInfo.jobId);

  const resumeBtn = sheet.getByRole("button", { name: "Resume download" });
  await expect(resumeBtn).toBeVisible();

  // Close sheet -> floating DownloadMiniBar takes over with Resume & Cancel
  await sheet.getByRole("button", { name: "Close" }).click();
  const miniBar = page.getByTestId("download-mini-bar");
  await expect(miniBar).toBeVisible();
  await miniBar.getByRole("button", { name: "Resume download" }).click();

  // Complete natively -> mini-bar switches to MP4 Ready without any Base64 chunk calls
  await page.evaluate((jobId) => {
    (window as unknown as { __emitNativeDownload: (e: Record<string, unknown>) => void }).__emitNativeDownload({
      type: "complete",
      jobId,
      title: "Fixture Series",
      ep: 3,
      lang: "sub",
      filename: "Zenkai - Fixture Series - E03 (SUB).mp4",
      stage: "completed",
      percent: 100,
      bytes: 240_000_000,
      quality: 1080,
      uri: "content://media/external/downloads/123",
    });
  }, startedInfo.jobId);

  await expect(page.getByTestId("download-mini-bar-ready")).toBeVisible();

  const finalCounts = await page.evaluate(() => {
    const calls = (window as unknown as {
      __nativeDownloadCalls: { resumed: string[]; appendChunkCount: number };
    }).__nativeDownloadCalls;
    return { resumed: calls.resumed.length, appendChunkCount: calls.appendChunkCount };
  });
  expect(finalCounts.resumed).toBe(1);
  expect(finalCounts.appendChunkCount).toBe(0);
});
