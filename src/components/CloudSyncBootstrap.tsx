import { useEffect } from "react";
import useAuthStore from "@/hooks/useAuthStore";
import useCurrentUser from "@/hooks/useCurrentUser";
import useUserList from "@/lib/userlist";
import useGlassPreferences from "@/lib/glassPreferences";
import usePlayerSettings, { sanitizePlayerSettings } from "@/lib/playerSettings";
import usePerAnimePrefs from "@/lib/perAnimePrefs";
import useNotifications from "@/lib/notifications";
import useBookmarks from "@/lib/bookmarks";
import { getWatchHistory, restoreWatchHistory } from "@/server/stream";
import { getSupabaseClient, isSupabaseConfigured } from "@/lib/supabaseClient";
import {
  createCloudSyncController,
  type CloudSnapshot,
  type CloudSyncDomain,
  type CloudSyncStatus,
  type CloudSyncSupabaseClient,
} from "@/lib/cloudSyncModel";
import { create } from "zustand";

type SyncStatus = CloudSyncStatus;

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

const LOCAL_DOMAIN_COLLECTORS: {
  [K in CloudSyncDomain]: () => CloudSnapshot[K];
} = {
  profile: () => ({
    favoriteIds: useCurrentUser.getState().data.favoriteIds,
  }),
  userlist: () => {
    const list = useUserList.getState();
    return {
      entries: list.entries,
      watched: list.watched,
      events: list.events,
    };
  },
  watchHistory: () => getWatchHistory(),
  glass: () => {
    const glass = useGlassPreferences.getState();
    return {
      tint: glass.tint,
      optics: glass.optics,
      wallpaper: glass.wallpaper,
      customWallpaperActive: false,
      customWallpaperName: null,
      customWallpaperDim: glass.customWallpaperDim,
    };
  },
  player: () => {
    const player = usePlayerSettings.getState();
    const perAnimePrefs = usePerAnimePrefs.getState().prefs;
    return {
      subtitles: player.subtitles,
      playback: player.playback,
      streaming: player.streaming,
      downloads: player.downloads,
      performance: player.performance,
      audio: player.audio,
      perAnimePrefs,
    };
  },
  notifications: () => {
    const notifications = useNotifications.getState();
    return {
      items: notifications.items,
      reminders: notifications.reminders,
      seenKeys: notifications.seenKeys,
      autoNotifyWatching: notifications.autoNotifyWatching,
      headsUpAlerts: notifications.headsUpAlerts,
      browserAlerts: notifications.browserAlerts,
    };
  },
};

function collectLocalDomain<K extends CloudSyncDomain>(domain: K): CloudSnapshot[K] {
  return LOCAL_DOMAIN_COLLECTORS[domain]();
}

function collectLocalSnapshot(): CloudSnapshot {
  return {
    profile: collectLocalDomain("profile"),
    userlist: collectLocalDomain("userlist"),
    watchHistory: collectLocalDomain("watchHistory"),
    glass: collectLocalDomain("glass"),
    player: collectLocalDomain("player"),
    notifications: collectLocalDomain("notifications"),
    bookmarks: useBookmarks.getState().items,
  };
}

function resetLocalSnapshot() {
  useCurrentUser.getState().setFavorites([]);
  useUserList.setState({ entries: {}, watched: {}, events: [] });
  restoreWatchHistory([]);
  useGlassPreferences.setState(useGlassPreferences.getInitialState());
  usePlayerSettings.setState(usePlayerSettings.getInitialState());
  usePerAnimePrefs.getState().resetAll();
  useNotifications.setState(useNotifications.getInitialState());
  useBookmarks.getState().reset();
}

function applyCloudSnapshot(snapshot: CloudSnapshot) {
  useCurrentUser.getState().setFavorites(snapshot.profile?.favoriteIds ?? []);
  restoreWatchHistory(snapshot.watchHistory ?? []);
  useUserList.setState(snapshot.userlist as unknown as Parameters<typeof useUserList.setState>[0]);
  if (snapshot.glass) {
    useGlassPreferences.setState({
      ...snapshot.glass,
      customWallpaperActive: false,
      customWallpaperName: null,
    } as Parameters<typeof useGlassPreferences.setState>[0]);
  }
  if (snapshot.player) {
    const playerPayload = snapshot.player as Record<string, unknown>;
    usePlayerSettings.setState(sanitizePlayerSettings(playerPayload));
    if ("perAnimePrefs" in playerPayload) {
      usePerAnimePrefs.getState().importPrefs(playerPayload.perAnimePrefs);
    }
  }
  if (snapshot.notifications) {
    useNotifications.setState(snapshot.notifications as unknown as Parameters<typeof useNotifications.setState>[0]);
  }
  if (Array.isArray(snapshot.bookmarks)) {
    useBookmarks.getState().replaceAll(snapshot.bookmarks);
  }
}

export default function CloudSyncBootstrap() {
  const userId = useAuthStore((state) => state.user?.id ?? null);

  useEffect(() => {
    if (!isSupabaseConfigured || !userId) {
      useCloudSyncStore.getState().setStatus("idle");
      return;
    }

    let active = true;
    let disposeController: (() => void) | undefined;
    let disposeListeners: (() => void) | undefined;

    void getSupabaseClient()
      .then((client) => {
        if (!active) return;
        if (!client) {
          useCloudSyncStore.getState().setStatus("idle");
          return;
        }

        const controller = createCloudSyncController({
          userId,
          client: client as unknown as CloudSyncSupabaseClient,
          collectDomain: collectLocalDomain,
          collectBookmarks: () => useBookmarks.getState().items,
          collectSnapshot: collectLocalSnapshot,
          resetLocalSnapshot,
          applyCloudSnapshot,
          getDisplayName: (remoteDisplayName) => {
            const authUser = useAuthStore.getState().user;
            const metadataName =
              typeof authUser?.user_metadata?.display_name === "string"
                ? authUser.user_metadata.display_name.trim()
                : "";
            return (
              remoteDisplayName?.trim() ||
              metadataName ||
              authUser?.email?.split("@")[0] ||
              "Zenkai member"
            );
          },
          getPreviousOwnerId: () => localStorage.getItem("zenkai-cloud-owner"),
          setPreviousOwnerId: (ownerId) => localStorage.setItem("zenkai-cloud-owner", ownerId),
          setStatus: (status, error) => useCloudSyncStore.getState().setStatus(status, error),
        });
        disposeController = controller.dispose;

        void controller.bootstrap();

        const unsubscribe = [
          useCurrentUser.subscribe(() => controller.scheduleSave("profile")),
          useUserList.subscribe(() => controller.scheduleSave("userlist")),
          useGlassPreferences.subscribe(() => controller.scheduleSave("glass")),
          usePlayerSettings.subscribe(() => controller.scheduleSave("player")),
          usePerAnimePrefs.subscribe(() => controller.scheduleSave("player")),
          useNotifications.subscribe(() => controller.scheduleSave("notifications")),
          useBookmarks.subscribe(() => controller.scheduleSave("bookmarks")),
        ];
        const onHistoryUpdate = () => controller.scheduleSave("watchHistory");
        window.addEventListener("zenkai:watch-history-updated", onHistoryUpdate);
        disposeListeners = () => {
          unsubscribe.forEach((dispose) => dispose());
          window.removeEventListener("zenkai:watch-history-updated", onHistoryUpdate);
        };
      })
      .catch((cause) => {
        if (active) {
          useCloudSyncStore.getState().setStatus(
            "error",
            cause instanceof Error ? cause.message : "Could not initialize cloud sync."
          );
        }
      });

    return () => {
      active = false;
      disposeController?.();
      disposeListeners?.();
    };
  }, [userId]);

  return null;
}
