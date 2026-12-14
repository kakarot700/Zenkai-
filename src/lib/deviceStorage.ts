import { createJSONStorage } from "zustand/middleware";
import useToasts from "./toast";

// A denied or full store must not interrupt a state update (or playback).
// Shadow only writes that failed; successful reads still see other tabs' data.
const pending = new Map<string, string | null>();
let warned = false;
function remember(key: string, value: string | null) {
  pending.set(key, value);
  if (!warned) {
    warned = true;
    useToasts.getState().push("Device storage unavailable", "info", {
      detail: "Some changes will only last for this tab.",
    });
  }
}

export const deviceStorage = {
  getItem(key: string): string | null {
    if (pending.has(key)) return pending.get(key) ?? null;
    try { return localStorage.getItem(key); } catch { return null; }
  },
  setItem(key: string, value: string) {
    try { localStorage.setItem(key, value); pending.delete(key); }
    catch { remember(key, value); }
  },
  removeItem(key: string) {
    try { localStorage.removeItem(key); pending.delete(key); }
    catch { remember(key, null); }
  },
};

export const deviceJSONStorage = <T>() => createJSONStorage<T>(() => deviceStorage);
