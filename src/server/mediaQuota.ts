// ─────────────────────────────────────────────────────────────
//  Shared Media Relay Request-Rate & Byte-Budget Quota Limiter
//
//  Runtime-agnostic (zero Node imports) so Vercel Node (`api/media.ts`) and
//  Cloudflare Pages (`functions/api/media.ts`) enforce identical per-IP
//  request-rate and byte-budget protections.
//
//  Shared store adapters:
//    - Upstash Redis REST (`UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`)
//    - Cloudflare KV (`MEDIA_QUOTA_KV` or `RATE_LIMIT_KV` binding)
//    - Bounded O(1) LRU in-memory fallback when unconfigured or on store error
// ─────────────────────────────────────────────────────────────

export interface QuotaBudget {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export interface TokenBucketState {
  tokens: number;
  updatedAt: number;
}

export interface KvNamespaceLike {
  get(key: string, type?: "text" | "json"): Promise<unknown>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export interface QuotaEnvLike {
  MEDIA_RELAY_RATE_LIMIT?: string;
  MEDIA_RELAY_BYTE_BURST?: string;
  MEDIA_RELAY_BYTE_REFILL_PER_MIN?: string;
  MEDIA_RELAY_BYTE_REFILL_PER_SEC?: string;
  UPSTASH_REDIS_REST_URL?: string;
  UPSTASH_REDIS_REST_TOKEN?: string;
  MEDIA_QUOTA_KV?: KvNamespaceLike;
  RATE_LIMIT_KV?: KvNamespaceLike;
}

export interface QuotaFlushHooks {
  /** Optional Cloudflare Workers `ctx.waitUntil` hook to keep background flushes alive. */
  waitUntil?: (promise: Promise<unknown>) => void;
}

export interface QuotaStore {
  readonly kind: "memory" | "upstash-redis" | "cloudflare-kv" | "custom";
  get(key: string, now?: number): Promise<TokenBucketState | null>;
  set(key: string, state: TokenBucketState, ttlSeconds: number): Promise<void>;
  consume?(
    key: string,
    cost: number,
    capacity: number,
    refillPerSec: number,
    now: number,
    ttlSeconds: number,
    allowPartialDepletion?: boolean
  ): Promise<QuotaBudget>;
  clear?(): void;
}

/** Default per-IP request burst for `/api/media` (absorbs Turbo multi-segment bursts). */
export const DEFAULT_MEDIA_REQUEST_BURST = 2_400;
export const DEFAULT_MEDIA_REQUEST_REFILL_PER_SEC = DEFAULT_MEDIA_REQUEST_BURST / 60;

/**
 * Default per-IP byte burst (768 MiB) & sustained refill (512 MiB/min = ~8.53 MiB/s).
 * Permits full 256 MiB streaming passthrough and high-speed 1080p episodes while
 * preventing unbounded per-IP bandwidth abuse.
 */
export const DEFAULT_MEDIA_BYTE_BURST = 768 * 1024 * 1024;
export const DEFAULT_MEDIA_BYTE_REFILL_PER_MIN = 512 * 1024 * 1024;
export const DEFAULT_MEDIA_BYTE_REFILL_PER_SEC = DEFAULT_MEDIA_BYTE_REFILL_PER_MIN / 60;

/** Batch threshold for mid-stream byte accounting to avoid excessive store round-trips. */
export const BYTE_CHARGE_FLUSH_THRESHOLD = 1024 * 1024;

const MAX_MEMORY_BUCKETS = 5_000;
const MEMORY_SWEEP_INTERVAL_MS = 60_000;
const STORE_FETCH_TIMEOUT_MS = 1_500;

function parsePositiveNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export interface MediaQuotaConfig {
  requestBurst: number;
  requestRefillPerSec: number;
  byteBurst: number;
  byteRefillPerSec: number;
}

export function readMediaQuotaConfig(env?: QuotaEnvLike): MediaQuotaConfig {
  const procEnv: Record<string, string | undefined> | undefined =
    typeof process !== "undefined" && process.env ? process.env : undefined;

  const rawReqBurst = env?.MEDIA_RELAY_RATE_LIMIT ?? procEnv?.MEDIA_RELAY_RATE_LIMIT;
  const requestBurst = parsePositiveNumber(rawReqBurst, DEFAULT_MEDIA_REQUEST_BURST);
  const requestRefillPerSec = requestBurst > 0 ? requestBurst / 60 : 0;

  const rawByteBurst = env?.MEDIA_RELAY_BYTE_BURST ?? procEnv?.MEDIA_RELAY_BYTE_BURST;
  const byteBurst = parsePositiveNumber(rawByteBurst, DEFAULT_MEDIA_BYTE_BURST);

  const rawByteRefillPerSec =
    env?.MEDIA_RELAY_BYTE_REFILL_PER_SEC ?? procEnv?.MEDIA_RELAY_BYTE_REFILL_PER_SEC;
  const rawByteRefillPerMin =
    env?.MEDIA_RELAY_BYTE_REFILL_PER_MIN ?? procEnv?.MEDIA_RELAY_BYTE_REFILL_PER_MIN;

  let byteRefillPerSec: number;
  if (rawByteRefillPerSec !== undefined && rawByteRefillPerSec !== "") {
    byteRefillPerSec = parsePositiveNumber(rawByteRefillPerSec, DEFAULT_MEDIA_BYTE_REFILL_PER_SEC);
  } else if (rawByteRefillPerMin !== undefined && rawByteRefillPerMin !== "") {
    byteRefillPerSec =
      parsePositiveNumber(rawByteRefillPerMin, DEFAULT_MEDIA_BYTE_REFILL_PER_MIN) / 60;
  } else {
    byteRefillPerSec = DEFAULT_MEDIA_BYTE_REFILL_PER_SEC;
  }

  return { requestBurst, requestRefillPerSec, byteBurst, byteRefillPerSec };
}

function computeRefilledTokens(
  existing: TokenBucketState | null,
  capacity: number,
  refillPerSec: number,
  now: number
): number {
  if (!existing) return capacity;
  const elapsedSec = Math.max(0, (now - existing.updatedAt) / 1000);
  return Math.min(capacity, existing.tokens + elapsedSec * refillPerSec);
}

function computeRetryAfterSeconds(deficit: number, refillPerSec: number): number {
  if (!Number.isFinite(refillPerSec) || refillPerSec <= 0) return 60;
  return Math.max(1, Math.ceil(deficit / refillPerSec));
}

function computeTtlSeconds(capacity: number, refillPerSec: number): number {
  if (!Number.isFinite(refillPerSec) || refillPerSec <= 0) return 300;
  return Math.max(60, Math.min(3_600, Math.ceil(capacity / refillPerSec) + 60));
}

/**
 * Bounded O(1) LRU in-memory token-bucket store with throttled expiry sweeps.
 */
export class MemoryQuotaStore implements QuotaStore {
  readonly kind = "memory" as const;
  private readonly map = new Map<string, TokenBucketState & { expiresAt: number }>();
  private lastSweepAt = Number.NEGATIVE_INFINITY;
  private readonly maxEntries: number;

  constructor(maxEntries = MAX_MEMORY_BUCKETS) {
    this.maxEntries = Math.max(16, maxEntries);
  }

  async get(key: string, now = Date.now()): Promise<TokenBucketState | null> {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
      this.map.delete(key);
      return null;
    }
    return { tokens: entry.tokens, updatedAt: entry.updatedAt };
  }

  async set(key: string, state: TokenBucketState, ttlSeconds: number): Promise<void> {
    const now = state.updatedAt;
    this.map.delete(key);
    this.map.set(key, {
      tokens: state.tokens,
      updatedAt: state.updatedAt,
      expiresAt: now + ttlSeconds * 1000,
    });
    this.evictIfNeeded(now);
  }

  consumeSync(
    key: string,
    cost: number,
    capacity: number,
    refillPerSec: number,
    now: number,
    ttlSeconds: number,
    allowPartialDepletion = false
  ): QuotaBudget {
    const existing = this.map.get(key);
    const validExisting = existing && existing.expiresAt > now ? existing : null;
    let tokens = computeRefilledTokens(validExisting, capacity, refillPerSec, now);

    if (tokens < cost) {
      const retryAfterSeconds = computeRetryAfterSeconds(cost - tokens, refillPerSec);
      const nextTokens = allowPartialDepletion ? Math.max(0, tokens - cost) : tokens;
      this.map.delete(key);
      this.map.set(key, {
        tokens: nextTokens,
        updatedAt: now,
        expiresAt: now + ttlSeconds * 1000,
      });
      this.evictIfNeeded(now);
      return { allowed: false, remaining: Math.floor(Math.max(0, nextTokens)), retryAfterSeconds };
    }

    tokens -= cost;
    this.map.delete(key);
    this.map.set(key, {
      tokens,
      updatedAt: now,
      expiresAt: now + ttlSeconds * 1000,
    });
    this.evictIfNeeded(now);
    return { allowed: true, remaining: Math.floor(tokens), retryAfterSeconds: 0 };
  }

  async consume(
    key: string,
    cost: number,
    capacity: number,
    refillPerSec: number,
    now: number,
    ttlSeconds: number,
    allowPartialDepletion = false
  ): Promise<QuotaBudget> {
    return this.consumeSync(key, cost, capacity, refillPerSec, now, ttlSeconds, allowPartialDepletion);
  }

  clear(): void {
    this.map.clear();
    this.lastSweepAt = Number.NEGATIVE_INFINITY;
  }

  get size(): number {
    return this.map.size;
  }

  private evictIfNeeded(now: number): void {
    if (this.map.size <= this.maxEntries) return;
    if (now - this.lastSweepAt >= MEMORY_SWEEP_INTERVAL_MS) {
      this.lastSweepAt = now;
      for (const [k, entry] of this.map) {
        if (entry.expiresAt <= now) this.map.delete(k);
      }
    }
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }
}

const UPSTASH_TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local cost = tonumber(ARGV[1])
local capacity = tonumber(ARGV[2])
local refill = tonumber(ARGV[3])
local now = tonumber(ARGV[4])
local ttl = tonumber(ARGV[5])
local partial = tonumber(ARGV[6])

local raw = redis.call("GET", key)
local tokens = capacity
local updatedAt = now
if raw then
  local sep = string.find(raw, ":")
  if sep then
    local t = tonumber(string.sub(raw, 1, sep - 1))
    local u = tonumber(string.sub(raw, sep + 1))
    if t and u then
      local elapsed = math.max(0, (now - u) / 1000)
      tokens = math.min(capacity, t + elapsed * refill)
      updatedAt = u
    end
  end
end

if tokens < cost then
  local deficit = cost - tokens
  local retry = 60
  if refill > 0 then
    retry = math.max(1, math.ceil(deficit / refill))
  end
  local nextTokens = tokens
  if partial == 1 then
    nextTokens = math.max(0, tokens - cost)
  end
  redis.call("SET", key, tostring(nextTokens) .. ":" .. tostring(now), "EX", ttl)
  return {0, math.floor(math.max(0, nextTokens)), retry}
end

tokens = tokens - cost
redis.call("SET", key, tostring(tokens) .. ":" .. tostring(now), "EX", ttl)
return {1, math.floor(tokens), 0}
`;

/**
 * Shared Upstash Redis REST adapter using atomic Lua token-bucket evaluation.
 * Automatically fails over to a bounded local `MemoryQuotaStore` if Upstash is
 * unreachable so transient Redis errors never break media streaming.
 */
export class UpstashRedisQuotaStore implements QuotaStore {
  readonly kind = "upstash-redis" as const;
  private readonly url: string;
  private readonly token: string;
  private readonly fallback: MemoryQuotaStore;
  private readonly fetchImpl: typeof fetch;

  constructor(
    url: string,
    token: string,
    fallback: MemoryQuotaStore,
    fetchImpl: typeof fetch = globalThis.fetch
  ) {
    this.url = url.replace(/\/$/, "");
    this.token = token;
    this.fallback = fallback;
    this.fetchImpl = fetchImpl;
  }

  private async command(args: (string | number)[]): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), STORE_FETCH_TIMEOUT_MS);
    try {
      const response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(args),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Upstash HTTP ${response.status}`);
      const payload = (await response.json()) as { result?: unknown; error?: string };
      if (payload.error) throw new Error(payload.error);
      return payload.result;
    } finally {
      clearTimeout(timer);
    }
  }

  async get(key: string, now = Date.now()): Promise<TokenBucketState | null> {
    try {
      const raw = await this.command(["GET", key]);
      if (typeof raw !== "string") return null;
      const sep = raw.indexOf(":");
      if (sep <= 0) return null;
      const tokens = Number(raw.slice(0, sep));
      const updatedAt = Number(raw.slice(sep + 1));
      if (!Number.isFinite(tokens) || !Number.isFinite(updatedAt)) return null;
      return { tokens, updatedAt };
    } catch {
      return this.fallback.get(key, now);
    }
  }

  async set(key: string, state: TokenBucketState, ttlSeconds: number): Promise<void> {
    try {
      await this.command(["SET", key, `${state.tokens}:${state.updatedAt}`, "EX", ttlSeconds]);
    } catch {
      await this.fallback.set(key, state, ttlSeconds);
    }
  }

  async consume(
    key: string,
    cost: number,
    capacity: number,
    refillPerSec: number,
    now: number,
    ttlSeconds: number,
    allowPartialDepletion = false
  ): Promise<QuotaBudget> {
    try {
      const result = await this.command([
        "EVAL",
        UPSTASH_TOKEN_BUCKET_LUA,
        1,
        key,
        cost,
        capacity,
        refillPerSec,
        now,
        ttlSeconds,
        allowPartialDepletion ? 1 : 0,
      ]);
      if (Array.isArray(result) && result.length >= 3) {
        return {
          allowed: Number(result[0]) === 1,
          remaining: Math.max(0, Number(result[1]) || 0),
          retryAfterSeconds: Math.max(0, Number(result[2]) || 0),
        };
      }
      throw new Error("Unexpected Upstash EVAL response");
    } catch {
      return this.fallback.consume(
        key,
        cost,
        capacity,
        refillPerSec,
        now,
        ttlSeconds,
        allowPartialDepletion
      );
    }
  }
}

/**
 * Shared Cloudflare KV adapter with TTL expiration and bounded local fallback.
 */
export class CloudflareKvQuotaStore implements QuotaStore {
  readonly kind = "cloudflare-kv" as const;
  private readonly kv: KvNamespaceLike;
  private readonly fallback: MemoryQuotaStore;

  constructor(kv: KvNamespaceLike, fallback: MemoryQuotaStore) {
    this.kv = kv;
    this.fallback = fallback;
  }

  async get(key: string, now = Date.now()): Promise<TokenBucketState | null> {
    try {
      const raw = await this.kv.get(key, "json");
      if (
        raw &&
        typeof raw === "object" &&
        typeof (raw as TokenBucketState).tokens === "number" &&
        typeof (raw as TokenBucketState).updatedAt === "number"
      ) {
        return {
          tokens: (raw as TokenBucketState).tokens,
          updatedAt: (raw as TokenBucketState).updatedAt,
        };
      }
      return null;
    } catch {
      return this.fallback.get(key, now);
    }
  }

  async set(key: string, state: TokenBucketState, ttlSeconds: number): Promise<void> {
    try {
      await this.kv.put(key, JSON.stringify(state), {
        expirationTtl: Math.max(60, Math.round(ttlSeconds)),
      });
    } catch {
      await this.fallback.set(key, state, ttlSeconds);
    }
  }
}

/**
 * L1 Write-Behind Quota Store:
 * Executes O(1) synchronous in-memory token-bucket checks on the hot path so
 * per-segment relay latency drops from ~150ms (Upstash/KV RTT) to <0.1ms,
 * while asynchronously flushing accumulated cost deltas (write-behind) to the
 * remote Upstash Redis or Cloudflare KV store.
 */
interface PendingQuotaDelta {
  cost: number;
  capacity: number;
  refillPerSec: number;
  ttlSeconds: number;
  allowPartialDepletion: boolean;
  updatedAt: number;
}

export class WriteBehindQuotaStore implements QuotaStore {
  readonly kind: QuotaStore["kind"];
  private readonly l1: MemoryQuotaStore;
  private readonly remote: QuotaStore;
  private readonly flushIntervalMs: number;
  private readonly maxPendingKeys: number;
  private readonly flushOnFirstKey: boolean;
  private readonly seenKeys = new Set<string>();
  private readonly pendingDeltas = new Map<string, PendingQuotaDelta>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private inflightFlush: Promise<void> | null = null;
  private readonly hydratedKeys = new Set<string>();
  private readonly hydratingKeys = new Map<string, Promise<void>>();

  constructor(
    remote: QuotaStore,
    l1: MemoryQuotaStore = new MemoryQuotaStore(),
    options: { flushIntervalMs?: number; maxPendingKeys?: number; flushOnFirstKey?: boolean } = {}
  ) {
    this.remote = remote;
    this.l1 = l1;
    this.kind = remote.kind;
    this.flushIntervalMs = Math.max(10, options.flushIntervalMs ?? 2_000);
    this.maxPendingKeys = Math.max(16, options.maxPendingKeys ?? 512);
    this.flushOnFirstKey = options.flushOnFirstKey ?? true;
  }

  get pendingCount(): number {
    return this.pendingDeltas.size;
  }

  private async hydrateKeyIfCold(key: string, now: number, ttlSeconds = 300): Promise<void> {
    if (this.hydratedKeys.has(key)) return;
    const local = await this.l1.get(key, now);
    if (local) {
      this.hydratedKeys.add(key);
      return;
    }
    const existing = this.hydratingKeys.get(key);
    if (existing) {
      await existing;
      return;
    }
    const p = (async () => {
      try {
        const remoteState = await this.remote.get(key, now);
        if (remoteState) {
          await this.l1.set(key, remoteState, ttlSeconds);
        }
      } catch {
        // Non-fatal remote read failure; fall back to L1.
      } finally {
        if (this.hydratedKeys.size >= 4096) this.hydratedKeys.clear();
        this.hydratedKeys.add(key);
        this.hydratingKeys.delete(key);
      }
    })();
    this.hydratingKeys.set(key, p);
    await p;
  }

  async get(key: string, now = Date.now()): Promise<TokenBucketState | null> {
    await this.hydrateKeyIfCold(key, now);
    return this.l1.get(key, now);
  }

  async set(key: string, state: TokenBucketState, ttlSeconds: number): Promise<void> {
    await this.l1.set(key, state, ttlSeconds);
    void this.remote.set(key, state, ttlSeconds).catch(() => undefined);
  }

  consumeSync(
    key: string,
    cost: number,
    capacity: number,
    refillPerSec: number,
    now: number,
    ttlSeconds: number,
    allowPartialDepletion = false,
    hooks?: QuotaFlushHooks
  ): QuotaBudget {
    const budget = this.l1.consumeSync(
      key,
      cost,
      capacity,
      refillPerSec,
      now,
      ttlSeconds,
      allowPartialDepletion
    );
    if (budget.allowed || allowPartialDepletion) {
      this.enqueueDelta(key, cost, capacity, refillPerSec, ttlSeconds, allowPartialDepletion, now, hooks);
    }
    return budget;
  }

  async consume(
    key: string,
    cost: number,
    capacity: number,
    refillPerSec: number,
    now: number,
    ttlSeconds: number,
    allowPartialDepletion = false,
    hooks?: QuotaFlushHooks
  ): Promise<QuotaBudget> {
    await this.hydrateKeyIfCold(key, now, ttlSeconds);
    return this.consumeSync(key, cost, capacity, refillPerSec, now, ttlSeconds, allowPartialDepletion, hooks);
  }

  private enqueueDelta(
    key: string,
    cost: number,
    capacity: number,
    refillPerSec: number,
    ttlSeconds: number,
    allowPartialDepletion: boolean,
    now: number,
    hooks?: QuotaFlushHooks
  ): void {
    const existing = this.pendingDeltas.get(key);
    if (existing) {
      existing.cost += cost;
      existing.capacity = capacity;
      existing.refillPerSec = refillPerSec;
      existing.ttlSeconds = ttlSeconds;
      existing.allowPartialDepletion = existing.allowPartialDepletion || allowPartialDepletion;
      existing.updatedAt = now;
    } else {
      this.pendingDeltas.set(key, {
        cost,
        capacity,
        refillPerSec,
        ttlSeconds,
        allowPartialDepletion,
        updatedAt: now,
      });
    }

    const isFirstSeen = !this.seenKeys.has(key);
    if (isFirstSeen) {
      if (this.seenKeys.size >= 4096) this.seenKeys.clear();
      this.seenKeys.add(key);
    }

    if (hooks?.waitUntil) {
      const flushPromise = this.flushPending();
      hooks.waitUntil(flushPromise);
      return;
    }

    if ((this.flushOnFirstKey && isFirstSeen) || this.pendingDeltas.size >= this.maxPendingKeys) {
      void this.flushPending();
      return;
    }

    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        void this.flushPending();
      }, this.flushIntervalMs);
      if (typeof this.flushTimer === "object" && "unref" in this.flushTimer && typeof this.flushTimer.unref === "function") {
        this.flushTimer.unref();
      }
    }
  }

  async flushPending(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.pendingDeltas.size === 0) return;
    const batch = Array.from(this.pendingDeltas.entries());
    this.pendingDeltas.clear();

    const run = async () => {
      for (const [key, delta] of batch) {
        try {
          if (typeof this.remote.consume === "function") {
            await this.remote.consume(
              key,
              delta.cost,
              delta.capacity,
              delta.refillPerSec,
              delta.updatedAt,
              delta.ttlSeconds,
              delta.allowPartialDepletion
            );
          } else {
            const existing = await this.remote.get(key, delta.updatedAt);
            const refilled = computeRefilledTokens(
              existing,
              delta.capacity,
              delta.refillPerSec,
              delta.updatedAt
            );
            const nextTokens = Math.max(0, refilled - delta.cost);
            await this.remote.set(key, { tokens: nextTokens, updatedAt: delta.updatedAt }, delta.ttlSeconds);
          }
        } catch {
          // Non-fatal remote flush failure; L1 remains authoritative for this instance.
        }
      }
    };

    const p = run().finally(() => {
      if (this.inflightFlush === p) this.inflightFlush = null;
    });
    this.inflightFlush = p;
    await p;
  }

  clear(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.pendingDeltas.clear();
    this.seenKeys.clear();
    this.hydratedKeys.clear();
    this.hydratingKeys.clear();
    this.l1.clear();
  }
}

const defaultMemoryStore = new MemoryQuotaStore();
let overrideStore: QuotaStore | null = null;
let cachedUpstashKey = "";
let cachedUpstashStore: QuotaStore | null = null;
const kvWriteBehindCache = new WeakMap<KvNamespaceLike, WriteBehindQuotaStore>();

/** Replaces the active quota store (used by unit tests or custom deployments). */
export function setMediaQuotaStore(store: QuotaStore | null): void {
  overrideStore = store;
}

/** Clears the local in-memory quota store (and custom store if it exposes `clear`). */
export function resetMediaQuotas(): void {
  defaultMemoryStore.clear();
  overrideStore?.clear?.();
  cachedUpstashStore?.clear?.();
  cachedUpstashKey = "";
  cachedUpstashStore = null;
}

/** Resolves the configured shared store (KV -> Upstash Redis REST -> bounded memory), wrapped in L1 write-behind. */
export function resolveMediaQuotaStore(env?: QuotaEnvLike): QuotaStore {
  if (overrideStore) return overrideStore;

  const kv = env?.MEDIA_QUOTA_KV ?? env?.RATE_LIMIT_KV;
  if (kv && typeof kv.get === "function" && typeof kv.put === "function") {
    let wrapped = kvWriteBehindCache.get(kv);
    if (!wrapped) {
      wrapped = new WriteBehindQuotaStore(new CloudflareKvQuotaStore(kv, defaultMemoryStore), defaultMemoryStore);
      kvWriteBehindCache.set(kv, wrapped);
    }
    return wrapped;
  }

  const procEnv: Record<string, string | undefined> | undefined =
    typeof process !== "undefined" && process.env ? process.env : undefined;
  const redisUrl = (env?.UPSTASH_REDIS_REST_URL ?? procEnv?.UPSTASH_REDIS_REST_URL ?? "").trim();
  const redisToken = (
    env?.UPSTASH_REDIS_REST_TOKEN ??
    procEnv?.UPSTASH_REDIS_REST_TOKEN ??
    ""
  ).trim();
  if (redisUrl && redisToken) {
    const cacheKey = `${redisUrl}::${redisToken}`;
    if (cachedUpstashStore && cachedUpstashKey === cacheKey) {
      return cachedUpstashStore;
    }
    cachedUpstashKey = cacheKey;
    cachedUpstashStore = new WriteBehindQuotaStore(
      new UpstashRedisQuotaStore(redisUrl, redisToken, defaultMemoryStore),
      defaultMemoryStore
    );
    return cachedUpstashStore;
  }

  return defaultMemoryStore;
}

async function consumeFromStore(
  store: QuotaStore,
  key: string,
  cost: number,
  capacity: number,
  refillPerSec: number,
  now: number,
  allowPartialDepletion = false,
  hooks?: QuotaFlushHooks
): Promise<QuotaBudget> {
  if (!Number.isFinite(capacity) || capacity <= 0) {
    return { allowed: true, remaining: Number.POSITIVE_INFINITY, retryAfterSeconds: 0 };
  }
  const ttlSeconds = computeTtlSeconds(capacity, refillPerSec);
  if (store instanceof WriteBehindQuotaStore) {
    return store.consume(key, cost, capacity, refillPerSec, now, ttlSeconds, allowPartialDepletion, hooks);
  }
  if (typeof store.consume === "function") {
    return store.consume(key, cost, capacity, refillPerSec, now, ttlSeconds, allowPartialDepletion);
  }

  const existing = await store.get(key, now);
  let tokens = computeRefilledTokens(existing, capacity, refillPerSec, now);
  if (tokens < cost) {
    const retryAfterSeconds = computeRetryAfterSeconds(cost - tokens, refillPerSec);
    const nextTokens = allowPartialDepletion ? Math.max(0, tokens - cost) : tokens;
    await store.set(key, { tokens: nextTokens, updatedAt: now }, ttlSeconds);
    return { allowed: false, remaining: Math.floor(Math.max(0, nextTokens)), retryAfterSeconds };
  }
  tokens -= cost;
  await store.set(key, { tokens, updatedAt: now }, ttlSeconds);
  return { allowed: true, remaining: Math.floor(tokens), retryAfterSeconds: 0 };
}

/**
 * Consumes 1 request token for `callerKey` from the active shared/memory store.
 */
export async function consumeMediaRequestQuota(
  callerKey: string,
  options: { env?: QuotaEnvLike; now?: number; store?: QuotaStore; hooks?: QuotaFlushHooks } = {}
): Promise<QuotaBudget> {
  const config = readMediaQuotaConfig(options.env);
  const store = options.store ?? resolveMediaQuotaStore(options.env);
  const now = options.now ?? Date.now();
  return consumeFromStore(
    store,
    `media:req:${callerKey}`,
    1,
    config.requestBurst,
    config.requestRefillPerSec,
    now,
    false,
    options.hooks
  );
}

/**
 * Checks whether `callerKey` currently has at least `requiredBytes` available
 * without charging yet (used pre-flight and after `Content-Length` arrives).
 */
export async function checkMediaByteQuota(
  callerKey: string,
  requiredBytes = 1,
  options: { env?: QuotaEnvLike; now?: number; store?: QuotaStore } = {}
): Promise<QuotaBudget> {
  const config = readMediaQuotaConfig(options.env);
  if (!Number.isFinite(config.byteBurst) || config.byteBurst <= 0) {
    return { allowed: true, remaining: Number.POSITIVE_INFINITY, retryAfterSeconds: 0 };
  }
  const store = options.store ?? resolveMediaQuotaStore(options.env);
  const now = options.now ?? Date.now();
  const needed = Math.max(1, Math.min(requiredBytes, config.byteBurst));
  const existing = await store.get(`media:bytes:${callerKey}`, now);
  const tokens = computeRefilledTokens(existing, config.byteBurst, config.byteRefillPerSec, now);
  if (tokens < needed) {
    return {
      allowed: false,
      remaining: Math.floor(Math.max(0, tokens)),
      retryAfterSeconds: computeRetryAfterSeconds(needed - tokens, config.byteRefillPerSec),
    };
  }
  return { allowed: true, remaining: Math.floor(tokens), retryAfterSeconds: 0 };
}

/**
 * Charges `bytes` against `callerKey`'s byte budget. When a stream pushes past
 * zero, depletes remaining tokens to 0 and returns `allowed: false`.
 */
export async function chargeMediaByteQuota(
  callerKey: string,
  bytes: number,
  options: { env?: QuotaEnvLike; now?: number; store?: QuotaStore; hooks?: QuotaFlushHooks } = {}
): Promise<QuotaBudget> {
  const config = readMediaQuotaConfig(options.env);
  if (!Number.isFinite(config.byteBurst) || config.byteBurst <= 0) {
    return { allowed: true, remaining: Number.POSITIVE_INFINITY, retryAfterSeconds: 0 };
  }
  const cost = Math.max(0, Math.trunc(bytes));
  if (cost === 0) {
    return checkMediaByteQuota(callerKey, 1, options);
  }
  const store = options.store ?? resolveMediaQuotaStore(options.env);
  const now = options.now ?? Date.now();
  return consumeFromStore(
    store,
    `media:bytes:${callerKey}`,
    cost,
    config.byteBurst,
    config.byteRefillPerSec,
    now,
    true,
    options.hooks
  );
}
