// ─────────────────────────────────────────────────────────────
//  System health monitor — probes the catalog API and every
//  streaming server on boot so the UI can show real status.
//
//  Two rules, learned the hard way:
//
//  · a probe is a real request to somebody else's host. Nineteen of them on
//    every page load is a lot of third-party traffic from a phone, and most
//    of those hosts are never used in that session. The probe therefore
//    waits until it is worth doing (first visit, or a stale result) and runs
//    a handful of hosts at a time rather than all at once;
//  · a latency measured for one show is not a promise about this episode.
//    The result is a *hint* the source picker treats as one — see
//    `rankServers` — never a verdict.
// ─────────────────────────────────────────────────────────────
import { create } from "zustand";
import { pingCatalog } from "./allanime";
import { STREAM_SERVERS, pingServer } from "./stream";

export interface ServerPing {
  id: string;
  label: string;
  ok: boolean;
}

export type HealthStatus = "checking" | "online" | "degraded" | "offline";

interface ApiHealthState {
  status: HealthStatus;
  catalog: boolean | null;
  servers: ServerPing[];
  checkedAt: number | null;
  runChecks: (options?: { force?: boolean }) => Promise<void>;
}

/** How long a result is good for before the next visit re-runs it. */
export const HEALTH_TTL_MS = 10 * 60 * 1000;

/** Hosts probed at the same time, so a phone is not asked for nineteen sockets. */
export const HEALTH_CONCURRENCY = 4;

/** The show a probe uses when the caller has none. */
const DEFAULT_IDS = { malId: 20, aniListId: 21 };
const DEFAULT_EPISODE = 1;

let checking = false;

/**
 * Runs `task` over `items`, at most `limit` at a time, preserving order.
 * Small and local on purpose: the probe is the only caller, and a dependency
 * for four lines would be worse than the four lines.
 */
async function mapLimited<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      if (index >= items.length) return;
      next += 1;
      results[index] = await task(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const useApiHealth = create<ApiHealthState>((set, get) => ({
  status: "checking",
  catalog: null,
  servers: STREAM_SERVERS.map((s) => ({ id: s.id, label: s.label, ok: false })),
  checkedAt: null,
  runChecks: async (options) => {
    if (checking) return;
    const fresh =
      !options?.force &&
      get().checkedAt !== null &&
      Date.now() - (get().checkedAt as number) < HEALTH_TTL_MS;
    if (fresh) return;

    checking = true;
    set({ status: "checking" });

    const [catalog, servers] = await Promise.all([
      pingCatalog(),
      mapLimited(STREAM_SERVERS, HEALTH_CONCURRENCY, async (server) => ({
        ...(await pingServer(server, DEFAULT_IDS, DEFAULT_EPISODE, "sub", 7000)),
        label: server.label,
      })),
    ]).finally(() => {
      checking = false;
    });

    const okCount = servers.filter((s) => s.ok).length;
    const status: HealthStatus = !catalog
      ? "offline"
      : okCount === servers.length
        ? "online"
        : okCount > 0
          ? "degraded"
          : "offline";
    set({ catalog, servers, checkedAt: Date.now(), status });
  },
}));

export default useApiHealth;
