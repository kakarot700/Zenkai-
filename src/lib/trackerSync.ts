// ─────────────────────────────────────────────────────────────
//  Two-Way AniList & MyAnimeList Sync + >= 80% Auto-Scrobble
//
//  Persists OAuth connection metadata, sync status, and auto-scrobble
//  guard state. Hooks cleanly into `src/server/anilist.ts` and
//  `src/lib/userlist.ts`.
// ─────────────────────────────────────────────────────────────

import { create } from "zustand";
import { persist } from "zustand/middleware";
import { apiUrl } from "@/lib/apiOrigin";
import { deviceJSONStorage } from "@/lib/deviceStorage";
import {
  applyLibraryImport,
  mapAniListPublicEntries,
  mapLocalStatusToAniList,
  mapLocalStatusToMal,
  mapMalStatusToLocal,
  normalizeScoreToTen,
  type ImportedLibraryItem,
} from "@/lib/libraryImport";
import useUserList, { type ListStatus } from "@/lib/userlist";
import {
  fetchAniListPublicList,
  fetchAniListViewer,
  saveAniListMediaListEntry,
} from "@/server/anilist";

export type TrackerProvider = "anilist" | "mal";

export const DEFAULT_SCROBBLE_THRESHOLD = 0.8;
const MIN_SCROBBLE_DURATION_SEC = 30;
const PKCE_STORAGE_KEY = "zenkai-mal-pkce-verifier";

export interface ConnectedTrackerAccount {
  provider: TrackerProvider;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  username: string;
  avatar: string | null;
  connectedAt: number;
}

export interface TrackerSyncSummary {
  provider: TrackerProvider;
  pulled: number;
  pushed: number;
  added: number;
  updated: number;
  syncedAt: number;
}

export interface AutoScrobbleCheckInput {
  animeKey: string;
  ep: number;
  currentTime: number;
  duration: number;
  enabled: boolean;
  threshold?: number;
  scrobbledKeys: ReadonlySet<string> | readonly string[];
}

export interface AutoScrobbleDecision {
  shouldScrobble: boolean;
  key: string;
  ratio: number;
}

export function buildScrobbleKey(animeKey: string, ep: number): string {
  return `${animeKey}:${Math.floor(ep)}`;
}

/**
 * Pure deterministic guard for >= 80% episode auto-scrobble.
 * Guarantees each episode scrobbles at most once per watch session.
 */
export function shouldAutoScrobble(input: AutoScrobbleCheckInput): AutoScrobbleDecision {
  const key = buildScrobbleKey(input.animeKey, input.ep);
  const threshold = input.threshold ?? DEFAULT_SCROBBLE_THRESHOLD;
  if (!input.enabled) {
    return { shouldScrobble: false, key, ratio: 0 };
  }
  if (
    !input.animeKey ||
    !Number.isFinite(input.ep) ||
    input.ep <= 0 ||
    !Number.isFinite(input.duration) ||
    input.duration < MIN_SCROBBLE_DURATION_SEC ||
    !Number.isFinite(input.currentTime) ||
    input.currentTime <= 0
  ) {
    return { shouldScrobble: false, key, ratio: 0 };
  }

  const ratio = input.currentTime / input.duration;
  if (ratio < threshold) {
    return { shouldScrobble: false, key, ratio };
  }

  const already = Array.isArray(input.scrobbledKeys)
    ? input.scrobbledKeys.includes(key)
    : (input.scrobbledKeys as ReadonlySet<string>).has(key);

  return {
    shouldScrobble: !already,
    key,
    ratio,
  };
}

interface TrackerSyncState {
  accounts: Partial<Record<TrackerProvider, ConnectedTrackerAccount>>;
  autoScrobbleEnabled: boolean;
  scrobbleThreshold: number;
  syncing: boolean;
  lastSyncedAt: number | null;
  lastSummary: TrackerSyncSummary | null;
  lastError: string | null;
  scrobbledKeys: string[];

  setAccount: (account: ConnectedTrackerAccount) => void;
  disconnectAccount: (provider: TrackerProvider) => void;
  setAutoScrobbleEnabled: (enabled: boolean) => void;
  markScrobbledKey: (key: string) => void;
  resetScrobbledKeys: () => void;
  setSyncState: (patch: {
    syncing?: boolean;
    lastSyncedAt?: number | null;
    lastSummary?: TrackerSyncSummary | null;
    lastError?: string | null;
  }) => void;
}

export const useTrackerSyncStore = create<TrackerSyncState>()(
  persist(
    (set) => ({
      accounts: {},
      autoScrobbleEnabled: true,
      scrobbleThreshold: DEFAULT_SCROBBLE_THRESHOLD,
      syncing: false,
      lastSyncedAt: null,
      lastSummary: null,
      lastError: null,
      scrobbledKeys: [],

      setAccount: (account) =>
        set((state) => ({
          accounts: { ...state.accounts, [account.provider]: account },
          lastError: null,
        })),
      disconnectAccount: (provider) =>
        set((state) => {
          const next = { ...state.accounts };
          delete next[provider];
          return { accounts: next };
        }),
      setAutoScrobbleEnabled: (autoScrobbleEnabled) => set({ autoScrobbleEnabled }),
      markScrobbledKey: (key) =>
        set((state) => {
          if (state.scrobbledKeys.includes(key)) return state;
          return {
            scrobbledKeys: [...state.scrobbledKeys.slice(-249), key],
          };
        }),
      resetScrobbledKeys: () => set({ scrobbledKeys: [] }),
      setSyncState: (patch) => set((state) => ({ ...state, ...patch })),
    }),
    {
      storage: deviceJSONStorage(),
      name: "zenkai-tracker-sync-v1",
      partialize: (state) => ({
        accounts: state.accounts,
        autoScrobbleEnabled: state.autoScrobbleEnabled,
        scrobbleThreshold: state.scrobbleThreshold,
        lastSyncedAt: state.lastSyncedAt,
        lastSummary: state.lastSummary,
        scrobbledKeys: state.scrobbledKeys,
      }),
    }
  )
);

const inFlightScrobbles = new Set<string>();

export interface ScrobbleEpisodeParams {
  animeKey: string;
  ep: number;
  lang: "sub" | "dub";
  currentTime: number;
  duration: number;
  aniListId?: number | null;
  malId?: number | null;
  totalEpisodes?: number | null;
  fetchImpl?: typeof fetch;
}

/**
 * Checks >= 80% completion threshold and scrobbles at most once per watch.
 * Updates local `useUserList` and pushes to connected AniList / MAL accounts.
 */
export async function maybeAutoScrobbleEpisode(
  params: ScrobbleEpisodeParams
): Promise<{ scrobbled: boolean; remoteSynced: TrackerProvider[] }> {
  const store = useTrackerSyncStore.getState();
  const decision = shouldAutoScrobble({
    animeKey: params.animeKey,
    ep: params.ep,
    currentTime: params.currentTime,
    duration: params.duration,
    enabled: store.autoScrobbleEnabled,
    threshold: store.scrobbleThreshold,
    scrobbledKeys: store.scrobbledKeys,
  });

  if (!decision.shouldScrobble || inFlightScrobbles.has(decision.key)) {
    return { scrobbled: false, remoteSynced: [] };
  }

  inFlightScrobbles.add(decision.key);
  store.markScrobbledKey(decision.key);

  try {
    const listStore = useUserList.getState();
    listStore.markWatched(params.animeKey, params.lang, params.ep);

    const existing = useUserList.getState().entries[params.animeKey];
    let nextStatus: ListStatus = existing?.status ?? "watching";
    if (nextStatus === "plan") nextStatus = "watching";
    if (
      typeof params.totalEpisodes === "number" &&
      params.totalEpisodes > 0 &&
      params.ep >= params.totalEpisodes
    ) {
      nextStatus = "completed";
    }
    listStore.setStatus(params.animeKey, nextStatus);

    const remoteSynced: TrackerProvider[] = [];
    const fetchFn = params.fetchImpl ?? fetch;

    const aniAccount = store.accounts.anilist;
    const aniMediaId = params.aniListId ?? existing?.aniListId ?? null;
    if (aniAccount?.accessToken && aniMediaId && aniMediaId > 0) {
      try {
        await saveAniListMediaListEntry(
          aniAccount.accessToken,
          {
            mediaId: aniMediaId,
            status: mapLocalStatusToAniList(nextStatus),
            progress: Math.floor(params.ep),
            rating: existing?.rating ?? null,
            repeat: existing?.rewatches ?? 0,
          },
          fetchFn
        );
        remoteSynced.push("anilist");
      } catch {
        // Non-fatal: local scrobble is already persisted
      }
    }

    const malAccount = store.accounts.mal;
    const malMediaId = params.malId ?? existing?.malId ?? null;
    if (malAccount?.accessToken && malMediaId && malMediaId > 0) {
      try {
        await updateMalListEntry(
          malAccount.accessToken,
          {
            malId: malMediaId,
            status: nextStatus,
            progress: Math.floor(params.ep),
            rating: existing?.rating ?? null,
            rewatches: existing?.rewatches ?? 0,
          },
          fetchFn
        );
        remoteSynced.push("mal");
      } catch {
        // Non-fatal: local scrobble is already persisted
      }
    }

    return { scrobbled: true, remoteSynced };
  } finally {
    inFlightScrobbles.delete(decision.key);
  }
}

/** Push a single anime update to MyAnimeList API v2. */
export async function updateMalListEntry(
  accessToken: string,
  input: {
    malId: number;
    status: ListStatus | null;
    progress: number;
    rating?: number | null;
    rewatches?: number;
  },
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  const form = new URLSearchParams();
  form.set("status", mapLocalStatusToMal(input.status));
  form.set("num_watched_episodes", String(Math.max(0, Math.floor(input.progress))));
  if (typeof input.rating === "number" && input.rating > 0) {
    form.set("score", String(Math.min(10, Math.max(1, Math.round(input.rating)))));
  }
  if (typeof input.rewatches === "number" && input.rewatches >= 0) {
    form.set("num_times_rewatched", String(Math.floor(input.rewatches)));
  }

  const res = await fetchImpl(
    `https://api.myanimelist.net/v2/anime/${Math.floor(input.malId)}/my_list_status`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
    }
  );
  if (!res.ok) {
    throw new Error(`MyAnimeList sync failed (HTTP ${res.status}).`);
  }
}

/** Fetch the authenticated MAL user's anime list via MAL API v2. */
async function fetchMalUserList(
  accessToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<ImportedLibraryItem[]> {
  const res = await fetchImpl(
    "https://api.myanimelist.net/v2/users/@me/animelist?fields=list_status,num_episodes&limit=500",
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
    }
  );
  if (!res.ok) {
    throw new Error(`MyAnimeList list fetch failed (HTTP ${res.status}).`);
  }
  const json = (await res.json()) as {
    data?: Array<{
      node?: {
        id?: number;
        title?: string;
        main_picture?: { large?: string; medium?: string };
        num_episodes?: number;
      };
      list_status?: {
        status?: string;
        score?: number;
        num_episodes_watched?: number;
        num_times_rewatched?: number;
      };
    }>;
  };
  const items: ImportedLibraryItem[] = [];
  for (const row of json.data ?? []) {
    const malId = row.node?.id;
    if (!malId || !Number.isFinite(malId)) continue;
    items.push({
      id: `mal-${Math.floor(malId)}`,
      source: "mal",
      title: row.node?.title || `MAL #${malId}`,
      cover: row.node?.main_picture?.large ?? row.node?.main_picture?.medium ?? null,
      aniListId: null,
      malId: Math.floor(malId),
      status: mapMalStatusToLocal(row.list_status?.status),
      progress: Math.max(0, Math.floor(row.list_status?.num_episodes_watched ?? 0)),
      totalEpisodes: row.node?.num_episodes ?? null,
      rating: normalizeScoreToTen(row.list_status?.score),
      rewatches: Math.max(0, Math.floor(row.list_status?.num_times_rewatched ?? 0)),
    });
  }
  return items;
}

/**
 * Perform two-way sync between local `useUserList` and the connected
 * AniList or MyAnimeList account (status, episode progress, ratings, rewatches).
 */
export async function syncTrackerTwoWay(
  provider: TrackerProvider,
  fetchImpl: typeof fetch = fetch
): Promise<TrackerSyncSummary> {
  const store = useTrackerSyncStore.getState();
  const account = store.accounts[provider];
  if (!account?.accessToken) {
    throw new Error(`Connect your ${provider === "anilist" ? "AniList" : "MyAnimeList"} account first.`);
  }

  store.setSyncState({ syncing: true, lastError: null });
  try {
    let remoteItems: ImportedLibraryItem[];
    if (provider === "anilist") {
      const raw = await fetchAniListPublicList(account.username, {
        accessToken: account.accessToken,
        fetchImpl,
      });
      remoteItems = mapAniListPublicEntries(raw);
    } else {
      remoteItems = await fetchMalUserList(account.accessToken, fetchImpl);
    }

    // 1. Pull remote -> merge into local library
    const merged = applyLibraryImport(remoteItems, "merge");

    // 2. Push local entries that have tracker IDs and newer/higher progress back to remote
    const remoteById = new Map<string, ImportedLibraryItem>();
    for (const item of remoteItems) {
      remoteById.set(item.id, item);
    }

    let pushed = 0;
    const localEntries = useUserList.getState().entries;
    const pushTasks: Array<() => Promise<void>> = [];

    for (const [id, entry] of Object.entries(localEntries)) {
      const remote = remoteById.get(id);
      const localProgress = entry.progress ?? 0;
      const localRewatches = entry.rewatches ?? 0;
      const needsPush =
        !remote ||
        localProgress > remote.progress ||
        (entry.rating !== null && entry.rating !== remote.rating) ||
        localRewatches > remote.rewatches ||
        (entry.status !== null && entry.status !== remote.status);

      if (!needsPush) continue;

      if (provider === "anilist" && entry.aniListId) {
        const mediaId = entry.aniListId;
        pushTasks.push(async () => {
          await saveAniListMediaListEntry(
            account.accessToken,
            {
              mediaId,
              status: mapLocalStatusToAniList(entry.status),
              progress: localProgress,
              rating: entry.rating,
              repeat: localRewatches,
            },
            fetchImpl
          );
          pushed += 1;
        });
      } else if (provider === "mal" && entry.malId) {
        const malId = entry.malId;
        pushTasks.push(async () => {
          await updateMalListEntry(
            account.accessToken,
            {
              malId,
              status: entry.status,
              progress: localProgress,
              rating: entry.rating,
              rewatches: localRewatches,
            },
            fetchImpl
          );
          pushed += 1;
        });
      }
    }

    const MAX_SYNC_CONCURRENCY = 5;
    let nextTaskIdx = 0;
    const runWorker = async (): Promise<void> => {
      for (;;) {
        const idx = nextTaskIdx;
        if (idx >= pushTasks.length) return;
        nextTaskIdx += 1;
        await pushTasks[idx]();
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(MAX_SYNC_CONCURRENCY, pushTasks.length) }, () => runWorker())
    );

    const summary: TrackerSyncSummary = {
      provider,
      pulled: remoteItems.length,
      pushed,
      added: merged.added,
      updated: merged.updated,
      syncedAt: Date.now(),
    };
    store.setSyncState({
      syncing: false,
      lastSyncedAt: summary.syncedAt,
      lastSummary: summary,
      lastError: null,
    });
    return summary;
  } catch (err) {
    const message = err instanceof Error ? err.message : "Two-way sync failed.";
    store.setSyncState({ syncing: false, lastError: message });
    throw err;
  }
}

export interface ServerOAuthStatus {
  provider: TrackerProvider;
  configured: boolean;
  clientId: string | null;
  missing: string[];
}

export async function fetchServerOAuthStatus(
  provider: TrackerProvider,
  fetchImpl: typeof fetch = fetch
): Promise<ServerOAuthStatus> {
  const endpoint = provider === "anilist" ? "/api/oauth-anilist?action=status" : "/api/oauth-mal?action=status";
  try {
    const res = await fetchImpl(apiUrl(endpoint), { headers: { Accept: "application/json" } });
    if (!res.ok) {
      return { provider, configured: false, clientId: null, missing: [] };
    }
    const json = (await res.json()) as Partial<ServerOAuthStatus>;
    return {
      provider,
      configured: Boolean(json.configured),
      clientId: typeof json.clientId === "string" ? json.clientId : null,
      missing: Array.isArray(json.missing) ? json.missing : [],
    };
  } catch {
    return { provider, configured: false, clientId: null, missing: [] };
  }
}

function generatePkceVerifier(): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
  let out = "";
  const bytes = new Uint8Array(64);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  for (let i = 0; i < bytes.length; i += 1) {
    out += chars[bytes[i] % chars.length];
  }
  return out;
}

export function buildTrackerOAuthAuthorizeUrl(
  provider: TrackerProvider,
  clientId: string,
  redirectUri: string
): string {
  if (provider === "anilist") {
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      state: "anilist",
    });
    return `https://anilist.co/api/v2/oauth/authorize?${params.toString()}`;
  }

  const verifier = generatePkceVerifier();
  try {
    sessionStorage.setItem(PKCE_STORAGE_KEY, verifier);
  } catch {
    // ignore storage errors
  }
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: verifier,
    code_challenge_method: "plain",
    state: "mal",
  });
  return `https://myanimelist.net/v1/oauth2/authorize?${params.toString()}`;
}

export async function completeTrackerOAuthExchange(
  provider: TrackerProvider,
  code: string,
  redirectUri: string,
  fetchImpl: typeof fetch = fetch
): Promise<ConnectedTrackerAccount> {
  const endpoint = provider === "anilist" ? "/api/oauth-anilist" : "/api/oauth-mal";
  let codeVerifier: string | undefined;
  if (provider === "mal") {
    try {
      codeVerifier = sessionStorage.getItem(PKCE_STORAGE_KEY) ?? undefined;
    } catch {
      codeVerifier = undefined;
    }
  }

  const res = await fetchImpl(apiUrl(endpoint), {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      code,
      redirectUri,
      codeVerifier,
    }),
  });
  const json = (await res.json()) as {
    ok?: boolean;
    accessToken?: string;
    refreshToken?: string | null;
    expiresAt?: number;
    error?: string;
  };
  if (!res.ok || !json.ok || !json.accessToken) {
    throw new Error(json.error || `Could not complete ${provider} OAuth exchange.`);
  }

  let username = provider === "anilist" ? "AniList User" : "MAL User";
  let avatar: string | null = null;
  if (provider === "anilist") {
    try {
      const viewer = await fetchAniListViewer(json.accessToken, fetchImpl);
      username = viewer.name;
      avatar = viewer.avatar;
    } catch {
      // fallback to default label
    }
  } else {
    try {
      const meRes = await fetchImpl("https://api.myanimelist.net/v2/users/@me", {
        headers: { Authorization: `Bearer ${json.accessToken}` },
      });
      if (meRes.ok) {
        const me = (await meRes.json()) as { name?: string; picture?: string };
        if (me.name) username = me.name;
        if (me.picture) avatar = me.picture;
      }
    } catch {
      // fallback
    }
  }

  const account: ConnectedTrackerAccount = {
    provider,
    accessToken: json.accessToken,
    refreshToken: json.refreshToken ?? null,
    expiresAt: json.expiresAt ?? Date.now() + 3600 * 1000,
    username,
    avatar,
    connectedAt: Date.now(),
  };
  useTrackerSyncStore.getState().setAccount(account);
  return account;
}
