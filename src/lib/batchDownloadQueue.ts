// ─────────────────────────────────────────────────────────────
//  Batch / Season Download Queue
//
//  Queues "Next 5 Unwatched" or full "Download Season" unwatched
//  episodes sequentially into `startEpisodeDownload` with clean
//  progress tracking and cancellation.
// ─────────────────────────────────────────────────────────────

import { create } from "zustand";
import type { DownloadSpeedMode } from "@/lib/playerSettings";
import type { StreamLang } from "@/server/stream";

export type BatchQueueItemStatus = "queued" | "downloading" | "completed" | "failed" | "cancelled";

export interface BatchQueueItem {
  id: string;
  showId: string;
  title: string;
  poster: string | null;
  ep: number;
  lang: StreamLang;
  ids: { malId: number | null; aniListId: number | null };
  routePath: string;
  status: BatchQueueItemStatus;
  error?: string;
}

/** Select the next N unwatched episodes in ascending order. */
export function selectNextUnwatchedEpisodes(
  episodes: readonly number[],
  watchedSet: ReadonlySet<number>,
  limit = 5
): number[] {
  const sorted = [...episodes]
    .filter((n) => Number.isFinite(n) && n > 0)
    .sort((a, b) => a - b);
  const out: number[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const ep = sorted[i];
    if (!watchedSet.has(ep)) {
      out.push(ep);
      if (out.length >= limit) break;
    }
  }
  return out;
}

/** Select all unwatched episodes in the season (capped at 50 for safety). */
export function selectSeasonUnwatchedEpisodes(
  episodes: readonly number[],
  watchedSet: ReadonlySet<number>,
  maxCount = 50
): number[] {
  return selectNextUnwatchedEpisodes(episodes, watchedSet, maxCount);
}

interface BatchDownloadQueueState {
  items: BatchQueueItem[];
  running: boolean;
  enqueueItems: (items: BatchQueueItem[]) => number;
  updateItemStatus: (id: string, status: BatchQueueItemStatus, error?: string) => void;
  setRunning: (running: boolean) => void;
  removeItem: (id: string) => void;
  clearCompleted: () => void;
  clearAll: () => void;
}

let activeBatchRunId = 0;

export const useBatchDownloadQueue = create<BatchDownloadQueueState>((set) => ({
  items: [],
  running: false,

  enqueueItems: (incoming) => {
    let added = 0;
    set((state) => {
      const existingIds = new Set(
        state.items
          .filter((item) => item.status === "queued" || item.status === "downloading")
          .map((item) => item.id)
      );
      const next = [...state.items];
      for (let i = 0; i < incoming.length; i += 1) {
        const item = incoming[i];
        if (!existingIds.has(item.id)) {
          existingIds.add(item.id);
          next.push(item);
          added += 1;
        }
      }
      return { items: next };
    });
    return added;
  },

  updateItemStatus: (id, status, error) =>
    set((state) => ({
      items: state.items.map((item) =>
        item.id === id ? { ...item, status, error } : item
      ),
    })),

  setRunning: (running) => set({ running }),

  removeItem: (id) =>
    set((state) => ({
      items: state.items.filter((item) => item.id !== id),
    })),

  clearCompleted: () =>
    set((state) => ({
      items: state.items.filter(
        (item) => item.status === "queued" || item.status === "downloading"
      ),
    })),

  clearAll: () => {
    activeBatchRunId += 1;
    set({ items: [], running: false });
  },
}));

export interface EnqueueBatchParams {
  showId: string;
  title: string;
  poster?: string | null;
  episodes: readonly number[];
  lang: StreamLang;
  ids: { malId: number | null; aniListId: number | null };
  speedMode?: DownloadSpeedMode;
}

async function processBatchQueue(speedMode: DownloadSpeedMode = "balanced"): Promise<void> {
  const store = useBatchDownloadQueue.getState();
  if (store.running) return;
  const runId = ++activeBatchRunId;
  store.setRunning(true);

  try {
    const [{ startEpisodeDownload }, { useDownloadStore }] = await Promise.all([
      import("@/lib/downloadManager"),
      import("@/lib/downloadStore"),
    ]);

    while (runId === activeBatchRunId) {
      const current = useBatchDownloadQueue
        .getState()
        .items.find((item) => item.status === "queued");
      if (!current) break;

      useBatchDownloadQueue.getState().updateItemStatus(current.id, "downloading");
      try {
        await startEpisodeDownload({
          title: current.title,
          ids: current.ids,
          ep: current.ep,
          audio: current.lang,
          lang: current.lang,
          mediaUrl: null,
          quality: null,
          autoHeight: 1080,
          range: null,
          subtitleUrl: null,
          speedMode,
          routePath: current.routePath,
        });

        if (runId !== activeBatchRunId) break;

        const dlState = useDownloadStore.getState();
        const activeStage = dlState.active?.stage ?? null;
        if (dlState.error) {
          useBatchDownloadQueue
            .getState()
            .updateItemStatus(current.id, "failed", dlState.error.message);
        } else if (
          activeStage === "downloading" ||
          activeStage === "preparing" ||
          activeStage === "resolving" ||
          activeStage === "paused" ||
          activeStage === "saving"
        ) {
          // Handed off to background native downloader; keep in downloading state until native completes.
          useBatchDownloadQueue.getState().updateItemStatus(current.id, "downloading");
        } else if (dlState.savingNative) {
          useBatchDownloadQueue.getState().updateItemStatus(current.id, "downloading");
        } else if (!dlState.ready) {
          useBatchDownloadQueue.getState().updateItemStatus(current.id, "cancelled");
        } else {
          useBatchDownloadQueue.getState().updateItemStatus(current.id, "completed");
        }
      } catch (err) {
        if (runId !== activeBatchRunId) break;
        const isAbort = err instanceof DOMException && err.name === "AbortError";
        useBatchDownloadQueue
          .getState()
          .updateItemStatus(
            current.id,
            isAbort ? "cancelled" : "failed",
            isAbort ? undefined : err instanceof Error ? err.message : "Download failed"
          );
      }
    }
  } finally {
    if (runId === activeBatchRunId) {
      useBatchDownloadQueue.getState().setRunning(false);
    }
  }
}

export function enqueueBatchDownload(params: EnqueueBatchParams): number {
  const items: BatchQueueItem[] = params.episodes.map((ep) => ({
    id: `${params.showId}:${ep}:${params.lang}`,
    showId: params.showId,
    title: params.title,
    poster: params.poster ?? null,
    ep,
    lang: params.lang,
    ids: params.ids,
    routePath: `/watch/${params.showId}/${ep}?lang=${params.lang}`,
    status: "queued",
  }));
  const added = useBatchDownloadQueue.getState().enqueueItems(items);
  if (added > 0) {
    void processBatchQueue(params.speedMode ?? "balanced");
  }
  return added;
}
