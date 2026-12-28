import React, { useEffect, useState } from "react";
import { formatRelativeAiring, type AiringRelativeState } from "@/server/schedule";

export interface RelativeAiringResult {
  text: string;
  state: AiringRelativeState;
}

export interface RelativeAiringLabelProps {
  airingAt: number;
  intervalMs?: number;
  hideWhenPast?: boolean;
  children?: (rel: RelativeAiringResult) => React.ReactNode;
}

const SHARED_TICK_MS = 30_000;
const sharedClockListeners = new Set<(nowSec: number) => void>();
let sharedClockTimer: number | null = null;

function subscribeSharedClock(listener: (nowSec: number) => void): () => void {
  sharedClockListeners.add(listener);
  if (sharedClockTimer === null && typeof window !== "undefined") {
    sharedClockTimer = window.setInterval(() => {
      const nowSec = Math.floor(Date.now() / 1000);
      for (const fn of sharedClockListeners) {
        fn(nowSec);
      }
    }, SHARED_TICK_MS);
  }
  return () => {
    sharedClockListeners.delete(listener);
    if (sharedClockListeners.size === 0 && sharedClockTimer !== null) {
      window.clearInterval(sharedClockTimer);
      sharedClockTimer = null;
    }
  };
}

function computeSnapshot(
  airingAt: number,
  hideWhenPast: boolean,
  nowSec: number
): { hidden: boolean; rel: RelativeAiringResult } {
  if (hideWhenPast && airingAt <= nowSec) {
    return { hidden: true, rel: { text: "", state: "aired" } };
  }
  return { hidden: false, rel: formatRelativeAiring(airingAt, nowSec) };
}

/**
 * Leaf countdown label backed by a single shared 30-second module clock with
 * text-diff bailout so N schedule badges never spawn N timers or re-render
 * when their formatted text hasn't changed.
 */
const RelativeAiringLabel: React.FC<RelativeAiringLabelProps> = ({
  airingAt,
  intervalMs = SHARED_TICK_MS,
  hideWhenPast = false,
  children,
}) => {
  const [snapshot, setSnapshot] = useState(() =>
    computeSnapshot(airingAt, hideWhenPast, Math.floor(Date.now() / 1000))
  );

  useEffect(() => {
    const update = (nowSec: number) => {
      const next = computeSnapshot(airingAt, hideWhenPast, nowSec);
      setSnapshot((prev) =>
        prev.hidden === next.hidden &&
        prev.rel.text === next.rel.text &&
        prev.rel.state === next.rel.state
          ? prev
          : next
      );
    };
    update(Math.floor(Date.now() / 1000));
    if (intervalMs === SHARED_TICK_MS) {
      return subscribeSharedClock(update);
    }
    const id = window.setInterval(() => {
      update(Math.floor(Date.now() / 1000));
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [airingAt, hideWhenPast, intervalMs]);

  if (snapshot.hidden) {
    return null;
  }

  if (children) {
    return <>{children(snapshot.rel)}</>;
  }
  return <>{snapshot.rel.text}</>;
};

export default RelativeAiringLabel;
