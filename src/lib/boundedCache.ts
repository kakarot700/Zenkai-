// ─────────────────────────────────────────────────────────────
//  Bounded LRU + TTL in-memory cache for catalog & stream data.
//
//  Prevents prolonged browsing on 2 GB RAM phones / Android WebViews
//  from accumulating unbounded JSON responses in JS heap memory.
// ─────────────────────────────────────────────────────────────

export interface BoundedCacheEntry<V> {
  value: V;
  at: number;
  ttlMs?: number;
}

export class BoundedTtlCache<K, V> {
  private readonly store = new Map<K, BoundedCacheEntry<V>>();
  private readonly maxEntries: number;
  private readonly defaultTtlMs: number;

  constructor(maxEntries: number, defaultTtlMs = 0) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
    this.defaultTtlMs = Math.max(0, defaultTtlMs);
  }

  get size(): number {
    return this.store.size;
  }

  /**
   * Read an entry if present and not expired, promoting it to most-recently-used.
   * When `allowExpired` is true, returns the stale value without deleting it.
   */
  get(key: K, now = Date.now(), allowExpired = false): V | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    const ttl = entry.ttlMs ?? this.defaultTtlMs;
    const expired = ttl > 0 && now - entry.at >= ttl;
    if (expired && !allowExpired) {
      this.store.delete(key);
      return undefined;
    }
    // Touch for LRU order
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  /** Read the full entry metadata (value + timestamp) without expiring if `allowExpired`. */
  getEntry(key: K, now = Date.now(), allowExpired = false): BoundedCacheEntry<V> | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    const ttl = entry.ttlMs ?? this.defaultTtlMs;
    const expired = ttl > 0 && now - entry.at >= ttl;
    if (expired && !allowExpired) {
      this.store.delete(key);
      return undefined;
    }
    this.store.delete(key);
    this.store.set(key, entry);
    return entry;
  }

  /** Insert or update an entry, pruning expired items and evicting LRU entries past `maxEntries`. */
  set(key: K, value: V, now = Date.now(), ttlMs?: number): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      this.prune(now);
      while (this.store.size >= this.maxEntries) {
        const oldest = this.store.keys().next().value;
        if (oldest === undefined) break;
        this.store.delete(oldest);
      }
    }
    this.store.set(key, { value, at: now, ttlMs });
  }

  delete(key: K): boolean {
    return this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }

  /** Remove all expired entries; returns the number of entries pruned. */
  prune(now = Date.now()): number {
    let removed = 0;
    for (const [key, entry] of this.store.entries()) {
      const ttl = entry.ttlMs ?? this.defaultTtlMs;
      if (ttl > 0 && now - entry.at >= ttl) {
        this.store.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  entries(): IterableIterator<[K, BoundedCacheEntry<V>]> {
    return this.store.entries();
  }
}

/**
 * Enforce an upper bound on a plain Map by evicting oldest-inserted keys.
 * Useful for lightweight ID maps and inflight/health registries.
 */
export function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  const limit = Math.max(1, Math.floor(maxEntries));
  if (map.has(key)) {
    map.delete(key);
  } else {
    while (map.size >= limit) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  map.set(key, value);
}
