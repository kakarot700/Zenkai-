// ─────────────────────────────────────────────────────────────
//  Lightweight global download store — decoupled from DownloadSheet.
//
//  Closing DownloadSheet or navigating away never aborts an active
//  download. This module intentionally has zero heavy imports so
//  App.tsx can subscribe for the floating mini-bar without inflating
//  the initial entry chunk.
// ─────────────────────────────────────────────────────────────

import { create } from "zustand";
import type { CompatAbortController } from "./browserCompat";
import type { EpisodeStage } from "./episodeDownload";
import type { StreamLang } from "@/server/stream";

export interface ReadyFile {
  name: string;
  blob: Blob;
  url: string;
  primary: boolean;
  /** True when already streamed directly to disk (Tier 1 FSA, Tier 3 SW stream, or Android native engine) */
  savedToDisk?: boolean;
  /** Optional native MediaStore content URI when saved via Android native engine */
  nativeUri?: string;
  /** Optional cleanup hook to remove OPFS temp files when discarded or replaced */
  cleanup?: () => Promise<void>;
}

export interface ActiveDownloadJob {
  id: string;
  title: string;
  ep: number;
  lang: StreamLang;
  routePath: string | null;
  stage: EpisodeStage;
  percent: number | null;
  done?: number;
  total?: number;
  bytes?: number;
  speed?: number | null;
  eta?: number | null;
  pauseReason?: string | null;
  /** True when the active job supports user-initiated Pause (e.g. Android native engine) */
  canPause?: boolean;
  /** Native engine job ID when backed by Android ForegroundService */
  nativeJobId?: string;
  startedAt: number;
}

export interface ReadyDownload {
  title: string;
  ep: number;
  lang: StreamLang;
  routePath: string | null;
  files: ReadyFile[];
  bytes: number;
  container: string;
  height: number | null;
}

export interface DownloadErrorState {
  title: string;
  ep: number;
  lang: StreamLang;
  message: string;
  diagnostics: string[];
}

export interface SavingNativeState {
  fileName: string;
  percent: number | null;
}

interface DownloadStoreState {
  active: ActiveDownloadJob | null;
  ready: ReadyDownload | null;
  error: DownloadErrorState | null;
  savingNative: SavingNativeState | null;
  sheetOpen: boolean;
  sheetOpenRequest: number;

  setSheetOpen: (open: boolean) => void;
  requestOpenSheet: () => void;
  beginJob: (
    meta: {
      id: string;
      title: string;
      ep: number;
      lang: StreamLang;
      routePath: string | null;
      canPause?: boolean;
      nativeJobId?: string;
    },
    controller: CompatAbortController
  ) => void;
  updateProgress: (
    jobId: string,
    patch: Partial<
      Pick<
        ActiveDownloadJob,
        | "stage"
        | "percent"
        | "done"
        | "total"
        | "bytes"
        | "speed"
        | "eta"
        | "pauseReason"
        | "canPause"
        | "nativeJobId"
      >
    >
  ) => void;
  setPauseHandler: (jobId: string, handler: (() => void) | null) => void;
  triggerPause: () => void;
  setResumeHandler: (jobId: string, handler: (() => void) | null) => void;
  triggerResume: () => void;
  setCancelHandler: (jobId: string, handler: (() => void) | null) => void;
  setSavingNative: (state: SavingNativeState | null) => void;
  completeJob: (jobId: string, ready: ReadyDownload) => void;
  failJob: (jobId: string, error: DownloadErrorState) => void;
  finishJobIfCurrent: (jobId: string) => void;
  cancelJob: () => void;
  clearReady: () => void;
  clearError: () => void;
  reset: () => void;
}

let activeController: CompatAbortController | null = null;
let activeJobId: string | null = null;
let activePauseHandler: (() => void) | null = null;
let activeResumeHandler: (() => void) | null = null;
let activeCancelHandler: (() => void) | null = null;

function revokeReadyUrls(ready: ReadyDownload | null): void {
  if (!ready) return;
  for (const file of ready.files) {
    try {
      if (file.url) URL.revokeObjectURL(file.url);
    } catch {
      /* ignore */
    }
    if (file.cleanup) {
      void file.cleanup().catch(() => undefined);
    }
  }
}

export const useDownloadStore = create<DownloadStoreState>((set, get) => ({
  active: null,
  ready: null,
  error: null,
  savingNative: null,
  sheetOpen: false,
  sheetOpenRequest: 0,

  setSheetOpen: (open) => set({ sheetOpen: open }),

  requestOpenSheet: () =>
    set((state) => ({ sheetOpenRequest: state.sheetOpenRequest + 1 })),

  beginJob: (meta, controller) => {
    if (activeController) {
      activeController.abort();
    }
    revokeReadyUrls(get().ready);
    activeController = controller;
    activeJobId = meta.id;
    activePauseHandler = null;
    activeResumeHandler = null;
    activeCancelHandler = null;
    set({
      active: {
        id: meta.id,
        title: meta.title,
        ep: meta.ep,
        lang: meta.lang,
        routePath: meta.routePath,
        stage: "resolving",
        percent: null,
        pauseReason: null,
        canPause: meta.canPause ?? false,
        nativeJobId: meta.nativeJobId,
        startedAt: Date.now(),
      },
      ready: null,
      error: null,
      savingNative: null,
    });
  },

  updateProgress: (jobId, patch) => {
    if (activeJobId !== jobId) return;
    set((state) => {
      if (!state.active || state.active.id !== jobId) return state;
      return {
        active: {
          ...state.active,
          ...patch,
        },
      };
    });
  },

  setPauseHandler: (jobId, handler) => {
    if (activeJobId !== jobId) return;
    activePauseHandler = handler;
  },

  triggerPause: () => {
    activePauseHandler?.();
  },

  setResumeHandler: (jobId, handler) => {
    if (activeJobId !== jobId) return;
    activeResumeHandler = handler;
  },

  triggerResume: () => {
    activeResumeHandler?.();
  },

  setCancelHandler: (jobId, handler) => {
    if (activeJobId !== jobId) return;
    activeCancelHandler = handler;
  },

  setSavingNative: (savingNative) => set({ savingNative }),

  completeJob: (jobId, ready) => {
    if (activeJobId !== jobId) {
      revokeReadyUrls(ready);
      return;
    }
    revokeReadyUrls(get().ready);
    activeController = null;
    activeJobId = null;
    activePauseHandler = null;
    activeResumeHandler = null;
    activeCancelHandler = null;
    set({
      active: null,
      ready,
      error: null,
    });
  },

  failJob: (jobId, error) => {
    if (activeJobId !== jobId) return;
    activeController = null;
    activeJobId = null;
    activePauseHandler = null;
    activeResumeHandler = null;
    activeCancelHandler = null;
    set({
      active: null,
      error,
      savingNative: null,
    });
  },

  finishJobIfCurrent: (jobId) => {
    if (activeJobId !== jobId) return;
    activeController = null;
    activeJobId = null;
    activePauseHandler = null;
    activeResumeHandler = null;
    activeCancelHandler = null;
    set({ active: null });
  },

  cancelJob: () => {
    const controller = activeController;
    const cancelHandler = activeCancelHandler;
    activeController = null;
    activeJobId = null;
    activePauseHandler = null;
    activeResumeHandler = null;
    activeCancelHandler = null;
    cancelHandler?.();
    controller?.abort();
    set({ active: null, savingNative: null });
  },

  clearReady: () => {
    revokeReadyUrls(get().ready);
    set({ ready: null, savingNative: null });
  },

  clearError: () => set({ error: null }),

  reset: () => {
    const controller = activeController;
    activeController = null;
    activeJobId = null;
    activePauseHandler = null;
    activeResumeHandler = null;
    activeCancelHandler = null;
    controller?.abort();
    revokeReadyUrls(get().ready);
    set({
      active: null,
      ready: null,
      error: null,
      savingNative: null,
      sheetOpen: false,
      sheetOpenRequest: 0,
    });
  },
}));
