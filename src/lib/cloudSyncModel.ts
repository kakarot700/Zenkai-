export interface CloudListEntry {
  status: "watching" | "plan" | "completed" | "dropped" | "hold" | null;
  rating: number | null;
  addedAt: number;
}

export interface CloudWatchProgress {
  id: string;
  malId: number | null;
  title: string;
  poster: string | null;
  ep: number;
  lang: "sub" | "dub";
  updatedAt: number;
}

export interface CloudUserList {
  entries: Record<string, CloudListEntry>;
  watched: Record<string, number[]>;
  events: number[];
}

export interface CloudSnapshot {
  userlist: CloudUserList;
  profile: { favoriteIds: string[] };
  watchHistory: CloudWatchProgress[];
  glass: Record<string, unknown> | null;
  player: Record<string, unknown> | null;
  notifications: Record<string, unknown> | null;
}

/**
 * Select the snapshot for an account bootstrap.
 *
 * A guest's device state is imported only when the account has no cloud row.
 * Once that row exists, it is authoritative: merging stale local state again
 * would resurrect items removed on another device.
 */
export function mergeCloudSnapshot(
  local: CloudSnapshot,
  cloud: CloudSnapshot | null
): CloudSnapshot {
  if (!cloud) return local;

  return {
    profile: {
      favoriteIds: [...(cloud.profile?.favoriteIds ?? local.profile?.favoriteIds ?? [])],
    },
    userlist: {
      entries: cloud.userlist?.entries ?? {},
      watched: cloud.userlist?.watched ?? {},
      events: cloud.userlist?.events ?? [],
    },
    watchHistory: cloud.watchHistory ?? [],
    glass: cloud.glass ?? local.glass ?? null,
    player: cloud.player ?? local.player ?? null,
    notifications: cloud.notifications ?? local.notifications ?? null,
  };
}

/**
 * Guest data may be imported on the first account sign-in. Once this device has
 * synced an account, a different account must never inherit that local state.
 * A cloud row, when present, is always authoritative regardless of the marker.
 */
export function shouldImportLocalSnapshot(
  previousOwnerId: string | null,
  currentUserId: string,
  hasCloudSnapshot: boolean
): boolean {
  if (hasCloudSnapshot) return false;
  return previousOwnerId === null || previousOwnerId === currentUserId;
}