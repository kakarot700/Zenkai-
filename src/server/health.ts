// ─────────────────────────────────────────────────────────────
//  System health monitor — checks the catalog API and reflects
//  live runtime EWMA playback telemetry for streaming engines.
//
//  Synthetic `no-cors` pings against 19 third-party streaming hosts are
//  retired: opaque responses hide 4xx/5xx/challenge pages and trigger
//  rate limits. Streaming server health now comes exclusively from real
//  playback & manifest-verification outcomes recorded in `autoServer.ts`.
// ─────────────────────────────────────────────────────────────
import { create } from "zustand";
import { pingCatalog } from "./allanime";
import { STREAM_SERVERS } from "./stream";
import {
  ENGINE_TELEMETRY_STALE_MS,
  isEngineCoolingDown,
  readEngineTelemetry,
  subscribeEngineTelemetry,
  type EngineTelemetryMap,
} from "@/lib/autoServer";

export interface ServerPing {
  id: string;
  label: string;
  ok: boolean;
  measured?: boolean;
  latency?: number | null;
}

export type HealthStatus = "checking" | "online" | "degraded" | "offline";

interface ApiHealthState {
  status: HealthStatus;
  catalog: boolean | null;
  servers: ServerPing[];
  checkedAt: number | null;
  runChecks: (options?: { force?: boolean }) => Promise<void>;
  syncTelemetry: () => void;
}

/** How long a catalog check result is good for before re-checking. */
export const HEALTH_TTL_MS = 10 * 60 * 1000;

let checking = false;

export function buildServerPingsFromTelemetry(
  telemetry: EngineTelemetryMap = readEngineTelemetry(),
  now = Date.now()
): ServerPing[] {
  return STREAM_SERVERS.map((server) => {
    const stats = telemetry[server.id];
    if (!stats || now - stats.lastUsedAt > ENGINE_TELEMETRY_STALE_MS) {
      return { id: server.id, label: server.label, ok: false, measured: false, latency: null };
    }
    const ok =
      stats.successes > 0 &&
      !isEngineCoolingDown(stats, now) &&
      stats.consecutiveFailures < 2;
    return {
      id: server.id,
      label: server.label,
      ok,
      measured: true,
      latency: stats.successes > 0 ? stats.ewmaMs : null,
    };
  });
}

export function computeHealthStatus(
  catalog: boolean | null,
  servers: ServerPing[]
): HealthStatus {
  if (catalog === null) return "checking";
  if (!catalog) return "offline";
  const measured = servers.filter((s) => s.measured);
  if (measured.length === 0) return "online";
  const okCount = measured.filter((s) => s.ok).length;
  if (okCount === measured.length) return "online";
  if (okCount > 0 || measured.length < servers.length) return "degraded";
  return "offline";
}

const useApiHealth = create<ApiHealthState>((set, get) => ({
  status: "checking",
  catalog: null,
  servers: buildServerPingsFromTelemetry(),
  checkedAt: null,
  syncTelemetry: () => {
    const servers = buildServerPingsFromTelemetry();
    const { catalog } = get();
    set({
      servers,
      status: computeHealthStatus(catalog, servers),
    });
  },
  runChecks: async (options) => {
    if (checking) return;
    const fresh =
      !options?.force &&
      get().checkedAt !== null &&
      Date.now() - (get().checkedAt as number) < HEALTH_TTL_MS;
    if (fresh) {
      get().syncTelemetry();
      return;
    }

    checking = true;
    set({ status: "checking" });

    let catalog = false;
    try {
      catalog = await pingCatalog();
    } finally {
      checking = false;
    }

    const servers = buildServerPingsFromTelemetry();
    const status = computeHealthStatus(catalog, servers);
    set({ catalog, servers, checkedAt: Date.now(), status });
  },
}));

subscribeEngineTelemetry(() => {
  useApiHealth.getState().syncTelemetry();
});

export default useApiHealth;
