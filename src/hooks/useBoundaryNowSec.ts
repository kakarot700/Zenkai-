import { useEffect, useState } from "react";

const MAX_TIMEOUT_MS = 2_147_483_647;

export function getNextLocalMidnightSec(nowSec: number): number {
  const next = new Date(nowSec * 1000);
  next.setHours(24, 0, 0, 0);
  return Math.ceil(next.getTime() / 1000);
}

export function computeNextBoundarySec(
  nowSec: number,
  boundariesSec: readonly number[],
  includeMidnight = true
): number | null {
  let earliest: number | null = includeMidnight ? getNextLocalMidnightSec(nowSec) : null;
  for (const boundary of boundariesSec) {
    if (!Number.isFinite(boundary) || boundary <= nowSec) continue;
    if (earliest === null || boundary < earliest) {
      earliest = boundary;
    }
  }
  return earliest;
}

/**
 * Returns a coarse `nowSec` initialized at mount time and updated only when
 * the next local midnight or slot boundary timestamp passes.
 */
export function useBoundaryNowSec(
  boundariesSec: readonly number[],
  options?: { includeMidnight?: boolean }
): number {
  const includeMidnight = options?.includeMidnight ?? true;
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));
  const nextBoundarySec = computeNextBoundarySec(nowSec, boundariesSec, includeMidnight);

  useEffect(() => {
    if (nextBoundarySec === null) return;
    const delayMs = Math.min(
      MAX_TIMEOUT_MS,
      Math.max(50, nextBoundarySec * 1000 - Date.now() + 50)
    );
    const id = window.setTimeout(() => {
      const nextNow = Math.floor(Date.now() / 1000);
      setNowSec((prev) => (nextNow > prev ? nextNow : prev));
    }, delayMs);
    return () => window.clearTimeout(id);
  }, [nextBoundarySec]);

  return nowSec;
}
