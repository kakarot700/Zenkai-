// ─────────────────────────────────────────────────────────────
//  Global episode download orchestrator (Phase 2).
//
//  Runs outside React component lifecycles so closing DownloadSheet
//  or navigating away never aborts an active download. Imported only
//  by DownloadSheet (stays inside its lazy chunk).
//
//  Phase 2 capabilities:
//  - 3-tier zero-RAM DiskSink (Tier 1 FSA, Tier 2 OPFS, Tier 3 SW Stream)
//  - Persistent IndexedDB checkpoints (resume without restarting from 0)
//  - Level 1 transport failover (direct CDN <-> /api/media)
//  - Level 2 silent token refresh on HTTP 403/410
//  - Level 3 mid-download provider failover (hot backup / /api/source?mode=race&exclude)
// ─────────────────────────────────────────────────────────────

import { createAbortController } from "@/lib/browserCompat";
import {
  CROSS_ORIGIN_MESSAGE,
  fileStem,
  objectUrl,
  saveBlobAsync,
} from "@/lib/download";
import {
  buildNativeDownloadPayload,
  isNativeDownloaderAvailable,
  isNativeEpisodeEngineAvailable,
  startNativeEpisodeDownload,
  type DownloaderWindowLike,
} from "@/lib/androidDownloader";
import {
  applyNativeDownloadEvent,
  subscribeNativeDownloadStoreBridge,
  wireNativeJobControls,
} from "@/lib/nativeDownloadBridge";
import {
  loadMedia,
  saveEpisode,
  type OfflineMonitor,
  type TimeRange,
} from "@/lib/episodeDownload";
import {
  hostNeedsRelay,
  promoteHotBackup,
  raceDirectStreams,
  type DirectStreamResult,
} from "@/lib/directStream";
import {
  createFsaSink,
  type DiskSink,
  type FileSystemFileHandleLike,
} from "@/lib/diskSink";
import {
  buildCheckpointId,
  deleteCheckpoint,
  loadCheckpoint,
  saveCheckpoint,
  type DownloadCheckpoint,
} from "@/lib/downloadCheckpoint";
import type { DownloadSpeedMode } from "@/lib/playerSettings";
import { computeConcurrencyPlan, readDeviceProfile } from "@/lib/downloadSpeed";
import { formatBytes, rate, remaining } from "@/lib/progress";
import { readNetworkHint } from "@/lib/network";
import { apiUrl, isCrossOriginApi } from "@/lib/apiOrigin";
import { createTransport, describeAttempts, sourceFailureMessage } from "@/lib/transport";
import type { StreamLang } from "@/server/stream";
import useToasts from "@/lib/toast";
import { useDownloadStore, type ReadyFile } from "@/lib/downloadStore";

const MAX_DOWNLOAD_SOURCE_ATTEMPTS = 4;

export interface StartEpisodeDownloadParams {
  title: string;
  ids: { malId: number | null; aniListId: number | null };
  ep: number;
  audio: StreamLang;
  lang: StreamLang;
  activeId?: string | null;
  activeStream?: DirectStreamResult | null;
  resolvedStream?: DirectStreamResult | null;
  embed?: { id: string; url: string } | null;
  mediaUrl: string | null;
  quality: number | null;
  autoHeight: number | null;
  range: TimeRange | null;
  subtitleUrl: string | null;
  speedMode: DownloadSpeedMode;
  routePath?: string | null;
  poster?: string | null;
  /** Optional Tier 1 File System Access handle obtained from user click gesture */
  fsaHandle?: FileSystemFileHandleLike | null;
  /** Optional explicit DiskSink override (tests / benchmarks) */
  diskSink?: DiskSink;
  /** Optional pre-loaded checkpoint to resume from */
  checkpoint?: DownloadCheckpoint | null;
  /** optional overrides for unit tests */
  fetchImpl?: typeof fetch;
  offlineMonitor?: OfflineMonitor;
  saveEpisodeImpl?: typeof saveEpisode;
  win?: DownloaderWindowLike | null;
}

let nextJobSeq = 1;

export async function startEpisodeDownload(params: StartEpisodeDownloadParams): Promise<void> {
  const store = useDownloadStore.getState();
  if (store.active) return;

  const jobId = `dl-${Date.now()}-${nextJobSeq++}`;
  const controller = createAbortController();
  const push = useToasts.getState().push;

  store.beginJob(
    {
      id: jobId,
      title: params.title,
      ep: params.ep,
      lang: params.audio,
      routePath: params.routePath ?? null,
    },
    controller
  );

  const transport = createTransport({
    signal: controller.signal,
    fetchImpl: params.fetchImpl,
    preferProxy: (url) => hostNeedsRelay(url) || /\/stream\/getSources/i.test(url),
  });
  const clock = { at: 0 };
  let lastProgressPaint = 0;
  const plan = computeConcurrencyPlan(
    params.speedMode,
    readNetworkHint(),
    readDeviceProfile()
  );
  const saveFn = params.saveEpisodeImpl ?? saveEpisode;
  const basename = fileStem(params.title, { ep: params.ep, lang: params.audio });
  const suffix = params.range ? " - clip" : "";
  const checkpointId = buildCheckpointId({
    malId: params.ids.malId,
    aniListId: params.ids.aniListId,
    ep: params.ep,
    lang: params.audio,
    quality: params.quality ?? params.autoHeight,
    range: params.range,
  });

  // Phase 3: On Capacitor Android, hand off episode downloads directly to the
  // 100% native OkHttp + ForegroundService + WorkManager engine (zero JS segment
  // fetch, zero Base64 bridge post-pass, no 512 MB cap).
  const useNativeEngine =
    !params.saveEpisodeImpl &&
    !params.diskSink &&
    !params.fetchImpl &&
    isNativeEpisodeEngineAvailable(params.win);
  let handedOffToNative = false;

  if (useNativeEngine) {
    try {
      let stream =
        params.resolvedStream ?? (params.audio === params.lang ? params.activeStream ?? null : null);
      const attemptMediaUrl = params.resolvedStream ? params.mediaUrl : null;
      if (!stream && !attemptMediaUrl) {
        const outcome = await raceDirectStreams({
          ids: params.ids,
          ep: params.ep,
          lang: params.audio,
          preferredId: params.activeId,
          signal: controller.signal,
          timeoutMs: 8_000,
        });
        stream = outcome.winner;
      }
      if (controller.signal?.aborted) return;

      const payload = buildNativeDownloadPayload({
        jobId,
        title: params.title,
        ep: params.ep,
        lang: params.audio,
        routePath: params.routePath ?? null,
        filename: `${basename}${suffix}.mp4`,
        mediaUrl: attemptMediaUrl,
        playlistUrl: stream?.playlist ?? null,
        sourceId: stream?.sourceId ?? params.activeId ?? null,
        quality: params.quality ?? params.autoHeight,
        maxHeight: 1080,
        range: params.range,
        subtitleUrl: params.subtitleUrl,
        speedMode: params.speedMode,
        ids: params.ids,
        backups: stream?.backups ?? [],
        win: params.win,
      });

      await subscribeNativeDownloadStoreBridge(params.win);
      const started = await startNativeEpisodeDownload(payload, params.win);
      if (!started) {
        throw new Error("Android native download engine did not start.");
      }

      handedOffToNative = true;
      useDownloadStore.getState().updateProgress(jobId, {
        canPause: true,
        nativeJobId: started.jobId,
      });
      wireNativeJobControls(jobId, started.jobId, params.win);
      applyNativeDownloadEvent(started, params.win);
      return;
    } catch (problem) {
      if (controller.signal?.aborted) return;
      useDownloadStore.getState().failJob(jobId, {
        title: params.title,
        ep: params.ep,
        lang: params.audio,
        message:
          problem instanceof Error && problem.message
            ? problem.message
            : "Could not start native Android download.",
        diagnostics: [`engine: native-android`],
      });
      return;
    } finally {
      if (!handedOffToNative) {
        useDownloadStore.getState().finishJobIfCurrent(jobId);
      }
    }
  }

  // Overlap checkpoint load, FSA sink creation, and stream resolution so
  // clicking Download dispatches segment 0 with minimal startup latency.
  let externalSink: DiskSink | undefined = params.diskSink;
  const initialStream =
    params.resolvedStream ?? (params.audio === params.lang ? params.activeStream ?? null : null);
  let attemptMediaUrl = params.resolvedStream ? params.mediaUrl : null;

  const [existingCheckpoint, fsaSink, racedOutcome] = await Promise.all([
    params.checkpoint !== undefined ? Promise.resolve(params.checkpoint) : loadCheckpoint(checkpointId),
    !externalSink && params.fsaHandle
      ? createFsaSink(params.fsaHandle, `${basename}${suffix}.mp4`, "video/mp4").catch(() => undefined)
      : Promise.resolve(undefined),
    !initialStream
      ? raceDirectStreams({
          ids: params.ids,
          ep: params.ep,
          lang: params.audio,
          preferredId: params.activeId,
          signal: controller.signal,
          timeoutMs: 8_000,
        })
      : Promise.resolve(null),
  ]);
  if (!externalSink && fsaSink) {
    externalSink = fsaSink;
  }

  try {
    let stream = initialStream ?? racedOutcome?.winner ?? null;
    if (controller.signal?.aborted) return;

    const failedIds = new Set<string>();
    const failedUrls = new Set<string>();
    const usableBackup = (current: DirectStreamResult | null) => {
      let next = current && promoteHotBackup(current, [...failedIds]);
      while (next && failedUrls.has(next.playlist)) {
        failedIds.add(next.sourceId);
        next = promoteHotBackup(next, [...failedIds]);
      }
      return next;
    };

    const fetcher = params.fetchImpl ?? transport.fetch;
    const targetHeight = params.quality ?? params.autoHeight;

    // Level 2: Silent token refresh for the SAME provider on HTTP 403/410
    const handleTokenRefresh = async (): Promise<{ playlistUrl: string; playlist: string } | null> => {
      if (controller.signal?.aborted) return null;
      const outcome = await raceDirectStreams({
        ids: params.ids,
        ep: params.ep,
        lang: params.audio,
        preferredId: stream?.sourceId ?? params.activeId,
        bypassCache: true,
        signal: controller.signal,
        timeoutMs: 6_000,
      }).catch(() => null);
      const refreshed = outcome?.winner;
      if (!refreshed) return null;
      stream = refreshed;
      try {
        const loaded = await loadMedia(refreshed.playlist, {
          maxHeight: 1080,
          height: targetHeight,
          signal: controller.signal,
          fetchImpl: fetcher,
        });
        return { playlistUrl: loaded.url, playlist: loaded.text };
      } catch {
        return null;
      }
    };

    // Level 3: Mid-download provider failover without restarting from segment 0
    const handleMidDownloadFailover = async (): Promise<{
      playlistUrl: string;
      playlist: string;
      providerId?: string;
    } | null> => {
      if (controller.signal?.aborted) return null;
      if (stream) {
        failedIds.add(stream.sourceId);
        failedUrls.add(stream.playlist);
      }
      let next = usableBackup(stream);
      if (!next) {
        const outcome = await raceDirectStreams({
          ids: params.ids,
          ep: params.ep,
          lang: params.audio,
          excludeIds: [...failedIds],
          bypassCache: true,
          signal: controller.signal,
          timeoutMs: 7_000,
        }).catch(() => null);
        const winner = outcome?.winner;
        if (winner && !failedIds.has(winner.sourceId) && !failedUrls.has(winner.playlist)) {
          next = winner;
        }
      }
      if (!next || controller.signal?.aborted) return null;
      stream = next;
      try {
        const loaded = await loadMedia(next.playlist, {
          maxHeight: 1080,
          height: targetHeight,
          signal: controller.signal,
          fetchImpl: fetcher,
        });
        return {
          playlistUrl: loaded.url,
          playlist: loaded.text,
          providerId: next.sourceId,
        };
      } catch {
        return null;
      }
    };

    const runDownload = (opts: { mediaUrl: string | null; directPlaylist: string | null }) =>
      saveFn({
        embedUrl: params.embed?.url ?? "",
        basename,
        fetchImpl: fetcher,
        signal: controller.signal,
        maxHeight: 1080,
        height: targetHeight,
        mediaUrl: opts.mediaUrl,
        directPlaylist: opts.directPlaylist,
        concurrency: plan.start,
        minConcurrency: plan.min,
        maxConcurrency: plan.max,
        concurrencyStep: plan.step,
        rampWindowMs: plan.windowMs,
        rampSamples: plan.samples,
        adaptive: true,
        onlyMp4: true,
        hedgeStragglers: plan.hedge,
        range: params.range,
        subtitleUrl: params.subtitleUrl,
        offlineMonitor: params.offlineMonitor,
        connectivityProbe: async (probeSignal) => {
          const probeFetch = params.fetchImpl ?? fetch;
          const response = await probeFetch(apiUrl("/api/health"), {
            method: "HEAD",
            cache: "no-store",
            signal: probeSignal,
            credentials: isCrossOriginApi() ? "omit" : "same-origin",
            referrerPolicy: "no-referrer",
          });
          return response.ok || (response.status >= 200 && response.status < 400);
        },
        diskSink: externalSink,
        checkpointId,
        checkpoint: existingCheckpoint,
        onCheckpoint: (cp) => {
          void saveCheckpoint({
            id: checkpointId,
            title: params.title,
            ep: params.ep,
            lang: params.audio,
            ids: params.ids,
            quality: targetHeight,
            mediaUrl: opts.mediaUrl,
            playlistUrl: stream?.playlist ?? opts.directPlaylist,
            providerId: stream?.sourceId ?? null,
            mode: cp.mode,
            totalUnits: cp.totalUnits,
            completedBitmap: cp.completedBitmap,
            contiguousWritten: cp.contiguousWritten,
            bytesWritten: cp.bytesWritten,
            elapsedSeconds: cp.elapsedSeconds,
            totalBytes: cp.totalBytes,
            chunkSize: cp.chunkSize,
            opfsKey: cp.opfsKey,
            updatedAt: Date.now(),
          });
        },
        onTokenRefresh: handleTokenRefresh,
        onProviderFailover: handleMidDownloadFailover,
        onResumeReady: (resume) => {
          useDownloadStore.getState().setResumeHandler(jobId, resume);
        },
        onPauseChange: (paused, reason) => {
          useDownloadStore.getState().updateProgress(jobId, {
            stage: paused ? "paused" : "downloading",
            pauseReason: paused ? (reason ?? "Waiting for connection…") : null,
          });
        },
        onProgress: (percent, stage, info) => {
          const now = Date.now();
          if (
            stage === "downloading" &&
            percent !== 100 &&
            now - lastProgressPaint < 150
          ) {
            return;
          }
          lastProgressPaint = now;
          let speed: number | null = null;
          let eta: number | null = null;
          if (stage === "downloading" && info) {
            if (!clock.at) clock.at = now;
            const elapsed = (now - clock.at) / 1000;
            speed = rate(info.bytes, elapsed);
            eta = speed === null ? null : remaining(percent, elapsed);
          }
          useDownloadStore.getState().updateProgress(jobId, {
            stage,
            percent,
            done: info?.done,
            total: info?.total,
            bytes: info?.bytes,
            speed,
            eta,
            pauseReason: stage === "paused" ? "Waiting for connection…" : null,
          });
        },
      });

    let result;
    for (let attempt = 1; ; attempt += 1) {
      try {
        result = await runDownload({
          mediaUrl: attemptMediaUrl,
          directPlaylist: attemptMediaUrl ? null : stream?.playlist ?? null,
        });
        break;
      } catch (problem) {
        if (controller.signal?.aborted || attempt >= MAX_DOWNLOAD_SOURCE_ATTEMPTS) throw problem;
        if (attemptMediaUrl) failedUrls.add(attemptMediaUrl);
        if (stream) {
          failedIds.add(stream.sourceId);
          failedUrls.add(stream.playlist);
        } else if (params.embed) {
          failedIds.add(params.embed.id);
        }

        let next = usableBackup(stream);
        for (
          let scan = 0;
          !next && !controller.signal?.aborted && scan < MAX_DOWNLOAD_SOURCE_ATTEMPTS;
          scan += 1
        ) {
          const outcome = await raceDirectStreams({
            ids: params.ids,
            ep: params.ep,
            lang: params.audio,
            excludeIds: [...failedIds],
            bypassCache: true,
            signal: controller.signal,
            timeoutMs: 7_000,
          }).catch(() => null);
          const winner = outcome?.winner;
          if (!winner || failedIds.has(winner.sourceId)) break;
          if (!failedUrls.has(winner.playlist)) {
            next = winner;
          } else {
            failedIds.add(winner.sourceId);
            next = usableBackup(winner);
          }
        }

        if (!next || controller.signal?.aborted) throw problem;
        stream = next;
        attemptMediaUrl = null;
        clock.at = 0;
        lastProgressPaint = 0;
        useDownloadStore.getState().updateProgress(jobId, {
          stage: "resolving",
          percent: null,
          pauseReason: null,
        });
        if (attempt === 1) {
          push("Trying another download source", "info", {
            detail:
              "The first source could not provide this episode. Playback will stay on your current server.",
          });
        }
      }
    }
    if (controller.signal?.aborted) return;

    // Clean up persisted checkpoint once the episode finishes cleanly
    await deleteCheckpoint(checkpointId);

    const builtFiles: ReadyFile[] = result.files.map((file, index) => ({
      ...file,
      url: file.savedToDisk ? "" : objectUrl(file.blob),
      primary: index === 0,
    }));

    useDownloadStore.getState().completeJob(jobId, {
      title: params.title,
      ep: params.ep,
      lang: params.audio,
      routePath: params.routePath ?? null,
      files: builtFiles,
      bytes: result.bytes || result.files[0].blob.size,
      container: result.container,
      height: result.height,
    });

    // Persist completed episode/clip into the Offline Vault immediately (without
    // blocking on AniSkip network requests) so opening /downloads right after
    // completion lists the item for 1-tap offline playback.
    let vaultQuotaExceeded = false;
    try {
      const primaryFile = builtFiles[0];
      const subtitleFiles = builtFiles.slice(1);
      const subtitles: Array<{ label: string; lang: string; vtt: string }> = [];
      for (const sf of subtitleFiles) {
        if (sf.blob && sf.blob.size > 0 && /\.vtt$/i.test(sf.name)) {
          const vttText = await sf.blob.text().catch(() => "");
          if (vttText.trim()) {
            subtitles.push({ label: sf.name.replace(/\.vtt$/i, ""), lang: params.audio, vtt: vttText });
          }
        }
      }
      const { indexCompletedDownload, updateOfflineEpisodeSkipMarkers } = await import(
        "@/lib/offlineVault"
      );
      const indexed = await indexCompletedDownload({
        routePath: params.routePath ?? null,
        title: params.title,
        poster: params.poster ?? null,
        ep: params.ep,
        lang: params.audio,
        malId: params.ids.malId,
        aniListId: params.ids.aniListId,
        fileName: primaryFile?.name ?? `${basename}${suffix}.mp4`,
        bytes: result.bytes || primaryFile?.blob.size || 0,
        container: result.container,
        height: result.height,
        blob: primaryFile?.blob ?? null,
        nativeUri: primaryFile?.nativeUri ?? null,
        subtitles,
        skipMarkers: [],
      });
      vaultQuotaExceeded = Boolean(indexed.quotaExceeded);

      // Enrich AniSkip markers in the background so slow/offline AniSkip never
      // delays Offline Vault availability.
      if (params.ids.malId && params.ids.malId > 0) {
        const malId = params.ids.malId;
        void import("@/lib/aniskip")
          .then(({ fetchAniSkipMarkers }) =>
            fetchAniSkipMarkers({
              malId,
              ep: params.ep,
            })
          )
          .then((markers) => {
            if (markers.length > 0) {
              updateOfflineEpisodeSkipMarkers(indexed.id, markers);
            }
          })
          .catch(() => undefined);
      }
    } catch {
      // Offline vault indexing must never fail a completed download
    }

    if (vaultQuotaExceeded) {
      push("Browser storage full for Offline Vault", "info", {
        detail:
          "The MP4 is ready to save to your device, but exceeded browser quota for permanent offline caching.",
      });
    }

    if (result.savedToDisk) {
      push("Saved to disk", "success", {
        detail: `${formatBytes(result.bytes)} · MP4${result.height ? ` · ${result.height}p` : ""}`,
      });
    } else if (isNativeDownloaderAvailable()) {
      try {
        for (const file of builtFiles) {
          useDownloadStore.getState().setSavingNative({ fileName: file.name, percent: 0 });
          await saveBlobAsync(file.blob, file.name, (pct) => {
            useDownloadStore.getState().setSavingNative({ fileName: file.name, percent: pct });
          });
        }
        push("Saved to Downloads", "success", {
          detail: `${formatBytes(result.bytes)} · MP4${result.height ? ` · ${result.height}p` : ""}`,
        });
      } catch (saveErr) {
        push("MP4 ready — tap Save MP4 below", "info", {
          detail:
            saveErr instanceof Error ? saveErr.message : "Tap Save MP4 to store in Downloads.",
        });
      } finally {
        useDownloadStore.getState().setSavingNative(null);
      }
    } else {
      try {
        const primary = builtFiles[0];
        if (primary && primary.url && typeof document !== "undefined") {
          const anchor = document.createElement("a");
          anchor.href = primary.url;
          anchor.download = primary.name;
          anchor.style.display = "none";
          document.body.appendChild(anchor);
          anchor.click();
          anchor.remove();
        }
      } catch {
        /* user can tap Save MP4 button inside DownloadSheet */
      }

      push("MP4 ready", "success", {
        detail: `${formatBytes(result.bytes)} · MP4${result.height ? ` · ${result.height}p` : ""}`,
      });
    }
  } catch (problem) {
    // Indestructible checkpoints: NEVER abort/discard partial disk/OPFS/IDB data
    // on transient network or server failures — only abort on explicit user cancellation.
    if (externalSink && controller.signal?.aborted) {
      await externalSink.abort().catch(() => undefined);
    }
    if (controller.signal?.aborted) return;
    useDownloadStore.getState().failJob(jobId, {
      title: params.title,
      ep: params.ep,
      lang: params.audio,
      message:
        sourceFailureMessage(transport.log) ??
        (problem instanceof Error && problem.message ? problem.message : CROSS_ORIGIN_MESSAGE),
      diagnostics: [
        `origin: ${typeof location === "undefined" ? "unknown" : location.origin}`,
        ...describeAttempts(transport.log),
      ],
    });
  } finally {
    useDownloadStore.getState().finishJobIfCurrent(jobId);
  }
}
