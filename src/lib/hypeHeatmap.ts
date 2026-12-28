// ─────────────────────────────────────────────────────────────
//  Spoiler-Free Timeline Hype Heatmap (100-Bucket Intensity Curve)
//
//  Records anonymized engagement signals (rewinds, A-B loops,
//  screenshots, watch-party hype taps) into bounded localStorage
//  and optionally merges/pushes anonymized bucket aggregates via
//  Supabase when configured. Gracefully falls back to local-only
//  with zero errors when offline or unconfigured.
// ─────────────────────────────────────────────────────────────

import { getSupabaseClient, isSupabaseConfigured } from "@/lib/supabaseClient";

export const HYPE_BUCKET_COUNT = 100;
export const HYPE_STORAGE_KEY = "zenkai-hype-heatmap-v1";
const MAX_STORED_EPISODES = 40;

export type HypeSignalKind = "rewind" | "ab-loop" | "screenshot" | "hype-tap";

const SIGNAL_WEIGHTS: Record<HypeSignalKind, number> = {
  rewind: 1.4,
  "ab-loop": 2.2,
  screenshot: 1.8,
  "hype-tap": 1.2,
};

interface StoredEpisodeHype {
  buckets: number[];
  updatedAt: number;
}

type StoredHypeMap = Record<string, StoredEpisodeHype>;

export interface StorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

function getDefaultStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function createEmptyBuckets(): number[] {
  return new Array<number>(HYPE_BUCKET_COUNT).fill(0);
}

export function sanitizeBuckets(raw: unknown): number[] {
  const out = createEmptyBuckets();
  if (!Array.isArray(raw)) return out;
  const len = Math.min(HYPE_BUCKET_COUNT, raw.length);
  for (let i = 0; i < len; i += 1) {
    const val = Number(raw[i]);
    out[i] = Number.isFinite(val) && val > 0 ? Math.min(9999, Math.round(val * 100) / 100) : 0;
  }
  return out;
}

export function timeToBucketIndex(seconds: number, duration: number): number {
  if (!Number.isFinite(seconds) || !Number.isFinite(duration) || duration <= 0) return -1;
  const ratio = Math.max(0, Math.min(0.999999, seconds / duration));
  return Math.floor(ratio * HYPE_BUCKET_COUNT);
}

function readHypeMap(storage: StorageLike | null): StoredHypeMap {
  if (!storage) return {};
  try {
    const raw = storage.getItem(HYPE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as StoredHypeMap;
  } catch {
    return {};
  }
}

function writeHypeMap(storage: StorageLike | null, map: StoredHypeMap): void {
  if (!storage) return;
  try {
    const keys = Object.keys(map);
    if (keys.length > MAX_STORED_EPISODES) {
      keys
        .sort((a, b) => (map[a]?.updatedAt ?? 0) - (map[b]?.updatedAt ?? 0))
        .slice(0, keys.length - MAX_STORED_EPISODES)
        .forEach((k) => {
          delete map[k];
        });
    }
    storage.setItem(HYPE_STORAGE_KEY, JSON.stringify(map));
  } catch {
    /* ignore quota/private-mode storage errors */
  }
}

export function readLocalHypeBuckets(
  episodeKey: string,
  storage: StorageLike | null = getDefaultStorage()
): number[] {
  if (!episodeKey) return createEmptyBuckets();
  const map = readHypeMap(storage);
  return sanitizeBuckets(map[episodeKey]?.buckets);
}

/**
 * Records a local anonymized engagement signal at `seconds / duration` with
 * slight Gaussian neighbor smoothing (bucket ± 1) so the curve looks organic.
 */
export function recordHypeSignal(
  episodeKey: string,
  seconds: number,
  duration: number,
  kind: HypeSignalKind,
  storage: StorageLike | null = getDefaultStorage()
): number[] {
  if (!episodeKey) return createEmptyBuckets();
  const idx = timeToBucketIndex(seconds, duration);
  const map = readHypeMap(storage);
  const buckets = sanitizeBuckets(map[episodeKey]?.buckets);
  if (idx < 0) return buckets;

  const weight = SIGNAL_WEIGHTS[kind] ?? 1;
  buckets[idx] = Math.round((buckets[idx] + weight) * 100) / 100;
  if (idx > 0) {
    buckets[idx - 1] = Math.round((buckets[idx - 1] + weight * 0.45) * 100) / 100;
  }
  if (idx < HYPE_BUCKET_COUNT - 1) {
    buckets[idx + 1] = Math.round((buckets[idx + 1] + weight * 0.45) * 100) / 100;
  }

  map[episodeKey] = { buckets, updatedAt: Date.now() };
  writeHypeMap(storage, map);
  return buckets;
}

export function mergeHypeBuckets(local: readonly number[], remote: readonly number[]): number[] {
  const out = createEmptyBuckets();
  for (let i = 0; i < HYPE_BUCKET_COUNT; i += 1) {
    const a = Number(local[i]) || 0;
    const b = Number(remote[i]) || 0;
    out[i] = Math.max(0, a + b);
  }
  return out;
}

/**
 * Loads anonymized episode hype buckets from local storage and optionally
 * merges with Supabase aggregates if configured and online. Never throws.
 */
export async function loadEpisodeHypeBuckets(
  episodeKey: string,
  options?: {
    storage?: StorageLike | null;
    isConfigured?: boolean;
    isOnline?: () => boolean;
  }
): Promise<number[]> {
  const local = readLocalHypeBuckets(episodeKey, options?.storage);
  if (!episodeKey) return local;

  const configured =
    typeof options?.isConfigured === "boolean" ? options.isConfigured : isSupabaseConfigured;
  const online =
    typeof options?.isOnline === "function"
      ? options.isOnline()
      : typeof navigator === "undefined" || navigator.onLine !== false;

  if (!configured || !online) return local;

  try {
    const client = await getSupabaseClient();
    if (!client) return local;
    const { data, error } = await client
      .from("episode_hype_buckets")
      .select("buckets")
      .eq("episode_key", episodeKey)
      .maybeSingle();
    if (error || !data || !Array.isArray((data as { buckets?: unknown }).buckets)) {
      return local;
    }
    const remote = sanitizeBuckets((data as { buckets: unknown }).buckets);
    return mergeHypeBuckets(local, remote);
  } catch {
    return local;
  }
}

/**
 * Optionally pushes an anonymized bucket increment to Supabase when configured.
 * Silently no-ops on missing table/RPC, offline, or unconfigured environments.
 */
export async function syncHypeSignalToCloud(
  episodeKey: string,
  bucketIndex: number,
  kind: HypeSignalKind
): Promise<void> {
  if (!episodeKey || bucketIndex < 0 || bucketIndex >= HYPE_BUCKET_COUNT) return;
  if (!isSupabaseConfigured) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  try {
    const client = await getSupabaseClient();
    if (!client) return;
    await client.rpc("increment_episode_hype_bucket", {
      p_episode_key: episodeKey,
      p_bucket_index: bucketIndex,
      p_weight: SIGNAL_WEIGHTS[kind] ?? 1,
    });
  } catch {
    /* silent fallback to local-only */
  }
}

/**
 * Builds a smooth closed SVG area `<path d="...">` string for the 100-bucket
 * hype curve above the timeline. Returns `null` when there is no signal yet
 * (clean hidden curve rather than a flat line).
 */
export function buildHypeHeatmapSvgPath(
  buckets: readonly number[],
  width = 1000,
  height = 28
): string | null {
  if (!buckets || buckets.length === 0) return null;
  let maxVal = 0;
  for (let i = 0; i < buckets.length; i += 1) {
    const v = Number(buckets[i]);
    if (Number.isFinite(v) && v > maxVal) maxVal = v;
  }
  if (maxVal <= 0) return null;

  const count = buckets.length;
  const stepX = count > 1 ? width / (count - 1) : width;
  const usableHeight = Math.max(4, height - 3);

  const pts: { x: number; y: number }[] = [];
  for (let i = 0; i < count; i += 1) {
    const raw = Number(buckets[i]);
    const norm = Number.isFinite(raw) && raw > 0 ? Math.min(1, raw / maxVal) : 0;
    const x = Math.round(i * stepX * 10) / 10;
    const y = Math.round((height - norm * usableHeight) * 10) / 10;
    pts.push({ x, y });
  }

  let d = `M 0 ${height} L ${pts[0].x} ${pts[0].y}`;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const curr = pts[i];
    const next = pts[i + 1];
    const midX = Math.round(((curr.x + next.x) / 2) * 10) / 10;
    const midY = Math.round(((curr.y + next.y) / 2) * 10) / 10;
    d += ` Q ${curr.x} ${curr.y} ${midX} ${midY}`;
  }
  const last = pts[pts.length - 1];
  d += ` L ${last.x} ${last.y} L ${width} ${height} Z`;
  return d;
}

/**
 * Computes a GPU-composited `clip-path: inset(0 <unwatched>% 0 0)` Fog-of-War
 * mask string so the hype heatmap only reveals watched progress (never spoiling
 * upcoming climax peaks).
 */
export function computeFogOfWarClipPath(watchedRatio: number): string {
  const clamped = Number.isFinite(watchedRatio)
    ? Math.max(0, Math.min(1, watchedRatio))
    : 0;
  const unwatchedRightPct = Math.round((1 - clamped) * 10000) / 100;
  return `inset(0 ${unwatchedRightPct}% 0 0)`;
}

export interface HypeLdpBatchPayload {
  episodeKey: string;
  buckets: Record<number, number>;
  epsilon: number;
}

export interface HypeLdpBatcherOptions {
  /** Privacy budget epsilon for local differential privacy Laplace noise (default: 2.0). */
  epsilon?: number;
  /** Optional deterministic RNG in (0, 1) for unit testing. */
  random?: () => number;
  /** Optional custom transport for flushing the single batched payload. */
  flushTransport?: (payload: HypeLdpBatchPayload) => Promise<void>;
}

function sampleLaplaceNoise(scale: number, rng: () => number): number {
  const u = Math.max(1e-6, Math.min(1 - 1e-6, rng())) - 0.5;
  return -scale * Math.sign(u) * Math.log(1 - 2 * Math.abs(u));
}

/**
 * Batches anonymized hype increments with local differential privacy (LDP)
 * Laplace perturbation and performs a single batched flush on pause / episode-end
 * instead of spamming per-bucket network requests.
 */
export class HypeLdpBatcher {
  private readonly pending = new Map<string, Map<number, number>>();
  private readonly epsilon: number;
  private readonly random: () => number;
  private readonly flushTransport?: (payload: HypeLdpBatchPayload) => Promise<void>;

  constructor(options: HypeLdpBatcherOptions = {}) {
    this.epsilon =
      typeof options.epsilon === "number" && Number.isFinite(options.epsilon) && options.epsilon > 0
        ? options.epsilon
        : 2.0;
    this.random = options.random ?? Math.random;
    this.flushTransport = options.flushTransport;
  }

  enqueue(episodeKey: string, bucketIndex: number, kind: HypeSignalKind): void {
    if (!episodeKey || bucketIndex < 0 || bucketIndex >= HYPE_BUCKET_COUNT) return;
    let epMap = this.pending.get(episodeKey);
    if (!epMap) {
      epMap = new Map<number, number>();
      this.pending.set(episodeKey, epMap);
    }
    const weight = SIGNAL_WEIGHTS[kind] ?? 1;
    epMap.set(bucketIndex, (epMap.get(bucketIndex) ?? 0) + weight);
  }

  getPendingCount(episodeKey?: string): number {
    if (episodeKey) {
      return this.pending.get(episodeKey)?.size ?? 0;
    }
    let total = 0;
    for (const epMap of this.pending.values()) {
      total += epMap.size;
    }
    return total;
  }

  /**
   * Flushes all pending increments for `episodeKey` (or all episodes if omitted)
   * in a single batched LDP payload per episode. Never throws.
   */
  async flush(episodeKey?: string): Promise<HypeLdpBatchPayload[]> {
    const keys = episodeKey ? (this.pending.has(episodeKey) ? [episodeKey] : []) : Array.from(this.pending.keys());
    const flushed: HypeLdpBatchPayload[] = [];
    const noiseScale = 1 / this.epsilon;

    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      const epMap = this.pending.get(key);
      if (!epMap || epMap.size === 0) continue;
      this.pending.delete(key);

      const noisyBuckets: Record<number, number> = {};
      for (const [bucketIdx, rawWeight] of epMap.entries()) {
        const perturbed = Math.max(0, Math.round((rawWeight + sampleLaplaceNoise(noiseScale, this.random)) * 100) / 100);
        if (perturbed > 0) {
          noisyBuckets[bucketIdx] = perturbed;
        }
      }

      if (Object.keys(noisyBuckets).length === 0) continue;

      const payload: HypeLdpBatchPayload = {
        episodeKey: key,
        buckets: noisyBuckets,
        epsilon: this.epsilon,
      };
      flushed.push(payload);

      try {
        if (this.flushTransport) {
          await this.flushTransport(payload);
        } else if (
          isSupabaseConfigured &&
          (typeof navigator === "undefined" || navigator.onLine !== false)
        ) {
          const client = await getSupabaseClient();
          if (client) {
            await client.rpc("increment_episode_hype_buckets_batch", {
              p_episode_key: key,
              p_buckets: noisyBuckets,
            });
          }
        }
      } catch {
        /* silent fallback to local-only */
      }
    }

    return flushed;
  }
}

let sharedLdpBatcher: HypeLdpBatcher | null = null;

export function getSharedHypeLdpBatcher(): HypeLdpBatcher {
  if (!sharedLdpBatcher) {
    sharedLdpBatcher = new HypeLdpBatcher();
  }
  return sharedLdpBatcher;
}

