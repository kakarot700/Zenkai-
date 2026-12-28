import { memo, useSyncExternalStore } from "react";
import { BsBrightnessHighFill, BsVolumeUpFill } from "react-icons/bs";

export interface SwipeHudSnapshot {
  readonly kind: "brightness" | "volume";
  readonly pct: number;
}

export interface SwipeHudStore {
  getSnapshot: () => SwipeHudSnapshot | null;
  subscribe: (listener: () => void) => () => void;
  set: (next: SwipeHudSnapshot | null) => void;
}

// eslint-disable-next-line react-refresh/only-export-components
export function createSwipeHudStore(): SwipeHudStore {
  let snapshot: SwipeHudSnapshot | null = null;
  const listeners = new Set<() => void>();

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (next) => {
      if (
        snapshot === next ||
        (snapshot !== null &&
          next !== null &&
          snapshot.kind === next.kind &&
          snapshot.pct === next.pct)
      ) {
        return;
      }
      snapshot = next;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

export interface PlayerSwipeHudProps {
  store: SwipeHudStore;
}

const PlayerSwipeHud = memo(function PlayerSwipeHud({ store }: PlayerSwipeHudProps) {
  const swipeHud = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

  if (!swipeHud) return null;

  return (
    <div
      aria-hidden="true"
      className="glass-strong liquid-player-pill pointer-events-none absolute left-1/2 top-1/2 z-30 flex -translate-x-1/2 -translate-y-1/2 items-center gap-2.5 rounded-full px-4 py-2 text-[12.5px] font-semibold text-white shadow-2xl"
    >
      {swipeHud.kind === "brightness" ? (
        <BsBrightnessHighFill size={15} className="text-amber-300" />
      ) : (
        <BsVolumeUpFill size={15} className="text-[var(--accent)]" />
      )}
      <div className="h-1.5 w-20 overflow-hidden rounded-full bg-white/20">
        <div
          className="h-full w-full origin-left rounded-full bg-white will-change-transform"
          style={{ transform: `scaleX(${Math.max(0, Math.min(100, swipeHud.pct)) / 100})` }}
        />
      </div>
      <span className="tnum w-8 text-right text-[11.5px]">{swipeHud.pct}%</span>
    </div>
  );
});

export default PlayerSwipeHud;
