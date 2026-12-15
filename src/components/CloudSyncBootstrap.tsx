import { useEffect } from "react";
import useAuthStore from "@/hooks/useAuthStore";
import useCurrentUser from "@/hooks/useCurrentUser";
import useUserList from "@/lib/userlist";
import useGlassPreferences from "@/lib/glassPreferences";
import usePlayerSettings from "@/lib/playerSettings";
import useNotifications from "@/lib/notifications";
import { getWatchHistory, restoreWatchHistory } from "@/server/stream";
import { supabase } from "@/lib/supabaseClient";
import { mergeCloudSnapshot, shouldImportLocalSnapshot, type CloudSnapshot } from "@/lib/cloudSyncModel";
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

function collectLocalSnapshot(): CloudSnapshot {
  const list = useUserList.getState();
  const glass = useGlassPreferences.getState();
  const player = usePlayerSettings.getState();
  const notifications = useNotifications.getState();

  return {
    profile: { favoriteIds: useCurrentUser.getState().data.favoriteIds },
    userlist: {
      entries: list.entries,
      watched: list.watched,
      events: list.events,
    },
    watchHistory: getWatchHistory(),
    glass: {
      tint: glass.tint,
      optics: glass.optics,
      wallpaper: glass.wallpaper,
      customWallpaperActive: false,
      customWallpaperName: null,
      customWallpaperDim: glass.customWallpaperDim,
    },
    player: {
      subtitles: player.subtitles,
      playback: player.playback,
      streaming: player.streaming,
      downloads: player.downloads,
      performance: player.performance,
    },
    notifications: {
      items: notifications.items,
      reminders: notifications.reminders,
      seenKeys: notifications.seenKeys,
      autoNotifyWatching: notifications.autoNotifyWatching,
      headsUpAlerts: notifications.headsUpAlerts,
      browserAlerts: notifications.browserAlerts,
    },
  };
}

function resetLocalSnapshot() {
  useCurrentUser.getState().setFavorites([]);
  useUserList.setState({ entries: {}, watched: {}, events: [] });
  restoreWatchHistory([]);
  useGlassPreferences.setState(useGlassPreferences.getInitialState());
  usePlayerSettings.setState(usePlayerSettings.getInitialState());
  useNotifications.setState(useNotifications.getInitialState());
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
    usePlayerSettings.setState(snapshot.player as unknown as Parameters<typeof usePlayerSettings.setState>[0]);
  }
  if (snapshot.notifications) {
    useNotifications.setState(snapshot.notifications as unknown as Parameters<typeof useNotifications.setState>[0]);
  }
}

export default function CloudSyncBootstrap() {
  const userId = useAuthStore((state) => state.user?.id ?? null);

  useEffect(() => {
    const client = supabase;
    if (!client || !userId) {
      useCloudSyncStore.getState().setStatus("idle");
      return;
    }

    let active = true;
    let applyingCloudState = true;
    let saveTimer: number | undefined;
    let saving = false;
    let dirty = false;

    const save = async () => {
      if (!active || applyingCloudState) return;
      if (saving) {
        dirty = true;
        return;
      }
      saving = true;
      useCloudSyncStore.getState().setStatus("syncing");
      try {
        const snapshot = collectLocalSnapshot();
        const { error } = await client
          .from("zenkai_user_state")
          .upsert({
            user_id: userId,
            data: snapshot,
            updated_at: new Date().toISOString(),
          });
        if (error) throw error;
        try {
          localStorage.setItem("zenkai-cloud-owner", userId);
        } catch {
          // Local ownership marker is best-effort; RLS remains the security boundary.
        }
        if (active) useCloudSyncStore.getState().setStatus("synced");
      } catch (cause) {
        if (active) {
          useCloudSyncStore.getState().setStatus(
            "error",
            cause instanceof Error ? cause.message : "Cloud sync failed."
          );
        }
      } finally {
        saving = false;
        if (dirty && active) {
          dirty = false;
          void save();
        }
      }
    };

    const scheduleSave = () => {
      if (!active || applyingCloudState) return;
      if (saveTimer !== undefined) window.clearTimeout(saveTimer);
      saveTimer = window.setTimeout(() => {
        saveTimer = undefined;
        void save();
      }, 900);
    };

    const bootstrap = async () => {
      useCloudSyncStore.getState().setStatus("syncing");
      try {
        const [{ data: remoteRow, error: stateError }, { data: profile, error: profileError }] =
          await Promise.all([
            client.from("zenkai_user_state").select("data").eq("user_id", userId).maybeSingle(),
            client.from("zenkai_profiles").select("display_name").eq("id", userId).maybeSingle(),
          ]);
        if (stateError) throw stateError;
        if (profileError) throw profileError;
        if (!active) return;

        const remote = remoteRow?.data ? (remoteRow.data as CloudSnapshot) : null;
        let previousOwnerId: string | null = null;
        try {
          previousOwnerId = localStorage.getItem("zenkai-cloud-owner");
        } catch {
          // Storage may be unavailable in private or restricted browsing modes.
        }
        const importLocal = shouldImportLocalSnapshot(previousOwnerId, userId, Boolean(remote));
        if (!remote && !importLocal) resetLocalSnapshot();

        const local = collectLocalSnapshot();
        const merged = mergeCloudSnapshot(local, remote);

        if (remote) applyCloudSnapshot(merged);

        const authUser = useAuthStore.getState().user;
        const metadataName =
          typeof authUser?.user_metadata?.display_name === "string"
            ? authUser.user_metadata.display_name.trim()
            : "";
        const displayName =
          profile?.display_name?.trim() ||
          metadataName ||
          authUser?.email?.split("@")[0] ||
          "Zenkai member";

        const { error: saveProfileError } = await client.from("zenkai_profiles").upsert({
          id: userId,
          display_name: displayName,
          updated_at: new Date().toISOString(),
        });
        if (saveProfileError) throw saveProfileError;
        if (!active) return;

        applyingCloudState = false;
        // First login imports local data. Existing accounts restore cloud data
        // first, then the merged snapshot is stored as the new account baseline.
        await save();
      } catch (cause) {
        applyingCloudState = false;
        if (active) {
          useCloudSyncStore.getState().setStatus(
            "error",
            cause instanceof Error ? cause.message : "Could not load your cloud library."
          );
        }
      }
    };

    void bootstrap();

    const unsubscribe = [
      useCurrentUser.subscribe(scheduleSave),
      useUserList.subscribe(scheduleSave),
      useGlassPreferences.subscribe(scheduleSave),
      usePlayerSettings.subscribe(scheduleSave),
      useNotifications.subscribe(scheduleSave),
    ];
    const onHistoryUpdate = () => scheduleSave();
    window.addEventListener("zenkai:watch-history-updated", onHistoryUpdate);

    return () => {
      active = false;
      if (saveTimer !== undefined) window.clearTimeout(saveTimer);
      unsubscribe.forEach((dispose) => dispose());
      window.removeEventListener("zenkai:watch-history-updated", onHistoryUpdate);
    };
  }, [userId]);

  return null;
}
