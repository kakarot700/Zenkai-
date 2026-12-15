import { create } from "zustand";

type SyncStatus = "idle" | "syncing" | "synced" | "error";

interface CloudSyncState {
  status: SyncStatus;
  lastSyncedAt: number | null;
  error: string | null;
  setStatus: (status: SyncStatus, error?: string | null) => void;
}

export const useCloudSyncStore = create<CloudSyncState>((set) => ({
  status: "idle",
  lastSyncedAt: null,
  error: null,
  setStatus: (status, error = null) =>
    set((current) => ({
      status,
      error,
      lastSyncedAt: status === "synced" ? Date.now() : current.lastSyncedAt,
    })),
}));