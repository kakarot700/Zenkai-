import { createJSONStorage } from "zustand/middleware";
import useToasts from "./toast";

// A denied or full store (Safari Private Mode SecurityError, WebView QuotaExceededError,
// or sandboxed iframes where accessing `window.localStorage` itself throws) must never
// interrupt state updates or playback. Shadow failed writes in memory so the tab works cleanly.
const pending = new Map<string, string | null>();
let warned = false;

function getNativeStorage(): Storage | null {
  try {
    if (typeof globalThis === "undefined") return null;
    const store = (globalThis as { localStorage?: Storage }).localStorage;
    return store && typeof store.getItem === "function" ? store : null;
  } catch {
    return null;
  }
}

function remember(key: string, value: string | null) {
  pending.set(key, value);
  if (!warned) {
    warned = true;
    try {
      useToasts.getState().push("Device storage unavailable", "info", {
        detail: "Some changes will only last for this tab.",
      });
    } catch {
      /* ignore toast errors in non-browser/test environments */
    }
  }
}

export const deviceStorage = {
  getItem(key: string): string | null {
    if (pending.has(key)) return pending.get(key) ?? null;
    const store = getNativeStorage();
    if (!store) return null;
    try {
      return store.getItem(key);
    } catch {
      return null;
    }
  },
  setItem(key: string, value: string) {
    const store = getNativeStorage();
    if (!store) {
      remember(key, value);
      return;
    }
    try {
      store.setItem(key, value);
      pending.delete(key);
    } catch {
      remember(key, value);
    }
  },
  removeItem(key: string) {
    const store = getNativeStorage();
    if (!store) {
      remember(key, null);
      return;
    }
    try {
      store.removeItem(key);
      pending.delete(key);
    } catch {
      remember(key, null);
    }
  },
};

export function safeReadDeviceJSON<T>(key: string, fallback: T): T {
  const raw = deviceStorage.getItem(key);
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as T;
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

export function safeWriteDeviceJSON(key: string, value: unknown): void {
  try {
    deviceStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* ignore circular JSON errors */
  }
}

/** Reset in-memory fallback map (for unit tests). */
export function resetDeviceStorageMemoryForTest(): void {
  pending.clear();
  warned = false;
}

export const deviceJSONStorage = <T>() => createJSONStorage<T>(() => deviceStorage);
