export interface CloudListEntry {
  status: "watching" | "plan" | "completed" | "dropped" | "hold" | null;
  rating: number | null;
  addedAt: number;
  rewatches?: number;
  progress?: number;
  aniListId?: number | null;
  malId?: number | null;
  updatedAt?: number;
  tags?: string[];
  rewatchCount?: number;
  notes?: string;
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

export interface CloudEpisodeBookmark {
  id: string;
  animeId: string;
  episodeNumber: number;
  timestampSec: number;
  note: string;
  createdAt: number;
}

export interface CloudSnapshot {
  userlist: CloudUserList;
  profile: { favoriteIds: string[] };
  watchHistory: CloudWatchProgress[];
  glass: Record<string, unknown> | null;
  player: Record<string, unknown> | null;
  notifications: Record<string, unknown> | null;
  bookmarks?: CloudEpisodeBookmark[];
}

export const CLOUD_SYNC_DOMAINS = [
  "profile",
  "userlist",
  "watchHistory",
  "glass",
  "player",
  "notifications",
] as const;

export type CloudSyncDomain = (typeof CLOUD_SYNC_DOMAINS)[number];

export type CloudSyncPatchDomain = CloudSyncDomain | "bookmarks";

export type CloudSnapshotPatch = Partial<CloudSnapshot>;

export type CloudDomainBaseline = Record<CloudSyncDomain, string> & {
  bookmarks?: string;
};

export type CloudSyncStatus = "idle" | "syncing" | "synced" | "error";

export interface CloudDomainDiffResult {
  patch: CloudSnapshotPatch;
  changedDomains: CloudSyncDomain[];
  nextBaseline: CloudDomainBaseline;
  hasChanges: boolean;
}

export const PATCH_USER_STATE_RPC = "patch_zenkai_user_state";

/**
 * Canonical JSON serialization that sorts object keys lexicographically so
 * Postgres jsonb key reordering never triggers false-positive diffs.
 */
function stableSerialize(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : "null";
  }
  if (Array.isArray(value)) {
    return `[${value
      .map((item) => (item === undefined ? "null" : stableSerialize(item)))
      .join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const prop = record[key];
      if (prop === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${stableSerialize(prop)}`);
    }
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

export function serializeCloudDomain<K extends CloudSyncDomain>(
  value: CloudSnapshot[K] | undefined
): string {
  return stableSerialize(value);
}

export function buildCloudDomainBaseline(
  snapshot: Partial<CloudSnapshot>
): CloudDomainBaseline {
  return {
    profile: serializeCloudDomain(snapshot.profile),
    userlist: serializeCloudDomain(snapshot.userlist),
    watchHistory: serializeCloudDomain(snapshot.watchHistory),
    glass: serializeCloudDomain(snapshot.glass),
    player: serializeCloudDomain(snapshot.player),
    notifications: serializeCloudDomain(snapshot.notifications),
    bookmarks: stableSerialize(snapshot.bookmarks),
  };
}

/**
 * Read only the requested dirty domains, compare each against the last synced
 * baseline, and build a minimal top-level JSONB patch.
 */
export function buildCloudSnapshotPatch(
  domains: Iterable<CloudSyncDomain>,
  collectDomain: <K extends CloudSyncDomain>(domain: K) => CloudSnapshot[K],
  baseline: CloudDomainBaseline
): CloudDomainDiffResult {
  const uniqueDomains = new Set(domains);
  const patch: CloudSnapshotPatch = {};
  const changedDomains: CloudSyncDomain[] = [];
  const nextBaseline: CloudDomainBaseline = { ...baseline };

  for (const domain of CLOUD_SYNC_DOMAINS) {
    if (!uniqueDomains.has(domain)) continue;
    const value = collectDomain(domain);
    const serialized = serializeCloudDomain(value);
    if (serialized !== baseline[domain]) {
      assignPatchDomain(patch, domain, value);
      changedDomains.push(domain);
      nextBaseline[domain] = serialized;
    }
  }

  return {
    patch,
    changedDomains,
    nextBaseline,
    hasChanges: changedDomains.length > 0,
  };
}

function assignPatchDomain<K extends CloudSyncDomain>(
  patch: CloudSnapshotPatch,
  domain: K,
  value: CloudSnapshot[K]
): void {
  patch[domain] = value;
}

export function diffCloudSnapshots(
  previous: Partial<CloudSnapshot>,
  next: CloudSnapshot
): CloudDomainDiffResult {
  const previousBaseline = buildCloudDomainBaseline(previous);
  return buildCloudSnapshotPatch(
    CLOUD_SYNC_DOMAINS,
    (domain) => next[domain],
    previousBaseline
  );
}

/**
 * Skip the zenkai_profiles upsert on bootstrap when a remote row already exists
 * with the same trimmed display_name.
 */
export function shouldUpsertCloudProfile(
  remoteProfile: { display_name?: string | null } | null | undefined,
  desiredDisplayName: string
): boolean {
  if (!remoteProfile) return true;
  const remoteName =
    typeof remoteProfile.display_name === "string"
      ? remoteProfile.display_name.trim()
      : "";
  return remoteName !== desiredDisplayName.trim();
}

export function isMissingPatchRpcError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = "code" in error ? (error as { code?: unknown }).code : undefined;
  return code === "PGRST202" || code === "42883";
}

function getErrorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message) return cause.message;
  if (
    cause &&
    typeof cause === "object" &&
    "message" in cause &&
    typeof (cause as { message?: unknown }).message === "string" &&
    (cause as { message: string }).message
  ) {
    return (cause as { message: string }).message;
  }
  return fallback;
}

export interface CloudSyncSelectChain {
  eq: (column: string, value: string) => {
    maybeSingle: () => PromiseLike<{ data: unknown; error: unknown }>;
  };
}

export interface CloudSyncTableClient {
  select: (columns: string) => CloudSyncSelectChain;
  upsert: (values: Record<string, unknown>) => PromiseLike<{ error: unknown }>;
}

export interface CloudSyncSupabaseClient {
  from: (table: string) => CloudSyncTableClient;
  rpc: (
    fn: string,
    args?: Record<string, unknown>
  ) => PromiseLike<{ error: unknown }>;
}

export interface CloudSyncControllerDeps {
  userId: string;
  client: CloudSyncSupabaseClient;
  collectDomain: <K extends CloudSyncDomain>(domain: K) => CloudSnapshot[K];
  collectBookmarks?: () => CloudEpisodeBookmark[] | undefined;
  collectSnapshot: () => CloudSnapshot;
  resetLocalSnapshot: () => void;
  applyCloudSnapshot: (snapshot: CloudSnapshot) => void;
  getDisplayName: (remoteDisplayName?: string | null) => string;
  getPreviousOwnerId: () => string | null;
  setPreviousOwnerId: (userId: string) => void;
  setStatus: (status: CloudSyncStatus, error?: string | null) => void;
  debounceMs?: number;
  scheduleTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface CloudSyncController {
  bootstrap: () => Promise<void>;
  scheduleSave: (domain: CloudSyncPatchDomain) => void;
  flush: () => Promise<void>;
  dispose: () => void;
}

export function createCloudSyncController(
  deps: CloudSyncControllerDeps
): CloudSyncController {
  const debounceMs = deps.debounceMs ?? 900;
  const scheduleTimer =
    deps.scheduleTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer =
    deps.clearTimer ?? ((handle: ReturnType<typeof setTimeout>) => clearTimeout(handle));

  let active = true;
  let applyingCloudState = true;
  let hasRemoteRow = false;
  let baseline: CloudDomainBaseline | null = null;
  const pendingDomains = new Set<CloudSyncPatchDomain>();
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let saving = false;
  let dirty = false;

  const writeLocalOwner = () => {
    try {
      deps.setPreviousOwnerId(deps.userId);
    } catch {
      // Local ownership marker is best-effort; RLS remains the security boundary.
    }
  };

  const upsertFullSnapshot = async (snapshot: CloudSnapshot): Promise<void> => {
    const { error } = await deps.client.from("zenkai_user_state").upsert({
      user_id: deps.userId,
      data: snapshot,
      updated_at: new Date().toISOString(),
    });
    if (error) throw error;
  };

  const patchUserState = async (
    patch: CloudSnapshotPatch,
    fallbackSnapshot?: () => CloudSnapshot
  ): Promise<void> => {
    const { error } = await deps.client.rpc(PATCH_USER_STATE_RPC, {
      p_patch: patch,
    });
    if (!error) return;
    if (isMissingPatchRpcError(error)) {
      const snapshot = fallbackSnapshot ? fallbackSnapshot() : deps.collectSnapshot();
      await upsertFullSnapshot(snapshot);
      return;
    }
    throw error;
  };

  const save = async (): Promise<void> => {
    if (!active || applyingCloudState) return;
    if (saving) {
      dirty = true;
      return;
    }

    const domainsToCheck = Array.from(pendingDomains);
    pendingDomains.clear();

    if (hasRemoteRow && baseline) {
      if (domainsToCheck.length === 0) return;
      const coreDomains = domainsToCheck.filter(
        (d): d is CloudSyncDomain => d !== "bookmarks"
      );
      const diff = buildCloudSnapshotPatch(
        coreDomains,
        deps.collectDomain,
        baseline
      );
      const patch: CloudSnapshotPatch = { ...diff.patch };
      const changedAll: CloudSyncPatchDomain[] = [...diff.changedDomains];
      const nextBaseline: CloudDomainBaseline = { ...diff.nextBaseline };
      if (domainsToCheck.includes("bookmarks") && deps.collectBookmarks) {
        const bmValue = deps.collectBookmarks();
        const bmSerialized = stableSerialize(bmValue);
        if (bmSerialized !== baseline.bookmarks) {
          patch.bookmarks = bmValue;
          changedAll.push("bookmarks");
          nextBaseline.bookmarks = bmSerialized;
        }
      }
      if (changedAll.length === 0) return;

      saving = true;
      deps.setStatus("syncing");
      try {
        await patchUserState(patch);
        baseline = nextBaseline;
        writeLocalOwner();
        if (active) deps.setStatus("synced");
      } catch (cause) {
        for (const domain of changedAll) {
          pendingDomains.add(domain);
        }
        if (active) {
          deps.setStatus("error", getErrorMessage(cause, "Cloud sync failed."));
        }
      } finally {
        saving = false;
        if (dirty && active) {
          dirty = false;
          void save();
        }
      }
      return;
    }

    saving = true;
    deps.setStatus("syncing");
    try {
      const snapshot = deps.collectSnapshot();
      await upsertFullSnapshot(snapshot);
      hasRemoteRow = true;
      baseline = buildCloudDomainBaseline(snapshot);
      writeLocalOwner();
      if (active) deps.setStatus("synced");
    } catch (cause) {
      for (const domain of domainsToCheck) {
        pendingDomains.add(domain);
      }
      if (active) {
        deps.setStatus("error", getErrorMessage(cause, "Cloud sync failed."));
      }
    } finally {
      saving = false;
      if (dirty && active) {
        dirty = false;
        void save();
      }
    }
  };

  const scheduleSave = (domain: CloudSyncPatchDomain) => {
    if (!active || applyingCloudState) return;
    pendingDomains.add(domain);
    if (saveTimer !== undefined) clearTimer(saveTimer);
    saveTimer = scheduleTimer(() => {
      saveTimer = undefined;
      void save();
    }, debounceMs);
  };

  const bootstrap = async (): Promise<void> => {
    deps.setStatus("syncing");
    try {
      const [
        { data: remoteRow, error: stateError },
        { data: profile, error: profileError },
      ] = await Promise.all([
        deps.client
          .from("zenkai_user_state")
          .select("data")
          .eq("user_id", deps.userId)
          .maybeSingle(),
        deps.client
          .from("zenkai_profiles")
          .select("display_name")
          .eq("id", deps.userId)
          .maybeSingle(),
      ]);
      if (stateError) throw stateError;
      if (profileError) throw profileError;
      if (!active) return;

      const remote =
        remoteRow &&
        typeof remoteRow === "object" &&
        "data" in remoteRow &&
        remoteRow.data
          ? (remoteRow.data as CloudSnapshot)
          : null;
      let previousOwnerId: string | null = null;
      try {
        previousOwnerId = deps.getPreviousOwnerId();
      } catch {
        // Storage may be unavailable in private or restricted browsing modes.
      }
      const importLocal = shouldImportLocalSnapshot(
        previousOwnerId,
        deps.userId,
        Boolean(remote)
      );
      if (!importLocal) deps.resetLocalSnapshot();

      const local = deps.collectSnapshot();
      const merged = mergeCloudSnapshot(local, remote);

      if (remote) deps.applyCloudSnapshot(merged);

      const remoteProfile =
        profile && typeof profile === "object"
          ? (profile as { display_name?: string | null })
          : null;
      const displayName = deps.getDisplayName(remoteProfile?.display_name ?? null);

      if (shouldUpsertCloudProfile(remoteProfile, displayName)) {
        const { error: saveProfileError } = await deps.client
          .from("zenkai_profiles")
          .upsert({
            id: deps.userId,
            display_name: displayName,
            updated_at: new Date().toISOString(),
          });
        if (saveProfileError) throw saveProfileError;
        if (!active) return;
      }

      if (!remote) {
        // First login imports local data as the full initial baseline once.
        await upsertFullSnapshot(merged);
        if (!active) return;
        hasRemoteRow = true;
        baseline = buildCloudDomainBaseline(merged);
      } else {
        hasRemoteRow = true;
        const bootstrapDiff = diffCloudSnapshots(remote, merged);
        if (bootstrapDiff.hasChanges) {
          await patchUserState(bootstrapDiff.patch, () => merged);
          if (!active) return;
        }
        baseline = bootstrapDiff.nextBaseline;
      }

      writeLocalOwner();
      applyingCloudState = false;
      if (active) deps.setStatus("synced");
    } catch (cause) {
      applyingCloudState = false;
      if (active) {
        deps.setStatus(
          "error",
          getErrorMessage(cause, "Could not load your cloud library.")
        );
      }
    }
  };

  const dispose = () => {
    active = false;
    if (saveTimer !== undefined) {
      clearTimer(saveTimer);
      saveTimer = undefined;
    }
  };

  return {
    bootstrap,
    scheduleSave,
    flush: save,
    dispose,
  };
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
    ...(cloud.bookmarks !== undefined || local.bookmarks !== undefined
      ? { bookmarks: cloud.bookmarks ?? local.bookmarks ?? [] }
      : {}),
  };
}


/**
 * Only guest data or data previously owned by this same account may be imported
 * when no cloud row exists. A new account must never inherit another account's
 * local library on a shared device.
 */
export function shouldImportLocalSnapshot(
  previousOwnerId: string | null,
  currentUserId: string,
  hasCloudSnapshot: boolean
): boolean {
  if (hasCloudSnapshot) return false;
  return previousOwnerId === null || previousOwnerId === currentUserId;
}
