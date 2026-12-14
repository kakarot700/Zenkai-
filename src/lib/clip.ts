// ─────────────────────────────────────────────────────────────
//  Reading and writing a clock, for the clip picker.
//
//  The same numbers are shown twice: as text a viewer can type
//  ("1:30", "01:02:03" or bare seconds) and as a position on the
//  episode's timeline. Both go through here, so they cannot drift.
// ─────────────────────────────────────────────────────────────

const CLOCK = /^\d{1,2}(:\d{1,2}){0,2}$/;

/** "1:30", "01:02:03" or plain seconds → seconds. `null` when unreadable. */
export function parseClock(value: string): number | null {
  const text = value.trim();
  if (!text || !CLOCK.test(text)) return null;
  const parts = text.split(":").map(Number);
  if (parts.some((part) => !Number.isFinite(part) || part < 0)) return null;
  // Only the leading part may exceed 59: "1:90" is a typo, not 150 seconds.
  if (parts.slice(1).some((part) => part > 59)) return null;
  const [a, b, c] =
    parts.length === 3 ? parts : [0, ...(parts.length === 2 ? parts : [0, parts[0]])];
  return a * 3600 + b * 60 + c;
}

/** Seconds → "1:30", or "1:02:03" past the hour. */
export function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(rest)}` : `${minutes}:${pad(rest)}`;
}

/** Seconds as a length: "1:18 long". */
export const formatLength = (seconds: number): string => formatClock(seconds);

/**
 * A window that always has an end after its start, inside the episode.
 * `duration` may be unknown (the player didn't say), in which case only the
 * ordering is enforced.
 */
export function boundWindow(
  start: number,
  end: number,
  duration: number | null
): { start: number; end: number } {
  const limit = duration && duration > 0 ? duration : Number.POSITIVE_INFINITY;
  const safeStart = Math.min(Math.max(0, Math.floor(start)), Math.max(0, limit - 1));
  const safeEnd = Math.min(Math.max(safeStart + 1, Math.floor(end)), limit);
  return { start: safeStart, end: safeEnd };
}
