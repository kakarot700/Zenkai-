// ─────────────────────────────────────────────────────────────
//  Buffered JSON localStorage mirror with coalesced idle flushes.
//
//  Lazily parses a localStorage key once into memory, serves reads
//  directly from memory, batches mutations into a single deferred
//  requestIdleCallback (or setTimeout fallback) write, and flushes
//  synchronously on pagehide / visibilitychange(hidden) or explicit
//  checkpoints so hot paths never stall the main thread.
// ─────────────────────────────────────────────────────────────

type IdleWindow = Window & {
  requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  cancelIdleCallback?: (id: number) => void;
};

export interface BufferedJsonStoreOptions<T extends Record<string, unknown>> {
  key: string;
  /** Optional custom writer (e.g. for entry capping or quota-eviction retries). */
  write?: (storage: Storage, key: string, data: T) => void;
  /** Optional custom parser for raw JSON read from localStorage. */
  parse?: (raw: string) => T;
  /** Fallback delay in ms when requestIdleCallback is unavailable (default: 120). */
  fallbackDelayMs?: number;
  /** Timeout in ms passed to requestIdleCallback (default: 1000). */
  idleTimeoutMs?: number;
}

export interface BufferedJsonStore<T extends Record<string, unknown>> {
  /** Lazily load from localStorage once and return the in-memory mirror. */
  read(): T;
  /** Mark the in-memory mirror dirty and schedule a coalesced flush (or flush immediately). */
  markDirty(options?: { immediate?: boolean }): void;
  /** Flush pending dirty changes to localStorage synchronously. */
  flush(): void;
  /** Clear the in-memory mirror, cancel pending flushes, and remove the key from localStorage. */
  clear(): void;
  /** Merge any keys present in localStorage that are missing from the in-memory mirror. */
  mergeFromStorage(): T;
  /** Reset the in-memory mirror so the next read re-hydrates from localStorage. */
  invalidate(): void;
  /** Whether the store has unflushed in-memory changes. */
  isDirty(): boolean;
}

const activeStores = new Set<BufferedJsonStore<Record<string, unknown>>>();
const registeredWindowTargets = new WeakSet<object>();
const registeredDocumentTargets = new WeakSet<object>();

function getSafeStorage(): Storage | null {
  try {
    if (typeof localStorage === "undefined" || localStorage === null) return null;
    return localStorage;
  } catch {
    return null;
  }
}

function defaultParse<T extends Record<string, unknown>>(raw: string): T {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {} as T;
  }
  return parsed as T;
}

/** Synchronously flush every buffered store that currently has dirty writes. */
export function flushAllBufferedStores(): void {
  activeStores.forEach((store) => {
    if (store.isDirty()) {
      store.flush();
    }
  });
}

function ensureLifecycleListeners(): void {
  if (
    typeof window !== "undefined" &&
    window !== null &&
    typeof window.addEventListener === "function" &&
    !registeredWindowTargets.has(window)
  ) {
    registeredWindowTargets.add(window);
    window.addEventListener("pagehide", flushAllBufferedStores);
  }

  if (
    typeof document !== "undefined" &&
    document !== null &&
    typeof document.addEventListener === "function" &&
    !registeredDocumentTargets.has(document)
  ) {
    registeredDocumentTargets.add(document);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        flushAllBufferedStores();
      }
    });
  }
}

export function createBufferedJsonStore<T extends Record<string, unknown>>(
  options: BufferedJsonStoreOptions<T>
): BufferedJsonStore<T> {
  const {
    key,
    write,
    parse = defaultParse<T>,
    fallbackDelayMs,
    idleTimeoutMs = 1000,
  } = options;

  let loaded = false;
  let dirty = false;
  let cache: T | null = null;
  let idleId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let microtaskScheduled = false;

  const loadFromStorage = (): T => {
    const storage = getSafeStorage();
    if (!storage) return {} as T;
    try {
      const raw = storage.getItem(key);
      if (!raw) return {} as T;
      return parse(raw);
    } catch {
      return {} as T;
    }
  };

  const cancelScheduled = (): void => {
    if (idleId !== null) {
      if (typeof window !== "undefined" && window !== null) {
        const w = window as IdleWindow;
        if (typeof w.cancelIdleCallback === "function") {
          w.cancelIdleCallback(idleId);
        }
      }
      idleId = null;
    }
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    microtaskScheduled = false;
  };

  const flush = (): void => {
    cancelScheduled();
    if (!dirty || !loaded || !cache) return;
    dirty = false;
    const storage = getSafeStorage();
    if (!storage) return;
    try {
      if (write) {
        write(storage, key, cache);
      } else {
        storage.setItem(key, JSON.stringify(cache));
      }
    } catch {
      /* ignore quota or storage access errors */
    }
  };

  const scheduleFlush = (): void => {
    ensureLifecycleListeners();
    if (idleId !== null || timerId !== null || microtaskScheduled) return;

    if (typeof window !== "undefined" && window !== null) {
      const w = window as IdleWindow;
      if (typeof w.requestIdleCallback === "function") {
        idleId = w.requestIdleCallback(
          () => {
            idleId = null;
            flush();
          },
          { timeout: idleTimeoutMs }
        );
        return;
      }
    }

    const hasBrowserDom = typeof document !== "undefined" && document !== null;
    if (!hasBrowserDom && fallbackDelayMs === undefined && typeof queueMicrotask === "function") {
      microtaskScheduled = true;
      queueMicrotask(() => {
        if (!microtaskScheduled) return;
        microtaskScheduled = false;
        flush();
      });
      return;
    }

    const delay = fallbackDelayMs !== undefined ? fallbackDelayMs : 120;

    timerId = setTimeout(() => {
      timerId = null;
      flush();
    }, delay);

    // Avoid keeping Node test processes alive for an idle cache flush timer.
    if (
      typeof timerId === "object" &&
      timerId !== null &&
      "unref" in timerId &&
      typeof (timerId as { unref?: unknown }).unref === "function"
    ) {
      (timerId as { unref: () => void }).unref();
    }
  };

  const read = (): T => {
    if (!loaded || !cache) {
      cache = loadFromStorage();
      loaded = true;
    }
    return cache;
  };

  const markDirty = (opts?: { immediate?: boolean }): void => {
    if (!loaded || !cache) {
      cache = {} as T;
      loaded = true;
    }
    dirty = true;
    if (opts?.immediate) {
      flush();
    } else {
      scheduleFlush();
    }
  };

  const clear = (): void => {
    cancelScheduled();
    cache = {} as T;
    loaded = true;
    dirty = false;
    const storage = getSafeStorage();
    if (!storage) return;
    try {
      storage.removeItem(key);
    } catch {
      /* ignore */
    }
  };

  const mergeFromStorage = (): T => {
    const current = read();
    const disk = loadFromStorage();
    for (const k of Object.keys(disk)) {
      if (!(k in current)) {
        (current as Record<string, unknown>)[k] = disk[k];
      }
    }
    return current;
  };

  const invalidate = (): void => {
    cancelScheduled();
    loaded = false;
    dirty = false;
    cache = null;
  };

  const isDirty = (): boolean => dirty;

  const store: BufferedJsonStore<T> = {
    read,
    markDirty,
    flush,
    clear,
    mergeFromStorage,
    invalidate,
    isDirty,
  };

  activeStores.add(store as BufferedJsonStore<Record<string, unknown>>);
  ensureLifecycleListeners();

  return store;
}
