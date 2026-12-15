export interface CloudListEntry {
  status: string | null;
  rating: number | null;
  addedAt: number;
  [key: string]: unknown;
}

export interface CloudWatchProgress {
  id: string;
  ep: number;
  lang: string;
  updatedAt: number;
  [key: string]: unknown;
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

const mergeHistory = (
  local: CloudWatchProgress[],
  cloud: CloudWatchProgress[]
): CloudWatchProgress[] => {
  const latest = new Map<string, CloudWatchProgress>();
  for (const item of [...local, ...cloud]) {
    if (!item || typeof item.id !== "string" || !Number.isFinite(item.ep) ||
      (item.lang !== "sub" && item.lang !== "dub") || !Number.isFinite(item.updatedAt)) continue;
    const key = JSON.stringify([item.id, item.ep, item.lang]);
    const previous = latest.get(key);
    if (!previous || item.updatedAt >= previous.updatedAt) latest.set(key, item);
  }
  return [...latest.values()]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 500);
};

/**
 * Merge a guest device's library into an existing account on first sign-in.
 * Existing cloud values win conflicts; guest-only entries and watched episodes
 * are retained. After this initial merge, the account snapshot is authoritative.
 */
export function mergeCloudSnapshot(
  local: CloudSnapshot,
  cloud: CloudSnapshot | null
): CloudSnapshot {
  if (!cloud) return local;

  const watched: Record<string, number[]> = {};
  const watchedKeys = new Set([
    ...Object.keys(local.userlist.watched ?? {}),
    ...Object.keys(cloud.userlist.watched ?? {}),
  ]);
  for (const key of watchedKeys) {
    watched[key] = [...new Set([
      ...(local.userlist.watched?.[key] ?? []),
      ...(cloud.userlist.watched?.[key] ?? []),
    ])].sort((a, b) => a - b);
  }

  return {
    profile: {
      favoriteIds: [...new Set([
        ...(local.profile?.favoriteIds ?? []),
        ...(cloud.profile?.favoriteIds ?? []),
      ])],
    },
    userlist: {
      entries: { ...(local.userlist.entries ?? {}), ...(cloud.userlist.entries ?? {}) },
      watched,
      events: [...new Set([
        ...(local.userlist.events ?? []),
        ...(cloud.userlist.events ?? []),
      ])].sort((a, b) => a - b).slice(-500),
    },
    watchHistory: mergeHistory(local.watchHistory ?? [], cloud.watchHistory ?? []),
    glass: cloud.glass ?? local.glass ?? null,
    player: cloud.player ?? local.player ?? null,
    notifications: cloud.notifications ?? local.notifications ?? null,
  };
}
