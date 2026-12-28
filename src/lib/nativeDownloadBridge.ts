// ─────────────────────────────────────────────────────────────
//  Lightweight Native Android Download Store Bridge
//
//  Keeps `useDownloadStore` synchronized with native Android
//  ForegroundService/OkHttp download events and reconnects to any
//  active or paused downloads on app/WebView reload.
//
//  Intentionally avoids importing `downloadManager` / `episodeDownload`
//  so `AndroidRuntimeBridge` (in `DeferredBootstraps`) stays tiny.
// ─────────────────────────────────────────────────────────────

import { createAbortController } from "@/lib/browserCompat";
import {
  cancelNativeDownload,
  isNativeEpisodeEngineAvailable,
  listNativeDownloads,
  pauseNativeDownload,
  resumeNativeDownload,
  subscribeNativeDownloadEvents,
  type DownloaderWindowLike,
  type NativeDownloadEvent,
  type NativeDownloadSnapshot,
} from "@/lib/androidDownloader";
import { useDownloadStore } from "@/lib/downloadStore";
import type { EpisodeStage } from "@/lib/episodeDownload";
import { formatBytes } from "@/lib/progress";
import useToasts from "@/lib/toast";
import type { StreamLang } from "@/server/stream";

let globalUnsubscribe: (() => void) | null = null;

function mapStage(stage: NativeDownloadSnapshot["stage"]): EpisodeStage {
  if (stage === "resolving" || stage === "preparing" || stage === "downloading" || stage === "paused" || stage === "saving") {
    return stage;
  }
  return "downloading";
}

function normalizeLang(lang: string | undefined): StreamLang {
  return lang === "dub" ? "dub" : "sub";
}

/**
 * Wires Pause, Resume, and Cancel callbacks on `useDownloadStore` to the
 * native Android engine for the given job.
 */
export function wireNativeJobControls(
  storeJobId: string,
  nativeJobId: string,
  win?: DownloaderWindowLike | null
): void {
  const store = useDownloadStore.getState();
  store.setPauseHandler(storeJobId, () => {
    void pauseNativeDownload(nativeJobId, win);
  });
  store.setResumeHandler(storeJobId, () => {
    void resumeNativeDownload(nativeJobId, win);
  });
  store.setCancelHandler(storeJobId, () => {
    void cancelNativeDownload(nativeJobId, win);
  });
}

/**
 * Attaches or updates a native Android download snapshot inside `useDownloadStore`.
 */
export function applyNativeDownloadEvent(
  event: NativeDownloadEvent | NativeDownloadSnapshot,
  win?: DownloaderWindowLike | null
): void {
  const store = useDownloadStore.getState();
  const jobId = event.jobId;
  if (!jobId) return;

  const eventType = "type" in event ? event.type : undefined;
  const lang = normalizeLang(event.lang);

  if (event.stage === "cancelled") {
    if (store.active && (store.active.id === jobId || store.active.nativeJobId === jobId)) {
      store.finishJobIfCurrent(store.active.id);
    }
    return;
  }

  if (eventType === "complete" || event.stage === "completed") {
    const activeId =
      store.active && (store.active.id === jobId || store.active.nativeJobId === jobId)
        ? store.active.id
        : jobId;

    if (!store.active || (store.active.id !== activeId && store.active.nativeJobId !== jobId)) {
      store.beginJob(
        {
          id: activeId,
          title: event.title || "Episode",
          ep: event.ep || 1,
          lang,
          routePath: event.routePath ?? null,
          canPause: true,
          nativeJobId: jobId,
        },
        createAbortController()
      );
    }

    const bytes = event.bytes ?? event.totalBytes ?? 0;
    const height = typeof event.quality === "number" && event.quality > 0 ? event.quality : null;
    store.completeJob(activeId, {
      title: event.title || "Episode",
      ep: event.ep || 1,
      lang,
      routePath: event.routePath ?? null,
      files: [
        {
          name: event.filename || "zenkai-episode.mp4",
          blob: new Blob([], { type: "video/mp4" }),
          url: "",
          primary: true,
          savedToDisk: true,
          nativeUri: event.uri ?? undefined,
        },
      ],
      bytes,
      container: "mp4",
      height,
    });
    if (event.uri) {
      void import("@/lib/offlineVault")
        .then(({ indexCompletedDownload }) =>
          indexCompletedDownload({
            routePath: event.routePath ?? null,
            title: event.title || "Episode",
            ep: event.ep || 1,
            lang,
            fileName: event.filename || "zenkai-episode.mp4",
            bytes,
            container: "mp4",
            height,
            nativeUri: event.uri,
          })
        )
        .catch(() => undefined);
    }
    useToasts.getState().push("Saved to Downloads", "success", {
      detail: `${formatBytes(bytes)} · MP4${height ? ` · ${height}p` : ""}`,
    });
    return;
  }

  if (eventType === "error" || event.stage === "failed") {
    const activeId =
      store.active && (store.active.id === jobId || store.active.nativeJobId === jobId)
        ? store.active.id
        : jobId;
    if (!store.active || (store.active.id !== activeId && store.active.nativeJobId !== jobId)) {
      store.beginJob(
        {
          id: activeId,
          title: event.title || "Episode",
          ep: event.ep || 1,
          lang,
          routePath: event.routePath ?? null,
          canPause: true,
          nativeJobId: jobId,
        },
        createAbortController()
      );
    }
    store.failJob(activeId, {
      title: event.title || "Episode",
      ep: event.ep || 1,
      lang,
      message: event.error || "Android download failed.",
      diagnostics: [],
    });
    return;
  }

  // Active or paused native job — attach if not yet tracked in store
  let targetId = store.active?.id;
  if (!store.active || (store.active.id !== jobId && store.active.nativeJobId !== jobId)) {
    targetId = jobId;
    store.beginJob(
      {
        id: jobId,
        title: event.title || "Episode",
        ep: event.ep || 1,
        lang,
        routePath: event.routePath ?? null,
        canPause: true,
        nativeJobId: jobId,
      },
      createAbortController()
    );
    wireNativeJobControls(jobId, jobId, win);
  }

  if (targetId) {
    store.updateProgress(targetId, {
      stage: mapStage(event.stage),
      percent: typeof event.percent === "number" ? event.percent : null,
      done: event.done,
      total: event.total,
      bytes: event.bytes,
      speed: typeof event.speed === "number" && event.speed > 0 ? event.speed : null,
      eta: typeof event.eta === "number" && event.eta >= 0 ? event.eta : null,
      pauseReason: event.stage === "paused" ? event.pauseReason ?? "Paused" : null,
      canPause: true,
      nativeJobId: jobId,
    });
  }
}

/**
 * Reconnects the WebView `useDownloadStore` to any active or paused native
 * downloads surviving across app/WebView restarts.
 */
export async function reconcileNativeDownloads(
  win?: DownloaderWindowLike | null
): Promise<NativeDownloadSnapshot | null> {
  if (!isNativeEpisodeEngineAvailable(win)) return null;
  const downloads = await listNativeDownloads(win);
  const candidate =
    downloads.find(
      (d) =>
        d.stage === "downloading" ||
        d.stage === "saving" ||
        d.stage === "preparing" ||
        d.stage === "resolving"
    ) ?? downloads.find((d) => d.stage === "paused");

  if (candidate) {
    applyNativeDownloadEvent(candidate, win);
    return candidate;
  }
  return null;
}

/**
 * Subscribes to native Android download events and reconciles any existing
 * active/paused downloads. Returns an unsubscribe cleanup callback.
 */
export async function subscribeNativeDownloadStoreBridge(
  win?: DownloaderWindowLike | null
): Promise<() => void> {
  if (!isNativeEpisodeEngineAvailable(win)) {
    return () => undefined;
  }
  if (globalUnsubscribe) {
    globalUnsubscribe();
    globalUnsubscribe = null;
  }
  const unsub = await subscribeNativeDownloadEvents((evt) => {
    applyNativeDownloadEvent(evt, win);
  }, win);
  globalUnsubscribe = unsub;
  await reconcileNativeDownloads(win);
  return () => {
    if (globalUnsubscribe === unsub) {
      globalUnsubscribe = null;
    }
    unsub();
  };
}
